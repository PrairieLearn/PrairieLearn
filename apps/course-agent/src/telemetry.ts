import type { UIMessage } from 'ai';

import { ToolCallSchema } from '@prairielearn/course-agent-types';

import { redactSecrets } from './monitoring.js';

const MAX_PAYLOAD_CHARS = 64 * 1024;

export const TELEMETRY_EVENT_COLUMNS = [
  'timestamp',
  'environment',
  'release',
  'conversation_id',
  'course_id',
  'user_id',
  'model',
  'turn_id',
  'event_type',
  'name',
  'ok',
  'elapsed_ms',
  'input_tokens',
  'input_tokens_cache_read',
  'output_tokens',
  'output_tokens_reasoning',
  'payload_json',
] as const;

export type TelemetryEventType =
  | 'turn_started'
  | 'turn_finished'
  | 'message'
  | 'model_request'
  | 'tool_call'
  | 'review_decided'
  | 'conversation_blocked'
  | 'conversation_recovered'
  | 'agent_feedback';

export interface TelemetryEvent {
  timestamp: string;
  environment: string;
  release: string;
  conversation_id: string;
  course_id?: string;
  user_id?: string;
  model?: string;
  turn_id?: string;
  event_type: TelemetryEventType;
  name?: string;
  ok?: boolean;
  elapsed_ms?: number;
  input_tokens?: number;
  input_tokens_cache_read?: number;
  output_tokens?: number;
  output_tokens_reasoning?: number;
  payload_json?: string;
}

export type TelemetryBase = Pick<
  TelemetryEvent,
  | 'timestamp'
  | 'environment'
  | 'release'
  | 'conversation_id'
  | 'course_id'
  | 'user_id'
  | 'model'
  | 'turn_id'
>;

export type TelemetryDraft = Omit<TelemetryEvent, keyof TelemetryBase | 'payload_json'> & {
  payload?: unknown;
};

export interface TelemetrySink {
  send(records: TelemetryEvent[]): Promise<void>;
}

export type TelemetryEnv = Env & { TELEMETRY?: TelemetrySink };

export function telemetrySink(env: TelemetryEnv): TelemetrySink | undefined {
  return env.TELEMETRY;
}

export interface TelemetryContext {
  waitUntil(promise: Promise<unknown>): void;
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

/** Strip inline data URLs from message file parts before streaming to Basin. */
export function sanitizeMessageForTelemetry(message: UIMessage) {
  return {
    id: message.id,
    role: message.role,
    parts: message.parts.map((part) => {
      if (part.type === 'file' && typeof part.url === 'string' && part.url.startsWith('data:')) {
        return {
          type: 'file',
          mediaType: part.mediaType,
          filename: part.filename,
          url: '[data-url-omitted]',
        };
      }
      return part;
    }),
  };
}

/** Build one `tool_call` event per completed/failed tool part on a turn's assistant message. */
export function extractToolCallEvents(
  parts: UIMessage['parts'],
  base: TelemetryBase,
  skipPartIds?: ReadonlySet<string>,
): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  for (const part of parts) {
    if (part.type !== 'data-tool') continue;
    const partId = 'id' in part && typeof part.id === 'string' ? part.id : undefined;
    if (partId && skipPartIds?.has(partId)) continue;
    const parsed = ToolCallSchema.safeParse(part.data);
    if (!parsed.success) continue;
    const tool = parsed.data;
    switch (tool.kind) {
      case 'command':
        events.push({
          ...base,
          event_type: 'tool_call',
          name: 'commandExecution',
          ok: tool.exitCode !== null ? tool.exitCode === 0 : tool.status === 'completed',
          payload_json: serializePayload({
            id: partId,
            command: tool.command,
            exitCode: tool.exitCode,
            status: tool.status,
            actions: tool.actions,
          }),
        });
        break;
      case 'fileChange':
        events.push({
          ...base,
          event_type: 'tool_call',
          name: 'fileChange',
          ok: tool.status === 'completed',
          payload_json: serializePayload({
            id: partId,
            status: tool.status,
            fileCount: tool.changes.length + tool.omittedChanges,
            changes: tool.changes.map((change) => ({
              path: change.path,
              change: change.change,
              added: change.added,
              removed: change.removed,
            })),
          }),
        });
        break;
      case 'tool':
        events.push({
          ...base,
          event_type: 'tool_call',
          name: tool.server ? `${tool.server}.${tool.tool}` : tool.tool,
          ok: !tool.error && tool.status === 'completed',
          payload_json: serializePayload({
            id: partId,
            status: tool.status,
            server: tool.server,
            tool: tool.tool,
            arguments: tool.arguments,
            error: tool.error,
          }),
        });
        break;
      case 'compaction':
        events.push({
          ...base,
          event_type: 'tool_call',
          name: 'contextCompaction',
          ok: tool.status === 'completed',
          payload_json: serializePayload({ id: partId, status: tool.status }),
        });
        break;
    }
  }
  return events;
}

/** Format draft events into Basin rows sharing the same timestamp and conversation context. */
export function buildTelemetryEvents(
  base: TelemetryBase,
  drafts: TelemetryDraft[],
): TelemetryEvent[] {
  return drafts.map(({ payload, ...rest }) => ({
    ...base,
    ...rest,
    ...(payload !== undefined ? { payload_json: serializePayload(payload) } : {}),
  }));
}

/** Dispatch telemetry asynchronously off the turn critical path. */
export function sendTelemetry(
  sink: TelemetrySink | undefined,
  ctx: TelemetryContext,
  events: TelemetryEvent[],
) {
  if (!sink || events.length === 0) return;
  ctx.waitUntil(
    Promise.resolve()
      .then(() => sink.send(events))
      .catch((error: unknown) => {
        console.error('telemetry_send_failed', redactSecrets(String(error)));
      }),
  );
}
