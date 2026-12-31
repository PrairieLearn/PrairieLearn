import { makeBatchedMigration, selectTableIdBounds } from '@prairielearn/migrations';
import { execute, loadSqlEquiv, queryScalars, runInTransactionAsync } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

const sql = loadSqlEquiv(import.meta.url);

export default makeBatchedMigration({
  async getParameters() {
    const bounds = await selectTableIdBounds('enrollments');
    return { ...bounds, batchSize: 10_000 };
  },
  async execute(start: bigint, end: bigint): Promise<void> {
    await execute(sql.clear_removed_by_roster, { start, end });
    await runInTransactionAsync(async () => {
      const enrollmentIds = await queryScalars(
        sql.select_and_lock_removed_enrollments,
        { start, end },
        IdSchema,
      );
      await execute(sql.backfill_removed_by_roster, { enrollment_ids: enrollmentIds });
    });
  },
});
