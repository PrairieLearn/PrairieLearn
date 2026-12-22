import type { RichTextAnnotationDocument } from './passage.js';
import type { AnnotationDocument } from './pdf.js';

/** Remove the item's feedback while keeping standalone marks that it was attached to. */
export function removeRubricItemFromDocument<
  T extends AnnotationDocument | RichTextAnnotationDocument,
>(document: T, rubricItemId: string): T {
  if ('kind' in document) {
    const annotations = document.annotations.filter(
      (mark) => mark.rubricEvidence?.rubricItemId !== rubricItemId,
    );
    return annotations.length === document.annotations.length
      ? document
      : { ...document, annotations };
  }
  const pages = { ...document.annotations };
  let changed = false;
  for (const [page, marks] of Object.entries(pages)) {
    if (!marks.some((mark) => mark.rubricEvidence?.rubricItemId === rubricItemId)) continue;
    changed = true;
    pages[page] = marks.flatMap((mark) => {
      if (mark.rubricEvidence?.rubricItemId !== rubricItemId) return [mark];
      if (mark.kind === 'comment' || mark.kind === 'text') return [];
      const { rubricEvidence: _reference, ...drawing } = mark;
      return [drawing];
    });
  }
  return changed ? { ...document, annotations: pages } : document;
}
