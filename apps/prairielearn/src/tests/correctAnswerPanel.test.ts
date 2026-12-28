import * as cheerio from 'cheerio';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import * as sqldb from '@prairielearn/postgres';

import { config } from '../lib/config.js';
import { selectQuestionByQid } from '../models/question.js';

import { fetchCheerio, parseInstanceQuestionId, saveOrGrade } from './helperClient.js';
import * as helperServer from './helperServer.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceUrl = `${siteUrl}/pl/course_instance/1`;

const fileData = [{ name: 'fib.py', contents: Buffer.from('solution').toString('base64') }];

async function savePreviewSubmission(
  qid: string,
  payload: Record<string, string>,
  files?: typeof fileData,
) {
  const question = await selectQuestionByQid({ qid, course_id: '1' });
  const res = await saveOrGrade(
    `${courseInstanceUrl}/instructor/question/${question.id}/preview`,
    payload,
    'save',
    files,
  );
  assert.equal(res.status, 200);
  const $ = cheerio.load(await res.text());
  assert.lengthOf($('[data-testid="submission-block"]'), 1);
  return $('.answer-body').closest('.grading-block');
}

async function fetchLiveAnswerPanel(
  questionTitle: string,
  payload: Record<string, string>,
  files?: typeof fileData,
) {
  const $assessments = await fetchCheerio(courseInstanceUrl);
  const assessmentPath = $assessments
    .$('a:contains("Homework for Internal, External, Manual grading methods")')
    .attr('href');
  const $assessment = await fetchCheerio(siteUrl + assessmentPath);
  const questionPath = $assessment.$(`a:contains("${questionTitle}")`).attr('href');
  const questionUrl = siteUrl + questionPath;

  const res = await saveOrGrade(questionUrl, payload, 'save', files);
  assert.equal(res.status, 200);
  const $question = cheerio.load(await res.text());

  // The correct answer is shown for homework questions once they are closed.
  await sqldb.execute(sql.close_instance_question, {
    instance_question_id: parseInstanceQuestionId(questionUrl),
  });

  const renderUrl = new URL(
    $question('.js-submission-body').first().attr('data-dynamic-render-url')!,
    siteUrl,
  );
  renderUrl.searchParams.set('render_score_panels', 'true');
  const panelsRes = await fetch(renderUrl);
  assert.equal(panelsRes.status, 200);
  const panels = (await panelsRes.json()) as { answerPanel: string | null };
  return panels.answerPanel;
}

describe('Correct answer panel', { timeout: 60_000 }, () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  describe('on page load', () => {
    it('is hidden when the answer is blank', async () => {
      const card = await savePreviewSubmission('manualGrade/codeUpload', {}, fileData);
      // The card must stay in the DOM so that live updates can reveal it.
      assert.lengthOf(card, 1);
      assert.isTrue(card.hasClass('d-none'));
    });

    it('is shown when the answer has content', async () => {
      const card = await savePreviewSubmission('addNumbers', { c: '1' });
      assert.lengthOf(card, 1);
      assert.isFalse(card.hasClass('d-none'));
    });

    it('is shown for v2 questions, which render their answer on the client', async () => {
      const card = await savePreviewSubmission('addVectors', {
        postData: JSON.stringify({ variant: {}, submittedAnswer: { wx: 1, wy: 1 } }),
      });
      assert.lengthOf(card, 1);
      assert.isFalse(card.hasClass('d-none'));
    });
  });

  describe('in live updates', () => {
    it('is omitted when the answer is blank', async () => {
      const answerPanel = await fetchLiveAnswerPanel(
        'Manual Grading: Fibonacci function, file upload',
        {},
        fileData,
      );
      assert.isNull(answerPanel);
    });

    it('is included when the answer has content', async () => {
      const answerPanel = await fetchLiveAnswerPanel('Internal Grading: Adding two numbers', {
        c: '1',
      });
      assert.isNotEmpty(answerPanel?.trim());
    });
  });
});
