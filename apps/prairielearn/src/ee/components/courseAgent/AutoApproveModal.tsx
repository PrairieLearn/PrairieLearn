import clsx from 'clsx';
import { Button, Modal } from 'react-bootstrap';

const ACCESS_EXAMPLES = [
  {
    label: 'Edit your course',
    icon: 'bi-pencil-square',
    description: 'Write a question, change a due date, or close an issue.',
  },
  {
    label: 'Change student data',
    icon: 'bi-lightning',
    // TODO: Update with additional examples as more student-data actions are added.
    description:
      'Add or remove students from student labels, in course instances where you can edit student data.',
  },
];

/** Shown before "Always approve" turns on, so the instructor sees what they are agreeing to. */
export function AutoApproveModal({
  show,
  onHide,
  onConfirm,
}: {
  show: boolean;
  onHide: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal show={show} aria-labelledby="course-agent-auto-approve-title" onHide={onHide}>
      <Modal.Header closeButton>
        <Modal.Title id="course-agent-auto-approve-title">Turn on always approve?</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="mb-2">
          The agent will edit course files and run course actions as you without asking first. This
          applies to this conversation and becomes your default for new conversations in this
          course. For example:
        </p>
        <ul className="list-unstyled mb-0">
          {ACCESS_EXAMPLES.map(({ label, icon, description }) => (
            <li key={label} className="d-flex align-items-start gap-2 py-2">
              <i className={clsx('bi text-body-secondary', icon)} aria-hidden="true" />
              <div>
                <div className="fw-semibold">{label}</div>
                <div className="small text-body-secondary">{description}</div>
              </div>
            </li>
          ))}
        </ul>
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onHide}>
          Not now
        </Button>
        <Button variant="primary" onClick={onConfirm}>
          Turn on
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
