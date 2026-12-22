import assert from 'node:assert';

import type { CourseDataQuery } from '@prairielearn/course-agent-types';
import { escapeIdentifier } from '@prairielearn/postgres';

type Filter = NonNullable<CourseDataQuery['filters']>[number];

const OPERATORS = {
  eq: '=',
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
  like: 'LIKE',
  ilike: 'ILIKE',
} satisfies Record<Exclude<Filter['op'], 'in' | 'contains'>, string>;

/**
 * Wraps a dataset's query from datasets.sql to select, filter, sort, and limit its rows. Postgres
 * flattens the wrapped query, so it reads only the selected columns, which matters for large JSON
 * ones. This is the one place course data reads assemble SQL in TypeScript, because Postgres
 * cannot take a column name as a parameter. `query` must already be validated against the
 * dataset's request schema, so every column is one of the dataset's own; operators and directions
 * come from fixed lists, and every value, `in` list, and the limit are parameters.
 *
 * `readableCourseInstanceIds` are the course instances where the user can view student data. They
 * are passed to the dataset query as `$readable_course_instance_ids`, and with
 * `onlyReadableCourseInstances`, only rows from those course instances are returned.
 */
export function selectCourseDatasetRowsQuery(
  datasetQuery: string,
  query: CourseDataQuery,
  {
    readableCourseInstanceIds,
    onlyReadableCourseInstances,
  }: { readableCourseInstanceIds: string[] | null; onlyReadableCourseInstances: boolean },
): { rawSqlQuery: string; params: Record<string, unknown> } {
  const params: Record<string, unknown> = { limit: query.limit ?? null };
  const conditions = (query.filters ?? []).map((filter, i) => {
    params[`filter_${i}`] = filter.value;
    const column = escapeIdentifier(filter.column);
    // Postgres reads an `in` list as an array of the column's type, so it needs no casts.
    if (filter.op === 'in') return `${column} = ANY($filter_${i})`;
    if (filter.op === 'contains') return `$filter_${i} = ANY(${column})`;
    return `${column} ${OPERATORS[filter.op]} $filter_${i}`;
  });
  if (readableCourseInstanceIds) {
    params.readable_course_instance_ids = readableCourseInstanceIds;
  }
  if (onlyReadableCourseInstances) {
    assert(readableCourseInstanceIds, 'The readable course instances are needed to filter by them');
    conditions.unshift('course_instance_id = ANY($readable_course_instance_ids::bigint[])');
  }
  const ordering = (query.order ?? []).map(
    (term) => `${escapeIdentifier(term.column)} ${term.direction === 'desc' ? 'DESC' : 'ASC'}`,
  );
  const columns = query.select.map(escapeIdentifier).join(', ');
  return {
    rawSqlQuery: [
      `SELECT ${columns} FROM (${datasetQuery.trim().replace(/;$/, '')}) AS t`,
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
      ordering.length > 0 ? `ORDER BY ${ordering.join(', ')}` : '',
      'LIMIT $limit',
    ].join('\n'),
    params,
  };
}
