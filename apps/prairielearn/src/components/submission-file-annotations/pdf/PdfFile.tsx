import { type ComponentType, useEffect, useEffectEvent, useState } from 'react';
import { Alert } from 'react-bootstrap';

import type { AnnotationDocument } from '../../../lib/submission-file-annotations/pdf.js';
import { FileLoading } from '../FileLoading.js';

import type { LoadedPdf, PdfFileSource } from './load-pdf.js';

export interface PdfViewProps {
  loaded: LoadedPdf;
  initial: AnnotationDocument;
}

/** PDF.js requires browser APIs. Load the PDF and only the editor or viewer this page needs. */
export function PdfFile<Props extends object>({
  url,
  name,
  pdfAssets: { workerSrc, assetsUrl },
  expectedSha256,
  savedDocument,
  loadView,
  viewProps,
  onReady,
  onError,
}: PdfFileSource & {
  loadView: () => Promise<ComponentType<Props & PdfViewProps>>;
  viewProps: Props;
  onReady?: (document: AnnotationDocument, loaded: LoadedPdf) => void;
  onError?: () => void;
}) {
  const [state, setState] = useState<
    ({ View: ComponentType<Props & PdfViewProps> } & PdfViewProps) | { error: string }
  >();
  const ready = useEffectEvent((document: AnnotationDocument, loaded: LoadedPdf) =>
    onReady?.(document, loaded),
  );
  const failed = useEffectEvent(() => onError?.());
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([import('./load-pdf.js'), loadView()])
      .then(async ([{ openAnnotatedPdf }, View]) => {
        const { loaded, initial } = await openAnnotatedPdf(
          { url, name, pdfAssets: { workerSrc, assetsUrl }, expectedSha256, savedDocument },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setState({ View, loaded, initial });
          ready(initial, loaded);
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          failed();
          setState({ error: error instanceof Error ? error.message : 'Could not open this PDF.' });
        }
      });
    return () => controller.abort();
  }, [url, name, workerSrc, assetsUrl, expectedSha256, savedDocument, loadView]);
  if (!state) return <FileLoading>Opening PDF…</FileLoading>;
  if ('error' in state) return <Alert variant="danger">{state.error}</Alert>;
  return <state.View {...viewProps} loaded={state.loaded} initial={state.initial} />;
}
