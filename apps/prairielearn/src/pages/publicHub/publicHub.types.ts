import { z } from 'zod';

import { IdSchema } from '@prairielearn/zod';

export const hubCollectionSections = ['assessments', 'offerings'] as const;
export type HubCollectionSection = (typeof hubCollectionSections)[number];

export const HubCollectionResultsSchema = z.object({
  total: z.int().nonnegative(),
  entries: z.array(
    z.object({
      course_instance_id: IdSchema,
      assessment_id: IdSchema.nullable(),
      title: z.string(),
      course_name: z.string(),
      institution_name: z.string(),
      offering_name: z.string().nullable(),
    }),
  ),
});
export type HubCollectionResults = z.infer<typeof HubCollectionResultsSchema>;

const HubQuestionTypeSchema = z.enum(['template', 'element', 'autograder']);
export type HubQuestionType = z.infer<typeof HubQuestionTypeSchema>;
export const HubTypeFilterSchema = z.enum(['all', ...HubQuestionTypeSchema.options]);
export const HubReuseFilterSchema = z.enum(['all', 'copy', 'reference']);
export interface HubFilters {
  q: string;
  topic: string;
  reuse: z.infer<typeof HubReuseFilterSchema>;
  course?: string;
  institution?: string;
  type: z.infer<typeof HubTypeFilterSchema>;
}

const HubQuestionSchema = z.object({
  id: IdSchema,
  course_id: IdSchema,
  title: z.string(),
  type: HubQuestionTypeSchema,
});
export const HubResultsSchema = z.object({
  questions: z.array(HubQuestionSchema),
  counts: z.record(HubTypeFilterSchema, z.int().nonnegative()),
  topics: z.array(z.string()),
});
export type HubResults = z.infer<typeof HubResultsSchema>;

export function publicHubUrl({
  q,
  topic,
  reuse,
  course,
  institution,
  type,
  page = 1,
}: HubFilters & { page?: number }) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (topic) params.set('topic', topic);
  if (reuse !== 'all') params.set('reuse', reuse);
  if (course) params.set('course', course);
  if (institution) params.set('institution', institution);
  if (type !== 'all') params.set('type', type);
  if (page > 1) params.set('page', String(page));
  return params.size ? `/pl/public/hub?${params}` : '/pl/public/hub';
}

export function publicHubCollectionUrl(section: HubCollectionSection, search = '', page = 1) {
  const params = new URLSearchParams();
  if (search) params.set('q', search);
  if (page > 1) params.set('page', String(page));
  const path = `/pl/public/hub/${section}`;
  return params.size ? `${path}?${params}` : path;
}
