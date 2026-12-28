import { execute, loadSqlEquiv } from '@prairielearn/postgres';

const sql = loadSqlEquiv(import.meta.url);

export async function run() {
  await execute(sql.delete_expired_unsaved_submissions);
}
