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

type ViewAction = { type: 'Save' | 'Update'; view: TableViewPreferences } | { type: 'Restore' };

export function TableViewControls<TData extends RowData>({
  table,
  preferences,
  topContent,
  searchRef,
}: {
  table: TanstackTableInstance<TData>;
  preferences: TableViewCardOptions;
  topContent?: ReactNode;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  const { savedView, defaultView } = preferences;
  const modal = useModalState<ViewAction>();
  const titleId = useId();
  const viewButtonRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState('');
  const clearNotice = useDebouncedCallback(() => setNotice(''), 3000);
  const busy = pending || !!preferences.isPending;

  const { current, isDirty } = getTableViewState(table, preferences);
  const action = modal.data?.type ?? 'Save';
  const restoring = action === 'Restore';
  const titles = {
    Save: 'Save as default?',
    Update: 'Update default view?',
    Restore: 'Restore original layout?',
  };
  const descriptions = {
    Save:
      preferences.description ??
      'Save your column visibility, widths, and frozen columns for this table.',
    Update:
      preferences.updateDescription ??
      'Update your default column visibility, widths, and frozen columns.',
    Restore:
      preferences.removeDescription ??
      'This will delete your saved view and restore the original column layout.',
  };

  function announce(message: string) {
    setNotice(message);
    clearNotice();
  }

  async function confirm() {
    if (!modal.data || busy) return;
    setPending(true);
    setFailed(false);
    try {
      if (modal.data.type === 'Restore') {
        await preferences.onDelete();
        applyTableView(table, defaultView, preferences);
        announce('Original layout restored.');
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
          layout: preferences,
          isDirty,
          disabled: busy,
          onSave: () => modal.showWithData({ type: savedView ? 'Update' : 'Save', view: current }),
          onReset: () => {
            applyTableView(table, savedView ?? defaultView, preferences);
            announce('Changes discarded.');
            requestAnimationFrame(focusView);
          },
          onRemove: savedView ? () => modal.showWithData({ type: 'Restore' }) : undefined,
        }}
      />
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
          focusView();
        }}
      >
        <Modal.Header closeButton={!busy} className="border-0 pb-0">
          <Modal.Title as="h2" id={titleId} className="fs-5">
            {titles[action]}
          </Modal.Title>
        </Modal.Header>
        <Modal.Body className="text-body-secondary pt-2 pb-0">
          {descriptions[action]}
          {!restoring && (
            <small className="d-block mt-2">Search, filters, and sorting won’t be saved.</small>
          )}
          {failed && (
            <Alert variant="danger" className="mt-3 mb-0">
              {restoring
                ? 'Couldn’t restore the original layout.'
                : 'Couldn’t save your default view.'}{' '}
              Please try again.
            </Alert>
          )}
        </Modal.Body>
        <Modal.Footer className="border-0">
          <Button variant="outline-secondary" disabled={busy} onClick={modal.hide}>
            Cancel
          </Button>
          <Button variant={restoring ? 'danger' : 'primary'} disabled={busy} onClick={confirm}>
            {action}
          </Button>
        </Modal.Footer>
      </Modal>
    </>
  );
}
