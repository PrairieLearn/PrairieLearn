import clsx from 'clsx';
import { useState } from 'react';
import { Dropdown } from 'react-bootstrap';

import {
  type EnumCourseAgentApprovalMode,
  EnumCourseAgentApprovalModeSchema,
} from '../../../lib/db-types.js';

import { AutoApproveModal } from './AutoApproveModal.js';

const APPROVAL_MODES: Record<
  EnumCourseAgentApprovalMode,
  { label: string; description: string; icon: string }
> = {
  approval_required: {
    label: 'Ask first',
    description: 'Ask before saving course changes or running actions',
    icon: 'bi-hand-index-thumb',
  },
  always_approve: {
    label: 'Always approve',
    description: 'Save course changes and run actions without asking',
    icon: 'bi-shield-exclamation',
  },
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
        <Dropdown.Menu style={{ width: 'min(17rem, 100vw - 1rem)' }}>
          {EnumCourseAgentApprovalModeSchema.options.map((option) => {
            const { label, description, icon } = APPROVAL_MODES[option];
            const active = option === mode;
            return (
              <Dropdown.Item
                key={option}
                as="button"
                type="button"
                active={active}
                className="d-flex align-items-start gap-2 py-2 text-wrap"
                onClick={() => {
                  if (active) return;
                  if (option === 'always_approve') setConfirming(true);
                  else onChange(option);
                }}
              >
                <i className={clsx('bi mt-1', icon)} aria-hidden="true" />
                <div>
                  <div className="fw-medium">{label}</div>
                  <div className={clsx('small', !active && 'text-body-secondary')}>
                    {description}
                  </div>
                </div>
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
