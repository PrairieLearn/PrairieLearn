import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';

import { stripHtmlForAiGrading } from './ai-grading-render.js';

describe('stripHtmlForAiGrading', () => {
  it('shows canvas placeholders only when requested for the preview', async () => {
    const html = '<div><div><div><canvas></canvas></div></div></div><script>drawCanvas()</script>';
    const preview = cheerio.load(
      await stripHtmlForAiGrading(html, { showCanvasPlaceholders: true }),
    );

    expect(preview('div')).toHaveLength(1);
    expect(preview('div').text().replace(/\s+/g, ' ').trim()).toBe(
      '[Canvas drawing omitted from preview. Visible drawings will be included as images during AI grading.]',
    );
    expect(preview('canvas, script').length).toBe(0);
    expect(await stripHtmlForAiGrading(html)).toBe('');
  });

  it('shows a placeholder for a marked drawing before its canvas exists', async () => {
    const html =
      '<div data-ai-grading-render><div class="widget-root"></div></div><script>initialize()</script>';
    const preview = await stripHtmlForAiGrading(html, { showCanvasPlaceholders: true });

    expect(preview.replace(/\s+/g, ' ')).toBe(
      '[Canvas drawing omitted from preview. Visible drawings will be included as images during AI grading.]',
    );
    expect(await stripHtmlForAiGrading(html)).toBe('');
  });

  it.each(['', 'module', 'text/javascript'])(
    'omits unsupported script-only content without promising a drawing for type %j',
    async (type) => {
      const html = `<p>Question text</p><script type="${type}">initialize()</script>`;
      const preview = cheerio.load(
        await stripHtmlForAiGrading(html, { showCanvasPlaceholders: true }),
      );

      expect(preview('p')).toHaveLength(1);
      expect(preview('p').text()).toBe('Question text');
      expect(preview('script')).toHaveLength(0);
      expect(await stripHtmlForAiGrading(html)).toBe('<p>Question text</p>');
    },
  );

  it('uses one placeholder for a marked drawing containing multiple canvases', async () => {
    const html =
      '<div data-ai-grading-render><canvas></canvas><div data-ai-grading-render><canvas></canvas></div></div>';
    const preview = await stripHtmlForAiGrading(html, { showCanvasPlaceholders: true });
    expect(preview.replace(/\s+/g, ' ')).toBe(
      '[Canvas drawing omitted from preview. Visible drawings will be included as images during AI grading.]',
    );
  });

  it('removes the rendering marker from captured drawings', async () => {
    const result = await stripHtmlForAiGrading(
      '<div data-ai-grading-render><img src="diagram.png"></div>',
    );
    expect(cheerio.load(result)('[data-ai-grading-render]')).toHaveLength(0);
    expect(cheerio.load(result)('img')).toHaveLength(1);
  });

  it('does not add preview notices for script data or hidden drawings', async () => {
    const preview = await stripHtmlForAiGrading(
      `<p>Question text</p>
       <script type="application/json">{"markup":"<canvas></canvas>"}</script>
       <script type="importmap">{"imports":{}}</script>
       <div aria-hidden="true"><div><canvas></canvas></div></div>`,
      { showCanvasPlaceholders: true },
    );

    expect(preview).toBe('<p>Question text</p>');
  });

  it('preserves block boundaries and meaningful attributes when collapsing wrappers', async () => {
    const result = await stripHtmlForAiGrading(
      `<div><div><img src="diagram.png" alt="Diagram"></div></div>
       <div style="color: red"><div>Highlighted</div></div>
       <div role="note"><div>Note</div></div>
       <div>First paragraph</div><div>Second paragraph</div>`,
    );
    const $ = cheerio.load(result);

    expect(
      $('body > div')
        .map((_, el) => $(el).text().trim())
        .get(),
    ).toEqual(['', 'Highlighted', 'Note', 'First paragraph', 'Second paragraph']);
    expect($('body > div').first().children('img').attr('src')).toBe('diagram.png');
    expect($('div[style]').attr('style')).toBe('color: red');
    expect($('div[role="note"]').text().trim()).toBe('Note');
  });

  it('preserves cleaned HTML when a large inline image exceeds the formatting limit', async () => {
    const src = `data:image/png;base64,${'A'.repeat(10000)}`;
    const result = await stripHtmlForAiGrading(
      `<div id="question" class="question"><script>alert('hidden')</script><span aria-hidden="true">Hidden</span><img src="${src}" alt="Diagram"></div>`,
    );

    const $ = cheerio.load(result);
    expect(result.length).toBeGreaterThan(10000);
    expect($('img').attr('src')).toBe(src);
    expect($('script').length).toBe(0);
    expect($('[aria-hidden="true"]').length).toBe(0);
    expect($('div').attr('id')).toBeUndefined();
    expect($('div').attr('class')).toBeUndefined();
  });

  it('preserves images and containers containing only images', async () => {
    const result = await stripHtmlForAiGrading(
      '<img src="standalone.png" alt="Standalone"><div><p><img src="diagram.png" alt="Diagram"></p><span></span></div>',
    );

    const $ = cheerio.load(result);
    expect($('img').length).toBe(2);
    expect($('img').first().attr('src')).toBe('standalone.png');
    expect($('div > p > img').attr('src')).toBe('diagram.png');
    expect($('div > p > img').attr('alt')).toBe('Diagram');
    expect($('span').length).toBe(0);
  });

  it('removes elements with aria-hidden="true"', async () => {
    const result = await stripHtmlForAiGrading(
      '<div><span aria-hidden="true">Hidden</span><span>Visible</span></div>',
    );

    const $ = cheerio.load(result);
    expect($('span').length).toBe(1);
    expect($('span').text()).toBe('Visible');
  });

  it('removes id attributes', async () => {
    const result = await stripHtmlForAiGrading('<p id="my-id">Text</p>');

    const $ = cheerio.load(result);
    expect($('p').attr('id')).toBeUndefined();
    expect($('p').text()).toBe('Text');
  });

  it('removes class attributes', async () => {
    const result = await stripHtmlForAiGrading('<p class="my-class">Text</p>');

    const $ = cheerio.load(result);
    expect($('p').attr('class')).toBeUndefined();
    expect($('p').text()).toBe('Text');
  });

  it('removes data-bs-* attributes', async () => {
    const result = await stripHtmlForAiGrading(
      '<span data-bs-toggle="tooltip" data-bs-placement="top">Text</span>',
    );

    const $ = cheerio.load(result);
    expect($('span').attr('data-bs-toggle')).toBeUndefined();
    expect($('span').attr('data-bs-placement')).toBeUndefined();
    expect($('span').text()).toBe('Text');
  });

  describe('style attributes', () => {
    it('removes non-highlight style properties', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style="font-size: 14px; background-color: red">Highlighted answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBe('background-color: red');
    });

    it('preserves color and background-color', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style="BACKGROUND-COLOR: rgb(255, 0, 0); color: blue">Highlighted answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBe('background-color: rgb(255, 0, 0); color: blue');
    });

    it('removes style attribute when no highlight properties are present', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style="font-size: 14px; margin: 0">Plain answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBeUndefined();
    });

    it('does not preserve style properties that only include a preserved name as a substring', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style="border-color: red; margin: 0">Plain answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBeUndefined();
    });

    it('keeps only the final value for repeated preserved properties', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style="background-color: yellow; color: blue; background-color: red">Highlighted answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBe('background-color: red; color: blue');
    });

    it('keeps only the final value for repeated preserved properties with mixed case', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style="background-color: yellow; BACKGROUND-COLOR: red">Highlighted answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBe('background-color: red');
    });

    it('parses semicolons inside style values correctly', async () => {
      const result = await stripHtmlForAiGrading(
        '<p style=\'content:"a;b"; color: blue; background-color: yellow\'>Highlighted answer</p>',
      );

      const $ = cheerio.load(result);
      expect($('p').attr('style')).toBe('color: blue; background-color: yellow');
    });
  });
});
