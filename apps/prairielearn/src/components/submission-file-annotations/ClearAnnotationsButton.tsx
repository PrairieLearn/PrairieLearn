import { useId } from 'react';
import { Button, Dropdown } from 'react-bootstrap';

import { Icon } from './Icon.js';

interface ClearMenu {
  annotated: { fileName: string; error?: boolean; clearAnnotations?: () => void }[];
  onToggle: (open: boolean) => void;
}

export function ClearAnnotationsButton({
  menu: { annotated, onToggle },
  fileName,
  multiple,
  disabled,
}: {
  menu: ClearMenu;
  fileName: string;
  multiple: boolean;
  disabled: boolean;
}) {
  const menuId = useId();
  const unavailable = annotated.find((file) => !file.clearAnnotations);
  const clearCurrent = annotated.find((file) => file.fileName === fileName)?.clearAnnotations;
  const text = multiple ? 'Clear' : 'Clear annotations';
  const buttonProps = {
    variant: 'outline-danger',
    size: 'sm',
    className: 'clear-annotations-button',
    title: text,
    'aria-label': text,
    disabled: disabled || !annotated.length || (!multiple && !!unavailable),
  } as const;
  const label = (
    <>
      <Icon name="eraser" size={20} />
      <span>{text}</span>
    </>
  );

  function clear(all: boolean) {
    let target = fileName;
    let undo = 'Use Undo to restore them.';
    if (all) {
      target = annotated[0].fileName;
      if (annotated.length > 1) {
        target = `all ${annotated.length} annotated text files`;
      }
      if (annotated.length > 1 || target !== fileName) {
        undo = 'Use Undo in each affected file to restore its annotations.';
      }
    }
    // oxlint-disable-next-line no-alert
    if (!window.confirm(`Clear annotations from ${target}? ${undo}`)) return;
    if (all) {
      for (const file of annotated) file.clearAnnotations!();
    } else {
      clearCurrent!();
    }
  }

  if (!multiple) {
    return (
      <Button {...buttonProps} onClick={() => clear(true)}>
        {label}
      </Button>
    );
  }

  return (
    <Dropdown align="end" onToggle={onToggle}>
      <Dropdown.Toggle id={menuId} {...buttonProps}>
        {label}
      </Dropdown.Toggle>
      <Dropdown.Menu className="position-fixed" popperConfig={{ strategy: 'fixed' }}>
        <Dropdown.Item
          as="button"
          type="button"
          disabled={disabled || !clearCurrent}
          onClick={() => clear(false)}
        >
          Clear annotations from this file
        </Dropdown.Item>
        <Dropdown.Item
          as="button"
          type="button"
          disabled={buttonProps.disabled || !!unavailable}
          onClick={() => clear(true)}
        >
          Clear annotations from all files
        </Dropdown.Item>
        {unavailable && (
          <Dropdown.ItemText className="small text-body-secondary">
            {unavailable.error
              ? `Could not open ${unavailable.fileName}.`
              : 'Loading annotated files…'}
          </Dropdown.ItemText>
        )}
      </Dropdown.Menu>
    </Dropdown>
  );
}
