import type { UnsavedSubmissionForAssessment } from '../models/unsaved-submission.js';
import { UnsavedSubmissionPreview } from '../pages/instructorAssessmentInstance/unsavedSubmissionPreview.html.js';
import * as questionServers from '../question-servers/index.js';

import type { Submission } from './db-types.js';
import { writeCourseIssues } from './issues.js';
import { buildQuestionUrls } from './question-render.js';
import { getQuestionCourse } from './question-variant.js';
import type { ResLocalsForPage } from './res-locals.js';

export async function renderUnsavedSubmissionPreview({
  draftData,
  locals,
}: {
  draftData: UnsavedSubmissionForAssessment;
  locals: ResLocalsForPage<'assessment-instance'>;
}) {
  const { question, variant, unsaved_submission: draft } = draftData;
  const rawPreview = (notice: string) =>
    UnsavedSubmissionPreview({ capturedAnswer: draft.raw_submitted_answer, notice });
  if (variant.broken_at !== null) {
    return rawPreview(
      'This question variant was reset or invalidated. Its captured data is shown below.',
    );
  }
  if (question.type !== 'Freeform') {
    return UnsavedSubmissionPreview({
      capturedAnswer: draft.raw_submitted_answer,
      correctAnswer: variant.true_answer ?? undefined,
      notice: 'This question uses an interactive display. Its captured data is shown below.',
    });
  }

  const course = await getQuestionCourse(question, locals.course);
  const caller = {
    userId: variant.user_id,
    groupId: variant.team_id,
    variantCourse: locals.course,
  };
  const questionModule = questionServers.getModule(question.type);
  const rawAnswer = structuredClone(draft.raw_submitted_answer);
  const { courseIssues, data } = await questionModule.parse(
    { submitted_answer: rawAnswer, raw_submitted_answer: rawAnswer },
    variant,
    question,
    course,
    caller,
  );
  await writeCourseIssues(
    courseIssues,
    variant,
    draft.user_id,
    locals.authn_user.id,
    'Error parsing unsaved submission preview',
    { variant, question, course: locals.course },
  );
  if (courseIssues.some((issue) => issue.fatal)) {
    return rawPreview('The question could not parse this draft. Its captured data is shown below.');
  }

  // The question renderer expects a submission. This object is never persisted.
  const submission: Submission = {
    auth_user_id: draft.user_id,
    broken: false,
    client_fingerprint_id: null,
    correct: null,
    credit: draft.credit,
    date: draft.updated_at,
    duration: null,
    feedback: data.feedback,
    format_errors: data.format_errors,
    gradable: data.gradable,
    graded_at: null,
    grading_requested_at: null,
    id: draft.id,
    is_ai_graded: false,
    manual_rubric_grading_id: null,
    mode: null,
    modified_at: draft.updated_at,
    override_score: null,
    params: data.params,
    partial_scores: null,
    raw_submitted_answer: data.raw_submitted_answer,
    recovered_from_date: null,
    recovered_from_user_id: null,
    regradable: false,
    score: null,
    submitted_answer: data.submitted_answer,
    true_answer: data.true_answer,
    v2_score: null,
    variant_id: variant.id,
  };
  variant.params = data.params;
  variant.true_answer = data.true_answer;
  const rendered = await questionModule.render({
    renderSelection: { question: true, answer: true, submissions: true },
    variant,
    question,
    submission,
    submissions: [submission],
    course,
    caller,
    locals: {
      ...buildQuestionUrls(locals.urlPrefix, variant, question, null),
      // A draft ID does not identify a real submission. Links made from it must
      // never point at another submission's files. Download captured files below.
      questionUrl: 'about:blank#',
      urlPrefix: locals.urlPrefix,
      workspaceUrl: undefined,
      externalImageCaptureUrl: null,
      showCorrectAnswer: true,
      allowAnswerEditing: false,
    },
  });
  await writeCourseIssues(
    rendered.courseIssues,
    variant,
    draft.user_id,
    locals.authn_user.id,
    'Error rendering unsaved submission preview',
    { variant, question, submission, course: locals.course },
  );
  if (rendered.courseIssues.some((issue) => issue.fatal)) {
    return rawPreview(
      'The question could not display this draft. Its captured data is shown below.',
    );
  }
  return UnsavedSubmissionPreview({
    rendered: rendered.data,
    capturedAnswer: draft.raw_submitted_answer,
    parsedFiles: data.submitted_answer._files,
    notice: question.workspace_image
      ? 'This draft does not include a workspace snapshot. Saving it uses the current workspace files.'
      : undefined,
  });
}
