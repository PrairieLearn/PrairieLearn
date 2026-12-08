import { html } from '@prairielearn/html';
import { renderHtml } from '@prairielearn/react';

import { Modal } from '../../components/Modal.js';
import { TagBadgeList } from '../../components/TagBadge.js';
import { TopicBadge } from '../../components/TopicBadge.js';
import type { Course } from '../../lib/db-types.js';

import type { PublicQuestionDetails } from './publicQuestionPreview.js';

export function AboutThisQuestionModal({
  course,
  details,
}: {
  course: Course;
  details: PublicQuestionDetails;
}) {
  const title = course.title?.trim();
  const code = course.short_name?.trim();
  const { copy, link } = details.reuseOptions;
  return Modal({
    id: 'aboutThisQuestionModal',
    title: 'About this question',
    size: 'default',
    form: false,
    body: renderHtml(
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
      </dl>,
    ),
    footer: html`<button type="button" class="btn btn-secondary" data-bs-dismiss="modal">
      Close
    </button>`,
  });
}
