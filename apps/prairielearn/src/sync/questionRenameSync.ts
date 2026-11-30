import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { execa } from 'execa';
import fs from 'fs-extra';

import type { Course } from '../lib/db-types.js';
import { isDraftQid } from '../lib/draft-question.js';
import { renameQidInAssessment } from '../lib/infoAssessment-edits.js';
import { selectAssessmentsReferencingQuestions } from '../models/assessment.js';
import { selectOptionalQuestionByQid } from '../models/question.js';
import { type AssessmentJsonInput, AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { type QuestionJson, QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { loadInfoFile } from './course-db.js';
import {
  hasErroredAssessmentsReferencingQids,
  isQuestionQidEligibleForSync,
} from './questionSyncEligibility.js';
import { selectSharedQuestions } from './sharing.js';

/** Verifies a possible rename against the processed revision and the final checkout. */
export async function planQuestionRename({
  course,
  oldHash,
  newHash,
  oldQid,
  newQid,
  changes,
  allowAssessmentRecovery,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  oldQid: string;
  newQid: string;
  changes: ReadonlyMap<string, 'A' | 'D' | 'M'>;
  allowAssessmentRecovery: boolean;
}): Promise<{
  title: string;
  preferences: QuestionJson['preferences'];
  assessmentPaths: string[];
} | null> {
  if (isDraftQid(oldQid) || !isQuestionQidEligibleForSync(newQid)) return null;
  // Full discovery stops at the first info.json, hiding any question below it.
  for (let parent = path.dirname(newQid); parent !== '.'; parent = path.dirname(parent)) {
    if (await fs.pathExists(path.join(course.path, 'questions', parent, 'info.json'))) return null;
  }
  // Assessments with errors may have no active link to either QID.
  const qids = new Set(allowAssessmentRecovery ? [oldQid] : [oldQid, newQid]);
  if (await hasErroredAssessmentsReferencingQids(course, qids)) return null;
  if ((await selectSharedQuestions(course.id)).some((question) => question.qid === oldQid)) {
    return null;
  }
  const question = await selectOptionalQuestionByQid({ course_id: course.id, qid: oldQid });
  if (!question || question.sync_errors || question.share_source_publicly || !question.uuid) {
    return null;
  }
  const assessments = await selectAssessmentsReferencingQuestions({
    course_id: course.id,
    question_ids: [question.id],
  });
  // Assessment diagnostics can name the old QID. Full sync regenerates them from the rewritten file.
  if (assessments.some((assessment) => assessment.has_sync_diagnostics)) return null;
  const assessmentPaths = assessments.map((assessment) =>
    path.join(
      'courseInstances',
      assessment.course_instance_short_name,
      'assessments',
      assessment.assessment_directory,
      'infoAssessment.json',
    ),
  );

  const oldRoot = `questions/${oldQid}/`;
  const newRoot = `questions/${newQid}/`;
  const git = async (args: string[]) => (await execa('git', args, { cwd: course.path })).stdout;
  // Keep the same file layout, but allow content edits alongside the move.
  const oldTree = await git([
    'ls-tree',
    '--full-tree',
    '-r',
    '-z',
    `${oldHash}:./${oldRoot.slice(0, -1)}`,
  ]);
  const newTree = await git([
    'ls-tree',
    '--full-tree',
    '-r',
    '-z',
    `${newHash}:./${newRoot.slice(0, -1)}`,
  ]);
  const oldEntries = oldTree.split('\0').filter(Boolean);
  if (
    oldEntries.some((entry) => {
      const oldPath = `${oldRoot}${entry.slice(entry.indexOf('\t') + 1)}`;
      return changes.get(oldPath) !== 'D';
    })
  ) {
    return null;
  }
  const fileLayout = (tree: string) =>
    tree
      .split('\0')
      .filter(Boolean)
      .map(
        (entry) => `${entry.slice(0, entry.indexOf(' '))}\t${entry.slice(entry.indexOf('\t') + 1)}`,
      );
  if (!isDeepStrictEqual(fileLayout(oldTree), fileLayout(newTree))) return null;
  if (
    newTree
      .split('\0')
      .filter(Boolean)
      .some((entry) => changes.get(`${newRoot}${entry.slice(entry.indexOf('\t') + 1)}`) !== 'A')
  ) {
    return null;
  }
  const loaded = await loadInfoFile<Record<string, unknown>>({
    coursePath: course.path,
    filePath: `${newRoot}info.json`,
  });
  if (!loaded?.data || loaded.errors.length > 0) return null;
  const parsed = QuestionJsonSchema.safeParse(loaded.data);
  if (!parsed.success || parsed.data.uuid.toLowerCase() !== question.uuid.toLowerCase()) {
    return null;
  }
  const previousPaths = [`${oldRoot}info.json`, ...assessmentPaths];
  const { stdout: previousFiles } = await execa(
    'git',
    ['cat-file', '--batch=%(objectsize)', '-z'],
    {
      cwd: course.path,
      input: previousPaths.map((file) => `${oldHash}:./${file}\0`).join(''),
      encoding: 'buffer',
      stripFinalNewline: false,
    },
  );
  const previousBuffer = Buffer.from(previousFiles);
  let offset = 0;
  let previousJson: unknown[];
  try {
    previousJson = previousPaths.map(() => {
      const headerEnd = previousBuffer.indexOf(10, offset);
      const length = Number(previousBuffer.subarray(offset, headerEnd).toString());
      offset = headerEnd + 1;
      const json = JSON.parse(previousBuffer.subarray(offset, offset + length).toString());
      offset += length + 1;
      return json;
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // A previous sync can have recorded JSON errors; full sync must handle the repair.
    return null;
  }
  if (!QuestionJsonSchema.safeParse(previousJson[0]).success) return null;
  const oldMetadata = { ...(previousJson[0] as Record<string, unknown>) };
  delete oldMetadata.title;
  const newMetadata = { ...loaded.data };
  delete newMetadata.title;
  if (!isDeepStrictEqual(oldMetadata, newMetadata)) return null;

  const assessmentsValid = await Promise.all(
    assessmentPaths.map(async (file, index) => {
      if (!AssessmentJsonSchema.safeParse(previousJson[index + 1]).success) return false;
      const before = previousJson[index + 1] as AssessmentJsonInput;
      const after = await loadInfoFile<Record<string, unknown>>({
        coursePath: course.path,
        filePath: file,
      });
      if (!after?.data || after.errors.length > 0) return false;
      const expected = renameQidInAssessment(before, oldQid, newQid);
      return expected.renamedCount > 0 && isDeepStrictEqual(expected.assessment, after.data);
    }),
  );
  if (assessmentsValid.some((valid) => !valid)) return null;
  return { title: parsed.data.title, preferences: parsed.data.preferences, assessmentPaths };
}
