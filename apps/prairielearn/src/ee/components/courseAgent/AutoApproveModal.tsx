import { Button, Modal } from 'react-bootstrap';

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
        <p>
          Scout can save course files and close or reopen issues without asking. This becomes your
          default for new chats in this course.
        </p>
        <p className="mb-0">
          Scout will still ask before changing student data, including labels, extensions and time
          limits.
        </p>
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
