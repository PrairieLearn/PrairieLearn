import { deleteExpiredOauthRecords } from '../models/oauth-record.js';

/** Remove expired OAuth records. */
export async function run() {
  await deleteExpiredOauthRecords();
}
