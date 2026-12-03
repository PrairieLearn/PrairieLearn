import type { UIMessage } from 'ai';
import clsx from 'clsx';
import { useId, useState } from 'react';

import { type PlanPart, PlanPartSchema } from '@prairielearn/course-agent-types';

type PlanStep = PlanPart['steps'][number];

const STATUS_LABEL = { completed: 'done', inProgress: 'in progress', pending: 'not started' };

/** The plan of the turn that is writing this message, if the agent is keeping one. */
export function planOf(message: UIMessage | undefined): PlanPart | null {
  if (message?.role !== 'assistant') return null;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i];
    if (part.type === 'data-plan') {
      const plan = PlanPartSchema.safeParse(part.data).data;
      return plan?.steps.length ? plan : null;
    }
  }
  return null;
}

/** Centers an icon on the first line of the text beside it. */
function IconSlot({ className }: { className: string }) {
  return (
    <span
      className="course-agent-plan-icon d-flex align-items-center justify-content-center flex-shrink-0"
      aria-hidden="true"
    >
      <i className={clsx('bi', className)} />
    </span>
  );
}

/** Icons stay still, so the strip does not compete with the status line that shows it is working. */
function StepIcon({ status }: { status: PlanStep['status'] }) {
  return (
    <IconSlot
      className={clsx(
        status === 'inProgress' && 'bi-arrow-right-circle-fill text-primary',
        status === 'completed' && 'bi-check-circle-fill text-success',
        status === 'pending' && 'bi-circle text-body-tertiary',
      )}
    />
  );
}

/**
 * The agent's plan for the running turn, in a strip between the conversation and the message box.
 * It takes one line, naming the step in progress, and opens to the whole list.
 */
export function PlanChecklist({ plan }: { plan: PlanPart }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const inProgress = plan.steps.findIndex((step) => step.status === 'inProgress');
  const pending = plan.steps.findIndex((step) => step.status === 'pending');
  // Between steps, the next one to start is the current one; after the last, the last is.
  const currentIndex =
    inProgress !== -1 ? inProgress : pending !== -1 ? pending : plan.steps.length - 1;
  const current = plan.steps[currentIndex];
  const position = `Step ${currentIndex + 1} of ${plan.steps.length}`;

  return (
    <div className="small border-top">
      {/* Outside the button, so opening or closing the list does not announce the step again. */}
      <div className="visually-hidden" role="status">
        {position}: {current.text}
      </div>
      <button
        type="button"
        className="course-agent-plan-toggle btn btn-link border-0 rounded-0 w-100 d-flex align-items-start gap-2 text-start text-decoration-none text-body"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? (
          <span className="flex-grow-1 fw-semibold">Plan</span>
        ) : (
          <>
            <StepIcon status={current.status} />
            <span className="flex-grow-1 text-truncate fw-semibold">
              <span className="visually-hidden">Plan: </span>
              {current.text}
            </span>
          </>
        )}
        <span className="flex-shrink-0 text-body-secondary">{position}</span>
        <IconSlot
          className={clsx(
            'small text-body-secondary',
            expanded ? 'bi-chevron-down' : 'bi-chevron-right',
          )}
        />
      </button>
      {expanded && (
        <ol
          id={listId}
          className="course-agent-plan-steps list-unstyled mb-0 d-flex flex-column gap-1 overflow-y-auto"
          aria-label="Plan"
          // A long plan scrolls, and Safari only scrolls a list by keyboard when it can be focused.
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
        >
          {plan.steps.map((step, index) => (
            <li
              // The agent identifies a plan's steps only by their order.
              // oxlint-disable-next-line react/no-array-index-key
              key={index}
              className={clsx(
                'd-flex gap-2',
                step.status === 'inProgress' ? 'text-body fw-semibold' : 'text-body-secondary',
              )}
            >
              <StepIcon status={step.status} />
              <span>
                {step.text}
                <span className="visually-hidden"> ({STATUS_LABEL[step.status]})</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
