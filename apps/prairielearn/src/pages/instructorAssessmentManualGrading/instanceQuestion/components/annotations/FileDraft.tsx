import type { UseQueryResult } from '@tanstack/react-query';
import { type Ref, useCallback, useImperativeHandle, useRef, useState } from 'react';
import Button from 'react-bootstrap/Button';

import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import { FileLoading } from '../../../../../components/submission-file-annotations/FileLoading.js';
import { PassageEditor } from '../../../../../components/submission-file-annotations/passage/PassageSurface.js';
import { documentMarks } from '../../../../../lib/submission-file-annotations/changes.js';
import { createRichTextDocument } from '../../../../../lib/submission-file-annotations/passage.js';
import { getAnnotationFileKey } from '../../../../../lib/submission-files.js';
import type { SubmissionFileAnnotationsError } from '../../../../../trpc/assessmentQuestion/submission-file-annotations.js';

import type {
  EditorFile,
  FileDraftSession,
  OpenDraft,
  SubmissionFileEditorProps,
} from './types.js';
import { type LoadedDraft, useAnnotationDraft } from './useAnnotationDraft.js';

type FileDraftProps = SubmissionFileEditorProps &
  FileDraftSession & {
    file: EditorFile;
    offscreen?: boolean;
    highlightColor?: string;
    draftRef: Ref<OpenDraft>;
    pendingInput: boolean;
    setPendingFile: React.Dispatch<React.SetStateAction<EditorFile | undefined>>;
  };

function PassagePlaceholder({ file }: { file: EditorFile }) {
  return <h3 className="annotation-passage-placeholder h6 text-break m-0 p-3">{file.fileName}</h3>;
}

export function FileDraft({
  query,
  onRetry,
  ...props
}: FileDraftProps & { query: UseQueryResult<LoadedDraft, unknown>; onRetry: () => void }) {
  const { file } = props;
  if (props.offscreen && !query.isSuccess) return <PassagePlaceholder file={file} />;
  if (query.isError) {
    return (
      <>
        <h3 className="h6 text-break">{file.fileName}</h3>
        <AppErrorAlert
          error={getAppError<SubmissionFileAnnotationsError['Load']>(query.error)}
          render={{ UNKNOWN: ({ message }) => message }}
        />
        <p>
          <Button variant="outline-primary" size="sm" onClick={onRetry}>
            Try again
          </Button>{' '}
          <a href={file.url} download={file.fileName}>
            Download original file
          </a>
        </p>
      </>
    );
  }
  if (query.isPending) {
    return <FileLoading file={file}>Loading annotation draft…</FileLoading>;
  }
  if (!('presentation' in query.data)) {
    return (
      <p role="alert">
        This file can no longer be annotated as text. Reload the page to see the latest submission.
      </p>
    );
  }
  return <AnnotationDraft {...props} initial={query.data} />;
}

function AnnotationDraft(
  props: FileDraftProps & { initial: Extract<LoadedDraft, { presentation: unknown }> },
) {
  const draft = useAnnotationDraft(props);
  const { file, initial, pendingInput, setPendingFile } = props;
  const paneRef = useRef<HTMLDivElement>(null);
  const setPendingInput = useCallback(
    (pending: boolean) => {
      setPendingFile((current) => (pending ? file : current === file ? undefined : current));
    },
    [file, setPendingFile],
  );
  // Keep the memoized answer stable as neighboring files finish loading.
  const [emptyDocument] = useState(() => createRichTextDocument(initial.sourceSha256));
  const [jumpToAnnotation, setJump] = useState<{ id: string }>();

  function revealPendingNote() {
    // In the stacked layout the grade button can be a full screen away from the open note.
    paneRef.current?.querySelector('[data-rich-active]')?.scrollIntoView({ block: 'center' });
  }

  function saveDraft(): Promise<void> {
    if (pendingInput) {
      revealPendingNote();
      return Promise.reject(new Error('Finish or cancel the open note first.'));
    }
    return draft.save();
  }

  useImperativeHandle(props.draftRef, () => ({
    save: saveDraft,
    applyRemoval(rubricItemId, version, previousRevision) {
      if (getAnnotationFileKey(version) !== getAnnotationFileKey(file)) return true;
      return !!draft.applyRemoval(rubricItemId, version, previousRevision);
    },
    jumpToComment(rubricItemId, wrap, restart) {
      if (pendingInput) {
        revealPendingNote();
        return true;
      }
      const linked = documentMarks(draft.document).filter(
        (item) => item.rubricEvidence?.rubricItemId === rubricItemId,
      );
      const index = restart ? 0 : linked.findIndex((item) => item.id === jumpToAnnotation?.id) + 1;
      const next = linked.at(index) ?? (wrap ? linked.at(0) : undefined);
      if (!next) return false;
      setJump({ id: next.id });
      return true;
    },
  }));

  // Keep the draft and its acknowledged revision alive independently of the rendered answer.
  // An unfinished note still owns input state in the editor.
  if (props.offscreen && !draft.hasUnsaved) {
    if (jumpToAnnotation) setJump(undefined);
    return <PassagePlaceholder file={file} />;
  }

  return (
    <div ref={paneRef} className="annotation-document-pane">
      {draft.error && (
        <div className="mb-2">
          <AppErrorAlert
            error={getAppError<SubmissionFileAnnotationsError['Save']>(draft.error)}
            render={{ UNKNOWN: ({ message }) => message }}
          />
          <Button size="sm" variant="outline-primary" onClick={draft.retry}>
            Retry autosave
          </Button>
        </div>
      )}
      <PassageEditor
        jumpToAnnotation={jumpToAnnotation}
        highlightColor={props.highlightColor}
        originalFile={file}
        content={initial.presentation}
        document={draft.document && 'kind' in draft.document ? draft.document : emptyDocument}
        rubric={props.rubric}
        onPendingInputChange={setPendingInput}
        onChange={draft.onChange}
      />
    </div>
  );
}
