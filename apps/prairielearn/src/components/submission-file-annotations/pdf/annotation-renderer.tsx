import Konva from 'konva';
import { useLayoutEffect, useRef } from 'react';
import { Arrow, Circle, Group } from 'react-konva';

import type { Annotation, PageGeometry } from '../../../lib/submission-file-annotations/pdf.js';
import { type RubricEvidence } from '../../../lib/submission-file-annotations/rubric.js';
import { parseComment } from '../comment-math.js';
import { RUBRIC_REFERENCE_FONT_SIZE } from '../rubric-ui.js';

import { COMMENT_ARROW_STYLE, arrowCommentOffset } from './comment-arrow.js';
import { type NoteParts, TEXT_FONT, noteText, prepareNote } from './note-text.js';
import { type PagePoint, SIDE_MARGIN, limitPoint, pageMargins } from './page-layout.js';

const EMOJI_FONT = 'Apple Color Emoji, Segoe UI Emoji, Noto Color Emoji, sans-serif';

type PageSize = Pick<PageGeometry, 'width' | 'height'>;
const RUBRIC_GAP = 4;

function rubricBox(reference: RubricEvidence, page: PageSize) {
  const padding = 7;
  const group = new Konva.Group({ name: 'rubric-box' });
  const border = new Konva.Rect({
    fill: '#f8f9fa',
    stroke: '#adb5bd',
    strokeWidth: 1,
    cornerRadius: 4,
  });
  group.add(border);
  const typography = {
    fontSize: RUBRIC_REFERENCE_FONT_SIZE,
    fontFamily: TEXT_FONT,
    lineHeight: 1.25,
    fill: '#212529',
  };
  const lines = [
    new Konva.Text({ ...typography, text: 'Rubric item', fill: '#495057' }),
    new Konva.Text({ ...typography, text: reference.description, fontStyle: 'bold' }),
  ];
  if (reference.explanation) {
    lines.push(new Konva.Text({ ...typography, text: reference.explanation }));
  }
  group.add(...lines);
  function layout(width: number) {
    let y = padding;
    for (const line of lines) {
      line.width(Math.max(1, width - 2 * padding));
      line.position({ x: padding, y });
      y += line.height() + 3;
    }
    const size = { width, height: y - 3 + padding };
    group.size(size);
    border.size(size);
  }
  const availableWidth = Math.max(1, page.width - 8);
  layout(Math.min(240, availableWidth));
  if (group.height() > page.height - 8 && group.width() < availableWidth) layout(availableWidth);
  if (group.height() > page.height - 8) {
    // Keep exceptionally long references from covering an entire page of student work.
    const height = Math.max(1, page.height / 2);
    const footer = new Konva.Text({
      ...typography,
      text: 'Full rubric item in submission feedback.',
      width: Math.max(1, group.width() - 2 * padding),
      x: padding,
      fill: '#495057',
      fontStyle: 'italic',
    });
    footer.y(Math.max(0, height - padding - footer.height()));
    const lineHeight = typography.fontSize * typography.lineHeight;
    for (const line of lines) {
      const available = Math.floor((footer.y() - 3 - line.y()) / lineHeight) * lineHeight;
      if (available <= 0) line.hide();
      else if (line.height() > available) line.height(available).ellipsis(true);
    }
    group.add(footer);
    group.height(height);
    border.height(height);
  }
  return group;
}

export function fitComment(annotation: Annotation, page: PageSize, height?: number): Annotation {
  if (annotation.kind !== 'comment' && annotation.kind !== 'text') return annotation;
  if (height === undefined) {
    // Keep the requested anchor until the equations are measured. Fitting the
    // raw TeX here can push a short formula far above the click near a page edge.
    if (parseComment(annotation.text).length > 1) return annotation;
    height = measureNoteHeight(annotation, page);
  }
  // A rotated note's local height no longer measures distance to the page bottom.
  if (annotation.rotation) return { ...annotation, height };
  if (annotation.kind === 'text') {
    return {
      ...annotation,
      height,
      y: Math.max(0, Math.min(annotation.y, page.height - height - 8)),
    };
  }
  // Pick a side only on initial placement. Moving the tip past the box
  // must not flip it to the opposite side on the next edit or redraw.
  // Earlier math notes saved a provisional offset with the initial height of 1.
  if (annotation.arrowTip && (!annotation.commentOffset || annotation.height === 1)) {
    return {
      ...annotation,
      height,
      commentOffset: arrowCommentOffset(
        annotation,
        annotation.arrowTip,
        annotation.width,
        height,
        page,
      ),
    };
  }
  const offset = annotation.commentOffset ?? { x: 0, y: 0 };
  return {
    ...annotation,
    height,
    commentOffset: {
      ...offset,
      y: Math.max(-annotation.y + 8, Math.min(offset.y, page.height - annotation.y - height - 8)),
    },
  };
}

function measureNoteHeight(annotation: Annotation, page: PageSize): number {
  let height = 0;
  if (annotation.text) {
    const text = noteText(annotation);
    height = text.height();
    text.destroy();
  }
  if (annotation.rubricEvidence) {
    const box = rubricBox(annotation.rubricEvidence, page);
    height += (height ? RUBRIC_GAP : 0) + box.height();
    box.destroy();
  }
  return height;
}

// Return the visible mark the rubric box should follow. A passage comment follows its note.
function addMark(
  group: Konva.Group,
  annotation: Annotation,
  text: Konva.Text | Konva.Group | undefined,
): Konva.Node {
  const stroke = {
    stroke: annotation.color,
    strokeWidth: annotation.strokeWidth,
    lineCap: 'round' as const,
    lineJoin: 'round' as const,
    hitStrokeWidth: Math.max(12, annotation.strokeWidth),
  };
  switch (annotation.kind) {
    case 'pen':
    case 'highlighter':
      return group.add(
        new Konva.Line({
          ...stroke,
          points: annotation.points,
          opacity: annotation.kind === 'highlighter' ? 0.3 : 1,
        }),
      );
    case 'arrow':
      return group.add(
        new Konva.Arrow({
          ...stroke,
          points: annotation.points,
          fill: annotation.color,
          pointerLength: Math.max(10, annotation.strokeWidth * 3),
          pointerWidth: Math.max(10, annotation.strokeWidth * 3),
        }),
      );
    case 'rectangle':
      return group.add(
        new Konva.Rect({ ...stroke, width: annotation.width, height: annotation.height }),
      );
    case 'ellipse':
      return group.add(
        new Konva.Ellipse({
          ...stroke,
          x: annotation.width / 2,
          y: annotation.height / 2,
          radiusX: annotation.width / 2,
          radiusY: annotation.height / 2,
        }),
      );
    case 'text':
      return group.add(text ?? new Konva.Rect());
    case 'emoji':
      return group.add(
        new Konva.Text({
          text: annotation.text,
          fontSize: annotation.fontSize,
          fontFamily: EMOJI_FONT,
          fill: annotation.color,
          lineHeight: 1.25,
          padding: 2,
        }),
      );
    case 'text-highlight':
      for (const rect of annotation.rects ?? []) {
        group.add(new Konva.Rect({ ...rect, fill: annotation.color, opacity: 0.3 }));
      }
      return group;
    case 'comment': {
      const rectangles = annotation.rects ?? [];
      for (const rect of rectangles) {
        group.add(new Konva.Rect({ ...rect, fill: '#ffdf5d', opacity: 0.35 }));
      }
      const note = new Konva.Rect(
        annotation.commentOffset ?? {
          x: 0,
          y: rectangles.length
            ? Math.max(...rectangles.map((rect) => rect.y + rect.height)) + 8
            : 0,
        },
      );
      group.add(note);
      if (text) {
        text.position(note.position());
        note.setAttrs({
          width: text.width(),
          height: text.height(),
          fill: '#fff8d8',
          stroke: '#d6aa2c',
          strokeWidth: 1,
          cornerRadius: 4,
        });
        group.add(text);
      }
      return note;
    }
  }
}

// Math layout finishes after the edit has been saved. Preserve the resolved position
// on the next explicit edit, without creating an autosave just for measuring the note.
const measuredNotes = new WeakMap<Annotation, Annotation>();

export function measuredNote(annotation: Annotation) {
  return measuredNotes.get(annotation) ?? annotation;
}

export function toggleCommentArrow(mark: Annotation, page: PageSize): Annotation {
  const annotation = measuredNote(mark);
  if (annotation.arrowTip) {
    const { arrowTip: _removed, ...rest } = annotation;
    return rest;
  }
  const transform = new Konva.Transform()
    .translate(annotation.x, annotation.y)
    .rotate((annotation.rotation * Math.PI) / 180)
    .scale(annotation.scaleX, annotation.scaleY);
  const offset = annotation.commentOffset ?? { x: 0, y: 0 };
  const center = transform.point({
    x: offset.x + annotation.width / 2,
    y: offset.y + annotation.height / 2,
  });
  const distance = (annotation.width * annotation.scaleX) / 2 + 48;
  const tip = limitPoint(
    {
      x: center.x + (center.x > page.width / 2 ? -distance : distance),
      y: center.y - 32,
    },
    page,
  );
  return { ...annotation, arrowTip: transform.invert().point(tip) };
}

function arrowPoints(note: Annotation, tip: PagePoint) {
  const offset = note.commentOffset ?? { x: 0, y: 0 };
  const x = Math.max(offset.x, Math.min(tip.x, offset.x + note.width));
  const y = Math.max(offset.y, Math.min(tip.y, offset.y + note.height));
  return [x, y, tip.x, tip.y];
}

// Use the same shapes and page coordinates in the editor, published feedback and flattened PDF.
function drawAnnotation(
  group: Konva.Group,
  annotation: Annotation,
  page: PageSize,
  parts?: NoteParts,
) {
  const text =
    (annotation.kind === 'text' || annotation.kind === 'comment') && annotation.text
      ? noteText(annotation, parts)
      : undefined;
  const box = annotation.rubricEvidence && rubricBox(annotation.rubricEvidence, page);
  if (parts && text) {
    annotation = fitComment(
      annotation,
      page,
      text.height() + (box ? RUBRIC_GAP + box.height() : 0),
    );
    if (annotation.kind === 'text') text.y(annotation.y - group.y());
  }
  const mark = addMark(group, annotation, text);
  text?.name('note-text');
  if (!box) return annotation;
  const bounds = mark.getClientRect({ relativeTo: group.getParent()! });
  const x = Math.max(
    -SIDE_MARGIN + 1,
    Math.min(bounds.x, page.width + SIDE_MARGIN - box.width() - 1),
  );
  const gap = bounds.height ? RUBRIC_GAP : 0;
  // Rotating a photo can carry its side notes into the space above or below the paper.
  const lower = Math.min(0, bounds.y);
  const upper = Math.max(page.height, bounds.y + bounds.height);
  let y = bounds.y + bounds.height + gap;
  if (y + box.height() > upper && bounds.y - lower >= gap + box.height()) {
    y = bounds.y - gap - box.height();
  }
  y = Math.max(lower, Math.min(y, upper - box.height() - 1));
  // Keep the text upright and at a fixed point size even when the mark is rotated or stretched.
  box.setAttrs(group.getTransform().copy().invert().translate(x, y).decompose());
  group.add(box);
  return annotation;
}

function groupConfig(annotation: Annotation) {
  return {
    id: annotation.id,
    x: annotation.x,
    y: annotation.y,
    scaleX: annotation.scaleX,
    scaleY: annotation.scaleY,
    rotation: annotation.rotation,
  };
}

// Limit both area and edge length so large or unusually narrow pages fit in a canvas.
export function boundedCanvasScale(page: { width: number; height: number }, requested: number) {
  return Math.min(
    requested,
    Math.sqrt(16_000_000 / (page.width * page.height)),
    8192 / page.width,
    8192 / page.height,
  );
}

// Both the published page and the downloaded PDF use the same flattened markup.
export async function renderAnnotationLayer(
  annotations: Annotation[],
  width: number,
  height: number,
  pixelRatio: number,
) {
  const group = new Konva.Group({ listening: false });
  try {
    const parts = await Promise.all(
      annotations.map((annotation) => prepareNote(annotation) ?? Promise.resolve(undefined)),
    );
    for (const [index, annotation] of annotations.entries()) {
      const mark = new Konva.Group(groupConfig(annotation));
      group.add(mark);
      const note = drawAnnotation(mark, annotation, { width, height }, parts[index]);
      if ((note.kind === 'comment' || note.kind === 'text') && note.arrowTip) {
        const arrow = new Konva.Arrow({
          ...COMMENT_ARROW_STYLE,
          points: arrowPoints(note, note.arrowTip),
        });
        mark.add(arrow);
        arrow.moveToBottom();
      }
    }
    const margins = pageMargins({ width, height }, group.getClientRect());
    const size = {
      width: width + margins.left + margins.right,
      height: height + margins.top + margins.bottom,
    };
    return {
      ...margins,
      canvas: group.toCanvas({
        x: -margins.left,
        y: -margins.top,
        ...size,
        pixelRatio: boundedCanvasScale(size, pixelRatio),
      }),
    };
  } finally {
    group.destroy();
  }
}

export interface AnnotationShapeProps {
  annotation: Annotation;
  page: PageSize;
  interactive?: boolean;
  selected?: boolean;
  scale?: number;
  onMoveTip?: () => void;
  onSelect?: (event?: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => void;
  onEdit?: () => void;
}

export function AnnotationShape({
  annotation,
  page,
  interactive = false,
  selected = false,
  scale = 1,
  onMoveTip,
  onSelect,
  onEdit,
}: AnnotationShapeProps) {
  const ref = useRef<Konva.Group>(null);
  const arrowRef = useRef<Konva.Arrow>(null);
  const tipRef = useRef<Konva.Circle>(null);
  const layoutRef = useRef(annotation);
  const hasArrow =
    (annotation.kind === 'comment' || annotation.kind === 'text') && !!annotation.arrowTip;

  // The box owns the resize handles. The tip stays in page coordinates
  // while the box moves, scales or rotates underneath it.
  function updateArrow() {
    const group = ref.current;
    const arrow = arrowRef.current;
    const handle = tipRef.current;
    if (!group || !arrow || !handle) return;
    const transform = group.getTransform();
    const arrowTip = transform.copy().invert().point(handle.position());
    const note = layoutRef.current;
    arrow.setAttrs({ ...transform.decompose(), points: arrowPoints(note, arrowTip) });
    group.setAttr('arrowGeometry', {
      arrowTip,
      commentOffset: note.commentOffset,
      height: note.height,
    });
  }

  // Populate the interactive group from the same renderer used to export the markup.
  useLayoutEffect(() => {
    const group = ref.current!;
    group.setAttr('arrowGeometry', undefined);
    const pending = prepareNote(annotation);
    let active = true;
    function draw(parts?: NoteParts) {
      if (!active) return;
      layoutRef.current = drawAnnotation(group, annotation, page, parts);
      if (parts) measuredNotes.set(annotation, layoutRef.current);
      if (annotation.arrowTip) {
        tipRef.current?.position(group.getTransform().point(annotation.arrowTip));
        updateArrow();
      }
      if (parts) group.getLayer()?.findOne<Konva.Transformer>('Transformer')?.forceUpdate();
    }
    if (pending) void pending.then(draw);
    else draw();
    return () => {
      active = false;
      group.destroyChildren();
    };
  }, [annotation, page]);
  function select(event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    event.cancelBubble = true;
    onSelect?.(event);
  }
  function edit(event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    event.cancelBubble = true;
    onEdit?.();
  }
  return (
    <>
      {hasArrow && (
        <Arrow
          ref={arrowRef}
          {...COMMENT_ARROW_STYLE}
          listening={interactive}
          hitStrokeWidth={10 / scale}
          onClick={onSelect}
          onTap={onSelect}
          onDblClick={onEdit}
          onDblTap={onEdit}
        />
      )}
      <Group
        ref={ref}
        {...groupConfig(annotation)}
        draggable={interactive}
        listening={interactive}
        onDragMove={updateArrow}
        onTransform={updateArrow}
        onClick={select}
        onTap={select}
        onDblClick={edit}
        onDblTap={edit}
      />
      {hasArrow && (
        <Circle
          ref={tipRef}
          radius={5 / scale}
          fill="white"
          stroke="#0d6efd"
          strokeWidth={2 / scale}
          hitStrokeWidth={16 / scale}
          opacity={interactive && selected ? 1 : 0}
          draggable={interactive}
          listening={interactive}
          onClick={onSelect}
          onTap={onSelect}
          onDragStart={() => onSelect?.()}
          onDragMove={(event) => {
            const handle = event.target;
            handle.position(limitPoint(handle.position(), page));
            updateArrow();
          }}
          onDragEnd={onMoveTip}
        />
      )}
    </>
  );
}
