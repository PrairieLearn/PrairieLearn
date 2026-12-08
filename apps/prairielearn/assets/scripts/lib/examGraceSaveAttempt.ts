import { TRPCClientError } from '@trpc/client';

import {
  EXAM_GRACE_ADMISSION_DURATION_MS,
  waitForExamGraceSave,
} from '../../../src/lib/client/exam-grace.js';
import type { createAssessmentInstanceTrpcClient } from '../../../src/trpc/assessmentInstance/client.js';

import { examGraceRequestOptions } from './examGraceStatusRequests.js';
import type { ServerClock } from './serverClock.js';

/** Retries of one frozen answer keep their ID until the server confirms a different deadline. */
export class ExamGraceSaveAttempt {
  readonly id = crypto.randomUUID();
  admitted = false;
  admissionEnd?: number;
  private confirmation?: 'current' | 'previous';
  private unconfirmedCompletions = 0;

  constructor(
    readonly deadline: string,
    private previous?: ExamGraceSaveAttempt,
  ) {}

  private get unconfirmedSaveId(): string | undefined {
    return this.unconfirmedCompletions ? this.id : this.previous?.unconfirmedSaveId;
  }

  private get savedOutcome(): 'current' | 'previous' | undefined {
    return this.confirmation ?? (this.previous?.savedOutcome ? 'previous' : undefined);
  }

  get hasUnconfirmedPreviousSave() {
    return this.previous?.unconfirmedSaveId !== undefined;
  }

  async save({
    client,
    serverClock,
    token,
    variantId,
    submit,
    isCurrent,
    onSaved,
  }: {
    client: ReturnType<typeof createAssessmentInstanceTrpcClient>;
    serverClock: ServerClock;
    token: string;
    variantId: string;
    submit: (input: { token: string; saveId: string }) => Promise<unknown>;
    isCurrent: () => boolean;
    onSaved: (which: 'current' | 'previous') => void;
  }) {
    const saved = this.savedOutcome;
    if (saved) {
      onSaved(saved);
      return;
    }
    if (!this.admitted) {
      const requestedAt = performance.now();
      try {
        const result = await client.examGrace.beginSave.mutate(
          { token, variantId, saveId: this.id, previousSaveId: this.previous?.unconfirmedSaveId },
          examGraceRequestOptions(),
        );
        if (result.submissionId !== undefined) {
          this.confirmation = 'previous';
          if (isCurrent()) onSaved('previous');
          return;
        }
        this.previous = undefined;
        if (!isCurrent()) return;
        this.admitted = true;
        this.admissionEnd = serverClock.toClientTime(result.expiresAt);
      } catch (error) {
        this.admissionEnd =
          error instanceof TRPCClientError && error.data
            ? undefined
            : (this.admissionEnd ?? requestedAt + EXAM_GRACE_ADMISSION_DURATION_MS);
        throw error;
      }
    }
    this.unconfirmedCompletions++;
    const completion = submit({ token, saveId: this.id }).then(
      () => {
        this.confirmation = 'current';
        if (isCurrent()) onSaved('current');
      },
      (error: unknown) => {
        // A transport error may hide a committed save. A subsequent rejection of
        // another retry does not settle that first request.
        if (
          error instanceof TRPCClientError &&
          (error.data?.code === 'BAD_REQUEST' || error.data?.code === 'FORBIDDEN')
        ) {
          this.unconfirmedCompletions--;
        }
        throw error;
      },
    );
    await waitForExamGraceSave(completion, this.admissionEnd!);
  }
}
