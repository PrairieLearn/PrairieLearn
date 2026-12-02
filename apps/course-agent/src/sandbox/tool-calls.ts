import { z } from 'zod';

import { COURSE_DIR, type Clip, type ToolCall } from '@prairielearn/course-agent-types';

/** Bounds on what one call adds to chat history; Codex's thread keeps the full record. */
const OUTPUT_CHARS = 4_000;
// Heredocs put whole files in the command; its first line is what labels the call.
const COMMAND_CHARS = 2_000;
const ARGUMENT_CHARS = 1_000;
const DIFF_CHARS = 4_000;
const MAX_FILES = 50;
/**
 * ai-chat stores a message as one Durable Object row (2 MB at most), and a turn may make any
 * number of calls. Past this many characters of tool calls, a message keeps only their labels.
 */
export const MESSAGE_TOOL_CHARS = 300_000;

/** Items that are not tool calls, or that chat already shows another way. */
const NOT_TOOL_CALLS = new Set([
  'userMessage',
  'agentMessage',
  'reasoning',
  'plan',
  'hookPrompt',
  'functionCallOutput',
]);

// Validate only fields this module reads; Codex items carry more.
const Status = z.string().optional();
const CommandItem = z.object({
  type: z.literal('commandExecution'),
  command: z.string(),
  status: Status,
  commandActions: z.array(
    z.object({
      type: z.string(),
      path: z.string().nullish(),
      query: z.string().nullish(),
    }),
  ),
  aggregatedOutput: z.string().nullable(),
  exitCode: z.number().nullable(),
});
const FileChangeItem = z.object({
  type: z.literal('fileChange'),
  status: Status,
  changes: z.array(
    z.object({
      path: z.string(),
      kind: z.object({
        type: z.enum(['add', 'delete', 'update']),
        move_path: z.string().nullish(),
      }),
      diff: z.string(),
    }),
  ),
});
const McpItem = z.object({
  type: z.literal('mcpToolCall'),
  server: z.string(),
  tool: z.string(),
  status: Status,
  arguments: z.unknown(),
  result: z.object({ content: z.array(z.unknown()) }).nullable(),
  error: z.object({ message: z.string() }).nullable(),
});
const DynamicItem = z.object({
  type: z.literal('dynamicToolCall'),
  namespace: z.string().nullable(),
  tool: z.string(),
  status: Status,
  arguments: z.unknown(),
  contentItems: z.array(z.object({ type: z.string(), text: z.string().optional() })).nullable(),
  success: z.boolean().nullable(),
});
const WebSearchItem = z.object({
  type: z.literal('webSearch'),
  query: z.string(),
  action: z
    .object({
      type: z.string(),
      query: z.string().nullish(),
      queries: z.array(z.string()).nullish(),
      url: z.string().nullish(),
      pattern: z.string().nullish(),
    })
    .nullable(),
});
const SleepItem = z.object({ type: z.literal('sleep'), durationMs: z.number() });
const ImageViewItem = z.object({ type: z.literal('imageView'), path: z.string() });
const SubAgentItem = z.object({
  type: z.literal('subAgentActivity'),
  kind: z.string(),
  agentPath: z.string(),
});
const CollabItem = z.object({
  type: z.literal('collabAgentToolCall'),
  tool: z.string(),
  status: Status,
  prompt: z.string().nullable(),
  agentsStates: z.record(z.string(), z.object({ message: z.string().nullable() }).optional()),
});
const CompactionItem = z.object({ type: z.literal('contextCompaction') });
const Item = z.discriminatedUnion('type', [
  CommandItem,
  FileChangeItem,
  McpItem,
  DynamicItem,
  WebSearchItem,
  SleepItem,
  ImageViewItem,
  SubAgentItem,
  CollabItem,
  CompactionItem,
]);
const OtherItem = z.object({ type: z.string(), path: z.string().nullish(), status: Status });

/** Keep the start and the end, where errors usually are. */
export function clip(text: string, limit: number, head = Math.floor(limit / 4)): Clip {
  if (text.length <= limit) return { text, omitted: 0 };
  const start = text.slice(0, Math.min(head, limit));
  const tail = limit - start.length;
  return {
    text: tail > 0 ? `${start}\n…\n${text.slice(-tail)}` : start,
    omitted: text.length - limit,
  };
}

/** Show course paths as instructors know them, relative to the course root. */
function coursePath(path: string) {
  if (path === COURSE_DIR) return '.';
  return path.startsWith(`${COURSE_DIR}/`) ? path.slice(COURSE_DIR.length + 1) : path;
}

/** Codex declines a call only to ask for approval, which these threads never do. */
function status(phase: 'started' | 'completed', codexStatus: string | undefined) {
  if (phase === 'started') return 'running';
  return codexStatus === 'failed' || codexStatus === 'declined' ? 'failed' : 'completed';
}

function json(value: unknown) {
  if (value == null) return '';
  if (typeof value === 'object' && Object.keys(value).length === 0) return '';
  return JSON.stringify(value, null, 2);
}

function duration(ms: number) {
  const [value, unit] = ms < 60_000 ? [ms / 1000, 'second'] : [ms / 60_000, 'minute'];
  const rounded = Math.round(value * 10) / 10;
  return `${rounded} ${unit}${rounded === 1 ? '' : 's'}`;
}

/** New and deleted files arrive as whole contents; mark their lines so every change is a diff. */
function diffOf(kind: 'add' | 'delete' | 'update', diff: string) {
  if (kind === 'update') return diff;
  const lines = diff.replace(/\n$/, '').split('\n');
  const marker = kind === 'add' ? '+' : '-';
  const range = `1,${lines.length}`;
  const hunk = kind === 'add' ? `@@ -0,0 +${range} @@` : `@@ -${range} +0,0 @@`;
  return [hunk, ...lines.map((line) => marker + line)].join('\n');
}

/** Codex's diffs start at their first hunk, with no file headers. */
function countLines(diff: string, marker: '+' | '-') {
  return diff.split('\n').filter((line) => line.startsWith(marker)).length;
}

function builtinCall(
  phase: 'started' | 'completed',
  tool: string,
  text: string,
  server: string | null = null,
): ToolCall {
  return {
    v: 1,
    kind: 'tool',
    status: status(phase, undefined),
    server,
    tool,
    arguments: { text, omitted: 0 },
    output: null,
    error: null,
  };
}

/** The chat history form of a Codex item, or null if it is not a tool call. */
export function toolCallFromItem(
  phase: 'started' | 'completed',
  value: { type: string; [key: string]: unknown },
  /** False for a message over its budget: keep labels, drop output, diffs, and arguments. */
  details = true,
): ToolCall | null {
  const keep = (limit: number) => (details ? limit : 0);
  if (NOT_TOOL_CALLS.has(value.type)) return null;
  const parsed = Item.safeParse(value);
  if (!parsed.success) {
    const other = OtherItem.safeParse(value);
    if (!other.success) return null;
    // An item this version does not know still shows, labeled by its type.
    return {
      v: 1,
      kind: 'tool',
      status: status(phase, other.data.status),
      server: null,
      tool: other.data.type,
      arguments: { text: other.data.path ? coursePath(other.data.path) : '', omitted: 0 },
      output: null,
      error: null,
    };
  }
  const item = parsed.data;
  switch (item.type) {
    case 'commandExecution':
      return {
        v: 1,
        kind: 'command',
        status: status(phase, item.status),
        command: clip(item.command, COMMAND_CHARS, COMMAND_CHARS).text,
        actions: item.commandActions.map((action) => {
          if (action.type === 'read' && action.path) {
            return { type: 'read', path: coursePath(action.path) };
          }
          if (action.type === 'listFiles') {
            return { type: 'listFiles', path: action.path ? coursePath(action.path) : null };
          }
          if (action.type === 'search') {
            return {
              type: 'search',
              query: action.query ?? null,
              path: action.path ? coursePath(action.path) : null,
            };
          }
          return { type: 'unknown' };
        }),
        exitCode: item.exitCode,
        output: item.aggregatedOutput ? clip(item.aggregatedOutput, keep(OUTPUT_CHARS)) : null,
      };
    case 'fileChange':
      return {
        v: 1,
        kind: 'fileChange',
        status: status(phase, item.status),
        changes: item.changes.slice(0, MAX_FILES).map((change) => {
          const diff = diffOf(change.kind.type, change.diff);
          return {
            path: coursePath(change.path),
            change: change.kind.type,
            movePath: change.kind.move_path ? coursePath(change.kind.move_path) : null,
            added: countLines(diff, '+'),
            removed: countLines(diff, '-'),
            diff: clip(diff, keep(DIFF_CHARS), DIFF_CHARS),
          };
        }),
        omittedChanges: Math.max(0, item.changes.length - MAX_FILES),
      };
    case 'mcpToolCall': {
      const output = item.result?.content
        .map((block) => {
          const text = z.object({ type: z.literal('text'), text: z.string() }).safeParse(block);
          return text.success ? text.data.text : JSON.stringify(block);
        })
        .join('\n');
      return {
        v: 1,
        kind: 'tool',
        status: status(phase, item.status),
        server: item.server,
        tool: item.tool,
        arguments: clip(json(item.arguments), keep(ARGUMENT_CHARS)),
        output: output ? clip(output, keep(OUTPUT_CHARS)) : null,
        error: item.error ? clip(item.error.message, OUTPUT_CHARS, OUTPUT_CHARS).text : null,
      };
    }
    case 'dynamicToolCall': {
      const output = item.contentItems
        ?.flatMap((content) => (content.text === undefined ? [] : [content.text]))
        .join('\n');
      return {
        v: 1,
        kind: 'tool',
        status:
          phase === 'completed' && item.success === false ? 'failed' : status(phase, item.status),
        server: item.namespace,
        tool: item.tool,
        arguments: clip(json(item.arguments), keep(ARGUMENT_CHARS)),
        output: output ? clip(output, keep(OUTPUT_CHARS)) : null,
        error: null,
      };
    }
    case 'webSearch': {
      const { action } = item;
      const target =
        action?.type === 'openPage' || action?.type === 'findInPage' ? action.url : null;
      // Codex's `query` summarizes the action, so it repeats the URL of a page it opened.
      const query =
        (action?.type === 'search' && (action.query || action.queries?.join(', '))) ||
        (action?.type === 'findInPage' && action.pattern) ||
        (item.query === target ? '' : item.query);
      return {
        v: 1,
        kind: 'tool',
        status: status(phase, undefined),
        server: 'web',
        tool: action?.type ?? 'search',
        arguments: clip([target, query].filter(Boolean).join('\n'), keep(ARGUMENT_CHARS)),
        output: null,
        error: null,
      };
    }
    // Codex's own tools, named as the agent calls them.
    case 'sleep':
      return builtinCall(phase, 'sleep', duration(item.durationMs));
    case 'imageView':
      return builtinCall(phase, 'view_image', coursePath(item.path));
    // Sub-agents, by what happened to them, as web calls are by their action.
    case 'subAgentActivity':
      // The agent's own calls to wait for, message, or stop a sub-agent show the rest.
      if (item.kind !== 'started') return null;
      return builtinCall(phase, 'started', item.agentPath.split('/').at(-1) ?? '', 'agents');
    case 'collabAgentToolCall': {
      const replies = Object.values(item.agentsStates)
        .map((state) => state?.message)
        .filter(Boolean)
        .join('\n\n');
      return {
        v: 1,
        kind: 'tool',
        status: status(phase, item.status),
        server: 'agents',
        tool: item.tool,
        arguments: clip(item.prompt ?? '', keep(ARGUMENT_CHARS)),
        output: replies ? clip(replies, keep(OUTPUT_CHARS)) : null,
        error: null,
      };
    }
    case 'contextCompaction':
      return { v: 1, kind: 'compaction', status: status(phase, undefined) };
  }
}
