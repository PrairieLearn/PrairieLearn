import { TopicBadge } from '../../components/TopicBadge.js';

import type { HubQuestion } from './publicHub.js';

export function PublicHub({
  questions,
  search,
  page,
  hasNextPage,
}: {
  questions: HubQuestion[];
  search: string;
  page: number;
  hasNextPage: boolean;
}) {
  const searchParams = search ? `&${new URLSearchParams({ q: search })}` : '';

  return (
    <div className="py-4">
      <h1>Content Hub</h1>
      <form role="search" method="get" className="d-flex flex-wrap align-items-center gap-2 my-4">
        <label htmlFor="hub-search" className="visually-hidden">
          Search shared questions by title
        </label>
        <div className="input-group" style={{ maxWidth: '36rem' }}>
          <input
            id="hub-search"
            type="search"
            name="q"
            className="form-control"
            placeholder="Search shared questions by title"
            defaultValue={search}
            maxLength={200}
          />
          <button type="submit" className="btn btn-primary">
            Search
          </button>
        </div>
        {search && <a href="/pl/public/hub">Clear search</a>}
      </form>

      {questions.length > 0 ? (
        <div className="row row-cols-1 row-cols-sm-2 row-cols-lg-3 row-cols-xl-4 g-4">
          {questions.map((question) => (
            <article key={question.id} className="col">
              <a
                href={`/pl/public/course/${question.course_id}/question/${question.id}/preview`}
                className="d-block rounded link-body-emphasis link-underline-opacity-0 link-underline-opacity-100-hover"
              >
                <div className="ratio ratio-16x9 rounded-3 border bg-body-tertiary">
                  <div className="d-flex align-items-center justify-content-center">
                    {question.topic && (
                      <span className="position-absolute top-0 start-0 mw-100 p-2 text-truncate">
                        <TopicBadge topic={question.topic} />
                      </span>
                    )}
                    <i className="bi bi-file-earmark-text fs-1 text-secondary" aria-hidden="true" />
                  </div>
                </div>
                <h2 className="h5 mt-2 mb-1 text-break">{question.title}</h2>
              </a>
              <p className="small text-body-secondary mb-0">
                {question.course_short_name} · {question.institution_name}
              </p>
            </article>
          ))}
        </div>
      ) : page > 1 ? (
        <p className="text-body-secondary">
          There are no questions on this page.{' '}
          <a href={`?page=1${searchParams}`}>Go to first page</a>
        </p>
      ) : (
        <p className="text-body-secondary">
          {search ? 'No questions match your search.' : 'There are no shared questions to preview.'}
        </p>
      )}

      {(page > 1 || hasNextPage) && (
        <nav aria-label="Question results pages" className="mt-4">
          <ul className="pagination justify-content-center mb-0">
            {page > 1 && (
              <li className="page-item">
                <a className="page-link" href={`?page=${page - 1}${searchParams}`} rel="prev">
                  Previous
                </a>
              </li>
            )}
            <li className="page-item active">
              <span className="page-link" aria-current="page">
                Page {page}
              </span>
            </li>
            {hasNextPage && (
              <li className="page-item">
                <a className="page-link" href={`?page=${page + 1}${searchParams}`} rel="next">
                  Next
                </a>
              </li>
            )}
          </ul>
        </nav>
      )}
    </div>
  );
}
