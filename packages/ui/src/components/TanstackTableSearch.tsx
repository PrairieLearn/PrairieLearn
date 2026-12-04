import { type RefObject, useRef } from 'react';
import OverlayTrigger from 'react-bootstrap/OverlayTrigger';
import Tooltip from 'react-bootstrap/Tooltip';

import { useTableSearchShortcut } from '../hooks/use-table-search-shortcut.js';

export function TanstackTableSearch({
  label,
  value,
  onValueChange,
  inputRef,
  enableFindShortcut = false,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  enableFindShortcut?: boolean;
}) {
  const internalInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = inputRef ?? internalInputRef;
  useTableSearchShortcut(searchInputRef, enableFindShortcut);

  return (
    <div className="position-relative w-100" style={{ maxWidth: 'min(400px, 100%)' }}>
      <input
        ref={searchInputRef}
        type="text"
        className="form-control pl-ui-tanstack-table-search-input pl-ui-tanstack-table-focusable-shadow"
        aria-label={label}
        placeholder={label}
        value={value}
        autoComplete="off"
        onChange={(event) => onValueChange(event.currentTarget.value)}
      />
      {value && (
        <OverlayTrigger overlay={<Tooltip>Clear search</Tooltip>}>
          <button
            type="button"
            className="btn btn-floating-icon"
            aria-label="Clear search"
            onClick={() => {
              onValueChange('');
              searchInputRef.current?.focus();
            }}
          >
            <i className="bi bi-x-circle-fill" aria-hidden="true" />
          </button>
        </OverlayTrigger>
      )}
    </div>
  );
}
