import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { mapLimit } from 'async';
import { execa } from 'execa';
import { z } from 'zod';

import { loadSqlEquiv, queryScalar } from '@prairielearn/postgres';

import { type Course, type Question } from '../lib/db-types.js';
import { removeQidsFromAssessment } from '../lib/infoAssessment-edits.js';
import {
  selectAssessmentsReferencingQuestions,
  selectOptionalAssessmentInCourse,
} from '../models/assessment.js';
import { selectLiveQuestionsByIdsAndCourseId } from '../models/question.js';
import { type AssessmentJsonInput, AssessmentJsonSchema } from '../schemas/infoAssessment.js';
import { CourseJsonSchema } from '../schemas/infoCourse.js';
import { QuestionJsonSchema } from '../schemas/infoQuestion.js';

import { prepareLocalAssessmentStructure } from './assessmentEdit.js';
import { loadInfoFile } from './course-db.js';
import { isPrivateQuestion } from './questionAssessmentSync.js';
import {
  hasErroredAssessmentsReferencingQids,
  isQuestionQidEligibleForSync,
} from './questionSyncEligibility.js';

const sql = loadSqlEquiv(import.meta.url);

export interface QuestionDeletion {
  baseRevision: string;
  questions: Pick<Question, 'id' | 'uuid' | 'qid'>[];
}

export async function planQuestionDeletion({
  course,
  oldHash,
  newHash,
  deletion,
  sharingEnabled,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  deletion: QuestionDeletion;
  sharingEnabled: boolean;
}) {
  // A deletion can be replayed after fetching, but the first scoped processor
  // only covers the selected deletion and its own assessment rewrites.
  if (deletion.baseRevision !== oldHash || course.sync_errors) return null;
  const questionIds = deletion.questions.map(({ id }) => id);
  if (questionIds.length === 0) return null;
  const questions = await selectLiveQuestionsByIdsAndCourseId({
    course_id: course.id,
    question_ids: questionIds,
  });
  const expectedQuestions = new Map(deletion.questions.map((question) => [question.id, question]));
  if (questions.length !== expectedQuestions.size) return null;

  const gitOptions = { cwd: course.path, reject: false } as const;
  const readPreviousJson = async (file: string): Promise<unknown> => {
    const previous = await execa('git', ['show', `${oldHash}:./${file}`], gitOptions);
    if (previous.exitCode !== 0) return null;
    try {
      return JSON.parse(previous.stdout);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }
  };
  const [diff, tracked] = await Promise.all([
    execa(
      'git',
      ['diff', '--relative', '--no-renames', '--raw', '-z', oldHash, newHash, '--', '.'],
      gitOptions,
    ),
    execa('git', ['ls-files', '--stage', '-z', '--', '.'], gitOptions),
  ]);
  const entries = tracked.stdout.split('\0').filter(Boolean);
  if (
    diff.exitCode !== 0 ||
    tracked.exitCode !== 0 ||
    entries.some((entry) => /^(120000|160000) /.test(entry))
  ) {
    return null;
  }
  const trackedPaths = entries.map((entry) => entry.slice(entry.indexOf('\t') + 1));

  const roots = new Map<string, string>();
  for (const question of questions) {
    const { qid, uuid } = question;
    const expected = expectedQuestions.get(question.id);
    if (
      !qid ||
      !uuid ||
      expected?.qid !== qid ||
      expected.uuid !== uuid ||
      !isQuestionQidEligibleForSync(qid) ||
      !(await isPrivateQuestion(question))
    ) {
      return null;
    }
    const root = `questions/${qid}/`;
    const parsed = QuestionJsonSchema.safeParse(await readPreviousJson(`${root}info.json`));
    if (
      !parsed.success ||
      parsed.data.uuid.toLowerCase() !== uuid ||
      parsed.data.sharePublicly ||
      parsed.data.shareSourcePublicly ||
      parsed.data.sharingSets?.length ||
      trackedPaths.some((file) => file === root.slice(0, -1) || file.startsWith(root))
    ) {
      return null;
    }
    roots.set(root, qid);
  }

  const changes = diff.stdout.split('\0').filter(Boolean);
  const deletedInfoFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  for (let i = 0; i < changes.length; i += 2) {
    const file = changes[i + 1];
    const mode = changes[i];
    if (/^:(100644|100755) \1 [0-9a-f]+ [0-9a-f]+ M$/.test(mode)) {
      modifiedFiles.add(file);
      continue;
    }
    const root = [...roots.keys()].find((root) => file.startsWith(root));
    if (!root || !/^:100(?:644|755) 000000 [0-9a-f]+ [0-9a-f]+ D$/.test(mode)) {
      return null;
    }
    if (file === `${root}info.json`) deletedInfoFiles.add(file);
  }
  if (deletedInfoFiles.size !== roots.size) return null;

  const qids = [...roots.values()];
  const courseInfo = await loadInfoFile<unknown>({
    coursePath: course.path,
    filePath: 'infoCourse.json',
  });
  const parsedCourse = CourseJsonSchema.safeParse(courseInfo?.data);
  if (!parsedCourse.success || courseInfo?.errors.length) return null;
  if (
    await queryScalar(
      sql.would_change_question_catalog,
      {
        course_id: course.id,
        question_ids: questionIds,
        authored_tags: (parsedCourse.data.tags ?? []).map(({ name }) => name),
      },
      z.boolean(),
    )
  ) {
    return null;
  }
  const removedQids = new Set(qids);
  if (await hasErroredAssessmentsReferencingQids(course, removedQids, { requireReadable: true })) {
    return null;
  }
  const candidates = await selectAssessmentsReferencingQuestions({
    course_id: course.id,
    question_ids: questionIds,
  });
  if (candidates.length !== modifiedFiles.size) return null;
  const assessments = await mapLimit(
    candidates,
    8,
    async (candidate: (typeof candidates)[number]) => {
      const filePath = path.join(
        'courseInstances',
        candidate.course_instance_short_name,
        'assessments',
        candidate.assessment_directory,
        'infoAssessment.json',
      );
      if (!modifiedFiles.has(filePath)) return null;

      const [previous, current, target] = await Promise.all([
        readPreviousJson(filePath),
        loadInfoFile<unknown>({ coursePath: course.path, filePath }),
        selectOptionalAssessmentInCourse({
          course_id: course.id,
          assessment_id: candidate.assessment_id,
        }),
      ]);
      if (!AssessmentJsonSchema.safeParse(previous).success) return null;
      const expected = removeQidsFromAssessment(previous as AssessmentJsonInput, removedQids);
      if (expected.removedCount === 0 || !isDeepStrictEqual(expected.assessment, current?.data)) {
        return null;
      }
      const parsed = AssessmentJsonSchema.safeParse(current?.data);
      if (!target || !parsed.success) return null;
      return await prepareLocalAssessmentStructure({
        course,
        target,
        filePath,
        data: parsed.data,
        sharingEnabled,
      });
    },
  );
  if (assessments.some((assessment) => assessment == null)) return null;
  return { questionIds, qids, assessments: assessments.filter((assessment) => assessment != null) };
}
