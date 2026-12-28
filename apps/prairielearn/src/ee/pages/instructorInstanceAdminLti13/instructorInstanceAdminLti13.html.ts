import { z } from 'zod';

import { formatDateYMDHM } from '@prairielearn/formatter';
import { type HtmlSafeString, html } from '@prairielearn/html';

import { Modal } from '../../../components/Modal.js';
import { PageLayout } from '../../../components/PageLayout.js';
import {
  AssessmentSchema,
  AssessmentSetSchema,
  type Lti13Assessment,
  type Lti13Instance,
} from '../../../lib/db-types.js';
import type { ResLocalsForPage } from '../../../lib/res-locals.js';
import { getLti13CourseDisplayName } from '../../lib/lti13-course-instance.js';
import { type Lineitems, type Lti13CombinedInstance } from '../../lib/lti13.js';

export const AssessmentRowSchema = AssessmentSchema.extend({
  abbreviation: AssessmentSetSchema.shape.abbreviation,
  name: AssessmentSetSchema.shape.name,
  color: AssessmentSetSchema.shape.color,
  start_new_assessment_group: z.boolean(),
  assessment_group_heading: AssessmentSetSchema.shape.heading,
  label: z.string(),
});
type AssessmentRow = z.infer<typeof AssessmentRowSchema>;

function getLti13ConnectionDisplayName(instance: Lti13CombinedInstance): string {
  return `${instance.lti13_instance.name}: ${getLti13CourseDisplayName(instance.lti13_course_instance)}`;
}

export function InstructorInstanceAdminLti13NoInstances({
  resLocals,
  lti13_instances,
}: {
  resLocals: ResLocalsForPage<'course-instance'>;
  lti13_instances: Lti13Instance[];
}): string {
  return PageLayout({
    resLocals,
    pageTitle: 'LMS connections',
    navContext: {
      type: 'instructor',
      page: 'instance_admin',
      subPage: 'lms_connections',
    },
    options: {
      fullWidth: true,
    },
    content: html`
      <div class="card mb-4">
        <div class="card-header bg-primary text-white d-flex align-items-center">
          <h1>LMS connections</h1>
        </div>
        <div class="card-body">
          ${
            lti13_instances.length === 0
              ? html`
                  <p>
                    No learning management systems (LMSes) at your institution are available for
                    integration with PrairieLearn. Please contact your IT administrators to set up
                    an integration. You can refer them to the
                    <a target="_blank" href="https://docs.prairielearn.com/lti13/" rel="noreferrer"
                      >documentation</a
                    >.
                  </p>
                `
              : html`
                  <p>
                    The following learning management systems (LMSes) at your institution are
                    available for integration with PrairieLearn:
                  </p>

                  <ul>
                    ${lti13_instances.map((i) => {
                      return html`<li>${i.name}</li>`;
                    })}
                  </ul>
                  <p>
                    <a
                      target="_blank"
                      href="https://docs.prairielearn.com/lmsIntegrationInstructor/"
                      rel="noreferrer"
                    >
                      How can I integrate my course with an LMS?
                    </a>
                  </p>
                `
          }
          <p class="mb-0">
            Integrating will allow you to push assessment scores from PrairieLearn to the LMS.
          </p>
        </div>
      </div>
    `,
  });
}

export function InstructorInstanceAdminLti13({
  resLocals,
  instance,
  instances,
  assessments,
  lineitems,
  pendingInvitationCount,
}: {
  resLocals: ResLocalsForPage<'course-instance'>;
  instance: Lti13CombinedInstance;
  instances: Lti13CombinedInstance[];
  assessments: AssessmentRow[];
  lineitems: Lti13Assessment[];
  pendingInvitationCount: number;
}): string {
  const lmsConnectionName = getLti13ConnectionDisplayName(instance);
  const linkedAssessmentIds = new Set(lineitems.map((lineitem) => lineitem.assessment_id));
  const linkedAssessmentCount = assessments.filter(({ id }) => linkedAssessmentIds.has(id)).length;
  // Coursera may retain duplicate LTI line items that aren't visible in its UI, making bulk
  // creation difficult to recover from. See https://github.com/PrairieLearn/PrairieLearn/issues/15643.
  const allowBulkAssignmentCreation =
    instance.lti13_instance.issuer_params?.issuer !== 'https://coursera.org';

  return PageLayout({
    resLocals,
    pageTitle: 'LMS connections',
    navContext: {
      type: 'instructor',
      page: 'instance_admin',
      subPage: 'lms_connections',
    },
    options: {
      fullWidth: true,
    },
    content: html`
      <div class="card mb-4">
        <div class="card-header bg-primary text-white d-flex">
          <h1>LTI 1.3 configuration</h1>
        </div>
        <div class="card-body">
          <div class="row">
            <div class="col-2">
              <div class="dropdown mb-2">
                <button
                  type="button"
                  class="btn dropdown-toggle border w-100 text-start pe-4"
                  data-bs-toggle="dropdown"
                  aria-haspopup="true"
                  aria-expanded="false"
                  data-bs-boundary="window"
                >
                  <span class="d-inline-block text-wrap w-100">${lmsConnectionName}</span>
                </button>
                <div class="dropdown-menu">
                  ${instances.map((i) => {
                    return html`
                      <a
                        class="dropdown-item ${
                          instance.lti13_course_instance.id === i.lti13_course_instance.id
                            ? 'active'
                            : ''
                        }"
                        href="/pl/course_instance/${
                          resLocals.course_instance.id
                        }/instructor/instance_admin/lti13_instance/${i.lti13_course_instance.id}"
                        aria-current="${
                          instance.lti13_course_instance.id === i.lti13_course_instance.id
                            ? 'true'
                            : ''
                        }"
                      >
                        ${getLti13ConnectionDisplayName(i)}
                      </a>
                    `;
                  })}
                </div>
              </div>
              Quick links:
              <ul>
                <li><a href="#assessments">Linked Assessments</a></li>
                <li><a href="#connection">Connection to LMS</a></li>
              </ul>
              Created at:
              ${formatDateYMDHM(
                instance.lti13_course_instance.created_at,
                resLocals.course_instance.display_timezone,
              )}
            </div>
            <div class="col-10">
              <h3 id="assessments">Linked Assessments</h3>
              ${
                instance.lti13_course_instance.context_memberships_url &&
                instance.lti13_course_instance.lineitems_url
                  ? LinkedAssessments({
                      resLocals,
                      lmsConnectionName,
                      assessments,
                      lineitems,
                      hasMultipleLmsCourses: instances.length > 1,
                      allowBulkAssignmentCreation,
                    })
                  : html`
                      <p>
                        PrairieLearn does not have enough LTI metadata to link assignments and do
                        grade passback.
                      </p>
                      <p>
                        To update our metadata, go back to the LMS and initiate a PrairieLearn
                        connection via LTI as an instructor, then return here.
                      </p>
                    `
              }

              <h3 id="connection">Connection to LMS</h3>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                data-bs-toggle="modal"
                data-bs-target="#removeConnectionModal"
              >
                Remove LTI 1.3 connection with ${lmsConnectionName}
              </button>
              ${RemoveConnectionModal({
                csrfToken: resLocals.__csrf_token,
                lmsConnectionName,
                pendingInvitationCount,
                linkedAssessmentCount,
              })}
            </div>
          </div>
        </div>
      </div>
    `,
  });
}

function RemoveConnectionModal({
  csrfToken,
  lmsConnectionName,
  pendingInvitationCount,
  linkedAssessmentCount,
}: {
  csrfToken: string;
  lmsConnectionName: string;
  pendingInvitationCount: number;
  linkedAssessmentCount: number;
}): HtmlSafeString {
  return Modal({
    id: 'removeConnectionModal',
    title: 'Remove LTI 1.3 connection',
    size: 'default',
    body: html`
      <p>
        Are you sure you want to remove the connection with <strong>${lmsConnectionName}</strong>?
      </p>
      ${
        pendingInvitationCount > 0 || linkedAssessmentCount > 0
          ? html`
              <div class="alert alert-warning" role="alert">
                <p>This cannot be undone.</p>
                <ul class="mb-0">
                  ${
                    pendingInvitationCount > 0
                      ? html`
                          <li>
                            <strong>
                              ${pendingInvitationCount} pending
                              ${pendingInvitationCount === 1 ? 'invitation' : 'invitations'}
                            </strong>
                            from this connection will be deleted.
                          </li>
                        `
                      : ''
                  }
                  ${
                    linkedAssessmentCount > 0
                      ? html`
                          <li>
                            <strong>
                              ${linkedAssessmentCount}
                              ${linkedAssessmentCount === 1 ? 'assessment' : 'assessments'}
                            </strong>
                            will be unlinked. Grades already in the LMS stay there, but you'll need
                            to link assessments again to send more.
                          </li>
                        `
                      : ''
                  }
                </ul>
              </div>
            `
          : ''
      }
      <p class="mb-0">
        Students who have joined stay enrolled and keep their work.
        ${pendingInvitationCount > 0 ? 'Other invitations are not affected.' : ''}
      </p>
    `,
    footer: html`
      <input type="hidden" name="__action" value="delete_lti13_course_instance" />
      <input type="hidden" name="__csrf_token" value="${csrfToken}" />
      <input
        type="hidden"
        name="confirmed_pending_invitation_count"
        value="${pendingInvitationCount}"
      />
      <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Cancel</button>
      <button type="submit" class="btn btn-danger">Remove connection</button>
    `,
  });
}

function LinkedAssessments({
  resLocals,
  lmsConnectionName,
  assessments,
  lineitems,
  hasMultipleLmsCourses,
  allowBulkAssignmentCreation,
}: {
  resLocals: ResLocalsForPage<'course-instance'>;
  lmsConnectionName: string;
  assessments: AssessmentRow[];
  lineitems: Lti13Assessment[];
  hasMultipleLmsCourses: boolean;
  allowBulkAssignmentCreation: boolean;
}): HtmlSafeString {
  const { urlPrefix } = resLocals;
  const { assessments_group_by } = resLocals.course_instance;
  const assessmentGroups: AssessmentRow[][] = [];
  assessments.forEach((row) => {
    if (row.start_new_assessment_group || assessmentGroups.length === 0) {
      assessmentGroups.push([row]);
    } else {
      assessmentGroups[assessmentGroups.length - 1].push(row);
    }
  });

  return html`
    <div class="table-responsive">
      <table class="table table-sm table-hover">
        <thead>
          <tr>
            <th colspan="2" scope="colgroup">PrairieLearn Assessment</th>
            <th>Actions</th>
            <th>
              <form method="POST">
                <input type="hidden" name="__action" value="poll_lti13_assessments" />
                <input type="hidden" name="__csrf_token" value="${resLocals.__csrf_token}" />
                ${lmsConnectionName} Assignment
                <button class="btn btn-success btn-xs">Sync metadata</button>
              </form>
            </th>
          </tr>
        </thead>
        ${assessmentGroups.map((groupRows) => {
          const group = groupRows[0];
          return html`
            <tbody>
              <tr>
                <th colspan="4" scope="rowgroup">
                  ${Modal({
                    id: `bulk-${group.assessment_set_id}-${group.assessment_module_id}`,
                    title: `${group.assessment_group_heading} ${assessments_group_by} Bulk Actions`,
                    body: html`<p>
                        These bulk actions work collectively on every assessment in the group where
                        the action makes sense.
                      </p>

                      <form method="POST">
                        <input
                          type="hidden"
                          name="__csrf_token"
                          value="${resLocals.__csrf_token}"
                        />

                        <input
                          type="hidden"
                          name="assessment_set_id"
                          value="${group.assessment_set_id}"
                        />
                        <input
                          type="hidden"
                          name="assessment_module_id"
                          value="${group.assessment_module_id}"
                        />

                        ${
                          allowBulkAssignmentCreation
                            ? html`
                                <button
                                  class="btn btn-success"
                                  name="__action"
                                  value="bulk_create_assessments"
                                  onclick="return confirm('Are you sure?');"
                                >
                                  Create and link assignments in ${lmsConnectionName}
                                </button>
                                that aren't already linked.
                                <br />
                              `
                            : ''
                        }
                        <button
                          class="btn btn-med-light"
                          name="__action"
                          value="bulk_unlink_assessments"
                          onclick="return confirm('Are you sure?');"
                        >
                          Unlink assessments
                        </button>
                        that are linked.
                      </form>`,
                    footer: html`<button
                      type="button"
                      class="btn btn-secondary"
                      data-bs-dismiss="modal"
                    >
                      Close
                    </button>`,
                  })}
                  ${group.assessment_group_heading}
                  <button
                    class="btn btn-sm btn-secondary ms-2"
                    type="button"
                    data-bs-toggle="modal"
                    data-bs-target="#bulk-${group.assessment_set_id}-${group.assessment_module_id}"
                  >
                    Bulk actions
                  </button>
                </th>
              </tr>
              ${groupRows.map((row) => {
                const lineitems_linked = lineitems.filter((item) => {
                  return item.assessment_id === row.id;
                });
                return html`
                  <tr id="row-${row.id}">
                    <td class="align-middle" style="width: 1%">
                      <span class="badge color-${row.color}">${row.label}</span>
                    </td>
                    <td class="align-middle">
                      <a href="${urlPrefix}/assessment/${row.id}/"
                        >${row.title}
                        ${
                          row.team_work
                            ? html` <i class="fas fa-users" aria-hidden="true"></i> `
                            : ''
                        }</a
                      >
                    </td>
                    <td>
                      ${Modal({
                        body: html`
                          <p>Which ${lmsConnectionName} assignment should we link?</p>
                          <form method="POST">
                            <input
                              type="hidden"
                              name="__csrf_token"
                              value="${resLocals.__csrf_token}"
                            />
                            <input type="hidden" name="unsafe_assessment_id" value="${row.id}" />
                            <button
                              class="btn btn-success"
                              name="__action"
                              value="create_link_assessment"
                            >
                              Create a new assignment named ${row.label}: ${row.title}
                            </button>
                          </form>
                          <form method="POST">
                            <input
                              type="hidden"
                              name="__csrf_token"
                              value="${resLocals.__csrf_token}"
                            />
                            <input type="hidden" name="unsafe_assessment_id" value="${row.id}" />
                            <button
                              class="btn btn-primary"
                              hx-get="?lineitems"
                              hx-target="next .line-items-inputs"
                              onclick="this.querySelector('.refresh-button').classList.remove('d-none');"
                            >
                              Pick from existing ${lmsConnectionName} assignments
                              <span class="refresh-button d-none"
                                ><i class="fa fa-refresh"></i
                              ></span>
                            </button>
                            <div class="line-items-inputs"></div>
                          </form>
                        `,
                        footer: html`<button
                          type="button"
                          class="btn btn-secondary"
                          data-bs-dismiss="modal"
                        >
                          Close
                        </button>`,
                        id: `assignment-${row.id}`,
                        title: `Configure ${row.title} in ${lmsConnectionName}`,
                      })}

                      <form method="POST">
                        <input
                          type="hidden"
                          name="__csrf_token"
                          value="${resLocals.__csrf_token}"
                        />
                        <input type="hidden" name="unsafe_assessment_id" value="${row.id}" />
                        ${
                          lineitems_linked.length === 0
                            ? html`
                                <button
                                  class="btn btn-med-light"
                                  type="button"
                                  data-bs-toggle="modal"
                                  data-bs-target="#assignment-${row.id}"
                                >
                                  Link assignment
                                </button>
                              `
                            : html`
                                <div class="btn-group">
                                  <button class="btn btn-info" name="__action" value="send_grades">
                                    Send grades
                                  </button>
                                  <button
                                    type="button"
                                    class="btn btn-info dropdown-toggle dropdown-toggle-split"
                                    data-bs-toggle="dropdown"
                                    aria-expanded="false"
                                    aria-label="Toggle dropdown"
                                  ></button>
                                  <ul class="dropdown-menu">
                                    ${
                                      hasMultipleLmsCourses
                                        ? html`
                                            <li>
                                              <button
                                                class="dropdown-item"
                                                name="__action"
                                                value="send_grades_all_lms_courses"
                                              >
                                                Send grades to all LMS courses
                                              </button>
                                            </li>
                                          `
                                        : ''
                                    }
                                    <li>
                                      <button
                                        class="dropdown-item"
                                        name="__action"
                                        value="unlink_assessment"
                                      >
                                        Unlink assignment
                                      </button>
                                    </li>
                                  </ul>
                                </div>
                              `
                        }
                      </form>
                    </td>
                    <td class="align-middle">
                      ${lineitems_linked.map((i) =>
                        LineItem(i, resLocals.course_instance.display_timezone),
                      )}
                    </td>
                  </tr>
                `;
              })}
            </tbody>
          `;
        })}
      </table>
    </div>
  `;
}

function LineItem(item: Lti13Assessment, timezone: string) {
  return html`
    <span title="${item.lineitem_id_url}">${item.lineitem.label}</span>
    <p>
      <em>Last activity: ${formatDateYMDHM(item.last_activity, timezone)}</em>
    </p>
  `;
}

export function LineitemsInputs(lineitems: Lineitems) {
  const disclaimer = html`
    <details>
      <summary>Why don't I see my assignment here?</summary>
      <p>
        PrairieLearn can only poll for assignments in the LMS that are associated with PrairieLearn.
      </p>
      <p>
        In Canvas, edit the assignment Submission Type to "External Tool" and set the External Tool
        URL to the students' link to the assessment. (You can get this from the assessment
        instructor settings page.) Then, return here and refresh the listing.
      </p>
    </details>
  `;
  if (lineitems.length === 0) {
    return html`
      <p>None found.</p>
      ${disclaimer}
    `.toString();
  }
  return html`
    ${lineitems.map(
      (lineitem) => html`
        <div class="form-check">
          <label class="form-check-label">
            <input
              class="form-check-input"
              type="radio"
              name="lineitem_id"
              value="${lineitem.id}"
              required
            />
            <span title="${lineitem.id}">${lineitem.label}</span>
          </label>
        </div>
      `,
    )}
    <button name="__action" value="link_assessment" class="btn btn-primary">Link assignment</button>
    ${disclaimer}
  `.toString();
}
