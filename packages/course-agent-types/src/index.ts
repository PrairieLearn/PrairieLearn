import { z } from 'zod';

export * from './usage.js';

/*
 * PrairieLearn and the course agent Worker deploy separately, and conversations that are active
 * during a Worker deploy keep the old Durable Object code for hours, so each side must accept
 * what the other side's previous and next releases send. Schemas for data that crosses between
 * them therefore use `z.object`, which strips fields the reader does not know, and new fields are
 * optional. Model tool arguments stay strict, because their JSON Schema tells the model which
 * fields exist. See "Compatibility between releases" in apps/course-agent/CONTRACT.md.
 */

export type ConversationLifecycle =
  // No live container. The next message initializes a sandbox or restores the committed checkpoint.
  | { status: 'offline' }
  // Creating or restoring the sandbox and configuring it before submitting the new input.
  | { status: 'starting' }
  // Preparing or executing a turn; new input waits for this turn and SDK response completion.
  | { status: 'waiting_for_agent' }
  // The live sandbox is ready for input; idle expiry will checkpoint it and shut it down.
  | { status: 'waiting_for_user' }
  // Stop was requested; native execution and SDK response completion must settle before reuse.
  | { status: 'stopping' }
  // Creating a replacement checkpoint or destroying its container; new input is not admitted.
  | { status: 'suspending' }
  // An operation failed or was interrupted. Explicit Resume repairs the sandbox without replaying input.
  | {
      status: 'blocked';
      reason: 'startup_failed' | 'runtime_failed' | 'checkpoint_failed' | 'cleanup_failed';
    }
  // The user reached a usage limit that resets at retryAt, as of PrairieLearn's last decision.
  // Resume asks PrairieLearn again and clears it once no limit applies; it does not continue an
  // interrupted task.
  | { status: 'blocked'; reason: 'usage_limit'; retryAt: string };

/**
 * Public sandbox lifecycle. Offline, waiting_for_user, and blocked are stable across DO wakes.
 * Other states represent in-flight operations and require recovery if their owning DO restarts.
 */
export type ConversationState = ConversationLifecycle & {
  deadlineAt: string | null;
  /**
   * When the agent started working on the current turn, from starting the sandbox until the turn
   * has stopped; null while it is not working.
   */
  workingSince: string | null;
  /** The container stopped unexpectedly; the sandbox was restored from its last checkpoint. */
  sandboxLost: boolean;
  /**
   * A review whose outcome the agent has not yet received. New messages wait for it, unless its
   * result waits for the next message.
   */
  reviewId: string | null;
  /** The agent service is approving that review under Always approve. */
  reviewAutoApproving: boolean;
  /** That review's result goes to the agent with the next message instead of a turn of its own. */
  reviewWaitsForMessage: boolean;
  /** Generated from the first message; PrairieLearn shows its own fallback until then. */
  title: string | null;
  approvalMode: ApprovalMode;
};

export type BlockedReason = Extract<ConversationState, { status: 'blocked' }>['reason'];

/**
 * The agent's working directory, a checkout of the course. The agent links to course files by
 * their absolute paths under it.
 */
export const COURSE_DIR = '/workspace/session/course';

/**
 * The PrairieLearn pages the agent can open, built by PrairieLearn from its instructor navigation
 * when a conversation is created. `key` uses the same vocabulary as `PageLocationSchema.page`.
 * PrairieLearn defines each page's params and what they name, so a page that takes a new kind of
 * name needs no Worker change.
 */
export const PageCatalogSchema = z
  .array(
    z.object({
      key: z.string().min(1).max(100),
      label: z.string().min(1).max(100),
      params: z
        .array(
          z.object({
            name: z.string().min(1).max(50),
            description: z.string().min(1).max(300),
            required: z.boolean(),
          }),
        )
        .max(10),
    }),
  )
  .max(200);

export type PageCatalog = z.infer<typeof PageCatalogSchema>;

/**
 * Whether the agent service asks the instructor before acting (`approval_required`) or acts at
 * once (`always_approve`). Each conversation's mode is held by its Durable Object.
 */
export const ApprovalModeSchema = z.enum(['approval_required', 'always_approve']);

export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const CreateConversationInput = z.object({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  branch: z.string().min(1).max(1024),
  // Optional so the Worker can deploy before PrairieLearn starts sending them.
  pages: PageCatalogSchema.optional(),
  approvalMode: ApprovalModeSchema.optional(),
});

export const SetApprovalModeInput = z.object({ approvalMode: ApprovalModeSchema });

// Leave room for base64 encoding within the Durable Object's 2 MB storage-entry limit.
// TODO: Store review contents in R2 and stream them to PL instead of buffering whole reviews.
export const MAX_REVIEW_FILE_BYTES = 1024 * 1024;
// Capture counts base64-encoded originals and proposed contents; leave room for metadata
// under Cloudflare's 32 MiB serialized RPC limit.
export const MAX_REVIEW_BYTES = 20 * 1024 * 1024;

const ReviewPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      [...path].every((character) => character.charCodeAt(0) >= 32) &&
      path
        .split('/')
        .every(
          (part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git',
        ),
  );

const ReviewContentsSchema = z.base64().max(4 * Math.ceil(MAX_REVIEW_FILE_BYTES / 3));

/** Tags the chat-history marker where the agent's turn that received a review result begins. */
export const reviewTag = (reviewId: string) => `review:${reviewId}`;

/**
 * PrairieLearn's reply when it converts legacy `allowAccess` rules for the course agent.
 * `accessControl` replaces `allowAccess`; it is null when the rules can't be converted
 * automatically, and `errors` says why.
 */
export const AllowAccessMigrationResultSchema = z.object({
  accessControl: z.array(z.record(z.string(), z.unknown())).nullable(),
  errors: z.array(z.string()),
  notes: z.array(z.string()),
});
export type AllowAccessMigrationResult = z.infer<typeof AllowAccessMigrationResultSchema>;

/**
 * The save and sync outcomes are separate: files may be saved even if syncing fails. Both are
 * `unknown` when PrairieLearn lost the save job before it recorded how far it got, so the files
 * may or may not have been saved.
 */
export const RequestChangesResultSchema = z
  .object({
    decision: z.enum(['approved', 'denied']),
    publication: z.discriminatedUnion('status', [
      z.object({ status: z.literal('not_attempted') }),
      z.object({ status: z.literal('saved_locally') }),
      z.object({
        status: z.literal('conflict'),
        paths: z.array(ReviewPathSchema).min(1).max(100),
      }),
      z.object({ status: z.literal('published') }),
      z.object({ status: z.literal('failed'), error: z.string() }),
      z.object({ status: z.literal('unknown') }),
    ]),
    sync: z.discriminatedUnion('status', [
      z.object({ status: z.literal('not_attempted') }),
      z.object({ status: z.literal('succeeded') }),
      z.object({ status: z.literal('failed'), error: z.string() }),
      z.object({ status: z.literal('unknown') }),
    ]),
    /**
     * The instructor denied by sending a chat message. The agent receives the denial with that
     * message's turn rather than in a turn of its own.
     */
    viaMessage: z.literal(true).optional(),
  })
  .refine((result) => {
    if (result.decision === 'denied') {
      return (
        result.publication.status === 'not_attempted' && result.sync.status === 'not_attempted'
      );
    }
    if (result.viaMessage) return false;
    switch (result.publication.status) {
      case 'published':
      case 'saved_locally':
        return result.sync.status === 'succeeded' || result.sync.status === 'failed';
      case 'failed':
      case 'conflict':
        return result.sync.status === 'not_attempted';
      case 'unknown':
        return result.sync.status === 'unknown';
      case 'not_attempted':
        return false;
    }
  });

export type RequestChangesResult = z.infer<typeof RequestChangesResultSchema>;

const ReviewFilesShape = {
  additions: z.array(z.object({ path: ReviewPathSchema, contents: ReviewContentsSchema })).max(100),
  deletions: z.array(z.object({ path: ReviewPathSchema })).max(100),
};

/** Captured file contents for instructor review, independent of the live sandbox. */
export const ReviewSnapshotSchema = z
  .discriminatedUnion('type', [
    z.object({
      ...ReviewFilesShape,
      type: z.literal('github'),
      repository: CreateConversationInput.shape.repository,
      branch: CreateConversationInput.shape.branch,
      baseCommit: z.string().regex(/^[0-9a-f]{40}$/),
    }),
    z.object({ ...ReviewFilesShape, type: z.literal('local') }),
  ])
  .refine((snapshot) => {
    const paths = [...snapshot.additions, ...snapshot.deletions].map((file) => file.path);
    return (
      paths.length <= 100 &&
      new Set(paths).size === paths.length &&
      snapshot.additions.reduce((size, file) => size + file.contents.length, 0) <= MAX_REVIEW_BYTES
    );
  });

export type ReviewSnapshot = z.infer<typeof ReviewSnapshotSchema>;

/**
 * File changes the agent asked to save. The agent service keeps the request, records the decision,
 * and asks PrairieLearn to save approved changes; the snapshot is kept until the agent receives
 * the result.
 */
export const ChangesReviewSchema = z.object({
  id: z.uuid(),
  kind: z.literal('changes'),
  snapshot: ReviewSnapshotSchema.nullable(),
  /** Saved without asking, because the conversation was set to Always approve. */
  autoApproved: z.boolean(),
  /** Approved and still saving. */
  running: z.boolean(),
  result: RequestChangesResultSchema.nullable(),
});

export type ChangesReview = z.infer<typeof ChangesReviewSchema>;

/**
 * What happened to an action the agent asked for. A failed run changed nothing; an unknown one may
 * or may not have run. The agent service writes it and PrairieLearn, deployed after it, reads it, so
 * unknown fields are allowed.
 */
export const CourseActionResultSchema = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('approved'),
    outcome: z.discriminatedUnion('status', [
      z.object({ status: z.literal('succeeded'), summary: z.string() }),
      z.object({ status: z.literal('failed'), message: z.string() }),
      z.object({ status: z.literal('unknown') }),
    ]),
  }),
  z.object({
    decision: z.literal('denied'),
    /** As for file changes: the instructor denied by sending a chat message. */
    viaMessage: z.literal(true).optional(),
  }),
]);

export type CourseActionResult = z.infer<typeof CourseActionResultSchema>;

export type CourseActionOutcome = Extract<CourseActionResult, { decision: 'approved' }>['outcome'];

/**
 * An action the agent asked for. The agent service keeps it, decides whether it needs the
 * instructor's approval, and runs it; PrairieLearn keeps no record of the request.
 */
export const CourseActionReviewSchema = z.object({
  id: z.uuid(),
  kind: z.literal('action'),
  action: z.string().min(1).max(100),
  input: z.record(z.string(), z.unknown()),
  /** Ran without asking, because the conversation was set to Always approve. */
  autoApproved: z.boolean(),
  /** Approved and still running. */
  running: z.boolean(),
  result: CourseActionResultSchema.nullable(),
});

export type CourseActionReview = z.infer<typeof CourseActionReviewSchema>;

/** The agent service's record of a review: file changes or an action request, kept for good. */
export const ServiceReviewSchema = z.discriminatedUnion('kind', [
  ChangesReviewSchema,
  CourseActionReviewSchema,
]);

export type ServiceReview = z.infer<typeof ServiceReviewSchema>;

/** The instructor's decision on a review, which PrairieLearn relays for its owner. */
export const ReviewDecisionInput = z.object({
  decision: z.enum(['approved', 'denied']),
  viaMessage: z.literal(true).optional(),
});

export type ReviewDecision = z.infer<typeof ReviewDecisionInput>;

/**
 * The agent service asks PrairieLearn to save approved changes as the conversation's owner.
 * PrairieLearn fetches the snapshot, which can be larger than a request body may be.
 */
export const ApplyChangesInput = z.object({ reviewId: z.uuid() });

/**
 * PrairieLearn started a job saving the changes, or refused, as when the owner can no longer edit
 * the course; a refused request is still pending.
 */
export const ApplyChangesResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('started'), jobSequenceId: z.string() }),
  z.object({ status: z.literal('refused'), message: z.string().min(1) }),
]);

export type ApplyChangesResponse = z.infer<typeof ApplyChangesResponseSchema>;

export const AppliedChangesSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('running') }),
  z.object({ status: z.literal('finished'), result: RequestChangesResultSchema }),
]);

export type AppliedChanges = z.infer<typeof AppliedChangesSchema>;

/** The actions the agent can ask PrairieLearn to run, as its catalog endpoint lists them. */
export const CourseActionCatalogSchema = z.object({
  actions: z.record(
    z.string(),
    z.object({
      description: z.string(),
      /** JSON Schema of the action's input. */
      input: z.looseObject({}),
    }),
  ),
});

export type CourseActionCatalog = z.infer<typeof CourseActionCatalogSchema>;

/** Text clipped to a size limit; `omitted` counts the characters not kept. */
const ClipSchema = z.object({ text: z.string(), omitted: z.number().int().nonnegative() });

export type Clip = z.infer<typeof ClipSchema>;

/**
 * One Codex tool call as chat history shows it, in a `data-tool` part keyed by the Codex item
 * ID. Fields come from Codex's own item, and the browser derives labels from them, so labels
 * can change without rewriting history. Bump `v` for a change old parts cannot be read as.
 */
export const ToolCallSchema = z
  .object({
    v: z.literal(1),
    /** `interrupted`: the turn ended before Codex reported the call's outcome. */
    status: z.enum(['running', 'completed', 'failed', 'interrupted']),
  })
  .and(
    z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('command'),
        command: z.string(),
        /** Codex's parse of the command; `unknown` when it is not a read, list, or search. */
        actions: z.array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('read'), path: z.string() }),
            z.object({ type: z.literal('listFiles'), path: z.string().nullable() }),
            z.object({
              type: z.literal('search'),
              query: z.string().nullable(),
              path: z.string().nullable(),
            }),
            z.object({ type: z.literal('unknown') }),
          ]),
        ),
        exitCode: z.number().nullable(),
        output: ClipSchema.nullable(),
      }),
      z.object({
        kind: z.literal('fileChange'),
        changes: z.array(
          z.object({
            path: z.string(),
            change: z.enum(['add', 'delete', 'update']),
            movePath: z.string().nullable(),
            added: z.number(),
            removed: z.number(),
            diff: ClipSchema,
          }),
        ),
        /** Files beyond the ones listed. */
        omittedChanges: z.number(),
      }),
      z.object({
        /**
         * Any other call: an MCP or dynamic tool, a web search (server `web`), one of Codex's own
         * tools, or a Codex item this version does not know (`tool` is the item type, with no
         * server).
         */
        kind: z.literal('tool'),
        server: z.string().nullable(),
        tool: z.string(),
        /** JSON arguments, or plain text such as a search query or a path. */
        arguments: ClipSchema,
        output: ClipSchema.nullable(),
        error: z.string().nullable(),
      }),
      /** Codex summarized earlier history to free context; the summary is not shown. */
      z.object({ kind: z.literal('compaction') }),
    ]),
  );

export type ToolCall = z.infer<typeof ToolCallSchema>;

// Each attachment is uploaded on its own before the message that references it is sent.
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
// A sandbox copies in every earlier attachment when it starts, so a conversation's total is capped.
export const MAX_CONVERSATION_ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const MAX_CONVERSATION_ATTACHMENTS = 100;
// The browser makes each image's chat preview, at most this many pixels on its longer side.
export const THUMBNAIL_PIXELS = 256;
export const MAX_THUMBNAIL_BYTES = 512 * 1024;
/**
 * Image types PrairieLearn serves as themselves, so the browser can display them. Every other
 * upload, including other images such as SVG or HEIC, is only downloaded.
 */
export const INLINE_IMAGE_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];

export const UploadedAttachmentSchema = z.object({ id: z.uuid() });

// Conversation and upload IDs are lowercase UUIDs that the Worker generates.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const UUID_PATTERN = new RegExp(`^${UUID}$`);
const ATTACHMENT_URL = new RegExp(`^upload:(${UUID})$`);

/** A message's file part points at its upload with this URL rather than carrying the contents. */
export const attachmentUrl = (uploadId: string) => `upload:${uploadId}`;

/** The upload a file part's URL points at, or null for any other URL, such as a data URL. */
export function attachmentIdOf(url: string) {
  return ATTACHMENT_URL.exec(url)?.[1] ?? null;
}

/**
 * The PrairieLearn page an instructor was viewing when they sent a message. `page` is the page's
 * navigation key, such as `assessment.settings`. Names are the ones the agent sees in course
 * files: a course instance's directory, an assessment's `tid`, and a question's `qid`.
 * `questionFromAnotherCourse` marks a shared question used from another course, whose files are
 * not in this checkout.
 *
 * Unknown keys are stripped, so PrairieLearn can add fields before the Worker reads them.
 */
export const PageLocationSchema = z.object({
  path: z.string().max(2000),
  page: z.string().max(500),
  courseInstance: z.string().max(500).optional(),
  assessment: z.string().max(500).optional(),
  question: z.string().max(500).optional(),
  questionFromAnotherCourse: z.boolean().optional(),
});

export type PageLocation = z.infer<typeof PageLocationSchema>;

/** Metadata the browser attaches to a user message. */
export const UserMessageMetadataSchema = z.object({ location: PageLocationSchema.optional() });

/** Tags a message sent while the agent was working, on its part and on Codex's copy of it. */
export const steerTag = (steerId: string) => `steer:${steerId}`;

export const MAX_STEER_CHARS = 20_000;

/**
 * A message staff send while the agent is working. The agent takes it into account in the turn
 * that is running, so it has no reply of its own. The browser chooses the ID, which tags the
 * message in Codex and in chat history.
 */
export const SteerInputSchema = z.object({
  id: z.uuid(),
  text: z.string().trim().min(1).max(MAX_STEER_CHARS),
  location: PageLocationSchema.optional(),
});

/**
 * A `data-steer` part: a message staff sent while the agent was working, placed in the agent's
 * reply where the agent read it. Unknown fields are stripped, so either side can add one before
 * the other.
 */
export const SteerPartSchema = z.object({
  id: z.string(),
  text: z.string(),
  location: PageLocationSchema.optional(),
});

export type SteerPart = z.infer<typeof SteerPartSchema>;

/**
 * A `data-review` part, which shows a review in chat history by ID. The card loads the review's
 * state, including whether it was approved automatically, from PrairieLearn.
 */
export const ReviewPartSchema = z.object({
  reviewId: z.string(),
  /** For an action request, the action's name; absent for file changes. */
  action: z.string().optional(),
});

export type ReviewPart = z.infer<typeof ReviewPartSchema>;

/**
 * Input the agent requested from staff with Codex's `request_user_input_async`, in a
 * `data-input-request` part keyed by the Codex item ID. The tool returns at once; staff's next
 * message is the answer, so the part holds no answer and is never rewritten.
 */
export const InputRequestPartSchema = z.object({
  v: z.literal(1),
  itemId: z.string(),
  prompts: z.array(
    z.object({
      title: z.string(),
      /** Suggested answers, recommended first. The instructor can always write their own. */
      options: z.array(z.string()).nullable(),
    }),
  ),
});

export type InputRequestPart = z.infer<typeof InputRequestPartSchema>;

/**
 * The plan the agent keeps for a turn with Codex's `update_plan` tool, in a `data-plan` part keyed
 * by the Codex turn ID. The agent sends the whole plan on every change, and the part is replaced
 * each time.
 */
export const PlanPartSchema = z.object({
  v: z.literal(1),
  /**
   * No steps means nothing to show: the agent cleared its plan, or its turn ended. A later turn
   * can continue the same message, so the end of a turn clears that turn's plan.
   */
  steps: z.array(
    z.object({
      text: z.string(),
      status: z.enum(['pending', 'inProgress', 'completed']),
    }),
  ),
});

export type PlanPart = z.infer<typeof PlanPartSchema>;

/** Operators that compare a column with one value. */
export const COURSE_DATA_COMPARISONS = ['eq', 'lt', 'lte', 'gt', 'gte'] as const;

/** The most values an `in` filter takes; a longer list is better filtered after downloading. */
export const COURSE_DATA_MAX_IN_VALUES = 1000;

const CourseDataValueSchema = z.union([z.string(), z.number(), z.boolean()]);

function unwrapColumn(schema: z.ZodType) {
  let current: unknown = schema;
  while (current instanceof z.ZodNullable || current instanceof z.ZodOptional) {
    current = current.unwrap();
  }
  return current;
}

function columnSchemas(shape: Record<string, z.ZodType> | 'any') {
  if (shape === 'any') {
    return {
      ColumnSchema: z.string(),
      ScalarColumnSchema: z.string(),
      ArrayColumnSchema: z.string(),
      TextColumnSchema: z.string(),
    };
  }

  const columns = Object.keys(shape);
  const arrayColumns: string[] = [];
  const scalarColumns: string[] = [];
  const textColumns: string[] = [];
  for (const name of columns) {
    const column = unwrapColumn(shape[name]);
    if (column instanceof z.ZodArray) {
      arrayColumns.push(name);
    } else {
      scalarColumns.push(name);
      // Dataset schemas use z.string() for SQL text. Fields that are strings in TypeScript
      // but aren't SQL text columns, such as database IDs, ISO timestamps and enums,
      // use distinct Zod schemas.
      if (column instanceof z.ZodString) textColumns.push(name);
    }
  }

  return {
    ColumnSchema: z.enum(columns),
    ScalarColumnSchema: z.enum(scalarColumns),
    // Omit operators with no eligible columns instead of building empty enums.
    TextColumnSchema: textColumns.length > 0 ? z.enum(textColumns) : null,
    ArrayColumnSchema: arrayColumns.length > 0 ? z.enum(arrayColumns) : null,
  };
}

/**
 * A request for rows from one course dataset. PrairieLearn passes the dataset's shape to
 * validate column names and filter operators. The `get_course_data` tool definitions for
 * Scout and MCP use `'any'` because the dataset is only known when the tool is called.
 */
export function courseDataQuerySchema(shape: Record<string, z.ZodType> | 'any') {
  const { ColumnSchema, ScalarColumnSchema, ArrayColumnSchema, TextColumnSchema } =
    columnSchemas(shape);

  // Column descriptions flow into the JSON Schema of the generic `'any'` tool definitions.
  const FilterSchema = z.discriminatedUnion('op', [
    z.strictObject({
      column: ScalarColumnSchema.describe('A scalar column.'),
      op: z.enum(COURSE_DATA_COMPARISONS),
      value: CourseDataValueSchema,
    }),
    z.strictObject({
      column: ScalarColumnSchema.describe('A scalar column.'),
      op: z.literal('in'),
      value: z.array(CourseDataValueSchema).min(1).max(COURSE_DATA_MAX_IN_VALUES),
    }),
    ...(TextColumnSchema
      ? [
          z.strictObject({
            column: TextColumnSchema.describe('A text column.'),
            op: z.enum(['like', 'ilike']).describe('like is case-sensitive. ilike ignores case.'),
            value: z
              .string()
              .describe(
                'A SQL LIKE pattern matching the whole value. % matches zero or more characters and _ matches exactly one. For example, "%placeholder%" matches any value containing "placeholder".',
              ),
          }),
        ]
      : []),
    ...(ArrayColumnSchema
      ? [
          z.strictObject({
            column: ArrayColumnSchema.describe('An array column.'),
            op: z.literal('contains'),
            value: CourseDataValueSchema,
          }),
        ]
      : []),
  ]);
  return z.strictObject({
    filters: z.array(FilterSchema).optional().describe('Conditions that every row must meet.'),
    select: z
      .array(ColumnSchema)
      .min(1)
      .describe(
        'Columns to include. Large columns are slower to read, so select only those needed.',
      ),
    order: z
      .array(z.strictObject({ column: ColumnSchema, direction: z.enum(['asc', 'desc']) }))
      .optional()
      .describe('Sort order, most significant first.'),
    limit: z.number().int().positive().optional().describe('Maximum number of rows.'),
  });
}

export const CourseDataQuerySchema = courseDataQuerySchema('any');

export type CourseDataQuery = z.infer<typeof CourseDataQuerySchema>;

/**
 * A page the agent opens for the instructor: a key from the conversation's page catalog and the
 * values of that page's params.
 */
export const NavigationTargetSchema = z.strictObject({
  page: z.string().min(1).max(100),
  params: z.record(z.string().min(1).max(50), z.string().min(1).max(500)).default({}),
});

export type NavigationTarget = z.infer<typeof NavigationTargetSchema>;

/**
 * A `data-navigation` part: the agent offered a page, which the instructor opens by clicking it.
 * PrairieLearn resolved the target to these before the part was written, so history renders
 * without a lookup. Unknown fields are stripped, so either side can add one before the other.
 */
export const NavigationPartSchema = z.object({
  label: z.string().max(100),
  /** What the page belongs to, such as `Assessment · Sp26 / hw01`. QIDs and TIDs are paths. */
  subtitle: z.string().max(4000),
  url: z.string().startsWith('/pl/').max(4000),
});

export type NavigationPart = z.infer<typeof NavigationPartSchema>;

export const QuestionPreviewDiagnosticSchema = z.object({
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  severity: z.enum(['error', 'warning']),
  message: z.string(),
});

export type QuestionPreviewDiagnostic = z.infer<typeof QuestionPreviewDiagnosticSchema>;

export const QuestionPreviewResponseSchema = z.object({
  questionId: z.string(),
  qid: z.string(),
  title: z.string().nullable(),
  previewPath: z.string().startsWith('/pl/'),
  assetsPrefix: z.string().startsWith('/').optional(),
  syncErrors: z.string().nullable(),
  syncWarnings: z.string().nullable(),
  diagnostics: z.array(QuestionPreviewDiagnosticSchema),
});

export type QuestionPreviewResponse = z.infer<typeof QuestionPreviewResponseSchema>;

export const SubmissionPreviewResponseSchema = z.object({
  courseInstanceShortName: z.string(),
  assessmentTid: z.string().nullable(),
  qid: z.string().nullable(),
  title: z.string().nullable(),
  instanceQuestionId: z.string(),
  variantId: z.string(),
  submissionId: z.string(),
  previewPath: z.string().startsWith('/pl/'),
  assetsPrefix: z.string().startsWith('/').optional(),
});

export type SubmissionPreviewResponse = z.infer<typeof SubmissionPreviewResponseSchema>;

export function normalizeQuestionQid(raw: string): string {
  const stripped = raw.trim().replace(/^\/+|\/+$/g, '');
  if (stripped === 'questions') return '';
  return stripped.startsWith('questions/') ? stripped.slice('questions/'.length) : stripped;
}
