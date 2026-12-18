import { type ReactNode, useMemo } from 'react';
import Button from 'react-bootstrap/Button';
import ButtonGroup from 'react-bootstrap/ButtonGroup';

import { groupSubmittedFiles } from '../../instanceQuestion.shared.js';

import type { EditorViewProps } from './types.js';

export function useEditorGroups({ file, files }: EditorViewProps) {
  return useMemo(() => {
    const groups = groupSubmittedFiles(files, 'Text responses');
    const current = groups.find((group) => group.files.includes(file))!;
    return { groups, current };
  }, [files, file]);
}

export function EditorHeader({
  title,
  groups,
  current,
  disabled,
  onSelect,
  children,
}: ReturnType<typeof useEditorGroups> & {
  title: string;
  disabled: boolean;
  onSelect: EditorViewProps['onSelect'];
  children?: ReactNode;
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
              variant={group === current ? 'primary' : 'outline-secondary'}
              aria-pressed={group === current}
              disabled={disabled}
              onClick={group === current ? undefined : () => onSelect(group.files[0])}
            >
              {group.title} ({group.files.length})
            </Button>
          ))}
        </ButtonGroup>
      )}
      <div className="annotation-header-tools">
        <p className="text-body-secondary small mb-1">
          Your annotations remain private until you grade the submission.
        </p>
        {children}
      </div>
    </header>
  );
}
