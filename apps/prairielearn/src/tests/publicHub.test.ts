import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import { config } from '../lib/config.js';
import { features } from '../lib/features/index.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceByShortName } from '../models/course-instances.js';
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
      assert.equal((await fetch(`${hubUrl}/assessments`)).status, 404);
      assert.equal((await fetch(`${hubUrl}/offerings`)).status, 404);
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

  it('links public assessments independently of whether their offering is shared', async () => {
    const course = await selectCourseByShortName('QA 101');
    const spring = await selectCourseInstanceByShortName({ course, shortName: 'Sp15' });
    const standalone = await selectAssessmentByTid({
      course_instance_id: spring.id,
      tid: 'hw12-sharing',
    });
    const privateSibling = await selectAssessmentByTid({
      course_instance_id: spring.id,
      tid: 'hw1-automaticTestSuite',
    });
    const shared = await selectCourseInstanceByShortName({ course, shortName: 'public' });
    const assessmentInSharedOffering = await selectAssessmentByTid({
      course_instance_id: shared.id,
      tid: 'hw1-sharing',
    });
    const prefix = `/pl/public/course_instance/${spring.id}/assessment`;
    const path = `${prefix}/${standalone.id}/questions`;

    const catalog = await fetchCheerio(`${hubUrl}/assessments`);
    assert.equal(catalog.status, 200);
    assert.lengthOf(catalog.$(`a[href="${path}"]`), 1);
    assert.notInclude(catalog.$(`a[href="${path}"]`).text(), 'Spring 2015');
    const sharedPath = `/pl/public/course_instance/${shared.id}/assessment/${assessmentInSharedOffering.id}/questions`;
    assert.lengthOf(catalog.$(`a[href="${sharedPath}"]`), 1);
    assert.lengthOf(catalog.$(`a[href="${prefix}/${privateSibling.id}/questions"]`), 0);
    assert.equal((await fetch(siteUrl + path)).status, 200);

    const matching = await fetchCheerio(`${hubUrl}/assessments?q=DEMONSTRATE`);
    assert.lengthOf(matching.$(`a[href="${path}"]`), 1);
    const privateOffering = await fetchCheerio(`${hubUrl}/assessments?q=Spring+2015`);
    assert.lengthOf(privateOffering.$(`a[href="${path}"]`), 0);
    const missing = await fetchCheerio(`${hubUrl}/assessments?q=nonexistent`);
    assert.equal(missing.status, 200);
    assert.lengthOf(missing.$('a[href^="/pl/public/course_instance/"]'), 0);
  });

  it('links shared offerings to their public assessments list', async () => {
    const course = await selectCourseByShortName('QA 101');
    const shared = await selectCourseInstanceByShortName({ course, shortName: 'public' });
    const spring = await selectCourseInstanceByShortName({ course, shortName: 'Sp15' });
    const path = `/pl/public/course_instance/${shared.id}/assessments`;

    const catalog = await fetchCheerio(`${hubUrl}/offerings`);
    assert.equal(catalog.status, 200);
    assert.lengthOf(catalog.$(`a[href="${path}"]`), 1);
    assert.lengthOf(catalog.$(`a[href="/pl/public/course_instance/${spring.id}/assessments"]`), 0);
    assert.equal((await fetch(siteUrl + path)).status, 200);

    const matching = await fetchCheerio(`${hubUrl}/offerings?q=PUBLIC`);
    assert.lengthOf(matching.$(`a[href="${path}"]`), 1);
    const missing = await fetchCheerio(`${hubUrl}/offerings?q=nonexistent`);
    assert.equal(missing.status, 200);
    assert.lengthOf(missing.$('a[href^="/pl/public/course_instance/"]'), 0);
  });

  it('omits assessments and offerings when sharing is disabled for the source course', async () => {
    const course = await selectCourseByShortName('QA 101');
    const context = { course_id: course.id, institution_id: course.institution_id };
    await features.disable('question-sharing', context);
    try {
      for (const tab of ['assessments', 'offerings']) {
        const catalog = await fetchCheerio(`${hubUrl}/${tab}`);
        assert.equal(catalog.status, 200);
        assert.lengthOf(catalog.$('a[href^="/pl/public/course_instance/"]'), 0);
      }
    } finally {
      await features.delete('question-sharing', context);
    }
  });
});
