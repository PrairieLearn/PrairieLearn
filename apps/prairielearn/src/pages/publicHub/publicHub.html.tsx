import clsx from 'clsx';

import {
  type HubFilters,
  type HubQuestionType,
  type HubResults,
  HubTypeFilterSchema,
  publicHubUrl,
} from './publicHub.types.js';

const typeBadges = {
  template: { label: 'Template', color: 'bg-primary-subtle text-primary-emphasis' },
  element: { label: 'Element', color: 'bg-secondary-subtle text-secondary-emphasis' },
  autograder: { label: 'Autograder', color: 'bg-info-subtle text-info-emphasis' },
} satisfies Record<HubQuestionType, { label: string; color: string }>;

export function PublicHub({
  results,
  institutionCounts,
  courses,
  filters,
  page,
  pageCount,
}: {
  results: HubResults;
  institutionCounts: ReadonlyMap<string, number>;
  courses: { id: string; name: string }[];
  filters: HubFilters;
  page: number;
  pageCount: number;
}) {
  const courseNames = new Map(courses.map(({ id, name }) => [id, name]));
  const count = results.counts[filters.type];

  return (
    <div className="py-4">
      <h1>Content Hub</h1>
      <p className="text-muted mb-4">
        Browse questions shared by other courses. Open one to preview it and copy it into your own
        course.
      </p>

      <form role="search" method="get" className="card mb-4" aria-label="Filter shared questions">
        <div className="card-body">
          <div className="row g-3 align-items-end">
            <div className="col-12 col-md">
              <label htmlFor="hub-search" className="form-label">
                Search by title
              </label>
              <input
                id="hub-search"
                type="search"
                name="q"
                className="form-control"
                defaultValue={filters.q}
                maxLength={200}
              />
            </div>
            <div className="col col-md-4">
              <label htmlFor="hub-course" className="form-label">
                Course
              </label>
              <select
                id="hub-course"
                name="course"
                className="form-select"
                defaultValue={filters.course ?? ''}
              >
                <option value="">All courses</option>
                {filters.course && !courseNames.has(filters.course) && (
                  <option value={filters.course}>Unavailable course</option>
                )}
                {courses.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-auto">
              <button type="submit" name="type" value={filters.type} className="btn btn-primary">
                Search
              </button>
            </div>
          </div>
          <div role="group" aria-label="Question type" className="d-flex flex-wrap gap-2 mt-3">
            {HubTypeFilterSchema.options.map((type) => (
              <button
                key={type}
                type="submit"
                name="type"
                value={type}
                aria-pressed={filters.type === type}
                className={clsx(
                  'btn btn-sm rounded-pill',
                  filters.type === type ? 'btn-secondary' : 'btn-outline-secondary',
                )}
              >
                {type === 'all' ? 'All' : typeBadges[type].label} ({results.counts[type]})
              </button>
            ))}
          </div>
        </div>
      </form>

      <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
        <p className="fw-semibold mb-0">
          {count} {count === 1 ? 'question' : 'questions'}
        </p>
        <p className="small text-muted mb-0">Sorted by title (A–Z)</p>
      </div>

      {results.questions.length > 0 ? (
        <>
          <div className="row row-cols-1 row-cols-sm-2 row-cols-xl-3 g-3">
            {results.questions.map((question) => {
              const badge = typeBadges[question.type];
              const institutionCount = institutionCounts.get(question.id) ?? 0;
              return (
                <article key={question.id} className="col">
                  <div className="list-group h-100">
                    <a
                      href={`/pl/public/course/${question.course_id}/question/${question.id}/preview`}
                      className="list-group-item list-group-item-action focus-ring h-100 d-flex align-items-center gap-3"
                    >
                      <div className="flex-grow-1 text-break">
                        <div className="d-flex flex-wrap align-items-center gap-2 mb-1">
                          <span className={clsx('badge rounded-pill', badge.color)}>
                            {badge.label}
                          </span>
                          <span className="small text-muted">
                            {courseNames.get(question.course_id)}
                          </span>
                        </div>
                        <h2 className="h6 mb-0">{question.title}</h2>
                        <p className="small text-muted mt-1 mb-0">
                          Copied by {institutionCount}{' '}
                          {institutionCount === 1 ? 'institution' : 'institutions'}
                        </p>
                      </div>
                      <i className="bi bi-chevron-right flex-shrink-0" aria-hidden="true" />
                    </a>
                  </div>
                </article>
              );
            })}
          </div>

          <nav aria-label="Question results pages" className="mt-4">
            <ul className="pagination pagination-sm justify-content-center mb-0">
              <li className="page-item">
                {page > 1 ? (
                  <a
                    className="page-link"
                    href={publicHubUrl({ ...filters, page: page - 1 })}
                    rel="prev"
                  >
                    Previous
                  </a>
                ) : (
                  <button type="button" className="page-link" disabled>
                    Previous
                  </button>
                )}
              </li>
              <li className="page-item">
                <span className="page-link text-body" aria-current="page">
                  Page {page} of {pageCount}
                </span>
              </li>
              <li className="page-item">
                {page < pageCount ? (
                  <a
                    className="page-link"
                    href={publicHubUrl({ ...filters, page: page + 1 })}
                    rel="next"
                  >
                    Next
                  </a>
                ) : (
                  <button type="button" className="page-link" disabled>
                    Next
                  </button>
                )}
              </li>
            </ul>
          </nav>
        </>
      ) : (
        <div className="border rounded p-4 text-center">
          <p className="fw-semibold mb-1">No questions match your filters.</p>
          <p className="text-muted mb-3">Try a different title, course, or question type.</p>
          <a className="btn btn-outline-secondary" href="/pl/public/hub">
            Clear filters
          </a>
        </div>
      )}
    </div>
  );
}
