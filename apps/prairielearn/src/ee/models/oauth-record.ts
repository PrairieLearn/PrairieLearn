import { execute, loadSqlEquiv, queryOptionalRow, queryRows } from '@prairielearn/postgres';

import { type OauthRecord, OauthRecordSchema } from '../../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function upsertOauthRecord(
  record: Pick<
    OauthRecord,
    'model' | 'id' | 'payload' | 'grant_id' | 'uid' | 'user_id' | 'expires_at'
  >,
) {
  await execute(sql.upsert_oauth_record, { ...record, payload: JSON.stringify(record.payload) });
}

/** Inserts a refresh token after removing any unconsumed sibling for the same grant. */
export async function upsertRefreshToken(
  record: Pick<OauthRecord, 'id' | 'payload' | 'grant_id' | 'uid' | 'user_id' | 'expires_at'>,
) {
  await execute(sql.upsert_refresh_token, { ...record, payload: JSON.stringify(record.payload) });
}

/** A record that has not expired. */
export async function selectOptionalOauthRecord({
  model,
  id,
}: {
  model: string;
  id: string;
}): Promise<OauthRecord | null> {
  return await queryOptionalRow(sql.select_oauth_record, { model, id }, OauthRecordSchema);
}

export async function selectOptionalOauthRecordByUid({
  model,
  uid,
}: {
  model: string;
  uid: string;
}): Promise<OauthRecord | null> {
  return await queryOptionalRow(sql.select_oauth_record_by_uid, { model, uid }, OauthRecordSchema);
}

/**
 * Marks a record used. Returns false if it is gone, or was used more than `reuse_grace_seconds`
 * ago. A second use within that time leaves the first use's time in place.
 */
export async function consumeOauthRecord({
  model,
  id,
  reuse_grace_seconds,
}: {
  model: string;
  id: string;
  reuse_grace_seconds: number;
}) {
  return (await execute(sql.consume_oauth_record, { model, id, reuse_grace_seconds })) === 1;
}

/** Consumes a refresh token and immediately expires any older sibling token's grace window. */
export async function consumeRefreshToken({
  id,
  reuse_grace_seconds,
}: {
  id: string;
  reuse_grace_seconds: number;
}) {
  return (await execute(sql.consume_refresh_token, { id, reuse_grace_seconds })) === 1;
}

export async function deleteOauthRecord({ model, id }: { model: string; id: string }) {
  await execute(sql.delete_oauth_record, { model, id });
}

/** Deletes records of a given model issued for a grant. The grant itself is a separate record. */
export async function deleteOauthRecordsByGrantId({
  model,
  grant_id,
}: {
  model: string;
  grant_id: string;
}) {
  await execute(sql.delete_oauth_records_by_grant_id, { model, grant_id });
}

/** Deletes a grant and everything issued for it. */
export async function deleteOauthGrant(grant_id: string) {
  await execute(sql.delete_oauth_grant, { grant_id });
}

/** The user's grants that have not expired, newest first. */
export async function selectOauthGrantsForUser(user_id: string): Promise<OauthRecord[]> {
  return await queryRows(sql.select_oauth_grants_for_user, { user_id }, OauthRecordSchema);
}

/** Records the approved client's display name on the grant for the user's settings page. */
export async function updateOauthGrantClientName({
  id,
  client_name,
}: {
  id: string;
  client_name: string | null;
}) {
  await execute(sql.update_oauth_grant_client_name, { id, client_name });
}

export async function deleteExpiredOauthRecords() {
  await execute(sql.delete_expired_oauth_records, {});
}

/** Deletes other grants and tokens for the same user and client when re-approving. */
export async function deleteOauthGrantsForUserAndClient({
  user_id,
  client_id,
  keep_grant_id,
}: {
  user_id: string;
  client_id: string;
  keep_grant_id: string;
}) {
  await execute(sql.delete_oauth_grants_for_user_and_client, {
    user_id,
    client_id,
    keep_grant_id,
  });
}

/**
 * Deletes one of the user's grants and everything issued for it, which ends that connection at
 * once. Returns false if the user has no such grant.
 */
export async function deleteOauthGrantForUser({ id, user_id }: { id: string; user_id: string }) {
  return (await execute(sql.delete_oauth_grant_for_user, { id, user_id })) === 1;
}
