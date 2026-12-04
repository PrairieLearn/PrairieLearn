import path from 'node:path';

import { mapLimit } from 'async';
import { execa } from 'execa';
import { z } from 'zod';

import { type AssessmentClientFilesChange } from '../lib/chunks.js';
import { type Course } from '../lib/db-types.js';
import { selectOptionalAssessmentByPath } from '../models/assessment.js';
import { selectLiveQuestionsByQids } from '../models/question.js';

import { planRemoteAssessmentEdit } from './assessmentEdit.js';
import { type QuestionAssessmentChange } from './questionAssessmentSync.js';
import { type QuestionDeletion } from './questionDeleteSync.js';
import { type QuestionSyncChange } from './questionSync.js';

const assessmentPath = /^courseInstances\/(.+)\/assessments\/(.+)\/infoAssessment\.json$/;
const assessmentClientFilePath =
  /^(courseInstances\/(.+?)\/assessments\/(.+?))\/clientFilesAssessment\/.+$/;
const questionInfoPath = /^questions\/(.+)\/info\.json$/;
const jsonObject = z.record(z.string(), z.unknown());
const regularFileChange =
  /^:(?:100(?:644|755) 100(?:644|755) [0-9a-f]+ [0-9a-f]+ M|000000 100(?:644|755) [0-9a-f]+ [0-9a-f]+ A|100(?:644|755) 000000 [0-9a-f]+ [0-9a-f]+ D)$/;
type AssessmentNames = Pick<AssessmentClientFilesChange, 'courseInstanceName' | 'assessmentName'>;

export async function readCoursePullChanges(course: Course, oldHash: string, newHash: string) {
  const options = { cwd: course.path, reject: false } as const;
  const [ancestor, diff, tracked] = await Promise.all([
    execa('git', ['merge-base', '--is-ancestor', oldHash, newHash], options),
    execa(
      'git',
      [
        'diff',
        '--relative',
        '--no-renames',
        '--ignore-submodules=none',
        '--raw',
        '-z',
        oldHash,
        newHash,
        '--',
        '.',
      ],
      options,
    ),
    execa('git', ['ls-files', '--stage', '-z', '--', '.'], options),
  ]);
  if (
    ancestor.exitCode !== 0 ||
    diff.exitCode !== 0 ||
    tracked.exitCode !== 0 ||
    tracked.stdout.split('\0').some((entry) => /^(120000|160000) /.test(entry))
  ) {
    return null;
  }
  const assessmentPaths: string[] = [];
  const clientFilePaths: string[] = [];
  const clientFileAssessments = new Map<string, AssessmentNames>();
  const deletedQids: string[] = [];
  let addedQuestion = false;
  const entries = diff.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i += 2) {
    const [header, file] = [entries[i], entries[i + 1]];
    const clientFile = assessmentClientFilePath.exec(file);
    if (clientFile) {
      if (!regularFileChange.test(header)) return null;
      const [, directory, courseInstanceName, assessmentName] = clientFile;
      clientFileAssessments.set(directory, { courseInstanceName, assessmentName });
      clientFilePaths.push(file);
    } else if (assessmentPath.test(file)) {
      if (!/^:(100644|100755) \1 [0-9a-f]+ [0-9a-f]+ M$/.test(header)) return null;
      assessmentPaths.push(file);
    } else {
      if (!file.startsWith('questions/') || !regularFileChange.test(header)) return null;
      const qid = questionInfoPath.exec(file)?.[1];
      if (!qid) continue;
      if (header.endsWith(' D')) deletedQids.push(qid);
      if (header.endsWith(' A')) addedQuestion = true;
    }
  }
  const assessmentClientFiles: AssessmentClientFilesChange[] = [];
  if (clientFileAssessments.size > 0) {
    const trackedAssessmentPaths = new Set<string>();
    const directoriesWithClientFiles = new Set<string>();
    for (const entry of tracked.stdout.split('\0')) {
      const file = entry.slice(entry.indexOf('\t') + 1);
      if (file.endsWith('/infoAssessment.json')) trackedAssessmentPaths.add(file);
      const clientFile = assessmentClientFilePath.exec(file);
      if (clientFile && clientFileAssessments.has(clientFile[1])) {
        directoriesWithClientFiles.add(clientFile[1]);
      }
    }
    const plans = await mapLimit(
      [...clientFileAssessments],
      8,
      async ([directory, names]: [string, AssessmentNames]) => {
        if (!trackedAssessmentPaths.has(`${directory}/infoAssessment.json`)) return null;
        const target = await selectOptionalAssessmentByPath(
          course.id,
          names.courseInstanceName,
          names.assessmentName,
        );
        if (!target) return null;
        return {
          ...names,
          assessmentId: target.id,
          remove: !directoriesWithClientFiles.has(directory),
        };
      },
    );
    for (const plan of plans) {
      if (!plan) return null;
      assessmentClientFiles.push(plan);
    }
  }
  // An addition paired with a deletion is handled by the rename verifier.
  return {
    assessmentPaths,
    clientFilePaths,
    assessmentClientFiles,
    deletedQids: addedQuestion ? [] : deletedQids,
  };
}

export async function getRemoteQuestionDeletion(
  course: Course,
  baseRevision: string,
  qids: string[],
): Promise<QuestionDeletion | null> {
  const questions = await selectLiveQuestionsByQids(course.id, qids);
  if (questions.length !== qids.length) return null;
  return { baseRevision, questions: questions.map(({ id, qid, uuid }) => ({ id, qid, uuid })) };
}

export async function planRemoteAssessments({
  course,
  oldHash,
  newHash,
  files,
  changes,
  dependencies,
  sharingEnabled,
}: {
  course: Course;
  oldHash: string;
  newHash: string;
  files: string[];
  changes: QuestionSyncChange[];
  dependencies: QuestionAssessmentChange[];
  sharingEnabled: boolean;
}) {
  const renamed = new Set(
    changes.flatMap((change) => (change.kind === 'rename' ? change.assessmentPaths : [])),
  );
  const gradingQids = new Set(
    dependencies.filter((change) => change.gradingMethodChanged).map(({ qid }) => qid),
  );
  const proposedPreferences = new Map(
    dependencies
      .filter((change) => change.preferencesChanged)
      .map(({ qid, preferences }) => [qid, preferences]),
  );
  const readJson = async (revision: string, file: string) => {
    const result = await execa('git', ['show', `${revision}:./${file}`], {
      cwd: course.path,
      reject: false,
    });
    if (result.exitCode !== 0) return null;
    try {
      const parsed = jsonObject.safeParse(JSON.parse(result.stdout));
      return parsed.success ? parsed.data : null;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    }
  };
  const candidates = files.filter((file) => !renamed.has(file));
  const plans = await mapLimit(candidates, 8, async (file: string) => {
    const [, shortName, tid] = assessmentPath.exec(file)!;
    const [target, before, after] = await Promise.all([
      selectOptionalAssessmentByPath(course.id, shortName, tid),
      readJson(oldHash, file),
      readJson(newHash, file),
    ]);
    if (!target || !before || !after) return null;
    return await planRemoteAssessmentEdit({
      course,
      edit: { assessmentId: target.id, infoPath: path.join(course.path, file) },
      before,
      after,
      sharingEnabled,
      gradingQids,
      proposedPreferences,
    });
  });
  if (plans.some((plan) => plan == null)) return null;
  return plans.filter((plan) => plan != null);
}
