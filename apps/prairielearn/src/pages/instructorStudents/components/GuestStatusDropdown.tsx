import { Dropdown } from 'react-bootstrap';

import { OverlayTrigger } from '@prairielearn/ui';

import { MAX_GUEST_ENROLLMENTS } from '../instructorStudents.shared.js';

export function GuestStatusDropdown({
  selectedCount,
  selectedGuestCount,
  disabled,
  onChange,
}: {
  selectedCount: number;
  selectedGuestCount: number;
  disabled: boolean;
  onChange: (isGuest: boolean) => void;
}) {
  return (
    <Dropdown>
      {selectedCount > MAX_GUEST_ENROLLMENTS ? (
        <OverlayTrigger
          tooltip={{
            body: `Select at most ${MAX_GUEST_ENROLLMENTS} students to change guest status.`,
            props: { id: 'students-guest-limit-tooltip' },
          }}
        >
          <Dropdown.Toggle variant="light" size="sm" disabled>
            Guest status
          </Dropdown.Toggle>
        </OverlayTrigger>
      ) : (
        <Dropdown.Toggle variant="light" size="sm" disabled={disabled}>
          Guest status
        </Dropdown.Toggle>
      )}
      <Dropdown.Menu>
        <Dropdown.Item
          as="button"
          type="button"
          disabled={selectedGuestCount === selectedCount}
          onClick={() => onChange(true)}
        >
          Mark as guest
        </Dropdown.Item>
        <Dropdown.Item
          as="button"
          type="button"
          disabled={selectedGuestCount === 0}
          onClick={() => onChange(false)}
        >
          Mark as not a guest
        </Dropdown.Item>
      </Dropdown.Menu>
    </Dropdown>
  );
}
