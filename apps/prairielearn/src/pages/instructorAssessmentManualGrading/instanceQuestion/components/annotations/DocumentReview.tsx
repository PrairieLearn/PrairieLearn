import { useMemo, useState } from 'react';

import { PdfViewport } from '../../../../../components/submission-file-annotations/pdf/PdfViewport.js';
import type {
  PdfPageLocation,
  PdfSection,
} from '../../../../../components/submission-file-annotations/pdf/load-pdf.js';
import {
  type FileAnnotationSummary,
  getAnnotationFileKey,
} from '../../../../../lib/submission-files.js';

import { EditorHeader, useEditorGroups } from './EditorHeader.js';
import { FileDraft } from './FileDraft.js';
import type { EditorViewProps } from './types.js';
import { useReviewFiles } from './useReviewFiles.js';

export function DocumentReview({
  summaries,
  ...props
}: EditorViewProps & { summaries: FileAnnotationSummary[] }) {
  const { file } = props;
  const { groups, current: group } = useEditorGroups(props);
  const documents = group.files;
  const target = useMemo(() => ({ fileName: file.fileName, page: 1 }), [file.fileName]);
  const [current, setCurrent] = useState<PdfPageLocation>(target);
  const [previews, setPreviews] = useState(() => new Map<string, PdfSection>());
  const [pane, setPane] = useState(() => new Set<number>());
  const [sidebar, setSidebar] = useState(() => new Set<number>());
  const [clearMenuOpen, setClearMenuOpen] = useState(false);
  const marked = new Set(summaries.filter((file) => file.hasAnnotations).map(getAnnotationFileKey));
  const annotated = documents.flatMap((item, i) =>
    marked.has(getAnnotationFileKey(item)) ? [i] : [],
  );
  const index = documents.findIndex((item) => item.fileName === current.fileName);
  const priority = new Set([documents.indexOf(file), index]);
  // Prioritize the viewport, then the thumbnails, in document order within each.
  for (const visible of [pane, sidebar]) {
    for (const i of [...visible].sort((a, b) => a - b)) priority.add(i);
  }
  // Only load distant annotated files for clearing when the grader opens the menu.
  if (clearMenuOpen) {
    for (const i of annotated) priority.add(i);
  }
  const { pendingFile, queries, draftProps } = useReviewFiles(
    props,
    documents,
    priority,
    (item) => !previews.has(item.fileName),
  );

  const sections = documents.map(
    ({ fileName }, i) => previews.get(fileName) ?? { fileName, error: queries[i].isError },
  );
  return (
    <>
      <EditorHeader
        title={documents.length > 1 ? 'Annotate files' : `Annotate ${file.label}`}
        groups={groups}
        current={group}
        disabled={!!pendingFile}
        onSelect={props.onSelect}
      />
      <PdfViewport
        sections={sections}
        target={target}
        current={current}
        pendingFileName={pendingFile?.fileName}
        clearMenu={{
          annotated: annotated.map((i) => sections[i]),
          onToggle: setClearMenuOpen,
        }}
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
                    fileName,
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
