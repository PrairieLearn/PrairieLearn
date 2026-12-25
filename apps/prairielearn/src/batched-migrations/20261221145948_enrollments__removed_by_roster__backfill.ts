import { makeBatchedMigration, selectTableIdBounds } from '@prairielearn/migrations';
import { execute, loadSqlEquiv } from '@prairielearn/postgres';

const sql = loadSqlEquiv(import.meta.url);

export default makeBatchedMigration({
  async getParameters() {
    const bounds = await selectTableIdBounds('enrollments');
    return { ...bounds, batchSize: 10_000 };
  },
  async execute(start: bigint, end: bigint): Promise<void> {
    await execute(sql.clear_removed_by_roster, { start, end });
    await execute(sql.backfill_removed_by_roster, { start, end });
  },
});
