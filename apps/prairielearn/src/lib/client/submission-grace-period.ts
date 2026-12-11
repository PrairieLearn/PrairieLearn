import { HttpStatusError } from '@prairielearn/error';

export const SUBMISSION_GRACE_PERIOD_CLIENT_DURATION_MS = 30_000;
export const SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS = 60_000;

/** Allow time to retry a lost response without interrupting an upload that is still making progress. */
export async function waitForSubmissionGracePeriodSave(save: Promise<void>, serverEnd: number) {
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

export interface TimedSubmissionGracePeriodStatus {
  phase: 'active' | 'grace_period' | 'finishing' | 'expired' | 'finished';
  source: SubmissionGracePeriodSource;
  canSave: boolean;
  deadline: string;
  clientEnd: string;
  serverEnd: string;
  serverNow: string;
}

export function fetchSubmissionGracePeriodStatus(overviewUrl: string) {
  return fetchGraceJson<TimedSubmissionGracePeriodStatus | { phase: 'untimed' }>(
    `${overviewUrl}/submission_grace_period`,
    { signal: AbortSignal.timeout(5_000) },
  );
}

export function postSubmissionGracePeriodAction<T>(
  overviewUrl: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
) {
  return fetchGraceJson<T>(`${overviewUrl}/submission_grace_period`, {
    method: 'POST',
    body: new URLSearchParams(fields),
    signal,
  });
}

export type SubmissionGracePeriodSource = 'assessment' | 'prairietest';

export interface SubmissionGracePeriodClientConfig {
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
