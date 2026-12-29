import clsx from 'clsx';
import { createParser, parseAsArrayOf, parseAsStringLiteral } from 'nuqs';
import { Button, Dropdown, Form } from 'react-bootstrap';

import {
  type NumericColumnFilterValue,
  type TanstackTableHeader,
  parseAsNumericFilter,
  parseNumericFilter,
} from '@prairielearn/ui';

import type { AssessmentInstanceRow } from '../instructorAssessmentInstances.types.js';

const STATUSES = [
  { id: 'open_no_time_limit', label: 'Open (no time limit)' },
  { id: 'closed', label: 'Closed' },
  { id: 'closed_pending_grading', label: 'Closed (pending grading)' },
  { id: 'expired', label: 'Expired' },
] as const;
type RemainingStatus = (typeof STATUSES)[number]['id'];
export type RemainingFilter = NumericColumnFilterValue | RemainingStatus[];

export function getRemainingStatus(row: AssessmentInstanceRow): RemainingStatus | null {
  if (!row.assessment_instance.open) {
    return row.assessment_instance.grading_needed ? 'closed_pending_grading' : 'closed';
  }
  if (row.time_remaining_sec === null) return 'open_no_time_limit';
  return row.time_remaining_sec === 0 ? 'expired' : null;
}

const statusIds = STATUSES.map(({ id }) => id);
const parseAsStatuses = parseAsArrayOf(parseAsStringLiteral(statusIds));
export const parseAsRemainingFilter = createParser<RemainingFilter>({
  parse(query) {
    // Saved "Empty values" filters excluded expired instances, which have zero seconds left.
    if (query === 'empty') return statusIds.filter((id) => id !== 'expired');
    const statuses = parseAsStatuses.parse(query);
    return statuses?.length ? statuses : parseAsNumericFilter.parse(query);
  },
  serialize(value) {
    return Array.isArray(value)
      ? parseAsStatuses.serialize(value)
      : parseAsNumericFilter.serialize(value);
  },
  eq(a, b) {
    if (Array.isArray(a)) return Array.isArray(b) && parseAsStatuses.eq(a, b);
    return !Array.isArray(b) && parseAsNumericFilter.eq(a, b);
  },
});

export function RemainingColumnFilter({
  header,
}: {
  header: TanstackTableHeader<AssessmentInstanceRow>;
}) {
  const { column } = header;
  const value = column.getFilterValue() as RemainingFilter;
  const selected = Array.isArray(value) ? value : [];
  const minutes = Array.isArray(value) ? '' : value.filterValue;
  const active = selected.length > 0 || minutes.trim().length > 0;
  const invalid = minutes.trim().length > 0 && parseNumericFilter(minutes) === null;

  return (
    <Dropdown align="end">
      <Dropdown.Toggle
        variant="link"
        className={clsx('text-muted p-0', active && (invalid ? 'text-warning' : 'text-primary'))}
        id="filter-time_remaining"
        aria-label="Filter remaining"
        title="Filter remaining"
      >
        <i
          className={clsx(
            'bi',
            invalid ? 'bi-exclamation-triangle' : active ? 'bi-funnel-fill' : 'bi-funnel',
          )}
          aria-hidden="true"
        />
      </Dropdown.Toggle>
      <Dropdown.Menu className="p-3" style={{ minWidth: '240px' }}>
        <Form.Group controlId="remaining-minutes">
          <div className="d-flex align-items-center justify-content-between mb-2">
            <Form.Label className="fw-semibold mb-0 text-nowrap">
              Remaining <span className="fw-normal text-muted">(in minutes)</span>
            </Form.Label>
            <Button
              variant="link"
              size="sm"
              className={clsx('text-decoration-none', !active && 'invisible')}
              onClick={() => column.setFilterValue(undefined)}
            >
              Clear
            </Button>
          </div>
          <Form.Control
            size="sm"
            placeholder="e.g., >0, <5, =10"
            value={minutes}
            disabled={selected.length > 0}
            isInvalid={invalid}
            aria-invalid={invalid}
            aria-errormessage={invalid ? 'remaining-error' : undefined}
            aria-describedby={invalid ? undefined : 'remaining-operators'}
            onChange={(event) => {
              column.setFilterValue({ filterValue: event.currentTarget.value, emptyOnly: false });
            }}
          />
          {invalid ? (
            <Form.Control.Feedback type="invalid" id="remaining-error">
              Invalid filter format. Use operators like <code>&gt;5</code> or <code>&lt;=10</code>
            </Form.Control.Feedback>
          ) : (
            <Form.Text className="text-nowrap" id="remaining-operators">
              Operators: <code>&lt;</code>, <code>&gt;</code>, <code>&lt;=</code>,{' '}
              <code>&gt;=</code>, <code>=</code>
            </Form.Text>
          )}
        </Form.Group>
        <fieldset className="mt-2 border-top pt-2" aria-label="Status">
          {STATUSES.map(({ id, label }) => (
            <Form.Check
              key={id}
              id={`remaining-${id}`}
              label={label}
              checked={selected.includes(id)}
              onChange={(event) => {
                const next = event.currentTarget.checked
                  ? [...selected, id]
                  : selected.filter((item) => item !== id);
                column.setFilterValue(next.length ? next : undefined);
              }}
            />
          ))}
        </fieldset>
      </Dropdown.Menu>
    </Dropdown>
  );
}
