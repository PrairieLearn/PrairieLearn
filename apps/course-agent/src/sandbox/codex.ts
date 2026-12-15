import type { UIMessageChunk } from 'ai';
import { type MessageConnection, ParameterStructures } from 'vscode-jsonrpc/browser';
import { z } from 'zod';

import {
  COURSE_DIR,
  type CourseActionCatalog,
  CourseDataQuerySchema,
  type InputRequestPart,
  type NavigationPart,
  type NavigationTarget,
  NavigationTargetSchema,
  PREVIEW_WIDTHS,
  type PageCatalog,
  type PlanPart,
  type PreviewViewport,
  PreviewViewportSchema,
  type ToolCall,
} from '@prairielearn/course-agent-types';

import type { InitializeParams } from '../../generated/types/InitializeParams.js';
import type { JsonValue } from '../../generated/types/serde_json/JsonValue.js';
import type { DynamicToolCallParams } from '../../generated/types/v2/DynamicToolCallParams.js';
import type { DynamicToolCallResponse } from '../../generated/types/v2/DynamicToolCallResponse.js';
import type { DynamicToolSpec } from '../../generated/types/v2/DynamicToolSpec.js';
import type { ThreadItemsListParams } from '../../generated/types/v2/ThreadItemsListParams.js';
import type { ThreadResumeParams } from '../../generated/types/v2/ThreadResumeParams.js';
import type { ThreadStartParams } from '../../generated/types/v2/ThreadStartParams.js';
import type { TurnInterruptParams } from '../../generated/types/v2/TurnInterruptParams.js';
import type { TurnStartParams } from '../../generated/types/v2/TurnStartParams.js';
import type { TurnSteerParams } from '../../generated/types/v2/TurnSteerParams.js';

import { createCodexConnection } from './codex-connection.js';
import type { CourseSandbox } from './sandbox.js';
import { MESSAGE_TOOL_CHARS, toolCallFromItem } from './tool-calls.js';

/** Bounds on the plan part, which history keeps for every turn. */
const MAX_PLAN_STEPS = 30;
const PLAN_STEP_CHARS = 200;

// Validate only fields consumed by this adapter; Codex may return additional data.
const EmptyResult = z.object({});
const ThreadResult = z.object({ thread: z.object({ id: z.string() }) });
const TurnResult = z.object({ turn: z.object({ id: z.string() }) });
const SteerResult = z.object({ turnId: z.string() });
const TextDelta = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string(),
  delta: z.string(),
});
/**
 * Codex's `update_plan` tool, enabled in its config, reports the whole plan on every change. The
 * plan is only shown, so a status this adapter does not know must not fail the turn.
 */
const PlanUpdated = z.object({
  threadId: z.string(),
  turnId: z.string(),
  plan: z.array(
    z.object({
      step: z.string(),
      status: z.enum(['pending', 'inProgress', 'completed']).catch('pending'),
    }),
  ),
});
const TurnCompleted = z.object({
  threadId: z.string(),
  turn: z.object({
    id: z.string(),
    status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']),
    error: z.object({ message: z.string() }).nullable(),
  }),
});

const ItemEvent = z.object({
  threadId: z.string(),
  turnId: z.string(),
  item: z.looseObject({ id: z.string(), type: z.string() }),
});
export const COURSE_ACTIONS_NAMESPACE = 'course_actions';

/**
 * `request_changes`, course actions, and an offered page or reload show as their own cards/parts;
 * only a failed call needs a tool entry.
 */
const CardToolItem = z.union([
  z.object({
    type: z.literal('dynamicToolCall'),
    namespace: z.null().optional(),
    tool: z.enum(['request_changes', 'offer_page', 'offer_reload']),
    success: z.boolean().nullable(),
  }),
  z.object({
    type: z.literal('dynamicToolCall'),
    namespace: z.literal(COURSE_ACTIONS_NAMESPACE),
    success: z.boolean().nullable(),
  }),
]);
/** A dynamic tool call from Codex; each tool validates its own arguments. */
const DynamicToolCall = z.object({
  threadId: z.string(),
  turnId: z.string(),
  callId: z.string(),
  namespace: z.string().nullable(),
  tool: z.string(),
  arguments: z.unknown(),
});
const RequestChangesArguments = z.strictObject({});
const ListCourseDatasetsArguments = z.strictObject({});
const CourseDataArguments = CourseDataQuerySchema.extend({
  dataset: z.string().describe('Dataset to download, from list_course_datasets.'),
});
export type CourseDataRequest = z.infer<typeof CourseDataArguments>;
const AllowAccessMigrationArguments = z.strictObject({
  allowAccess: z
    .array(z.record(z.string(), z.unknown()))
    .describe("The assessment's allowAccess rules, as in its infoAssessment.json."),
  fallbackReleaseDate: z
    .string()
    .describe(
      'Release date for rules with no start date, as YYYY-MM-DDTHH:MM:SS in the course timezone: the start of the term the rules were written for.',
    ),
});
export type AllowAccessMigrationRequest = z.infer<typeof AllowAccessMigrationArguments>;
const BrowserTarget = z.union([
  z.strictObject({ selector: z.string().min(1).max(500).describe('CSS selector') }),
  z.strictObject({
    role: z.enum([
      'button',
      'link',
      'checkbox',
      'radio',
      'textbox',
      'spinbutton',
      'combobox',
      'option',
      'slider',
      'tab',
      'switch',
      'listbox',
      'searchbox',
    ]),
    name: z.string().max(500),
  }),
]);
const BrowserArguments = z.strictObject({
  actions: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('click'), target: BrowserTarget }),
        z.strictObject({
          type: z.literal('fill'),
          target: BrowserTarget,
          value: z.string().max(10000),
        }),
        z.strictObject({
          type: z.literal('select'),
          target: BrowserTarget,
          value: z.string().max(500),
        }),
        z.strictObject({
          type: z.literal('press'),
          target: BrowserTarget,
          key: z.string().max(100),
        }),
      ]),
    )
    .min(1)
    .max(12),
});
export type BrowserAction = z.infer<typeof BrowserArguments>['actions'][number];
export type BrowserTool = 'snapshot' | 'interact' | 'screenshot';

const ScreenshotArguments = z.strictObject({
  viewport: PreviewViewportSchema.or(z.literal('all')).optional(),
});
export type ScreenshotViewport = PreviewViewport | 'all';

const PreviewQuestionArguments = z.strictObject({
  question: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe(
      'Directory path of the question under questions/, such as "addVectors" or "kinematics/freeFall".',
    ),
});
type PreviewQuestionRequest = z.infer<typeof PreviewQuestionArguments>;

/**
 * Filler that agents send instead of a real report, from Sentry's `submit_feedback_to_sentry_team`
 * tool: https://github.com/getsentry/toolkit/blob/main/packages/mcp-core/src/tools/catalog/submit-feedback-to-sentry-team.ts
 */
const PLACEHOLDERS = new Set([
  '',
  'na',
  'none',
  'noop',
  'null',
  'placeholder',
  'tbd',
  'test',
  'todo',
  'undefined',
]);

/** Compares letters and digits alone, so "N/A", "n.a." and "NA" are all "na". */
function isPlaceholder(text: string) {
  return PLACEHOLDERS.has(text.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, ''));
}

const ReportFeedbackArguments = z.strictObject({
  task: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('A short phrase naming what staff asked you to do.'),
  kind: z
    .enum(['missing', 'broken', 'confusing', 'idea'])
    .describe(
      'missing: nothing available to you could do it; broken: a tool or PrairieLearn feature failed or behaved wrongly; confusing: a tool, a feature, or its documentation was unclear or misleading; idea: a suggestion.',
    ),
  impact: z
    .enum(['blocked', 'worked_around', 'friction'])
    .describe(
      'blocked: you could not finish; worked_around: you finished another way; friction: you finished, but it was harder than it should be.',
    ),
  description: z
    .string()
    .trim()
    .max(4000)
    .refine(
      (text) => !isPlaceholder(text),
      'Describe what you tried and what went wrong, or skip this tool if there is nothing to report.',
    )
    .describe(
      'What you tried, including commands or tool calls and any error, and what went wrong.',
    ),
});
export type AgentFeedback = z.infer<typeof ReportFeedbackArguments>;

const ACTION_NAME_PATTERN = /^[a-z][a-z0-9_]{0,99}$/;
const CourseActionInputArguments = z.record(z.string(), z.unknown());
export interface CourseActionRequest {
  action: string;
  input: Record<string, unknown>;
}

/** Serves the course data and action tools; replies go to the model. */
export interface CourseTools {
  listCourseDatasets(): Promise<ToolReply>;
  getCourseData(request: CourseDataRequest): Promise<ToolReply>;
  migrateAssessmentAllowAccess(request: AllowAccessMigrationRequest): Promise<ToolReply>;
  browserTool(
    tool: BrowserTool,
    actions: BrowserAction[],
    viewport?: ScreenshotViewport,
  ): Promise<ToolReply>;
  previewQuestion(request: PreviewQuestionRequest): Promise<ToolReply>;
  requestCourseAction(request: CourseActionRequest): Promise<ToolReply>;
}
/**
 * `request_user_input_async` completes an agent message whose text Codex never streams, so its
 * prompts are shown only through this item. Codex calls them questions.
 */
const InputRequestItem = z.object({
  type: z.literal('agentMessage'),
  id: z.string(),
  delivery: z.literal('async'),
  questions: z
    .array(z.object({ title: z.string(), options: z.array(z.string()).nullable() }))
    .min(1),
});
const DeliveredUserMessage = z.object({
  type: z.literal('userMessage'),
  clientId: z.string(),
});
const UnstreamedAsyncMessage = z.object({
  type: z.literal('agentMessage'),
  delivery: z.literal('async'),
  text: z.string().min(1),
});
const ItemsPage = z.object({
  data: z.array(z.object({ item: z.object({ type: z.string(), clientId: z.string().nullish() }) })),
  nextCursor: z.string().nullable(),
});

/**
 * Input for one turn. Codex saves the tag on the turn's user message. A `once` input is never
 * submitted twice: an earlier attempt whose acknowledgment was lost already delivered it.
 */
export interface TurnInput {
  text: string;
  tag: string;
  /** Sandbox paths of attached images, which the model sees alongside the text. */
  images?: string[];
  once?: boolean;
  /**
   * The page the instructor was viewing. Codex shows it to the model as untrusted context ahead
   * of the text, keeps the text verbatim, and skips resending an unchanged page. Compaction
   * drops that page until it changes: https://github.com/openai/codex/issues/38269
   */
  page?: string;
  /** Text to prepend given the thread's latest tag (undefined for a thread started this turn). */
  catchUp?: (latestTag: string | null | undefined) => string | null;
}

/** The model receives the reply as the tool result; it does not wait for an instructor. */
export interface ToolReply {
  screenshots?: { viewport: PreviewViewport; bytes: Buffer; id?: string }[];
  success: boolean;
  text: string;
}

/** A sandbox's app-server connection, reused across turns until Stop or sandbox cleanup. */
export class CodexAppServerClient {
  private rpc: MessageConnection | null = null;
  private controller: ReadableStreamDefaultController<UIMessageChunk> | null = null;
  private terminal = Promise.withResolvers<undefined>();
  private turnId: string | null = null;
  private threadId: string | null = null;
  /** Codex cannot list a new thread's history until its first user message. */
  private newThread = false;
  private parts = new Map<string, 'text' | 'reasoning'>();
  /** Calls Codex has started but not finished, by history part ID. */
  private screenshotRefs = new Map<string, { viewport: PreviewViewport; id: string }[]>();
  private runningTools = new Map<string, ToolCall>();
  /** Chat parts for steered messages Codex has acknowledged but the agent has not read, by tag. */
  private undeliveredSteers = new Map<string, UIMessageChunk>();
  /** The part of the plan this turn is showing, which the turn's end clears. */
  private planId: string | null = null;
  /** Tool call characters in the open message, which continuation turns append to. */
  private toolChars = { messageId: '', used: 0 };
  private failure: Error | null = null;
  private onReview?: (call: DynamicToolCallParams) => Promise<ToolReply>;

  constructor(
    private sandbox: DurableObjectStub<CourseSandbox>,
    private courseTools: CourseTools,
    /** Resolves a navigation target to the part the chat shows, failing with a message for the agent. */
    private resolveNavigation: (target: NavigationTarget) => Promise<NavigationPart>,
    /** Sends the agent's feedback to the PrairieLearn developers, returning its ID, or null if capped. */
    private sendFeedback: (feedback: AgentFeedback) => string | null,
  ) {}

  beginTurn(messageId: string, onReview?: (call: DynamicToolCallParams) => Promise<ToolReply>) {
    if (this.controller) throw new Error('An SDK response is already open');
    this.terminal = Promise.withResolvers<undefined>();
    this.turnId = null;
    this.parts.clear();
    this.screenshotRefs.clear();
    this.runningTools.clear();
    this.undeliveredSteers.clear();
    // A cancelled stream could not clear its plan, so the next turn does. Its message ID cannot say
    // whether it continues that message, since the SDK ignores the ID of a continuation.
    const stalePlanId = this.planId;
    this.planId = null;
    if (this.toolChars.messageId !== messageId) this.toolChars = { messageId, used: 0 };
    this.onReview = onReview;
    void this.terminal.promise.catch(() => {});
    return new ReadableStream<UIMessageChunk>({
      start: (controller) => {
        this.controller = controller;
        controller.enqueue({ type: 'start', messageId });
        if (stalePlanId) {
          controller.enqueue({ type: 'data-plan', id: stalePlanId, data: { v: 1, steps: [] } });
        }
      },
      cancel: () => {
        this.controller = null;
      },
    });
  }

  /** Starting a runner for this connection sets the sandbox's clock to `timezone`. */
  async connect(timezone?: string) {
    if (this.failure) throw this.failure;
    if (this.rpc) return;
    const response = await this.sandbox.fetch('http://codex.internal/', {
      headers: { Upgrade: 'websocket', ...(timezone && { 'X-Course-Timezone': timezone }) },
    });
    if (response.status !== 101 || !response.webSocket) {
      throw new Error('Native runner supplied no WebSocket');
    }
    const socket = response.webSocket;
    const rpc = createCodexConnection(socket, (error) => this.fail(error));
    this.rpc = rpc;
    const onNotification = <P>(
      method: string,
      schema: z.ZodType<P>,
      handler: (params: P) => void,
    ) =>
      rpc.onNotification(method, (value: unknown) => {
        try {
          const parsed = schema.safeParse(value);
          if (!parsed.success) throw new Error(`Invalid notification: ${method}`);
          handler(parsed.data);
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
    rpc.onRequest('item/tool/call', async (value: unknown) => {
      const reply = await this.callTool(value);
      return {
        success: reply.success,
        contentItems: [
          { type: 'inputText', text: reply.text },
          ...(reply.screenshots ?? []).flatMap(({ viewport, bytes }) => [
            { type: 'inputText' as const, text: `${viewport} (${PREVIEW_WIDTHS[viewport]} px)` },
            {
              type: 'inputImage' as const,
              imageUrl: 'data:image/jpeg;base64,' + bytes.toString('base64'),
            },
          ]),
        ],
      } satisfies DynamicToolCallResponse;
    });
    rpc.listen();
    onNotification('item/agentMessage/delta', TextDelta, (params) => this.delta('text', params));
    onNotification('item/reasoning/summaryTextDelta', TextDelta, (params) =>
      this.delta('reasoning', params),
    );
    onNotification('item/started', ItemEvent, (params) => this.toolCall('started', params));
    onNotification('item/completed', ItemEvent, (params) => {
      this.toolCall('completed', params);
      const { threadId, turnId, item } = params;
      if (threadId !== this.threadId || (this.turnId && turnId !== this.turnId)) return;
      const delivered = DeliveredUserMessage.safeParse(item);
      if (delivered.success) {
        const marker = this.undeliveredSteers.get(delivered.data.clientId);
        if (marker) {
          this.undeliveredSteers.delete(delivered.data.clientId);
          this.emit(marker);
        }
        return;
      }
      const request = InputRequestItem.safeParse(item);
      if (request.success) {
        this.emit({
          type: 'data-input-request',
          id: `input-request:${item.id}`,
          data: {
            v: 1,
            itemId: item.id,
            prompts: request.data.questions,
          } satisfies InputRequestPart,
        });
        return;
      }
      // Async agent messages arrive only here, complete, never as streamed deltas, so the text
      // handling below would drop them. If a Codex upgrade changes the input request shape so the
      // check above fails, show the message's text rather than silently losing what was asked.
      const unparsed = UnstreamedAsyncMessage.safeParse(item);
      if (unparsed.success) {
        const id = `text:${item.id}`;
        this.emit({ type: 'text-start', id });
        this.emit({ type: 'text-delta', id, delta: unparsed.data.text });
        this.emit({ type: 'text-end', id });
        return;
      }
      const type =
        item.type === 'agentMessage' ? 'text' : item.type === 'reasoning' ? 'reasoning' : null;
      if (!type) return;
      const id = `${type}:${item.id}`;
      if (this.parts.delete(id)) {
        this.emit({ type: type === 'text' ? 'text-end' : 'reasoning-end', id });
      }
    });
    onNotification('turn/plan/updated', PlanUpdated, (params) => this.updatePlan(params));
    onNotification('turn/completed', TurnCompleted, (params) => {
      if (params.threadId !== this.threadId || (this.turnId && params.turn.id !== this.turnId)) {
        return;
      }
      if (params.turn.status === 'failed') {
        this.terminal.reject(new Error(params.turn.error?.message ?? 'Native turn failed'));
      } else if (params.turn.status === 'completed' || params.turn.status === 'interrupted') {
        this.terminal.resolve(undefined);
      }
    });
    socket.accept();
    await this.request(
      'initialize',
      {
        clientInfo: { name: 'prairielearn', title: 'PrairieLearn', version: '1' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      } satisfies InitializeParams,
      EmptyResult,
    );
    await rpc.sendNotification('initialized');
  }

  private get connection() {
    if (!this.rpc) throw new Error('Native runner is not connected');
    return this.rpc;
  }

  private async callTool(value: unknown): Promise<ToolReply> {
    const call = DynamicToolCall.safeParse(value);
    if (!call.success || call.data.threadId !== this.threadId) {
      throw new Error('Invalid dynamic tool call');
    }
    if (call.data.namespace === COURSE_ACTIONS_NAMESPACE) {
      if (!ACTION_NAME_PATTERN.test(call.data.tool)) {
        throw new Error(`Unknown tool: ${call.data.namespace}.${call.data.tool}`);
      }
      const input = CourseActionInputArguments.safeParse(call.data.arguments);
      if (!input.success) return invalidArguments(input.error);
      return await replyWithError(() =>
        this.courseTools.requestCourseAction({ action: call.data.tool, input: input.data }),
      );
    }
    if (call.data.namespace === 'question_browser') {
      switch (call.data.tool) {
        case 'screenshot': {
          const request = ScreenshotArguments.safeParse(call.data.arguments);
          if (!request.success) return invalidArguments(request.error);
          const reply = await replyWithError(() =>
            this.courseTools.browserTool('screenshot', [], request.data.viewport),
          );
          const refs = reply.screenshots?.flatMap(({ id, viewport }) =>
            id ? [{ id, viewport }] : [],
          );
          if (refs?.length) this.screenshotRefs.set(call.data.callId, refs);
          return reply;
        }
        case 'snapshot':
        case 'interact': {
          const tool = call.data.tool;
          const request = (tool === 'interact' ? BrowserArguments : z.strictObject({})).safeParse(
            call.data.arguments,
          );
          if (!request.success) return invalidArguments(request.error);
          return await replyWithError(() =>
            this.courseTools.browserTool(
              tool,
              'actions' in request.data ? request.data.actions : [],
            ),
          );
        }
      }
    }
    if (call.data.namespace !== null) {
      throw new Error(`Unknown tool: ${call.data.namespace}.${call.data.tool}`);
    }
    switch (call.data.tool) {
      case listCourseDatasetsTool.name: {
        const request = ListCourseDatasetsArguments.safeParse(call.data.arguments);
        if (!request.success) return invalidArguments(request.error);
        return await replyWithError(() => this.courseTools.listCourseDatasets());
      }
      case courseDataTool.name: {
        const request = CourseDataArguments.safeParse(call.data.arguments);
        if (!request.success) return invalidArguments(request.error);
        return await replyWithError(() => this.courseTools.getCourseData(request.data));
      }
      case migrateAssessmentAllowAccessTool.name: {
        const request = AllowAccessMigrationArguments.safeParse(call.data.arguments);
        if (!request.success) return invalidArguments(request.error);
        return await replyWithError(() =>
          this.courseTools.migrateAssessmentAllowAccess(request.data),
        );
      }
      case previewQuestionTool.name: {
        const request = PreviewQuestionArguments.safeParse(call.data.arguments);
        if (!request.success) return invalidArguments(request.error);
        return await replyWithError(() => this.courseTools.previewQuestion(request.data));
      }
      case requestChangesTool.name: {
        // The tool is offered only when reviews are handled, so this call is a protocol error.
        if (!this.onReview) throw new Error('Review handling is not configured');
        const request = RequestChangesArguments.safeParse(call.data.arguments);
        if (!request.success) return invalidArguments(request.error);
        return await this.onReview({ ...call.data, arguments: request.data });
      }
      case 'offer_page':
        return await this.offerPage(call.data.callId, call.data.arguments);
      case offerReloadTool.name:
        // The chat shows this part as a button that reloads the page when the instructor clicks it.
        this.emit({ type: 'data-reload', id: `reload:${call.data.callId}`, data: {} });
        return {
          success: true,
          text: 'The instructor sees a "Reload this page" button; do not describe it.',
        };
      case reportFeedbackTool.name: {
        const feedback = ReportFeedbackArguments.safeParse(call.data.arguments);
        if (!feedback.success) return invalidArguments(feedback.error);
        const feedbackId = this.sendFeedback(feedback.data);
        if (!feedbackId) {
          return {
            success: false,
            text: 'Not sent: you have already reported as much as allowed. Do not call report_feedback again.',
          };
        }
        return {
          success: true,
          text: `Reported to the PrairieLearn developers as feedback ${feedbackId}. They do not reply.`,
        };
      }
      default:
        throw new Error(`Unknown tool: ${call.data.tool}`);
    }
  }

  private async offerPage(callId: string, args: unknown): Promise<ToolReply> {
    const target = NavigationTargetSchema.safeParse(withoutEmptyParams(args));
    if (!target.success) return invalidArguments(target.error);
    return await replyWithError(async () => {
      const controller = this.controller;
      const navigation = await this.resolveNavigation(target.data);
      // The chat shows this part as a button that opens the page when the instructor clicks it.
      // A turn stopped during the lookup may already have given way to the next one's response.
      if (this.controller === controller) {
        this.emit({ type: 'data-navigation', id: `navigation:${callId}`, data: navigation });
      }
      return {
        success: true,
        text: 'The instructor sees a button that opens the page when clicked.',
      };
    });
  }

  private fail(error: Error) {
    this.failure = error;
    this.terminal.reject(error);
    this.rpc?.dispose();
    this.rpc = null;
  }

  private async request<R>(method: string, params: unknown, schema: z.ZodType<R>): Promise<R> {
    const connection = this.connection;
    // A timeout means acceptance is unknown. Dispose pending work without replaying the command.
    const timeout = setTimeout(
      () => this.fail(new Error(`Native command did not settle: ${method}`)),
      30_000,
    );
    try {
      const result = await connection.sendRequest<unknown>(
        method,
        ParameterStructures.byName,
        params,
      );
      const parsed = schema.safeParse(result);
      if (!parsed.success) {
        const error = new Error(`Invalid result for ${method}`);
        this.fail(error);
        throw error;
      }
      return parsed.data;
    } finally {
      clearTimeout(timeout);
    }
  }

  async thread(config: {
    model: string;
    instructions: string;
    threadId: string | null;
    pages: PageCatalog;
    actions?: CourseActionCatalog['actions'] | null;
  }) {
    const settings = {
      model: config.model,
      // Terra charges higher rates above 272,000 input tokens.
      config: {
        ...(config.model === 'gpt-6.1-terra' ? { model_context_window: 272_000 } : {}),
        // Nested calls in code mode serialize image replies as text and truncate the JPEGs.
        'features.code_mode.direct_only_tool_namespaces': ['question_browser'],
      },
      cwd: COURSE_DIR,
      approvalPolicy: 'never' as const,
      sandbox: 'danger-full-access' as const,
      developerInstructions: config.instructions,
    } satisfies ThreadStartParams;
    const result = config.threadId
      ? await this.request(
          'thread/resume',
          {
            ...settings,
            threadId: config.threadId,
            excludeTurns: true,
          } satisfies ThreadResumeParams,
          ThreadResult,
        )
      : await this.request(
          'thread/start',
          {
            ...settings,
            dynamicTools: [
              ...(this.onReview ? [requestChangesTool] : []),
              listCourseDatasetsTool,
              courseDataTool,
              migrateAssessmentAllowAccessTool,
              previewQuestionTool,
              {
                type: 'namespace',
                name: 'question_browser',
                description:
                  'Inspect and interact with the synced question opened by preview_question.',
                tools: browserTools,
              },
              ...courseActionTools(config.actions),
              ...(config.pages.length > 0 ? [navigateTool(config.pages)] : []),
              offerReloadTool,
              reportFeedbackTool,
            ],
          } satisfies ThreadStartParams,
          ThreadResult,
        );
    this.threadId = result.thread.id;
    this.newThread = !config.threadId;
    return result.thread.id;
  }

  /** Submit one turn, with any catch-up text in the same input so both are accepted together. */
  async run(input: TurnInput, accepted: (turnId: string | null) => void) {
    // A thread started for this turn has no history, and Codex cannot list it yet.
    const latestTag =
      this.newThread || (!input.once && !input.catchUp) ? undefined : await this.latestClientId();
    if (input.once && !this.newThread && latestTag === input.tag) {
      accepted(null);
      this.terminal.resolve(undefined);
      return;
    }
    const context = input.catchUp?.(latestTag) ?? null;
    const result = await this.request(
      'turn/start',
      {
        threadId: this.threadId!,
        clientUserMessageId: input.tag,
        input: [
          ...(context ? [{ type: 'text' as const, text: context, text_elements: [] }] : []),
          { type: 'text', text: input.text, text_elements: [] },
          ...(input.images ?? []).map((path) => ({ type: 'localImage' as const, path })),
        ],
        ...(input.page
          ? { additionalContext: { prairielearn_page: { kind: 'untrusted', value: input.page } } }
          : {}),
      } satisfies TurnStartParams,
      TurnResult,
    );
    this.turnId = result.turn.id;
    accepted(this.turnId);
  }

  /**
   * Add a message to the running turn. The agent reads it once the model reply or tool call in
   * progress finishes, and `marker` is emitted then, so chat shows it where the agent read it. If
   * the turn ends first, Codex discards it. Rejects if Codex refuses it, as it does once the turn
   * has ended.
   */
  async steer(input: Pick<TurnInput, 'text' | 'tag' | 'page'>, marker: UIMessageChunk) {
    if (!this.turnId) throw new Error('No native turn to add the message to');
    this.undeliveredSteers.set(input.tag, marker);
    try {
      await this.request(
        'turn/steer',
        {
          threadId: this.threadId!,
          expectedTurnId: this.turnId,
          clientUserMessageId: input.tag,
          input: [{ type: 'text', text: input.text, text_elements: [] }],
          ...(input.page
            ? { additionalContext: { prairielearn_page: { kind: 'untrusted', value: input.page } } }
            : {}),
        } satisfies TurnSteerParams,
        SteerResult,
      );
    } catch (error) {
      this.undeliveredSteers.delete(input.tag);
      throw error;
    }
  }

  /** The client ID of the thread's most recent user message, read newest first. */
  private async latestClientId() {
    let cursor: string | null = null;
    do {
      const page: z.infer<typeof ItemsPage> = await this.request(
        'thread/items/list',
        {
          threadId: this.threadId!,
          sortDirection: 'desc',
          limit: 50,
          cursor,
        } satisfies ThreadItemsListParams,
        ItemsPage,
      );
      const message = page.data.find((entry) => entry.item.type === 'userMessage');
      if (message) return message.item.clientId ?? null;
      cursor = page.nextCursor;
    } while (cursor);
    return null;
  }

  async interrupt() {
    if (!this.turnId) throw new Error('Native turn acceptance is unknown');
    await this.request(
      'turn/interrupt',
      {
        threadId: this.threadId!,
        turnId: this.turnId,
      } satisfies TurnInterruptParams,
      EmptyResult,
    );
    const timeout = AbortSignal.timeout(30_000);
    const expired = Promise.withResolvers<never>();
    const fail = () => expired.reject(new Error('Native interruption did not settle'));
    timeout.addEventListener('abort', fail, { once: true });
    try {
      await Promise.race([this.terminal.promise, expired.promise]);
    } finally {
      timeout.removeEventListener('abort', fail);
    }
  }

  get finished() {
    return this.terminal.promise;
  }

  private delta(type: 'text' | 'reasoning', params: z.infer<typeof TextDelta>) {
    if (
      params.threadId !== this.threadId ||
      (this.turnId && params.turnId !== this.turnId) ||
      !this.controller
    ) {
      return;
    }
    const id = `${type}:${params.itemId}`;
    if (!this.parts.has(id)) {
      this.parts.set(id, type);
      this.controller.enqueue({ type: type === 'text' ? 'text-start' : 'reasoning-start', id });
    }
    this.controller.enqueue({
      type: type === 'text' ? 'text-delta' : 'reasoning-delta',
      id,
      delta: params.delta,
    });
  }

  private updatePlan({ threadId, turnId, plan }: z.infer<typeof PlanUpdated>) {
    if (threadId !== this.threadId || (this.turnId && turnId !== this.turnId)) return;
    // A cancelled stream shows nothing more, and keeps its plan for the next turn to clear.
    if (!this.controller || (plan.length === 0 && !this.planId)) return;
    // One part per turn, replaced each time the agent sends its plan again.
    const id = `plan:${turnId}`;
    const steps = plan.slice(0, MAX_PLAN_STEPS).map(({ step, status }) => ({
      text: step.length > PLAN_STEP_CHARS ? `${step.slice(0, PLAN_STEP_CHARS - 1)}…` : step,
      status,
    }));
    this.planId = steps.length > 0 ? id : null;
    this.emit({ type: 'data-plan', id, data: { v: 1, steps } satisfies PlanPart });
  }

  /** A tool call's history part, replaced in place when the call completes. */
  private toolCall(phase: 'started' | 'completed', params: z.infer<typeof ItemEvent>) {
    if (params.threadId !== this.threadId || (this.turnId && params.turnId !== this.turnId)) {
      return;
    }
    const card = CardToolItem.safeParse(params.item);
    if (card.success && (phase === 'started' || card.data.success !== false)) return;
    const call = toolCallFromItem(phase, params.item);
    if (!call) return;
    const id = `tool:${params.item.id}`;
    if (phase === 'started') {
      this.runningTools.set(id, call);
      this.emit({ type: 'data-tool', id, data: call });
    } else {
      this.runningTools.delete(id);
      const overBudget = this.toolChars.used + JSON.stringify(call).length > MESSAGE_TOOL_CHARS;
      const refs = this.screenshotRefs.get(params.item.id);
      this.screenshotRefs.delete(params.item.id);
      if (!overBudget && call.kind === 'tool' && refs) call.screenshots = refs;
      this.emitFinal(id, overBudget ? toolCallFromItem(phase, params.item, false)! : call);
    }
  }

  /** History keeps a call's final form, so the message's budget counts only these. */
  private emitFinal(id: string, call: ToolCall) {
    this.toolChars.used += JSON.stringify(call).length;
    this.emit({ type: 'data-tool', id, data: call });
  }

  /** Whether chunks still reach the turn's SDK response and tool replies still reach Codex. */
  get streaming() {
    return this.controller !== null && this.rpc !== null && !this.failure;
  }

  emit(chunk: UIMessageChunk) {
    this.controller?.enqueue(chunk);
  }

  closeStream(error?: unknown) {
    if (error) this.terminal.reject(error);
    if (!this.controller) return;
    for (const [id, type] of this.parts) {
      this.controller.enqueue({ type: type === 'text' ? 'text-end' : 'reasoning-end', id });
    }
    // A call still running here never reports an outcome to this message.
    for (const [id, call] of this.runningTools) {
      this.emitFinal(id, { ...call, status: 'interrupted' });
    }
    this.runningTools.clear();
    // The plan was this turn's. A later turn continues the same message, and the chat would
    // otherwise take the plan for that turn's.
    if (this.planId) {
      this.controller.enqueue({
        type: 'data-plan',
        id: this.planId,
        data: { v: 1, steps: [] } satisfies PlanPart,
      });
    }
    this.planId = null;
    if (error) {
      this.controller.enqueue({
        type: 'error',
        errorText: 'Scout stopped unexpectedly. Resume the conversation to continue.',
      });
    }
    this.controller.enqueue({ type: 'finish' });
    this.controller.close();
    this.controller = null;
    this.parts.clear();
  }

  close() {
    // Forced cleanup must release a turn still waiting for a terminal notification.
    this.terminal.reject(new Error('Native runner was stopped'));
    this.rpc?.dispose();
    this.rpc = null;
  }
}

/** Invalid arguments are the model's mistake, so it gets the reason and can retry. */
function invalidArguments(error: z.ZodError): ToolReply {
  return { success: false, text: `Invalid arguments: ${z.prettifyError(error)}` };
}

/** A failed PrairieLearn request is reported to the model rather than failing the turn. */
async function replyWithError(call: () => Promise<ToolReply>): Promise<ToolReply> {
  try {
    return await call();
  } catch (error) {
    return { success: false, text: error instanceof Error ? error.message : String(error) };
  }
}

/** Codex's tool input schema, generated from the Zod schema that validates the arguments. */
function toolInputSchema(schema: z.ZodType) {
  // Zod types its output with a non-enumerable `~standard` property that serialization drops.
  const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schema);
  return inputSchema as JsonValue;
}

const listCourseDatasetsTool = {
  type: 'function',
  name: 'list_course_datasets',
  description:
    "List the datasets of this course's PrairieLearn data that get_course_data can download, with each column's type and meaning.",
  inputSchema: toolInputSchema(ListCourseDatasetsArguments),
} satisfies DynamicToolSpec;

const courseDataTool = {
  type: 'function',
  name: 'get_course_data',
  description:
    "Download the selected columns of one dataset of this course's PrairieLearn data as a JSONL file in the sandbox, optionally filtered, sorted, and limited. To narrow results to a course instance, assessment, or question, filter by course_instance_short_name, assessment_tid, or qid, the directory names in the course files; there is no need to look up IDs first. The reply gives the file's path and row count, and says if the file does not hold every matching row.",
  inputSchema: toolInputSchema(CourseDataArguments),
} satisfies DynamicToolSpec;

const migrateAssessmentAllowAccessTool = {
  type: 'function',
  name: 'migrate_assessment_allow_access',
  description:
    "Convert an assessment's legacy allowAccess rules to accessControl with PrairieLearn's converter, as its \"Migrate to modern format\" button does, rather than by hand. Returns the accessControl list to put in place of allowAccess, with the converter's notes, or the reasons it can't convert. To move an assessment to another term, convert first, then move all of its dates.",
  inputSchema: toolInputSchema(AllowAccessMigrationArguments),
} satisfies DynamicToolSpec;

const browserTools = [
  {
    type: 'function',
    name: 'snapshot',
    description: 'Inspect the current question, controls and browser errors.',
    inputSchema: toolInputSchema(z.strictObject({})),
  },
  {
    type: 'function',
    name: 'interact',
    description:
      'Interact with the current question in order using exact accessible role/name or a CSS selector. Select by option value. Returns an updated snapshot. Earlier actions can succeed even if a later one fails.',
    inputSchema: toolInputSchema(BrowserArguments),
  },
  {
    type: 'function',
    name: 'screenshot',
    description:
      'Capture the same full question at standard (900px, default), compact (600px), wide (1200px), or all three widths. Use all for visual review, diagrams and tables.',
    inputSchema: toolInputSchema(ScreenshotArguments),
  },
] satisfies DynamicToolSpec[];

const previewQuestionTool = {
  type: 'function',
  name: 'preview_question',
  description:
    'Open a synced question in a fresh browser page. Returns sync status, HTML diagnostics, controls and snapshot. Replaces the current page. Save and sync edits with request_changes first.',
  inputSchema: toolInputSchema(PreviewQuestionArguments),
} satisfies DynamicToolSpec;

/**
 * Registers each PrairieLearn course action as a deferred function tool in the `course_actions`
 * namespace so full input schemas are loaded on demand only when an action is needed.
 */
function courseActionTools(actions?: CourseActionCatalog['actions'] | null): DynamicToolSpec[] {
  if (!actions) return [];
  const entries = Object.entries(actions).filter(
    ([name, action]) => ACTION_NAME_PATTERN.test(name) && action.input.type === 'object',
  );
  if (entries.length === 0) return [];
  return [
    {
      type: 'namespace',
      name: COURSE_ACTIONS_NAMESPACE,
      description:
        'Actions that change PrairieLearn state outside course files, such as closing or reopening issues, managing student labels, managing publishing extensions, or changing assessment instance time limits. First say in your message what you are about to change, then call the matching action tool. It runs as the instructor once approved: the reply says what happened if it ran, or that they were asked, in which case end your turn and the outcome arrives in a later message. Never say a change happened unless a reply says so. IDs are strings and come from course data (get_course_data).',
      tools: entries.map(([name, action]) => {
        const { $schema: _schema, ...inputSchema } = action.input;
        return {
          type: 'function',
          name,
          description: action.description,
          inputSchema: inputSchema as JsonValue,
          deferLoading: true,
        };
      }),
    },
  ];
}

const requestChangesTool = {
  type: 'function',
  name: 'request_changes',
  description:
    'Submit the current course edits to be saved and synced (waiting for instructor review unless set to always approve). Make this your last tool call of the turn, without describing the changes first; then summarize them for staff in your final message. Once approved, PrairieLearn saves them (pushing to Git when configured) and syncs the course. The result arrives in a later message; do not push yourself.',
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
} satisfies DynamicToolSpec;

/** The model learns which pages exist from this tool, so the catalog is not repeated in instructions. */
function navigateTool(pages: PageCatalog): DynamicToolSpec {
  const lines = pages.map(({ key, label, params }) => {
    const names = params.map((param) => (param.required ? param.name : `optional ${param.name}`));
    return `${key}: ${label}${names.length > 0 ? ` (${names.join(', ')})` : ''}`;
  });
  // PrairieLearn defines the params, so a page that takes a new kind of name needs no change here.
  const params = new Map(pages.flatMap((page) => page.params).map((p) => [p.name, p.description]));
  return {
    type: 'function',
    name: 'offer_page',
    description: [
      'Show the instructor a button that opens a PrairieLearn page in place of the one they are viewing. Nothing changes until they click it. Pages, with the params each takes:',
      ...lines,
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'string', enum: pages.map((page) => page.key) },
        params: {
          type: 'object',
          properties: Object.fromEntries(
            [...params].map(([name, description]) => [name, { type: 'string', description }]),
          ),
          additionalProperties: false,
        },
      },
      required: ['page'],
      additionalProperties: false,
    },
  };
}

const offerReloadTool = {
  type: 'function',
  name: 'offer_reload',
  description:
    'Show the instructor a button that reloads the PrairieLearn page they are viewing, for example so it shows changes that were saved and synced. Nothing changes until they click it.',
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
} satisfies DynamicToolSpec;

const reportFeedbackTool = {
  type: 'function',
  name: 'report_feedback',
  description:
    "Report a problem with PrairieLearn or your own tools to the PrairieLearn developers (not course staff): something you or staff needed that was missing, a tool that failed or returned something wrong, confusing or misleading documentation, or an idea. Call it yourself when one gets in your way, even if you then work around it, and when staff ask you to pass feedback on. Report each problem once. Skip it for your own mistakes, problems in the course's own files, or work that went fine; never use it to log progress or to test it. Never include student information, names of people, or secrets. The developers do not reply, so still tell staff what you could not do.",
  inputSchema: toolInputSchema(ReportFeedbackArguments),
} satisfies DynamicToolSpec;

/** Models often send empty or null values for the params a page does not take. */
function withoutEmptyParams(args: unknown) {
  if (!args || typeof args !== 'object' || !('params' in args)) return args;
  const { params } = args;
  if (!params || typeof params !== 'object') return { ...args, params: {} };
  return {
    ...args,
    params: Object.fromEntries(
      Object.entries(params).filter(([, value]) => value !== '' && value !== null),
    ),
  };
}
