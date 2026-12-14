import { getPublicAssessmentUrl } from '../../lib/client/url.js';

import { HubNavigation, HubPagination } from './publicHub.html.js';
import {
  type HubCollectionResults,
  type HubCollectionSection,
  publicHubCollectionUrl,
} from './publicHub.types.js';

export function PublicHubCollections({
  section,
  search,
  results,
  total,
  page,
  pageCount,
}: {
  section: HubCollectionSection;
  search: string;
  results: HubCollectionResults['entries'];
  total: number;
  page: number;
  pageCount: number;
}) {
  const assessments = section === 'assessments';
  const plural = assessments ? 'assessments' : 'course offerings';
  const singular = assessments ? 'assessment' : 'course offering';
  const sectionUrl = publicHubCollectionUrl(section);

  return (
    <div className="py-4">
      <h1>Content Hub</h1>
      <HubNavigation section={section} />
      <p className="text-muted mb-4">
        {assessments
          ? 'Open a shared assessment to preview its questions.'
          : 'Open a shared course offering to explore its assessments and copy the offering into your course.'}
      </p>

      <form
        id="hub-filters"
        role="search"
        aria-label={`Search shared ${plural}`}
        action={sectionUrl}
        method="get"
        className="card mb-4"
      >
        <div className="card-body">
          <label htmlFor="hub-search" className="form-label">
            {assessments ? 'Search by title, course, or offering' : 'Search by offering or course'}
          </label>
          <div className="d-flex gap-2">
            <input
              id="hub-search"
              type="search"
              name="q"
              className="form-control"
              defaultValue={search}
              maxLength={200}
            />
            <button id="hub-search-submit" type="submit" className="btn btn-primary">
              Search
            </button>
          </div>
          <p id="hub-search-error" className="text-danger mt-2 mb-0" role="status" hidden>
            Search couldn’t update. Use the Search button to try again.
          </p>
        </div>
      </form>

      <p id="hub-result-count" className="fw-semibold mb-3" role="status">
        {total} {total === 1 ? singular : plural}
      </p>
      <div id="hub-results">
        {results.length > 0 ? (
          <>
            <div className="row row-cols-1 row-cols-sm-2 row-cols-xl-3 g-3">
              {results.map((row) => (
                <article key={row.assessment_id ?? row.course_instance_id} className="col">
                  <div className="list-group h-100">
                    <a
                      href={
                        row.assessment_id
                          ? `${getPublicAssessmentUrl(row.course_instance_id, row.assessment_id)}/questions`
                          : `/pl/public/course_instance/${row.course_instance_id}/assessments`
                      }
                      className="list-group-item list-group-item-action focus-ring h-100 d-flex align-items-center gap-3"
                    >
                      <div className="flex-grow-1 text-break">
                        <h2 className="h6 mb-1">{row.title}</h2>
                        <p className="small mb-0">
                          {row.course_name}
                          {row.offering_name && ` · ${row.offering_name}`}
                        </p>
                        <p className="small text-muted mb-0">{row.institution_name}</p>
                      </div>
                      <i className="bi bi-chevron-right flex-shrink-0" aria-hidden="true" />
                    </a>
                  </div>
                </article>
              ))}
            </div>
            <HubPagination
              label={assessments ? 'Assessment results pages' : 'Course offering results pages'}
              page={page}
              pageCount={pageCount}
              pageUrl={(page) => publicHubCollectionUrl(section, search, page)}
            />
          </>
        ) : (
          <div className="border rounded p-4 text-center">
            {search ? (
              <>
                <p className="fw-semibold mb-3">No {plural} match your search.</p>
                <a href={sectionUrl} className="btn btn-outline-secondary">
                  Clear search
                </a>
              </>
            ) : (
              <p className="mb-0">No shared {plural} are available.</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
