import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { getAnnotationFileKey } from '../../../../../lib/submission-files.js';
import { useTRPC } from '../../../../../trpc/assessmentQuestion/context.js';

import type { EditorFile, EditorViewProps, FileDraftHandle } from './types.js';

const MAX_CONCURRENT_LOADS = 4;

export function useReviewFiles(props: EditorViewProps, files: EditorFile[], nearby: Set<number>) {
  const { file, submissionId, initialRubricItemId, summaries } = props;
  const trpc = useTRPC();
  const options = useMemo(
    () =>
      files.map(({ fileName }) =>
        trpc.submissionFileAnnotations.load.queryOptions(
          { submissionId, fileName },
          { enabled: false },
        ),
      ),
    [files, submissionId, trpc],
  );
  const [pendingFile, setPendingFile] = useState<EditorFile>();
  const draftsRef = useRef(new Map<string, FileDraftHandle>());
  const queryClient = useQueryClient();
  const queries = useQueries({ queries: options });
  const [clearMenuOpen, setClearMenuOpen] = useState(false);
  const marked = new Set(summaries.filter((file) => file.hasAnnotations).map(getAnnotationFileKey));
  const annotated = files.flatMap((item, i) => (marked.has(getAnnotationFileKey(item)) ? [i] : []));

  const ready = queries[files.indexOf(file)].isSuccess;

  // When a slot opens, skip files that have scrolled away and prioritize the requested file.
  useEffect(() => {
    // Only load distant annotated files for clearing when the grader opens the menu.
    const priority = clearMenuOpen ? new Set([...nearby, ...annotated]) : nearby;
    for (const i of priority) {
      const query = queries[i];
      if (!query.isPending || query.fetchStatus !== 'idle') continue;
      if (queryClient.isFetching() >= MAX_CONCURRENT_LOADS) break;
      void query.refetch();
    }
  });

  function resetFile(fileName: string) {
    void queryClient.resetQueries({
      queryKey: trpc.submissionFileAnnotations.load.queryKey({ submissionId, fileName }),
      exact: true,
    });
  }

  useImperativeHandle(props.draftRef, () => ({
    async save() {
      // Wait for every file, including offscreen edits, before offering to discard failed saves.
      const results = await Promise.allSettled(
        Array.from(draftsRef.current.values(), (draft) => draft.save()),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
    applyRemoval(rubricItemId, version, previousRevision) {
      const key = getAnnotationFileKey(version);
      const draft = draftsRef.current.get(key);
      if (draft) return draft.applyRemoval(rubricItemId, version, previousRevision);
      // A request already in flight may still return the old rubric comment.
      if (files.some((candidate) => getAnnotationFileKey(candidate) === key)) {
        resetFile(version.fileName);
      }
      return true;
    },
    jumpToComment(rubricItemId, wrap) {
      return (
        draftsRef.current
          .get(getAnnotationFileKey(pendingFile ?? file))
          ?.jumpToComment(rubricItemId, wrap) ?? false
      );
    },
  }));

  // A linked comment becomes addressable once its own draft is available.
  useLayoutEffect(() => {
    if (ready && initialRubricItemId) {
      draftsRef.current
        .get(getAnnotationFileKey(file))
        ?.jumpToComment(initialRubricItemId, true, true);
    }
  }, [file, initialRubricItemId, ready]);

  function draftProps(index: number) {
    const candidate = files[index];
    const key = getAnnotationFileKey(candidate);
    return {
      file: candidate,
      query: queries[index],
      pendingInput: pendingFile === candidate,
      setPendingFile,
      draftRef: (draft: FileDraftHandle | null) => {
        if (draft) draftsRef.current.set(key, draft);
        else draftsRef.current.delete(key);
      },
      onRetry: () => resetFile(candidate.fileName),
    };
  }
  const clearMenu = {
    onToggle: setClearMenuOpen,
    annotated: annotated.map((i) => {
      const file = files[i];
      const query = queries[i];
      const ready = query.isSuccess && 'presentation' in query.data;
      return {
        fileName: file.fileName,
        error: query.isError || (query.isSuccess && !ready),
        clearAnnotations: ready
          ? () => draftsRef.current.get(getAnnotationFileKey(file))!.clearAnnotations()
          : undefined,
      };
    }),
  };
  return { pendingFile, queries, draftProps, clearMenu };
}
