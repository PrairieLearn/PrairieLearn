import { readFile } from 'node:fs/promises';

import { PDFDocument, PDFName, PDFNumber, degrees } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow, queryRows, queryScalar } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { getFromS3 } from '../lib/aws.js';
import { getAssessmentQuestionTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import type { Assessment } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { getFileStoreS3Bucket } from '../lib/file-store.js';
import type { DraftChange, GradingVersion, ManualGradeDraft } from '../lib/manual-grading-draft.js';
import {
  selectRubricData,
  updateAssessmentQuestionRubric,
  updateInstanceQuestionScore,
} from '../lib/manualGrading.js';
import {
  type AnnotationChanges,
  diffAnnotations,
} from '../lib/submission-file-annotations/changes.js';
import { type AnnotationDocument, createDocument } from '../lib/submission-file-annotations/pdf.js';
import { describeSubmissionPdf } from '../lib/submission-file-annotations/prepare.js';
import type { SubmissionFileAnnotationVersion } from '../lib/submission-files.js';
import { selectAssessmentQuestionById } from '../models/assessment-question.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../models/course-permissions.js';
import { ManualGradingConflict, selectManualGradingState } from '../models/manual-grading-draft.js';
import { listManualGradingHistory } from '../models/manual-grading-publication.js';
import {
  listPublishedSubmissionFileAnnotations,
  selectOptionalPublishedFileAnnotation,
  selectOptionalPublishedFileAnnotationPdf,
} from '../models/submission-file-annotation-revision.js';
import {
  selectSubmissionFileAnnotationPreviewPdf,
  selectSubmissionFileAnnotationVersions,
} from '../models/submission-file-annotation.js';
import { createAssessmentQuestionTrpcClient } from '../trpc/assessmentQuestion/client.js';

import * as helperServer from './helperServer.js';
import { cleanTestAnnotationPdfs } from './utils/annotation-pdfs.js';
import { withUser } from './utils/auth.js';

const sql = loadSqlEquiv(import.meta.url);
const fixtureSchema = z.object({
  variant_id: IdSchema,
  instance_question_id: IdSchema,
  assessment_question_id: IdSchema,
});

function setSubmittedAnswer(submissionId: string, submittedAnswer: Record<string, unknown>) {
  return execute(sql.update_submitted_answer, {
    submission_id: submissionId,
    submitted_answer: JSON.stringify(submittedAnswer),
  });
}

function getGradingState(submission_id: string) {
  return queryRow(sql.select_grading_state, { submission_id }, z.record(z.string(), z.unknown()));
}

function annotationAudits(submission_id: string) {
  const row = z.looseObject({ revision: z.number(), annotations: z.array(z.unknown()) });
  return queryRows(
    sql.select_annotation_audits,
    { submission_id },
    z.object({
      action: z.string(),
      file_name: z.string(),
      old_row: row.nullable(),
      new_row: row,
    }),
  );
}

const draftGrade: ManualGradeDraft = {
  manualPoints: '2',
  manualPercentage: '50',
  autoPoints: '0',
  autoPercentage: '0',
  autoEditing: false,
  adjustmentPoints: '',
  adjustmentPercentage: '',
  selectedRubricItemIds: [],
  feedback: 'Explain the first step.',
};

const note = {
  id: 'rubric-note',
  kind: 'text' as const,
  text: 'Show your reasoning',
  x: 10,
  y: 12,
  width: 125,
  height: 25,
  points: [],
  color: '#000000',
  strokeWidth: 1,
  fontSize: 15,
  scaleX: 1,
  scaleY: 1,
  rotation: 0,
};

describe('submission file annotation grading', () => {
  let assessment: Assessment;
  let fixture: z.infer<typeof fixtureSchema>;
  let otherFixture: z.infer<typeof fixtureSchema>;
  let pdfBytes: Buffer;
  let empty: AnnotationDocument;
  let answer: { _files: { name: string; contents: string }[] };

  beforeAll(helperServer.before());
  afterAll(helperServer.after);
  afterAll(() =>
    cleanTestAnnotationPdfs(fixture.instance_question_id, otherFixture.instance_question_id),
  );
  beforeAll(async () => {
    await features.enable('submission-file-annotations');
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    page.setCropBox(20, 30, 500, 600);
    page.setRotation(degrees(90));
    page.node.set(PDFName.of('UserUnit'), PDFNumber.of(2));
    pdfBytes = Buffer.from(await pdf.save());
    const { fingerprint } = await describeSubmissionPdf(pdfBytes);
    empty = createDocument(fingerprint, 'answer.pdf', [
      { width: 1200, height: 1000, rotation: 90 },
    ]);
    answer = {
      _files: ['answer.pdf', 'copy.pdf'].map((name) => ({
        name,
        contents: pdfBytes.toString('base64'),
      })),
    };
    assessment = await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw21-annotatedAnswers',
    });
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment,
      user_id: '1',
      authn_user_id: '1',
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    [fixture, otherFixture] = await queryRows(
      sql.insert_variants,
      { assessment_instance_id: assessmentInstanceId },
      fixtureSchema,
    );
  });

  async function submit(
    target: z.infer<typeof fixtureSchema> = fixture,
    submitted_answer: Record<string, unknown> = answer,
    authnUserId = '1',
  ) {
    const {
      variant_id: variantId,
      assessment_question_id: assessmentQuestionId,
      instance_question_id: instanceQuestionId,
    } = target;
    const submissionId = await queryScalar(
      sql.insert_submission,
      { variant_id: variantId, submitted_answer: JSON.stringify(submitted_answer) },
      IdSchema,
    );
    const ids = { courseInstanceId: '1', assessmentId: assessment.id, assessmentQuestionId };
    const { submissionFileAnnotations: files, manualGradingDrafts: drafts } =
      createAssessmentQuestionTrpcClient({
        ...ids,
        urlBase: `http://localhost:${config.serverPort}`,
        csrfToken: generatePrefixCsrfToken(
          { url: getAssessmentQuestionTrpcUrl(ids), authn_user_id: authnUserId },
          config.secretKey,
        ),
      });
    return {
      submissionId,
      files,
      load: (fileName = 'answer.pdf') => files.load.query({ submissionId, fileName }),
      save: (
        expectedRevision: number,
        changes: AnnotationChanges,
        draft?: DraftChange,
        { fileName = 'answer.pdf', sourceSha256 = empty.document.fingerprint } = {},
      ) =>
        files.save.mutate({
          submissionId,
          fileName,
          sourceSha256,
          expectedRevision,
          changes,
          draft,
        }),
      versions: () =>
        selectSubmissionFileAnnotationVersions({ id: submissionId, submitted_answer }),
      state: () => selectManualGradingState({ submissionId, assessmentQuestionId }),
      saveGrade: (draft: DraftChange) => drafts.save.mutate({ submissionId, draft }),
      discard: (expected: GradingVersion) => drafts.discard.mutate({ submissionId, expected }),
      graded: () => getGradingState(submissionId),
      list: () => listPublishedSubmissionFileAnnotations([submissionId]),
      student: (revisionId: string) => ({
        view: 'student' as const,
        variantId,
        instanceQuestionId,
        submissionId,
        revisionId,
      }),
      grade: ({
        expected,
        versions,
        modifiedAt = null,
      }: {
        expected?: GradingVersion;
        versions?: SubmissionFileAnnotationVersion[];
        modifiedAt?: Date | null;
      } = {}) =>
        updateInstanceQuestionScore({
          assessment,
          instance_question_id: instanceQuestionId,
          submission_id: submissionId,
          authn_user_id: '1',
          check_modified_at: modifiedAt,
          score: { manual_points: expected ? 0 : 1 },
          draft: expected && { assessmentQuestionId, expected, usePercentage: false },
          fileAnnotationVersions: versions,
        }),
    };
  }

  async function setRubric(
    target: z.infer<typeof fixtureSchema>,
    items: { description: string; id?: string }[],
  ) {
    await updateAssessmentQuestionRubric({
      assessment,
      assessment_question_id: target.assessment_question_id,
      use_rubric: true,
      replace_auto_points: false,
      starting_points: 4,
      min_points: 0,
      max_extra_points: 0,
      rubric_items: items.map((item, order) => ({
        ...item,
        order,
        points: -1,
        always_show_to_students: false,
      })),
      tag_for_manual_grading: false,
      grader_guidelines: null,
      authn_user_id: '1',
    });
    const rubric = await selectRubricData({
      assessment_question: await selectAssessmentQuestionById(target.assessment_question_id),
    });
    return rubric!.rubric_items.map(({ rubric_item }) => ({
      rubricItemId: rubric_item.id,
      description: rubric_item.description,
    }));
  }

  const conflict = { data: { code: 'CONFLICT' } };
  const forbidden = { data: { code: 'FORBIDDEN' } };
  const invalid = { data: { code: 'BAD_REQUEST' } };
  const addNote = { upsert: [{ page: 1, index: 0, annotation: note }], remove: [] };
  const clearNote = { upsert: [], remove: [note.id] };

  test('saves and audits individual PDF marks against the reviewed page and revision', async () => {
    const sub = await submit();
    const before = await sub.graded();
    await expect(sub.save(0, addNote)).rejects.toMatchObject(conflict);
    await sub.load();
    const keep = { ...note, id: 'unrelated', text: 'Keep this comment' };
    const edited = { ...note, text: 'Explain this step.' };
    const entry = (annotation: typeof note, index = 1) => ({ page: 1, index, annotation });
    const edit = { upsert: [entry(edited)], remove: [] };
    await expect(
      sub.save(0, { upsert: [{ ...entry(note, 0), page: 2 }], remove: [] }),
    ).rejects.toMatchObject(invalid);
    await expect(sub.save(0, { upsert: [], remove: [], imageRotation: 0 })).rejects.toMatchObject(
      invalid,
    );
    await sub.save(0, { upsert: [entry(keep, 0), entry(note)], remove: [] });
    await expect(sub.save(0, edit)).rejects.toMatchObject(conflict);
    expect(await sub.save(1, { upsert: [], remove: [] })).toEqual({ revision: 1 });
    await sub.save(1, edit);
    expect((await sub.load()).document?.annotations).toEqual({ 1: [keep, edited] });
    await sub.save(2, clearNote);
    expect((await sub.load()).document).toEqual({ ...empty, annotations: { 1: [keep] } });
    await expect(sub.save(0, addNote, undefined, { fileName: 'copy.pdf' })).rejects.toMatchObject(
      conflict,
    );
    expect((await sub.load('copy.pdf')).document).toBeNull();
    expect(await sub.graded()).toEqual(before);
    const audits = await annotationAudits(sub.submissionId);
    expect(audits).toMatchObject([
      {
        action: 'insert',
        old_row: null,
        new_row: { revision: 1, annotations: [entry(keep, 0), entry(note)] },
      },
      {
        action: 'update',
        old_row: { revision: 1, annotations: [entry(note)] },
        new_row: { revision: 2, annotations: [entry(edited)] },
      },
      {
        action: 'update',
        old_row: { revision: 2, annotations: [entry(edited)] },
        new_row: { revision: 3, annotations: [] },
      },
    ]);
    for (const { old_row, new_row } of audits) {
      expect(new_row).not.toHaveProperty('document');
      expect(old_row ?? {}).not.toHaveProperty('document');
    }
  });

  test('distinguishes clearing feedback from score-only changes and rejects replaced uploads', async () => {
    const sub = await submit(otherFixture);
    const submission_id = sub.submissionId;
    const history = () =>
      listPublishedSubmissionFileAnnotations([submission_id], {
        instanceQuestionId: otherFixture.instance_question_id,
      });
    await sub.load();
    await sub.save(0, addNote);
    await execute(sql.add_legacy_feedback_source, { submission_id, file_name: 'answer.pdf' });
    const before = await sub.graded();
    await expect(sub.grade({ versions: [] })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await sub.graded()).toEqual(before);
    const versions = await sub.versions();
    expect((await sub.grade({ versions, modifiedAt: new Date(0) })).modified_at_conflict).toBe(
      true,
    );
    expect(await sub.list()).toEqual([]);
    await sub.grade({ versions });
    const [published] = await sub.list();
    const scope = sub.student(published.id);
    expect((await selectOptionalPublishedFileAnnotation(scope))?.document).toEqual({
      ...empty,
      annotations: { 1: [note] },
    });
    const replacement = await PDFDocument.create();
    replacement.addPage([612, 792]);
    const contents = Buffer.from(await replacement.save()).toString('base64');
    await setSubmittedAnswer(submission_id, { _files: [{ name: 'answer.pdf', contents }] });
    expect((await sub.load()).document).toBeNull();
    await expect(sub.save(1, clearNote)).rejects.toMatchObject(conflict);
    await expect(sub.grade({ versions })).rejects.toMatchObject({ code: 'CONFLICT' });
    const publishedPdf = await selectOptionalPublishedFileAnnotationPdf(scope);
    expect(await getFromS3(getFileStoreS3Bucket(), publishedPdf!.pdf_key, true)).toEqual(pdfBytes);
    await setSubmittedAnswer(submission_id, answer);

    await sub.grade();
    expect(await sub.list()).toEqual([published]);
    await sub.save(1, clearNote);
    expect(await history()).toEqual([published]);
    expect(await sub.list()).toEqual([published]);
    await sub.grade({ versions: await sub.versions() });
    expect(await sub.list()).toEqual([]);
    expect(await history()).toEqual([]);
    expect(await selectOptionalPublishedFileAnnotationPdf(scope)).toBeNull();
  });

  test('shares the image PDF across submissions and keeps rotations and marks separate', async () => {
    const png = await readFile(
      new URL(
        '../../../../testCourse/questions/positionTimeGraph/clientFilesQuestion/graph.png',
        import.meta.url,
      ),
    );
    const fileName = 'graph.png';
    const contents = png.toString('base64');
    const sub = await submit(fixture, { _files: [{ name: fileName, contents }] });
    const copy = await submit(otherFixture, { _files: [{ name: 'copy.png', contents }] });
    const [first, second] = await Promise.all([sub.load(fileName), copy.load('copy.png')]);
    expect(second).toEqual(first);
    const { sourceSha256 } = first;
    const save = (revision: number, changes: AnnotationChanges) =>
      sub.save(revision, changes, undefined, { fileName, sourceSha256 });
    const rotate = { upsert: [], remove: [], imageRotation: 90 as const };
    await save(0, rotate);
    expect(await save(1, rotate)).toEqual({ revision: 1 });
    expect(await copy.load('copy.png')).toEqual(second);
    await cleanTestAnnotationPdfs(otherFixture.instance_question_id);
    await sub.grade({ versions: await sub.versions() });
    expect(await sub.list()).toEqual([]);
    const preview = await selectSubmissionFileAnnotationPreviewPdf(
      {
        submissionId: sub.submissionId,
        fileName,
        courseInstanceId: '1',
        assessmentId: assessment.id,
        assessmentQuestionId: fixture.assessment_question_id,
      },
      sourceSha256,
    );
    expect(preview!.pdf_key).toContain(`/image/${sourceSha256}.pdf`);
    const pdf = await getFromS3(getFileStoreS3Bucket(), preview!.pdf_key, true);
    const { fingerprint, pages } = await describeSubmissionPdf(pdf);
    const rotated = {
      ...createDocument(fingerprint, 'graph.pdf', pages),
      imageRotation: 90,
    };
    expect((await sub.load(fileName)).document).toEqual(rotated);
    await save(1, addNote);
    expect(await sub.list()).toEqual([]);
    await sub.grade({ versions: await sub.versions() });
    const [revision] = await sub.list();
    const scope = sub.student(revision.id);
    await save(2, { ...rotate, imageRotation: 0 });
    expect((await selectOptionalPublishedFileAnnotation(scope))?.document).toEqual({
      ...rotated,
      annotations: { 1: [note] },
    });
    expect(await selectOptionalPublishedFileAnnotationPdf(scope)).toEqual(preview);
    expect((await annotationAudits(sub.submissionId)).at(-1)).toMatchObject({
      old_row: { revision: 2, imageRotation: 90, annotations: [] },
      new_row: { revision: 3, imageRotation: 0, annotations: [] },
    });
  });

  describe('with manual grading drafts', () => {
    beforeAll(() => features.enable('manual-grading-drafts'));
    afterAll(() => features.disable('manual-grading-drafts'));

    test('shares a revision across grades and files and rolls back stale edits', async () => {
      const sub = await submit();
      const before = await sub.graded();
      const first = { ...(await sub.state()), grade: draftGrade };
      const saved = await sub.saveGrade(first);
      const grade = { ...draftGrade, feedback: 'See my note.' };
      const draft = { ...first, grade, revision: saved.draftRevision };
      await expect(sub.save(0, addNote)).rejects.toMatchObject(conflict);
      await expect(sub.save(0, addNote, first)).rejects.toMatchObject(conflict);
      expect((await sub.load()).document).toBeNull();
      const combined = await sub.save(0, addNote, draft);
      const current = await sub.state();
      expect(current).toMatchObject({ grade, revision: saved.draftRevision + 1 });
      expect(combined.draftRevision).toBe(current.revision);
      expect((await sub.load()).document?.annotations).toEqual({ 1: [note] });
      await expect(sub.saveGrade(draft)).rejects.toMatchObject(conflict);
      await expect(sub.save(0, addNote, { ...current, grade: draftGrade })).rejects.toMatchObject(
        conflict,
      );
      expect(await sub.state()).toEqual(current);
      expect(await sub.graded()).toEqual(before);
      expect(await sub.list()).toEqual([]);
    });

    test('requires review when a score update supersedes the draft’s original grade', async () => {
      const sub = await submit(otherFixture, {});
      await sub.saveGrade({ ...(await sub.state()), grade: draftGrade });
      await sub.grade();
      const stale = await sub.state();
      expect(stale).toMatchObject({ grade: draftGrade, stale: true });
      await expect(sub.grade({ expected: stale })).rejects.toThrow(ManualGradingConflict);
      expect((await sub.graded()).manual_points).toBe(1);
      const draft = { ...stale, grade: draftGrade };
      await expect(sub.saveGrade(draft)).rejects.toMatchObject(conflict);
      await sub.saveGrade({ ...draft, review: true });
      expect(await sub.state()).toMatchObject({ grade: draftGrade, stale: false });
    });

    test('grades only reviewed files and restores published marks on discard', async () => {
      const sub = await submit();
      await sub.load();
      const before = await sub.graded();
      const initial = await sub.state();
      await sub.save(0, addNote, { ...initial, grade: draftGrade });
      const expected = await sub.state();
      const versions = await sub.versions();
      await expect(sub.grade({ expected: initial, versions })).rejects.toThrow(
        ManualGradingConflict,
      );
      await expect(sub.grade({ expected, versions: [] })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await expect(sub.grade({ expected })).rejects.toThrow(ManualGradingConflict);
      expect(await sub.graded()).toEqual(before);
      expect(await sub.list()).toEqual([]);
      expect(await sub.state()).toEqual(expected);

      await sub.grade({ expected, versions });
      const published = await sub.state();
      expect(published).toMatchObject({ grade: null, published: true, stale: false });
      const graded = await sub.graded();
      expect(graded).toMatchObject({ manual_points: 2, feedback: { manual: draftGrade.feedback } });
      const [released] = await sub.list();
      expect(released.file_name).toBe('answer.pdf');
      const grade = { ...draftGrade, manualPoints: '3', feedback: 'Revised explanation.' };
      await expect(sub.saveGrade({ ...expected, grade })).rejects.toMatchObject(conflict);
      await sub.save(1, clearNote, { ...published, grade });
      await sub.load('copy.pdf');
      await sub.save(0, addNote, { ...(await sub.state()), grade }, { fileName: 'copy.pdf' });
      const edited = await sub.state();
      expect(await sub.list()).toEqual([released]);
      await expect(sub.discard(published)).rejects.toMatchObject(conflict);
      await sub.discard(edited);
      await expect(sub.saveGrade({ ...edited, grade })).rejects.toMatchObject(conflict);
      expect(await sub.state()).toMatchObject({ grade: null, published: true });
      expect((await sub.load()).document?.annotations).toEqual({ 1: [note] });
      expect((await sub.load('copy.pdf')).document?.annotations).toEqual({});
      expect(await sub.graded()).toEqual(graded);
      expect(await sub.list()).toEqual([released]);
    });

    test('accepts an initial zero without files and rejects grading after resubmission', async () => {
      const sub = await submit(otherFixture, {});
      await sub.grade({ expected: await sub.state() });
      const graded = await sub.graded();
      expect(graded.manual_points).toBe(0);
      const published = await sub.state();
      await expect(sub.grade({ expected: published })).rejects.toThrow(ManualGradingConflict);
      await sub.saveGrade({ ...published, grade: draftGrade });
      const expected = await sub.state();
      const replacement = await submit(otherFixture, {});
      await expect(sub.grade({ expected })).rejects.toThrow(ManualGradingConflict);
      expect(await sub.graded()).toEqual(graded);
      expect(await replacement.state()).toMatchObject({ grade: null, published: false });
    });

    test('keeps each grade and its rubric wording with the correct attempt and revision', async () => {
      const instanceQuestionId = otherFixture.instance_question_id;
      const [{ rubricItemId }] = await setRubric(otherFixture, [
        { description: 'Justify step {{submitted_answers.step}}' },
      ]);
      const sub = await submit(otherFixture, { ...answer, step: 'two' });
      await sub.load();
      const { submissionId } = sub;
      const saveAndGrade = async (
        revision: number,
        grade: ManualGradeDraft,
        changes: AnnotationChanges,
      ) => {
        await sub.save(revision, changes, { ...(await sub.state()), grade });
        return sub.grade({ expected: await sub.state(), versions: await sub.versions() });
      };
      const first = await saveAndGrade(
        0,
        { ...draftGrade, selectedRubricItemIds: [rubricItemId] },
        addNote,
      );
      const updated = { ...empty, annotations: { 1: [{ ...note, text: 'Correct.' }] } };
      const second = await saveAndGrade(
        1,
        { ...draftGrade, feedback: 'Full credit.' },
        diffAnnotations(null, updated),
      );
      await setRubric(otherFixture, [{ description: 'New rubric wording', id: rubricItemId }]);
      const replacement = await submit(otherFixture, { _files: [answer._files[0]] });
      expect((await replacement.load()).document).toBeNull();

      const [latest, previous] = await listManualGradingHistory({ instanceQuestionId });
      const fileName = 'answer.pdf';
      expect(latest).toMatchObject({
        submissionId: replacement.submissionId,
        fileNames: [fileName],
        publications: [],
      });
      expect(previous.submissionId).toBe(submissionId);
      expect(previous.publications).toMatchObject([
        {
          gradingJobId: second.grading_job_id,
          grade: { points: 4, feedback: 'Full credit.', rubric: { items: [{ applied: false }] } },
          files: [{ fileName }],
        },
        {
          gradingJobId: first.grading_job_id,
          grade: {
            points: 3,
            feedback: draftGrade.feedback,
            rubric: { items: [{ applied: true, description: 'Justify step two' }] },
          },
          files: [{ fileName }],
        },
      ]);
      const [recent, earlier] = previous.publications;
      const attempts = [replacement.submissionId, submissionId];
      const history = (id: string) =>
        listPublishedSubmissionFileAnnotations(attempts, { instanceQuestionId: id });
      expect(await history(instanceQuestionId)).toEqual([
        {
          submission_id: submissionId,
          grading_job_id: second.grading_job_id,
          id: recent.files[0].id,
          file_name: fileName,
          kind: 'pdf',
        },
      ]);
      expect(await history(fixture.instance_question_id)).toEqual([]);

      const scope = {
        view: 'history' as const,
        instanceQuestionId,
        submissionId,
        gradingJobId: earlier.gradingJobId,
        revisionId: earlier.files[0].id,
      };
      expect((await selectOptionalPublishedFileAnnotation(scope))?.document).toEqual({
        ...empty,
        annotations: { 1: [note] },
      });
      const historicalPdf = await selectOptionalPublishedFileAnnotationPdf(scope);
      expect(await getFromS3(getFileStoreS3Bucket(), historicalPdf!.pdf_key, true)).toEqual(
        pdfBytes,
      );
      for (const mismatch of [
        { gradingJobId: recent.gradingJobId },
        { instanceQuestionId: fixture.instance_question_id },
        { submissionId: replacement.submissionId },
      ]) {
        expect(await selectOptionalPublishedFileAnnotation({ ...scope, ...mismatch })).toBeNull();
        expect(
          await selectOptionalPublishedFileAnnotationPdf({ ...scope, ...mismatch }),
        ).toBeNull();
      }
      const older = sub.student(scope.revisionId);
      expect(await selectOptionalPublishedFileAnnotation(older)).toBeNull();
      expect(await selectOptionalPublishedFileAnnotationPdf(older)).toBeNull();
      const current = sub.student(recent.files[0].id);
      expect((await selectOptionalPublishedFileAnnotation(current))?.document).toEqual(updated);
      expect(await selectOptionalPublishedFileAnnotationPdf(current)).toEqual(historicalPdf);
      for (const mismatch of [
        { variantId: fixture.variant_id },
        { instanceQuestionId: fixture.instance_question_id },
        { submissionId: replacement.submissionId },
      ]) {
        expect(
          await selectOptionalPublishedFileAnnotationPdf({ ...current, ...mismatch }),
        ).toBeNull();
      }
    });

    test('a student data viewer cannot read, save, or discard grader drafts', async () => {
      const user = {
        uid: 'annotation-viewer@example.com',
        name: 'Viewer',
        uin: 'annotation-viewer',
      };
      const { id } = await insertCoursePermissionsByUserUid({
        course_id: '1',
        uid: user.uid,
        course_role: 'None',
        authn_user_id: '1',
      });
      await insertCourseInstancePermissions({
        course_id: '1',
        course_instance_id: '1',
        user_id: id,
        course_instance_role: 'Student Data Viewer',
        authn_user_id: '1',
      });
      const sub = await submit(fixture, answer, id);
      const expected = await sub.state();
      await withUser(user, async () => {
        const draft = { ...expected, grade: draftGrade };
        await expect(sub.saveGrade(draft)).rejects.toMatchObject(forbidden);
        await expect(sub.discard(expected)).rejects.toMatchObject(forbidden);
        await expect(sub.load()).rejects.toMatchObject(forbidden);
        await expect(sub.save(0, addNote, draft)).rejects.toMatchObject(forbidden);
        await expect(
          sub.files.removeRubricItem.mutate({
            submissionId: sub.submissionId,
            rubricItemId: '1',
            versions: [],
            draft,
          }),
        ).rejects.toMatchObject(forbidden);
      });
    });
  });

  test('removes rubric links across PDF, rich text and code drafts while preserving unrelated feedback', async () => {
    const [target, other] = await setRubric(fixture, [
      { description: 'Justification' },
      { description: 'Arithmetic' },
    ]);
    const html = '<p>Explain.</p>';
    const file = { mimetype: 'text/html', contents: Buffer.from(html).toString('base64') };
    const sub = await submit(fixture, {
      _files: [
        ...answer._files,
        { ...file, name: 'essay.html', source: 'pl-rich-text-editor' },
        { ...file, name: 'index.html', source: 'workspace' },
      ],
    });
    const { files, submissionId } = sub;
    const item = { submissionId, rubricItemId: target.rubricItemId };
    const remove = (versions: SubmissionFileAnnotationVersion[]) =>
      files.removeRubricItem.mutate({ ...item, versions });
    const drawing = { ...note, id: 'drawing', kind: 'rectangle' as const, text: '' };
    const keep = { ...note, id: 'keep', rubricEvidence: other };
    const marked = {
      ...empty,
      annotations: {
        1: [keep, { ...drawing, rubricEvidence: target }, { ...note, rubricEvidence: target }],
      },
    };
    await Promise.all([sub.load(), sub.load('copy.pdf')]);
    await sub.save(0, diffAnnotations(null, marked));
    await sub.save(0, diffAnnotations(null, { ...empty, annotations: { 1: [keep] } }), undefined, {
      fileName: 'copy.pdf',
    });
    for (const [fileName, kind, quote] of [
      ['essay.html', 'html', 'Explain.'],
      ['index.html', 'code', html],
    ]) {
      const loaded = await sub.load(fileName);
      expect(loaded).toMatchObject({ kind, presentation: { text: quote } });
      const annotation = {
        id: 'passage',
        start: 0,
        end: quote.length,
        quote,
        comment: 'Feedback',
        rubricEvidence: target,
      };
      await sub.save(0, { upsert: [{ page: null, index: 0, annotation }], remove: [] }, undefined, {
        fileName,
        sourceSha256: loaded.sourceSha256,
      });
    }
    const before = await sub.versions();
    const gradeBefore = await sub.graded();
    expect(await files.previewRubricItemRemoval.query(item)).toEqual([
      note.text,
      'Feedback',
      'Feedback',
    ]);
    await expect(remove(before.slice(1))).rejects.toMatchObject(conflict);
    expect(await sub.versions()).toEqual(before);
    const { versions } = await remove(before);
    expect(
      Object.fromEntries(
        versions.map((v) => [
          v.fileName,
          [v.revision, v.hasAnnotations, v.referencedRubricItemIds],
        ]),
      ),
    ).toEqual({
      'answer.pdf': [2, true, [other.rubricItemId]],
      'copy.pdf': [1, true, [other.rubricItemId]],
      'index.html': [2, false, []],
      'essay.html': [2, false, []],
    });
    expect((await sub.load()).document?.annotations).toEqual({ 1: [keep, drawing] });
    expect(await sub.graded()).toEqual(gradeBefore);
    const updates = (await annotationAudits(submissionId)).filter(
      (event) => event.action === 'update',
    );
    expect(updates.map((event) => event.file_name).sort()).toEqual([
      'answer.pdf',
      'essay.html',
      'index.html',
    ]);
    const pdf = updates.find((event) => event.file_name === 'answer.pdf')!;
    expect(pdf.old_row?.annotations).toHaveLength(2);
    expect(pdf.new_row.annotations).toEqual([{ page: 1, index: 1, annotation: drawing }]);
  });

  test('disallows drafts when disabled or scoped to another assessment question', async () => {
    const sub = await submit();
    const other = await submit(otherFixture);
    const source = { submissionId: other.submissionId, fileName: 'answer.pdf' };
    const notFound = { data: { code: 'NOT_FOUND' } };
    await expect(sub.files.load.query(source)).rejects.toMatchObject(notFound);
    await expect(
      sub.files.removeRubricItem.mutate({
        submissionId: other.submissionId,
        rubricItemId: '1',
        versions: [],
      }),
    ).rejects.toMatchObject(notFound);
    await expect(
      sub.saveGrade({ ...(await sub.state()), grade: draftGrade }),
    ).rejects.toMatchObject(forbidden);
    await features.disable('submission-file-annotations');
    try {
      await expect(sub.load()).rejects.toMatchObject(forbidden);
    } finally {
      await features.enable('submission-file-annotations');
    }
  });
});
