import { afterAll, assert, beforeAll, beforeEach, describe, it } from 'vitest';

import { execute, loadSqlEquiv } from '@prairielearn/postgres';

import { config } from '../lib/config.js';
import type { Course } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { EXAMPLE_COURSE_PATH, TEST_COURSE_PATH } from '../lib/paths.js';
import {
  selectCourseByShortName,
  selectOrInsertCourseByPath,
  updateCourseSharingName,
} from '../models/course.js';
import { selectQuestionByQid, updateQuestion } from '../models/question.js';
import { selectUserByUid } from '../models/user.js';

import { fetchCheerio } from './helperClient.js';
import * as helperServer from './helperServer.js';

const siteUrl = `http://localhost:${config.serverPort}`;
const hubPath = '/pl/public/hub';
const hubUrl = siteUrl + hubPath;
const sql = loadSqlEquiv(import.meta.url);

describe('Content Hub', () => {
  let course: Course;

  beforeAll(async () => {
    await helperServer.before([TEST_COURSE_PATH, EXAMPLE_COURSE_PATH])();
    course = await selectCourseByShortName('QA 101');
    await updateCourseSharingName({ course_id: course.id, sharing_name: 'hub-test' });
  });
  afterAll(helperServer.after);

  beforeEach(async () => {
    await features.enable('prairiehub');
    await features.enable('question-sharing', { institution_id: course.institution_id });
  });

  it('gates the Home link and direct access with the same flag', async () => {
    await features.disable('prairiehub');
    const disabledHome = await fetchCheerio(`${siteUrl}/pl`);
    assert.lengthOf(disabledHome.$(`a[href="${hubPath}"]`), 0);
    assert.equal((await fetch(hubUrl)).status, 404);

    const user = await selectUserByUid('dev@example.com');
    const context = { user_id: user.id };
    await features.enable('prairiehub', context);
    try {
      const enabledHome = await fetchCheerio(`${siteUrl}/pl`);
      assert.lengthOf(enabledHome.$(`a[href="${hubPath}"]`), 1);
      assert.equal((await fetch(hubUrl)).status, 200);

      const exam = { headers: { Cookie: 'pl_test_mode=Exam' } };
      const examHome = await fetchCheerio(`${siteUrl}/pl`, exam);
      assert.lengthOf(examHome.$(`a[href="${hubPath}"]`), 0);
      assert.equal((await fetch(hubUrl, exam)).status, 403);
    } finally {
      await features.delete('prairiehub', context);
    }
  });

  it('links both forms of public questions to their previews and omits sharing-set-only questions', async () => {
    for (const [qid, visible] of [
      ['questionPreferences', true],
      ['partialCredit1', true],
      ['addNumbers', false],
    ] as const) {
      const question = await selectQuestionByQid({ course_id: course.id, qid });
      const hub = await fetchCheerio(`${hubUrl}?${new URLSearchParams({ q: question.title! })}`);
      assert.equal(hub.status, 200);
      const href = `/pl/public/course/${course.id}/question/${question.id}/preview`;
      assert.equal(hub.$(`a[href="${href}"]`).length > 0, visible, qid);
    }
  });

  it('keeps the filters when paging and disables navigation at the ends', async () => {
    const exampleCourse = await selectCourseByShortName('XC 101');
    const params = new URLSearchParams({ q: 'e', course: exampleCourse.id, type: 'template' });
    const first = await fetchCheerio(`${hubUrl}?${params}`);
    assert.equal(first.$('button.page-link:disabled').text(), 'Previous');
    assert.equal(first.$('[aria-current="page"]').text().trim(), 'Page 1 of 2');
    const next = first.$('a[rel="next"]').attr('href');
    assert.isDefined(next);
    const url = new URL(next, hubUrl);
    assert.equal(url.searchParams.get('q'), 'e');
    assert.equal(url.searchParams.get('course'), exampleCourse.id);
    assert.equal(url.searchParams.get('type'), 'template');
    const second = await fetchCheerio(url);
    assert.equal(second.status, 200);
    const firstLinks = first
      .$('article a')
      .map((_, a) => first.$(a).attr('href'))
      .get();
    const secondLinks = second
      .$('article a')
      .map((_, a) => second.$(a).attr('href'))
      .get();
    assert.isNotEmpty(secondLinks);
    assert.isEmpty(firstLinks.filter((link) => secondLinks.includes(link)));
    assert.lengthOf(second.$('a[rel="prev"]'), 1);
    assert.equal(second.$('[aria-current="page"]').text().trim(), 'Page 2 of 2');
    assert.equal(second.$('button.page-link:disabled').text(), 'Next');
  });

  it('counts types within the title and course filters and can clear all filters', async () => {
    const params = new URLSearchParams({ q: 'alpine', course: course.id, type: 'autograder' });
    const hub = await fetchCheerio(`${hubUrl}?${params}`);
    assert.equal(hub.status, 200);
    assert.equal(hub.$('select[name="course"] option:selected').text(), 'QA 101');
    assert.equal(hub.$('input[name="q"]').val(), 'alpine');
    assert.equal(hub.$('button[name="type"][aria-pressed="true"]').text(), 'Autograder (3)');
    assert.equal(hub.$('button[value="all"]').text(), 'All (3)');
    assert.equal(hub.$('button[value="template"]').text(), 'Template (0)');
    assert.equal(hub.$('button[value="element"]').text(), 'Element (0)');
    assert.lengthOf(hub.$('article a'), 3);
    assert.include(hub.$('main').text(), '3 questions');

    params.set('type', 'template');
    const empty = await fetchCheerio(`${hubUrl}?${params}`);
    assert.equal(empty.$('button[value="all"]').text(), 'All (3)');
    assert.equal(empty.$('button[value="autograder"]').text(), 'Autograder (3)');
    assert.lengthOf(empty.$('article a'), 0);
    assert.include(empty.$('main').text(), 'No questions match your filters.');
    assert.equal(
      empty
        .$('a')
        .filter((_, link) => empty.$(link).text() === 'Clear filters')
        .attr('href'),
      hubPath,
    );
  });

  it('searches titles case-insensitively and opens a matching preview', async () => {
    const hub = await fetchCheerio(`${hubUrl}?q=PARTIAL+credit+1`);
    assert.equal(hub.status, 200);
    assert.include(hub.$('main').text(), 'Partial credit 1');
    assert.notInclude(hub.$('main').text(), 'Question with preferences');

    const link = hub.$('a[href$="/preview"]').first().attr('href');
    assert.isDefined(link);
    const preview = await fetchCheerio(new URL(link, siteUrl));
    assert.equal(preview.status, 200);
    assert.include(preview.$('body').text(), 'What percentage score would you like');

    const empty = await fetchCheerio(`${hubUrl}?q=missing-hub-question`);
    assert.equal(empty.status, 200);
    assert.lengthOf(empty.$('a[href$="/preview"]'), 0);
  });

  it('shows the number of distinct institutions with copies on the question card', async () => {
    const question = await selectQuestionByQid({ course_id: course.id, qid: 'partialCredit1' });
    const href = `/pl/public/course/${course.id}/question/${question.id}/preview`;
    const searchUrl = `${hubUrl}?q=partial+credit+1`;
    const before = await fetchCheerio(searchUrl);
    assert.include(before.$(`a[href="${href}"]`).text(), 'Copied by 0 institutions');

    const exampleCourse = await selectCourseByShortName('XC 101');
    const anotherCourse = await selectOrInsertCourseByPath('/hub-adopter');
    await execute(sql.insert_question_copies, {
      source_question_id: question.id,
      destination_course_ids: [exampleCourse.id, anotherCourse.id],
    });

    const after = await fetchCheerio(searchUrl);
    assert.equal(after.status, 200);
    assert.match(after.$(`a[href="${href}"]`).text().trim(), /Copied by 1 institution$/);
  });

  it('honors a source course disabling sharing even when the institution enables it', async () => {
    const context = { institution_id: course.institution_id, course_id: course.id };
    await features.disable('question-sharing', context);
    try {
      const hub = await fetchCheerio(hubUrl);
      assert.equal(hub.status, 200);
      assert.lengthOf(hub.$(`a[href^="/pl/public/course/${course.id}/question/"]`), 0);
      assert.isAbove(hub.$('a[href$="/preview"]').length, 0);
    } finally {
      await features.delete('question-sharing', context);
    }
  });

  it('omits workspace questions when public workspace previews are disabled', async () => {
    const context = { institution_id: course.institution_id, course_id: course.id };
    const question = await selectQuestionByQid({ course_id: course.id, qid: 'variantAccess' });
    const href = `/pl/public/course/${course.id}/question/${question.id}/preview`;
    const searchUrl = `${hubUrl}?${new URLSearchParams({ q: question.title! })}`;
    const hub = await fetchCheerio(searchUrl);
    assert.isAbove(hub.$(`a[href="${href}"]`).length, 0);
    await features.enable('disable-public-workspaces', context);
    try {
      const filtered = await fetchCheerio(searchUrl);
      assert.equal(filtered.status, 200);
      assert.lengthOf(filtered.$(`a[href="${href}"]`), 0);
    } finally {
      await features.delete('disable-public-workspaces', context);
    }
  });

  it('removes a question when it is unshared or deleted', async () => {
    const question = await selectQuestionByQid({ course_id: course.id, qid: 'orderBlocks' });
    const href = `/pl/public/course/${course.id}/question/${question.id}/preview`;
    const searchUrl = `${hubUrl}?${new URLSearchParams({ q: question.title! })}`;
    const original = await fetchCheerio(searchUrl);
    assert.lengthOf(original.$(`a[href="${href}"]`), 1);
    try {
      await updateQuestion({
        question_id: question.id,
        patch: { share_publicly: false, share_source_publicly: false },
      });
      const unshared = await fetchCheerio(searchUrl);
      assert.equal(unshared.status, 200);
      assert.lengthOf(unshared.$(`a[href="${href}"]`), 0);

      await updateQuestion({
        question_id: question.id,
        patch: { share_publicly: true, share_source_publicly: true, deleted_at: new Date() },
      });
      const deleted = await fetchCheerio(searchUrl);
      assert.equal(deleted.status, 200);
      assert.lengthOf(deleted.$(`a[href="${href}"]`), 0);
    } finally {
      await updateQuestion({
        question_id: question.id,
        patch: {
          share_publicly: question.share_publicly,
          share_source_publicly: question.share_source_publicly,
          deleted_at: question.deleted_at,
        },
      });
    }
  });
});
