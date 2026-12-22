import assert from 'node:assert';
import { access } from 'node:fs/promises';
import * as path from 'node:path';

import type { Response } from 'express';

import * as error from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';

import * as chunks from './chunks.js';
import { type Question, QuestionSchema } from './db-types.js';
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

async function questionFileExists(fullPath: string) {
  try {
    await access(fullPath);
    return true;
  } catch (err) {
    if (
      err instanceof Error &&
      'code' in err &&
      (err.code === 'ENOENT' ||
        err.code === 'ENOTDIR' ||
        err.code === 'ELOOP' ||
        err.code === 'ENAMETOOLONG' ||
        err.code === 'ERR_INVALID_ARG_VALUE')
    ) {
      return false;
    }
    throw err;
  }
}

/**
 * Returns a resolved file or a course content error. Infrastructure errors
 * propagate to the caller.
 *
 * Note that `fullPath === rootPath + '/' + effectiveFilename`.
 */
export async function questionFilePath(
  filename: string,
  questionDirectory: string,
  coursePath: string,
  question: Question,
  nTemplates = 0,
): Promise<QuestionFilePathInfo | { error: Error }> {
  const rootPath = path.join(coursePath, 'questions', questionDirectory);
  const fullPath = path.join(rootPath, filename);

  if (nTemplates > 10) {
    return {
      error: new Error(`Template recursion exceeded maximum depth of 10: ${questionDirectory}`),
    };
  }

  if (await questionFileExists(fullPath)) {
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
      return {
        error: new Error(
          `Could not find template question "${question.template_directory}" from question "${questionDirectory}"`,
        ),
      };
    }

    assert(templateQuestion.directory !== null, 'template question directory is required');

    return await questionFilePath(
      filename,
      templateQuestion.directory,
      coursePath,
      templateQuestion,
      nTemplates + 1,
    );
  }

  if (filename !== 'client.js' && filename !== 'server.js') {
    const rootPathCourse = path.join(coursePath, 'clientFilesCourse');
    const fullPathCourse = path.join(rootPathCourse, filename);
    if (await questionFileExists(fullPathCourse)) {
      return { fullPath: fullPathCourse, effectiveFilename: filename, rootPath: rootPathCourse };
    }
  } else if (
    question.type &&
    ['MultipleChoice', 'Checkbox', 'MultipleTrueFalse', 'File'].includes(question.type)
  ) {
    const suffix = filename === 'client.js' ? 'Client.js' : 'Server.js';
    const defaultFilename = question.type + suffix;
    const fullDefaultFilePath = path.join(QUESTION_DEFAULTS_PATH, defaultFilename);
    // These defaults ship with PrairieLearn, so failures here are platform errors.
    await access(fullDefaultFilePath);
    return {
      fullPath: fullDefaultFilePath,
      effectiveFilename: defaultFilename,
      rootPath: QUESTION_DEFAULTS_PATH,
    };
  }

  return { error: new Error(`Could not find "${filename}" in question "${questionDirectory}"`) };
}

export async function sendLegacyQuestionFile(res: Response, filename: string) {
  const { course, question } = res.locals;
  const coursePath = chunks.getRuntimeDirectoryForCourse(course);
  const templates = await chunks.getTemplateQuestionIds(question);
  await chunks.ensureChunksForCourseAsync(
    course.id,
    [question.id, ...templates].map((questionId) => ({ type: 'question' as const, questionId })),
  );
  const file = await questionFilePath(filename, question.directory, coursePath, question);
  if ('error' in file) {
    throw new error.HttpStatusError(404, 'Not Found');
  }
  const { rootPath, effectiveFilename } = file;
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
