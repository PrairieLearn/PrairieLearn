import { loadSqlEquiv, queryOptionalRow, runInTransactionAsync } from '@prairielearn/postgres';

import { deleteFromS3 } from '../lib/aws.js';
import { SubmissionFileAnnotationRenditionSchema } from '../lib/db-types.js';
import { getFileStoreS3Bucket } from '../lib/file-store.js';

const sql = loadSqlEquiv(import.meta.url);

export async function run() {
  let afterId = '0';
  while (true) {
    const deleted = await runInTransactionAsync(async () => {
      const row = await queryOptionalRow(
        sql.delete_abandoned_rendition,
        { after_id: afterId },
        SubmissionFileAnnotationRenditionSchema.pick({ id: true, pdf_key: true }),
      );
      // Keep the unique key locked until S3 finishes so a new upload can't race
      // with deletion. On failure, rolling back leaves the key for a later retry.
      if (row?.pdf_key) await deleteFromS3(getFileStoreS3Bucket(), row.pdf_key);
      return row;
    });
    if (!deleted) return;
    afterId = deleted.id;
  }
}
