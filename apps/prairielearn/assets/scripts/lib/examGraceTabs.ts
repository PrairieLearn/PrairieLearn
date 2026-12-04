type ExamGraceTabMessage = { tabId: string } & (
  | { type: 'hello' | 'closed' }
  | { type: 'state'; question: string | null }
);

/** Shares pending question labels with other tabs for this assessment instance. */
export function initializeExamGraceTabs(
  assessmentInstanceId: string,
  onChange?: (questions: string[]) => void,
): {
  setPendingQuestion: (label: string | null) => void;
  getPendingQuestions: () => string[];
} {
  if (typeof BroadcastChannel === 'undefined') {
    return { setPendingQuestion: () => {}, getPendingQuestions: () => [] };
  }

  // sessionStorage is copied when a tab is duplicated, so it cannot identify a document.
  const tabId = crypto.randomUUID();
  const otherQuestions = new Map<string, string>();
  let pendingQuestion: string | null = null;
  let channel: BroadcastChannel | undefined;

  const getPendingQuestions = () => [...new Set(otherQuestions.values())].sort();
  const notifyChange = (previous: string[]) => {
    const questions = getPendingQuestions();
    if (
      previous.length !== questions.length ||
      previous.some((question, index) => question !== questions[index])
    ) {
      onChange?.(questions);
    }
  };
  const broadcastState = () => {
    channel?.postMessage({
      type: 'state',
      tabId,
      question: pendingQuestion,
    } satisfies ExamGraceTabMessage);
  };

  const connect = () => {
    if (channel) return;
    const previous = getPendingQuestions();
    otherQuestions.clear();
    notifyChange(previous);
    channel = new BroadcastChannel(`exam-grace-tabs:${assessmentInstanceId}`);
    channel.onmessage = ({ data }: MessageEvent<ExamGraceTabMessage>) => {
      if (data.tabId === tabId) return;
      if (data.type === 'hello') {
        broadcastState();
        return;
      }
      const previous = getPendingQuestions();
      if (data.type === 'state' && data.question !== null) {
        otherQuestions.set(data.tabId, data.question);
      } else {
        otherQuestions.delete(data.tabId);
      }
      notifyChange(previous);
    };
    channel.postMessage({ type: 'hello', tabId } satisfies ExamGraceTabMessage);
    broadcastState();
  };

  window.addEventListener('pagehide', () => {
    channel?.postMessage({ type: 'closed', tabId } satisfies ExamGraceTabMessage);
    channel?.close();
    channel = undefined;
  });
  window.addEventListener('pageshow', connect);
  connect();

  return {
    setPendingQuestion: (label) => {
      if (pendingQuestion === label) return;
      pendingQuestion = label;
      broadcastState();
    },
    getPendingQuestions,
  };
}
