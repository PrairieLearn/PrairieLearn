import { execute, loadSqlEquiv, queryRows, runInTransactionAsync } from '@prairielearn/postgres';

import { TopicSchema } from '../../lib/db-types.js';
import type { CommentJson } from '../../schemas/comment.js';
import { type CourseData } from '../course-db.js';
import * as infofile from '../infofile.js';

import { determineOperationsForEntities } from './entity-list.js';

const sql = loadSqlEquiv(import.meta.url);

interface DesiredTopic {
  name: string;
  color: string;
  description?: string | null;
  comment?: CommentJson;
}

export async function sync(courseId: string, courseData: CourseData) {
  const isInfoCourseValid = !infofile.hasErrors(courseData.course);

  const knownQuestionTopicNames = new Set<string>();
  Object.values(courseData.questions).forEach((q) => {
    // We technically allow courses to define an "empty string" topic, so we'll
    // support that for implicit topics as well by checking if the topic is
    // nullish, rather than falsy (which wouldn't handle empty strings).
    //
    // TODO: consider requiring that all topics have a non-empty name.
    if (!infofile.hasErrors(q) && q.data?.topic != null) {
      knownQuestionTopicNames.add(q.data.topic);
    }
  });

  return await upsertTopics({
    courseId,
    courseTopics: courseData.course.data?.topics ?? [],
    knownNames: knownQuestionTopicNames,
    isInfoCourseValid,
    deleteUnused: isInfoCourseValid,
  });
}

/** Returns obsolete topic names so the caller can remove them after question validation. */
export async function upsertTopics({
  courseId,
  courseTopics,
  knownNames,
  isInfoCourseValid,
  deleteUnused,
}: {
  courseId: string;
  courseTopics: DesiredTopic[];
  knownNames: Set<string>;
  isInfoCourseValid: boolean;
  deleteUnused: boolean;
}) {
  const existingTopics = await queryRows(sql.select_topics, { course_id: courseId }, TopicSchema);

  // Based on the set of desired topics, determine which ones must be
  // added, updated, or deleted.
  const {
    entitiesToCreate: topicsToCreate,
    entitiesToUpdate: topicsToUpdate,
    entitiesToDelete: topicsToDelete,
  } = determineOperationsForEntities<DesiredTopic>({
    courseEntities: courseTopics,
    existingEntities: existingTopics,
    knownNames,
    makeImplicitEntity: (name) => ({
      name,
      color: 'gray1',
      description: name,
    }),
    comparisonProperties: ['color', 'description'],
    isInfoCourseValid,
    deleteUnused,
  });

  if (topicsToCreate.length > 0 || topicsToUpdate.length > 0) {
    await runInTransactionAsync(async () => {
      if (topicsToCreate.length > 0) {
        await execute(sql.insert_topics, {
          course_id: courseId,
          topics: topicsToCreate.map((t) =>
            JSON.stringify([t.name, t.description, t.color, t.number, t.implicit, t.comment]),
          ),
        });
      }

      if (topicsToUpdate.length > 0) {
        await execute(sql.update_topics, {
          course_id: courseId,
          topics: topicsToUpdate.map((t) =>
            JSON.stringify([t.name, t.description, t.color, t.number, t.implicit, t.comment]),
          ),
        });
      }
    });
  }
  return topicsToDelete;
}

export async function deleteTopics(courseId: string, names: string[]) {
  if (names.length > 0) {
    await execute(sql.delete_topics, { course_id: courseId, topics: names });
  }
}
