import clsx from 'clsx';
import { Fragment, type ReactNode, useEffect, useId, useState } from 'react';
import { z } from 'zod';

import {
  type Clip,
  PREVIEW_WIDTHS,
  type PreviewViewport,
  type ToolCall,
  normalizeQuestionQid,
} from '@prairielearn/course-agent-types';

import { ImageViewer } from './Attachments.js';
import { ChatDiff, preloadDiffHighlighting } from './ChatDiff.js';

/** Where the sandbox keeps the agent's skills, which staff cannot see. */
const SKILLS_DIR = '/etc/codex/skills/';

/** The agent's own tools for students' results. */
const isCourseData = (call: ToolCall) =>
  call.kind === 'tool' &&
  call.server === null &&
  ['list_course_datasets', 'get_course_data'].includes(call.tool);

/** Reading its skills is how the agent checks how this kind of work is done. */
const usesSkills = (call: ToolCall) => call.kind === 'command' && call.command.includes(SKILLS_DIR);

const InteractionSchema = z.object({
  actions: z
    .array(
      z.object({
        type: z.enum(['click', 'fill', 'select', 'press']),
        target: z.object({ name: z.string().optional() }),
        key: z.string().optional(),
      }),
    )
    .min(1),
});

function browserActions(text: string): Action[] {
  try {
    return InteractionSchema.parse(JSON.parse(text)).actions.map(
      ({ type, target, key }): Action => {
        const name = target.name ? ['“' + target.name + '”'] : null;
        switch (type) {
          case 'fill':
            return {
              verb: type,
              subject: name ?? ['an input'],
              tally: { noun: 'input' },
              showsArguments: true,
            };
          case 'click':
            return {
              verb: type,
              subject: name ?? ['a control'],
              tally: { noun: 'control' },
              showsArguments: true,
            };
          case 'select':
            return {
              verb: type,
              subject: ['an option'],
              tally: { noun: 'option' },
              showsArguments: true,
            };
          case 'press':
            return {
              verb: type,
              subject: [key ?? 'a key'],
              tally: { noun: 'key' },
              showsArguments: true,
            };
        }
      },
    );
  } catch {
    // The arguments may be incomplete while streaming, or clipped in history.
    return [
      {
        verb: 'interact with',
        subject: ['the question'],
        tally: { words: 'the question' },
        showsArguments: true,
      },
    ];
  }
}

const PreviewArgumentsSchema = z.object({ question: z.string().min(1) });

/** Each verb a step can take, as staff read it while the step runs and once it is done. */
const VERBS = {
  read: ['Reading', 'Read'],
  list: ['Listing', 'Listed'],
  search: ['Searching', 'Searched'],
  browse: ['Browsing', 'Browsed'],
  run: ['Running', 'Ran'],
  edit: ['Editing', 'Edited'],
  create: ['Creating', 'Created'],
  delete: ['Deleting', 'Deleted'],
  move: ['Moving', 'Moved'],
  view: ['Viewing', 'Viewed'],
  wait: ['Waiting', 'Waited'],
  call: ['Calling', 'Called'],
  check: ['Checking', 'Checked'],
  preview: ['Previewing', 'Previewed'],
  inspect: ['Inspecting', 'Inspected'],
  capture: ['Capturing', 'Captured'],
  fill: ['Filling', 'Filled'],
  click: ['Clicking', 'Clicked'],
  select: ['Selecting', 'Selected'],
  press: ['Pressing', 'Pressed'],
  'interact with': ['Interacting with', 'Interacted with'],
  'look up': ['Looking up', 'Looked up'],
  summarize: ['Summarizing', 'Summarized'],
} satisfies Record<string, [running: string, done: string]>;

type Verb = keyof typeof VERBS;

/** Codex runs commands through a login shell; the inner script is what the agent wrote. */
function unwrapShell(command: string) {
  const shell = /^(?:\S*\/)?(?:ba|z)?sh -l?c /.exec(command.trim());
  if (!shell) return command;
  // Only a single quoted argument is the whole script; anything after it is not unwrapped.
  const script = command.trim().slice(shell[0].length);
  const single = /^'((?:[^']|'\\'')*)'$/.exec(script);
  if (single) return single[1].replaceAll("'\\''", "'");
  const double = /^"((?:[^"\\]|\\[\s\S])*)"$/.exec(script);
  if (double) return double[1].replaceAll(/\\(["\\$`])/g, '$1');
  return command;
}

function Code({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <code className="text-body bg-body-tertiary rounded px-1" title={title}>
      {children}
    </code>
  );
}

const toolName = (call: Extract<ToolCall, { kind: 'tool' }>) =>
  call.server ? `${call.server}.${call.tool}` : call.tool;

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

type CommandAction = Extract<ToolCall, { kind: 'command' }>['actions'][number];
type KnownAction = Exclude<CommandAction, { type: 'unknown' }>;

/**
 * What Codex found a command to do: reads, lists, and searches, in order. A command with anything
 * else in it is described by its text instead, so this is null.
 */
function knownActions(call: ToolCall) {
  if (call.kind !== 'command' || call.actions.length === 0) return null;
  const { actions } = call;
  return actions.every((action): action is KnownAction => action.type !== 'unknown')
    ? actions
    : null;
}

/** What a step acts on, in words and code: file paths, queries, commands, and tool names. */
type Subject = (string | { code: string; title?: string })[];

/** One thing a step did, such as reading a file. */
interface Action {
  verb: Verb;
  /** What the step's own line names. */
  subject: Subject;
  /**
   * How a summary of several actions puts it: a noun it counts, such as "file" in "Read 3 files",
   * where actions with the same `id` count once; or the same words whatever the count.
   */
  tally: { noun: string; id?: string } | { words: string };
  /** Whether the line says all a tool call's arguments do, so its details need not repeat them. */
  showsArguments?: boolean;
}

/** The narrow chat panel would truncate a full path before its file name. */
const shortPath = (path: string): Subject[number] => ({
  code: path.split('/').slice(-2).join('/'),
  title: path,
});

/** A path Codex reports for the course root names no folder of its own. */
const inFolder = (path: string | null): Subject =>
  path && path !== '.' ? [' in ', shortPath(path)] : [];

/** A page by its address without the scheme, which says nothing staff need. */
const webPage = (url: string): Subject[number] => ({
  code: url.replace(/^https?:\/\//, '').replace(/\/$/, ''),
  title: url,
});

const FILE_VERBS = { add: 'create', delete: 'delete', update: 'edit' } as const;

/**
 * What a call did, built only from its own fields, so new tools need no copy of their own. The
 * step's line and every summary read from this.
 */
function classify(call: ToolCall): Action[] {
  switch (call.kind) {
    case 'command': {
      if (usesSkills(call)) {
        const words = 'PrairieLearn guidance';
        return [{ verb: 'check', subject: [words], tally: { words } }];
      }
      const actions = knownActions(call);
      if (!actions) {
        // A closed step has room for one line; the whole command is in its details.
        const [first, ...rest] = unwrapShell(call.command).trim().split('\n');
        const code = rest.length > 0 ? `${first} …` : first;
        return [
          {
            verb: 'run',
            subject: first ? [{ code, title: first }] : ['a command'],
            tally: { noun: 'command' },
          },
        ];
      }
      return actions.map((action): Action => {
        switch (action.type) {
          case 'read':
            return {
              verb: 'read',
              subject: [shortPath(action.path)],
              tally: { noun: 'file', id: action.path },
            };
          case 'listFiles':
            return {
              verb: 'list',
              subject: ['files', ...inFolder(action.path)],
              tally: { words: 'files' },
            };
          case 'search':
            return {
              verb: 'search',
              subject: action.query
                ? ['for ', { code: action.query }, ...inFolder(action.path)]
                : ['files', ...inFolder(action.path)],
              tally: { words: 'files' },
            };
        }
      });
    }
    case 'fileChange':
      // A patch whose files are not known yet, as when it has just started, still edits files.
      if (call.changes.length + call.omittedChanges === 0) {
        return [{ verb: 'edit', subject: ['files'], tally: { words: 'files' } }];
      }
      return [
        ...call.changes.map((change): Action => ({
          verb: change.movePath ? 'move' : FILE_VERBS[change.change],
          subject: change.movePath
            ? [shortPath(change.path), ' to ', shortPath(change.movePath)]
            : [shortPath(change.path)],
          tally: { noun: 'file', id: change.path },
        })),
        ...Array.from({ length: call.omittedChanges }, (): Action => ({
          verb: 'edit',
          subject: ['a file'],
          tally: { noun: 'file' },
        })),
      ];
    case 'tool':
      if (call.server === 'web') return [webAction(call)];
      if (call.server === null && call.tool === 'sleep') {
        // Its arguments are the duration in milliseconds, which older history left out.
        const ms = Number(call.arguments.text);
        const words = 'a while';
        return [
          {
            verb: 'wait',
            subject: [call.arguments.text && ms >= 0 ? duration(ms) : words],
            tally: { words },
            showsArguments: true,
          },
        ];
      }
      if (call.server === null && call.tool === 'imageView' && call.arguments.text) {
        const path = call.arguments.text;
        return [
          {
            verb: 'view',
            subject: [shortPath(path)],
            tally: { noun: 'image', id: path },
            showsArguments: true,
          },
        ];
      }
      if (isCourseData(call)) {
        const words = 'course data';
        return [{ verb: 'look up', subject: [words], tally: { words } }];
      }
      if (call.server === 'question_browser') {
        if (call.tool === 'interact') return browserActions(call.arguments.text);
        if (call.tool === 'snapshot') {
          return [
            {
              verb: 'inspect',
              subject: ['the question'],
              tally: { words: 'the question' },
              showsArguments: true,
            },
          ];
        }
        if (call.tool === 'screenshot') {
          const all =
            call.screenshots?.length === 3 || /"viewport"\s*:\s*"all"/.test(call.arguments.text);
          return [
            {
              verb: all ? 'check' : 'capture',
              subject: all ? ['question layout at 3 screen sizes'] : ['a screenshot'],
              tally: all ? { words: 'question layout at 3 screen sizes' } : { noun: 'screenshot' },
              showsArguments: true,
            },
          ];
        }
      }
      if (call.server === null && call.tool === 'preview_question') {
        let question: string | undefined;
        try {
          const parsed = PreviewArgumentsSchema.safeParse(JSON.parse(call.arguments.text));
          if (parsed.success) {
            const normalized = normalizeQuestionQid(parsed.data.question);
            question = normalized || parsed.data.question;
          }
        } catch {
          // Arguments are still streaming or malformed.
        }
        return [
          {
            verb: 'preview',
            subject: question ? ['question ', { code: question, title: question }] : ['a question'],
            tally: question ? { noun: 'question', id: question } : { words: 'a question' },
            showsArguments: Boolean(question),
          },
        ];
      }
      return [{ verb: 'call', subject: [{ code: toolName(call) }], tally: { noun: 'tool' } }];
    case 'compaction': {
      const words = 'earlier conversation';
      return [{ verb: 'summarize', subject: [words], tally: { words } }];
    }
  }
}

/**
 * Codex's web tool, read from its arguments: the page's address, if any, and then the search query
 * or the pattern found in the page. Opening a search result by reference, and a call still
 * starting, have neither.
 */
function webAction(call: Extract<ToolCall, { kind: 'tool' }>): Action {
  const { url, query } = webArguments(call.tool, call.arguments.text);
  if (call.tool === 'search' && query) {
    return {
      verb: 'search',
      subject: ['the web for ', { code: query, title: query }],
      tally: { words: 'the web' },
      showsArguments: true,
    };
  }
  if (call.tool === 'openPage' && url) {
    return {
      verb: 'read',
      subject: [webPage(url)],
      tally: { noun: 'web page', id: url },
      showsArguments: true,
    };
  }
  if (call.tool === 'findInPage' && (url || query)) {
    return {
      verb: 'search',
      subject: [
        url ? webPage(url) : 'a page',
        ...(query ? [' for ', { code: query, title: query }] : []),
      ],
      tally: url ? { noun: 'web page', id: url } : { words: 'the web' },
      showsArguments: true,
    };
  }
  return { verb: 'browse', subject: ['the web'], tally: { words: 'the web' } };
}

const WebArgumentsSchema = z.object({ url: z.string().optional(), query: z.string().optional() });

/**
 * A web call's page address and its search query or the pattern it found in the page. Older history
 * has plain text instead: a search's query, or a page's address on a line of its own, then Codex's
 * summary, which repeats the address or reads "'pattern' in address".
 */
function webArguments(tool: string, text: string): { url?: string; query?: string } {
  try {
    const parsed = WebArgumentsSchema.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
  } catch {
    // Older history is not JSON.
  }
  if (tool === 'search') return { query: text };
  const [first = '', ...rest] = text.split('\n');
  const url = /^https?:\/\//.test(first) ? first : undefined;
  const summary = url ? rest.join('\n') : text;
  if (summary === url) return { url };
  const pattern = tool === 'findInPage' ? /^'(.*)'(?: in .*)?$/s.exec(summary)?.[1] : undefined;
  return { url, query: pattern ?? summary };
}

/**
 * Whether a tool call's arguments add to its line: it doesn't say them all, or history kept only
 * part of them.
 */
const argumentsAddDetail = (call: Extract<ToolCall, { kind: 'tool' }>) =>
  call.arguments.omitted > 0 ||
  (call.arguments.text !== '' && !classify(call).every((action) => action.showsArguments));

function duration(ms: number) {
  const [value, unit] = ms < 60_000 ? [ms / 1000, 'second'] : [ms / 60_000, 'minute'];
  const rounded = Math.round(value * 10) / 10;
  return `${rounded} ${unit}${rounded === 1 ? '' : 's'}`;
}

/** One clause of a line, such as "read 3 files". */
interface Clause {
  verb: Verb;
  subject: Subject;
}

/**
 * Actions summed up by verb and what they act on, in the order each first came. A group of one
 * keeps its action, such as a file read in parts.
 */
function tally(actions: Action[]) {
  const groups = new Map<string, { first: Action; ids: Set<string> }>();
  for (const [i, action] of actions.entries()) {
    const { verb, tally } = action;
    const key = `${verb}:${'noun' in tally ? tally.noun : tally.words}`;
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { first: action, ids: new Set() }));
    // Each action without an id is one of its own.
    group.ids.add('noun' in tally && tally.id !== undefined ? tally.id : `#${i}`);
  }
  return [...groups.values()];
}

/** A line that sums up actions, such as "Read 3 files, ran 2 commands". */
const tallyClauses = (actions: Action[]): Clause[] =>
  tally(actions).map(({ first: { verb, tally }, ids }) => ({
    verb,
    subject: ['noun' in tally ? count(ids.size, tally.noun) : tally.words],
  }));

/** A step that did one thing names what it acted on; one that did several sums them up. */
function clausesOf(call: ToolCall): Clause[] {
  const actions = classify(call);
  const groups = tally(actions);
  return groups.length === 1 && groups[0].ids.size === 1
    ? [groups[0].first]
    : tallyClauses(actions);
}

function SubjectLabel({ subject }: { subject: Subject }) {
  return subject.map((part, i) =>
    typeof part === 'string' ? (
      part
    ) : (
      // A step's subject never changes order, so positions identify its parts.
      // oxlint-disable-next-line react/no-array-index-key
      <Code key={i} title={part.title}>
        {part.code}
      </Code>
    ),
  );
}

/** Clauses as a line, each led by the word `wordFor` gives its verb. */
function ClauseLabel({ clauses, wordFor }: { clauses: Clause[]; wordFor: (verb: Verb) => string }) {
  return clauses.map(({ verb, subject }, i) => {
    const word = wordFor(verb);
    return (
      // A line's clauses never change order, so positions identify them.
      // oxlint-disable-next-line react/no-array-index-key
      <Fragment key={i}>
        {i === 0 ? word : `, ${word.toLowerCase()}`} <SubjectLabel subject={subject} />
      </Fragment>
    );
  });
}

function changeMeta(call: ToolCall) {
  if (call.kind !== 'fileChange') return undefined;
  const added = call.changes.reduce((sum, change) => sum + change.added, 0);
  const removed = call.changes.reduce((sum, change) => sum + change.removed, 0);
  return `+${added} −${removed}`;
}

/** A running call in a message that is no longer streaming was cut off. */
function statusOf(call: ToolCall, live: boolean): ToolCall['status'] {
  return call.status === 'running' && !live ? 'interrupted' : call.status;
}

/**
 * A failed edit or tool call means something the agent meant to do did not happen, which its reply
 * may not mention. Commands are left out: one that finds nothing, such as a search, also exits with
 * an error.
 */
const isFailedStep = (call: ToolCall) => call.kind !== 'command' && call.status === 'failed';

/** How a step's line reads, as props for its `Fold`: what it did, is doing, or could not do. */
function stepLine(call: ToolCall, live: boolean, ongoing: boolean) {
  const status = statusOf(call, live);
  const failed = isFailedStep(call);
  const stopped = status === 'interrupted';
  // The latest step of a run still going reads in the present tense, even between steps, so the
  // line does not flash the past tense before the next step starts.
  const inProgress = status === 'running' || (ongoing && !failed && !stopped);
  return {
    label: (
      <ClauseLabel
        clauses={clausesOf(call)}
        // A stopped step reads as what was going on when it stopped, since it may not have finished.
        wordFor={(verb) =>
          failed ? `Could not ${verb}` : VERBS[verb][inProgress || stopped ? 0 : 1]
        }
      />
    ),
    inProgress,
    failed,
    // A failed or stopped edit may not have changed those lines, so its line counts none.
    meta: failed || stopped ? undefined : changeMeta(call),
    notes: stopped ? [{ text: 'stopped' }] : [],
  };
}

/** A line that opens to show more: its label, then a chevron. */
function Fold({
  label,
  inProgress = false,
  failed = false,
  meta,
  notes = [],
  children,
}: {
  label: ReactNode;
  inProgress?: boolean;
  /** Sets the label as an error. */
  failed?: boolean;
  meta?: string;
  /** Said after the label, such as "1 failed" or "stopped". */
  notes?: { text: string; danger?: boolean }[];
  /** What the line opens to show; a line without any does not open. */
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const line = (
    <>
      <span
        className={clsx(
          'text-truncate',
          inProgress && 'course-agent-shimmer',
          failed && 'text-danger',
        )}
      >
        {label}
      </span>
      {/* The spaces separate words in the button's accessible name; flex layout drops them. */}
      {meta && <span className="flex-shrink-0"> {meta}</span>}
      {inProgress && <span className="visually-hidden"> (in progress)</span>}
      {notes.map((note) => (
        <span key={note.text} className={clsx('flex-shrink-0', note.danger && 'text-danger')}>
          {' '}
          · {note.text}
        </span>
      ))}
    </>
  );
  const className = 'd-flex align-items-center gap-1 mw-100 text-start text-body-secondary';
  // Matches the button's font size, so lines that open and lines that don't read alike.
  if (children === undefined) return <div className={clsx('small', className)}>{line}</div>;
  return (
    <>
      <button
        type="button"
        className={clsx(
          'course-agent-fold btn btn-link p-0 border-0 text-decoration-none',
          className,
        )}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        {line}
        <i
          className={clsx(
            'bi small flex-shrink-0',
            expanded ? 'bi-chevron-down' : 'bi-chevron-right',
          )}
          aria-hidden="true"
        />
      </button>
      {expanded && <div id={detailsId}>{children}</div>}
    </>
  );
}

/**
 * What went wrong with a step, for its details. A failed edit or tool call already says so on its
 * line, so this also covers commands, whose errors the line leaves out.
 */
function failureNote(call: ToolCall) {
  if (call.kind === 'command' && call.exitCode !== null && call.exitCode !== 0) {
    // Search tools exit with 1 when nothing matches, which is an answer rather than an error.
    if (call.exitCode === 1 && knownActions(call)?.every((action) => action.type === 'search')) {
      return null;
    }
    return `This command ended with an error (exit code ${call.exitCode}).`;
  }
  if (call.status !== 'failed') return null;
  if (call.kind === 'fileChange') return 'These changes were not made.';
  // A failed tool call shows its own error.
  return call.kind === 'tool' && call.error ? null : 'This step failed.';
}

/** What a step's line opens to show, or nothing when that would only repeat the line. */
function stepDetails(call: ToolCall, uploadsUrl: string) {
  const failure = failureNote(call);
  const details = toolCallDetails(call, uploadsUrl);
  if (!failure && !details) return undefined;
  return (
    <div className="d-flex flex-column gap-1 my-1">
      {failure && <div className="small text-danger">{failure}</div>}
      {details}
    </div>
  );
}

/** One call in the list of steps, which opens to show its command, output, or changes. */
function Step({
  call,
  live,
  ongoing,
  uploadsUrl,
}: {
  uploadsUrl: string;
  call: ToolCall;
  live: boolean;
  ongoing: boolean;
}) {
  return <Fold {...stepLine(call, live, ongoing)}>{stepDetails(call, uploadsUrl)}</Fold>;
}

/**
 * What a run of steps did, by kind and in order, such as "Read 3 files, ran 2 commands". Failed
 * steps did not happen and a step that was cut off may not have finished, so they are left out and
 * noted apart. Null when no step finished but one was cut off, which its own line describes.
 */
function summarize(calls: ToolCall[], live: boolean) {
  const stopped = (call: ToolCall) => statusOf(call, live) === 'interrupted';
  const done = calls.filter((call) => !isFailedStep(call) && !stopped(call));
  if (done.length === 0) {
    return calls.some(stopped) ? null : `Could not finish ${count(calls.length, 'step')}`;
  }
  return (
    <ClauseLabel
      clauses={tallyClauses(done.flatMap(classify))}
      wordFor={(verb) => VERBS[verb][1]}
    />
  );
}

/**
 * Steps the agent took one after another, between the things it wrote. One step is a line of its
 * own; several fold into a line that says what the agent is doing while the run goes on, and then
 * sums up what it did, with each step one click further in.
 */
export function ToolCalls({
  calls,
  uploadsUrl,
  live,
  ongoing,
}: {
  calls: ToolCall[];
  uploadsUrl: string;
  /** Whether the agent is still working on this message; otherwise a running call was cut off. */
  live: boolean;
  /** Whether the agent may add more steps to this run, because nothing follows it yet. */
  ongoing: boolean;
}) {
  const editedPaths = calls
    .flatMap((call) =>
      call.kind === 'fileChange' ? call.changes.map((change) => change.path) : [],
    )
    .join('\n');
  // An edit's changes stay hidden until its line opens. Loading their language's highlighting now
  // means they are colored as soon as they're shown.
  useEffect(() => {
    if (editedPaths === '') return;
    // This starts a download; no data goes to a parent.
    // oxlint-disable-next-line react-you-might-not-need-an-effect/no-pass-data-to-parent
    for (const path of editedPaths.split('\n')) preloadDiffHighlighting(path);
  }, [editedPaths]);
  // One line either way, so a step opened on its own stays open when the next step joins it.
  if (calls.length === 1) {
    return (
      <div>
        <Fold {...stepLine(calls[0], live, ongoing)}>{stepDetails(calls[0], uploadsUrl)}</Fold>
      </div>
    );
  }
  const last = stepLine(calls[calls.length - 1], live, ongoing);
  const failedSteps = calls.filter(isFailedStep).length;
  const notes = [
    // Failed commands are routine and stay in the details; failed edits and tools are not.
    // A summary of steps that all failed says so already.
    ...(failedSteps > 0 && failedSteps < calls.length
      ? [{ text: `${count(failedSteps, 'step')} failed`, danger: true }]
      : []),
    // A turn cut short is worth saying.
    ...(calls.some((call) => statusOf(call, live) === 'interrupted') ? [{ text: 'stopped' }] : []),
  ];
  return (
    <div>
      <Fold
        label={(ongoing ? null : summarize(calls, live)) ?? last.label}
        inProgress={ongoing && last.inProgress}
        failed={ongoing && last.failed}
        notes={ongoing ? [] : notes}
      >
        <ul className="list-unstyled border rounded-3 mt-1 mb-0">
          {calls.map((call, i) => (
            // Calls only ever append to a streaming message, so their positions identify them.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={i} className="course-agent-step px-2 py-1">
              <Step
                call={call}
                uploadsUrl={uploadsUrl}
                live={live}
                // The latest step reads as the line above it does, so the two never disagree.
                ongoing={ongoing && i === calls.length - 1}
              />
            </li>
          ))}
        </ul>
      </Fold>
    </div>
  );
}

function ScreenshotGallery({
  shots,
  uploadsUrl,
}: {
  shots: { id: string; viewport: PreviewViewport }[];
  uploadsUrl: string;
}) {
  const [image, setImage] = useState<{ url: string; filename: string } | null>(null);
  return (
    <div className="d-flex gap-2">
      {shots.map(({ id, viewport }) => {
        const url = `${uploadsUrl}/${id}`;
        const label = `${viewport} · ${PREVIEW_WIDTHS[viewport]} px`;
        return (
          <button
            key={id}
            type="button"
            className="btn btn-light border p-1 flex-fill small"
            style={{ minWidth: 0, flexBasis: 0 }}
            onClick={() => setImage({ url, filename: `question-${viewport}.jpg` })}
          >
            <img className="w-100 object-fit-contain" height="96" src={url} alt="" />
            <span className="small">{label}</span>
          </button>
        );
      })}
      <ImageViewer image={image} show={image !== null} onHide={() => setImage(null)} />
    </div>
  );
}

function toolCallDetails(call: ToolCall, uploadsUrl: string) {
  switch (call.kind) {
    case 'command':
      return (
        <Output label="Command output" clip={call.output}>
          <span className="text-body-secondary">$ </span>
          {unwrapShell(call.command)}
          {'\n'}
          {call.output ? (
            call.output.text
          ) : (
            <span className="text-body-secondary">(no output)</span>
          )}
        </Output>
      );
    case 'fileChange':
      return (
        <>
          {call.changes.map((change, i) => (
            // A patch can list the same path more than once.
            // oxlint-disable-next-line react/no-array-index-key
            <div key={i}>
              <div className="small">
                <Code>{change.movePath ? `${change.path} → ${change.movePath}` : change.path}</Code>{' '}
                <span className="text-body-secondary">
                  +{change.added} −{change.removed}
                </span>
              </div>
              <ChatDiff
                text={change.diff.text}
                path={change.path}
                change={FILE_CHANGES[change.change]}
              />
              <ClipNote clip={change.diff} />
            </div>
          ))}
          {call.omittedChanges > 0 && (
            <div className="small text-body-secondary">
              {call.omittedChanges} more {call.omittedChanges === 1 ? 'file' : 'files'} not shown
            </div>
          )}
        </>
      );
    case 'tool': {
      if (
        call.server === 'question_browser' &&
        call.tool === 'screenshot' &&
        call.screenshots?.length
      ) {
        return <ScreenshotGallery shots={call.screenshots} uploadsUrl={uploadsUrl} />;
      }
      if (
        call.server === 'question_browser' &&
        call.tool === 'interact' &&
        call.status === 'completed'
      ) {
        const actions = browserActions(call.arguments.text);
        if (actions.length < 2) return null;
        return (
          <ol className="small mb-0">
            {actions.map((action, i) => (
              // oxlint-disable-next-line react/no-array-index-key
              <li key={i}>
                <ClauseLabel clauses={[action]} wordFor={(verb) => VERBS[verb][1]} />
              </li>
            ))}
          </ol>
        );
      }
      const args = argumentsAddDetail(call);
      if (!args && !call.output && !call.error) return null;
      return (
        <>
          {args &&
            (call.arguments.text ? (
              <Output label="Arguments" clip={call.arguments}>
                {call.arguments.text}
              </Output>
            ) : (
              <ClipNote clip={call.arguments} />
            ))}
          {call.output && (
            <Output label="Result" clip={call.output}>
              {call.output.text}
            </Output>
          )}
          {call.error && <div className="small text-danger">{call.error}</div>}
        </>
      );
    }
    case 'compaction':
      return (
        <div className="small text-body-secondary">
          The conversation got long, so earlier messages were summarized to make room. Scout may not
          remember every detail from before this point.
        </div>
      );
  }
}

const FILE_CHANGES = { add: 'added', delete: 'deleted', update: 'modified' } as const;

/** A scrollable, keyboard-focusable block of text, noting what history did not keep. */
function Output({
  label,
  clip,
  children,
}: {
  label: string;
  clip: Clip | null;
  children: ReactNode;
}) {
  return (
    <div>
      <pre
        className="bg-body-tertiary border rounded p-2 mb-0 small overflow-auto"
        style={{ maxHeight: '20rem', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
        // Scrollable regions must be reachable by keyboard.
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label={label}
      >
        {children}
      </pre>
      <ClipNote clip={clip} />
    </div>
  );
}

function ClipNote({ clip }: { clip: Clip | null }) {
  if (!clip || clip.omitted === 0) return null;
  return (
    <div className="small text-body-secondary">
      {clip.text
        ? `${clip.omitted.toLocaleString()} characters not shown`
        : `Not kept in this conversation (${clip.omitted.toLocaleString()} characters)`}
    </div>
  );
}
