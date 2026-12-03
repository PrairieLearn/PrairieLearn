import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { type ErrorRequestHandler, type Request, Router } from 'express';
import { z } from 'zod';

import type { CourseDataError } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';

import { CoursePageAuthzDataSchema } from '../../../lib/authz-data-lib.js';
import { typedAsyncHandler } from '../../../lib/res-locals.js';
import { courseAgentEnabled } from '../../lib/course-agent/access.js';
import { openCourseDatasetRows } from '../../lib/course-agent/course-data.js';
import { courseDataSchema } from '../../lib/course-agent/course-data/datasets.js';
import { selectOptionalCourseAgentConversationByAgentId } from '../../models/course-agent-conversation.js';
import { updateCourseAgentReviewCourseDataRead } from '../../models/course-agent-review.js';

const router = Router({ mergeParams: true });

const SCHEMA = courseDataSchema();

router.use(
  typedAsyncHandler<'course'>(async (req, res, next) => {
    if (!(await courseAgentEnabled(res.locals))) {
      throw new HttpStatusError(403, 'The course agent is not enabled for this course and user');
    }
    next();
  }),
);

/** A refused student data read. `approvalRequired` tells the course agent to ask the instructor. */
class StudentDataRefusal extends HttpStatusError {
  constructor(readonly refusal: CourseDataError) {
    super(403, refusal.message);
  }
}

/**
 * Uses up the approval a student data read names, or throws why it is refused. Each approval
 * allows one read, so a second read with the same review ID is refused.
 */
async function spendStudentDataApproval(req: Request) {
  const reviewId = z.uuid().safeParse(req.get('X-Course-Agent-Review')).data;
  if (reviewId === undefined) {
    throw new StudentDataRefusal({
      message: "Reading student data needs the instructor's approval.",
      approvalRequired: true,
    });
  }
  const conversation = await selectOptionalCourseAgentConversationByAgentId(
    req.get('X-Course-Agent-Conversation') ?? '',
  );
  if (!conversation) throw new StudentDataRefusal({ message: 'Invalid course agent conversation' });
  const review = await updateCourseAgentReviewCourseDataRead({
    course_agent_conversation_id: conversation.id,
    agent_review_id: reviewId,
  });
  if (!review) {
    throw new StudentDataRefusal({
      message:
        'This approval is not valid or was already used. Each student data read needs its own approval.',
    });
  }
}

router.get('/', (req, res) => {
  res.send(SCHEMA);
});

// A POST because the request is a JSON document; it only reads data.
router.post(
  '/:dataset',
  typedAsyncHandler<'course'>(async (req, res) => {
    const { notes, rows, timeout, close } = await openCourseDatasetRows({
      course: res.locals.course,
      authzData: CoursePageAuthzDataSchema.parse(res.locals.authz_data),
      dataset: req.params.dataset,
      request: req.body,
      approveStudentDataRead: () => spendStudentDataApproval(req),
    });
    if (notes.length > 0) {
      // The course agent shows these to the model with the rows, which go to a file on their own.
      res.set('X-Course-Data-Notes', encodeURIComponent(JSON.stringify(notes)));
    }
    res.type('application/x-ndjson');
    try {
      await pipeline(
        // One row per chunk, so the stream's read-ahead buffer holds a few rows, not batches.
        Readable.from(
          (async function* () {
            for await (const row of rows) yield `${JSON.stringify(row)}\n`;
          })(),
        ),
        res,
        // A client that stops reading would otherwise hold the cursor between reads, where the
        // query timeout can't reach it. Aborting the pipeline closes the cursor.
        { signal: timeout },
      );
    } finally {
      await close();
    }
  }),
);

/**
 * The course agent shows error messages to the model, so client errors we raise are sent as JSON:
 * their messages explain how to fix the request. Other errors may expose internals, so they go to
 * the default error handler.
 */
router.use(((err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err instanceof HttpStatusError && err.status < 500) {
    res
      .status(err.status)
      .send(
        err instanceof StudentDataRefusal
          ? err.refusal
          : ({ message: err.message } satisfies CourseDataError),
      );
    return;
  }
  next(err);
}) satisfies ErrorRequestHandler);

export default router;
