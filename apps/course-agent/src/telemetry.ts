import type { UIMessage } from 'ai';

import { ToolCallSchema, type Usage } from '@prairielearn/course-agent-types';

import { redactSecrets } from './monitoring.js';

const MAX_PAYLOAD_BYTES = 64 * 1024;
const encoder = new TextEncoder();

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
  input_tokens_cache_write?: number;
  output_tokens?: number;
  output_tokens_reasoning?: number;
  web_search_calls?: number;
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

/** Serialize and redact event metadata, capping oversized payloads at 64 KiB UTF-8. */
export function serializePayload(payload: unknown): string | undefined {
  if (payload === undefined) return undefined;
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) return undefined;
  const redacted = redactSecrets(serialized);
  const originalBytes = encoder.encode(redacted).byteLength;
  if (originalBytes <= MAX_PAYLOAD_BYTES) return redacted;
  let limit = Math.min(redacted.length, MAX_PAYLOAD_BYTES - 128);
  for (;;) {
    const candidate = JSON.stringify({
      truncated: true,
      originalBytes,
      preview: redacted.slice(0, limit).toWellFormed(),
    });
    const bytes = encoder.encode(candidate).byteLength;
    if (bytes <= MAX_PAYLOAD_BYTES || limit === 0) return candidate;
    limit = Math.max(0, Math.floor(limit * ((MAX_PAYLOAD_BYTES - 128) / bytes)));
  }
}

/** Project conversation state and event inputs into flat Basin rows. */
export function toTelemetryEvents(
  state: TelemetryState,
  inputs: TelemetryInput[],
  timestamp = new Date().toISOString(),
): TelemetryEvent[] {
  return inputs.map(({ usage, payload, ...rest }) => {
    const payloadJson = serializePayload(payload);
    return {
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
            input_tokens_cache_write: usage.cacheWriteInputTokens,
            output_tokens: usage.outputTokens,
            output_tokens_reasoning: usage.reasoningTokens,
            web_search_calls: usage.webSearchCalls,
          }
        : {}),
      ...(payloadJson !== undefined ? { payload_json: payloadJson } : {}),
    };
  });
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
    switch (tool.kind) {
      case 'command':
        inputs.push({
          event_type: 'tool_call',
          name: 'commandExecution',
          ok: tool.status === 'completed' && (tool.exitCode === null || tool.exitCode === 0),
          payload: {
            id,
            command: tool.command,
            exitCode: tool.exitCode,
            status: tool.status,
            actions: tool.actions,
          },
        });
        break;
      case 'fileChange':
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
        break;
      case 'tool':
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
        break;
      case 'compaction':
        inputs.push({
          event_type: 'tool_call',
          name: 'contextCompaction',
          ok: tool.status === 'completed',
          payload: { id, status: tool.status },
        });
        break;
      default: {
        const exhaustive: never = tool;
        throw new Error(`Unhandled tool kind: ${String(exhaustive)}`);
      }
    }
  }
  return inputs;
}

/** Dispatch telemetry off the turn critical path without propagating sink or serialization failures. */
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
  const timestamp = new Date().toISOString();
  const fullState: TelemetryState = {
    environment: bindings.SENTRY_ENVIRONMENT ?? 'development',
    release: bindings.VERSION_METADATA?.id ?? 'unknown',
    ...state,
  };
  ctx.waitUntil(
    Promise.resolve()
      .then(() => sink.send(toTelemetryEvents(fullState, inputs, timestamp)))
      .catch((error: unknown) => {
        console.error('telemetry_send_failed', redactSecrets(String(error)));
      }),
  );
}
