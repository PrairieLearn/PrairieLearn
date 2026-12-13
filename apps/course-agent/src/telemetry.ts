import type { UIMessage } from 'ai';

import { ToolCallSchema, type Usage } from '@prairielearn/course-agent-types';

import { redactSecrets } from './monitoring.js';

const MAX_PAYLOAD_CHARS = 64 * 1024;

export interface TelemetryEvent {
  timestamp: string;
  environment: string;
  release: string;
  conversation_id: string;
  course_id?: string;
  user_id?: string;
  model?: string;
  turn_id?: string;
  event_type: string;
  name?: string;
  ok?: boolean;
  elapsed_ms?: number;
  input_tokens?: number;
  input_tokens_cache_read?: number;
  output_tokens?: number;
  output_tokens_reasoning?: number;
  payload_json?: string;
}

export interface TelemetryInput {
  event_type: string;
  name?: string;
  ok?: boolean;
  elapsed_ms?: number;
  usage?: Usage;
  payload?: unknown;
}

export interface TelemetryState {
  environment: string;
  release: string;
  conversationId: string;
  courseId?: string;
  userId?: string;
  model?: string;
  turnId?: string;
}

export interface TelemetrySink {
  send(records: TelemetryEvent[]): Promise<void>;
}

/** Serialize and redact event metadata, capping oversized payloads at 64 KiB. */
export function serializePayload(payload: unknown): string | undefined {
  if (payload === undefined) return undefined;
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) return undefined;
  const redacted = redactSecrets(serialized);
  if (redacted.length <= MAX_PAYLOAD_CHARS) return redacted;
  return JSON.stringify({
    truncated: true,
    originalLength: redacted.length,
    preview: redacted.slice(0, MAX_PAYLOAD_CHARS - 128),
  });
}

/** Project conversation state and event inputs into flat Basin rows. */
export function toTelemetryEvents(
  state: TelemetryState,
  inputs: TelemetryInput[],
  timestamp = new Date().toISOString(),
): TelemetryEvent[] {
  return inputs.map(({ usage, payload, ...rest }) => ({
    timestamp,
    environment: state.environment,
    release: state.release,
    conversation_id: state.conversationId,
    ...(state.courseId ? { course_id: state.courseId } : {}),
    ...(state.userId ? { user_id: state.userId } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.turnId ? { turn_id: state.turnId } : {}),
    ...rest,
    ...(usage
      ? {
          input_tokens: usage.inputTokens,
          input_tokens_cache_read: usage.cachedInputTokens,
          output_tokens: usage.outputTokens,
          output_tokens_reasoning: usage.reasoningTokens,
        }
      : {}),
    ...(payload !== undefined ? { payload_json: serializePayload(payload) } : {}),
  }));
}

/** Extract one `tool_call` input per `data-tool` part on a turn's assistant output. */
export function toolCallInputs(parts: UIMessage['parts']): TelemetryInput[] {
  const inputs: TelemetryInput[] = [];
  for (const part of parts) {
    if (part.type !== 'data-tool') continue;
    const id = 'id' in part && typeof part.id === 'string' ? part.id : undefined;
    const parsed = ToolCallSchema.safeParse(part.data);
    if (!parsed.success) continue;
    const tool = parsed.data;
    if (tool.kind === 'command') {
      inputs.push({
        event_type: 'tool_call',
        name: 'commandExecution',
        ok: tool.exitCode !== null ? tool.exitCode === 0 : tool.status === 'completed',
        payload: {
          id,
          command: tool.command,
          exitCode: tool.exitCode,
          status: tool.status,
          actions: tool.actions,
        },
      });
    } else if (tool.kind === 'fileChange') {
      inputs.push({
        event_type: 'tool_call',
        name: 'fileChange',
        ok: tool.status === 'completed',
        payload: {
          id,
          status: tool.status,
          fileCount: tool.changes.length + tool.omittedChanges,
          changes: tool.changes.map(({ path, change, added, removed }) => ({
            path,
            change,
            added,
            removed,
          })),
        },
      });
    } else if (tool.kind === 'tool') {
      inputs.push({
        event_type: 'tool_call',
        name: tool.server ? `${tool.server}.${tool.tool}` : tool.tool,
        ok: !tool.error && tool.status === 'completed',
        payload: {
          id,
          status: tool.status,
          server: tool.server,
          tool: tool.tool,
          arguments: tool.arguments,
          error: tool.error,
        },
      });
    } else {
      inputs.push({
        event_type: 'tool_call',
        name: 'contextCompaction',
        ok: tool.status === 'completed',
        payload: { id, status: tool.status },
      });
    }
  }
  return inputs;
}

/** Dispatch telemetry off the turn critical path without propagating sink failures. */
export function sendTelemetry(
  bindings: {
    TELEMETRY?: TelemetrySink;
    SENTRY_ENVIRONMENT?: string;
    VERSION_METADATA?: { id?: string };
  },
  ctx: { waitUntil(promise: Promise<unknown>): void },
  state: Omit<TelemetryState, 'environment' | 'release'>,
  inputs: TelemetryInput[],
) {
  const sink = bindings.TELEMETRY;
  if (!sink || inputs.length === 0) return;
  const events = toTelemetryEvents(
    {
      environment: bindings.SENTRY_ENVIRONMENT ?? 'development',
      release: bindings.VERSION_METADATA?.id ?? 'unknown',
      ...state,
    },
    inputs,
  );
  ctx.waitUntil(
    Promise.resolve()
      .then(() => sink.send(events))
      .catch((error: unknown) => {
        console.error('telemetry_send_failed', redactSecrets(String(error)));
      }),
  );
}
