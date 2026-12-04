export const EXAM_GRACE_CLIENT_DURATION_MS = 30_000;
export const EXAM_GRACE_SERVER_DURATION_MS = EXAM_GRACE_CLIENT_DURATION_MS + 5_000;
export const EXAM_GRACE_ADMISSION_DURATION_MS = 60_000;

export type ExamGraceSource = 'assessment' | 'prairietest';

export interface ExamGraceClientContext {
  token: string;
  canSave: boolean;
  deadline: string;
  source: ExamGraceSource;
  assessmentInstanceId: string;
  courseInstanceId: string;
}

export interface ExamGraceClientConfig {
  context: ExamGraceClientContext;
  csrfToken: string;
  serverNow: string;
  questionLabel?: string;
}

export function getExamGraceStorageKey(assessmentInstanceId: string): string {
  return `exam-grace-token:${assessmentInstanceId}`;
}

export function getExamGraceOverviewUrl({
  courseInstanceId,
  assessmentInstanceId,
}: {
  courseInstanceId: string;
  assessmentInstanceId: string;
}): string {
  return `/pl/course_instance/${courseInstanceId}/assessment_instance/${assessmentInstanceId}/grace`;
}
