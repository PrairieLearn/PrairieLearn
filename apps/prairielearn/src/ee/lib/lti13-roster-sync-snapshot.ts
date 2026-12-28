import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

import { EnumEnrollmentStatusSchema, type Lti13RosterSyncOperation } from '../../lib/db-types.js';

import { getUsableLti13Uin } from './lti13-identity.js';

// These documents are stored in `lti13_roster_sync_operations`. To change the shape of one, add a
// schema with a new `schema_version` to its union, since operations that are pending during a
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
  /** The body of each NRPS response, exactly as the LMS sent it. */
  pages: z.unknown().array(),
});

export const RosterSyncSnapshotSchema = z.object({
  roster: z.discriminatedUnion('schema_version', [RosterV1Schema]),
  roster_data: z.discriminatedUnion('schema_version', [RosterDataV1Schema]),
});
export type RosterSyncSnapshot = z.infer<typeof RosterSyncSnapshotSchema>;

/**
 * Validates an operation's stored roster documents, which must be done before previewing or
 * applying it. This fails if a document is missing or its version is no longer supported, in
 * which case the operation can't be applied.
 */
export function parseRosterSyncSnapshot(
  operation: Lti13RosterSyncOperation,
): z.ZodSafeParseResult<RosterSyncSnapshot> {
  return RosterSyncSnapshotSchema.safeParse(operation);
}

/** One proposed change, as it was when the instructor reviewed it. */
export const RosterSyncReviewedChangeSchema = z.strictObject({
  action: z.enum(['invite', 'offer_reinvite', 'cancel_invitation', 'remove']),
  /** The student's LTI account ID. Null if they weren't on the roster. */
  sub: z.string().nullable(),
  /** Null if the student had no enrollment. Changes are never proposed for guests. */
  enrollment: z.strictObject({ id: IdSchema, status: EnumEnrollmentStatusSchema }).nullable(),
  approved: z.boolean(),
});
export type RosterSyncReviewedChange = z.infer<typeof RosterSyncReviewedChangeSchema>;

const RosterSyncReviewDecisionsSchema = z.strictObject({
  schema_version: z.literal(1),
  changes: RosterSyncReviewedChangeSchema.array(),
});
export type RosterSyncReviewDecisions = z.infer<typeof RosterSyncReviewDecisionsSchema>;
