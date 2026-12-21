import { partition } from 'es-toolkit';
import { useMemo } from 'react';
import Button from 'react-bootstrap/Button';
import ButtonGroup from 'react-bootstrap/ButtonGroup';

import { usesPassageAnnotations } from '../../../../../lib/submission-files.js';
import { groupSubmittedFiles } from '../../instanceQuestion.shared.js';

import type { EditorViewProps } from './types.js';

export function useEditorGroups({ file, files }: EditorViewProps) {
  return useMemo(() => {
    const [textFiles, documents] = partition(files, ({ kind }) => usesPassageAnnotations(kind));
    const sections = groupSubmittedFiles(textFiles, 'Text responses');
    const groups = [
      { title: 'Text', files: sections.flatMap((section) => section.files) },
      { title: 'Documents', files: documents },
    ].filter((group) => group.files.length > 0);
    const current = groups.find((group) => group.files.includes(file))!;
    return { groups, current, sections };
  }, [files, file]);
}

export function EditorHeader({
  title,
  groups,
  current,
  disabled,
  onSelect,
}: Pick<ReturnType<typeof useEditorGroups>, 'groups' | 'current'> & {
  title: string;
  disabled: boolean;
  onSelect: EditorViewProps['onSelect'];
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
    </header>
  );
}
