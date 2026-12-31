import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import * as cheerio from 'cheerio';
import Mustache from 'mustache';
import sharp from 'sharp';

import { prepareCanvasHtmlForAiGrading } from '../../ee/lib/ai-grading/ai-grading-canvases.js';
import type { QuestionImageContext } from '../../ee/lib/ai-grading/ai-grading-images.js';
import { closeAiGradingRenderer } from '../../ee/lib/ai-grading/ai-grading-renderer.js';
import { prepareQuestionPrompt } from '../../ee/lib/ai-grading/ai-grading-util.js';
import { makeAssessmentInstance } from '../../lib/assessment.js';
import {
  assetPath,
  close,
  coreElementAssetPath,
  init,
  nodeModulesAssetPath,
} from '../../lib/assets.js';
import { config } from '../../lib/config.js';
import { EXAMPLE_COURSE_PATH, REPOSITORY_ROOT_PATH } from '../../lib/paths.js';
import { selectAssessmentByShortName } from '../../models/assessment.js';
import { getConfiguredUser } from '../utils/auth.js';

import { expect, test } from './fixtures.js';

// Browser startup and MathJax initialization can exceed the default test timeout.
test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  config.devMode = true;
  config.compiledAssetsDevMode = false;
  await init();
});

test.afterAll(async () => {
  await closeAiGradingRenderer();
  await close();
});

const scope = {
  courseInstanceId: '1',
  assessmentId: '1',
  assessmentInstanceId: '1',
  instanceQuestionIds: ['1'],
  authnUserId: '1',
  userId: '1',
};

test('skips browser rendering for panels without canvases or marked drawings', async ({
  baseURL,
}) => {
  for (const panelHtml of [
    '<p>Reference answer</p>',
    '<p>Reference answer</p><div class="widget-root"></div>',
    '<p>Reference answer</p><script>throw new Error("Panel scripts alone should not run")</script>',
    '<p>Reference answer</p><script type="module">document.body.append(document.createElement("canvas"));</script>',
    '<p>Reference answer</p><!-- <canvas></canvas><script>draw()</script> -->',
    `<p>Reference answer</p>
      <script type="application/json">{"markup":"<canvas></canvas>"}</script>
      <script type="importmap">{"imports":{}}</script>
      <script type="text/x-template"><canvas></canvas></script>`,
  ]) {
    const result = await prepareCanvasHtmlForAiGrading({
      urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
      assetScope: scope,
      extraHeadersHtml: '<script>throw new Error("Shared dependencies should not run")</script>',
      panelHtml,
    });
    const $ = cheerio.load(result);
    expect($('p').text()).toBe('Reference answer');
    expect($('canvas, script, img')).toHaveLength(0);
  }
});

test('renders a marked drawing and loads its header dependencies', async ({ baseURL }) => {
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: `<script>
      window.createDiagram = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        const context = canvas.getContext('2d');
        context.fillStyle = 'red';
        context.fillRect(0, 0, 2, 2);
        return canvas;
      };
    </script>`,
    panelHtml:
      '<div data-ai-grading-render></div><script type="module">document.querySelector("[data-ai-grading-render]").append(window.createDiagram());</script>',
  });
  const $ = cheerio.load(result);
  expect($('img')).toHaveLength(1);
  const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
  const data = await sharp(png).ensureAlpha().raw().toBuffer();
  expect([...data.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
});

test('captures the Excalidraw starter scene as one image', async ({ baseURL }) => {
  const [template, initialContent] = await Promise.all([
    readFile(
      join(REPOSITORY_ROOT_PATH, 'apps/prairielearn/elements/pl-excalidraw/pl-excalidraw.mustache'),
      'utf8',
    ),
    readFile(
      join(
        EXAMPLE_COURSE_PATH,
        'questions/element/excalidraw/clientFilesQuestion/starter.excalidraw',
      ),
      'utf8',
    ),
  ]);
  const metadata = Buffer.from(
    JSON.stringify({
      initial_content: initialContent,
      read_only: true,
      width: '100%',
      height: '460px',
    }),
  ).toString('base64');
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    panelHtml: Mustache.render(
      template,
      { show_widget: true, uuid: 'starter', metadata },
      undefined,
      {
        escape: (value) => value,
      },
    ),
    extraHeadersHtml: `
      <link rel="stylesheet" href="${nodeModulesAssetPath('@prairielearn/excalidraw-builds/dist/index.css')}">
      <script type="importmap">${JSON.stringify({
        imports: {
          'pl-excalidraw-js': coreElementAssetPath('pl-excalidraw/pl-excalidraw.js'),
          '@prairielearn/excalidraw-builds': nodeModulesAssetPath(
            '@prairielearn/excalidraw-builds/dist/index.js',
          ),
        },
      })}</script>`,
  });
  expect(cheerio.load(result)('img')).toHaveLength(1);
});

for (const base of ['canvas', 'img']) {
  test(`combines a ${base} with a stacked highlight canvas in paint order`, async ({ baseURL }) => {
    const result = await prepareCanvasHtmlForAiGrading({
      urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
      assetScope: scope,
      extraHeadersHtml: '',
      panelHtml: `
        <div style="position: relative; width: 20px; height: 10px">
          <canvas id="overlay" width="20" height="10" style="position: absolute; inset: 0; z-index: 2; border: 0"></canvas>
          <div id="base-wrapper"></div>
        </div>
        <script>
          const base = document.createElement('canvas');
          base.width = 20;
          base.height = 10;
          const baseContext = base.getContext('2d');
          baseContext.fillStyle = 'blue';
          baseContext.fillRect(0, 0, 20, 10);
          const layer = ${JSON.stringify(base)} === 'canvas' ? base : new Image();
          if (layer !== base) layer.src = base.toDataURL();
          layer.setAttribute('aria-label', 'Base drawing');
          layer.style.cssText = 'position: absolute; inset: 0; z-index: 1; border: 0';
          document.getElementById('base-wrapper').append(layer);
          const highlight = document.getElementById('overlay').getContext('2d');
          highlight.fillStyle = 'yellow';
          highlight.fillRect(0, 0, 10, 10);
        </script>`,
    });
    const $ = cheerio.load(result);
    expect($('img')).toHaveLength(1);
    expect($('img').attr('alt')).toBe('Base drawing');
    const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
    const pixels = await sharp(png).ensureAlpha().raw().toBuffer();
    expect([...pixels.subarray(0, 4)]).toEqual([255, 255, 0, 255]);
    expect([...pixels.subarray(40, 44)]).toEqual([0, 0, 255, 255]);
  });
}

for (const { display, wrapped } of ['block', 'flex', 'grid'].flatMap((display) =>
  [false, true].map((wrapped) => ({ display, wrapped })),
)) {
  test(`uses browser z-index ordering for static canvases in a ${display} container${wrapped ? ' through display:contents wrappers' : ''}`, async ({
    baseURL,
  }) => {
    const result = await prepareCanvasHtmlForAiGrading({
      urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
      assetScope: scope,
      extraHeadersHtml: '',
      panelHtml: `
        <div style="position: relative; display: ${display}; width: 20px; height: 20px">
          ${wrapped ? '<div style="display: contents"><div style="display: contents">' : ''}
            <canvas id="static-layer" width="20" height="20" style="z-index: 10; border: 0"></canvas>
          ${wrapped ? '</div></div>' : ''}
          <canvas id="positioned-layer" width="20" height="20" style="position: absolute; inset: 0; z-index: 1; border: 0"></canvas>
        </div>
        <script>
          for (const [id, color] of [['static-layer', 'red'], ['positioned-layer', 'blue']]) {
            const context = document.getElementById(id).getContext('2d');
            context.fillStyle = color;
            context.fillRect(0, 0, 20, 20);
          }
        </script>`,
    });
    const $ = cheerio.load(result);
    expect($('img')).toHaveLength(1);
    const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
    const pixels = await sharp(png).ensureAlpha().raw().toBuffer();
    expect([...pixels.subarray(0, 4)]).toEqual(
      display === 'block' ? [0, 0, 255, 255] : [255, 0, 0, 255],
    );
  });
}

for (const opacity of [1, 0.5]) {
  test(`orders a static canvas with opacity ${opacity} against a positioned zero-level layer`, async ({
    baseURL,
    page,
  }) => {
    const panelHtml = `
      <div id="drawing" style="position: relative; width: 20px; height: 20px">
        <canvas id="blue" width="20" height="20" style="position: absolute; inset: 0; border: 0"></canvas>
        <canvas id="red" width="20" height="20" style="opacity: ${opacity}; border: 0"></canvas>
      </div>
      <script>
        for (const color of ['blue', 'red']) {
          const context = document.getElementById(color).getContext('2d');
          context.fillStyle = color;
          context.fillRect(0, 0, 20, 20);
        }
      </script>`;
    await page.setContent(panelHtml);
    const screenshot = await page.locator('#drawing').screenshot();
    const expected = await sharp(screenshot).removeAlpha().raw().toBuffer();
    const result = await prepareCanvasHtmlForAiGrading({
      urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
      assetScope: scope,
      extraHeadersHtml: '',
      panelHtml,
    });
    const $ = cheerio.load(result);
    expect($('img')).toHaveLength(1);
    const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
    const actual = await sharp(png).flatten({ background: 'white' }).raw().toBuffer();
    expect(actual.length).toBe(expected.length);
    expect(
      Math.max(...actual.map((value, i) => Math.abs(value - expected[i]))),
    ).toBeLessThanOrEqual(1);
  });
}

for (const scenario of [
  { name: 'shared wrapper', count: 3, wrapperOpacity: 0.5, separate: false },
  { name: 'separate wrappers', count: 3, wrapperOpacity: 1, separate: true },
  { name: 'nested wrappers', count: 3, wrapperOpacity: 0.5, separate: true },
  { name: 'single canvas wrapper', count: 1, wrapperOpacity: 0.5, separate: false },
]) {
  test(`preserves opacity from ${scenario.name} in the captured PNG`, async ({ baseURL, page }) => {
    const panelHtml = `
      <div id="drawing" data-ai-grading-render style="position: relative; width: 20px; height: 20px; opacity: ${scenario.wrapperOpacity}"></div>
      <script>
        const drawing = document.getElementById('drawing');
        for (let i = 0; i < ${scenario.count}; i++) {
          let parent = drawing;
          if (${scenario.separate}) {
            parent = document.createElement('div');
            parent.style.opacity = [.8, .5, .25][i];
            drawing.append(parent);
          }
          const canvas = document.createElement('canvas');
          canvas.width = 20;
          canvas.height = 20;
          canvas.style.cssText = 'position: absolute; inset: 0; border: 0';
          const context = canvas.getContext('2d');
          context.fillStyle = ['red', 'blue', 'lime'][i];
          context.fillRect(0, 0, 20, 20);
          parent.append(canvas);
        }
      </script>`;
    await page.setContent(panelHtml);
    const displayed = await page.locator('#drawing').screenshot();
    const expected = await sharp(displayed).removeAlpha().raw().toBuffer();
    const result = await prepareCanvasHtmlForAiGrading({
      urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
      assetScope: scope,
      extraHeadersHtml: '',
      panelHtml,
    });
    const $ = cheerio.load(result);
    expect($('img')).toHaveLength(1);
    const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
    const actual = await sharp(png).flatten({ background: 'white' }).raw().toBuffer();
    expect(actual.length).toBe(expected.length);
    // Browser and canvas compositing can round color channels differently.
    expect(
      Math.max(...actual.map((value, i) => Math.abs(value - expected[i]))),
    ).toBeLessThanOrEqual(2);
  });
}

test('captures inline and dynamically created canvases after registered asynchronous work', async ({
  baseURL,
}) => {
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: '',
    panelHtml: `<p>Compare these diagrams: \\(F=ma\\).</p>
      <canvas id="first" width="20" height="10" aria-label="Red diagram"></canvas>
      <script>
        document.getElementById('first').getContext('2d').fillStyle = 'red';
        document.getElementById('first').getContext('2d').fillRect(0, 0, 20, 10);
        PrairieLearnAssessmentPrinting.waitUntil(new Promise((resolve) => setTimeout(() => {
          const canvas = document.createElement('canvas');
          canvas.width = 10;
          canvas.height = 20;
          canvas.setAttribute('aria-label', 'Blue diagram');
          document.body.append(canvas);
          PrairieLearnAssessmentPrinting.waitUntil(new Promise((nestedResolve) => setTimeout(() => {
            const context = canvas.getContext('2d');
            context.fillStyle = 'blue';
            context.fillRect(0, 0, 10, 20);
            nestedResolve();
          }, 50)));
          resolve();
        }, 50)));
      </script>`,
  });
  const $ = cheerio.load(result);
  expect($('canvas, script').length).toBe(0);
  expect($('p').text()).toBe('Compare these diagrams: \\(F=ma\\).');
  expect(
    $('img')
      .map((_, image) => $(image).attr('alt'))
      .get(),
  ).toEqual(['Red diagram', 'Blue diagram']);
  const images = $('img').toArray();
  for (const [index, image] of images.entries()) {
    const png = Buffer.from($(image).attr('src')!.split(',')[1], 'base64');
    const { data, info } = await sharp(png)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual(index === 0 ? [20, 10] : [10, 20]);
    expect([...data.subarray(0, 4)]).toEqual(index === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
  }
  const parts = await prepareQuestionPrompt(result, {} as QuestionImageContext);
  expect(parts.filter((part) => part.type === 'file')).toHaveLength(2);
});

test('omits canvases hidden by display: none on themselves or their ancestors', async ({
  baseURL,
}) => {
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: '<style>.hidden-drawing { display: none; }</style>',
    panelHtml: `
      <canvas id="visible" width="2" height="2" aria-label="Visible drawing"></canvas>
      <canvas class="hidden-drawing" width="2" height="2" aria-label="Hidden drawing"></canvas>
      <div style="display: none">
        <canvas width="2" height="2" aria-label="Hidden parent drawing"></canvas>
      </div>
      <script>
        const context = document.getElementById('visible').getContext('2d');
        context.fillStyle = 'red';
        context.fillRect(0, 0, 2, 2);
      </script>`,
  });
  const $ = cheerio.load(result);
  expect($('img')).toHaveLength(1);
  expect($('img').attr('alt')).toBe('Visible drawing');
  const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
  const pixels = await sharp(png).ensureAlpha().raw().toBuffer();
  expect([...pixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
});

test('captures pl-drawing shapes and waits for asynchronous MathJax labels', async ({
  baseURL,
}) => {
  const scripts = [
    nodeModulesAssetPath('fabric/dist/fabric.js'),
    nodeModulesAssetPath('lodash/lodash.js'),
    assetPath('javascripts/sylvester.js'),
    coreElementAssetPath('pl-drawing/pl-drawing.js'),
    coreElementAssetPath('pl-drawing/mechanicsObjects.js'),
  ];
  const template = await readFile(
    new URL('../../../elements/pl-drawing/pl-drawing.mustache', import.meta.url),
    'utf8',
  );
  const panelHtml = Mustache.render(template, {
    render_element: true,
    uuid: 'drawing',
    width: 200,
    height: 100,
    aria_label: 'Force diagram',
    options_json: JSON.stringify({
      width: 200,
      height: 100,
      render_scale: 1,
      editable: false,
      grid_size: 0,
      element_client_files: {},
      snap_to_grid: false,
    }),
    input_answer: JSON.stringify([
      {
        type: 'pl-text',
        label: 'F=ma',
        latex: true,
        left: 30,
        top: 30,
        offsetx: 0,
        offsety: 0,
        fontSize: 20,
        selectable: false,
      },
    ]),
  });
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: scripts.map((src) => `<script src="${src}"></script>`).join(''),
    panelHtml,
  });
  const $ = cheerio.load(result);
  expect($('img')).toHaveLength(1);
  expect($('[data-options], [data-input-answer]')).toHaveLength(0);
  const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([200, 100]);
  expect(data.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
});

test('preserves explicitly typeset equations, including math inside pl-xss-safe', async ({
  baseURL,
}) => {
  const template = await readFile(
    new URL('../../../elements/pl-xss-safe/pl-xss-safe.mustache', import.meta.url),
    'utf8',
  );
  const safeHtml = Mustache.render(template, {
    uuid: 'equation',
    language: 'html',
    contents: '<p>\\(x^2+1\\)</p>',
  });
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: `<script src="${nodeModulesAssetPath('dompurify/dist/purify.min.js')}"></script>`,
    panelHtml: `<div data-ai-grading-render>${safeHtml}<p id="display-math">\\[y=mx+b\\]</p></div>
      <script>
        PrairieLearnAssessmentPrinting.waitUntil(MathJax.startup.promise.then(() =>
          MathJax.typesetPromise([document.getElementById('display-math')])
        ));
      </script>`,
  });
  const $ = cheerio.load(result);
  expect(
    $('p')
      .map((_, paragraph) => $(paragraph).text())
      .get(),
  ).toEqual(['\\(x^2+1\\)', '\\[y=mx+b\\]']);
});

test('preserves external image sources when unrelated scripts execute', async ({ baseURL }) => {
  const src = 'https://example.com/diagram.png';
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: '',
    panelHtml: `<div data-ai-grading-render><p>Diagram</p><img src="${src}" alt="External diagram"></div><script>window.example = true;</script>`,
  });
  const $ = cheerio.load(result);
  expect($('img').attr('src')).toBe(src);
  expect($('img').attr('alt')).toBe('External diagram');
});

test('rejects external script dependencies', async ({ baseURL }) => {
  await expect(
    prepareCanvasHtmlForAiGrading({
      urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
      assetScope: scope,
      extraHeadersHtml: '',
      panelHtml: '<canvas></canvas><script src="https://example.com/drawing.js"></script>',
    }),
  ).rejects.toThrow('Could not load a question script');
});

test('rejects readiness failures and oversized canvases before grading', async ({ baseURL }) => {
  const context = {
    urlPrefix: `${baseURL}/pl/course_instance/1/instructor`,
    assetScope: scope,
    extraHeadersHtml: '',
  };
  await expect(
    prepareCanvasHtmlForAiGrading({
      ...context,
      panelHtml:
        '<canvas></canvas><script>PrairieLearnAssessmentPrinting.waitUntil(Promise.reject(new Error("Drawing failed")))</script>',
    }),
  ).rejects.toThrow('Drawing failed');
  await expect(
    prepareCanvasHtmlForAiGrading({
      ...context,
      panelHtml: '<canvas width="5000" height="5000"></canvas>',
    }),
  ).rejects.toThrow('rendering size limit');
  await expect(
    prepareCanvasHtmlForAiGrading({
      ...context,
      panelHtml: '<canvas></canvas><script>throw new Error("Broken drawing script")</script>',
    }),
  ).rejects.toThrow('Broken drawing script');
});

test('loads scoped course assets without enabling printable assessments', async ({
  baseURL,
  courseInstance,
}) => {
  const user = await getConfiguredUser();
  const assessment = await selectAssessmentByShortName({
    course_instance_id: courseInstance.id,
    short_name: 'exam20-assessmentTools',
  });
  const assessmentInstanceId = await makeAssessmentInstance({
    assessment,
    user_id: user.id,
    authn_user_id: user.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  const urlPrefix = `/pl/course_instance/${courseInstance.id}/instructor`;
  const result = await prepareCanvasHtmlForAiGrading({
    urlPrefix: `${baseURL}${urlPrefix}`,
    assetScope: {
      courseInstanceId: courseInstance.id,
      assessmentId: assessment.id,
      assessmentInstanceId,
      instanceQuestionIds: [],
      authnUserId: user.id,
      userId: user.id,
    },
    extraHeadersHtml: `<link rel="stylesheet" href="${urlPrefix}/clientFilesCourse/sharedElementStyles.css">`,
    panelHtml: `<span class="example-shared-style">Color source</span><canvas width="10" height="10"></canvas>
      <script>
        const context = document.querySelector('canvas').getContext('2d');
        context.fillStyle = getComputedStyle(document.querySelector('span')).color;
        context.fillRect(0, 0, 10, 10);
      </script>`,
  });
  const $ = cheerio.load(result);
  const png = Buffer.from($('img').attr('src')!.split(',')[1], 'base64');
  const data = await sharp(png).ensureAlpha().raw().toBuffer();
  expect([...data.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
});
