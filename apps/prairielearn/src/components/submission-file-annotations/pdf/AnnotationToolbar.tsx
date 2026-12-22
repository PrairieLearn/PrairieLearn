import clsx from 'clsx';
import { type ReactNode, useId } from 'react';
import { Button, Dropdown } from 'react-bootstrap';

import { OverlayTrigger } from '@prairielearn/ui/overlay-trigger';

import {
  type Annotation,
  type AnnotationDocument,
  getPageAnnotations,
} from '../../../lib/submission-file-annotations/pdf.js';
import { ColorPicker } from '../ColorPicker.js';
import { DownloadOriginalFile, type OriginalFile } from '../DownloadOriginalFile.js';
import { Icon, IconButton } from '../Icon.js';
import { ToolbarPopover } from '../ToolbarPopover.js';

import { StrokeWidthPicker, TextSizePicker } from './BrushControls.js';
import { EmojiPanel } from './EmojiPanel.js';
import { usePdfWorkspace } from './PdfViewport.js';
import { type BrushSettings, TOOLS, type Tool } from './editor-tools.js';

export function AnnotationToolbar({
  children,
  originalFile,
  document: doc,
  annotation,
  userId,
  onBrushCommit,
  onToolChange,
  onUndo,
  onRedo,
  onClear,
  onRotate,
}: {
  children: ReactNode;
  originalFile: OriginalFile;
  document: AnnotationDocument;
  annotation?: Annotation;
  userId: string;
  onBrushCommit: (patch: Partial<BrushSettings>) => void;
  onToolChange: (tool: Tool) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onRotate?: () => void;
  onClear: (scope: 'page' | 'all') => void;
}) {
  const {
    current,
    tool,
    brush,
    setBrush,
    stamp,
    setStamp,
    pendingFileName,
    hasMultiplePages,
    hasImages,
    clearMenu,
  } = usePdfWorkspace();
  const brushProps = { annotation, onBrushChange: setBrush, onBrushCommit };
  const unavailable = clearMenu.annotated.find((section) => !section.clearAnnotations);
  const canClearPage = !pendingFileName && getPageAnnotations(doc, current.page).length > 0;
  const clearMenuId = useId();
  const toolTooltipId = useId();
  const clearButtonText = hasMultiplePages ? 'Clear' : 'Clear annotations';
  const clearButtonProps = {
    variant: 'outline-danger',
    size: 'sm',
    className: 'clear-annotations-button',
    title: clearButtonText,
    'aria-label': clearButtonText,
    disabled: !!pendingFileName || !clearMenu.annotated.length,
  } as const;
  const clearLabel = (
    <>
      <Icon name="eraser" size={20} />
      <span>{clearButtonText}</span>
    </>
  );
  return (
    <>
      <div className="d-flex flex-wrap gap-1" role="group" aria-label="Drawing tools">
        {TOOLS.map(({ id, name, shortcut, icon, hint }) =>
          id === 'emoji' ? (
            <ToolbarPopover
              key={id}
              label={`${name} (${shortcut})`}
              title={`${name} (${shortcut}). ${hint}`}
              heading="Emoji stamps"
              icon={<Icon name={icon} size={20} />}
              active={tool === id}
              onOpen={() => onToolChange(id)}
            >
              {(close) => (
                <EmojiPanel
                  userId={userId}
                  stamp={stamp}
                  onChange={(value) => {
                    setStamp(value);
                    onToolChange('emoji');
                  }}
                  onChoose={close}
                />
              )}
            </ToolbarPopover>
          ) : (
            <OverlayTrigger
              key={id}
              placement="bottom"
              tooltip={{
                props: { id: `${toolTooltipId}-${id}` },
                body: (
                  <>
                    <strong>
                      {name} ({shortcut})
                    </strong>
                    <div>{hint}</div>
                  </>
                ),
              }}
              rootClose
            >
              <button
                type="button"
                className={clsx(
                  'btn btn-sm tool-button',
                  tool === id ? 'btn-primary active' : 'btn-outline-secondary',
                )}
                aria-label={`${name} (${shortcut})`}
                aria-pressed={tool === id}
                onClick={() => onToolChange(id)}
              >
                <Icon name={icon} size={20} />
                {tool === id && <span>{name}</span>}
              </button>
            </OverlayTrigger>
          ),
        )}
      </div>
      <div className="d-flex flex-wrap gap-1" role="group" aria-label="Markup settings">
        <ColorPicker
          label="Ink color"
          color={brush.color}
          onChange={(color) => onBrushCommit({ color })}
        />
        <ToolbarPopover label="Stroke width" icon={<Icon name="border-width" size={20} />}>
          <StrokeWidthPicker {...brushProps} brush={brush} tool={tool} />
        </ToolbarPopover>
        <ToolbarPopover label="Text size" icon={<Icon name="type" size={20} />}>
          <TextSizePicker {...brushProps} fontSize={brush.fontSize} />
        </ToolbarPopover>
        {children}
      </div>
      <div className="d-flex gap-1 ms-auto">
        {/* Reserve space so switching files cannot wrap Undo and Redo onto another row. */}
        {hasImages && (
          <Button
            size="sm"
            variant="outline-secondary"
            className={clsx('border-0', !onRotate && 'invisible')}
            aria-label="Rotate image counterclockwise"
            title="Rotate image counterclockwise by 90°"
            disabled={!onRotate || !!pendingFileName}
            onClick={onRotate}
          >
            <Icon name="arrow-counterclockwise" size={20} />
            90°
          </Button>
        )}
        <IconButton
          icon="arrow-counterclockwise"
          size={20}
          title="Undo (⌘Z)"
          label="Undo"
          disabled={!onUndo || !!pendingFileName}
          onClick={onUndo}
        />
        <IconButton
          icon="arrow-clockwise"
          size={20}
          title="Redo (⇧⌘Z)"
          label="Redo"
          disabled={!onRedo || !!pendingFileName}
          onClick={onRedo}
        />
        <DownloadOriginalFile {...originalFile} />
        {hasMultiplePages ? (
          <Dropdown align="end" onToggle={clearMenu.onToggle}>
            <Dropdown.Toggle id={clearMenuId} {...clearButtonProps}>
              {clearLabel}
            </Dropdown.Toggle>
            <Dropdown.Menu className="position-fixed" popperConfig={{ strategy: 'fixed' }}>
              <Dropdown.Item
                as="button"
                type="button"
                disabled={!canClearPage}
                onClick={() => onClear('page')}
              >
                Clear annotations from this page
              </Dropdown.Item>
              <Dropdown.Item
                as="button"
                type="button"
                disabled={clearButtonProps.disabled || !!unavailable}
                onClick={() => onClear('all')}
              >
                Clear annotations from all pages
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
        ) : (
          <Button {...clearButtonProps} onClick={() => onClear('all')}>
            {clearLabel}
          </Button>
        )}
      </div>
    </>
  );
}
