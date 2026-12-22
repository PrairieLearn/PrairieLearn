import { z } from 'zod';

import { AnnotationColorSchema, AnnotationIdSchema } from './mark.js';
import { RubricEvidenceSchema } from './rubric.js';

const emojiSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

/** Accept one displayed emoji, including joined families, flags, and skin tones. */
function isEmoji(value: string): boolean {
  if (!value || value.length > 32 || /\p{Control}/u.test(value)) {
    return false;
  }
  if (Array.from(emojiSegmenter.segment(value)).length !== 1) return false;
  if (/\p{Regional_Indicator}/u.test(value)) {
    return /^\p{Regional_Indicator}{2}$/u.test(value);
  }
  return (
    /[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u.test(value) ||
    /^[#*0-9]\uFE0F?\u20E3$/u.test(value)
  );
}

const finite = z.number();
const coordinate = finite.min(-100_000).max(100_000);
const dimension = finite.min(0).max(100_000);
const annotationKinds = [
  'pen',
  'highlighter',
  'rectangle',
  'ellipse',
  'arrow',
  'text',
  'emoji',
  'text-highlight',
  'comment',
] as const;

const selectionRectSchema = z.strictObject({
  x: coordinate,
  y: coordinate,
  width: dimension.positive(),
  height: dimension.positive(),
});

function addIssue(context: z.RefinementCtx, path: string[], message: string) {
  context.addIssue({ code: 'custom', path, message });
}

export const ANNOTATION_SCALE = { min: 0.01, max: 100 } as const;
/** Annotations use the PDF.js scale-1 viewport: PDF points, top-left origin. */
export const PdfAnnotationSchema = z
  .strictObject({
    id: AnnotationIdSchema,
    kind: z.enum(annotationKinds),
    x: coordinate,
    y: coordinate,
    width: dimension,
    height: dimension,
    points: z.array(coordinate).max(40_000),
    text: z.string().max(4_000),
    color: AnnotationColorSchema,
    strokeWidth: finite.min(0.1).max(100),
    fontSize: finite.min(4).max(300),
    scaleX: finite.min(ANNOTATION_SCALE.min).max(ANNOTATION_SCALE.max),
    scaleY: finite.min(ANNOTATION_SCALE.min).max(ANNOTATION_SCALE.max),
    rotation: finite.min(-360).max(360),
    rects: z.array(selectionRectSchema).max(1_000).optional(),
    selectedText: z.string().max(4_000).optional(),
    rubricEvidence: RubricEvidenceSchema.optional(),
    commentOffset: z.strictObject({ x: coordinate, y: coordinate }).optional(),
    // A drag comment points back to the initial press, in the mark's local coordinates.
    arrowTip: z.strictObject({ x: coordinate, y: coordinate }).optional(),
  })
  .superRefine((annotation, context) => {
    if (annotation.points.length % 2 !== 0) {
      addIssue(context, ['points'], 'Points must contain x/y pairs.');
    }
    if (
      (annotation.kind === 'pen' || annotation.kind === 'highlighter') &&
      annotation.points.length < 2
    ) {
      addIssue(context, ['points'], 'A stroke must contain at least one point.');
    }
    if (annotation.kind === 'arrow' && annotation.points.length !== 4) {
      addIssue(context, ['points'], 'An arrow must contain exactly two points.');
    }
    if (
      (annotation.kind === 'text' || annotation.kind === 'comment') &&
      !annotation.text.trim() &&
      !annotation.rubricEvidence
    ) {
      addIssue(context, ['text'], 'Text annotations cannot be empty.');
    }
    if (annotation.kind === 'text-highlight' && !annotation.rects?.length) {
      addIssue(context, ['rects'], 'Text highlights need at least one selection rectangle.');
    }
    if (annotation.kind === 'emoji' && !isEmoji(annotation.text)) {
      addIssue(context, ['text'], 'Choose a single emoji.');
    }
  });

// Older PDF/Word drafts stored the source of a comment alongside its text.
const storedAnnotation = z.preprocess((value) => {
  if (value && typeof value === 'object' && 'source' in value) {
    const { source: _source, ...annotation } = value;
    return annotation;
  }
  return value;
}, PdfAnnotationSchema);

const pageGeometrySchema = z.strictObject({
  width: finite.positive().max(100_000),
  height: finite.positive().max(100_000),
  rotation: finite.refine(
    (value) => [0, 90, 180, 270].includes(value),
    'Page rotation must be 0, 90, 180, or 270.',
  ),
});

export const ImageRotationSchema = z.literal([0, 90, 180, 270]);

export const PdfPresentationSchema = z.strictObject({
  fingerprint: z.string().min(1).max(200),
  pages: z.array(pageGeometrySchema).min(1).max(1_000),
});

const documentSchema = z
  .strictObject({
    version: z.literal(1),
    document: PdfPresentationSchema.extend({
      name: z.string().min(1).max(500),
    }),
    // Grader rotation is relative to the original image preview, whose geometry stays fixed.
    imageRotation: ImageRotationSchema.optional(),
    annotations: z.record(z.string().regex(/^[1-9]\d*$/), z.array(storedAnnotation).max(2_000)),
  })
  .superRefine((document, context) => {
    const ids = new Set<string>();
    let count = 0;
    for (const [page, annotations] of Object.entries(document.annotations)) {
      if (!/^[1-9]\d*$/.test(page) || Number(page) > document.document.pages.length) {
        addIssue(context, ['annotations', page], `Unknown page: ${page}.`);
      }
      for (const annotation of annotations) {
        if (ids.has(annotation.id)) {
          addIssue(context, ['annotations', page], `Duplicate annotation ID: ${annotation.id}.`);
        }
        ids.add(annotation.id);
        count++;
      }
    }
    if (count > 10_000) {
      addIssue(
        context,
        ['annotations'],
        'An annotation document may contain at most 10,000 annotations.',
      );
    }
  });

export type AnnotationKind = (typeof annotationKinds)[number];
export type Annotation = z.infer<typeof PdfAnnotationSchema>;
export type PageGeometry = z.infer<typeof pageGeometrySchema>;
export type AnnotationDocument = z.infer<typeof documentSchema>;

export function createDocument(
  fingerprint: string,
  name: string,
  pages: PageGeometry[],
): AnnotationDocument {
  return documentSchema.parse({
    version: 1,
    document: { fingerprint, name, pages },
    annotations: {},
  });
}

/** Validates untrusted JSON and, when supplied, binds it to the exact source PDF. */
export function parseDocument(
  value: unknown,
  expected?: z.infer<typeof PdfPresentationSchema>,
): AnnotationDocument {
  // Inspect keys before Zod parses the record: it deliberately omits __proto__.
  if (value && typeof value === 'object' && 'annotations' in value) {
    const annotations = value.annotations;
    if (annotations && typeof annotations === 'object') {
      const invalid = Object.keys(annotations).find((key) => !/^[1-9]\d*$/.test(key));
      if (invalid !== undefined) {
        throw new Error(`Invalid annotation file: Unknown page: ${invalid}.`);
      }
    }
  }
  const parsed = documentSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid annotation file: ${issue.message}`);
  }
  const document = parsed.data;
  if (expected) {
    if (document.document.fingerprint !== expected.fingerprint) {
      throw new Error('These annotations belong to a different PDF. Open the matching PDF first.');
    }
    if (
      document.document.pages.length !== expected.pages.length ||
      document.document.pages.some((page, index) => {
        const match = expected.pages[index];
        return (
          Math.abs(page.width - match.width) > 0.0001 ||
          Math.abs(page.height - match.height) > 0.0001 ||
          page.rotation !== match.rotation
        );
      })
    ) {
      throw new Error('The saved page geometry does not match this PDF.');
    }
  }
  return document;
}

function assertPage(document: AnnotationDocument, pageNumber: number): void {
  if (
    !Number.isInteger(pageNumber) ||
    pageNumber < 1 ||
    pageNumber > document.document.pages.length
  ) {
    throw new RangeError(`Page ${pageNumber} is outside this document.`);
  }
}

export function getPageAnnotations(document: AnnotationDocument, pageNumber: number): Annotation[] {
  assertPage(document, pageNumber);
  return document.annotations[String(pageNumber)] ?? [];
}

/** Creates a new state snapshot suitable for undo/redo and onChange callbacks. */
export function withPageAnnotations(
  document: AnnotationDocument,
  pageNumber: number,
  annotations: Annotation[],
): AnnotationDocument {
  assertPage(document, pageNumber);
  return {
    ...document,
    annotations: { ...document.annotations, [String(pageNumber)]: annotations },
  };
}
