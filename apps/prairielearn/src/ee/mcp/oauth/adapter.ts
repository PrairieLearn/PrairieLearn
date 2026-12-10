import * as crypto from 'node:crypto';

import { type Adapter, type AdapterPayload, errors } from 'oidc-provider';

import { IdSchema } from '@prairielearn/zod';

import {
  consumeOauthRecord,
  consumeRefreshToken,
  deleteOauthGrant,
  deleteOauthRecord,
  deleteOauthRecordsByGrantId,
  selectOptionalOauthRecord,
  selectOptionalOauthRecordBySessionUid,
  upsertOauthRecord,
  upsertRefreshToken,
} from '../../models/oauth-record.js';

// The library asks for an adapter per kind of record. Any other kind belongs to a feature that is
// turned off, some of which need guarantees this adapter does not make, so it is refused.
const MODELS = new Set([
  'AccessToken',
  'AuthorizationCode',
  'Client',
  'Grant',
  'Interaction',
  'RefreshToken',
  'Session',
]);

// The ID of one of these is the value its holder presents to get access, so only its hash is
// stored, and the copy the library puts in the payload (`jti`) is left out. A session's or
// interaction's ID is also presented, but in a cookie the library signs, so the ID alone is no use.
const HASHED_ID_MODELS = new Set(['AccessToken', 'AuthorizationCode', 'RefreshToken']);

// A replaced refresh token works for up to 30s until the new token is used, and retrying it
// replaces the superseded unconsumed token so the chain cannot fork.
const REFRESH_TOKEN_REUSE_GRACE_SECONDS = 30;

/** Stores the oidc-provider library's records in `oauth_records`. */
export class OauthRecordAdapter implements Adapter {
  private readonly hashed: boolean;
  private readonly reuseGraceSeconds: number;

  constructor(private readonly model: string) {
    if (!MODELS.has(model)) throw new Error(`OAuth record kind ${model} is not supported`);
    this.hashed = HASHED_ID_MODELS.has(model);
    this.reuseGraceSeconds = model === 'RefreshToken' ? REFRESH_TOKEN_REUSE_GRACE_SECONDS : 0;
  }

  private key(id: string) {
    return {
      model: this.model,
      id: this.hashed ? crypto.createHash('sha256').update(id, 'utf8').digest('hex') : id,
    };
  }

  async upsert(id: string, payload: AdapterPayload, expiresIn: number) {
    if (this.model === 'Client' || !expiresIn) {
      throw new Error(`OAuth record ${this.model} requires a non-zero expiration`);
    }
    const { jti: _jti, ...stored } = payload;
    const key = this.key(id);
    const record = {
      id: key.id,
      payload: this.hashed ? stored : payload,
      grant_id: payload.grantId ?? null,
      session_uid: payload.uid ?? null,
      // Accounts are PrairieLearn users, so the account ID is the user's ID.
      user_id: payload.accountId == null ? null : IdSchema.parse(payload.accountId),
      expires_at: new Date(Date.now() + expiresIn * 1000),
    };
    if (this.model === 'RefreshToken') {
      await upsertRefreshToken(record);
      return;
    }
    await upsertOauthRecord({ model: this.model, ...record });
  }

  async find(id: string): Promise<AdapterPayload | undefined> {
    // Clients resolve from CIMD metadata documents, not database rows.
    if (this.model === 'Client') return undefined;
    const record = await selectOptionalOauthRecord(this.key(id));
    if (!record) return undefined;
    // The library treats any `consumed` record as reused, so one within its grace period is
    // reported as unused.
    const consumedAt = record.consumed_at?.getTime();
    const reused =
      consumedAt !== undefined && Date.now() - consumedAt >= this.reuseGraceSeconds * 1000;
    return {
      ...record.payload,
      jti: id,
      ...(reused && { consumed: Math.floor(consumedAt / 1000) }),
    };
  }

  // Method name is required by oidc-provider's Adapter interface (Session.uid, not users.uid).
  // Only sessions are looked up this way, and their payloads are stored whole.
  async findByUid(uid: string): Promise<AdapterPayload | undefined> {
    const record = await selectOptionalOauthRecordBySessionUid({
      model: this.model,
      session_uid: uid,
    });
    return record?.payload;
  }

  async findByUserCode(): Promise<undefined> {
    throw new Error('The device flow is not supported');
  }

  async consume(id: string) {
    // Two uses at once both pass the library's own check, so outside the grace period the second
    // is caught here, where it is atomic, and handled as the library handles any reuse.
    const key = this.key(id);
    const consumed =
      this.model === 'RefreshToken'
        ? await consumeRefreshToken({ id: key.id, reuse_grace_seconds: this.reuseGraceSeconds })
        : await consumeOauthRecord({ ...key, reuse_grace_seconds: this.reuseGraceSeconds });
    if (consumed) {
      return;
    }
    const record = await selectOptionalOauthRecord(key);
    if (record?.grant_id) await deleteOauthGrant(record.grant_id);
    throw new errors.InvalidGrant(`${this.model} was already used`);
  }

  async destroy(id: string) {
    await deleteOauthRecord(this.key(id));
  }

  async revokeByGrantId(grantId: string) {
    await deleteOauthRecordsByGrantId({ model: this.model, grant_id: grantId });
  }
}
