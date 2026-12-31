import { z } from 'zod';

import { getUsableLti13Uin } from './lti13-identity.js';

// These documents are stored in `lti13_roster_sync_operations`. To change the shape of one, add a
// schema with a new `schema_version` and accept both, since operations that are pending during a
// deploy still have the old shape. Objects are strict so that a version's shape can't drift.

const RosterV1Schema = z.strictObject({
  schema_version: z.literal(1),
  /** The active students in the LMS course, each with an unambiguous identity. */
  members: z
    .strictObject({
      sub: z.string().min(1),
      uin: z.string().refine((uin) => getUsableLti13Uin(uin) !== null, 'UIN is not usable'),
      name: z.string().nullable(),
      email: z.string().nullable(),
    })
    .array()
    .refine(
      (members) => new Set(members.map((member) => member.sub)).size === members.length,
      'Roster contains duplicate subs',
    )
    .refine(
      (members) => new Set(members.map((member) => member.uin)).size === members.length,
      'Roster contains duplicate UINs',
    ),
});

const RosterDataV1Schema = z.strictObject({
  schema_version: z.literal(1),
  /** Parsed NRPS response bodies, including vendor-specific fields. */
  pages: z.unknown().array(),
});

/**
 * An operation's stored roster documents. Parse an operation with this before previewing or
 * applying it. If that fails, a document is missing or its version is no longer supported, so
 * the operation can't be applied.
 */
export const RosterSyncSnapshotSchema = z.object({
  roster: RosterV1Schema,
  roster_data: RosterDataV1Schema,
});
export type RosterSyncSnapshot = z.infer<typeof RosterSyncSnapshotSchema>;
