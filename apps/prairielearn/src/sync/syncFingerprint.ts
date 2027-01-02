import { isDeepStrictEqual } from 'node:util';

import { config } from '../lib/config.js';
import type { Course, SyncFingerprint } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { CourseJsonSchema } from '../schemas/index.js';

import { loadInfoFile } from './course-db.js';

// Bump when a schema default, a synced field, or a validation changes the
// metadata or diagnostics that unchanged course files would produce. See AGENTS.md.
const SYNC_VERSION = 10;

/** Includes external inputs that can change persisted metadata or sync diagnostics. */
export async function getSyncFingerprint(
  course: Pick<Course, 'id' | 'path' | 'institution_id'>,
): Promise<SyncFingerprint | null> {
  const context = { course_id: course.id, institution_id: course.institution_id };
  if (!(await features.enabled('partial-course-sync', context))) return null;
  const info = await loadInfoFile<unknown>({
    coursePath: course.path,
    filePath: 'infoCourse.json',
  });
  const parsed = CourseJsonSchema.safeParse(info?.data);
  const declarations = parsed.success ? (parsed.data.options.devModeFeatures ?? {}) : {};
  const declaredNames = Array.isArray(declarations) ? declarations : Object.keys(declarations);
  const names = new Set(['question-sharing', 'consume-public-questions', ...declaredNames]);
  const enabledFeatures: Record<string, boolean> = {};
  const unknownFeatures: string[] = [];
  await Promise.all(
    [...names].sort().map(async (name) => {
      if (features.hasFeature(name)) {
        enabledFeatures[name] = await features.enabled(name, context);
      } else {
        unknownFeatures.push(name);
      }
    }),
  );
  return {
    version: SYNC_VERSION,
    features: enabledFeatures,
    unknownFeatures: unknownFeatures.sort(),
    checkSharingOnSync: config.checkSharingOnSync,
    checkAccessRulesExamUuid: config.checkAccessRulesExamUuid,
    checkInstitutionsOnSync: config.checkInstitutionsOnSync,
    externalGradingMaximumTimeout: config.externalGradingMaximumTimeout,
    devMode: config.devMode,
    chunksGenerator: config.chunksGenerator,
  };
}

/** A missing or unrecognized stored fingerprint requires metadata to be reprocessed. */
export function changedSyncFingerprintKeys(
  previous: SyncFingerprint | null,
  current: SyncFingerprint,
): string[] {
  if (!previous) return ['missing fingerprint'];
  const keys = Object.keys(current) as (keyof SyncFingerprint)[];
  return keys.filter((key) => !isDeepStrictEqual(previous[key], current[key]));
}
