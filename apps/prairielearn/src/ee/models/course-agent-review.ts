import { z } from 'zod';

import type { ReviewResult } from '@prairielearn/course-agent-types';
import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRows,
  queryScalars,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  CourseAgentConversationSchema,
  CourseAgentReviewSchema,
  type EnumCourseAgentReviewDecision,
  type EnumCourseAgentReviewKind,
} from '../../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

/** Returns null if the review already has a decision, which the caller must then compare. */
export async function insertCourseAgentReview({
  course_agent_conversation_id,
  agent_review_id,
  kind,
  decision,
  auto_approved = false,
  job_sequence_id,
  result,
}: {
  course_agent_conversation_id: string;
  agent_review_id: string;
  kind: EnumCourseAgentReviewKind;
  decision: EnumCourseAgentReviewDecision;
  auto_approved?: boolean;
  job_sequence_id: string | null;
  result: ReviewResult | null;
}) {
  return await queryOptionalRow(
    sql.insert_course_agent_review,
    {
      course_agent_conversation_id,
      agent_review_id,
      kind,
      decision,
      auto_approved,
      job_sequence_id,
      result,
    },
    CourseAgentReviewSchema,
  );
}

export async function selectOptionalCourseAgentReview({
  course_agent_conversation_id,
  agent_review_id,
}: {
  course_agent_conversation_id: string;
  agent_review_id: string;
}) {
  return await queryOptionalRow(
    sql.select_course_agent_review,
    { course_agent_conversation_id, agent_review_id },
    CourseAgentReviewSchema,
  );
}

/** The first recorded result wins; returns null if another caller recorded it first. */
export async function updateCourseAgentReviewResult({
  id,
  result,
}: {
  id: string;
  result: ReviewResult;
}) {
  return await queryOptionalRow(
    sql.update_course_agent_review_result,
    { id, result },
    CourseAgentReviewSchema,
  );
}

/**
 * Uses up an approved student data read. Returns null unless the review is an approved data
 * access review of this conversation that has not been used yet.
 */
export async function updateCourseAgentReviewCourseDataRead({
  course_agent_conversation_id,
  agent_review_id,
}: {
  course_agent_conversation_id: string;
  agent_review_id: string;
}) {
  return await queryOptionalRow(
    sql.update_course_agent_review_course_data_read,
    { course_agent_conversation_id, agent_review_id },
    CourseAgentReviewSchema,
  );
}

export async function updateCourseAgentReviewDelivered(id: string) {
  await execute(sql.update_course_agent_review_delivered, { id });
}

export async function updateCourseAgentReviewStuckReported(id: string) {
  await execute(sql.update_course_agent_review_stuck_reported, { id });
}

/** Stop the sweep from resending results undelivered for longer than the cutoff; returns their IDs. */
export async function expireUndeliveredCourseAgentReviews({ cutoff }: { cutoff: string }) {
  return await queryScalars(sql.expire_undelivered_course_agent_reviews, { cutoff }, IdSchema);
}

/**
 * Reviews whose result the course agent service has not acknowledged, oldest first. The sweep
 * (no conversation) omits expired results; Resume (a conversation) includes them.
 */
export async function selectUndeliveredCourseAgentReviews({
  course_agent_conversation_id = null,
}: { course_agent_conversation_id?: string | null } = {}) {
  return await queryRows(
    sql.select_undelivered_course_agent_reviews,
    { course_agent_conversation_id },
    z.object({ review: CourseAgentReviewSchema, conversation: CourseAgentConversationSchema }),
  );
}
