import assert from 'node:assert';
import * as path from 'path';

import type { Response } from 'express';
import fs from 'fs-extra';

import * as error from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';

import * as chunks from './chunks.js';
import { QuestionSchema } from './db-types.js';
import { sendCourseFile } from './express/send-file.js';
import { APP_ROOT_PATH } from './paths.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);
const QUESTION_DEFAULTS_PATH = path.resolve(APP_ROOT_PATH, 'v2-question-servers');

interface QuestionFilePathInfo {
  /** The full path, including the filename, of the file to load */
  fullPath: string;
  /** The filename, excluding the path */
  effectiveFilename: string;
  /** The path, excluding the filename. */
  rootPath: string;
}

/**
 * Returns the full path for a file, as well as the effective filename and
 * the root path.
 *
 * Note that `fullPath === rootPath + '/' + effectiveFilename`.
 */
export async function questionFilePath(
  filename: string,
  questionDirectory: string,
  coursePath: string,
  question: any,
  caller: 'client' | 'server',
  nTemplates = 0,
): Promise<QuestionFilePathInfo> {
  const rootPath = path.join(coursePath, 'questions', questionDirectory);
  const fullPath = path.join(rootPath, filename);

  if (nTemplates > 10) {
    if (caller === 'client') throw new error.HttpStatusError(404, 'Not Found');
    throw new Error(`Template recursion exceeded maximum depth of 10: ${rootPath}`);
  }

  if (await fs.pathExists(fullPath)) {
    // Found the file!
    return {
      fullPath,
      effectiveFilename: filename,
      rootPath,
    };
  }

  if (question.template_directory) {
    // We have a template, try it
    const params = {
      course_id: question.course_id,
      directory: question.template_directory,
    };
    const templateQuestion = await sqldb.queryOptionalRow(
      sql.select_question,
      params,
      QuestionSchema,
    );
    if (templateQuestion === null) {
      if (caller === 'client') throw new error.HttpStatusError(404, 'Not Found');
      throw new error.HttpStatusError(
        500,
        `Could not find template question "${question.template_directory}" from question "${question.directory}"`,
      );
    }

    assert(templateQuestion.directory !== null, 'template question directory is required');

    return await questionFilePath(
      filename,
      templateQuestion.directory,
      coursePath,
      templateQuestion,
      caller,
      nTemplates + 1,
    );
  } else {
    // No template, try default files
    const filenameToSuffix: Record<string, string> = {
      'client.js': 'Client.js',
      'server.js': 'Server.js',
    };
    const suffix = filenameToSuffix[filename];

    if (!suffix) {
      // no default for this file type, so try clientFilesCourse
      const rootPathCourse = path.join(coursePath, 'clientFilesCourse');
      const fullPathCourse = path.join(rootPathCourse, filename);

      if (await fs.pathExists(fullPathCourse)) {
        return {
          fullPath: fullPathCourse,
          effectiveFilename: filename,
          rootPath: rootPathCourse,
        };
      } else {
        throw new error.HttpStatusError(404, 'Not Found');
      }
    } else if (caller === 'client' && question.type === 'Calculation') {
      // PrairieLearn bundles client scripts for other legacy question types, but
      // there's no CalculationClient.js. If neither the question nor its templates
      // provide client.js, there's no fallback to try.
      throw new error.HttpStatusError(404, 'Not Found');
    } else {
      const defaultFilename = question.type + suffix;
      const fullDefaultFilePath = path.join(QUESTION_DEFAULTS_PATH, defaultFilename);

      if (await fs.pathExists(fullDefaultFilePath)) {
        // Found a default file
        return {
          fullPath: fullDefaultFilePath,
          effectiveFilename: defaultFilename,
          rootPath: QUESTION_DEFAULTS_PATH,
        };
      } else {
        // No default file, give up
        throw new error.AugmentedError('File not found', {
          data: { fullPath, fullDefaultFilePath },
        });
      }
    }
  }
}

export async function sendLegacyQuestionFile(res: Response, filename: string) {
  const { course, question } = res.locals;
  const coursePath = chunks.getRuntimeDirectoryForCourse(course);
  const templates = await chunks.getTemplateQuestionIds(question);
  await chunks.ensureChunksForCourseAsync(
    course.id,
    [question.id, ...templates].map((questionId) => ({ type: 'question' as const, questionId })),
  );
  const { rootPath, effectiveFilename } = await questionFilePath(
    filename,
    question.directory,
    coursePath,
    question,
    'client',
  );
  if (rootPath === QUESTION_DEFAULTS_PATH) {
    res.sendFile(effectiveFilename, { root: rootPath });
    return;
  }
  await sendCourseFile(res, {
    coursePath,
    directory: path.relative(coursePath, rootPath),
    filename: effectiveFilename,
  });
}
