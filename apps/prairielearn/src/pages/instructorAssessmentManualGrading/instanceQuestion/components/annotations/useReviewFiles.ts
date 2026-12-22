import { useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { getAnnotationFileKey } from '../../../../../lib/submission-files.js';
import { useTRPC } from '../../../../../trpc/assessmentQuestion/context.js';

import type { EditorFile, EditorViewProps, OpenDraft } from './types.js';

const MAX_CONCURRENT_LOADS = 4;

export function useReviewFiles(
  props: EditorViewProps,
  nearby: Set<number>,
  opening?: (file: EditorFile) => boolean,
) {
  const { file, files, submissionId, initialRubricItemId } = props;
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
  const draftsRef = useRef(new Map<string, OpenDraft>());
  const queryClient = useQueryClient();
  const queries = useQueries({ queries: options });
  const ready = queries[files.indexOf(file)].isSuccess && !opening?.(file);
  // Reserve the slot through PDF.js setup as well as the draft request. When a slot
  // opens, skip files that have scrolled away and prioritize the requested file.
  useEffect(() => {
    // Reserve one slot for warming the other view when both are mounted.
    const limit = props.active ? MAX_CONCURRENT_LOADS - (props.groups.length - 1) : 1;
    const preparing = opening
      ? queries.filter((query, i) => query.isSuccess && opening(files[i])).length
      : 0;
    for (const i of nearby) {
      const query = queries[i];
      if (!query.isPending || query.fetchStatus !== 'idle') continue;
      if (queryClient.isFetching() + preparing >= limit) break;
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
      draftRef: (draft: OpenDraft | null) => {
        if (draft) draftsRef.current.set(key, draft);
        else draftsRef.current.delete(key);
      },
      onRetry: () => resetFile(candidate.fileName),
    };
  }
  return { pendingFile, queries, draftProps };
}
