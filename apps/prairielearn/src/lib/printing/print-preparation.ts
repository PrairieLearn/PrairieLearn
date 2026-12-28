import path from 'node:path';

import * as async from 'async';
import { load } from 'cheerio';
import { groupBy } from 'es-toolkit';
import { z } from 'zod';

import { FileAccessError } from '@prairielearn/path-utils';
import { loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';

import {
  selectPrintFormsForAssessment,
  selectRandomizablePrintFormIds,
} from '../../models/print-form.js';
import { ensureChunksForCourseAsync, getRuntimeDirectoryForCourse } from '../chunks.js';
import type { PrintPreparationQuestion } from '../client/printing/print-preparation.js';
import { readCourseFile } from '../course-files.js';
import { CourseSchema, PrintFormQuestionSchema, QuestionSchema } from '../db-types.js';

const sql = loadSqlEquiv(import.meta.url);

/** Keep multiple forms when question variants, selection, or ordering can differ. */
export async function assessmentHasPrintRandomization(assessmentId: string): Promise<boolean> {
  return await queryScalar(
    sql.select_has_randomization,
    { assessment_id: assessmentId },
    z.boolean(),
  );
}

export async function selectPrintPreparationForms(assessmentId: string) {
  const [forms, randomizableIds] = await Promise.all([
    selectPrintFormsForAssessment({ assessmentId }),
    selectRandomizablePrintFormIds(assessmentId),
  ]);
  const randomizable = new Set(randomizableIds);
  return forms.map((form) => ({
    ...form,
    has_randomizable_questions: randomizable.has(form.id),
  }));
}

/** These are review suggestions, not a guarantee that a question will work on paper. */
export function findPaperConcerns(html: string): string[] {
  const $ = load(html);
  $('pl-answer-panel, pl-submission-panel').remove();
  const concerns: string[] = [];
  const checks = [
    [
      'pl-file-upload, pl-image-capture',
      'Requests a file or image upload. Check that students can give their answer on paper.',
    ],
    [
      'pl-file-editor, pl-code-editor',
      'Uses a code editor. Check the starter code and space for a handwritten solution.',
    ],
    ['pl-workspace', 'Requires an online workspace. Provide a paper alternative.'],
    [
      'audio, video, iframe, pl-video, pl-audio',
      'Uses media or embedded content that cannot play on paper.',
    ],
    [
      'pl-file-download, pl-file-preview, a[download]',
      'Uses a downloadable file. Supply any required data with the printed assessment.',
    ],
    [
      'a[href^="http://"], a[href^="https://"]',
      'Links to an online resource. Check whether students need it to answer.',
    ],
    [
      'pl-drawing, pl-excalidraw',
      'Uses interactive drawing tools. Check that the task can be completed with a pencil.',
    ],
  ];
  for (const [selector, message] of checks) {
    if ($(selector).length > 0) concerns.push(message);
  }
  return concerns;
}

export async function inspectPrintPreparationQuestions(
  printFormId: string,
): Promise<PrintPreparationQuestion[]> {
  const rows = await queryRows(
    sql.select_questions,
    { print_form_id: printFormId },
    z.object({
      question: QuestionSchema,
      course: CourseSchema,
      print_form_question: PrintFormQuestionSchema,
    }),
  );
  const uniqueQuestions = new Map(rows.map((row) => [row.question.id, row]));
  const questionsByCourse = groupBy(
    [...uniqueQuestions.values()].filter(({ question }) => question.directory),
    ({ course }) => course.id,
  );
  // Download each course's chunks together so the chunk downloader can enforce
  // its concurrency limit across all of the selected questions.
  for (const [courseId, questions] of Object.entries(questionsByCourse)) {
    await ensureChunksForCourseAsync(
      courseId,
      questions.map(({ question }) => ({ type: 'question', questionId: question.id })),
    );
  }
  const inspected = await async.mapLimit(
    [...uniqueQuestions.values()],
    4,
    async ({ question, course }: (typeof rows)[number]): Promise<[string, string[]]> => {
      const concerns: string[] = [];
      if (question.workspace_image) {
        concerns.push('Requires an online workspace. Provide a paper alternative.');
      }
      if (question.directory) {
        try {
          const html = await readCourseFile(
            getRuntimeDirectoryForCourse(course),
            path.join('questions', question.directory, 'question.html'),
          );
          concerns.push(...findPaperConcerns(html));
        } catch (error) {
          if (
            !(error instanceof FileAccessError) &&
            !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
          ) {
            throw error;
          }
          concerns.push(
            'Could not check this question for printing issues. Review it in the preview before printing.',
          );
        }
      } else {
        concerns.push(
          'Could not check this question for printing issues. Review it in the preview before printing.',
        );
      }
      return [question.id, [...new Set(concerns)]];
    },
  );
  const concernsByQuestion = new Map(inspected);
  return rows.map(({ question, print_form_question }) => ({
    number: print_form_question.question_number,
    title: question.title ?? question.qid ?? `Question ${print_form_question.question_number}`,
    questionId: question.id,
    points: print_form_question.max_points,
    concerns: concernsByQuestion.get(question.id)!,
  }));
}
