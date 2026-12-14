import { AsyncLocalStorage } from 'node:async_hooks';

import { z } from 'zod';

import { execute, loadSqlEquiv, queryOptionalScalar, queryRows } from '@prairielearn/postgres';

import { selectCourseById } from '../../models/course.js';
import type { CourseJson } from '../../schemas/infoCourse.js';
import { config } from '../config.js';
import { CourseSchema } from '../db-types.js';

const sql = loadSqlEquiv(import.meta.url);

const CourseFeatureGrantSchema = CourseSchema.pick({ id: true, options: true }).extend({
  enabled: z.boolean().nullable(),
});

interface UnvalidatedFeatureContext {
  institution_id?: string | null;
  course_id?: string | null;
  course_instance_id?: string | null;
  user_id?: string | null;
}

const CONTEXT_HIERARCHY = ['institution_id', 'course_id', 'course_instance_id'] as const;
const DEFAULT_CONTEXT = {
  institution_id: null,
  course_id: null,
  course_instance_id: null,
  user_id: null,
};

export type FeatureOverrides = Record<string, boolean>;

type EmptyContext = Record<string, never>;

interface UserContext {
  user_id: string;
}

interface InstitutionContext extends Partial<UserContext> {
  institution_id: string;
}

interface CourseContext extends InstitutionContext {
  course_id: string;
}

interface CourseInstanceContext extends CourseContext {
  course_instance_id: string;
}

type FeatureContext =
  | EmptyContext
  | UserContext
  | InstitutionContext
  | CourseContext
  | CourseInstanceContext;

function devModeFeatureEnabled(name: string, options: CourseJson['options'] | null): boolean {
  const features = options?.devModeFeatures;
  // Older courses list enabled features in an array.
  return Array.isArray(features) ? features.includes(name) : (features?.[name] ?? false);
}

export class FeatureManager<FeatureName extends string> {
  features: Set<FeatureName>;
  als: AsyncLocalStorage<FeatureOverrides>;
  globalOverrides: FeatureOverrides = {};

  constructor(features: readonly FeatureName[]) {
    features.forEach((feature) => {
      if (!/^[a-z0-9:_-]+$/.test(feature)) {
        throw new Error(`Invalid feature name: ${feature}`);
      }
    });
    this.features = new Set(features);
    this.als = new AsyncLocalStorage<FeatureOverrides>();
  }

  private validateFeature(name: FeatureName, context: UnvalidatedFeatureContext) {
    if (!this.features.has(name)) {
      throw new Error(`Unknown feature: ${name}`);
    }
    this.validateContext(context);
  }

  hasFeature(feature: string): feature is FeatureName {
    return this.features.has(feature as FeatureName);
  }

  allFeatures() {
    return [...this.features];
  }

  private getOverride(name: FeatureName): boolean | undefined {
    return this.als.getStore()?.[name] ?? this.globalOverrides[name];
  }

  /**
   * Checks if the given feature is enabled for the given context.
   *
   * @param name The name of the feature.
   * @param context A context to use when evaluating the feature.
   * @returns Whether or not the feature is enabled
   */
  async enabled(name: FeatureName, context: UnvalidatedFeatureContext = {}): Promise<boolean> {
    this.validateFeature(name, context);

    const override = this.getOverride(name);
    if (override != null) return override;

    const featureIsEnabled = await queryOptionalScalar(
      sql.is_feature_enabled,
      {
        name,
        ...DEFAULT_CONTEXT,
        ...context,
      },
      z.boolean(),
    );

    // If the DB has a matching grant, use it (whether enabling or disabling).
    if (featureIsEnabled != null) return featureIsEnabled;

    // Allow config to globally enable or disable a feature. This acts as a
    // default when no DB grant matches the given context.
    if (name in config.features) return config.features[name];

    // Allow features to be enabled in dev mode via `options.devModeFeatures`
    // in `infoCourse.json`.
    if (config.devMode && context.course_id != null) {
      const course = await selectCourseById(context.course_id);
      return devModeFeatureEnabled(name, course.options);
    }

    // Default to disabled if not explicitly enabled by a specific grant, config,
    // or course options.
    return false;
  }

  /** Resolves a feature for a batch of source courses in their own institution contexts. */
  async enabledCourseIds(name: FeatureName, courseIds: string[]): Promise<Set<string>> {
    this.validateFeature(name, {});
    const override = this.getOverride(name);
    if (courseIds.length === 0) return new Set();
    if (override != null) return new Set(override ? courseIds : []);

    const courses = await queryRows(
      sql.select_course_feature_grants,
      { name, course_ids: courseIds, dev_mode: config.devMode },
      CourseFeatureGrantSchema,
    );
    const configured = name in config.features ? config.features[name] : undefined;
    return new Set(
      courses
        .filter(
          (course) => course.enabled ?? configured ?? devModeFeatureEnabled(name, course.options),
        )
        .map((course) => course.id),
    );
  }

  /**
   * Checks if the given feature is enabled based on the context derived from locals populated from
   * middlewares.
   *
   * @param name The name of the feature.
   * @param locals The locals field authenticated and populated by middlewares.
   * @returns Whether or not the feature is enabled
   */
  async enabledFromLocals(
    name: FeatureName,
    locals: {
      institution?: { id: string };
      course?: { id: string };
      course_instance?: { id: string };
      authn_user?: { id: string };
    },
  ): Promise<boolean> {
    const user_context = locals.authn_user && { user_id: locals.authn_user.id };
    if (!locals.institution) {
      return this.enabled(name, user_context);
    } else if (!locals.course) {
      return this.enabled(name, {
        institution_id: locals.institution.id,
        ...user_context,
      });
    } else if (!locals.course_instance) {
      return this.enabled(name, {
        institution_id: locals.institution.id,
        course_id: locals.course.id,
        ...user_context,
      });
    } else {
      return this.enabled(name, {
        institution_id: locals.institution.id,
        course_id: locals.course.id,
        course_instance_id: locals.course_instance.id,
        ...user_context,
      });
    }
  }

  /**
   * Enables the feature for the given context.
   *
   * @param name The name of the feature.
   * @param context The context for which the feature should be enabled.
   */
  async enable(name: FeatureName, context: FeatureContext = {}) {
    this.validateFeature(name, context);
    await execute(sql.update_feature_grant_enabled, {
      name,
      enabled: true,
      ...DEFAULT_CONTEXT,
      ...context,
    });
  }

  /**
   * Disables the feature for the given context.
   *
   * @param name The name of the feature.
   * @param context The context for which the feature should be disabled.
   */
  async disable(name: FeatureName, context: FeatureContext = {}) {
    this.validateFeature(name, context);
    await execute(sql.update_feature_grant_enabled, {
      name,
      enabled: false,
      ...DEFAULT_CONTEXT,
      ...context,
    });
  }

  /**
   * Deletes the feature grant that exactly matches the given context, if any.
   *
   * @param name The name of the feature.
   * @param context The context for which the feature grant should be deleted.
   */
  async delete(name: FeatureName, context: FeatureContext = {}) {
    this.validateFeature(name, context);
    await execute(sql.delete_feature, { name, ...DEFAULT_CONTEXT, ...context });
  }

  /**
   * Runs the given function with a set of feature overrides persisted in
   * {@link AsyncLocalStorage}. This allows for a feature to be enabled or
   * disabled in the context of a single request.
   */
  runWithOverrides<T>(overrides: FeatureOverrides, fn: () => T): T {
    return this.als.run(overrides, fn);
  }

  /**
   * Globally sets the given feature overrides and automatically cleans them up
   * once the provided function has executed.
   *
   * Note that this should generally only be used in tests. If used while serving
   * actual requests, this will have unintended behavior since the overrides will
   * apply to all code that is running at the same time.
   */
  async runWithGlobalOverrides<T>(overrides: FeatureOverrides, fn: () => Promise<T>): Promise<T> {
    const originalGlobalOverrides = this.globalOverrides;
    this.globalOverrides = { ...originalGlobalOverrides, ...overrides };
    try {
      return await fn();
    } finally {
      this.globalOverrides = originalGlobalOverrides;
    }
  }

  validateContext(context: UnvalidatedFeatureContext): FeatureContext {
    let hasAllParents = true;
    CONTEXT_HIERARCHY.forEach((key, index) => {
      const hasKey = !!context[key];
      if (hasKey && !hasAllParents) {
        const missingKeys = CONTEXT_HIERARCHY.slice(0, index - 1);
        throw new Error(`Missing required context keys: ${missingKeys.join(', ')}`);
      }
      hasAllParents = hasKey;
    });
    return context as FeatureContext;
  }
}
