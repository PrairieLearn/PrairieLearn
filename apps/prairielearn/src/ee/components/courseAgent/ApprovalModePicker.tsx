import clsx from 'clsx';
import { useState } from 'react';
import { Dropdown } from 'react-bootstrap';

import {
  type EnumCourseAgentApprovalMode,
  EnumCourseAgentApprovalModeSchema,
} from '../../../lib/db-types.js';

import { AutoApproveModal } from './AutoApproveModal.js';

const APPROVAL_MODES: Record<EnumCourseAgentApprovalMode, { label: string; icon: string }> = {
  approval_required: { label: 'Ask first', icon: 'bi-hand-index-thumb' },
  always_approve: { label: 'Always approve', icon: 'bi-shield-exclamation' },
};

export function ApprovalModePicker({
  mode,
  onChange,
}: {
  mode: EnumCourseAgentApprovalMode;
  onChange: (mode: EnumCourseAgentApprovalMode) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const current = APPROVAL_MODES[mode];
  return (
    <>
      {/* The mode gives up width first, so the other controls stay in the box. */}
      <Dropdown drop="up" style={{ minWidth: 0 }}>
        <Dropdown.Toggle
          variant="outline-secondary"
          size="sm"
          className="mw-100 text-truncate"
          aria-label={`Approval mode: ${current.label}`}
        >
          <i
            className={clsx(
              'bi me-1',
              current.icon,
              mode === 'always_approve' && 'text-warning-emphasis',
            )}
            aria-hidden="true"
          />
          {current.label}
        </Dropdown.Toggle>
        <Dropdown.Menu style={{ width: '16rem' }}>
          <Dropdown.Header className="text-wrap">
            Before editing files, reading student data, or taking actions
          </Dropdown.Header>
          {EnumCourseAgentApprovalModeSchema.options.map((option) => {
            const { label, icon } = APPROVAL_MODES[option];
            return (
              <Dropdown.Item
                key={option}
                as="button"
                type="button"
                active={option === mode}
                onClick={() => {
                  if (option === mode) return;
                  if (option === 'always_approve') setConfirming(true);
                  else onChange(option);
                }}
              >
                <i className={clsx('bi me-2', icon)} aria-hidden="true" />
                {label}
              </Dropdown.Item>
            );
          })}
        </Dropdown.Menu>
      </Dropdown>
      <AutoApproveModal
        show={confirming}
        onHide={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          onChange('always_approve');
        }}
      />
    </>
  );
}
