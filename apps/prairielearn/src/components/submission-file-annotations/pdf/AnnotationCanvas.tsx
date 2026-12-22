import clsx from 'clsx';
import Konva from 'konva';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Arrow, Group, Layer, Rect, Stage, Transformer } from 'react-konva';

import { ANNOTATION_SCALE, type Annotation } from '../../../lib/submission-file-annotations/pdf.js';
import { RUBRIC_ITEM_MIME_TYPE } from '../rubric-ui.js';

import { PdfCanvas } from './PdfCanvas.js';
import { PdfTextLayer } from './PdfTextLayer.js';
import { usePdfWorkspace } from './PdfViewport.js';
import type { TextDraft } from './TextComposer.js';
import { createAnnotation, createEmojiStamp } from './annotation-helpers.js';
import { AnnotationShape } from './annotation-renderer.js';
import { COMMENT_ARROW_STYLE, draggedCommentTip } from './comment-arrow.js';
import type { EmojiStampSettings } from './editor-tools.js';
import type { LoadedPdf } from './load-pdf.js';
import { type PagePoint, SIDE_MARGIN, limitPoint } from './page-layout.js';
import type { PdfTextSelection } from './text-selection.js';

type Gesture = { pointerId: number; start: PagePoint; end: PagePoint } & (
  | { kind: 'select'; additive: boolean }
  | { kind: 'text' }
  | { kind: 'draw'; mark: Annotation }
);

function bounds(start: PagePoint, end: PagePoint) {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

export function AnnotationCanvas({
  pdf,
  geometry,
  padding,
  isImage,
  imageRotation,
  jumpToAnnotation,
  page,
  annotations,
  selectedIds,
  draft,
  scale,
  actions,
  children,
}: {
  pdf: LoadedPdf['pdf'];
  geometry: LoadedPdf['pages'][number];
  padding: { top: number; bottom: number };
  imageRotation?: number;
  isImage: boolean;
  jumpToAnnotation?: { id: string };
  page: number;
  annotations: Annotation[];
  selectedIds: string[];
  draft?: TextDraft;
  scale: number;
  actions: {
    add: (mark: Annotation, page: number) => void;
    changeSelection: (ids: string[], page: number) => void;
    dropFeedback: (point: PagePoint, page: number, transfer: DataTransfer) => void;
    editAnnotation: (mark: Annotation, page: number) => void;
    requestText: (point: PagePoint, page: number, arrowTip?: PagePoint) => void;
    selectText: (selection: PdfTextSelection, page: number) => void;
    updatePage: (marks: Annotation[], page: number) => void;
  };
  children: ReactNode;
}) {
  const { tool, brush, stamp, viewportRef, available, cancelGestureRef, pendingFileName } =
    usePdfWorkspace();
  const editing = !!pendingFileName;
  const composerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const transformerRef = useRef<Konva.Transformer>(null);
  // Pointer events can outpace the preview render, so always finish the latest gesture.
  const gestureRef = useRef<Gesture>(undefined);
  const [gesture, setGesture] = useState<Gesture>();
  const dragAnchorRef = useRef<string | undefined>(undefined);
  const [stampPreview, setStampPreview] = useState<{
    point: PagePoint;
    stamp: EmojiStampSettings;
    scale: number;
  }>();

  const resetGesture = useEffectEvent(cancelGesture);
  const releasePointer = useEffectEvent(release);
  // Pointer capture belongs to this canvas until the tool changes or the page leaves the viewport.
  useEffect(() => {
    resetGesture();
    return () => releasePointer();
  }, [page, tool]);

  // Konva's Transformer needs the live nodes for the current React selection.
  useEffect(() => {
    const stage = stageRef.current,
      transformer = transformerRef.current;
    if (!stage || !transformer) return;
    transformer.nodes(
      tool === 'select' && !editing
        ? selectedIds.flatMap((id) => {
            const node = stage.findOne(`#${id}`);
            return node ? [node] : [];
          })
        : [],
    );
    transformer.getLayer()?.batchDraw();
  }, [selectedIds, annotations, tool, editing]);

  // Wait for the selected page to render at its fitted scale. Center the actual
  // rubric box, which can be far from the drawing or the tip of a comment arrow.
  useEffect(() => {
    if (!jumpToAnnotation) return;
    const frame = requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      const stage = stageRef.current;
      const mark = stage?.findOne<Konva.Group>(`#${jumpToAnnotation.id}`);
      if (!viewport || !stage || !mark) return;
      const box = (mark.findOne('.rubric-box') ?? mark).getClientRect();
      const canvas = stage.container().getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      viewport.scrollBy({
        left: canvas.left - view.left + box.x + (box.width - view.width) / 2,
        top: canvas.top - view.top + box.y + (box.height - view.height) / 2,
      });
      viewport.scrollIntoView({ block: 'nearest' });
      viewport.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpToAnnotation, viewportRef]);

  // The actual text can be offset from its anchor by a highlight, arrow or rotation.
  // Use its rendered bounds and temporarily replace it with the editable HTML.
  useLayoutEffect(() => {
    const editor = composerRef.current;
    const stage = stageRef.current;
    if (!editor || !stage || !available) return;
    const group =
      draft?.id && draft.action === 'edit' ? stage.findOne<Konva.Group>(`#${draft.id}`) : undefined;
    const note = group?.findOne('.note-text') ?? group?.findOne('.rubric-box');
    const box = note?.getClientRect({ relativeTo: stage });
    const x = (box?.x ?? draft?.x ?? 0) * scale;
    const y = (box?.y ?? draft?.y ?? 0) * scale;
    const left = -SIDE_MARGIN * scale;
    const room = stage.width() - editor.offsetWidth;
    // A zoomed-out sheet can be narrower than the popover. Center it over the sheet.
    editor.style.left = `${room < 0 ? left + room / 2 : Math.max(left, Math.min(x, left + room))}px`;
    editor.style.top = `${y}px`;
    group?.hide();
    // Let the viewport restore its scroll position after zooming or resizing first.
    const frame = requestAnimationFrame(() => {
      editor.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    return () => {
      cancelAnimationFrame(frame);
      group?.show();
    };
  }, [draft?.id, draft?.action, draft?.x, draft?.y, scale, available]);

  function point(): PagePoint | undefined {
    const p = stageRef.current?.getRelativePointerPosition();
    return p ? limitPoint(p, geometry, SIDE_MARGIN) : undefined;
  }
  function updateGesture(next: Gesture) {
    gestureRef.current = next;
    setGesture(next);
  }
  function release() {
    const active = gestureRef.current;
    if (!active) return;
    cancelGestureRef.current = null;
    gestureRef.current = undefined;
    stageRef.current?.releaseCapture(active.pointerId);
  }
  const stampPosition =
    stampPreview?.stamp === stamp && stampPreview.scale === scale ? stampPreview.point : undefined;
  function previewStamp(event: Konva.KonvaEventObject<PointerEvent>) {
    const position = point();
    setStampPreview(
      position &&
        tool === 'emoji' &&
        !editing &&
        event.evt.isPrimary &&
        event.evt.pointerType !== 'touch'
        ? { point: position, stamp, scale }
        : undefined,
    );
  }
  function start(event: Konva.KonvaEventObject<PointerEvent>) {
    const { evt, target } = event;
    if (evt.button !== 0 || !evt.isPrimary || gestureRef.current || editing) return;
    const pointOnPage = point();
    if (!pointOnPage) return;
    viewportRef.current?.focus({ preventScroll: true });
    const origin = { pointerId: evt.pointerId, start: pointOnPage, end: pointOnPage };
    if (tool === 'select') {
      if (target !== target.getStage()) return;
      const additive = evt.shiftKey || evt.metaKey || evt.ctrlKey;
      if (!additive) actions.changeSelection([], page);
      updateGesture({ ...origin, kind: 'select', additive });
    } else {
      evt.preventDefault();
      actions.changeSelection([], page);
      if (tool === 'emoji') {
        setStampPreview(undefined);
        actions.add(createEmojiStamp(pointOnPage, stamp, brush), page);
        return;
      }
      if (tool === 'text') {
        updateGesture({ ...origin, kind: 'text' });
      } else {
        const mark = createAnnotation(tool, pointOnPage, brush);
        if (tool === 'pen' || tool === 'highlighter' || tool === 'arrow') {
          mark.points = [0, 0, 0, 0];
        }
        updateGesture({ ...origin, kind: 'draw', mark });
      }
    }
    cancelGestureRef.current = cancelGesture;
    stageRef.current?.setPointerCapture(evt.pointerId);
  }
  function move(event: Konva.KonvaEventObject<PointerEvent>) {
    previewStamp(event);
    const active = gestureRef.current;
    if (!active || event.evt.pointerId !== active.pointerId) return;
    const end = point();
    if (!end) return;
    if (active.kind !== 'draw') {
      updateGesture({ ...active, end });
      return;
    }
    const { mark, start } = active;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    let next: Annotation;
    if (mark.kind === 'pen' || mark.kind === 'highlighter') {
      const [x, y] = mark.points.slice(-2);
      if (Math.hypot(dx - x, dy - y) < 0.6 || mark.points.length >= 40_000) return;
      next = {
        ...mark,
        points: [...mark.points, dx, dy],
        width: Math.max(mark.width, Math.abs(dx)),
        height: Math.max(mark.height, Math.abs(dy)),
      };
    } else if (mark.kind === 'arrow') {
      next = {
        ...mark,
        points: [0, 0, dx, dy],
        width: Math.max(1, Math.abs(dx)),
        height: Math.max(1, Math.abs(dy)),
      };
    } else {
      next = { ...mark, ...bounds(start, end) };
    }
    updateGesture({ ...active, end, mark: next });
  }
  function finish(event: Konva.KonvaEventObject<PointerEvent>) {
    const active = gestureRef.current;
    if (!active || event.evt.pointerId !== active.pointerId) return;
    release();
    setGesture(undefined);
    if (active.kind === 'text') {
      const end = point() ?? active.start;
      const arrowTip = draggedCommentTip(active.start, end, scale, geometry);
      actions.requestText(arrowTip ? end : active.start, page, arrowTip);
    } else if (active.kind === 'select') {
      const stage = stageRef.current!;
      const box = bounds(active.start, point() ?? active.end);
      const hits =
        box.width > 2 && box.height > 2
          ? annotations
              .filter(({ id }) => {
                const node = stage.findOne(`#${id}`);
                return (
                  node &&
                  Konva.Util.haveIntersection(box, node.getClientRect({ relativeTo: stage }))
                );
              })
              .map(({ id }) => id)
          : [];
      actions.changeSelection(
        active.additive ? [...new Set([...selectedIds, ...hits])] : hits,
        page,
      );
    } else {
      const { mark } = active;
      if (
        (mark.kind === 'rectangle' || mark.kind === 'ellipse') &&
        (mark.width < 2 || mark.height < 2)
      ) {
        return;
      }
      if (mark.kind === 'arrow' && Math.hypot(mark.points[2], mark.points[3]) <= 3) return;
      actions.add(mark, page);
    }
  }
  function cancelGesture() {
    release();
    dragAnchorRef.current = undefined;
    setGesture(undefined);
    setStampPreview(undefined);
  }
  function commitTransforms(ids: string[]) {
    const marks = annotations.map((annotation) => {
      const node = ids.includes(annotation.id)
        ? stageRef.current?.findOne(`#${annotation.id}`)
        : undefined;
      if (!node) return annotation;
      const scaleX = Math.min(ANNOTATION_SCALE.max, Math.max(ANNOTATION_SCALE.min, node.scaleX()));
      const scaleY = Math.min(ANNOTATION_SCALE.max, Math.max(ANNOTATION_SCALE.min, node.scaleY()));
      // Non-strict Konva updates don't reapply a prop that stayed at its bound.
      node.scale({ x: scaleX, y: scaleY });
      const arrowGeometry: Pick<Annotation, 'arrowTip' | 'commentOffset' | 'height'> | undefined =
        node.getAttr('arrowGeometry');
      const box = node.getClientRect({ relativeTo: stageRef.current! });
      const offsetX = Math.max(
        -SIDE_MARGIN - box.x,
        Math.min(0, geometry.width + SIDE_MARGIN - box.x - box.width),
      );
      const offsetY = Math.max(
        -padding.top - box.y,
        Math.min(0, geometry.height + padding.bottom - box.y - box.height),
      );
      const tip = arrowGeometry?.arrowTip && node.getTransform().point(arrowGeometry.arrowTip);
      node.move({ x: offsetX, y: offsetY });
      return {
        ...annotation,
        ...arrowGeometry,
        ...(tip && { arrowTip: node.getTransform().copy().invert().point(tip) }),
        x: node.x(),
        y: node.y(),
        scaleX,
        scaleY,
        rotation: node.rotation(),
      };
    });
    actions.updatePage(marks, page);
  }
  function selectObject(
    annotation: Annotation,
    event?: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) {
    const native = event?.evt;
    actions.changeSelection(
      native && (native.shiftKey || native.metaKey || native.ctrlKey)
        ? selectedIds.includes(annotation.id)
          ? selectedIds.filter((id) => id !== annotation.id)
          : [...selectedIds, annotation.id]
        : [annotation.id],
      page,
    );
  }
  // Transformer moves all attached nodes. Its drag events include each node, but the gesture is one undo step.
  function startObjectDrag(event: Konva.KonvaEventObject<DragEvent>) {
    const id = event.target.id();
    if (dragAnchorRef.current || !annotations.some((a) => a.id === id)) return;
    dragAnchorRef.current = id;
    if (!selectedIds.includes(id)) actions.changeSelection([id], page);
  }
  function finishObjectDrag(event: Konva.KonvaEventObject<DragEvent>) {
    const id = event.target.id();
    if (id !== dragAnchorRef.current) return;
    dragAnchorRef.current = undefined;
    commitTransforms(selectedIds.includes(id) ? selectedIds : [id]);
  }
  const arrowPreview = draft?.arrowTip
    ? draft
    : gesture?.kind === 'text'
      ? { ...gesture.end, arrowTip: draggedCommentTip(gesture.start, gesture.end, scale, geometry) }
      : undefined;
  return (
    <div
      className={clsx('paper position-relative bg-white shadow-sm mx-auto', `tool-${tool}`)}
      data-testid="annotation-paper"
      style={{
        width: geometry.width * scale,
        height: geometry.height * scale,
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes(RUBRIC_ITEM_MIME_TYPE)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes(RUBRIC_ITEM_MIME_TYPE)) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        actions.dropFeedback(
          limitPoint(
            { x: (event.clientX - bounds.left) / scale, y: (event.clientY - bounds.top) / scale },
            geometry,
            SIDE_MARGIN,
          ),
          page,
          event.dataTransfer,
        );
      }}
    >
      <PdfCanvas
        imageRotation={imageRotation}
        pdf={pdf}
        pageNumber={page}
        width={geometry.width * scale}
      />
      <Stage
        ref={stageRef}
        className="position-absolute"
        style={{ left: -SIDE_MARGIN * scale, top: -padding.top * scale }}
        x={SIDE_MARGIN * scale}
        y={padding.top * scale}
        width={(geometry.width + 2 * SIDE_MARGIN) * scale}
        height={(geometry.height + padding.top + padding.bottom) * scale}
        scaleX={scale}
        scaleY={scale}
        onPointerEnter={previewStamp}
        onPointerLeave={() => setStampPreview(undefined)}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={cancelGesture}
        onDragStart={startObjectDrag}
        onDragEnd={finishObjectDrag}
      >
        <Layer>
          {annotations.map((annotation) => (
            <AnnotationShape
              key={annotation.id}
              annotation={annotation}
              page={geometry}
              interactive={tool === 'select' && !editing}
              scale={scale}
              selected={selectedIds.includes(annotation.id)}
              onMoveTip={() => commitTransforms([annotation.id])}
              onSelect={(event) => selectObject(annotation, event)}
              onEdit={() => {
                if (annotation.kind === 'text' || annotation.kind === 'comment') {
                  actions.editAnnotation(annotation, page);
                }
              }}
            />
          ))}
          <Transformer
            ref={transformerRef}
            visible={tool === 'select' && selectedIds.length > 0}
            flipEnabled={false}
            enabledAnchors={
              selectedIds.length > 1
                ? ['top-left', 'top-right', 'bottom-left', 'bottom-right']
                : undefined
            }
            borderStroke="#0d6efd"
            anchorStroke="#0d6efd"
            anchorSize={9}
            padding={5}
            boundBoxFunc={(oldBox, newBox) =>
              Math.abs(newBox.width) < 8 || Math.abs(newBox.height) < 8 ? oldBox : newBox
            }
            keepRatio
            onTransformEnd={() => commitTransforms(selectedIds)}
          />
          {gesture?.kind === 'draw' && (
            <AnnotationShape annotation={gesture.mark} page={geometry} />
          )}
        </Layer>
        <Layer listening={false}>
          {arrowPreview?.arrowTip && (
            <Arrow
              {...COMMENT_ARROW_STYLE}
              x={arrowPreview.x}
              y={arrowPreview.y}
              points={[0, 0, arrowPreview.arrowTip.x, arrowPreview.arrowTip.y]}
            />
          )}
          {gesture?.kind === 'select' && (
            <Rect
              {...bounds(gesture.start, gesture.end)}
              fill="rgba(13,110,253,.1)"
              stroke="#0d6efd"
              strokeWidth={1 / scale}
              dash={[5 / scale, 4 / scale]}
            />
          )}
          {draft?.selection && <AnnotationShape page={geometry} annotation={draft.selection} />}
          {tool === 'emoji' && stampPosition && !editing && (
            <Group opacity={0.45} listening={false}>
              <AnnotationShape
                page={geometry}
                annotation={createEmojiStamp(stampPosition, stamp, brush, 'stamp-preview')}
              />
            </Group>
          )}
        </Layer>
      </Stage>
      {!isImage && (
        <PdfTextLayer
          pdf={pdf}
          pageNumber={page}
          scale={scale}
          enabled={(tool === 'highlighter' || tool === 'text') && !editing}
          onTextClick={tool === 'text' ? (point) => actions.requestText(point, page) : undefined}
          onSelection={(selection) => actions.selectText(selection, page)}
        />
      )}
      {draft && (
        <div
          ref={composerRef}
          className="text-composer annotation-comment-popover popover position-absolute shadow overflow-auto"
          role="group"
          aria-label="Annotation note"
        >
          {children}
        </div>
      )}
    </div>
  );
}
