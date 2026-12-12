import {
  AIChatAgent,
  type ChatResponseResult,
  type OnChatMessageOptions,
} from '@cloudflare/ai-chat';
import { MessageType } from '@cloudflare/ai-chat/types';
import type { DirectoryBackupRecord } from '@cloudflare/sandbox';
import { type Connection, type ConnectionContext, callable } from 'agents';
import { type UIMessage, createUIMessageStreamResponse, parseJsonEventStream } from 'ai';
import { z } from 'zod';

import {
  type AppliedChanges,
  AppliedChangesSchema,
  ApplyChangesResponseSchema,
  type ApprovalMode,
  type BlockedReason,
  type ChangesReview,
  type ConversationLifecycle,
  type ConversationState,
  type CourseActionOutcome,
  type CourseActionResult,
  type CourseActionReview,
  type PageCatalog,
  type RequestChangesResult,
  type ReviewDecision,
  type ReviewPart,
  type ReviewSnapshot,
  type ServiceReview,
  SteerInputSchema,
  type Usage,
  UsageDecisionSchema,
  type UsageReport,
  UsageSchema,
  UserMessageMetadataSchema,
  addUsage,
  emptyUsage,
  isEmptyUsage,
  reviewTag,
  steerTag,
} from '@prairielearn/course-agent-types';

import { feedbackReporter, logEvent, reportError } from '../monitoring.js';
import {
  type AgentFeedback,
  CodexAppServerClient,
  type CourseActionRequest,
  type ToolReply,
  type TurnInput,
} from '../sandbox/codex.js';
import { codexRequestKind } from '../sandbox/model-requests.js';
import type { CourseSource } from '../sandbox/sandbox.js';
import { SandboxTurn } from '../sandbox/turn.js';
import {
  type TelemetryBase,
  type TelemetryDraft,
  type TelemetryEvent,
  buildTelemetryEvents,
  extractToolCallEvents,
  sanitizeMessageForTelemetry,
  sendTelemetry,
  telemetrySink,
} from '../telemetry.js';

import { migrateAssessmentAllowAccess } from './assessment-allow-access-migration.js';
import {
  type Attachment,
  IMAGE_SIGNATURE_BYTES,
  UploadQuota,
  attachmentPath,
  attachmentsOf,
  attachmentsToWrite,
  formatRequest,
  imageType,
  keepUploadReferences,
  uploadKey,
  uploadPrefix,
} from './attachments.js';
import {
  type ReviewOutcome,
  buildCatchUp,
  denialMarker,
  describeDenialMessage,
  describeResultWithMessage,
  describeReviewResult,
  historyBefore,
  messageTag,
  missedTurns,
  nextUserMessage,
  reviewResultMarker,
  steerMarker,
  summarizeReview,
  turnMarker,
} from './catch-up.js';
import { fetchCourseActionCatalog, runCourseAction } from './course-actions.js';
import { getCourseData, listCourseDatasets } from './course-data.js';
import { buildInstructions, describePageLocation } from './instructions.js';
import { resolveNavigation } from './navigation.js';
import { generateTitle } from './title.js';

// PrairieLearn proxies chat sockets through a load balancer that closes connections after 60 s
// without traffic, including idle chats and long silent turns.
const KEEPALIVE_SECONDS = 25;

export interface MeteringState {
  /** Usage PrairieLearn has not recorded, excluding a report that is being sent. */
  unreported: Usage;
  /** The report being sent. A retry resends it unchanged, so PrairieLearn records it once. */
  pending: UsageReport | null;
  /**
   * When the reached usage limit resets, as of PrairieLearn's last decision. It gates new inference
   * and turns until Resume finds PrairieLearn no longer applies a limit. The sandbox lifecycle,
   * including idle expiry, continues.
   */
  limitedUntil: string | null;
}

// A provider request that ends without final usage, such as one cut off by Stop or a dropped
// stream, reports none, so it is charged an estimate from its size and how long it was generating.
// Reasoning is not streamed, so the time covers it, while the output that was streamed sets a floor.
const ESTIMATED_CHARACTERS_PER_TOKEN = 4;
const ESTIMATED_OUTPUT_TOKENS_PER_SECOND = 100;
// A stalled stream can stay open until the turn ends, so cap the time-based estimate rather than
// letting a provider hang exhaust the user's session limit. Streamed visible output can still
// exceed this cap.
const MAX_ESTIMATED_GENERATED_OUTPUT_TOKENS = 16_000;
// Inline images inflate a request's size far beyond its tokens, so the input estimate is capped
// near the model's context window.
const MAX_ESTIMATED_INPUT_TOKENS = 400_000;

// Requests wait for PrairieLearn only when its last decision is older than this, which in
// practice means once per turn. A limit reached mid-turn takes effect at the next request after
// a report, so spending can overshoot it by up to about USAGE_FLUSH_SECONDS of usage.
const DECISION_TTL_MS = 60_000;
// Unsent usage is reported this long after it is recorded, which also keeps the decision fresh
// while the agent works.
const USAGE_FLUSH_SECONDS = 30;
const MAX_FLUSH_RETRY_SECONDS = 60 * 60;
// Codex makes one provider request at a time; this bounds what a misbehaving sandbox can start
// within one decision.
const MAX_PROVIDER_REQUESTS = 4;
// Starting a save writes the job before PrairieLearn answers; the save itself runs in the job.
const APPLY_CHANGES_TIMEOUT_MS = 30_000;
// How often this object asks PrairieLearn whether a save has finished, how long it waits after
// PrairieLearn did not answer, and the wall-clock limit on polling before settling as unknown.
const APPLIED_CHANGES_POLL_SECONDS = 2;
const APPLIED_CHANGES_RETRY_SECONDS = 30;
const MAX_APPLIED_CHANGES_POLL_MS = 30 * 60 * 1000;

const OPENAI_API = 'https://api.openai.com';

type Admission = 'allowed' | 'limited' | 'unavailable' | 'stopped';

// Web request failures end a Codex turn, so a search that is not admitted returns text instead.
const SEARCH_NOT_ADMITTED: Record<Exclude<Admission, 'allowed'>, string> = {
  limited: 'Web search is unavailable: a usage limit was reached.',
  unavailable: 'Web search is temporarily unavailable. Try again shortly.',
  stopped: 'Web search is unavailable because this task was stopped.',
};
const SEARCH_BUSY = 'Too many requests are running. Wait for them to finish and try again.';

const Count = z.number().int().nonnegative();
const ModelEventSchema = z.looseObject({
  type: z.string(),
  delta: z.unknown().optional(),
  response: z
    .looseObject({
      usage: z
        .looseObject({
          input_tokens: Count,
          output_tokens: Count,
          input_tokens_details: z
            .looseObject({
              cached_tokens: Count.nullish(),
              cache_write_tokens: Count.nullish(),
            })
            .nullish(),
          output_tokens_details: z.looseObject({ reasoning_tokens: Count.nullish() }).nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

function requestUsage(event: z.infer<typeof ModelEventSchema>): Usage | null {
  const usage = event.response?.usage;
  if (!usage) return null;
  return UsageSchema.parse({
    ...emptyUsage(),
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteInputTokens: usage.input_tokens_details?.cache_write_tokens ?? 0,
    outputTokens: usage.output_tokens,
    reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
  });
}

/** A model request's size and what it streamed, for estimating it if it is cut off. */
interface ModelRequestTally {
  /** The request body's length, without keeping the body itself while the response streams. */
  bodyLength: number;
  /** Visible output characters streamed. */
  characters: number;
  /** When its first output item, usually reasoning, started. */
  generatingSince: number | null;
}

function tallyModelEvent(event: z.infer<typeof ModelEventSchema>, tally: ModelRequestTally) {
  if (event.type === 'response.output_item.added') tally.generatingSince ??= Date.now();
  // Reasoning summaries are written separately from the reasoning and are not output tokens.
  if (
    event.type.endsWith('.delta') &&
    !event.type.includes('reasoning') &&
    typeof event.delta === 'string'
  ) {
    tally.characters += event.delta.length;
  }
}

function estimateUsage(tally: ModelRequestTally): Usage {
  const visibleTokens = Math.ceil(tally.characters / ESTIMATED_CHARACTERS_PER_TOKEN);
  const generatedTokens =
    tally.generatingSince === null
      ? 0
      : Math.ceil(
          ((Date.now() - tally.generatingSince) / 1000) * ESTIMATED_OUTPUT_TOKENS_PER_SECOND,
        );
  return {
    ...emptyUsage(),
    inputTokens: Math.min(
      Math.ceil(tally.bodyLength / ESTIMATED_CHARACTERS_PER_TOKEN),
      MAX_ESTIMATED_INPUT_TOKENS,
    ),
    outputTokens: Math.max(
      visibleTokens,
      Math.min(generatedTokens, MAX_ESTIMATED_GENERATED_OUTPUT_TOKENS),
    ),
  };
}

export const CourseContextSchema = z.object({
  // Optional while a PrairieLearn deployment that does not send it may still connect.
  courseId: z.string().regex(/^\d+$/).optional(),
  courseTitle: z.string().max(500),
  courseShortName: z.string().max(100),
  // Optional while a PrairieLearn deployment that does not send it may still connect. The sandbox
  // uses it as a path under its zone files, so anything but a zone name counts as none.
  timezone: z
    .string()
    .max(100)
    .regex(/^[\w+-]+(\/[\w+-]+)*$/)
    .optional()
    .catch(undefined),
});

/**
 * A saved expiry for a turn, an idle sandbox, or a blocked sandbox awaiting recovery. The sandbox
 * ID prevents stale alarms from shutting down a replacement sandbox. Turn expiry includes startup.
 */
interface Deadline {
  at: string;
  kind: 'turn' | 'idle' | 'recovery';
  sandboxId: string;
}

/**
 * A review the agent has not yet received the outcome of. This object records the decision and
 * has PrairieLearn carry out an approved one: it runs an action, or starts a job saving file
 * changes, which this object polls. The request and its outcome are kept for good in `reviewKey`;
 * this record holds the outcome until a turn delivers it.
 */
type ReviewRecord = ReviewDelivery & {
  id: string;
  /**
   * Keeps the result from being delivered in a turn of its own; it goes to the agent with the
   * instructor's next message instead. Set when a turn ends by Stop or the usage limit while this
   * review is open, so an automatic approval doesn't continue a turn that was stopped, and when a
   * delivery turn ends before the agent receives the result, so a failing delivery isn't
   * repeated. The instructor's own decision and an explicit Resume clear it, and the result is
   * then delivered in a turn of its own. Named for Resume, once the only way to clear it.
   */
  waitsForResume: boolean;
};

type ReviewDelivery =
  | {
      kind: 'changes';
      /** Contents are placeholders; per-file KV entries keep durable values small. */
      snapshot: ReviewSnapshot;
      result: RequestChangesResult | null;
    }
  | { kind: 'action'; action: string; result: CourseActionResult | null };

/**
 * A review the agent asked for, kept after the agent receives its result so its card can show it.
 * The snapshot of file changes stays in the review slot, since it is dropped once the agent has
 * the result.
 */
type StoredReview =
  | Omit<CourseActionReview, 'id'>
  | (Omit<ChangesReview, 'id' | 'snapshot'> & {
      /** PrairieLearn's job saving approved changes, which this object polls until it finishes. */
      jobSequenceId: string | null;
      /** Epoch ms when the save started, to bound polling if PrairieLearn never finishes the job. */
      startedAt?: number;
      /** Next expected poll step, so replayed alarms from a reset cannot fork the poll loop. */
      pollStep?: number;
    });

type StoredCourseAction = Extract<StoredReview, { kind: 'action' }>;
type StoredCourseChanges = Extract<StoredReview, { kind: 'changes' }>;

/** The result the agent is told about, with the action's name for an action. */
function reviewOutcome(review: ReviewRecord): ReviewOutcome | null {
  if (review.kind === 'action') {
    return review.result && { action: review.action, result: review.result };
  }
  return review.result;
}

function lastAssistantMessage(messages: UIMessage[]): UIMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return messages[i];
  }
  return null;
}

function safeCodexRequestKind(rawBody: string): string | null {
  try {
    return codexRequestKind(JSON.parse(rawBody));
  } catch {
    return null;
  }
}

interface RecordData {
  config: CourseSource & { model: string };
  courseContext: z.infer<typeof CourseContextSchema> | null;
  /** PrairieLearn user ID from X-PL-User-Id; absent in records saved before telemetry tracking. */
  userId?: string;
  nativeThreadId: string | null;
  checkpoint: DirectoryBackupRecord | null;
  deadline: Deadline | null;
  /** Shown until the next message that does not itself find the sandbox lost. */
  sandboxLost: boolean;
  /**
   * Set when a sandbox starts, which restores the native thread from a checkpoint or starts a new
   * one, and cleared once Codex accepts a turn carrying any history it missed.
   */
  threadMayBeBehind: boolean;
  review: ReviewRecord | null;
  /**
   * A review the instructor denied by sending a message. The next user message's turn delivers
   * the denial with that message, which the browser sends once this object records the denial.
   */
  deniedByMessage?: string | null;
  /** The last user message submitted to Codex; absent in records saved before it was added. */
  submittedMessageId?: string | null;
  /** User messages refused by the usage limit, sent to Codex with the next admitted message. */
  unsentMessageIds?: string[];
  /** Absent in records saved before titles were generated. */
  title?: string | null;
  /** Pages the agent can open; absent in records saved before PrairieLearn sent a catalog. */
  pages?: PageCatalog;
  /** When the current turn started; set by `setRecord`, absent in records saved before it. */
  workingSince?: string | null;
  /** Absent in records saved before the Durable Object held the mode; those ask first. */
  approvalMode?: ApprovalMode;
}

/** The states of a turn under way, from starting the sandbox to the turn having stopped. */
const WORKING_STATUSES = new Set(['starting', 'waiting_for_agent', 'stopping']);

// Destruction is a private phase because the replacement checkpoint is committed
// before container removal can be attempted.
type ConversationRecord = RecordData &
  (
    | { lifecycle: Extract<ConversationLifecycle, { status: 'offline' }>; sandboxId: null }
    | {
        lifecycle: Exclude<ConversationLifecycle, { status: 'offline' }> | { status: 'destroying' };
        sandboxId: string | null;
      }
  );

interface ActiveTurn {
  /** Authorizes this turn's model requests; requests made outside a turn are refused. */
  executionId: string;
  requestId: string;
  startedAt: number;
  execution: SandboxTurn;
  sdkFinished: PromiseWithResolvers<undefined>;
  /** Resolved when finishTurn releases execution ownership. */
  released: PromiseWithResolvers<undefined>;
  stop: Promise<void> | null;
  shutdown: boolean;
  /** The review whose result this turn delivers, if it is a delivery turn. */
  deliveringReviewId: string | null;
  /** Set once the turn's provider requests are aborted, so no new one starts. */
  finishing: boolean;
  feedbackSent: number;
  turnUsage: Usage;
  previousAssistantId: string | null;
  previousAssistantPartCount: number;
  previousToolPartIds: Set<string>;
}

const FEEDBACK_PER_TURN = 3;
const FEEDBACK_PER_CONVERSATION = 10;

const reviewFileKey = (reviewId: string, index: number) => `review-file:${reviewId}:${index}`;
const reviewKey = (reviewId: string) => `review:${reviewId}`;

const DENIED: RequestChangesResult = {
  decision: 'denied',
  publication: { status: 'not_attempted' },
  sync: { status: 'not_attempted' },
};

/** An approval whose save may or may not have happened. */
const UNKNOWN_SAVE: RequestChangesResult = {
  decision: 'approved',
  publication: { status: 'unknown' },
  sync: { status: 'unknown' },
};

const REVIEW_PENDING: ToolReply = {
  success: false,
  text: 'Another request is still in progress. Its result arrives in a later message; end your turn and ask again once you have it.',
};

/**
 * Owns a conversation's sandbox lifecycle: admit one turn, preserve edits, and recover failures.
 * Chat history and browser reconnect replay belong to AIChatAgent. The private record below
 * persists sandbox configuration and recovery data; browsers receive only its status/deadline.
 */
export class Conversation extends AIChatAgent<Env, ConversationState> {
  override initialState: ConversationState = {
    status: 'offline',
    deadlineAt: null,
    workingSince: null,
    sandboxLost: false,
    reviewId: null,
    reviewAutoApproving: false,
    reviewWaitsForMessage: false,
    title: null,
    approvalMode: 'approval_required',
  };

  private metering: MeteringState = {
    unreported: emptyUsage(),
    pending: null,
    limitedUntil: null,
  };

  /** Shared by concurrent callers so that only one report is in flight. */
  private reporting: Promise<boolean> | null = null;
  /** When PrairieLearn last allowed inference; in memory, so a restarted object checks first. */
  private allowedAt: number | null = null;

  /**
   * The turn's provider requests. Turn completion aborts them, which charges their estimates. They
   * are in memory only: a request running when the object restarts goes unrecorded, which deferred
   * deploys make rare.
   */
  private readonly providerRequests = new Set<AbortController>();

  private _record: ConversationRecord | null = null;
  // Process connections and completion promises exist only in this DO instance.
  private active: ActiveTurn | null = null;
  private native: CodexAppServerClient | null = null;
  /** Keeps the Sentry client that was in scope when the first turn started. */
  private feedback: ReturnType<typeof feedbackReporter> | null = null;
  private recovering = false;
  /** Shared by every shutdown caller; delivery waits for it to finish. */
  private sandboxShutdown: Promise<void> | null = null;
  /** In memory while an automatic approval is starting its save. */
  private autoApprovingReviewId: string | null = null;
  /** In-flight approval request, so overlapping decisions wait for PrairieLearn's answer. */
  private applyingReview: Promise<void> | null = null;
  private readonly uploadQuota = new UploadQuota(async () => {
    // The delimiter leaves out thumbnails, which are one level down and don't count.
    const { objects } = await this.env.CHECKPOINTS.list({
      prefix: uploadPrefix(this.name),
      delimiter: '/',
    });
    return { count: objects.length, bytes: objects.reduce((sum, object) => sum + object.size, 0) };
  });

  private reportError(error: unknown): string {
    return reportError(error, {
      'course_agent.lifecycle': this._record?.lifecycle.status ?? 'uninitialized',
    });
  }

  private telemetryBase(turnId = this.active?.executionId): TelemetryBase {
    return {
      timestamp: new Date().toISOString(),
      environment: this.env.SENTRY_ENVIRONMENT ?? 'development',
      release: this.env.VERSION_METADATA?.id ?? 'unknown',
      conversation_id: this.name,
      ...(this._record?.courseContext?.courseId
        ? { course_id: this._record.courseContext.courseId }
        : {}),
      ...(this._record?.userId ? { user_id: this._record.userId } : {}),
      ...(this._record?.config.model ? { model: this._record.config.model } : {}),
      ...(turnId ? { turn_id: turnId } : {}),
    };
  }

  private emitTelemetry(
    drafts: TelemetryDraft[],
    extraEvents: TelemetryEvent[] = [],
    turnId = this.active?.executionId,
  ) {
    const sink = telemetrySink(this.env);
    if (!sink) return;
    sendTelemetry(sink, this.ctx, [
      ...buildTelemetryEvents(this.telemetryBase(turnId), drafts),
      ...extraEvents,
    ]);
  }

  private prairieLearnContext() {
    return {
      plUrl: this.env.PL_SERVICE_URL,
      serviceToken: this.env.PL_SERVICE_TOKEN,
      conversationId: this.name,
      courseId: this.record.courseContext?.courseId,
    };
  }

  override onError(...args: [error: unknown] | [connection: Connection, error: unknown]) {
    this.reportError(args.length === 1 ? args[0] : args[1]);
  }

  private get record() {
    if (!this._record) throw new Error('Conversation is not initialized');
    return this._record;
  }

  private get sandbox() {
    if (!this.record.sandboxId) throw new Error('No live sandbox');
    return this.env.CourseSandbox.getByName(this.record.sandboxId);
  }

  /**
   * Browser-visible state is a view of the saved private record, not another source of truth.
   * It omits repository details, native IDs, and archive references. Container destruction is
   * part of "saving" from the user's perspective, so expose it as suspending.
   */
  private get publicState(): ConversationState {
    const lifecycle = this.record.lifecycle;
    const common = {
      sandboxLost: this.record.sandboxLost,
      reviewId: this.record.review?.id ?? null,
      reviewAutoApproving:
        !!this.record.review && this.record.review.id === this.autoApprovingReviewId,
      reviewWaitsForMessage: !!this.record.review?.result && this.record.review.waitsForResume,
      title: this.record.title ?? null,
      workingSince: this.record.workingSince ?? null,
      approvalMode: this.approvalMode,
    };
    // The usage limit is shown once the sandbox is at rest; in-flight states still show progress.
    const retryAt = this.metering.limitedUntil;
    if (retryAt && ['offline', 'waiting_for_user'].includes(lifecycle.status)) {
      return { status: 'blocked', reason: 'usage_limit', retryAt, deadlineAt: null, ...common };
    }
    return {
      ...(lifecycle.status === 'destroying' ? { status: 'suspending' as const } : lifecycle),
      deadlineAt: this.record.deadline?.at ?? null,
      ...common,
    };
  }

  /**
   * Caps what a looping or prompt-injected agent can send. The conversation's count is stored, so
   * it survives the DO being evicted.
   */
  private reportFeedback(reporter: ReturnType<typeof feedbackReporter>, feedback: AgentFeedback) {
    const sent = this.ctx.storage.kv.get<number>('feedback-sent') ?? 0;
    const active = this.active;
    if (!active || active.feedbackSent >= FEEDBACK_PER_TURN || sent >= FEEDBACK_PER_CONVERSATION) {
      return null;
    }
    active.feedbackSent++;
    this.ctx.storage.kv.put('feedback-sent', sent + 1);
    const eventId = reporter.report(feedback);
    this.emitTelemetry([
      {
        event_type: 'agent_feedback',
        name: feedback.kind,
        ok: true,
        payload: { ...feedback, sentryEventId: eventId },
      },
    ]);
    return eventId;
  }

  /**
   * Save a complete private record before publishing its public projection. Saving a record that
   * is idle with a result to deliver schedules the delivery, so no release point has to.
   */
  private setRecord(record: ConversationRecord) {
    // A turn keeps the time it started through each of its states; the next turn gets its own.
    const working = WORKING_STATUSES.has(record.lifecycle.status);
    const next = {
      ...record,
      workingSince: working
        ? (this._record?.workingSince ?? record.workingSince ?? new Date().toISOString())
        : null,
    };
    this.ctx.storage.kv.put('conversation', next);
    this._record = next;
    this.setState(this.publicState);
    void this.scheduleDelivery().catch((error: unknown) => this.reportError(error));
  }

  /**
   * Built-in SDK hook when this Durable Object starts or wakes after idling.
   * getAgentByName() runs this before initialize() for a newly addressed object.
   * Restore saved state and flag operations that lost their in-memory execution handles.
   */
  override async onStart() {
    this._record = this.ctx.storage.kv.get<ConversationRecord>('conversation') ?? null;
    this.metering = this.ctx.storage.kv.get<MeteringState>('metering') ?? this.metering;
    // A new object has no saved conversation yet. Leave the private record null until initialize()
    // creates the record; this hook does not provision a sandbox.
    if (!this._record) return;
    if (this.metering.pending || !isEmptyUsage(this.metering.unreported)) this.scheduleFlush(0);
    const review = this._record.review;
    // A run, or a save PrairieLearn had not yet named a job for, that this object lost track of
    // because it restarted while waiting for PrairieLearn may or may not have happened. A save
    // with a job is still polled, since the schedule survives the restart. The record is saved
    // without scheduling delivery, which is scheduled below, after the SDK's own restart recovery.
    const interrupted = review && this.storedReview(review.id);
    if (review && interrupted?.running) {
      if (interrupted.kind === 'changes' && interrupted.jobSequenceId) {
        // Re-arm idempotently so a running job can never be stranded if its alarm row was lost.
        await this.schedule(
          0,
          'pollAppliedChanges',
          { reviewId: review.id, step: interrupted.pollStep ?? 0 },
          { idempotent: true },
        ).catch((error: unknown) => this.reportError(error));
      } else {
        const result =
          interrupted.kind === 'action'
            ? ({ decision: 'approved', outcome: { status: 'unknown' } } as const)
            : UNKNOWN_SAVE;
        this.ctx.storage.kv.put(reviewKey(review.id), { ...interrupted, running: false, result });
        this._record = { ...this._record, review: { ...review, result } as ReviewRecord };
        this.ctx.storage.kv.put('conversation', this._record);
      }
    }
    this.setState(this.publicState);
    // offline, blocked, and waiting_for_user are stable across wakes: none requires
    // reconstructing an in-flight operation. The remaining states need explicit recovery.
    switch (this.record.lifecycle.status) {
      case 'offline':
        // Offline awaits a message, or delivers a review result that arrived before the restart.
        await this.scheduleDelivery(1);
        return;
      case 'blocked':
        // Blocked awaits Resume, with automatic recovery as a fallback while a sandbox remains.
        if (this.record.sandboxId && !this.record.deadline) this.scheduleRecovery();
        return;
      case 'waiting_for_user':
        // The sandbox is ready for input; restore its idle shutdown using the saved expiry. The
        // delivery is scheduled first, since saving the deadline would otherwise schedule it
        // without the wake delay.
        await this.scheduleDelivery(1);
        await this.scheduleDeadline('idle', this.record.deadline?.at);
        return;
      case 'starting':
      case 'waiting_for_agent':
      case 'stopping':
      case 'destroying':
      case 'suspending': {
        const previousStatus = this.record.lifecycle.status;
        this.emitTelemetry([
          {
            event_type: 'conversation_recovered',
            name: previousStatus,
            ok: false,
            payload: { reason: 'do_restarted_mid_operation', sandboxId: this.record.sandboxId },
          },
        ]);
        this.block(
          previousStatus === 'starting'
            ? 'startup_failed'
            : previousStatus === 'destroying'
              ? 'cleanup_failed'
              : previousStatus === 'suspending'
                ? 'checkpoint_failed'
                : 'runtime_failed',
        );
        return;
      }
    }
  }

  /**
   * Set up conversation state and pin the course source and model.
   * The sandbox is created or restored when the first message arrives.
   */
  initialize(config: CourseSource, pages?: PageCatalog, approvalMode?: ApprovalMode) {
    if (this._record) throw new Error('Conversation is already initialized');
    // TODO: Define how existing sandboxes follow course repository/branch changes. Never
    // retarget an edited sandbox just because a reconnect supplies updated course labels.
    this.setRecord({
      lifecycle: { status: 'offline' },
      config: { ...config, model: this.env.OPENAI_MODEL },
      courseContext: null,
      sandboxId: null,
      nativeThreadId: null,
      checkpoint: null,
      review: null,
      deadline: null,
      sandboxLost: false,
      threadMayBeBehind: false,
      submittedMessageId: null,
      title: null,
      pages,
      approvalMode,
    });
  }

  /** PrairieLearn sets the mode once it has checked that the instructor owns the conversation. */
  setApprovalMode(approvalMode: ApprovalMode) {
    this.setRecord({ ...this.record, approvalMode });
  }

  /**
   * Built-in SDK hook when a chat WebSocket connects.
   * Accept trusted course context from PL and send the persisted chat history to that connection.
   */
  override async onConnect(connection: Connection, context: ConnectionContext) {
    const courseContext = CourseContextSchema.parse(
      JSON.parse(decodeURIComponent(context.request.headers.get('X-PL-Course-Context') ?? 'null')),
    );
    const rawUserId = context.request.headers.get('X-PL-User-Id');
    const userId = rawUserId && /^\d+$/.test(rawUserId) ? rawUserId : undefined;
    this.setRecord({ ...this.record, courseContext, ...(userId ? { userId } : {}) });
    connection.send(
      JSON.stringify({
        type: MessageType.CF_AGENT_CHAT_MESSAGES,
        messages: await this.sessions.session().getHistory(),
      }),
    );
    // Idempotent: every connection shares one interval schedule.
    await this.scheduleEvery(KEEPALIVE_SECONDS, 'sendKeepalive');
  }

  /** Clients ignore this message type; sending it only keeps proxied sockets from idling out. */
  async sendKeepalive() {
    const connections = [...this.getConnections()];
    if (connections.length === 0) {
      const schedule = await this.scheduleEvery(KEEPALIVE_SECONDS, 'sendKeepalive');
      await this.cancelSchedule(schedule.id);
      return;
    }
    for (const connection of connections) {
      connection.send(JSON.stringify({ type: 'course_agent_keepalive' }));
    }
  }

  override validateStateChange(_state: ConversationState, source: Connection | 'server') {
    if (source !== 'server') throw new Error('Conversation state is managed by PrairieLearn');
  }

  /** SDK restart recovery preserves buffered output but must never repeat file edits. */
  protected override async onChatRecovery() {
    if (this._record && this.record.lifecycle.status !== 'blocked') {
      this.emitTelemetry([
        {
          event_type: 'conversation_recovered',
          name: this.record.lifecycle.status,
          ok: false,
          payload: { reason: 'chat_recovery', sandboxId: this.record.sandboxId },
        },
      ]);
      this.block('runtime_failed');
    }
    return { continue: false };
  }

  private block(reason: Exclude<BlockedReason, 'usage_limit'>, sentryEventId?: string) {
    const from = this.record.lifecycle.status;
    // Callers report the underlying error separately.
    logEvent('conversation_blocked', {
      conversationId: this.name,
      from,
      reason,
    });
    this.setRecord({
      ...this.record,
      lifecycle: { status: 'blocked', reason },
      deadline: null,
    });
    this.emitTelemetry([
      {
        event_type: 'conversation_blocked',
        name: reason,
        ok: false,
        payload: { from, ...(sentryEventId ? { sentryEventId } : {}) },
      },
    ]);
    if (this.record.sandboxId) this.scheduleRecovery();
  }

  /**
   * A blocked conversation still holds a container whose unsaved edits are lost once its
   * inactivity timeout ends. Recover on the user's behalf if they have not resumed by then.
   */
  private scheduleRecovery() {
    void this.scheduleDeadline('recovery').catch((error: unknown) => this.reportError(error));
  }

  /**
   * Save a turn or idle deadline for the current sandbox and schedule onDeadline().
   * Use the supplied expiry when restoring an idle deadline; otherwise start the configured budget now.
   */
  private async scheduleDeadline(kind: Deadline['kind'], at?: string) {
    const sandboxId = this.record.sandboxId;
    if (!sandboxId) throw new Error('Deadline requires a live sandbox');
    const seconds = kind === 'turn' ? this.env.AGENT_TURN_SECONDS : this.env.USER_IDLE_SECONDS;
    const deadline: Deadline = {
      at: at ?? new Date(Date.now() + Number(seconds) * 1000).toISOString(),
      kind,
      sandboxId,
    };
    this.setRecord({ ...this.record, deadline });
    // Schedules use whole seconds: round up so the callback cannot fire too early.
    await this.schedule(
      new Date(Math.ceil(Math.max(Date.now(), Date.parse(deadline.at)) / 1000) * 1000),
      'onDeadline',
      deadline,
      { idempotent: true },
    );
  }

  /** Expired turns stop before backup; idle sandboxes can be backed up immediately. */
  async onDeadline(expected: Deadline) {
    const current = this.record.deadline;
    // State changes can replace the deadline or sandbox after a callback was queued.
    if (
      current?.at !== expected.at ||
      current.kind !== expected.kind ||
      current.sandboxId !== expected.sandboxId ||
      Date.parse(expected.at) > Date.now()
    ) {
      return;
    }
    if (expected.kind === 'idle') {
      await this.backupAndShutdown();
    } else if (expected.kind === 'recovery') {
      const recovered = await this.resume({ explicit: false }).catch((error: unknown) => {
        this.reportError(error);
        return false;
      });
      // Resume declines while other work owns the sandbox; check again later.
      if (!recovered && this.record.lifecycle.status === 'blocked' && this.record.sandboxId) {
        this.scheduleRecovery();
      }
    } else {
      await this.stopLive(true);
    }
  }

  /** Start tracking a provider request, or return null if too many are running. */
  private startProviderRequest(estimate: () => Usage, kind: string) {
    if (this.providerRequests.size >= MAX_PROVIDER_REQUESTS) return null;
    const abort = new AbortController();
    this.providerRequests.add(abort);
    const startedAt = Date.now();
    const turnId = this.active?.executionId;
    let status: number | undefined;
    let responseOk: boolean | undefined;
    const setStatus = (nextStatus: number, ok: boolean) => {
      status = nextStatus;
      responseOk = ok;
    };
    /** Records the request's usage once; unknown usage is charged the estimate. */
    const finish = (usage: Usage | null) => {
      if (!this.providerRequests.delete(abort)) return;
      if (!usage) logEvent('provider_usage_estimated', { conversationId: this.name });
      const actual = usage ?? estimate();
      if (this.active && this.active.executionId === turnId) {
        this.active.turnUsage = addUsage(this.active.turnUsage, actual);
      }
      this.emitTelemetry(
        [
          {
            event_type: 'model_request',
            name: kind,
            ok: usage !== null && (responseOk ?? true),
            elapsed_ms: Date.now() - startedAt,
            input_tokens: actual.inputTokens,
            input_tokens_cache_read: actual.cachedInputTokens,
            output_tokens: actual.outputTokens,
            output_tokens_reasoning: actual.reasoningTokens,
            payload: { estimated: usage === null, ...(status !== undefined ? { status } : {}) },
          },
        ],
        [],
        turnId,
      );
      this.recordUsage(actual);
    };
    // Nothing reads an aborted request, so its usage will never arrive.
    abort.signal.addEventListener('abort', () => finish(null));
    return { finish, setStatus, signal: abort.signal };
  }

  private recordUsage(usage: Usage) {
    if (isEmptyUsage(usage)) return;
    this.saveMetering({ ...this.metering, unreported: addUsage(this.metering.unreported, usage) });
    this.scheduleFlush(USAGE_FLUSH_SECONDS);
  }

  /**
   * Unsent usage always has a flush scheduled. Retries get a distinct payload: an idempotent
   * insert from inside a running callback would match that callback's own row, which is deleted
   * when it returns.
   */
  private scheduleFlush(delaySeconds: number, attempt = 0) {
    void this.schedule(delaySeconds, 'flushUsage', attempt ? { attempt } : undefined, {
      idempotent: true,
    }).catch((error: unknown) => this.reportError(error));
  }

  /**
   * Report all unsent usage, including usage recorded while a report was in flight, retrying with
   * backoff while PrairieLearn is unreachable.
   */
  async flushUsage(retry?: { attempt: number }) {
    while (this.metering.pending || !isEmptyUsage(this.metering.unreported)) {
      if (!(await this.reportUsage())) {
        const attempt = (retry?.attempt ?? 0) + 1;
        this.scheduleFlush(
          Math.min(USAGE_FLUSH_SECONDS * 2 ** attempt, MAX_FLUSH_RETRY_SECONDS),
          attempt,
        );
        return;
      }
    }
  }

  /** Ask PrairieLearn for a decision unless the current one is still known. */
  private checkUsageLimit(): Promise<boolean> | true {
    const fresh = this.allowedAt !== null && Date.now() - this.allowedAt < DECISION_TTL_MS;
    return this.metering.limitedUntil || fresh ? true : this.reportUsage();
  }

  private saveMetering(next: MeteringState) {
    const limitChanged = next.limitedUntil !== this.metering.limitedUntil;
    this.ctx.storage.kv.put('metering', next);
    this.metering = next;
    if (limitChanged && this._record) this.setState(this.publicState);
  }

  /**
   * Send usage since the last report and save PrairieLearn's decision for the next model request.
   * Returns false if PrairieLearn could not be reached or refused the report; the same report is
   * resent next time.
   */
  private reportUsage(): Promise<boolean> {
    this.reporting ??= this.sendUsageReport().finally(() => {
      this.reporting = null;
    });
    return this.reporting;
  }

  private async sendUsageReport() {
    let report = this.metering.pending;
    if (!report) {
      report = {
        reportId: crypto.randomUUID(),
        model: this.record.config.model,
        usage: this.metering.unreported,
      };
      // A report without usage only asks for a decision, so there is nothing to persist for retry.
      if (!isEmptyUsage(report.usage)) {
        this.saveMetering({ ...this.metering, pending: report, unreported: emptyUsage() });
      }
    }
    let response: Response;
    try {
      response = await this.fetchPlWebserver('usage', report);
    } catch (error) {
      logEvent('usage_report_unavailable', { conversationId: this.name, error: String(error) });
      return false;
    }
    if (response.status >= 500) {
      logEvent('usage_report_unavailable', { conversationId: this.name, status: response.status });
      return false;
    }
    const decision = response.ok
      ? UsageDecisionSchema.safeParse(await response.json().catch(() => null))
      : null;
    if (!decision?.success) {
      // A rejected report is a configuration or deployment fault, such as a rotated token, an
      // unpriced model or a PrairieLearn without this route. Keep the report pending so the
      // conversation recovers once it is fixed.
      this.reportError(new Error(`Usage report was rejected with ${response.status}`));
      logEvent('usage_report_rejected', { conversationId: this.name, status: response.status });
      return false;
    }
    // Only Resume clears the limit, so an allowed decision leaves an existing one in place. A
    // decision answered after its reset time no longer applies.
    const { data } = decision;
    this.saveMetering({
      ...this.metering,
      pending: null,
      limitedUntil:
        data.status === 'limited' && Date.parse(data.retryAt) > Date.now()
          ? data.retryAt
          : this.metering.limitedUntil,
    });
    this.allowedAt = decision.data.status === 'allowed' ? Date.now() : null;
    return true;
  }

  /**
   * Calls the PrairieLearn web server's course agent service routes, relative to its configured
   * URL so a path prefix is kept. A request with a body is a POST.
   */
  private fetchPlWebserver(path: string, body?: unknown, timeoutMs = 10_000) {
    const base = this.env.PL_SERVICE_URL.endsWith('/')
      ? this.env.PL_SERVICE_URL
      : `${this.env.PL_SERVICE_URL}/`;
    return fetch(new URL(`pl/api/course-agent/conversations/${this.name}/${path}`, base), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${this.env.PL_SERVICE_TOKEN}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private get approvalMode() {
    return this.record.approvalMode ?? 'approval_required';
  }

  /**
   * Admit a model or search request from the current turn, asking PrairieLearn first when its
   * last decision is stale.
   */
  private async admit(executionId: string): Promise<Admission> {
    const reached = await this.checkUsageLimit();
    if (this.metering.limitedUntil) {
      this.interruptForUsageLimit();
      return 'limited';
    }
    if (!reached) return 'unavailable';
    if (
      this.active?.executionId !== executionId ||
      this.active.finishing ||
      this.record.lifecycle.status === 'stopping' ||
      this.sandboxShutdown
    ) {
      return 'stopped';
    }
    return 'allowed';
  }

  private forwardModelResponse(
    response: Response,
    {
      finish,
      setStatus,
      signal,
    }: {
      finish: (usage: Usage | null) => void;
      setStatus: (status: number, ok: boolean) => void;
      signal: AbortSignal;
    },
    tally: ModelRequestTally,
  ): Response {
    setStatus(response.status, response.ok);
    if (!response.ok) {
      // The provider does not bill a request it rejected or failed to serve.
      finish(emptyUsage());
      return response;
    }
    if (!response.body) throw new Error('Provider returned no response body');
    // The caller gets the provider's bytes unchanged; a copy is read for the final usage.
    const [forwarded, metered] = response.body.tee();
    void this.keepAliveWhile(async () => {
      try {
        const reader = parseJsonEventStream({
          stream: metered,
          schema: ModelEventSchema,
        }).getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (!chunk.value.success) continue;
          const event = chunk.value.value;
          tallyModelEvent(event, tally);
          if (
            ['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)
          ) {
            const usage = requestUsage(event);
            // A failed response that reports no usage was not billed.
            const charged = usage ?? (event.type === 'response.failed' ? emptyUsage() : null);
            if (charged) finish(charged);
          }
        }
      } finally {
        // Charges the estimate unless the usage was recorded above.
        finish(null);
      }
    }).catch((error: unknown) => {
      // Turn completion aborts requests nothing reads anymore; that is not a failure.
      if (!signal.aborted) this.reportError(error);
    });
    const headers = new Headers(response.headers);
    // fetch() decoded the body, so the provider's length and encoding no longer apply.
    headers.delete('Content-Length');
    headers.delete('Content-Encoding');
    return new Response(forwarded, { headers, status: response.status });
  }

  private interruptForUsageLimit() {
    const active = this.active;
    if (!active) return;
    // Let the provider-facing error return before interrupting its waiting native caller.
    void this.keepAliveWhile(async () => {
      await scheduler.wait(0);
      if (this.active === active) await this.stopLive();
    }).catch((error: unknown) => this.reportError(error));
  }

  private openai(path: string, body: string, signal?: AbortSignal) {
    return fetch(`${OPENAI_API}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body,
      redirect: 'manual',
      signal,
    });
  }

  /** The sandbox's model outbound binding calls this; only the current turn may use the model. */
  async proxyModelRequest(body: string, executionId: string): Promise<Response> {
    if (this.active?.executionId !== executionId) {
      return new Response('Forbidden', { status: 403 });
    }
    const admission = await this.admit(executionId);
    const tally: ModelRequestTally = {
      bodyLength: body.length,
      characters: 0,
      generatingSince: null,
    };
    const requestKind = telemetrySink(this.env) ? (safeCodexRequestKind(body) ?? 'turn') : 'turn';
    const request =
      admission === 'allowed'
        ? this.startProviderRequest(() => estimateUsage(tally), requestKind)
        : null;
    if (!request) {
      if (admission === 'limited') {
        return Response.json(
          {
            error: {
              code: 'course_agent_usage_limit',
              message: 'The AI usage limit was reached.',
            },
          },
          { status: 429 },
        );
      }
      if (admission === 'unavailable') {
        // Codex retries server errors, and its retry resends the pending report.
        return new Response('Usage could not be recorded', { status: 503 });
      }
      if (admission === 'stopped') return new Response('Execution stopped', { status: 409 });
      return new Response('Too many model requests are running', { status: 429 });
    }
    try {
      const response = await this.openai('/v1/responses', body, request.signal);
      return this.forwardModelResponse(response, request, tally);
    } catch (error) {
      // An aborted request was charged its estimate; one that failed to connect was not billed.
      request.setStatus(0, false);
      request.finish(emptyUsage());
      if (request.signal.aborted) return new Response('Execution stopped', { status: 409 });
      throw error;
    }
  }

  /**
   * The sandbox's model outbound binding calls this for a validated web request. Each command is
   * charged as one web search call, since the provider reports no usage for them.
   */
  async proxySearchRequest(
    body: string,
    operations: number,
    executionId: string,
  ): Promise<Response> {
    if (this.active?.executionId !== executionId) {
      return new Response('Forbidden', { status: 403 });
    }
    const admission = await this.admit(executionId);
    const usage = { ...emptyUsage(), webSearchCalls: operations };
    const request =
      admission === 'allowed' ? this.startProviderRequest(() => usage, 'web_search') : null;
    if (!request) {
      return Response.json({
        output: admission === 'allowed' ? SEARCH_BUSY : SEARCH_NOT_ADMITTED[admission],
      });
    }
    try {
      const response = await this.openai('/v1/alpha/search', body, request.signal);
      request.setStatus(response.status, response.ok);
      request.finish(response.ok ? usage : emptyUsage());
      return response;
    } catch (error) {
      request.setStatus(0, false);
      request.finish(emptyUsage());
      if (request.signal.aborted) return Response.json({ output: SEARCH_NOT_ADMITTED.stopped });
      throw error;
    }
  }

  /** Stop retains admission until both sandbox cleanup and SDK completion finish. */
  private async stopLive(shutdown = false) {
    const active = this.active;
    if (!active) {
      this.block('runtime_failed');
      return;
    }
    active.shutdown ||= shutdown;
    this.setRecord({ ...this.record, lifecycle: { status: 'stopping' }, deadline: null });
    active.stop ??= active.execution.stop();
    await active.stop;
  }

  /**
   * SDK inbound-message hook: admit one input and return its sandbox output stream. An SDK
   * continuation delivers the saved review result; a user message is submitted as written.
   */
  override async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    if (!options) throw new Error('Missing SDK chat options');
    const continuation = options.continuation === true;
    // Capture input before any await lets another connection append to history.
    const unsentIds = this.record.unsentMessageIds ?? [];
    const unsent = this.messages.filter(({ id }) => unsentIds.includes(id));
    // Resume after the usage limit runs the messages it refused, without a new one.
    const message = continuation
      ? null
      : (nextUserMessage(this.messages, this.record.submittedMessageId ?? null) ??
        unsent.at(-1) ??
        null);
    const earlier = historyBefore(this.messages, message).filter(
      ({ id }) => !unsentIds.includes(id),
    );
    // Messages refused by the usage limit are sent with this one.
    const sent = message ? [...unsent.filter((entry) => entry !== message), message] : [];
    const attachments = sent.flatMap(attachmentsOf);
    const checkedSandboxId = this.record.sandboxId;
    const [running, images] = await Promise.all([
      checkedSandboxId === null || this.env.CourseSandbox.getByName(checkedSandboxId).isRunning(),
      this.findImages(attachments),
      // Check the usage limit before a message boots a sandbox or generates a title. The first
      // model request then finds the decision fresh. If PrairieLearn is unreachable, that request
      // reports the failure instead. Continuations are checked before they are scheduled, and
      // one that races a new limit is stopped by its first model request.
      continuation || this.checkUsageLimit(),
    ]);
    const lost = !running;
    const review = this.record.review;
    const status = this.record.lifecycle.status;
    // Read with `review`: a denial recorded during the await settles the review it admits by.
    const deniedReviewId = continuation ? null : (this.record.deniedByMessage ?? null);
    const outcome = review && reviewOutcome(review);
    // The review result this turn gives the agent: in a continuation of its own, or, when it waits
    // for the instructor, before their message.
    const reviewResultDelivery =
      review && outcome && (continuation || review.waitsForResume)
        ? { review, result: outcome, withMessage: !continuation }
        : null;
    const deniedAction = deniedReviewId
      ? this.storedCourseAction(deniedReviewId)?.action
      : undefined;
    // deliverWaitingResult() claims the conversation before the SDK calls back for a continuation.
    const admitted = continuation
      ? reviewResultDelivery && status === 'waiting_for_agent'
      : (!review || reviewResultDelivery) &&
        (status === 'offline' || status === 'waiting_for_user');
    const refuse = (reason: string) => {
      // The SDK has already saved the message. Count it as handled, or the next submit would
      // send this refused prompt in place of the user's next one.
      if (message) this.setRecord({ ...this.record, submittedMessageId: message.id });
      return new Error(reason);
    };
    if (!admitted || this.active || this.recovering || this.sandboxShutdown) {
      throw refuse('Scout is not ready yet.');
    }
    if (message && this.metering.limitedUntil) {
      this.setRecord({
        ...this.record,
        submittedMessageId: message.id,
        unsentMessageIds: sent.map(({ id }) => id),
      });
      // The usage limit notice explains the refusal; an empty reply adds nothing to history.
      return createUIMessageStreamResponse({
        stream: new ReadableStream({ start: (c) => c.close() }),
      });
    }
    if (!images) {
      // A refused message's expired attachment would refuse every later message too.
      this.setRecord({ ...this.record, unsentMessageIds: [] });
      throw refuse('An attached file is no longer available. Attach it again.');
    }
    if (!continuation && !message) throw new Error('Expected a new user message');
    const abandoned = lost && this.record.sandboxId === checkedSandboxId;
    // A delivery has already claimed the conversation, so its turn started before the loss.
    const workingSince = this.record.workingSince ?? null;
    if (abandoned) this.abandonLostSandbox();
    if (message && earlier.length === 0 && !this.record.title) {
      this.startTitle(sent[0]);
    }
    const startup = this.record.sandboxId === null;
    const source = this.record.config;
    const location =
      message && UserMessageMetadataSchema.safeParse(message.metadata ?? {}).data?.location;
    // File parts are left out rather than joined as blank lines.
    const messageText = sent
      .map((entry) =>
        entry.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'),
      )
      .join('\n\n');
    const input: TurnInput = {
      ...(reviewResultDelivery && !reviewResultDelivery.withMessage
        ? {
            tag: reviewTag(reviewResultDelivery.review.id),
            once: true,
            text: describeReviewResult(reviewResultDelivery.result, source.type),
          }
        : {
            tag: messageTag(message!.id),
            text: formatRequest(
              deniedReviewId
                ? describeDenialMessage(messageText, deniedAction)
                : reviewResultDelivery
                  ? describeResultWithMessage(reviewResultDelivery.result, source.type, messageText)
                  : messageText,
              attachments,
              images,
            ),
            images: attachments.filter(({ id }) => images.has(id)).map(attachmentPath),
            ...(location ? { page: describePageLocation(location) } : {}),
          }),
      // A restored or new thread may lack turns that chat history has.
      ...((startup || this.record.threadMayBeBehind) && earlier.length > 0
        ? { catchUp: (latestTag) => buildCatchUp(missedTurns(earlier, latestTag), source.type) }
        : {}),
    };
    const startedAt = Date.now();
    const log = (event: string, fields: Record<string, unknown> = {}) =>
      logEvent(event, {
        conversationId: this.name,
        sandboxId: this.record.sandboxId,
        elapsedMs: Date.now() - startedAt,
        ...fields,
      });
    this.setRecord({
      ...this.record,
      // A user message acknowledges an earlier loss unless this message found it.
      sandboxLost: abandoned || (continuation && this.record.sandboxLost),
      sandboxId: startup ? crypto.randomUUID() : this.record.sandboxId,
      lifecycle: { status: startup ? 'starting' : 'waiting_for_agent' },
      workingSince,
      threadMayBeBehind: startup || this.record.threadMayBeBehind,
      // Prompts are never resubmitted, even if this turn fails before Codex accepts it.
      submittedMessageId: message?.id ?? this.record.submittedMessageId ?? null,
      unsentMessageIds: [],
    });
    log('turn_started', { startup });
    const feedback = (this.feedback ??= feedbackReporter(() => this.prairieLearnContext()));
    const native = (this.native ??= new CodexAppServerClient(
      this.sandbox,
      {
        listCourseDatasets: () => listCourseDatasets(this.prairieLearnContext()),
        getCourseData: (request) =>
          getCourseData({ ...this.prairieLearnContext(), sandbox: this.sandbox, request }),
        migrateAssessmentAllowAccess: (request) =>
          migrateAssessmentAllowAccess({ ...this.prairieLearnContext(), request }),
        requestCourseAction: (request) => this.requestCourseAction(request),
      },
      (target) => resolveNavigation(this.prairieLearnContext(), target),
      (report) => this.reportFeedback(feedback, report),
    ));
    let nativeThreadId = this.record.nativeThreadId;
    const executionId = crypto.randomUUID();
    const execution = new SandboxTurn(this.sandbox, native, {
      // A continuation is appended to the last assistant message; the SDK ignores this ID then.
      messageId: crypto.randomUUID(),
      input,
      startup,
      onReview: () => this.captureReview(source),
      prepare: async () => {
        await this.scheduleDeadline('turn');
        if (startup) {
          log('turn_sandbox_prepare_requested');
          const started = await this.sandbox.prepare(this.record.config, this.record.checkpoint);
          log('turn_sandbox_prepare_finished', started);
        }
        await this.sandbox.authorizeModel({
          model: this.record.config.model,
          conversationId: this.name,
          executionId,
        });
        const toWrite = [...attachmentsToWrite(earlier, null, startup), ...attachments];
        if (toWrite.length > 0) await this.sandbox.writeAttachments(this.name, toWrite);
        if (reviewResultDelivery) await this.advanceLocalBaseline(reviewResultDelivery.review);
      },
      addCourseFiles:
        startup && !this.record.checkpoint
          ? async () => {
              log('turn_course_files_started');
              log(
                'turn_course_files_ready',
                await this.sandbox.addCourseFiles(
                  this.record.config,
                  this.record.courseContext?.courseId,
                ),
              );
            }
          : undefined,
      loadActions: (signal) =>
        fetchCourseActionCatalog(this.prairieLearnContext(), {
          signal,
          onError: (error) => this.reportError(error),
        }),
      thread: {
        model: this.record.config.model,
        instructions: buildInstructions(this.record.courseContext ?? undefined, source.type),
        threadId: this.record.nativeThreadId,
        pages: this.record.pages ?? [],
      },
      timezone: this.record.courseContext?.timezone,
      // Codex saves a new thread only with its first accepted input, so saving the ID earlier
      // would leave a thread that can never be resumed if submission fails.
      onThread: (id) => {
        nativeThreadId = id;
      },
      onReady: () => this.setRecord({ ...this.record, lifecycle: { status: 'waiting_for_agent' } }),
      onAccepted: (nativeTurnId) => {
        // The agent now has the denial, so a later message must not deliver it again.
        if (deniedReviewId) native.emit(denialMarker(deniedReviewId));
        this.setRecord({
          ...this.record,
          nativeThreadId,
          threadMayBeBehind: false,
          deniedByMessage: deniedReviewId ? null : this.record.deniedByMessage,
        });
        if (nativeTurnId) this.stash({ nativeTurnId });
        if (reviewResultDelivery) {
          // The agent now has the result: mark it in chat history, so an attempt that fails first
          // leaves no marker, and drop the snapshot so new messages are admitted.
          const summary = summarizeReview(reviewResultDelivery.result);
          native.emit(
            reviewResultDelivery.withMessage
              ? reviewResultMarker(reviewResultDelivery.review.id, summary)
              : turnMarker(input.tag, summary),
          );
          this.settleReview(reviewResultDelivery.review.id);
        }
      },
      log,
    });
    const previousAssistant = lastAssistantMessage(this.messages);
    const previousToolPartIds = new Set(
      continuation && previousAssistant
        ? previousAssistant.parts.flatMap((part) =>
            part.type === 'data-tool' && 'id' in part && typeof part.id === 'string'
              ? [part.id]
              : [],
          )
        : [],
    );
    const active: ActiveTurn = {
      executionId,
      requestId: options.requestId,
      startedAt,
      execution,
      sdkFinished: Promise.withResolvers<undefined>(),
      released: Promise.withResolvers<undefined>(),
      stop: null,
      shutdown: false,
      deliveringReviewId: reviewResultDelivery?.review.id ?? null,
      finishing: false,
      feedbackSent: 0,
      turnUsage: emptyUsage(),
      previousAssistantId: previousAssistant?.id ?? null,
      previousAssistantPartCount:
        continuation && previousAssistant ? previousAssistant.parts.length : 0,
      previousToolPartIds,
    };
    this.active = active;
    this.emitTelemetry(
      [
        {
          event_type: 'turn_started',
          name: continuation ? 'continuation' : 'user',
          ok: true,
          payload: {
            startup,
            continuation,
            approvalMode: this.approvalMode,
            abandoned,
          },
        },
        ...sent.map((entry) => ({
          event_type: 'message' as const,
          name: 'user',
          ok: true,
          payload: sanitizeMessageForTelemetry(entry),
        })),
      ],
      [],
      executionId,
    );
    const abort = () => {
      void this.stopLive().catch((error: unknown) => {
        this.reportError(error);
        this.block('runtime_failed');
      });
    };
    options.abortSignal?.addEventListener('abort', abort, { once: true });
    if (options.abortSignal?.aborted) abort();
    // SDK Stop can finish its response before the container stops. Keep cleanup alive.
    void this.keepAliveWhile(() => this.finishTurn(active))
      .catch((error: unknown) => {
        this.reportError(error);
        if (
          this.record.lifecycle.status !== 'blocked' &&
          this.record.lifecycle.status !== 'offline'
        ) {
          this.block('runtime_failed');
        }
      })
      .finally(() => options.abortSignal?.removeEventListener('abort', abort));
    return createUIMessageStreamResponse({ stream: execution.stream });
  }

  /**
   * RPC from the chat socket: add a message to the turn that is running, so staff do not wait
   * for it to end. Returns false if no turn can take it, and the browser keeps the text then.
   */
  @callable()
  async steer(body: unknown) {
    const steer = SteerInputSchema.parse(body);
    const native = this.native;
    // A review awaiting its result refuses input here as it does between turns.
    if (
      !this.active ||
      !native?.streaming ||
      this.record.lifecycle.status !== 'waiting_for_agent' ||
      this.record.review
    ) {
      return false;
    }
    const input = {
      tag: steerTag(steer.id),
      text: steer.text,
      ...(steer.location ? { page: describePageLocation(steer.location) } : {}),
    };
    try {
      await native.steer(input, steerMarker(steer));
    } catch (error) {
      // Codex refuses a message once the turn has ended; a failed connection ends the turn too.
      logEvent('steer_refused', { conversationId: this.name, reason: String(error) });
      return false;
    }
    return true;
  }

  /** Runs alongside sandbox startup, so the title adds no latency to the first turn. */
  private startTitle(message: UIMessage) {
    const text = message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
    if (!text.trim()) return;
    void this.keepAliveWhile(async () => {
      const title = await generateTitle({
        apiKey: this.env.OPENAI_API_KEY,
        model: this.record.config.model,
        message: text,
      });
      if (title) this.setRecord({ ...this.record, title });
    }).catch((error: unknown) => this.reportError(error));
  }

  /** Which attachments are images, or null if any upload is missing. */
  private async findImages(attachments: Attachment[]) {
    const uploads = await Promise.all(
      attachments.map(({ id }) =>
        this.env.CHECKPOINTS.get(uploadKey(this.name, id), {
          range: new Headers({ range: `bytes=0-${IMAGE_SIGNATURE_BYTES - 1}` }),
        }),
      ),
    );
    const images = new Set<string>();
    for (const [index, upload] of uploads.entries()) {
      if (!upload) return null;
      if (imageType(new Uint8Array(await upload.arrayBuffer()))) images.add(attachments[index].id);
    }
    return images;
  }

  /** SDK persistence hook, which also runs on messages the browser sends. */
  protected override sanitizeMessageForPersistence(message: UIMessage) {
    return keepUploadReferences(message);
  }

  /** SDK completion hook: release the SDK half of the active operation. */
  protected override async onChatResponse(result: ChatResponseResult) {
    if (this.active?.requestId === result.requestId) this.active.sdkFinished.resolve(undefined);
  }

  /** The single completion path chooses waiting, startup cleanup, or deadline shutdown. */
  private async finishTurn(active: ActiveTurn) {
    const result = await active.execution.finished;
    logEvent('turn_finished', {
      conversationId: this.name,
      phase: result.phase,
      stopped: result.stopped,
      failed: result.error !== undefined,
      elapsedMs: Date.now() - active.startedAt,
    });
    if (result.stopped || result.error) this.native = null;
    // A delivery turn that ended before the agent received its result waits for the next message.
    // So does a review whose turn was stopped, so that an automatic approval cannot continue it.
    const review = this.record.review;
    const stoppedByUser = result.stopped && !active.shutdown;
    if (review && (review.id === active.deliveringReviewId || stoppedByUser)) {
      this.setRecord({ ...this.record, review: { ...review, waitsForResume: true } });
    }
    let sentryEventId: string | undefined;
    if (result.error) {
      sentryEventId = this.reportError(result.error);
      this.block(result.phase === 'startup' ? 'startup_failed' : 'runtime_failed', sentryEventId);
    }
    await active.sdkFinished.promise;
    const lastAssistant = lastAssistantMessage(this.messages);
    const turnAssistant =
      lastAssistant &&
      (active.deliveringReviewId !== null || lastAssistant.id !== active.previousAssistantId)
        ? lastAssistant
        : null;
    const assistantMessageForTelemetry = turnAssistant
      ? turnAssistant.id === active.previousAssistantId
        ? {
            ...turnAssistant,
            parts: turnAssistant.parts.slice(active.previousAssistantPartCount),
          }
        : turnAssistant
      : null;
    const toolEvents = turnAssistant
      ? extractToolCallEvents(
          turnAssistant.parts,
          this.telemetryBase(active.executionId),
          active.previousToolPartIds,
        )
      : [];
    this.emitTelemetry(
      [
        {
          event_type: 'turn_finished',
          name: result.phase,
          ok: !result.error && !result.stopped,
          elapsed_ms: Date.now() - active.startedAt,
          input_tokens: active.turnUsage.inputTokens,
          input_tokens_cache_read: active.turnUsage.cachedInputTokens,
          output_tokens: active.turnUsage.outputTokens,
          output_tokens_reasoning: active.turnUsage.reasoningTokens,
          payload: {
            stopped: result.stopped,
            stoppedByUser,
            failed: result.error !== undefined,
            approvalMode: this.approvalMode,
            ...(result.error
              ? {
                  error:
                    result.error instanceof Error ? result.error.message : String(result.error),
                }
              : {}),
            ...(sentryEventId ? { sentryEventId } : {}),
          },
        },
        ...(assistantMessageForTelemetry && assistantMessageForTelemetry.parts.length > 0
          ? [
              {
                event_type: 'message' as const,
                name: 'assistant',
                ok: !result.error && !result.stopped,
                payload: sanitizeMessageForTelemetry(assistantMessageForTelemetry),
              },
            ]
          : []),
      ],
      toolEvents,
      active.executionId,
    );
    // Nothing reads a provider request that is still running after Stop, so abort it rather than
    // pay for the rest of its output; it is charged its estimate.
    active.finishing = true;
    for (const abort of this.providerRequests) abort.abort();
    // Report the turn's remaining usage now, so Stats and the usage limits include it. This also
    // runs when limited: a request can finish after the decision that limited the turn.
    void this.keepAliveWhile(() => this.flushUsage()).catch((error: unknown) =>
      this.reportError(error),
    );
    if (this.active !== active) return;
    try {
      await active.stop;
    } finally {
      this.active = null;
      active.released.resolve(undefined);
      if (active.stop) this.native = null;
    }
    if (this.record.lifecycle.status === 'blocked') return;
    if (result.stopped && result.phase === 'startup') {
      await this.discardStartup();
    } else if (active.shutdown) {
      await this.backupAndShutdown();
    } else {
      this.setRecord({ ...this.record, lifecycle: { status: 'waiting_for_user' } });
      await this.scheduleDeadline('idle');
    }
  }

  /** RPC: reserve room for an upload under this conversation's cap, or refuse it. */
  async reserveUpload(size: number) {
    return await this.uploadQuota.reserve(size);
  }

  /** RPC: return the room reserved for an upload that was not stored. */
  async releaseUpload(size: number) {
    await this.uploadQuota.release(size);
  }

  /**
   * Resume repairs a blocked sandbox, clears a usage limit that no longer applies, then delivers a
   * waiting review result, even one that waits for Resume. It never repeats an interrupted prompt.
   * Automatic recovery passes explicit: false so it only repairs; a result that does not wait for
   * Resume is still delivered afterwards. Returns false if there was nothing to resume or another
   * Resume is underway.
   */
  async resume({ explicit = true }: { explicit?: boolean } = {}): Promise<boolean> {
    // A waiting result is delivered when the current turn ends, or is being delivered now (for
    // example, already started before Resume), so there is nothing to repair.
    if (this.record.review?.result && this.record.lifecycle.status === 'waiting_for_agent') {
      return true;
    }
    // Another Resume, shutdown, or unfinished turn must not modify this sandbox concurrently.
    if (this.active || this.recovering || this.sandboxShutdown) return false;
    const lifecycle = this.record.lifecycle;
    if (lifecycle.status === 'blocked') {
      this.recovering = true;
      try {
        switch (lifecycle.reason) {
          case 'startup_failed':
            await this.discardStartup();
            break;
          case 'runtime_failed':
          case 'checkpoint_failed':
            await this.backupAndShutdown();
            break;
          case 'cleanup_failed':
            await this.destroyCheckpointed();
        }
      } finally {
        this.recovering = false;
      }
    } else if (!this.record.review?.result && !this.metering.limitedUntil) {
      return false;
    }
    // Automatic recovery leaves the limit for the user to clear.
    if (this.metering.limitedUntil && explicit) {
      // A limit that still applies is not an error: the decision refreshed its reset time, which
      // the browser shows in place of the old one.
      if (!(await this.clearUsageLimit())) return true;
      if (this.record.unsentMessageIds?.length) {
        void this.keepAliveWhile(async () => {
          await this.saveMessages((messages) => [...messages]);
        }).catch((error: unknown) => this.reportError(error));
      }
    }
    // Saving the record schedules the delivery, now that the usage limit allows it.
    const review = this.record.review;
    if (explicit && review?.result) {
      this.setRecord({ ...this.record, review: { ...review, waitsForResume: false } });
    }
    return true;
  }

  /**
   * Clear a saved usage limit if PrairieLearn no longer applies it. PrairieLearn can lift a limit
   * before its saved reset time, or answer with a later one when another limit applies. The limit
   * stays until PrairieLearn answers, since clearing it sends any refused messages, which a turn
   * that cannot be admitted would lose. The decision must follow all unsent usage: a retried
   * report is answered before the usage recorded after it is counted.
   */
  private async clearUsageLimit() {
    this.recovering = true;
    try {
      // Resume is the user returning, so the sandbox it sends refused messages to stays idle for a
      // full period rather than shutting down while PrairieLearn answers.
      if (this.record.deadline?.kind === 'idle') await this.scheduleDeadline('idle');
      do {
        if (!(await this.reportUsage())) {
          throw new Error('PrairieLearn did not answer whether the usage limit still applies');
        }
      } while (this.metering.pending || !isEmptyUsage(this.metering.unreported));
      if (this.allowedAt === null) return false;
    } finally {
      this.recovering = false;
    }
    this.saveMetering({ ...this.metering, limitedUntil: null });
    return true;
  }

  /** Discard interrupted setup while retaining the last committed checkpoint. */
  private async discardStartup() {
    try {
      if (this.record.sandboxId && (await this.sandbox.isRunning())) await this.sandbox.destroy();
      this.setRecord({
        ...this.record,
        sandboxId: null,
        deadline: null,
        nativeThreadId: this.record.checkpoint ? this.record.nativeThreadId : null,
        lifecycle: { status: 'offline' },
      });
    } catch (error) {
      this.block('startup_failed');
      throw error;
    }
  }

  /**
   * A stopped container has already lost its edits since the last checkpoint, so backing it up
   * can never succeed. Drop it; the next turn restores the checkpoint (or the course source).
   */
  private abandonLostSandbox() {
    this.native?.close();
    this.native = null;
    this.setRecord({
      ...this.record,
      sandboxId: null,
      deadline: null,
      // The native thread lives in the sandbox, so it survives only through a checkpoint.
      nativeThreadId: this.record.checkpoint ? this.record.nativeThreadId : null,
      sandboxLost: true,
      lifecycle: { status: 'offline' },
    });
  }

  /**
   * Save a snapshot of the agent's edits as a new review. The tool call returns immediately, and
   * the result arrives in a later turn, so no native request waits on an instructor.
   */
  private async captureReview(source: CourseSource) {
    if (this.record.review) return REVIEW_PENDING;
    const turn = this.active;
    let snapshot: ReviewSnapshot;
    try {
      const capture = await this.sandbox.captureReview(source);
      if ('unsupported' in capture) {
        return { success: false, text: `Could not submit the review: ${capture.unsupported}` };
      }
      snapshot = capture;
    } catch (error) {
      this.reportError(error);
      return {
        success: false,
        text: `Could not submit the review: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    // Parallel calls can each pass the first check while capturing.
    if (this.record.review) return REVIEW_PENDING;
    // A turn that stopped or failed during capture can no longer show the review, so it must not
    // record one.
    if (!turn || this.active !== turn || turn.stop || !this.native?.streaming) {
      return { success: false, text: 'The turn ended before the changes were submitted.' };
    }
    if (snapshot.additions.length === 0 && snapshot.deletions.length === 0) {
      return { success: false, text: 'There are no course changes to review.' };
    }
    const id = crypto.randomUUID();
    const autoApprove = this.approvalMode === 'always_approve';
    if (autoApprove) this.autoApprovingReviewId = id;
    this.ctx.storage.kv.put(reviewKey(id), {
      kind: 'changes',
      autoApproved: false,
      running: false,
      jobSequenceId: null,
      result: null,
    } satisfies StoredCourseChanges);
    snapshot.additions.forEach((file, index) =>
      this.ctx.storage.kv.put(reviewFileKey(id, index), file.contents),
    );
    this.setRecord({
      ...this.record,
      review: {
        id,
        kind: 'changes',
        snapshot: {
          ...snapshot,
          additions: snapshot.additions.map(({ path }) => ({ path, contents: '' })),
        },
        result: null,
        waitsForResume: false,
      },
    });
    // Chat history shows the review by ID; its contents and outcome stay out of history. It is
    // emitted with no await since the checks above, so the stream is still open to record it.
    this.native.emit({ type: 'data-review', id, data: { reviewId: id } satisfies ReviewPart });
    let autoApproved = false;
    if (autoApprove) {
      try {
        const outcome = await this.decideCourseChanges(
          id,
          { decision: 'approved' },
          { autoApproved: true },
        );
        autoApproved = outcome !== null && 'decision' in outcome && outcome.decision === 'approved';
      } finally {
        this.finishAutoApproving(id);
      }
    }
    const autoApprovalSettled = autoApproved && this.storedCourseChanges(id)?.result !== null;
    return {
      success: true,
      text: autoApprovalSettled
        ? 'Automatic saving could not be confirmed; edits after this point are not part of this save. Details arrive in a later message. End your turn now without saying the changes were saved or await approval, and make no further edits or tool calls.'
        : autoApproved
          ? 'Saving and syncing the changes automatically; edits after this point are not part of this save. The result arrives in a later message. End your turn now with a brief summary of the changes for staff, unless you already gave one, without saying they await approval, and make no further edits or tool calls.'
          : 'Submitted the changes for instructor review; edits after this point are not part of it. The decision arrives in a later message. End your turn now with a brief summary of the submitted changes for staff, unless you already gave one, and make no further edits or tool calls.',
    };
  }

  private reviewFiles(review: Extract<ReviewRecord, { snapshot: ReviewSnapshot }>) {
    return review.snapshot.additions.map((file, index) => ({
      path: file.path,
      contents: this.ctx.storage.kv.get<string>(reviewFileKey(review.id, index))!,
    }));
  }

  /** Automatic approval finished; a review PrairieLearn refused waits for the instructor. */
  private finishAutoApproving(reviewId: string) {
    if (this.autoApprovingReviewId !== reviewId) return;
    this.autoApprovingReviewId = null;
    this.setState(this.publicState);
  }

  /** The agent has received the result: drop the snapshot so new messages are admitted. */
  private settleReview(reviewId: string) {
    const review = this.record.review;
    if (review?.id !== reviewId) return;
    if (review.kind === 'changes') {
      review.snapshot.additions.forEach((_, index) =>
        this.ctx.storage.kv.delete(reviewFileKey(review.id, index)),
      );
    }
    this.setRecord({ ...this.record, review: null });
  }

  /** Before the agent continues, make saved local files the next review's baseline. */
  private async advanceLocalBaseline(review: ReviewRecord) {
    if (review.kind !== 'changes' || review.result?.publication.status !== 'saved_locally') return;
    await this.sandbox.advanceLocalBaseline([
      ...this.reviewFiles(review),
      ...review.snapshot.deletions.map((file) => ({ path: file.path, contents: null })),
    ]);
  }

  /**
   * The review remains available without restoring or waking a sandbox, for good. The snapshot of
   * file changes is kept only until the agent receives their result: pending reads include it to
   * render the diff, while `forSave` serves it only for changes marked running.
   */
  getReview(
    reviewId: string,
    { forSave = false }: { forSave?: boolean } = {},
  ): ServiceReview | null {
    const action = this.storedCourseAction(reviewId);
    if (action) return { id: reviewId, ...action };
    const changes = this.storedCourseChanges(reviewId);
    if (!changes) return null;
    const review = this.record.review;
    const includeSnapshot = forSave ? changes.running : !changes.running && !changes.result;
    const snapshot =
      includeSnapshot && review?.id === reviewId && review.kind === 'changes'
        ? { ...review.snapshot, additions: this.reviewFiles(review) }
        : null;
    const { autoApproved, running, result } = changes;
    return { id: reviewId, kind: 'changes', snapshot, autoApproved, running, result };
  }

  /**
   * RPC: the instructor's decision on a review, which PrairieLearn relays after checking that they
   * own the conversation. Returns null for a review this conversation does not have, and a
   * conflict for one already decided otherwise.
   */
  async decideReview(
    reviewId: string,
    decision: ReviewDecision,
  ): Promise<{ decision: ReviewDecision['decision'] } | { conflict: string } | null> {
    if (this.storedCourseAction(reviewId)) return this.decideCourseAction(reviewId, decision);
    return this.decideCourseChanges(reviewId, decision, { autoApproved: false });
  }

  /** The decision already made, if any; an approval still saving or running has no result yet. */
  private priorDecision(
    reviewId: string,
    stored: StoredCourseAction | StoredCourseChanges,
    { decision, viaMessage }: ReviewDecision,
  ): { decision: ReviewDecision['decision'] } | { conflict: string } | null {
    const result = stored.result ?? (stored.running ? { decision: 'approved' as const } : null);
    if (!result) return null;
    // The browser sends its message only after this succeeds, so say why it is held back.
    if (viaMessage && this.record.deniedByMessage !== reviewId) {
      return {
        conflict:
          result.decision === 'approved'
            ? 'This review was already approved, so your message was not sent. Send it again once Scout continues.'
            : 'This review was already denied, so your message was not sent. Send it again once Scout continues.',
      };
    }
    if (result.decision !== decision) {
      return { conflict: 'This review already has a different decision.' };
    }
    return { decision };
  }

  /**
   * Records a decision on file changes. An approval starts PrairieLearn's job saving them, as the
   * conversation's owner, and this object polls the job for the result. A save PrairieLearn
   * refuses, as when the owner can no longer edit the course, leaves the changes pending.
   */
  private async decideCourseChanges(
    reviewId: string,
    { decision, viaMessage }: ReviewDecision,
    { autoApproved }: { autoApproved: boolean },
  ): Promise<{ decision: ReviewDecision['decision'] } | { conflict: string } | null> {
    while (this.applyingReview) await this.applyingReview;
    const stored = this.storedCourseChanges(reviewId);
    if (!stored) return null;
    const prior = this.priorDecision(reviewId, stored, { decision, viaMessage });
    if (prior) return prior;
    const review = this.record.review;
    // Undecided changes are always the slot's.
    if (review?.id !== reviewId || review.kind !== 'changes') return null;
    // The instructor's own decision continues a turn they stopped; an automatic approval does not.
    if (!autoApproved && review.waitsForResume) {
      this.setRecord({ ...this.record, review: { ...review, waitsForResume: false } });
    }
    if (decision === 'denied') {
      this.recordReviewResult(reviewId, viaMessage ? { ...DENIED, viaMessage } : DENIED);
      return { decision };
    }
    this.ctx.storage.kv.put(reviewKey(reviewId), {
      ...stored,
      running: true,
      autoApproved,
      startedAt: Date.now(),
    });
    const apply = (async () => {
      const started = await this.applyCourseChanges(reviewId);
      const current = this.storedCourseChanges(reviewId)!;
      switch (started.status) {
        case 'started':
          // Schedule the first poll before recording the job ID: if this object restarts or
          // scheduling fails before that, `jobSequenceId` stays null and recovery settles unknown.
          try {
            await this.schedule(
              APPLIED_CHANGES_POLL_SECONDS,
              'pollAppliedChanges',
              { reviewId, step: 0 },
              { idempotent: true },
            );
          } catch (error) {
            this.reportError(error);
            this.recordReviewResult(reviewId, UNKNOWN_SAVE);
            return { decision };
          }
          this.ctx.storage.kv.put(reviewKey(reviewId), {
            ...current,
            jobSequenceId: started.jobSequenceId,
            pollStep: 0,
          });
          return { decision };
        case 'refused':
          this.ctx.storage.kv.put(reviewKey(reviewId), {
            ...current,
            running: false,
            autoApproved: false,
            startedAt: undefined,
          });
          return { conflict: started.message };
        case 'unknown':
          this.recordReviewResult(reviewId, UNKNOWN_SAVE);
          return { decision };
      }
    })();
    this.applyingReview = apply.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await apply;
    } finally {
      this.applyingReview = null;
    }
  }

  /** Asks PrairieLearn to start saving approved changes, which it fetches with `getReview`. */
  private async applyCourseChanges(
    reviewId: string,
  ): Promise<
    | { status: 'started'; jobSequenceId: string }
    | { status: 'refused'; message: string }
    | { status: 'unknown' }
  > {
    try {
      const response = await this.fetchPlWebserver(
        'changes',
        { reviewId },
        APPLY_CHANGES_TIMEOUT_MS,
      );
      if (response.status >= 400 && response.status < 500) {
        // A 4xx rejected the request before starting a save job, so the changes remain pending.
        this.reportError(new Error(`PrairieLearn rejected apply changes with ${response.status}`));
        return { status: 'refused', message: 'Could not start saving the changes. Try again.' };
      }
      if (response.status !== 200) throw new Error(`PrairieLearn answered ${response.status}`);
      return ApplyChangesResponseSchema.parse(await response.json());
    } catch (error) {
      // PrairieLearn may have started the job before the answer was lost.
      this.reportError(error);
      return { status: 'unknown' };
    }
  }

  /** Scheduled: records the result of a save once PrairieLearn's job finishes. */
  async pollAppliedChanges({ reviewId, step = 0 }: { reviewId: string; step?: number }) {
    const active = () => {
      const stored = this.storedCourseChanges(reviewId);
      const review = this.record.review;
      if (
        !stored?.running ||
        !stored.jobSequenceId ||
        review?.id !== reviewId ||
        review.kind !== 'changes'
      ) {
        return null;
      }
      if (stored.pollStep !== undefined && step < stored.pollStep) return null;
      return { stored, type: review.snapshot.type };
    };
    const initial = active();
    if (!initial) return;
    const { stored, type } = initial;

    const scheduleNext = async (delaySeconds: number) => {
      const nextStep = step + 1;
      try {
        await this.schedule(
          delaySeconds,
          'pollAppliedChanges',
          { reviewId, step: nextStep },
          { idempotent: true },
        );
      } catch (error) {
        this.reportError(error);
        if (active()) this.recordReviewResult(reviewId, UNKNOWN_SAVE);
        return;
      }
      const latest = active()?.stored;
      if (latest) this.ctx.storage.kv.put(reviewKey(reviewId), { ...latest, pollStep: nextStep });
    };

    const expired = (current: StoredCourseChanges) =>
      current.startedAt !== undefined &&
      Date.now() - current.startedAt >= MAX_APPLIED_CHANGES_POLL_MS;

    let applied: AppliedChanges;
    try {
      const response = await this.fetchPlWebserver(
        `changes/${encodeURIComponent(stored.jobSequenceId!)}?type=${type}`,
      );
      if (response.status === 404) {
        if (!active()) return;
        this.reportError(
          new Error(`PrairieLearn reported save job ${stored.jobSequenceId} was not found`),
        );
        this.recordReviewResult(reviewId, UNKNOWN_SAVE);
        return;
      }
      if (response.status !== 200) throw new Error(`PrairieLearn answered ${response.status}`);
      applied = AppliedChangesSchema.parse(await response.json());
    } catch (error) {
      const latest = active()?.stored;
      if (!latest) return;
      if (expired(latest)) {
        this.reportError(error);
        this.recordReviewResult(reviewId, UNKNOWN_SAVE);
        return;
      }
      logEvent('poll_applied_changes_failed', {
        conversationId: this.name,
        reviewId,
        error: error instanceof Error ? error.message : String(error),
      });
      await scheduleNext(APPLIED_CHANGES_RETRY_SECONDS);
      return;
    }

    const latest = active()?.stored;
    if (!latest) return;
    if (applied.status === 'finished') {
      this.recordReviewResult(reviewId, applied.result);
      return;
    }
    if (expired(latest)) {
      this.reportError(
        new Error(`Timed out waiting for PrairieLearn save job ${latest.jobSequenceId}`),
      );
      this.recordReviewResult(reviewId, UNKNOWN_SAVE);
      return;
    }
    await scheduleNext(APPLIED_CHANGES_POLL_SECONDS);
  }

  private emitReviewDecided(
    reviewId: string,
    stored: StoredReview,
    result: RequestChangesResult | CourseActionResult,
  ) {
    if (stored.kind === 'action' && !('publication' in result)) {
      const ok = result.decision === 'denied' || result.outcome.status === 'succeeded';
      this.emitTelemetry([
        {
          event_type: 'review_decided',
          name: 'action',
          ok,
          payload: {
            reviewId,
            action: stored.action,
            decision: result.decision,
            autoApproved: stored.autoApproved,
            ...(result.decision === 'denied'
              ? { viaMessage: Boolean(result.viaMessage) }
              : { outcome: result.outcome }),
          },
        },
      ]);
      return;
    }
    if (stored.kind === 'changes' && 'publication' in result) {
      const review = this._record?.review;
      const fileCount =
        review?.id === reviewId && review.kind === 'changes'
          ? review.snapshot.additions.length + review.snapshot.deletions.length
          : undefined;
      const ok =
        result.decision === 'denied' ||
        ((result.publication.status === 'published' ||
          result.publication.status === 'saved_locally') &&
          result.sync.status === 'succeeded');
      this.emitTelemetry([
        {
          event_type: 'review_decided',
          name: 'changes',
          ok,
          payload: {
            reviewId,
            decision: result.decision,
            autoApproved: stored.autoApproved,
            ...(fileCount !== undefined ? { fileCount } : {}),
            ...(result.decision === 'denied'
              ? { viaMessage: Boolean(result.viaMessage) }
              : { publication: result.publication, sync: result.sync }),
          },
        },
      ]);
    }
  }

  /**
   * Saves a review's result, and gives it to the review slot for delivery if it is waiting there.
   * The slot keeps whether it waits for the instructor's next message.
   */
  private recordReviewResult(reviewId: string, result: RequestChangesResult | CourseActionResult) {
    const stored = this.storedReview(reviewId);
    if (stored) {
      this.ctx.storage.kv.put(reviewKey(reviewId), {
        ...stored,
        running: false,
        result,
      } as StoredReview);
      if (!stored.result) this.emitReviewDecided(reviewId, stored, result);
    }
    const review = this.record.review;
    if (review?.id !== reviewId) return;
    if (result.decision === 'denied' && result.viaMessage) {
      // The browser sends the message next; its turn delivers the denial instead of a turn here.
      if (review.kind === 'changes') {
        review.snapshot.additions.forEach((_, index) =>
          this.ctx.storage.kv.delete(reviewFileKey(review.id, index)),
        );
      }
      this.setRecord({ ...this.record, review: null, deniedByMessage: reviewId });
    } else {
      this.setRecord({ ...this.record, review: { ...review, result } as ReviewRecord });
    }
  }

  private storedReview(reviewId: string): StoredReview | null {
    const stored = this.ctx.storage.kv.get<StoredReview>(reviewKey(reviewId));
    if (stored) return stored;
    // Changes submitted before this object recorded decisions are still waiting in the slot.
    const review = this._record?.review;
    if (review?.id === reviewId && review.kind === 'changes' && !review.result) {
      return {
        kind: 'changes',
        autoApproved: false,
        running: false,
        jobSequenceId: null,
        result: null,
      };
    }
    return null;
  }

  private storedCourseAction(reviewId: string) {
    const stored = this.storedReview(reviewId);
    return stored?.kind === 'action' ? stored : null;
  }

  private storedCourseChanges(reviewId: string) {
    const stored = this.storedReview(reviewId);
    return stored?.kind === 'changes' ? stored : null;
  }

  /**
   * Serves `course_actions` tool calls. The request holds the review slot until the agent has its
   * outcome. Under Always approve the action runs now and the reply says what happened; if the
   * turn stops, fails, or the object restarts first, the slot delivers the outcome instead.
   * Otherwise the instructor is asked, the call returns at once, and the outcome arrives in a
   * later turn, so no native request waits on an instructor.
   */
  private async requestCourseAction({ action, input }: CourseActionRequest): Promise<ToolReply> {
    if (this.record.review) return REVIEW_PENDING;
    const turn = this.active;
    if (!turn || turn.stop || turn.finishing || !this.native?.streaming) {
      return { success: false, text: 'The turn ended before the action was requested.' };
    }
    const id = crypto.randomUUID();
    const autoApproved = this.approvalMode === 'always_approve';
    this.ctx.storage.kv.put(reviewKey(id), {
      kind: 'action',
      action,
      input,
      autoApproved,
      running: autoApproved,
      result: null,
    } satisfies StoredCourseAction);
    this.setRecord({
      ...this.record,
      review: { id, kind: 'action', action, result: null, waitsForResume: false },
    });
    // Emitted with no await since the checks above, so the stream is still open to record it.
    // History can still lose it, as when the object restarts first; the browser then shows the
    // card from the slot.
    this.native.emit({
      type: 'data-review',
      id,
      data: { reviewId: id, action } satisfies ReviewPart,
    });
    if (!autoApproved) {
      return {
        success: true,
        text: 'Asked the instructor to approve the action. Their decision, and what happened if they approved it, arrive in a later message. End your turn now, and do not say the change happened.',
      };
    }
    let outcome!: CourseActionOutcome;
    await this.keepAliveWhile(async () => {
      outcome = await runCourseAction(this.prairieLearnContext(), action, input, (error) =>
        this.reportError(error),
      );
    });
    const result: CourseActionResult = { decision: 'approved', outcome };
    // The reply reaches the agent only while this turn's stream is still alive; otherwise the slot
    // keeps the result for delivery in a later turn or on Resume.
    if (this.active === turn && !turn.stop && !turn.finishing && this.native?.streaming) {
      const stored = this.storedCourseAction(id);
      if (stored) {
        this.ctx.storage.kv.put(reviewKey(id), { ...stored, running: false, result });
        if (!stored.result) this.emitReviewDecided(id, stored, result);
      }
      // Record the outcome in chat history so a restored thread knows it ran even if the sandbox
      // is lost before the agent narrates it.
      this.native.emit(
        reviewResultMarker(id, summarizeReview({ action, result }), { inline: true }),
      );
      this.settleReview(id);
    } else {
      this.recordReviewResult(id, result);
    }
    switch (outcome.status) {
      case 'succeeded':
        return { success: true, text: outcome.summary };
      case 'failed':
        return {
          success: false,
          text: `The action failed and changed nothing: ${outcome.message}`,
        };
      case 'unknown':
        return {
          success: false,
          text: 'PrairieLearn could not confirm whether the action ran. The request may still be running or may have already finished; check course data and do not ask to run it again unless you are sure it did not run and is safe to repeat.',
        };
    }
  }

  /** Records a decision on an action request; an approved action runs before this returns. */
  private async decideCourseAction(
    reviewId: string,
    { decision, viaMessage }: ReviewDecision,
  ): Promise<{ decision: ReviewDecision['decision'] } | { conflict: string } | null> {
    const stored = this.storedCourseAction(reviewId);
    if (!stored) return null;
    const prior = this.priorDecision(reviewId, stored, { decision, viaMessage });
    if (prior) return prior;
    const review = this.record.review;
    // An undecided action is always the slot's.
    if (review?.id !== reviewId || review.kind !== 'action') return null;
    // The instructor's own decision continues a turn they stopped. A Stop during the run below
    // sets this again, so the outcome then waits for their next message.
    if (review.waitsForResume) {
      this.setRecord({ ...this.record, review: { ...review, waitsForResume: false } });
    }
    if (decision === 'denied') {
      this.recordReviewResult(reviewId, {
        decision,
        ...(viaMessage ? { viaMessage: true as const } : {}),
      });
      return { decision };
    }
    // Marking running synchronously makes repeated approvals or denials answer immediately.
    this.ctx.storage.kv.put(reviewKey(reviewId), { ...stored, running: true });
    let outcome!: CourseActionOutcome;
    await this.keepAliveWhile(async () => {
      outcome = await runCourseAction(
        this.prairieLearnContext(),
        stored.action,
        stored.input,
        (error) => this.reportError(error),
      );
    });
    this.recordReviewResult(reviewId, { decision, outcome });
    return { decision };
  }

  /**
   * Deliver a waiting result if the sandbox is free. The delivery turn is tagged with the review
   * ID, so a retry after a lost acknowledgment does not submit it twice.
   */
  async deliverWaitingResult() {
    const review = this.record.review;
    const status = this.record.lifecycle.status;
    if (!review?.result || this.active || this.recovering || this.sandboxShutdown) return;
    if (status !== 'offline' && status !== 'waiting_for_user') return;
    // Resume delivers the result once it clears the usage limit.
    if (this.metering.limitedUntil) return;
    if (review.waitsForResume) return;
    this.setRecord({
      ...this.record,
      review: { ...review, waitsForResume: false },
      lifecycle: { status: 'waiting_for_agent' },
      deadline: null,
    });
    void this.keepAliveWhile(async () => {
      const outcome = await this.continueLastTurn();
      if (outcome.status !== 'completed' && outcome.status !== 'aborted') {
        throw new Error(`Review result delivery was ${outcome.status}`);
      }
    }).catch((error: unknown) => {
      this.reportError(error);
      const current = this.record.review;
      if (current?.id === review.id) {
        this.setRecord({ ...this.record, review: { ...current, waitsForResume: true } });
      }
      if (this.record.lifecycle.status !== 'blocked' && !this.active) this.block('runtime_failed');
    });
  }

  /**
   * Delivery runs as a scheduled callback rather than inline, so it starts only after whatever
   * released the sandbox has finished and, on wake, after the SDK's own restart recovery has run,
   * which the one-second delay leaves room for.
   */
  private async scheduleDelivery(delaySeconds = 0) {
    const status = this.record.lifecycle.status;
    if (!this.record.review?.result || (status !== 'offline' && status !== 'waiting_for_user')) {
      return;
    }
    await this.schedule(delaySeconds, 'deliverWaitingResult', undefined, { idempotent: true });
  }

  /** Commit a replacement backup before shutdown; cleanup of the old archive is independent. */
  private async backupAndShutdown() {
    // Outcome delivery must await the same shutdown started by idle expiry or recovery.
    if (this.sandboxShutdown) return this.sandboxShutdown;
    const shutdown = this.checkpointAndDestroy();
    this.sandboxShutdown = shutdown;
    try {
      await shutdown;
    } finally {
      this.sandboxShutdown = null;
    }
  }

  private async checkpointAndDestroy() {
    this.setRecord({ ...this.record, lifecycle: { status: 'suspending' }, deadline: null });
    try {
      const active = this.active;
      if (active) {
        await active.execution.stop();
        await active.sdkFinished.promise;
        await active.execution.finished;
        // finishTurn releases execution ownership before checkpointing can proceed.
        if (this.active === active) await active.released.promise;
      }
      this.native?.close();
      this.native = null;
      if (!this.record.sandboxId) {
        this.setRecord({ ...this.record, sandboxId: null, lifecycle: { status: 'offline' } });
        return;
      }
      if (!(await this.sandbox.isRunning())) {
        this.abandonLostSandbox();
        return;
      }
      const previous = this.record.checkpoint;
      const checkpoint = await this.sandbox.checkpoint();
      this.setRecord({ ...this.record, checkpoint, lifecycle: { status: 'destroying' } });
      // The checkpoint retains the local baseline ref, so the source archive is no longer needed.
      if (!previous && this.record.config.type === 'local') {
        await this.schedule(0, 'deleteLocalSource', this.record.config.archiveKey, {
          retry: { maxAttempts: 3 },
        }).catch((error: unknown) => this.reportError(error));
      }
      await this.destroyCheckpointed();
      if (previous) {
        await this.schedule(0, 'deleteCheckpoint', previous, { retry: { maxAttempts: 3 } }).catch(
          (error: unknown) => this.reportError(error),
        );
      }
    } catch (error) {
      if (
        this.record.lifecycle.status !== 'blocked' &&
        this.record.lifecycle.status !== 'offline'
      ) {
        this.block('checkpoint_failed');
      }
      throw error;
    }
  }

  /** Scheduled archive cleanup can retry without holding up the conversation. */
  async deleteCheckpoint(checkpoint: DirectoryBackupRecord) {
    await this.env.CourseSandbox.getByName('archive-cleanup').deleteCheckpoint(checkpoint);
  }

  async deleteLocalSource(archiveKey: string) {
    await this.env.CHECKPOINTS.delete(archiveKey);
  }

  /** A committed backup is required before discarding a sandbox containing edits. */
  private async destroyCheckpointed() {
    if (!this.record.checkpoint) throw new Error('No checkpoint-backed sandbox to destroy');
    try {
      if (this.record.sandboxId && (await this.sandbox.isRunning())) await this.sandbox.destroy();
      this.setRecord({ ...this.record, sandboxId: null, lifecycle: { status: 'offline' } });
    } catch (error) {
      this.block('cleanup_failed');
      throw error;
    }
  }
}
