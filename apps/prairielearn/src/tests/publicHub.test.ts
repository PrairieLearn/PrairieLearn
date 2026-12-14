import fs from 'fs-extra';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';

import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { getAssessmentTrpcUrl, getCourseTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { getAssessmentInfoJsonPath } from '../lib/editorUtil.js';
import { features } from '../lib/features/index.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceByShortName } from '../models/course-instances.js';
import { insertCoursePermissionsByUserUid } from '../models/course-permissions.js';
import {
  selectCourseById,
  selectCourseByShortName,
  selectOrInsertCourseByPath,
  updateCourseSharingName,
} from '../models/course.js';
import { selectQuestionByQid } from '../models/question.js';
import { selectCourseHasQuestions, selectQuestionsForCourse } from '../models/questions.js';
import { selectUserByUid } from '../models/user.js';
import type { AssessmentJsonInput } from '../schemas/infoAssessment.js';
import { createAssessmentTrpcClient } from '../trpc/assessment/client.js';
import { createCourseTrpcClient } from '../trpc/course/client.js';

import { fetchCheerio } from './helperClient.js';
import { createCourseRepoFixture } from './helperCourse.js';
import * as helperServer from './helperServer.js';
import * as syncUtil from './sync/util.js';

const siteUrl = `http://localhost:${config.serverPort}`;
const hubPath = '/pl/public/hub';
const hubUrl = siteUrl + hubPath;

async function prepareQuestionLink(destinationId: string) {
  const user = await selectUserByUid('dev@example.com');
  await insertCoursePermissionsByUserUid({
    course_id: destinationId,
    uid: user.uid,
    authn_user_id: user.id,
    course_role: 'Editor',
  });
  const hub = await fetchCheerio(`${hubUrl}?q=Question+with+preferences`);
  const preview = await fetchCheerio(siteUrl + hub.$('article a').attr('href'));
  const form = preview.$('form.js-copy-question-form');
  const option = form.find(`option[value="${destinationId}"]`);
  assert.lengthOf(option, 1);
  const sourceCourseId = form.find('input[name="course_id"]').attr('value')!;
  const questionId = form.find('input[name="question_id"]').attr('value')!;
  const body = new URLSearchParams({
    __action: 'link_question',
    __csrf_token: option.attr('data-csrf-token')!,
    course_id: sourceCourseId,
    question_id: questionId,
  });
  const url = siteUrl + option.attr('data-copy-url');
  return {
    user,
    sourceCourseId,
    questionId,
    post: () => fetch(url, { method: 'POST', body, redirect: 'manual' }),
  };
}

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
    assert.isFalse(await selectCourseHasQuestions(destination));
    const { sourceCourseId, post } = await prepareQuestionLink(destination.id);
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
    assert.equal(rows[0].linked_course_id, sourceCourseId);
    assert.isEmpty(rows[0].assessments);
    assert.isTrue(await selectCourseHasQuestions(destination));
    await features.runWithGlobalOverrides({ prairiehub: false }, async () => {
      assert.equal((await post()).status, 404);
    });
  });

  it('uses a saved link in an assessment alongside local questions', async () => {
    const fixture = await createCourseRepoFixture({
      populateOrigin: (dir) => syncUtil.writeCourseToDirectory(syncUtil.getCourseData(), dir),
    });
    const syncResults = await syncUtil.syncCourseData(fixture.courseLiveDir);
    const destination = await selectCourseById(syncResults.courseId);
    const { post, user, sourceCourseId, questionId } = await prepareQuestionLink(destination.id);
    assert.equal((await post()).status, 302);
    const courseInstance = await selectCourseInstanceByShortName({
      course: destination,
      shortName: syncUtil.COURSE_INSTANCE_ID,
    });
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstance.id,
      tid: syncUtil.ASSESSMENT_ID,
    });
    const assessmentScope = { courseInstanceId: courseInstance.id, assessmentId: assessment.id };
    const csrfToken = (url: string) =>
      generatePrefixCsrfToken({ url, authn_user_id: user.id }, config.secretKey);
    const { questions } = createCourseTrpcClient({
      courseId: destination.id,
      urlBase: siteUrl,
      csrfToken: csrfToken(getCourseTrpcUrl(destination.id)),
    });
    const { assessmentQuestions } = createAssessmentTrpcClient({
      ...assessmentScope,
      urlBase: siteUrl,
      csrfToken: csrfToken(getAssessmentTrpcUrl(assessmentScope)),
    });
    const local = await selectQuestionByQid({
      course_id: destination.id,
      qid: syncUtil.MANUAL_GRADING_QUESTION_ID,
    });
    const unlinked = await selectQuestionByQid({ course_id: sourceCourseId, qid: 'orderBlocks' });
    const input = {
      questionIds: [local.id, questionId, questionId],
      assessmentIds: [assessment.id],
    };
    const qualifiedQid = '@hub-test/questionPreferences';

    const context = { course_id: destination.id, institution_id: destination.institution_id };
    await features.disable('question-sharing', context);
    await features.disable('consume-public-questions', context);
    const ineligible = await assessmentQuestions.courseQuestions.query();
    assert.isFalse(ineligible.some((q) => q.id === questionId));
    await expect(questions.addToAssessment.mutate(input)).rejects.toThrow(
      'cannot use publicly shared',
    );

    await features.enable('consume-public-questions', context);
    await features.runWithGlobalOverrides({ prairiehub: false }, async () => {
      const listed = await questions.list.query();
      assert.equal(listed.find((q) => q.id === questionId)?.qid, qualifiedQid);
      const picker = await assessmentQuestions.courseQuestions.query();
      expect(picker.find((q) => q.id === questionId)).toMatchObject({
        qid: qualifiedQid,
        title: 'Question with preferences',
        linked_course_id: sourceCourseId,
      });
      await expect(
        questions.changeTopic.mutate({ questionIds: [questionId], topic: 'Another test' }),
      ).rejects.toThrow('not valid for this course');
      await expect(
        questions.addToAssessment.mutate({ ...input, questionIds: [local.id, unlinked.id] }),
      ).rejects.toThrow('not valid for this course');
      const added = await questions.addToAssessment.mutate(input);
      assert.deepEqual(added.results, [
        { assessmentId: assessment.id, changedCount: 2, skippedCount: 0 },
      ]);
      const retry = await questions.addToAssessment.mutate(input);
      assert.equal(retry.affectedAssessmentCount, 0);
    });

    const saved = (await fs.readJson(
      getAssessmentInfoJsonPath({
        course: destination,
        course_instance: courseInstance,
        assessment,
      }),
    )) as AssessmentJsonInput;
    assert.deepEqual(saved.zones?.at(-1)?.questions, [
      { id: syncUtil.MANUAL_GRADING_QUESTION_ID, manualPoints: 1 },
      { id: qualifiedQid, autoPoints: 1 },
    ]);
  }, 60_000);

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
