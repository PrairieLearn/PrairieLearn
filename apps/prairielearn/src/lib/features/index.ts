import { FeatureManager } from './manager.js';

const featureNames = [
  'course-instance-billing',
  'enforce-plan-grants-for-questions',

  // Should only be applied to courses/institutions.
  'question-sharing', // This also controls course instance sharing.
  'consume-public-questions',
  'partial-course-sync',
  'ai-grading',
  'ai-submission-grouping',
  'disable-public-workspaces',
  'printable-assessments',
  'submission-file-annotations',
  'manual-grading-drafts',

  // Should be applied to courses only.
  'ai-question-generation-course-toggle',

  // Should be applied to institutions or users (and courses only to opt out).
  'mcp-server',

  // Can be applied to any context.
  'course-agent',
  'ai-question-generation',
  'rich-text-editor',
  'question-hosting-update',
  'unsaved-submissions-collection',
  'unsaved-submissions-ui',
  // Enable only after all grading result consumers support recovered
  // submissions on closed questions.
  'unsaved-submissions-instructor-promotion',

  // LTI 1.1. Deprecated so keep scope to course instance, where possible.
  'lti11',
] as const;

const features = new FeatureManager(featureNames);

export type FeatureName = (typeof featureNames)[number];

export { features };
