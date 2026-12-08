import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import { config } from '../lib/config.js';
import { features } from '../lib/features/index.js';
import { selectCourseByShortName, updateCourseSharingName } from '../models/course.js';

import { fetchCheerio } from './helperClient.js';
import * as helperServer from './helperServer.js';

const siteUrl = `http://localhost:${config.serverPort}`;
const hubPath = '/pl/public/hub';
const hubUrl = siteUrl + hubPath;

describe('Content Hub', () => {
  beforeAll(async () => {
    await helperServer.before()();
    const course = await selectCourseByShortName('QA 101');
    await updateCourseSharingName({ course_id: course.id, sharing_name: 'hub-test' });
    await features.enable('question-sharing', { institution_id: course.institution_id });
    await features.enable('prairiehub');
  });
  afterAll(helperServer.after);

  it('gates the Home entry and the Hub with the same flag', async () => {
    const home = await fetchCheerio(`${siteUrl}/pl`);
    assert.lengthOf(home.$(`a[href="${hubPath}"]`), 1);

    await features.runWithGlobalOverrides({ prairiehub: false }, async () => {
      const disabledHome = await fetchCheerio(`${siteUrl}/pl`);
      assert.lengthOf(disabledHome.$(`a[href="${hubPath}"]`), 0);
      assert.equal((await fetch(hubUrl)).status, 404);
    });
  });

  it('searches public questions by topic and applies reuse filters', async () => {
    // The test course also has a sharing-set-only Algebra question.
    const hub = await fetchCheerio(`${hubUrl}?q=ALGEBRA`);
    assert.equal(hub.status, 200);
    const cards = hub.$('article a');
    assert.lengthOf(cards, 1);
    assert.include(cards.text(), 'Partial credit 1');
    assert.match(cards.attr('href') ?? '', /\/pl\/public\/course\/\d+\/question\/\d+\/preview$/);

    const references = await fetchCheerio(`${hubUrl}?q=ALGEBRA&reuse=reference`);
    assert.equal(references.status, 200);
    assert.lengthOf(references.$('article a'), 0);
  });

  it('shows the reference on a public preview when the Hub is enabled', async () => {
    const hub = await fetchCheerio(`${hubUrl}?q=Question+with+preferences`);
    const previewPath = hub.$('article a').attr('href');
    assert.isDefined(previewPath);

    const previewUrl = siteUrl + previewPath;
    const referenceButton = 'button[data-clipboard-text="@hub-test/questionPreferences"]';
    const preview = await fetchCheerio(previewUrl);
    assert.equal(preview.status, 200);
    assert.lengthOf(preview.$(referenceButton), 1);

    await features.runWithGlobalOverrides({ prairiehub: false }, async () => {
      const preview = await fetchCheerio(previewUrl);
      assert.equal(preview.status, 200);
      assert.lengthOf(preview.$(referenceButton), 0);
    });
  });

  it('only lists workspace questions when their public previews are available', async () => {
    const url = `${hubUrl}?q=Test+access+to+a+variant`;
    const visible = await fetchCheerio(url);
    assert.lengthOf(visible.$('article a'), 1);

    await features.runWithGlobalOverrides({ 'disable-public-workspaces': true }, async () => {
      const hidden = await fetchCheerio(url);
      assert.equal(hidden.status, 200);
      assert.lengthOf(hidden.$('article a'), 0);
    });
  });
});
