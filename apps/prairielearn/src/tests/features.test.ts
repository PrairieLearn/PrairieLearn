import { afterAll, assert, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { execute } from '@prairielearn/postgres';

import { FeatureManager } from '../lib/features/manager.js';
import { selectOrInsertCourseByPath } from '../models/course.js';

import * as helperCourse from './helperCourse.js';
import * as helperDb from './helperDb.js';
import { withConfig } from './utils/config.js';

describe('features', () => {
  beforeAll(async function () {
    await helperDb.before();
    await helperCourse.syncCourse();
    await execute('INSERT INTO users (name, uid) VALUES ($name, $uid);', {
      name: 'Test User',
      uid: 'test@example.com',
    });
  });

  beforeEach(async () => {
    await execute('DELETE FROM feature_grants');
  });

  afterAll(async function () {
    await helperDb.after();
  });

  it('enables and disables a global feature flag', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);

    await features.enable('test:example-feature-flag');
    assert.isTrue(await features.enabled('test:example-feature-flag'));
    assert.isTrue(await features.enabled('test:example-feature-flag', { institution_id: '1' }));
    assert.isTrue(await features.enabled('test:example-feature-flag', { user_id: '1' }));

    await features.disable('test:example-feature-flag');
    assert.isFalse(await features.enabled('test:example-feature-flag'));
  });

  it('enables and disables a feature flag for an institution', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);
    const context = { institution_id: '1' };

    await features.enable('test:example-feature-flag', context);
    assert.isTrue(await features.enabled('test:example-feature-flag', context));
    assert.isFalse(await features.enabled('test:example-feature-flag'));

    await features.disable('test:example-feature-flag', context);
    assert.isFalse(await features.enabled('test:example-feature-flag', context));
  });

  it('enables and disables a feature flag for a course', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);
    const context = { institution_id: '1', course_id: '1' };

    await features.enable('test:example-feature-flag', context);
    assert.isTrue(await features.enabled('test:example-feature-flag', context));
    assert.isFalse(await features.enabled('test:example-feature-flag'));

    await features.disable('test:example-feature-flag', context);
    assert.isFalse(await features.enabled('test:example-feature-flag', context));
  });

  it('enables and disables a feature flag for a course instance', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);
    const context = { institution_id: '1', course_id: '1', course_instance_id: '1' };

    await features.enable('test:example-feature-flag', context);
    assert.isTrue(await features.enabled('test:example-feature-flag', context));
    assert.isFalse(await features.enabled('test:example-feature-flag'));

    await features.disable('test:example-feature-flag', context);
    assert.isFalse(await features.enabled('test:example-feature-flag', context));
  });

  it('enables and disables a feature flag for a user', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);
    const context = { user_id: '1' };

    await features.enable('test:example-feature-flag', context);
    assert.isTrue(await features.enabled('test:example-feature-flag', context));

    await features.disable('test:example-feature-flag', context);
    assert.isFalse(await features.enabled('test:example-feature-flag', context));
  });

  it('enables and disables a feature flag for a user in a course instance', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);
    const context = { institution_id: '1', course_id: '1', course_instance_id: '1', user_id: '1' };

    await features.enable('test:example-feature-flag', context);
    assert.isTrue(await features.enabled('test:example-feature-flag', context));
    assert.isFalse(await features.enabled('test:example-feature-flag', { user_id: '1' }));

    await features.disable('test:example-feature-flag', context);
    assert.isFalse(await features.enabled('test:example-feature-flag', context));
    assert.isFalse(await features.enabled('test:example-feature-flag', { user_id: '1' }));
  });

  it('disables a feature for a specific context', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);

    await features.enable('test:example-feature-flag', { institution_id: '1' });
    await features.disable('test:example-feature-flag', { institution_id: '1', course_id: '1' });

    assert.isTrue(await features.enabled('test:example-feature-flag', { institution_id: '1' }));
    assert.isFalse(
      await features.enabled('test:example-feature-flag', {
        institution_id: '1',
        course_id: '1',
      }),
    );
    assert.isFalse(
      await features.enabled('test:example-feature-flag', {
        institution_id: '1',
        course_id: '1',
        course_instance_id: '1',
      }),
    );

    await features.enable('test:example-feature-flag', {
      institution_id: '1',
      course_id: '1',
      course_instance_id: '1',
    });

    assert.isTrue(
      await features.enabled('test:example-feature-flag', {
        institution_id: '1',
        course_id: '1',
        course_instance_id: '1',
      }),
    );
  });

  it('resolves course and institution grants independently for each course in a batch', async () => {
    const name = 'test:example-feature-flag';
    const features = new FeatureManager([name]);
    const other = await selectOrInsertCourseByPath('second-course');
    const ids = ['1', other.id];
    const context = { institution_id: '1', course_id: '1' };
    await features.disable(name);
    await features.enable(name, { institution_id: '1' });
    await features.disable(name, context);
    await features.enable(name, { ...context, user_id: '1' });
    await features.enable(name, { ...context, course_instance_id: '1' });

    assert.sameMembers([...(await features.enabledCourseIds(name, ids))], [other.id]);
    await features.runWithGlobalOverrides({ [name]: false }, async () => {
      assert.isEmpty(await features.enabledCourseIds(name, ids));
      await features.runWithOverrides({ [name]: true }, async () => {
        assert.sameMembers([...(await features.enabledCourseIds(name, ids))], ids);
      });
    });
  });

  it('enables a feature flag via course options', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);
    const context = { institution_id: '1', course_id: '1' };

    await execute('UPDATE courses SET options = $options WHERE id = 1', {
      options: {
        devModeFeatures: { 'test:example-feature-flag': true },
      },
    });
    assert.isTrue(await features.enabled('test:example-feature-flag', context));
    assert.isTrue((await features.enabledCourseIds('test:example-feature-flag', ['1'])).has('1'));

    await execute('UPDATE courses SET options = $options WHERE id = 1', {
      options: {},
    });
    assert.isFalse(await features.enabled('test:example-feature-flag', context));
  });

  it('allows DB grants to override config-enabled features', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);

    await withConfig({ features: { 'test:example-feature-flag': true } }, async () => {
      // Config enables the feature globally.
      assert.isTrue(await features.enabled('test:example-feature-flag'));
      assert.isTrue((await features.enabledCourseIds('test:example-feature-flag', ['1'])).has('1'));

      // A global DB disable should override the config.
      await features.disable('test:example-feature-flag');
      assert.isFalse(await features.enabled('test:example-feature-flag'));
      assert.isEmpty(await features.enabledCourseIds('test:example-feature-flag', ['1']));

      // A scoped DB disable should also override the config for that scope.
      await features.delete('test:example-feature-flag');
      await features.disable('test:example-feature-flag', { institution_id: '1' });
      assert.isFalse(await features.enabled('test:example-feature-flag', { institution_id: '1' }));
      // But the config should still apply for contexts without a DB grant.
      assert.isTrue(await features.enabled('test:example-feature-flag'));
    });
  });

  it('allows DB grants to override config-disabled features', async () => {
    const features = new FeatureManager(['test:example-feature-flag']);

    await withConfig({ features: { 'test:example-feature-flag': false } }, async () => {
      // Config disables the feature globally.
      assert.isFalse(await features.enabled('test:example-feature-flag'));

      // A global DB enable should override the config.
      await features.enable('test:example-feature-flag');
      assert.isTrue(await features.enabled('test:example-feature-flag'));
    });
  });

  it('validates and typechecks feature flags', async () => {
    const features = new FeatureManager(['valid']);

    await expect(features.enable('valid')).resolves.not.toThrow();

    // @ts-expect-error -- Invalid feature flag name.
    await expect(features.enable('invalid')).rejects.toThrow();
  });
});
