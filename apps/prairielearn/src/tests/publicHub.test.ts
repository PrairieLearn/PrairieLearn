import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import { config } from '../lib/config.js';
import { features } from '../lib/features/index.js';
import { insertCoursePermissionsByUserUid } from '../models/course-permissions.js';
import {
  selectCourseByShortName,
  selectOrInsertCourseByPath,
  updateCourseSharingName,
} from '../models/course.js';
import { selectQuestionsForCourse } from '../models/questions.js';
import { selectUserByUid } from '../models/user.js';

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

    const previewUrl = siteUrl + cards.attr('href');
    const preview = await fetchCheerio(previewUrl);
    const about = preview
      .$('details')
      .filter((_, el) => preview.$(el).children('summary').text() === 'About this question');
    assert.isUndefined(about.attr('open'));
    for (const value of ['Algebra', 'mwest', 'Test Course (QA 101)', 'Copy an editable version']) {
      assert.include(about.text(), value);
    }
    assert.notInclude(about.text(), 'Link to the original');
    assert.equal(
      preview.$('button[data-bs-target="#copyQuestionModal"]').text().trim(),
      'Add to course',
    );
    await features.runWithGlobalOverrides({ prairiehub: false }, async () => {
      const legacyPreview = await fetchCheerio(previewUrl);
      assert.notInclude(legacyPreview.$('summary').text(), 'About this question');
      assert.lengthOf(legacyPreview.$('button[aria-label="Copy question"]'), 1);
    });

    const references = await fetchCheerio(`${hubUrl}?q=ALGEBRA&reuse=reference`);
    assert.equal(references.status, 200);
    assert.lengthOf(references.$('article a'), 0);
  });

  it('links a public question to an editable course before it is used in an assessment', async () => {
    const destination = await selectOrInsertCourseByPath(config.filesRoot);
    const user = await selectUserByUid('dev@example.com');
    await insertCoursePermissionsByUserUid({
      course_id: destination.id,
      uid: user.uid,
      authn_user_id: user.id,
      course_role: 'Editor',
    });
    const hub = await fetchCheerio(`${hubUrl}?q=Question+with+preferences`);
    const preview = await fetchCheerio(siteUrl + hub.$('article a').attr('href'));
    const form = preview.$('form.js-copy-question-form');
    const option = form.find(`option[value="${destination.id}"]`);
    assert.lengthOf(option, 1);
    const body = new URLSearchParams({
      __action: 'link_question',
      __csrf_token: option.attr('data-csrf-token')!,
      course_id: form.find('input[name="course_id"]').attr('value')!,
      question_id: form.find('input[name="question_id"]').attr('value')!,
    });
    const url = siteUrl + option.attr('data-copy-url');
    const post = () => fetch(url, { method: 'POST', body, redirect: 'manual' });
    for (const response of await Promise.all([post(), post()])) {
      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get('location'),
        `/pl/course/${destination.id}/course_admin/questions`,
      );
    }
    const rows = await selectQuestionsForCourse(destination.id, [], true);
    assert.lengthOf(rows, 1);
    assert.equal(rows[0].qid, '@hub-test/questionPreferences');
    assert.equal(rows[0].linked_course_id, body.get('course_id'));
    assert.isEmpty(rows[0].assessments);
    await features.runWithGlobalOverrides({ prairiehub: false }, async () => {
      assert.equal((await post()).status, 404);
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
