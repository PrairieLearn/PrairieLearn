import { useMemo, useState } from 'react';

import { PdfViewport } from '../../../../../components/submission-file-annotations/pdf/PdfViewport.js';
import type {
  PdfPageLocation,
  PdfPreview,
} from '../../../../../components/submission-file-annotations/pdf/load-pdf.js';

import { EditorHeader } from './EditorHeader.js';
import { FileDraft } from './FileDraft.js';
import type { EditorViewProps } from './types.js';
import { useReviewFiles } from './useReviewFiles.js';

export function DocumentReview(props: EditorViewProps) {
  const { file, files: documents } = props;
  const target = useMemo(() => ({ fileName: file.fileName, page: 1 }), [file.fileName]);
  const [current, setCurrent] = useState<PdfPageLocation>(target);
  const [previews, setPreviews] = useState(() => new Map<string, PdfPreview>());
  const [pane, setPane] = useState(() => new Set<number>());
  const [sidebar, setSidebar] = useState(() => new Set<number>());
  const index = documents.findIndex((item) => item.fileName === current.fileName);
  const priority = new Set([documents.indexOf(file), index]);
  // Prioritize the viewport, then the thumbnails, in document order within each.
  for (const visible of [pane, sidebar]) {
    for (const i of [...visible].sort((a, b) => a - b)) priority.add(i);
  }
  const { pendingFile, queries, draftProps, clearMenu } = useReviewFiles(props, priority, previews);

  const sections = documents.map(({ fileName, url }, i) => ({
    fileName,
    url,
    error: queries[i].isError,
    ...previews.get(fileName),
  }));
  return (
    <>
      <EditorHeader
        title={documents.length > 1 ? 'Annotate files' : `Annotate ${file.fileName}`}
        groups={props.groups}
        file={file}
        disabled={!!pendingFile}
        onSelect={props.onSelect}
      />
      <PdfViewport
        sections={sections}
        hasImages={documents.some(({ kind }) => kind === 'image')}
        target={target}
        current={current}
        pendingFileName={pendingFile?.fileName}
        clearMenu={clearMenu}
        onCurrent={setCurrent}
        onNearby={setPane}
        onSidebarNearby={setSidebar}
      >
        {(i) => {
          const draft = draftProps(i);
          const { fileName } = draft.file;
          if (draft.query.isPending && !priority.has(i)) {
            return <div className="document-placeholder" />;
          }
          return (
            <FileDraft
              {...props}
              {...draft}
              onPdfChange={(change) => {
                setPreviews((previous) =>
                  new Map(previous).set(fileName, {
                    ...previous.get(fileName),
                    ...change,
                  }),
                );
              }}
            />
          );
        }}
      </PdfViewport>
    </>
  );
}
