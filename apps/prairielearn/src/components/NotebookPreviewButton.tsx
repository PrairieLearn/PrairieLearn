import Button from 'react-bootstrap/Button';

export function NotebookPreviewButton({ name, url }: { name: string; url: string }) {
  if (!name.toLowerCase().endsWith('.ipynb')) return null;

  return (
    <Button
      type="button"
      variant="outline-secondary"
      size="sm"
      aria-label={`Preview ${name}`}
      aria-haspopup="dialog"
      data-bs-toggle="modal"
      data-bs-target="#notebook-preview"
      data-notebook-url={url}
      data-notebook-name={name}
    >
      <i className="bi bi-eye me-1" aria-hidden="true" />
      Preview
    </Button>
  );
}
