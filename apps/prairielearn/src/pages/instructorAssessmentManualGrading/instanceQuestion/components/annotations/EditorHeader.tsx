import Button from 'react-bootstrap/Button';
import ButtonGroup from 'react-bootstrap/ButtonGroup';

import type { EditorViewProps } from './types.js';

export function EditorHeader({
  title,
  groups,
  file,
  disabled,
  onSelect,
}: Pick<EditorViewProps, 'groups' | 'file' | 'onSelect'> & {
  title: string;
  disabled: boolean;
}) {
  return (
    <header className="d-grid align-items-center column-gap-3 row-gap-1 mb-3">
      <Button
        size="sm"
        variant="outline-secondary"
        className="text-nowrap"
        onClick={() => onSelect(null)}
      >
        <i className="bi bi-arrow-left me-1" aria-hidden="true" />
        Back
      </Button>
      <h2 className="h5 text-break mb-0" tabIndex={-1}>
        {title}
      </h2>
      {groups.length > 1 && (
        <ButtonGroup size="sm" className="annotation-type-switcher" aria-label="Annotation type">
          {groups.map((group) => (
            <Button
              key={group.title}
              variant={group.file === file ? 'primary' : 'outline-secondary'}
              aria-pressed={group.file === file}
              disabled={disabled}
              onClick={group.file === file ? undefined : () => onSelect(group.file)}
            >
              {group.title} ({group.files.length})
            </Button>
          ))}
        </ButtonGroup>
      )}
    </header>
  );
}
