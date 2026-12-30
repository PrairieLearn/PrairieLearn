import { html } from '@prairielearn/html';

import { AssessmentModuleHeadingHtml } from '../../components/AssessmentModuleHeading.js';
import { AssessmentSetHeadingHtml } from '../../components/AssessmentSetHeading.js';
import { IssueBadgeHtml } from '../../components/IssueBadge.js';
import type { NavSubPage } from '../../components/Navbar.types.js';
import { SyncProblemButtonHtml } from '../../components/SyncProblemButton.js';
import { idsEqual } from '../../lib/id.js';
import type { AssessmentRow } from '../../models/assessment.js';

export function AssessmentSwitcher({
  assessmentRows,
  assessmentsGroupBy,
  currentAssessmentId,
  courseInstanceId,
  targetSubPage,
}: {
  assessmentRows: AssessmentRow[];
  assessmentsGroupBy: 'Set' | 'Module';
  currentAssessmentId: string;
  courseInstanceId: string;
  /** The subPage that assessment links should redirect to. */
  targetSubPage?: NavSubPage;
}) {
  return html`
    <div id="assessment-switcher-container" class="d-flex flex-column">
      ${assessmentRows.map((row, index) => {
        const assessmentUrl = `/pl/course_instance/${courseInstanceId}/instructor/assessment/${row.id}/${targetSubPage ?? ''}`;

        const isActive = idsEqual(currentAssessmentId, row.id);

        return html`
          ${
            row.start_new_assessment_group
              ? html`
                  <div class="fw-bold ${index === 0 ? 'mt-0' : 'mt-3'}">
                    ${
                      assessmentsGroupBy === 'Set'
                        ? AssessmentSetHeadingHtml({ assessment_set: row.assessment_set })
                        : AssessmentModuleHeadingHtml({
                            assessment_module: row.assessment_module,
                          })
                    }
                  </div>
                `
              : ''
          }
          <div
            class="assessment-row column-gap-2 p-2 mt-1 gap-md-1 p-md-1 w-100 rounded ${
              isActive ? 'bg-primary text-white' : ''
            }"
          >
            <div class="d-flex align-items-center">
              <span
                class="badge overflow-hidden text-truncate text-nowrap color-${
                  row.assessment_set.color
                }"
              >
                ${row.label}
              </span>
            </div>
            <div class="title">
              ${
                row.sync_errors
                  ? SyncProblemButtonHtml({
                      type: 'error',
                      output: row.sync_errors,
                    })
                  : row.sync_warnings
                    ? SyncProblemButtonHtml({
                        type: 'warning',
                        output: row.sync_warnings,
                      })
                    : ''
              }
              <a href="${assessmentUrl}" class="${isActive ? 'text-white' : ''}">${row.title}</a>
              ${
                row.group_work
                  ? html`<i
                      class="fas fa-users ${isActive ? 'text-white' : ''}"
                      aria-hidden="true"
                    ></i>`
                  : ''
              }
              ${IssueBadgeHtml({
                count: row.open_issue_count,
                courseInstanceId,
                issueAssessmentShortName: row.short_name,
              })}
            </div>
            <div class="d-flex overflow-hidden align-items-center ${isActive ? '' : 'text-muted'}">
              <!-- Use RTL so the overflow is on the left, but with an inner span with auto direction so it doesn't affect the text itself -->
              <span class="text-nowrap text-truncate text-start" dir="rtl">
                <span dir="auto">${row.short_name}</span>
              </span>
            </div>
          </div>
        `;
      })}
    </div>
  `.toString();
}
