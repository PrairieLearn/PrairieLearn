import { Alert, Button } from 'react-bootstrap';

/** Takes the message box's place once the course uses another repository or branch. */
export function RepositoryChangedNotice({ onStartNew }: { onStartNew: () => void }) {
  return (
    <div className="border-top p-3">
      <Alert variant="warning" className="mb-0">
        <p>This course&apos;s repository or branch changed, so this chat can&apos;t continue.</p>
        <Button variant="outline-dark" size="sm" onClick={onStartNew}>
          New conversation
        </Button>
      </Alert>
    </div>
  );
}
