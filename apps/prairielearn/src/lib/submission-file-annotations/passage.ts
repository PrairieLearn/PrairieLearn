import { z } from 'zod';

import { SourceSha256Schema } from '../submission-files.js';

import { AnnotationColorSchema, AnnotationIdSchema } from './mark.js';
import { RubricEvidenceSchema } from './rubric.js';

/** Only these elements, without any submitted attributes, can reach the renderer. */
export const RichTextTagSchema = z.enum([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'ol',
  'ul',
  'li',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'strong',
  'em',
  'u',
  's',
  'sub',
  'sup',
  'code',
]);
export type RichTextTag = z.infer<typeof RichTextTagSchema>;
const offset = z.number().int().nonnegative();
const richTextToken = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('open'), tag: RichTextTagSchema }),
  z.strictObject({ type: z.literal('close') }),
  z.strictObject({ type: z.literal('br') }),
  z.strictObject({
    type: z.literal('text'),
    start: offset,
    end: offset,
    syntax: z
      .string()
      .regex(/^hljs-[a-z_0-9-]+$/)
      .optional(),
  }),
]);

export const MAX_RICH_TEXT_SIZE = 2 * 1024 * 1024;
export const MAX_RICH_TEXT_TOKENS = 40_000;
export const MAX_RICH_TEXT_DEPTH = 64;
export const MAX_RICH_TEXT_ANNOTATIONS = 500;
export const MAX_RICH_TEXT_QUOTE = 8_000;
export const MAX_RICH_TEXT_COMMENT = 4_000;

// Offsets count UTF-16 code units, the same unit used by a browser Range in a Text node.
// Canonical text includes newlines between blocks even when no DOM text node represents them.
export const RichTextContentSchema = z
  .strictObject({
    version: z.literal(1),
    text: z.string().max(MAX_RICH_TEXT_SIZE),
    codeLanguage: z.enum(['html', 'python']).optional(),
    tokens: z.array(richTextToken).max(MAX_RICH_TEXT_TOKENS),
  })
  .refine(({ text, tokens }) => {
    let depth = 0;
    let previousEnd = 0;
    for (const token of tokens) {
      if (token.type === 'open' && ++depth > MAX_RICH_TEXT_DEPTH) return false;
      if (token.type === 'close' && --depth < 0) return false;
      if (token.type === 'text') {
        if (token.start < previousEnd || token.end <= token.start || token.end > text.length) {
          return false;
        }
        if (/[^\n\t]/.test(text.slice(previousEnd, token.start))) return false;
        previousEnd = token.end;
      }
    }
    return depth === 0 && !/[^\n\t]/.test(text.slice(previousEnd));
  }, 'Invalid rich-text presentation.');
export type RichTextContent = z.infer<typeof RichTextContentSchema>;

export const PassageAnnotationSchema = z.strictObject({
  id: AnnotationIdSchema,
  start: offset,
  end: offset,
  quote: z.string().min(1).max(MAX_RICH_TEXT_QUOTE),
  highlightColor: AnnotationColorSchema.optional(),
  rubricEvidence: RubricEvidenceSchema.optional(),
  comment: z
    .string()
    .max(MAX_RICH_TEXT_COMMENT)
    .refine((value) => !value.includes('\0') && !/\p{Surrogate}/u.test(value)),
});
export const RichTextAnnotationDocumentSchema = z.strictObject({
  // Both rich text and code use the existing offset-based annotation document format.
  kind: z.literal('html'),
  version: z.literal(1),
  sourceSha256: SourceSha256Schema,
  annotations: z.array(PassageAnnotationSchema).max(MAX_RICH_TEXT_ANNOTATIONS),
});
export type RichTextAnnotationDocument = z.infer<typeof RichTextAnnotationDocumentSchema>;
export type TextAnchor = Pick<z.infer<typeof PassageAnnotationSchema>, 'start' | 'end' | 'quote'>;

export function codeLineRange(quote: string, lastLine: number) {
  // A final selected newline belongs to the line it terminates.
  const lineCount = quote.slice(0, -1).split('\n').length;
  return lineCount === 1 ? `line ${lastLine}` : `lines ${lastLine - lineCount + 1}–${lastLine}`;
}

export function createRichTextDocument(sourceSha256: string): RichTextAnnotationDocument {
  return { kind: 'html', version: 1, sourceSha256, annotations: [] };
}

function splitsSurrogate(text: string, index: number) {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

export function textAnchor(
  content: RichTextContent,
  start: number,
  end: number,
): TextAnchor | null {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    end > content.text.length ||
    end - start > MAX_RICH_TEXT_QUOTE ||
    splitsSurrogate(content.text, start) ||
    splitsSurrogate(content.text, end)
  ) {
    return null;
  }
  const quote = content.text.slice(start, end);
  return quote.trim() ? { start, end, quote } : null;
}

export function parseRichTextDocument(
  value: unknown,
  sourceSha256: string,
  content: RichTextContent,
) {
  const doc = RichTextAnnotationDocumentSchema.parse(value);
  if (doc.sourceSha256 !== sourceSha256) {
    throw new Error('Annotations belong to another submission file.');
  }
  const visible = content.tokens.filter((token) => token.type === 'text');
  // Virtual line and cell separators may be inside a selection, but cannot be its endpoints.
  function visibleAt(offset: number) {
    let lo = 0;
    let hi = visible.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (visible[mid].end <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo < visible.length && visible[lo].start <= offset;
  }
  const ids = new Set<string>();
  for (const annotation of doc.annotations) {
    if (
      ids.has(annotation.id) ||
      !visibleAt(annotation.start) ||
      !visibleAt(annotation.end - 1) ||
      textAnchor(content, annotation.start, annotation.end)?.quote !== annotation.quote
    ) {
      throw new Error('A highlighted passage could not be matched to this answer.');
    }
    ids.add(annotation.id);
  }
  return doc;
}
