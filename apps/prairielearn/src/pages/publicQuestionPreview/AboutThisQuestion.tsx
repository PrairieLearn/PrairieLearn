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
    <section className="card mb-3" aria-labelledby="about-question-heading">
      <div className="card-header">
        <h2 id="about-question-heading">About this question</h2>
      </div>
      <div className="card-body">
        <dl className="mb-0">
          <dt>Topic</dt>
          <dd>{details.topic ? <TopicBadge topic={details.topic} /> : 'No topic assigned'}</dd>
          <dt>Tags</dt>
          <dd>{details.tags.length ? <TagBadgeList tags={details.tags} /> : 'No tags'}</dd>
          <dt>Source course</dt>
          <dd>
            {title && code && title !== code
              ? `${title} (${code})`
              : title || code || course.sharing_name || 'Example course'}
          </dd>
          <dt>Institution</dt>
          <dd>{details.institution_name}</dd>
          <dt>Reuse options</dt>
          <dd className="mb-0">
            {copy && <div>Copy an editable version into your course.</div>}
            {link && <div>Link to the original question from your course.</div>}
            {!copy && !link && 'Preview only'}
          </dd>
        </dl>
        {(copy || link) && (
          <button
            type="button"
            className="btn btn-primary mt-3"
            data-bs-toggle="modal"
            data-bs-target="#copyQuestionModal"
          >
            Add to course
          </button>
        )}
      </div>
    </section>,
  );
}
