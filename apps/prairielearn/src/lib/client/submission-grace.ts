export const SUBMISSION_GRACE_CLIENT_DURATION_MS = 30_000;
export const SUBMISSION_GRACE_SERVER_DURATION_MS = 60_000;

/** Allow time to retry a lost response without interrupting an upload that is still making progress. */
export async function waitForSubmissionGraceSave(save: Promise<void>, serverEnd: number) {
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

export function submissionGraceRequestOptions() {
  return { signal: AbortSignal.timeout(5_000) };
}

export type SubmissionGraceSource = 'assessment' | 'prairietest';

export interface SubmissionGraceClientConfig {
  deadline: string;
  courseInstanceId: string;
  assessmentInstanceId: string;
  csrfToken: string;
  serverNow: string;
}

export function getSubmissionGraceOverviewUrl({
  courseInstanceId,
  assessmentInstanceId,
}: {
  courseInstanceId: string;
  assessmentInstanceId: string;
}): string {
  return `/pl/course_instance/${courseInstanceId}/assessment_instance/${assessmentInstanceId}/grace`;
}
