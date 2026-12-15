import { renderHtml } from '@prairielearn/react';

import { TagBadgeList } from '../../components/TagBadge.js';
import { TopicBadge } from '../../components/TopicBadge.js';
import type { Course } from '../../lib/db-types.js';

import type { PublicQuestionDetails } from './publicQuestionPreview.types.js';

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
    <details>
      <summary id="about-this-question" className="card-header rounded-0">
        About this question
      </summary>
      <div className="card-body table-responsive border-bottom">
        <table
          className="table table-sm table-borderless two-column-description mb-0"
          aria-labelledby="about-this-question"
        >
          <tbody>
            <tr>
              <th scope="row">Topic</th>
              <td>
                {details.topic ? (
                  <TopicBadge topic={details.topic} />
                ) : (
                  <span className="text-muted">No topic assigned</span>
                )}
              </td>
            </tr>
            <tr>
              <th scope="row">Tags</th>
              <td>
                {details.tags.length ? (
                  <TagBadgeList tags={details.tags} />
                ) : (
                  <span className="text-muted">No tags</span>
                )}
              </td>
            </tr>
            <tr>
              <th scope="row">Source course</th>
              <td>
                {title && code && title !== code
                  ? `${title} (${code})`
                  : title || code || course.sharing_name || 'Example course'}
              </td>
            </tr>
            <tr>
              <th scope="row">Institution</th>
              <td>{details.institution_name}</td>
            </tr>
            <tr>
              <th scope="row">Reuse options</th>
              <td>
                {copy && <div>Copy an editable version into your course.</div>}
                {link && <div>Link to the original question from your course.</div>}
                {!copy && !link && 'Preview only'}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>,
  );
}
