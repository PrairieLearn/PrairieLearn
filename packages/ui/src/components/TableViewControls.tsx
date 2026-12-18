import type { RowData } from '@tanstack/react-table';
import { type ReactNode, type RefObject, useId, useRef, useState } from 'react';
import Alert from 'react-bootstrap/Alert';
import Button from 'react-bootstrap/Button';
import Modal from 'react-bootstrap/Modal';
import { useDebouncedCallback } from 'use-debounce';

import { useModalState } from '../hooks/use-modal-state.js';
import type { TableViewCardOptions } from '../hooks/use-table-view-preferences.js';
import {
  type TableViewPreferences,
  applyTableView,
  getTableViewState,
} from '../table-view-preferences.js';
import type { TanstackTableInstance } from '../tanstack-table.js';

import { ColumnManager } from './ColumnManager.js';

type ViewAction = { type: 'Save' | 'Update'; view: TableViewPreferences } | { type: 'Remove' };

export function TableViewControls<TData extends RowData>({
  table,
  preferences,
  topContent,
  searchRef,
  hasSearch,
  hasFilters,
}: {
  table: TanstackTableInstance<TData>;
  preferences: TableViewCardOptions;
  topContent?: ReactNode;
  searchRef: RefObject<HTMLInputElement | null>;
  hasSearch: boolean;
  hasFilters: boolean;
}) {
  const { savedView, defaultView } = preferences;
  const modal = useModalState<ViewAction>();
  const titleId = useId();
  const viewButtonRef = useRef<HTMLButtonElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const removeButtonRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState('');
  const clearNotice = useDebouncedCallback(() => setNotice(''), 3000);
  const busy = pending || !!preferences.isPending;

  const { current, isDirty } = getTableViewState(table, preferences);
  const action = modal.data?.type ?? 'Save';
  const removing = action === 'Remove';
  const title = action === 'Save' ? 'Save as default view?' : `${action} default view?`;
  const descriptions = {
    Save: preferences.description ?? 'Use this column layout whenever you open this table.',
    Update: preferences.updateDescription ?? 'Replace your default view with this column layout.',
    Remove:
      preferences.removeDescription ?? 'This table will use the original column layout again.',
  };

  const sorting = table.state.sorting;
  const initialSorting = table.initialState.sorting;
  const hasSorting =
    sorting.length !== initialSorting.length ||
    sorting.some(
      (sort, i) => sort.id !== initialSorting[i].id || sort.desc !== initialSorting[i].desc,
    );
  const excluded = [hasSearch && 'search', hasFilters && 'filters', hasSorting && 'sorting'].filter(
    (item) => item !== false,
  );

  function announce(message: string) {
    setNotice(message);
    clearNotice();
  }

  async function confirm() {
    if (!modal.data || busy) return;
    setPending(true);
    setFailed(false);
    try {
      if (modal.data.type === 'Remove') {
        await preferences.onDelete();
        applyTableView(table, defaultView, preferences.columnIds);
        announce('Default removed. Original layout restored.');
      } else {
        await preferences.onSave(modal.data.view);
        announce(action === 'Save' ? 'Default view saved.' : 'Default view updated.');
      }
      modal.hide();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  function focusView() {
    // A width-only table can lose its View menu after a reset.
    (viewButtonRef.current ?? searchRef.current)?.focus();
  }

  return (
    <>
      <ColumnManager
        table={table}
        topContent={topContent}
        viewActions={{
          toggleRef: viewButtonRef,
          defaultFrozenColumns: defaultView.columnPinning.start,
          hasSavedView: !!savedView,
          isDirty,
          disabled: busy,
          onRestore: () => {
            applyTableView(table, savedView ?? defaultView, preferences.columnIds);
            announce(savedView ? 'Default view restored.' : 'Original layout restored.');
            requestAnimationFrame(focusView);
          },
        }}
      />
      {(isDirty || savedView) && (
        <div className="d-flex flex-wrap gap-2">
          {isDirty && (
            <Button
              ref={saveButtonRef}
              variant="tanstack-table"
              disabled={busy}
              onClick={() =>
                modal.showWithData({ type: savedView ? 'Update' : 'Save', view: current })
              }
            >
              <i className="bi bi-bookmark me-2 d-none d-sm-inline" aria-hidden="true" />
              Save view
            </Button>
          )}
          {savedView && (
            <Button
              ref={removeButtonRef}
              variant="tanstack-table"
              className="text-danger"
              disabled={busy}
              onClick={() => modal.showWithData({ type: 'Remove' })}
            >
              <i className="bi bi-trash me-2 d-none d-sm-inline" aria-hidden="true" />
              Remove default
            </Button>
          )}
        </div>
      )}
      <span role="status" className={notice && !isDirty ? 'small text-success' : 'visually-hidden'}>
        {!isDirty && notice}
      </span>
      <Modal
        show={modal.show}
        className="pl-ui-table-view-modal"
        aria-labelledby={titleId}
        aria-busy={busy}
        restoreFocus={false}
        centered
        onHide={() => {
          if (!busy) modal.hide();
        }}
        onExited={() => {
          modal.onExited();
          setFailed(false);
          const trigger = removing ? removeButtonRef.current : saveButtonRef.current;
          if (trigger && !trigger.disabled) {
            trigger.focus();
          } else {
            focusView();
          }
        }}
      >
        <Modal.Header closeButton={!busy} className="border-0 pb-0">
          <Modal.Title as="h2" id={titleId} className="fs-5">
            {title}
          </Modal.Title>
        </Modal.Header>
        <Modal.Body className="text-body-secondary pt-2 pb-0">
          {descriptions[action]}
          {!removing && excluded.length > 0 && (
            <small className="d-block mt-2">
              Your {new Intl.ListFormat('en').format(excluded)} won’t be saved.
            </small>
          )}
          {failed && (
            <Alert variant="danger" className="mt-3 mb-0">
              Couldn’t {removing ? 'remove' : 'save'} your default view. Please try again.
            </Alert>
          )}
        </Modal.Body>
        <Modal.Footer className="border-0">
          <Button variant="outline-secondary" disabled={busy} onClick={modal.hide}>
            Cancel
          </Button>
          <Button variant={removing ? 'danger' : 'primary'} disabled={busy} onClick={confirm}>
            {action}
          </Button>
        </Modal.Footer>
      </Modal>
    </>
  );
}
