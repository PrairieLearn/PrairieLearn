import { useId, useState } from 'react';

import { MAX_RICH_TEXT_QUOTE } from '../../../lib/submission-file-annotations/passage.js';
import { DownloadOriginalFile, type OriginalFile } from '../DownloadOriginalFile.js';
import { Icon } from '../Icon.js';

export type FindAction = 'preview' | 'next';

export function PassageSearch({
  onFind,
  placeholder,
  originalFile,
}: {
  onFind: (query: string, action: FindAction) => boolean;
  placeholder: string;
  originalFile: OriginalFile;
}) {
  const [query, setQuery] = useState('');
  const [noMatch, setNoMatch] = useState(false);
  const messageId = useId();

  function find(value: string, action: FindAction) {
    setNoMatch(!onFind(value, action));
  }

  return (
    <form
      className="d-flex align-items-center gap-2 w-100"
      role="search"
      aria-label="Find a passage by text"
      onSubmit={(event) => {
        event.preventDefault();
        find(query, 'next');
      }}
    >
      <div className="position-relative w-100">
        <div className="input-group input-group-sm">
          <span className="input-group-text">
            <Icon name="search" size={14} />
          </span>
          <input
            className="form-control"
            aria-label="Find a passage by text"
            placeholder={placeholder}
            maxLength={MAX_RICH_TEXT_QUOTE}
            value={query}
            aria-describedby={noMatch ? messageId : undefined}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setQuery(value);
              find(value, 'preview');
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setQuery('');
                find('', 'preview');
              }
            }}
          />
          <button className="btn btn-outline-secondary" type="submit" disabled={!query.trim()}>
            Find next
          </button>
        </div>
        {noMatch && (
          <div
            id={messageId}
            role="status"
            className="annotation-search-miss position-absolute top-100 start-0 z-3 mt-1 bg-white text-danger border rounded shadow-sm px-2 py-1 small"
          >
            No matching passage found.
          </div>
        )}
      </div>
      <DownloadOriginalFile {...originalFile} />
    </form>
  );
}
