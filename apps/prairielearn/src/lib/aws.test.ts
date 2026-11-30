import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { deleteFromS3, getFromS3, uploadToS3 } from './aws.js';

describe('local Flydrive storage', () => {
  it('uploads, reads, and deletes objects', async () => {
    const bucket = `flydrive-test-${randomUUID()}`;
    const key = 'nested/object.txt';
    const contents = Buffer.from('test contents');

    await uploadToS3(bucket, key, null, false, contents);
    expect(await getFromS3(bucket, key, true)).toEqual(contents);

    await deleteFromS3(bucket, key);
    await expect(getFromS3(bucket, key, true)).rejects.toThrow();
  });
});
