import { countBy } from 'es-toolkit';
import { z } from 'zod';

export const INITIAL_SUBMISSION_FILE_COUNT = 10;
export const SubmissionAnnotationKindSchema = z.enum([
  'pdf',
  'docx',
  'image',
  'ipynb',
  'html',
  'code',
]);
export type SubmissionAnnotationKind = z.infer<typeof SubmissionAnnotationKindSchema>;
const submissionFileSchema = z.object({
  name: z.string(),
  contents: z.string(),
  mimetype: z.string().nullish(),
  source: z.string().nullish(),
});
type SubmissionFile = z.infer<typeof submissionFileSchema>;

/** Keep ambiguous names in the list, but never guess which file to annotate. */
export function getSubmissionFilesByName(submittedAnswer: unknown) {
  const files = new Map<string, SubmissionFile | null>();
  const answer = z.object({ _files: z.array(z.unknown()) }).safeParse(submittedAnswer);
  if (!answer.success) return files;
  for (const entry of answer.data._files) {
    const file = submissionFileSchema.safeParse(entry);
    if (!file.success) continue;
    const { name } = file.data;
    files.set(name, files.has(name) ? null : file.data);
  }
  return files;
}

function isAnnotationImageMimeType(mime: string | null | undefined) {
  return /^image\/(?:jpeg|a?png|gif|webp)$/.test(mime ?? '');
}

function submissionCodeLanguage(name: string) {
  if (/\.py$/i.test(name)) return 'python';
  if (/\.html?$/i.test(name)) return 'html';
  return null;
}

export function usesPassageAnnotations(kind: SubmissionAnnotationKind): kind is 'html' | 'code' {
  return kind === 'html' || kind === 'code';
}

export function getSubmissionAnnotationKind({
  name,
  mimetype,
  source,
}: Pick<SubmissionFile, 'name' | 'mimetype' | 'source'>): SubmissionAnnotationKind | null {
  const mediaType = mimetype?.split(';', 1)[0].trim().toLowerCase();
  if (/\.svgz?$/i.test(name) || mediaType === 'image/svg+xml') return null;
  // Before the editor identified itself, it marked HTML answers with just a MIME type.
  if (source === 'pl-rich-text-editor' || (source == null && mediaType === 'text/html')) {
    return 'html';
  }
  if (submissionCodeLanguage(name)) return 'code';
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.docx$/i.test(name)) return 'docx';
  if (/\.ipynb$/i.test(name)) return 'ipynb';
  if (/\.(?:jpe?g|jpe|jfif|a?png|gif|webp)$/i.test(name) || isAnnotationImageMimeType(mediaType)) {
    return 'image';
  }
  return null;
}

// Rich-text answers use a course-defined filename as their storage key.
function getSubmissionFileLabel(fileName: string, kind: SubmissionAnnotationKind | null) {
  if (kind !== 'html') return fileName;

  const label = fileName
    .replace(/\.(?:response|html?)$/i, '')
    .replace(/-+/g, ' ')
    .trim();
  return label || fileName;
}

export function withSubmissionFileLabels<
  T extends { fileName: string; kind: SubmissionAnnotationKind | null },
>(files: T[]) {
  const labeled = files.map((file) => ({
    ...file,
    label: getSubmissionFileLabel(file.fileName, file.kind),
  }));
  // Keep distinct answers identifiable when their labels would otherwise match.
  const counts = countBy(labeled, (file) => file.label);
  for (const file of labeled) {
    if (counts[file.label] > 1) file.label = file.fileName;
  }
  return labeled;
}
