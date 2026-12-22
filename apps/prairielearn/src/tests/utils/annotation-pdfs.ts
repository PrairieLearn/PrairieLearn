import { execute, loadSqlEquiv } from '@prairielearn/postgres';

import { run as cleanAnnotationRenditions } from '../../cron/cleanAnnotationRenditions.js';

const sql = loadSqlEquiv(import.meta.url);

// Delete the test submissions and run cleanup before the test database is dropped.
// This exercises the same reference checks as the daily job.
export async function cleanTestAnnotationPdfs(...instanceQuestionIds: string[]) {
  await execute(sql.delete_annotated_submissions, { instance_question_ids: instanceQuestionIds });
  await cleanAnnotationRenditions();
}
