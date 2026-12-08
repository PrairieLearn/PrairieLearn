import { renderHtml } from '@prairielearn/react';

import { TagBadgeList } from '../../components/TagBadge.js';
import { TopicBadge } from '../../components/TopicBadge.js';
import type { Course } from '../../lib/db-types.js';

import type { PublicQuestionDetails } from './publicQuestionPreview.js';

export function AboutThisQuestion({
  course,
  details,
}: {
  course: Course;
  details: PublicQuestionDetails;
}) {
  const title = course.title?.trim();
  const code = course.short_name?.trim();
  const { copy, link } = details.reuseOptions;
  return renderHtml(
    <details className="border-bottom px-3 py-2">
      <summary>About this question</summary>
      <dl className="row mt-2 mb-0">
        <dt className="col-sm-3">Topic</dt>
        <dd className="col-sm-9">
          {details.topic ? <TopicBadge topic={details.topic} /> : 'No topic assigned'}
        </dd>
        <dt className="col-sm-3">Tags</dt>
        <dd className="col-sm-9">
          {details.tags.length ? <TagBadgeList tags={details.tags} /> : 'No tags'}
        </dd>
        <dt className="col-sm-3">Source course</dt>
        <dd className="col-sm-9">
          {title && code && title !== code
            ? `${title} (${code})`
            : title || code || course.sharing_name || 'Example course'}
        </dd>
        <dt className="col-sm-3">Institution</dt>
        <dd className="col-sm-9">{details.institution_name}</dd>
        <dt className="col-sm-3">Reuse options</dt>
        <dd className="col-sm-9 mb-0">
          {copy && <div>Copy an editable version into your course.</div>}
          {link && <div>Link to the original question from your course.</div>}
          {!copy && !link && 'Preview only'}
        </dd>
      </dl>
    </details>,
  );
}
