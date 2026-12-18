import { useId, useRef, useState } from 'react';

import type { Annotation } from '../../../lib/submission-file-annotations/pdf.js';

import { type BrushSettings, type Tool, brushFor, strokeWidthFor } from './editor-tools.js';

interface BrushHandlers {
  onBrushChange: (patch: Partial<BrushSettings>) => void;
  onBrushCommit: (patch: Partial<BrushSettings>) => void;
}

function BrushRange({
  id,
  field,
  min,
  max,
  step,
  value,
  onBrushChange,
  onBrushCommit,
}: BrushHandlers & {
  id: string;
  field: 'strokeWidth' | 'fontSize';
  min: number;
  max: number;
  step: number;
  value: number;
}) {
  // Preview each movement, then make one undoable edit when the gesture finishes.
  const pendingRef = useRef(false);
  function commit(input: HTMLInputElement) {
    if (!pendingRef.current) return;
    pendingRef.current = false;
    onBrushCommit({ [field]: input.valueAsNumber });
  }
  return (
    <input
      id={id}
      className="form-range"
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={({ currentTarget }) => {
        pendingRef.current = true;
        onBrushChange({ [field]: currentTarget.valueAsNumber });
      }}
      onPointerUp={({ currentTarget }) => commit(currentTarget)}
      onKeyUp={({ currentTarget }) => commit(currentTarget)}
      onBlur={({ currentTarget }) => commit(currentTarget)}
    />
  );
}

export function StrokeWidthPicker({
  brush,
  tool,
  annotation,
  ...handlers
}: BrushHandlers & { brush: BrushSettings; tool: Tool; annotation?: Annotation }) {
  const id = useId();
  const selectedStroke = annotation && brushFor(annotation).strokeWidth;
  const visibleStroke = strokeWidthFor(annotation?.kind ?? tool, brush.strokeWidth);
  return (
    <>
      <label className="field-label" htmlFor={id}>
        <span className="visually-hidden">Stroke width</span>
        <span>{visibleStroke} pt</span>
      </label>
      <BrushRange
        {...handlers}
        id={id}
        field="strokeWidth"
        min={Math.min(1, selectedStroke ?? 1)}
        max={Math.max(8, selectedStroke ?? 8)}
        step={0.5}
        value={brush.strokeWidth}
      />
      <div className="stroke-preview d-flex align-items-center justify-content-center bg-body-tertiary border rounded-1">
        <span style={{ height: Math.min(12, visibleStroke), background: brush.color }} />
      </div>
    </>
  );
}

export function TextSizePicker({
  fontSize,
  annotation,
  ...handlers
}: BrushHandlers & { fontSize: number; annotation?: Annotation }) {
  const id = useId();
  const min = Math.min(12, annotation?.fontSize ?? 12);
  const max = Math.max(48, annotation?.fontSize ?? 48);
  const [entry, setEntry] = useState<{ text: string; size?: number }>();
  function commitNumber() {
    if (entry?.size !== undefined && entry.size !== fontSize) {
      handlers.onBrushCommit({ fontSize: entry.size });
    }
    setEntry(undefined);
  }
  return (
    <>
      <label id={`${id}-label`} className="visually-hidden" htmlFor={id}>
        Text size
      </label>
      <BrushRange
        id={id}
        field="fontSize"
        min={min}
        max={max}
        step={1}
        value={entry?.size ?? fontSize}
        {...handlers}
      />
      <div className="input-group input-group-sm">
        <input
          type="number"
          className="form-control"
          aria-labelledby={`${id}-label ${id}-unit`}
          min={min}
          max={max}
          step={1}
          value={entry?.text ?? fontSize}
          required
          onChange={({ currentTarget: input }) =>
            setEntry({
              text: input.value,
              size: input.validity.valid ? input.valueAsNumber : undefined,
            })
          }
          onBlur={commitNumber}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setEntry(undefined);
            if (event.key === 'Enter') {
              event.preventDefault();
              if (event.currentTarget.reportValidity()) commitNumber();
            }
          }}
        />
        <span id={`${id}-unit`} className="input-group-text">
          pt
        </span>
      </div>
    </>
  );
}
