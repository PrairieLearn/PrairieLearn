import { isEqual } from 'es-toolkit';
import { z } from 'zod';

import { AnnotationIdSchema } from './mark.js';
import { PassageAnnotationSchema, type RichTextAnnotationDocument } from './passage.js';
import { type AnnotationDocument, ImageRotationSchema, PdfAnnotationSchema } from './pdf.js';

export type DraftDocument = AnnotationDocument | RichTextAnnotationDocument;

export function documentMarks(document: DraftDocument | null | undefined) {
  return document && 'kind' in document
    ? document.annotations
    : Object.values(document?.annotations ?? {}).flat();
}

export const AnnotationChangesSchema = z.strictObject({
  imageRotation: ImageRotationSchema.optional(),
  upsert: z
    .array(
      z.strictObject({
        // Passages use one list. PDF marks are ordered separately on each page.
        page: z.number().int().positive().nullable(),
        index: z.number().int().nonnegative(),
        annotation: z.union([PdfAnnotationSchema, PassageAnnotationSchema]),
      }),
    )
    .max(10_000),
  remove: z.array(AnnotationIdSchema).max(10_000),
});
export type AnnotationChanges = z.infer<typeof AnnotationChangesSchema>;
type Entry = AnnotationChanges['upsert'][number];

export function hasAnnotationChanges(changes: AnnotationChanges) {
  return (
    changes.upsert.length > 0 || changes.remove.length > 0 || changes.imageRotation !== undefined
  );
}

function getImageRotation(document: DraftDocument | null) {
  if (!document || 'kind' in document) return 0;
  return document.imageRotation ?? 0;
}

function entries(document: DraftDocument | null): Entry[] {
  if (!document) return [];
  if ('kind' in document) {
    return document.annotations.map((annotation, index) => ({ page: null, index, annotation }));
  }
  return Object.entries(document.annotations).flatMap(([page, marks]) =>
    marks.map((annotation, index) => ({ page: Number(page), index, annotation })),
  );
}

/** Compare by ID so inserting or deleting a mark doesn't resend everything after it. */
export function diffAnnotations(
  previous: DraftDocument | null,
  next: DraftDocument,
): AnnotationChanges {
  const remaining = new Map(entries(previous).map((entry) => [entry.annotation.id, entry]));
  const upsert: Entry[] = [];
  const lastRetained = new Map<number | null, number>();
  for (const entry of entries(next)) {
    const { page, annotation } = entry;
    const old = remaining.get(annotation.id);
    remaining.delete(annotation.id);
    // Unchanged marks retain their relative order, even when their absolute index shifts.
    if (
      old?.page === page &&
      old.index > (lastRetained.get(page) ?? -1) &&
      isEqual(old.annotation, annotation)
    ) {
      lastRetained.set(page, old.index);
    } else {
      upsert.push(entry);
    }
  }
  const changes: AnnotationChanges = { upsert, remove: [...remaining.keys()] };
  const rotation = getImageRotation(next);
  if (rotation !== getImageRotation(previous)) changes.imageRotation = rotation;
  return changes;
}

/** Derive both sides from validated documents, including edits made entirely on the server. */
export function annotationAuditChanges(previous: DraftDocument, next: DraftDocument) {
  const changes = diffAnnotations(previous, next);
  if (!hasAnnotationChanges(changes)) return null;
  const { upsert, remove, imageRotation } = changes;
  const changed = new Set([...remove, ...upsert.map(({ annotation }) => annotation.id)]);
  return {
    before: {
      annotations: entries(previous).filter(({ annotation }) => changed.has(annotation.id)),
      ...(imageRotation !== undefined && { imageRotation: getImageRotation(previous) }),
    },
    after: {
      annotations: upsert,
      ...(imageRotation !== undefined && { imageRotation }),
    },
  };
}

/** The caller validates the resulting document against the original submission. */
export function applyAnnotationChanges(
  document: DraftDocument,
  changes: AnnotationChanges,
): unknown {
  const { upsert, remove } = changes;
  const touched = new Set([...remove, ...upsert.map(({ annotation }) => annotation.id)]);
  if (touched.size !== remove.length + upsert.length) {
    throw new Error('Only one change per annotation is allowed.');
  }

  const pages = new Map<number | null, Entry['annotation'][]>();
  const missing = new Set(remove);
  for (const { page, annotation } of entries(document)) {
    missing.delete(annotation.id);
    if (touched.has(annotation.id)) continue;
    const marks = pages.get(page) ?? [];
    marks.push(annotation);
    pages.set(page, marks);
  }
  if (missing.size) throw new Error('Cannot remove an unknown annotation.');

  // The index is the final position. Undo can restore several deleted marks in one save.
  const isPassage = 'kind' in document;
  const positions = new Set<string>();
  for (const { page, index, annotation } of [...upsert].sort((a, b) => a.index - b.index)) {
    const marks = pages.get(page) ?? [];
    const position = `${page}:${index}`;
    if ((page === null) !== isPassage || index > marks.length || positions.has(position)) {
      throw new Error('Invalid annotation position.');
    }
    positions.add(position);
    marks.splice(index, 0, annotation);
    pages.set(page, marks);
  }
  return {
    ...document,
    ...(changes.imageRotation !== undefined && { imageRotation: changes.imageRotation }),
    annotations: isPassage ? (pages.get(null) ?? []) : Object.fromEntries(pages),
  };
}
