import { HttpStatusError } from '@prairielearn/error';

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

async function fetchGraceJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { Accept: 'application/json' } });
  if (!response.ok) throw new HttpStatusError(response.status, response.statusText);
  return await response.json();
}

export interface TimedSubmissionGraceStatus {
  phase: 'active' | 'grace' | 'finishing' | 'expired' | 'finished';
  source: SubmissionGraceSource;
  deadline: string;
  clientEnd: string;
  serverEnd: string;
  serverNow: string;
}

export function fetchSubmissionGraceStatus(overviewUrl: string) {
  return fetchGraceJson<TimedSubmissionGraceStatus | { phase: 'untimed' }>(
    `${overviewUrl}/time_remaining?grace=1`,
    { signal: AbortSignal.timeout(5_000) },
  );
}

export function postSubmissionGraceAction<T>(
  actionUrl: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
) {
  return fetchGraceJson<T>(actionUrl, {
    method: 'POST',
    body: new URLSearchParams(fields),
    signal,
  });
}

export type SubmissionGraceSource = 'assessment' | 'prairietest';

export interface SubmissionGraceClientConfig {
  deadline: string;
  overviewUrl: string;
  csrfToken: string;
  serverNow: string;
}

export function getStudentAssessmentInstanceUrl({
  courseInstanceId,
  assessmentInstanceId,
}: {
  courseInstanceId: string;
  assessmentInstanceId: string;
}): string {
  return `/pl/course_instance/${courseInstanceId}/assessment_instance/${assessmentInstanceId}`;
}

export function getSubmissionGraceOverviewUrl(ids: {
  courseInstanceId: string;
  assessmentInstanceId: string;
}) {
  return `${getStudentAssessmentInstanceUrl(ids)}/grace`;
}
