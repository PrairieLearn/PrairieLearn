import { QueryClient } from '@tanstack/react-query';
import { isEqual } from 'es-toolkit';
import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { QueryClientProviderDebug } from '@prairielearn/trpc/react';

import {
  type FileAnnotationSummary,
  type SubmissionFileAnnotationVersion,
  getAnnotationFileKey,
  usesPassageAnnotations,
} from '../../../../../lib/submission-files.js';
import type { createAssessmentQuestionTrpcClient } from '../../../../../trpc/assessmentQuestion/client.js';
import { TRPCProvider } from '../../../../../trpc/assessmentQuestion/context.js';
import {
  type FileAnnotationGradeReview,
  groupSubmittedFiles,
} from '../../instanceQuestion.shared.js';
import { saveWithGrade } from '../../utils/gradingDraftQueue.js';
import { withFileAnnotations } from '../../utils/gradingPanelState.js';

import { DocumentReview } from './DocumentReview.js';
import { PassageReview } from './PassageReview.js';
import type { EditorViewProps, FileDraftSession, SubmissionFileEditorProps } from './types.js';
import { useEditorNavigation } from './useEditorNavigation.js';

const EditorView = memo(function EditorView({
  trpcClient,
  leaving,
  summaries = [],
  ...props
}: EditorViewProps & {
  trpcClient: ReturnType<typeof createAssessmentQuestionTrpcClient>;
  leaving: boolean;
  summaries?: FileAnnotationSummary[];
}) {
  // Keep the reviewed revision until the grader closes the editor, even after a window refocus.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { staleTime: Infinity, retry: false } },
      }),
  );
  return (
    <QueryClientProviderDebug client={queryClient}>
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        <div
          className="submission-file-annotation-editor"
          aria-hidden={!props.active}
          inert={!props.active || leaving}
        >
          {usesPassageAnnotations(props.file.kind) ? (
            <PassageReview {...props} />
          ) : (
            <DocumentReview {...props} summaries={summaries} />
          )}
        </div>
      </TRPCProvider>
    </QueryClientProviderDebug>
  );
});

export function useSubmissionFileEditor(
  props: SubmissionFileEditorProps | undefined,
  trpcClient: ReturnType<typeof createAssessmentQuestionTrpcClient> | undefined,
  target: HTMLElement | null,
  versions: SubmissionFileAnnotationVersion[] = [],
) {
  // A grade can follow a save in the same turn, before React renders the new revision.
  const reviewedRef = useRef(versions);
  const [fileReview, setFileReview] = useState<FileAnnotationGradeReview>();
  const [filesReviewed, setFilesReviewed] = useState(false);
  const [summaries, setSummaries] = useState<FileAnnotationSummary[]>(versions);
  const pendingFilesRef = useRef(new Map<string, FileAnnotationSummary>());
  const onSummary = useCallback((file: FileAnnotationSummary, pending: boolean) => {
    const key = getAnnotationFileKey(file);
    const previous = pendingFilesRef.current.get(key);
    if (pending) pendingFilesRef.current.set(key, file);
    else pendingFilesRef.current.delete(key);
    if (!isEqual(previous, file)) setSummaries((current) => withFileAnnotations(current, file));
  }, []);
  // Refreshing the grading panel must preserve rubric links from edits still being saved.
  const refresh = useCallback((files: SubmissionFileAnnotationVersion[] = []) => {
    setSummaries(
      [...pendingFilesRef.current.values()].reduce<FileAnnotationSummary[]>(
        withFileAnnotations,
        files,
      ),
    );
  }, []);
  const onSaved = useCallback((version: SubmissionFileAnnotationVersion) => {
    reviewedRef.current = withFileAnnotations(reviewedRef.current, version);
  }, []);
  const navigation = useEditorNavigation(props, target);
  const { file, otherFile, draftRef } = navigation;
  const files = file && props?.files;
  const fileGroups = useMemo(() => (files ? groupSubmittedFiles(files) : []), [files]);
  const groups = useMemo(() => {
    if (!file) return [];
    return fileGroups.map((group) => ({
      ...group,
      file: group.files.includes(file) ? file : (otherFile ?? group.files[0]),
    }));
  }, [fileGroups, file, otherFile]);
  if (!props || !trpcClient || !target) return;
  return {
    submissionId: props.submissionId,
    active: !!file,
    save: () => draftRef?.current?.save(),
    snapshot: () => ({ submissionId: props.submissionId, versions: reviewedRef.current }),
    summaries,
    refresh,
    fileReview,
    filesReviewed,
    setFilesReviewed,
    review(next: FileAnnotationGradeReview) {
      setFileReview(next);
      setFilesReviewed(false);
      if (next.submissionId === props.submissionId) {
        reviewedRef.current = next.versions;
        setSummaries(next.versions);
      }
    },
    jumpToComment: navigation.jumpToComment,
    async confirmAndRemoveRubricItem(rubricItemId: string, queue?: FileDraftSession['queue']) {
      await draftRef?.current?.save();
      const versions = reviewedRef.current;
      const api = trpcClient.submissionFileAnnotations;
      const input = { submissionId: props.submissionId, rubricItemId };
      const comments = await api.previewRubricItemRemoval.query(input);
      const message = [
        comments.length
          ? 'Unchecking this rubric item will remove all its linked comments from this submission’s files:'
          : 'Unchecking this rubric item will unlink it from the drawings in this submission’s files.',
        ...comments.map((text, i) => `Comment #${i + 1}: "${text}"`),
        'Continue?',
      ].join('\n\n');
      // oxlint-disable-next-line no-alert -- Confirm before removing feedback across files.
      if (!window.confirm(message)) return;
      const result = await saveWithGrade(
        queue,
        (draft) =>
          api.removeRubricItem.mutate({
            draft,
            ...input,
            versions,
          }),
        { remove: rubricItemId },
      );
      for (const version of result.versions) {
        const previous = versions.find(
          (item) => getAnnotationFileKey(item) === getAnnotationFileKey(version),
        );
        if (previous?.revision === version.revision) continue;
        // A file still loading may have read the revision before the rubric removal.
        const draft = navigation.draftRefFor(version).current;
        if (file && !draft?.applyRemoval(rubricItemId, version, previous?.revision)) {
          navigation.reload(version);
        }
      }
      reviewedRef.current = result.versions;
      setSummaries(result.versions);
      return result.versions;
    },
    render(queue: FileDraftSession['queue'], rubric: FileDraftSession['rubric']) {
      return file
        ? createPortal(
            groups.map((group) => (
              <EditorView
                key={navigation.viewKey(group.file)}
                {...props}
                trpcClient={trpcClient}
                groups={groups}
                active={group.file === file}
                file={group.file}
                files={group.files}
                draftRef={navigation.draftRefFor(group.file)}
                initialRubricItemId={
                  group.file === file ? navigation.initialRubricItemId : undefined
                }
                leaving={navigation.leaving}
                summaries={usesPassageAnnotations(group.file.kind) ? undefined : summaries}
                rubric={rubric}
                queue={queue}
                onSummary={onSummary}
                onSaved={onSaved}
                onSelect={navigation.selectFile}
              />
            )),
            target,
          )
        : null;
    },
  };
}
