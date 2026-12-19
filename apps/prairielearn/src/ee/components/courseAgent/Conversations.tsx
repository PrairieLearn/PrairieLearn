import { useAgentChat } from '@cloudflare/ai-chat/react';
import { MessageType, type OutgoingMessage } from '@cloudflare/ai-chat/types';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAgent } from 'agents/react';
import { type UIMessage } from 'ai';
import clsx from 'clsx';
import {
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type SetStateAction,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Alert, Button, Dropdown, Form, Spinner } from 'react-bootstrap';
import type { UrlTransform } from 'react-markdown';

import {
  type ConversationState,
  type InputRequestPart,
  InputRequestPartSchema,
  MAX_STEER_CHARS,
  type ReviewPart,
  ReviewPartSchema,
  SteerPartSchema,
  type ToolCall,
  ToolCallSchema,
  steerTag,
} from '@prairielearn/course-agent-types';
import { formatInterval } from '@prairielearn/formatter';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';
import { OverlayTrigger, useStickToBottom } from '@prairielearn/ui';

import type { StaffCourseAgentConversation } from '../../../lib/client/safe-db-types.js';
import type { EnumCourseAgentApprovalMode } from '../../../lib/db-types.js';
import { useTRPC } from '../../../trpc/course/context.js';
import type { CourseAgentError } from '../../../trpc/course/course-agent.js';
import { TextPart } from '../ai/ChatParts.js';

import { ApprovalModePicker } from './ApprovalModePicker.js';
import {
  type DraftAttachment,
  DraftAttachmentList,
  FileDropArea,
  SentAttachments,
  hasInvalidAttachment,
  revokePreviews,
  uploadDraftAttachments,
  useDraftAttachments,
} from './Attachments.js';
import { BlockedNotice } from './BlockedNotice.js';
import { ChatCodeBlock } from './ChatDiff.js';
import { ConversationStats } from './ConversationStats.js';
import { CourseAgentHeader } from './CourseAgentHeader.js';
import { InputRequestCard } from './InputRequestCard.js';
import { NavigationCard, ReloadCard, isReloadPart, navigationOf } from './Navigation.js';
import { PlanChecklist, planOf } from './Plan.js';
import { ReviewCard } from './ReviewCard.js';
import { ScoutIcon } from './ScoutIcon.js';
import { ToolCalls } from './ToolCalls.js';
import { UserMessage } from './UserMessage.js';
import { courseFileLinkTransform } from './courseFileLinks.js';
import { currentPageLocation } from './pageLocation.js';

const NEW_CONVERSATION = 'new';

type DraftCache = Map<string, { text: string; attachments: DraftAttachment[] }>;

/** The conversation picker plus the selected conversation's chat. */
export function Conversations({
  courseId,
  courseShortName,
  authnUserId,
  chatCsrfToken,
  active,
  showConversationStats,
  onClose,
}: {
  courseId: string;
  courseShortName: string | null;
  authnUserId: string;
  chatCsrfToken: string;
  active: boolean;
  showConversationStats: boolean;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const conversations = useQuery(
    trpc.courseAgent.list.queryOptions(undefined, { enabled: active }),
  );
  const listError = getAppError<CourseAgentError['List']>(conversations.error);
  if (!conversations.data) {
    return (
      <div className="d-flex flex-column flex-grow-1 overflow-hidden">
        <CourseAgentHeader onClose={onClose} />
        {conversations.isPending || conversations.isFetching ? (
          <Loading />
        ) : (
          <div className="m-3">
            <AppErrorAlert error={listError} render={{ UNKNOWN: ({ message }) => message }} />
            <Button variant="outline-primary" onClick={() => void conversations.refetch()}>
              Retry
            </Button>
          </div>
        )}
      </div>
    );
  }
  return (
    <ConversationPicker
      conversations={conversations.data}
      listError={conversations.isError ? listError : null}
      courseId={courseId}
      courseShortName={courseShortName}
      authnUserId={authnUserId}
      chatCsrfToken={chatCsrfToken}
      active={active}
      showConversationStats={showConversationStats}
      onClose={onClose}
    />
  );
}

function ConversationPicker({
  conversations,
  listError,
  showConversationStats,
  courseId,
  courseShortName,
  authnUserId,
  chatCsrfToken,
  active,
  onClose,
}: {
  conversations: StaffCourseAgentConversation[];
  listError: ReturnType<typeof getAppError<CourseAgentError['List']>>;
  courseId: string;
  courseShortName: string | null;
  authnUserId: string;
  chatCsrfToken: string;
  active: boolean;
  showConversationStats: boolean;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const storageKey = `course-agent:${authnUserId}:${courseId}:conversation`;
  const [pickedId, setPickedId] = useState(() => {
    const storedId = typeof window === 'undefined' ? null : sessionStorage.getItem(storageKey);
    if (
      storedId !== null &&
      (storedId === NEW_CONVERSATION || conversations.some((c) => c.id === storedId))
    ) {
      return storedId;
    }
    return conversations[0]?.id ?? NEW_CONVERSATION;
  });
  // Remember the default selection too, so another tab's new chats don't change this tab's choice.
  useEffect(() => {
    sessionStorage.setItem(storageKey, pickedId);
  }, [pickedId, storageKey]);

  const selectedId = pickedId === NEW_CONVERSATION ? null : pickedId;
  const selectedConversation = conversations.find((conversation) => conversation.id === selectedId);

  const [draftCache] = useState<DraftCache>(() => new Map());
  const [draft, setDraft] = useState('');
  const starter = useStarterPrompt(setDraft);
  // The mode a new conversation starts in: the one this user last chose in this course.
  const defaultApprovalModeKey = trpc.courseAgent.defaultApprovalMode.queryKey();
  const newApprovalMode =
    useQuery(trpc.courseAgent.defaultApprovalMode.queryOptions()).data ?? 'approval_required';
  const rememberApprovalMode = (mode: EnumCourseAgentApprovalMode) =>
    queryClient.setQueryData(defaultApprovalModeKey, mode);
  const saveDefaultApprovalMode = useMutation({
    ...trpc.courseAgent.setApprovalMode.mutationOptions(),
    onError: () => void queryClient.invalidateQueries({ queryKey: defaultApprovalModeKey }),
  });
  const drafts = useDraftAttachments();
  // A new conversation's first message uploads its attachments once the conversation exists.
  const [initialAttachments, setInitialAttachments] = useState<DraftAttachment[]>([]);
  const create = useMutation({
    ...trpc.courseAgent.create.mutationOptions(),
    onSuccess: (conversation) => {
      queryClient.setQueryData(trpc.courseAgent.list.queryKey(), (current) => [
        conversation,
        ...(current ?? []),
      ]);
      setPickedId(conversation.id);
      // The new conversation's chat now owns the attachments and their previews.
      drafts.setAttachments([]);
      void queryClient.invalidateQueries({ queryKey: trpc.courseAgent.list.queryKey() });
    },
    onError: (_error, { text }) => setDraft(text),
  });

  const submitNew = (event?: SyntheticEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if ((!text && drafts.attachments.length === 0) || create.isPending) return;
    setInitialAttachments(drafts.attachments);
    create.mutate({
      text,
      filenames: text ? [] : drafts.attachments.map(({ file }) => file.name),
      approvalMode: newApprovalMode,
    });
    setDraft('');
  };

  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyTooltipShown, setHistoryTooltipShown] = useState(false);
  const historyToggleRef = useRef<HTMLButtonElement>(null);

  const headerActions = (
    <>
      <Dropdown
        align="end"
        show={historyOpen}
        onToggle={(nextShow) => {
          setHistoryOpen(nextShow);
          if (nextShow) setHistoryTooltipShown(false);
        }}
      >
        <OverlayTrigger
          placement="bottom"
          show={historyTooltipShown}
          tooltip={{ body: 'Chat history', props: { id: 'scout-chat-history-tooltip' } }}
          // Skip programmatic focus returning to the toggle after selecting a conversation with a mouse.
          onToggle={(nextShow) => {
            const toggleElement = historyToggleRef.current;
            setHistoryTooltipShown(
              nextShow &&
                !historyOpen &&
                toggleElement !== null &&
                (toggleElement.matches(':hover') || toggleElement.matches(':focus-visible')),
            );
          }}
        >
          <Dropdown.Toggle
            ref={historyToggleRef}
            variant="ghost"
            size="sm"
            className="course-agent-icon-button course-agent-history-toggle text-body-secondary"
            aria-label="Chat history"
            disabled={create.isPending}
          >
            <i className="bi bi-clock-history" aria-hidden="true" />
          </Dropdown.Toggle>
        </OverlayTrigger>
        <Dropdown.Menu
          className="overflow-y-auto"
          style={{
            width: 'min(18rem, calc(var(--course-agent-width, 100vw) - 2rem))',
            maxHeight: '50cqh',
          }}
        >
          <Dropdown.Header>Chat history</Dropdown.Header>
          {conversations.length === 0 ? (
            <Dropdown.ItemText className="small text-body-secondary">
              No conversations yet
            </Dropdown.ItemText>
          ) : (
            conversations.map((conversation) => {
              const isSelected = conversation.id === selectedId;
              return (
                <Dropdown.Item
                  key={conversation.id}
                  as="button"
                  type="button"
                  active={isSelected}
                  className="d-flex align-items-center justify-content-between gap-2"
                  onClick={() => setPickedId(conversation.id)}
                >
                  <span className="text-wrap text-break">{conversation.title}</span>
                  {isSelected && <i className="bi bi-check2 flex-shrink-0" aria-hidden="true" />}
                </Dropdown.Item>
              );
            })
          )}
        </Dropdown.Menu>
      </Dropdown>
      <OverlayTrigger
        placement="bottom"
        tooltip={{ body: 'New conversation', props: { id: 'new-course-agent-conversation' } }}
      >
        <Button
          variant="outline-secondary"
          size="sm"
          className="course-agent-icon-button"
          aria-label="New conversation"
          disabled={create.isPending || !selectedId}
          onClick={() => setPickedId(NEW_CONVERSATION)}
        >
          <i className="bi bi-plus-lg" aria-hidden="true" />
        </Button>
      </OverlayTrigger>
    </>
  );

  const createError = getAppError<CourseAgentError['Create']>(create.error);
  return (
    <div className="course-agent-conversations d-flex flex-column flex-grow-1 overflow-hidden">
      <CourseAgentHeader
        title={selectedConversation?.title}
        actions={headerActions}
        onClose={onClose}
      />
      {listError && (
        <AppErrorAlert
          className="m-3"
          error={listError}
          render={{ UNKNOWN: ({ message }) => message }}
        />
      )}
      {selectedId && active ? (
        <Chat
          key={selectedId}
          draftCache={draftCache}
          courseId={courseId}
          courseShortName={courseShortName}
          conversationId={selectedId}
          showConversationStats={showConversationStats}
          chatCsrfToken={chatCsrfToken}
          initialMessage={
            create.data?.id === selectedId && create.variables
              ? { text: create.variables.text, attachments: initialAttachments }
              : undefined
          }
          initialApprovalMode={
            create.data?.id === selectedId ? create.variables?.approvalMode : undefined
          }
          onApprovalModeChosen={rememberApprovalMode}
          onInitialMessageSent={create.reset}
        />
      ) : active ? (
        <FileDropArea enabled={!create.isPending} onDrop={drafts.add}>
          <div
            className="flex-grow-1 overflow-auto px-3 d-flex flex-column"
            style={{ minHeight: 0 }}
          >
            {create.isPending ? (
              <div className="d-flex flex-column gap-3 py-3">
                {create.variables.text && <UserMessage text={create.variables.text} entering />}
                <PendingStatus label="Starting sandbox…" />
              </div>
            ) : (
              <EmptyConversation courseShortName={courseShortName} onStart={starter.start} />
            )}
            {create.isError && (
              <AppErrorAlert error={createError} render={{ UNKNOWN: ({ message }) => message }} />
            )}
          </div>
          <Composer
            ref={starter.composerRef}
            draft={draft}
            disabled={create.isPending}
            pending={create.isPending}
            attachments={drafts.attachments}
            approvalMode={newApprovalMode}
            onApprovalModeChange={(mode) => {
              rememberApprovalMode(mode);
              saveDefaultApprovalMode.mutate({ approvalMode: mode });
            }}
            onAttach={drafts.add}
            onRemoveAttachment={drafts.remove}
            onDraftChange={setDraft}
            onSubmit={submitNew}
          />
        </FileDropArea>
      ) : null}
    </div>
  );
}

/** Requests staff can send as they are, for those who are not sure what to ask. */
const STARTER_PROMPTS = [
  { icon: 'bi-pencil-square', label: 'Write a new question', text: 'Help me write a new question' },
  {
    icon: 'bi-file-earmark-pdf',
    label: 'Turn a PDF into an assessment',
    text: 'Turn a PDF into a PrairieLearn assessment',
  },
  {
    icon: 'bi-bar-chart',
    label: 'Analyze my last exam',
    text: 'Find questions students struggled with on my last exam',
  },
  {
    icon: 'bi-calendar-plus',
    label: 'Set up next semester',
    text: 'Set up next semester from my current course instance',
  },
];

/**
 * A starter fills the message box instead of sending, so staff can change it first. Focus and a
 * brief pulse show where it went.
 */
function useStarterPrompt(setDraft: Dispatch<SetStateAction<string>>) {
  const composerRef = useRef<HTMLDivElement>(null);
  const start = (text: string) => {
    setDraft((current) => (current ? `${current}\n${text}` : text));
    const composer = composerRef.current;
    composer?.querySelector('textarea')?.focus({ preventScroll: true });
    if (window.matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) {
      composer?.animate([{}, { transform: 'scale(1.02)' }, {}], {
        duration: 400,
        easing: 'ease-out',
      });
    }
  };
  return { composerRef, start };
}

function EmptyConversation({
  courseShortName,
  onStart,
}: {
  courseShortName: string | null;
  onStart: (text: string) => void;
}) {
  return (
    <div className="course-agent-welcome my-auto">
      <div className="course-agent-intro">
        <div className="course-agent-mark rounded-4 border bg-body-tertiary" aria-hidden="true">
          <ScoutIcon size={34} />
        </div>
        <div>
          <h3 className="h5 mb-1">What can I help with?</h3>
          <p className="small text-body-secondary mb-0">
            Ask Scout anything about {courseShortName?.trim() || 'your course'}.
          </p>
        </div>
      </div>
      <div className="course-agent-starters">
        {STARTER_PROMPTS.map(({ icon, label, text }) => (
          <Button
            key={text}
            variant="ghost"
            className="course-agent-starter border rounded-3 d-flex gap-2 text-start"
            onClick={() => onStart(text)}
          >
            <span
              className="course-agent-starter-icon flex-shrink-0 rounded-2 bg-primary-subtle text-primary d-flex align-items-center justify-content-center"
              aria-hidden="true"
            >
              <i className={clsx('bi', icon)} />
            </span>
            <span className="course-agent-starter-text">{text}</span>
            <span className="course-agent-starter-label">{label}</span>
          </Button>
        ))}
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="d-flex flex-grow-1 justify-content-center align-items-center">
      <Spinner animation="border" size="sm" role="status">
        <span className="visually-hidden">Loading</span>
      </Spinner>
    </div>
  );
}

/** The last part of the agent's message that the chat shows, if the agent wrote last. */
function lastShownPart(message: UIMessage | undefined) {
  if (message?.role !== 'assistant') return undefined;
  return [...message.parts]
    .reverse()
    .find(
      (part) =>
        part.type !== 'reasoning' &&
        part.type !== 'step-start' &&
        !(part.type === 'text' && part.text.trim() === ''),
    );
}

function PendingStatus({ label }: { label: string }) {
  return (
    <div className="small text-body-secondary" role="status">
      <span className="course-agent-shimmer">{label}</span>
    </div>
  );
}

/**
 * That the agent is working and for how long, for as long as it works. It stays mounted for the turn
 * so screen readers announce it once; only the visible line steps aside while the agent writes.
 */
function ActivityStatus({
  workingSince,
  startingSandbox,
  writing,
}: {
  /**
   * When the agent service says the turn started; null if it does not say, as an older service
   * does not, and undefined until its state arrives.
   */
  workingSince: string | null | undefined;
  startingSandbox: boolean;
  /** The agent's text is streaming in, which shows it at work, as in Codex. */
  writing: boolean;
}) {
  const [shown, setShown] = useState(!writing);
  if (writing && shown) setShown(false);
  // Shows the line a second after the agent stops writing. Its turn often ends, or its next text
  // starts, a fraction of a second later, and the line would flash.
  useEffect(() => {
    if (writing || shown) return;
    const timeout = setTimeout(() => setShown(true), 1000);
    return () => clearTimeout(timeout);
  }, [writing, shown]);
  // A service that does not report the turn's start gets the time from when this line appeared.
  const [mountedAt] = useState(() => Date.now());
  const startedAt = workingSince ? Date.parse(workingSince) : mountedAt;
  const [now, setNow] = useState(() => Date.now());
  // Advances the elapsed time once a second.
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);
  return (
    <div className={clsx('small text-body-secondary', !shown && 'visually-hidden')} role="status">
      {/* The time changes every second, too often to announce. */}
      <span className="visually-hidden">
        {startingSandbox ? 'Starting sandbox…' : 'Scout is working…'}
      </span>
      <span className="d-flex gap-2" aria-hidden="true">
        <span className="course-agent-shimmer">
          {startingSandbox ? 'Starting sandbox' : 'Working'}…
        </span>
        {workingSince !== undefined && (
          <span className="course-agent-status-time flex-shrink-0">
            {/* A browser clock behind the service's would otherwise count from below zero. */}
            {formatInterval(Math.max(0, now - startedAt))}
          </span>
        )}
      </span>
    </div>
  );
}

function Chat({
  draftCache,
  courseId,
  courseShortName,
  conversationId,
  chatCsrfToken,
  initialMessage,
  initialApprovalMode,
  onInitialMessageSent,
  showConversationStats,
  onApprovalModeChosen,
}: {
  draftCache: DraftCache;
  courseId: string;
  courseShortName: string | null;
  conversationId: string;
  showConversationStats: boolean;
  chatCsrfToken: string;
  initialMessage: { text: string; attachments: DraftAttachment[] } | undefined;
  initialApprovalMode: EnumCourseAgentApprovalMode | undefined;
  /** The instructor chose a mode, which their next new conversation starts in. */
  onApprovalModeChosen: (mode: EnumCourseAgentApprovalMode) => void;
  onInitialMessageSent: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const setTitle = useMutation({
    ...trpc.courseAgent.setTitle.mutationOptions(),
    onSuccess: async (updated) => {
      // A list fetch that started before the save would otherwise restore the old title.
      await queryClient.cancelQueries({ queryKey: trpc.courseAgent.list.queryKey() });
      queryClient.setQueryData(trpc.courseAgent.list.queryKey(), (current) =>
        current?.map((conversation) =>
          conversation.id === updated.id ? { ...conversation, title: updated.title } : conversation,
        ),
      );
    },
    // The next state update retries the save.
    onError: () => {
      savingTitleRef.current = null;
    },
  });
  // State updates repeat while a save is in flight, so save each generated title once.
  const savingTitleRef = useRef<string | null>(null);
  const [historyReady, setHistoryReady] = useState(false);
  const [lifecycle, setLifecycle] = useState<ConversationState | null>(null);
  // The agent service holds the conversation's mode; keep the last known one across reconnects.
  const [knownApprovalMode, setKnownApprovalMode] = useState<EnumCourseAgentApprovalMode | null>(
    initialApprovalMode ?? null,
  );
  const saveApprovalMode = useMutation({
    ...trpc.courseAgent.setApprovalMode.mutationOptions(),
    // Saves run one at a time, so the last choice is the one the conversation keeps.
    scope: { id: `course-agent-approval-mode:${conversationId}` },
    // This is an option of the mutation rather than of `mutate()`, so switching conversations
    // still refreshes the default if a save fails.
    onError: () => {
      void queryClient.invalidateQueries({
        queryKey: trpc.courseAgent.defaultApprovalMode.queryKey(),
      });
    },
  });
  const saveApprovalModeError = getAppError<CourseAgentError['SetApprovalMode']>(
    saveApprovalMode.error,
  );
  const approvalMode = saveApprovalMode.isPending
    ? saveApprovalMode.variables.approvalMode
    : knownApprovalMode;
  const changeApprovalMode = (mode: EnumCourseAgentApprovalMode) => {
    onApprovalModeChosen(mode);
    saveApprovalMode.mutate(
      { conversationId, approvalMode: mode },
      { onSuccess: () => setKnownApprovalMode(mode) },
    );
  };
  const [connectionFailed, setConnectionFailed] = useState(false);
  // Chat remounts per conversation, so this is the message that created it.
  const [initialText, setInitialText] = useState(initialMessage?.text);
  // Bridges sending to an offline sandbox and the server reporting that it is starting.
  const [awaitingStart, setAwaitingStart] = useState(initialMessage !== undefined);
  // Messages from this position on arrived while the chat was open, and ease in. A conversation's
  // first message rose into view before this chat existed, so only the reply to it eases in.
  const [enteringFrom, setEnteringFrom] = useState(initialMessage ? 1 : Infinity);
  // Text that first shows after history has rendered arrived while the chat was open, including
  // a reply that continues a message loaded with history, such as one to an approved review.
  const [historyRendered, setHistoryRendered] = useState(false);
  const agent = useAgent<ConversationState>({
    agent: 'Conversation',
    basePath: `pl/course/${courseId}/course_agent/conversations/${conversationId}`,
    query: { csrfToken: chatCsrfToken },
    onStateUpdate: (state) => {
      setLifecycle(state);
      setKnownApprovalMode(state.approvalMode);
      if (state.status !== 'offline') setAwaitingStart(false);
      // The agent service generates the title; the owner's browser saves it to the list.
      const savedTitle = queryClient
        .getQueryData(trpc.courseAgent.list.queryKey())
        ?.find((conversation) => conversation.id === conversationId)?.title;
      if (state.title && state.title !== savedTitle && state.title !== savingTitleRef.current) {
        savingTitleRef.current = state.title;
        setTitle.mutate({ conversationId, title: state.title });
      }
    },
    onOpen: () => setConnectionFailed(false),
    onError: () => setConnectionFailed(true),
    onClose: () => {
      setHistoryReady(false);
      setLifecycle(null);
      setConnectionFailed(true);
      // A send may have been lost with the socket, so let the reconnect's lifecycle decide.
      setAwaitingStart(false);
    },
    onMessage: (event) => {
      const message = JSON.parse(event.data) as OutgoingMessage;
      if (message.type !== MessageType.CF_AGENT_CHAT_MESSAGES) return;
      setHistoryReady(true);
      // After the render that shows history, so its own text is already in place and does not fade.
      setTimeout(() => setHistoryRendered(true));
    },
  });
  const {
    messages,
    sendMessage,
    status,
    stop,
    isServerStreaming,
    isRecovering,
    error,
    connectionError,
  } = useAgentChat({
    agent,
    throttle: 100,
    getInitialMessages: null,
  });
  const resume = useMutation(
    trpc.courseAgent.resume.mutationOptions({
      // Resume asks PrairieLearn about the usage limits, which may have changed since they loaded.
      // Cancel an in-flight initial fetch so TanStack Query does not reuse pre-Resume data.
      onSettled: () => {
        const queryKey = trpc.courseAgent.limits.queryKey();
        void queryClient
          .cancelQueries({ queryKey })
          .then(() => queryClient.invalidateQueries({ queryKey }));
      },
    }),
  );
  const resumeError = getAppError<CourseAgentError['Resume']>(resume.error);
  const pendingReview = lifecycle?.reviewId != null;
  const agentIdle = lifecycle?.status === 'offline' || lifecycle?.status === 'waiting_for_user';
  // A result the agent has not received, for example after Stop, goes with the next message.
  const readyToSend = (!pendingReview || lifecycle.reviewWaitsForMessage) && agentIdle;
  const savedDraft = draftCache.get(conversationId);
  const [draft, setDraft] = useState(savedDraft?.text ?? '');
  const starter = useStarterPrompt(setDraft);
  const drafts = useDraftAttachments(initialMessage?.attachments ?? savedDraft?.attachments);
  const [sending, setSending] = useState(false);
  const reviewInput = lifecycle?.reviewId
    ? { conversationId, reviewId: lifecycle.reviewId }
    : skipToken;
  const review = useQuery({
    ...trpc.courseAgent.getReview.queryOptions(reviewInput),
    retry: false,
  });
  // A message sent while a review awaits a decision denies it, and the agent receives the denial
  // with the message. A denial by message the agent has not received can be sent again.
  const replyDenies =
    pendingReview &&
    agentIdle &&
    (review.data?.status === 'pending' ||
      (review.data?.status === 'decided' &&
        review.data.result?.decision === 'denied' &&
        review.data.result.viaMessage === true));
  const deny = useMutation({
    ...trpc.courseAgent.postReviewDecision.mutationOptions(),
    retry: false,
    // On a conflict the draft stays, and the review shows the decision that won.
    // Not awaited: the message is sent once the denial is delivered, not after the refetch.
    onSettled: (_, __, { conversationId, reviewId }) => {
      void queryClient.invalidateQueries({
        queryKey: trpc.courseAgent.getReview.queryKey({ conversationId, reviewId }),
      });
    },
  });
  const denyError = getAppError<CourseAgentError['PostReviewDecision']>(deny.error);
  // An automatic approval shows as in progress until the review is fetched again, since the card
  // would otherwise show the decision buttons from its earlier fetch.
  const [autoApprovingReviewId, setAutoApprovingReviewId] = useState<string | null>(null);
  if (lifecycle?.reviewAutoApproving && lifecycle.reviewId !== autoApprovingReviewId) {
    setAutoApprovingReviewId(lifecycle.reviewId);
  }
  const answeredReviewId = lifecycle?.reviewAutoApproving ? null : autoApprovingReviewId;
  // The agent service records the decision before clearing reviewAutoApproving, so refetch then. A
  // first fetch still in flight started before the decision, and invalidating alone would reuse it.
  useEffect(() => {
    if (!answeredReviewId) return;
    const queryKey = trpc.courseAgent.getReview.queryKey({
      conversationId,
      reviewId: answeredReviewId,
    });
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }))
      .finally(() =>
        setAutoApprovingReviewId((current) => (current === answeredReviewId ? null : current)),
      );
  }, [answeredReviewId, conversationId, queryClient, trpc]);
  const canStop = lifecycle?.status === 'starting' || lifecycle?.status === 'waiting_for_agent';
  // A message sent while the agent works joins the turn that is running, so it is not sent as a
  // chat message, which would start a turn of its own. It waits here until the agent reads it.
  const [steering, setSteering] = useState(false);
  const [steerFailed, setSteerFailed] = useState(false);
  const [sentSteers, setSentSteers] = useState<{ id: string; text: string }[]>([]);

  const saveDraft = useEffectEvent(() => {
    if (sending || steering || initialMessage || (!draft && !drafts.attachments.length)) {
      draftCache.delete(conversationId);
    } else {
      draftCache.set(conversationId, { text: draft, attachments: drafts.attachments });
    }
  });
  // Closing Scout or switching threads unmounts Chat to disconnect its socket.
  // Save the last unsent draft only on unmount, for the lifetime of this page.
  useEffect(() => () => saveDraft(), []);

  // Wait for initial history before allowing messages to be sent.
  const connected = agent.readyState === 1 && historyReady;

  const uploadsUrl = `/pl/course/${courseId}/course_agent/conversations/${conversationId}/uploads`;
  const { setStatus, setAttachments } = drafts;
  const { reset: resetDeny, mutateAsync: denyAsync } = deny;
  const offline = lifecycle?.status === 'offline';
  /**
   * Upload the attachments, deny the review if the message replies to one, then send. A failed
   * upload or a refused denial keeps the draft for another try.
   */
  const send = useCallback(
    async (text: string, attachments: DraftAttachment[], deniedReviewId?: string) => {
      setSending(true);
      const files = await uploadDraftAttachments(attachments, {
        url: uploadsUrl,
        csrfToken: chatCsrfToken,
        setStatus,
      });
      // Denying only after the uploads succeed means a failed upload can't leave the review denied
      // without its message. PrairieLearn has delivered the denial when this resolves, so the
      // message's turn follows it. On a conflict the review shows the decision that won.
      const denied =
        files && deniedReviewId
          ? await denyAsync({
              conversationId,
              reviewId: deniedReviewId,
              decision: 'denied',
              viaMessage: true,
            }).then(
              () => true,
              () => false,
            )
          : true;
      setSending(false);
      if (!files || !denied) return false;
      if (offline) setAwaitingStart(true);
      // A refused denial's error no longer applies once the message goes out normally.
      resetDeny();
      void sendMessage({ text, files, metadata: { location: currentPageLocation() } });
      // An answer chosen on an input request leaves the composer's attachments alone.
      if (attachments.length > 0) {
        revokePreviews(attachments);
        setAttachments([]);
      }
      return true;
    },
    [
      uploadsUrl,
      chatCsrfToken,
      conversationId,
      setStatus,
      setAttachments,
      resetDeny,
      denyAsync,
      sendMessage,
      offline,
    ],
  );

  const initialMessageSentRef = useRef(false);
  // A newly created conversation must receive history before its first prompt is handed to the SDK.
  useEffect(() => {
    if (!connected || !readyToSend || !initialMessage || initialMessageSentRef.current) return;
    initialMessageSentRef.current = true;
    const { text, attachments } = initialMessage;
    void send(text, attachments).then((sent) => {
      if (sent) return;
      // The first message was shown as sent, so return it to the composer for another try.
      setInitialText(undefined);
      setAwaitingStart(false);
      setDraft(text);
    });
    onInitialMessageSent();
  }, [connected, readyToSend, initialMessage, onInitialMessageSent, send]);

  const responseActive =
    status === 'submitted' || status === 'streaming' || isServerStreaming || isRecovering;
  // A dropped connection does not stop the turn, so its steps still read as running meanwhile.
  const turnActive = responseActive || lifecycle?.status === 'waiting_for_agent';
  const working = turnActive && !connectionFailed && !connectionError;
  // Unlike the status line, the plan stays up while the connection drops and reconnects mid-turn.
  const plan = turnActive ? planOf(messages.at(-1)) : null;
  // The server reports the turn's lifecycle before the SDK marks the response active.
  const startingSandbox =
    !connectionFailed &&
    !connectionError &&
    (lifecycle?.status === 'starting' ||
      ((lifecycle === null || lifecycle.status === 'offline') &&
        (awaitingStart || responseActive)));
  const showInitialText =
    initialText !== undefined && !messages.some((message) => message.role === 'user');
  // An input request is open until staff send their next message, which answers it however it is sent.
  const lastUserIndex = messages.map((message) => message.role).lastIndexOf('user');
  const latest = messages.at(-1);
  const lastShown = lastShownPart(latest);
  // The text itself shows the agent at work while it streams, as in Codex.
  const writing = lastShown?.type === 'text' && lastShown.state === 'streaming';
  // The agent writes its closing message after requesting a review or input, so the request's card
  // waits for the turn to end rather than moving down as that text arrives. A review being
  // delivered is already decided and stays shown.
  const turnRunning = canStop;
  // Under auto-approve the agent continues once the review is decided, so its card shows at once.
  const hiddenReviewId =
    turnRunning && review.data?.status !== 'decided' && approvalMode !== 'always_approve'
      ? (lifecycle.reviewId ?? null)
      : null;
  // A message staff sent while the agent worked answers what the agent asked before it.
  const latestPartTypes = latest?.role === 'assistant' ? latest.parts.map(({ type }) => type) : [];
  const inputRequestOpen =
    !turnRunning &&
    latestPartTypes.lastIndexOf('data-input-request') > latestPartTypes.lastIndexOf('data-steer');
  const readSteerIds = new Set(
    messages.flatMap(({ parts }) =>
      parts.flatMap((part) => (part.type === 'data-steer' ? [part.id] : [])),
    ),
  );
  const unreadSteers = sentSteers.filter(({ id }) => !readSteerIds.has(steerTag(id)));
  // The agent never gets a message the turn ended before it read, so it goes back to the composer.
  // Chat history is complete only once the turn's response has ended, and after a reconnect only
  // once the server has sent it again.
  if (sentSteers.length > 0 && lifecycle && historyReady && !canStop && !responseActive) {
    setSentSteers([]);
    if (unreadSteers.length > 0) {
      setDraft((current) =>
        [...unreadSteers.map(({ text }) => text), current.trim()].filter(Boolean).join('\n\n'),
      );
    }
  }
  const stickToBottom = useStickToBottom();
  // A stable transform lets memoized Markdown blocks skip re-rendering.
  const linkTransform = useMemo(() => courseFileLinkTransform(courseId), [courseId]);

  const canSend = connected && readyToSend && !responseActive && !sending;
  // Files reach the agent when a turn starts, so a message with files waits for the next one.
  const waitingToSendFiles = canStop && !pendingReview && drafts.attachments.length > 0;
  // A sandbox that is starting has no turn to add a message to yet.
  const canSteer =
    connected &&
    lifecycle?.status === 'waiting_for_agent' &&
    !pendingReview &&
    drafts.attachments.length === 0;
  const tooLongToSteer = canSteer && draft.trim().length > MAX_STEER_CHARS;

  const submit = (event?: SyntheticEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text && drafts.attachments.length === 0) return;
    if (!connected || sending || deny.isPending || steering) return;
    if (canSteer) {
      if (tooLongToSteer) return;
      const steer = { id: crypto.randomUUID(), text, location: currentPageLocation() };
      setSteering(true);
      setSteerFailed(false);
      void agent
        .call<boolean>('steer', [steer])
        .then(
          (sent) => {
            // A message the turn ended too soon to take stays in the composer, to send as usual.
            if (!sent) return;
            setSentSteers((steers) => [...steers, { id: steer.id, text }]);
            setDraft('');
          },
          () => setSteerFailed(true),
        )
        .finally(() => setSteering(false));
      return;
    }
    if (responseActive) return;
    if (!replyDenies && !canSend) return;
    setSteerFailed(false);
    setEnteringFrom(messages.length);
    void send(text, drafts.attachments, replyDenies ? lifecycle.reviewId! : undefined).then(
      (sent) => {
        if (sent) setDraft('');
      },
    );
  };

  return (
    <FileDropArea enabled={!sending} onDrop={drafts.add}>
      <div
        ref={stickToBottom.scrollRef}
        className="flex-grow-1 overflow-y-auto"
        // Scrollable regions must be reachable by keyboard. Safari only scrolls with Page Up, Page
        // Down, or the arrow keys when the scrollable area itself has focus.
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label="Conversation"
      >
        {/* Extra room under the last message keeps it from sitting against the message box. */}
        <div
          ref={stickToBottom.contentRef}
          className="d-flex flex-column gap-3 p-3 pb-5"
          style={{ minHeight: '100%' }}
        >
          {!showInitialText && !historyReady && !connectionError && !connectionFailed && (
            <Loading />
          )}
          {historyReady && !showInitialText && !sending && messages.length === 0 && (
            <EmptyConversation courseShortName={courseShortName} onStart={starter.start} />
          )}
          {messages.map((message, index) => (
            <Message
              key={message.id}
              message={message}
              live={turnActive && index === messages.length - 1}
              entering={index >= enteringFrom}
              arriving={historyRendered}
              conversationId={conversationId}
              uploadsUrl={uploadsUrl}
              autoApprovingReviewId={autoApprovingReviewId}
              hiddenReviewId={hiddenReviewId}
              turnRunning={turnRunning && index === messages.length - 1}
              linkTransform={linkTransform}
              answered={index < lastUserIndex}
              canAnswer={canSend}
              onAlwaysApprove={() => changeApprovalMode('always_approve')}
              onAnswer={(text) => {
                setEnteringFrom(messages.length);
                void send(text, []);
              }}
            />
          ))}
          {showInitialText && initialText && <UserMessage text={initialText} />}
          {/* Stop can end the stream before history records the review, which would otherwise
              leave the conversation waiting on a review with no card to decide it. */}
          {historyReady &&
            lifecycle?.reviewId &&
            lifecycle.reviewId !== hiddenReviewId &&
            !reviewInHistory(messages, lifecycle.reviewId) && (
              <ReviewCard
                conversationId={conversationId}
                reviewId={lifecycle.reviewId}
                autoApproving={autoApprovingReviewId === lifecycle.reviewId}
                onAlwaysApprove={() => changeApprovalMode('always_approve')}
              />
            )}
          {(startingSandbox || working) && (
            <ActivityStatus
              workingSince={lifecycle === null ? undefined : (lifecycle.workingSince ?? null)}
              startingSandbox={startingSandbox}
              writing={!startingSandbox && writing}
            />
          )}
          {/* Messages sent while the agent works wait below what it is doing, as in Codex. */}
          {unreadSteers.map(({ id, text }) => (
            <div key={id} className="d-flex flex-column gap-1 opacity-75">
              <UserMessage text={text} entering />
              <small className="align-self-end text-body-secondary">
                Scout will read this after finishing the current step.
              </small>
            </div>
          ))}
          {lifecycle?.status === 'blocked' && (
            <BlockedNotice
              state={lifecycle}
              disabled={!connected || resume.isPending}
              onResume={() => resume.mutate({ conversationId })}
            />
          )}
          {lifecycle?.sandboxLost && (
            <Alert variant="warning">
              Scout stopped unexpectedly and lost any changes made since the last pause. Reviews you
              already decided are not affected; each shows what was saved.
            </Alert>
          )}
          {(lifecycle?.status === 'stopping' || lifecycle?.status === 'suspending') && (
            <p className="small text-body-secondary mb-0" role="status">
              {lifecycle.status === 'stopping' ? 'Stopping…' : 'Pausing…'}
            </p>
          )}
          {resume.isError && (
            <AppErrorAlert error={resumeError} render={{ UNKNOWN: ({ message }) => message }} />
          )}
          {deny.isError && (
            <AppErrorAlert error={denyError} render={{ UNKNOWN: ({ message }) => message }} />
          )}
          {steerFailed && (
            <Alert variant="danger">Could not send your message. Send it again.</Alert>
          )}
          {saveApprovalModeError && (
            <AppErrorAlert
              error={saveApprovalModeError}
              render={{
                UNKNOWN: () => 'Could not change the approval mode. Choose it again to retry.',
              }}
            />
          )}
          {(connectionError || connectionFailed) && (
            <Alert variant="danger">Could not connect.{!connectionError && ' Reconnecting…'}</Alert>
          )}
          {error && (
            <Alert variant="danger" className="mb-0">
              {error.message || 'Something went wrong. Please try again.'}
            </Alert>
          )}
        </div>
      </div>
      {plan && <PlanChecklist plan={plan} />}
      <Composer
        ref={starter.composerRef}
        draft={draft}
        disabled={!connected || !(readyToSend || replyDenies || canSteer) || deny.isPending}
        placeholder={
          replyDenies
            ? 'Explain what to do instead…'
            : inputRequestOpen
              ? 'Reply, or ask something else…'
              : undefined
        }
        sendLabel={replyDenies ? 'Deny and send' : undefined}
        pending={sending || deny.isPending || steering}
        notice={
          waitingToSendFiles
            ? 'You can send files once Scout finishes.'
            : tooLongToSteer
              ? 'This message is too long to send while Scout works. Shorten it, or send it once Scout finishes.'
              : undefined
        }
        sendWhileRunning={canSteer && !tooLongToSteer}
        attachments={drafts.attachments}
        approvalMode={approvalMode}
        stopDisabled={!connected || !canStop}
        onApprovalModeChange={changeApprovalMode}
        onAttach={drafts.add}
        onRemoveAttachment={drafts.remove}
        onDraftChange={setDraft}
        onSubmit={submit}
        onStop={responseActive || canStop ? () => void stop() : undefined}
      >
        {showConversationStats && (
          <ConversationStats state={lifecycle} conversationId={conversationId} />
        )}
      </Composer>
    </FileDropArea>
  );
}

function Composer({
  ref,
  draft,
  onDraftChange,
  onSubmit,
  disabled,
  placeholder = 'Ask Scout…',
  sendLabel = 'Send',
  pending = false,
  notice,
  sendWhileRunning = false,
  attachments,
  approvalMode,
  onApprovalModeChange,
  onAttach,
  onRemoveAttachment,
  stopDisabled = false,
  children,
  onStop,
}: {
  ref?: Ref<HTMLDivElement>;
  draft: string;
  onDraftChange: (draft: string) => void;
  onSubmit: (event?: SyntheticEvent) => void;
  disabled: boolean;
  placeholder?: string;
  sendLabel?: string;
  /** Sending: the draft and its attachments stay visible but can't be edited. */
  pending?: boolean;
  /** Why the message can't be sent yet. */
  notice?: string;
  /** Show Send beside Stop: the agent takes messages while it works. */
  sendWhileRunning?: boolean;
  attachments: DraftAttachment[];
  approvalMode: EnumCourseAgentApprovalMode | null;
  onApprovalModeChange: (mode: EnumCourseAgentApprovalMode) => void;
  onAttach: (files: File[]) => void;
  onRemoveAttachment: (key: string) => void;
  stopDisabled?: boolean;
  children?: ReactNode;
  onStop?: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const invalidAttachment = hasInvalidAttachment(attachments);
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    if (!invalidAttachment) onSubmit(event);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      submit(event);
    }
  };

  return (
    <Form className="course-agent-form border-top" onSubmit={submit}>
      <div
        ref={ref}
        className={clsx('course-agent-composer rounded-3', pending && 'bg-body-tertiary')}
      >
        <DraftAttachmentList
          attachments={attachments}
          sending={pending}
          onRemove={onRemoveAttachment}
        />
        <Form.Control
          as="textarea"
          rows={2}
          className="course-agent-composer-input border-0 shadow-none bg-transparent p-0"
          value={draft}
          placeholder={placeholder}
          aria-label="Message"
          enterKeyHint="send"
          // Read-only rather than disabled, so the box keeps focus for the next message.
          readOnly={pending}
          onPointerUp={(event) => {
            // Focus before Safari pans to the tapped field. Scout already moves it above the keyboard.
            if (event.pointerType === 'touch' && event.currentTarget !== document.activeElement) {
              event.currentTarget.focus({ preventScroll: true });
            }
          }}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            if (pending || event.clipboardData.files.length === 0) return;
            // Copied cells and rich text carry an image of themselves beside their text; paste the text.
            if (
              event.clipboardData.getData('text/plain') &&
              event.clipboardData.getData('text/html')
            ) {
              return;
            }
            event.preventDefault();
            onAttach([...event.clipboardData.files]);
          }}
        />
        {notice && (
          <div className="small text-body-secondary mt-2" role="status">
            {notice}
          </div>
        )}
        <div className="course-agent-composer-actions d-flex align-items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              onAttach([...(event.target.files ?? [])]);
              event.target.value = '';
            }}
          />
          <Button
            variant="outline-secondary"
            size="sm"
            className="course-agent-icon-button"
            aria-label="Attach files"
            disabled={pending}
            onClick={() => fileInputRef.current?.click()}
          >
            <i className="bi bi-plus-lg" aria-hidden="true" />
          </Button>
          {approvalMode && (
            <ApprovalModePicker mode={approvalMode} onChange={onApprovalModeChange} />
          )}
          <div className="d-flex align-items-center gap-2 ms-auto flex-shrink-0">
            {children}
            {onStop && (
              <Button
                variant="outline-secondary"
                size="sm"
                aria-label="Stop"
                disabled={stopDisabled}
                onClick={onStop}
              >
                <i className="bi bi-stop-fill" aria-hidden="true" />
                <span className="course-agent-action-label ms-1">Stop</span>
              </Button>
            )}
            {(!onStop || sendWhileRunning) && (
              <Button
                type="submit"
                size="sm"
                className="course-agent-icon-button"
                aria-label={sendLabel}
                disabled={
                  (!draft.trim() && attachments.length === 0) ||
                  disabled ||
                  pending ||
                  invalidAttachment
                }
              >
                {pending ? (
                  <Spinner animation="border" size="sm" aria-hidden="true" />
                ) : (
                  <i className="bi bi-send" aria-hidden="true" />
                )}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Form>
  );
}

function reviewInHistory(messages: UIMessage[], reviewId: string) {
  return messages.some((message) =>
    message.parts.some(
      (part) =>
        part.type === 'data-review' &&
        ReviewPartSchema.safeParse(part.data).data?.reviewId === reviewId,
    ),
  );
}

/** Parts from an older or newer agent service may not match; show only what parses. */
function toolCallOf(part: UIMessage['parts'][number]) {
  if (part.type !== 'data-tool') return null;
  return ToolCallSchema.safeParse(part.data).data ?? null;
}

function Message({
  message,
  live,
  entering,
  arriving,
  conversationId,
  uploadsUrl,
  autoApprovingReviewId,
  onAlwaysApprove,
  hiddenReviewId,
  turnRunning,
  linkTransform,
  answered,
  canAnswer,
  onAnswer,
}: {
  message: UIMessage;
  /** Staff have sent a message since this one, which answers any input it requests. */
  answered: boolean;
  canAnswer: boolean;
  onAnswer: (text: string) => void;
  /** Whether this message is still streaming. */
  live: boolean;
  /** Whether this message arrived while the chat was open, so it eases in. */
  entering: boolean;
  /** Text this message adds from now on is arriving, so it fades in even if it comes in one piece. */
  arriving: boolean;
  conversationId: string;
  uploadsUrl: string;
  /** A review the agent service is approving automatically. */
  autoApprovingReviewId: string | null;
  onAlwaysApprove: () => void;
  /** A review requested by the running turn, whose card waits for the turn to end. */
  hiddenReviewId: string | null;
  /** The agent's turn that writes this message is running, so its input requests wait too. */
  turnRunning: boolean;
  linkTransform: UrlTransform;
}) {
  if (message.role === 'user') {
    const text = message.parts.map((part) => (part.type === 'text' ? part.text : '')).join('');
    return (
      <div className="d-flex flex-column align-items-end gap-2">
        <SentAttachments message={message} uploadsUrl={uploadsUrl} />
        {text.trim() && <UserMessage text={text} entering={entering} />}
      </div>
    );
  }
  // Reviews and input requests end the agent's turn, so their cards go at the end of that turn:
  // before the marker of the turn that continues this message (a review result's delivery), or at
  // the end of the message.
  type Card =
    | ({ kind: 'review' } & ReviewPart)
    | { kind: 'input'; key: string; request: InputRequestPart; answered?: boolean };
  const renderCard = (card: Card) =>
    card.kind === 'review' ? (
      // One key per review, so the card keeps its state when the marker arrives.
      <ReviewCard
        key={`review-${card.reviewId}`}
        conversationId={conversationId}
        reviewId={card.reviewId}
        action={card.action}
        autoApproving={autoApprovingReviewId === card.reviewId}
        onAlwaysApprove={onAlwaysApprove}
      />
    ) : (
      <InputRequestCard
        key={card.key}
        part={card.request}
        answered={answered || card.answered === true}
        canAnswer={canAnswer}
        onAnswer={onAnswer}
      />
    );
  const rendered: ReactNode[] = [];
  let cards: Card[] = [];
  // The agent's steps fold into one line between the things it writes. Reasoning is not shown, so
  // it does not split them.
  let steps: { key: string; index: number; calls: ToolCall[] } | null = null;
  // A review delivery carries on this message. Steps from before it were cut off if they were still
  // running, so only the latest turn's steps can be live.
  const latestTurn = message.parts.map((part) => part.type).lastIndexOf('data-turn');
  const endSteps = (ongoing = false) => {
    if (steps) {
      rendered.push(
        <ToolCalls
          key={steps.key}
          calls={steps.calls}
          live={live && steps.index > latestTurn}
          ongoing={ongoing}
        />,
      );
    }
    steps = null;
  };
  for (const [index, part] of message.parts.entries()) {
    const key = `part-${index}`;
    const call = toolCallOf(part);
    if (call) {
      steps ??= { key, index, calls: [] };
      steps.calls.push(call);
      continue;
    }
    if (part.type === 'reasoning') continue;
    if (part.type === 'text') {
      if (!part.text.trim()) continue;
      endSteps();
      rendered.push(
        <TextPart
          key={key}
          part={part}
          urlTransform={linkTransform}
          codeBlock={ChatCodeBlock}
          arriving={live && arriving}
          math
          animated
        />,
      );
      continue;
    }
    const navigation = navigationOf(part);
    if (navigation) {
      endSteps();
      rendered.push(<NavigationCard key={key} navigation={navigation} />);
    } else if (isReloadPart(part)) {
      endSteps();
      rendered.push(<ReloadCard key={key} />);
    } else if (part.type === 'data-review') {
      const { reviewId, action } = ReviewPartSchema.parse(part.data);
      if (reviewId !== hiddenReviewId) cards.push({ kind: 'review', reviewId, action });
    } else if (part.type === 'data-input-request') {
      const request = InputRequestPartSchema.safeParse(part.data).data;
      if (request) cards.push({ kind: 'input', key, request });
    } else if (part.type === 'data-steer') {
      const steer = SteerPartSchema.safeParse(part.data).data;
      if (!steer) continue;
      endSteps();
      // It answers what the agent asked before it, so those cards go above it as answered.
      rendered.push(
        ...cards.map((card) =>
          renderCard(card.kind === 'input' ? { ...card, answered: true } : card),
        ),
        // Spaced like a message of its own, which is how staff sent it.
        <div key={key} className="d-flex flex-column my-2">
          <UserMessage text={steer.text} />
        </div>,
      );
      cards = [];
    } else if (part.type === 'data-turn') {
      endSteps();
      rendered.push(...cards.map(renderCard));
      cards = [];
    }
  }
  endSteps(live);
  rendered.push(...cards.filter((card) => card.kind === 'review' || !turnRunning).map(renderCard));
  // A just-started reply has no visible parts yet and would otherwise add an empty gap.
  if (rendered.length === 0) return null;
  return (
    <div className={clsx('d-flex flex-column gap-2', entering && 'course-agent-fade')}>
      {rendered}
    </div>
  );
}
