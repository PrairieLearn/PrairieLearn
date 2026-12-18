import { Card, Spinner } from 'react-bootstrap';

export function FileLoading({ children }: { children: string }) {
  return (
    <Card>
      <Card.Body
        role="status"
        className="d-flex align-items-center justify-content-center gap-2 py-4 small text-body-secondary"
      >
        <Spinner size="sm" aria-hidden="true" />
        {children}
      </Card.Body>
    </Card>
  );
}
