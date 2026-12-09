export const EXAM_GRACE_CLIENT_DURATION_MS = 30_000;
export const EXAM_GRACE_SERVER_DURATION_MS = 60_000;

/** Allow time to retry a lost response without interrupting an upload that is still making progress. */
export async function waitForExamGraceSave(save: Promise<void>, serverEnd: number) {
  const remaining = Math.max(0, serverEnd - performance.now());
  const wait = remaining > 5_000 ? remaining - 5_000 : remaining;
  let timer: number | undefined;
  try {
    await Promise.race([
      save,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Exam save response timed out')), wait);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

export function examGraceRequestOptions() {
  return { signal: AbortSignal.timeout(5_000) };
}

export type ExamGraceSource = 'assessment' | 'prairietest';

export interface ExamGraceClientConfig {
  deadline: string;
  courseInstanceId: string;
  assessmentInstanceId: string;
  csrfToken: string;
  serverNow: string;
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
