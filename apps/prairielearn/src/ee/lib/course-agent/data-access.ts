import { isDeepStrictEqual } from 'node:util';

import { type CourseDataRequest, CourseDataRequestSchema } from '@prairielearn/course-agent-types';

import type { CourseAgentConversation } from '../../../lib/db-types.js';
import { selectOptionalCourseAgentReview } from '../../models/course-agent-review.js';
import { COURSE_DATA_DATASETS, isCourseDataset } from '../../routers/courseAgentData/datasets.js';

/** A read of course data as the instructor sees it when asked to approve it. */
interface DataAccessCard {
  /** A Bootstrap icon name, without the `bi-` prefix. */
  icon: string;
  title: string;
  subtitle: string;
}

/** Plain names for columns an instructor would not recognize. */
const COLUMN_LABELS: Record<string, string> = {
  course_instance_short_name: 'course instance',
  assessment_tid: 'assessment',
  qid: 'question',
};

const FILTER_WORDS = {
  eq: 'is',
  lt: 'is less than',
  lte: 'is at most',
  gt: 'is more than',
  gte: 'is at least',
  in: 'is one of',
};

const MAX_SHOWN_VALUES = 10;

/** A filter in the instructor's words, such as `question is one of addNumbers, addVectors`. */
function describeFilter(filter: NonNullable<CourseDataRequest['filters']>[number]) {
  const values = filter.op === 'in' ? filter.value : [filter.value];
  const shown = values
    .slice(0, MAX_SHOWN_VALUES)
    .map((value) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value)))
    .join(', ');
  const more = values.length - MAX_SHOWN_VALUES;
  const column = COLUMN_LABELS[filter.column] ?? filter.column.replaceAll('_', ' ');
  return `${column} ${FILTER_WORDS[filter.op]} ${shown}${more > 0 ? `, and ${more} more` : ''}`;
}

/** Says what approving a read lets the agent see: which rows, never the rows themselves. */
export function describeDataAccess(request: CourseDataRequest): DataAccessCard {
  const dataset = isCourseDataset(request.dataset) ? COURSE_DATA_DATASETS[request.dataset] : null;
  const label = dataset?.label ?? request.dataset.replaceAll('_', ' ');
  const filters = (request.filters ?? []).map(describeFilter);
  const rows = filters.length > 0 ? `Where ${filters.join(' and ')}` : `All ${label}`;
  return {
    icon: dataset?.icon ?? 'table',
    title: `View ${label}`,
    subtitle: request.limit === undefined ? rows : `${rows} (at most ${request.limit})`,
  };
}

/** Whether the conversation's instructor approved this review for exactly this read. */
export async function isDataAccessApproved({
  conversation,
  reviewId,
  request,
}: {
  conversation: CourseAgentConversation;
  reviewId: string;
  request: CourseDataRequest;
}) {
  const review = await selectOptionalCourseAgentReview({
    course_agent_conversation_id: conversation.id,
    agent_review_id: reviewId,
  });
  if (review?.kind !== 'data_access' || review.decision !== 'approved') return false;
  const approved = CourseDataRequestSchema.safeParse(review.request);
  return (
    approved.success && isDeepStrictEqual(approved.data, CourseDataRequestSchema.parse(request))
  );
}
