import clsx from 'clsx';
import { type ReactNode, useState } from 'react';

import { OverlayTrigger } from '@prairielearn/ui/overlay-trigger';

export function ToolbarPopover({
  label,
  title = label,
  heading = label,
  icon,
  active,
  onOpen,
  children,
}: {
  label: string;
  title?: string;
  heading?: string;
  icon: ReactNode;
  active?: boolean;
  onOpen?: () => void;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  return (
    <OverlayTrigger
      trigger="click"
      placement="bottom"
      show={open}
      popperConfig={{ strategy: 'fixed' }}
      popover={{
        props: {
          className: 'markup-settings-popover',
          // The document's drawing shortcuts should not act on keys pressed in this dialog.
          onKeyDown: (event) => event.stopPropagation(),
        },
        header: heading,
        body: (
          <div className="pl-pdf-annotator">
            {typeof children === 'function' ? children(() => setOpen(false)) : children}
          </div>
        ),
      }}
      rootClose
      flip
      onToggle={(next) => {
        setOpen(next);
        if (next) onOpen?.();
      }}
    >
      <button
        type="button"
        className={clsx(
          'btn btn-sm dropdown-toggle',
          active ? 'btn-primary' : 'btn-outline-secondary',
        )}
        aria-label={label}
        aria-pressed={active}
        title={title}
      >
        {icon}
      </button>
    </OverlayTrigger>
  );
}
