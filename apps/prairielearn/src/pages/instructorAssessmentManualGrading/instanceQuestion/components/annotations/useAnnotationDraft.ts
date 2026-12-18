import { useMutation } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

import {
  type DraftDocument,
  diffAnnotations,
  documentMarks,
  hasAnnotationChanges,
} from '../../../../../lib/submission-file-annotations/changes.js';
import { removeRubricItemFromDocument } from '../../../../../lib/submission-file-annotations/remove-rubric-item.js';
import type { SubmissionFileAnnotationVersion } from '../../../../../lib/submission-files.js';
import { useTRPC } from '../../../../../trpc/assessmentQuestion/context.js';
import type { AssessmentQuestionRouter } from '../../../../../trpc/assessmentQuestion/trpc.js';
import { saveWithGrade } from '../../utils/gradingDraftQueue.js';

import type { EditorFile, FileDraftSession } from './types.js';

export type LoadedDraft =
  inferRouterOutputs<AssessmentQuestionRouter>['submissionFileAnnotations']['load'];

interface SavedDraft {
  document: DraftDocument;
  revision: number;
}

function summarizeAnnotations(
  { fileName, kind }: EditorFile,
  document: DraftDocument | null | undefined,
) {
  const marks = documentMarks(document);
  return {
    fileName,
    kind,
    hasAnnotations: marks.length > 0,
    referencedRubricItemIds: [
      ...new Set(
        marks.flatMap((mark) => (mark.rubricEvidence ? [mark.rubricEvidence.rubricItemId] : [])),
      ),
    ],
  };
}

export function useAnnotationDraft({
  file,
  initial,
  submissionId,
  pendingInput,
  queue,
  rubric,
  onSummary,
  onSaved,
}: FileDraftSession & {
  submissionId: string;
  file: EditorFile;
  initial: LoadedDraft;
  pendingInput: boolean;
}) {
  const trpc = useTRPC();
  const lastSaveRef = useRef<Promise<SavedDraft | undefined>>(undefined);
  const latestRef = useRef<DraftDocument>(undefined);
  const [current, setCurrent] = useState<DraftDocument>();
  const [saved, setSaved] = useState<SavedDraft>();
  const saveMutation = useMutation(trpc.submissionFileAnnotations.save.mutationOptions());
  const dirty = current !== undefined && current !== saved?.document;
  const hasUnsaved = dirty || pendingInput || saveMutation.isPending;
  // Opening a file can reveal a newer draft than the grading page originally displayed.
  // Show its current annotations without accepting its revision on the grader's behalf.
  useLayoutEffect(() => {
    onSummary(summarizeAnnotations(file, initial.document), false);
  }, [initial, file, onSummary]);

  function changeDocument(next: DraftDocument) {
    latestRef.current = next;
    setCurrent(next);
    onSummary(summarizeAnnotations(file, next), true);
    autosave();
  }

  function autosave() {
    // The error alert offers a retry and the next edit also retries with the latest document.
    void saveChanges().catch(() => {});
  }

  useEffect(() => {
    if (!hasUnsaved) return;
    // Warn before leaving the editor with unsaved marks or an unfinished note.
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [hasUnsaved]);

  async function saveChanges() {
    const nextDocument = latestRef.current;
    if (!nextDocument) return;
    // Each write uses the revision acknowledged by the previous write, even if the
    // grader kept editing or switched files while that request was in flight.
    const previous = lastSaveRef.current ?? Promise.resolve(saved);
    const request = previous.then(async (last) => {
      // Skip intermediate edits queued while an earlier request was in flight.
      if (nextDocument !== latestRef.current || nextDocument === last?.document) return last;
      const expectedRevision = last?.revision ?? initial.revision;
      const changes = diffAnnotations(last?.document ?? initial.document, nextDocument);
      if (!hasAnnotationChanges(changes)) {
        const unchanged = { document: nextDocument, revision: expectedRevision };
        setSaved(unchanged);
        return unchanged;
      }
      const summary = summarizeAnnotations(file, nextDocument);
      const { revision } = await saveWithGrade(
        queue,
        (draft) =>
          saveMutation.mutateAsync({
            draft,
            submissionId,
            fileName: file.fileName,
            expectedRevision,
            sourceSha256: initial.sourceSha256,
            changes,
          }),
        {
          add: summary.referencedRubricItemIds.filter((id) =>
            rubric?.some((item) => item.id === id),
          ),
        },
      );
      onSaved({
        ...summary,
        sourceSha256: initial.sourceSha256,
        revision,
      });
      const next = { document: nextDocument, revision };
      setSaved(next);
      return next;
    });
    // A failed write stays visible to its caller. A retry starts at the last saved revision.
    lastSaveRef.current = request.catch(() => previous);
    await request;
    if (nextDocument === latestRef.current) {
      onSummary(summarizeAnnotations(file, nextDocument), false);
    }
  }

  // Install the revision already saved on the server before updating the editor,
  // so even a synchronous change event won't post the same removal again.
  function applyRemoval(
    rubricItemId: string,
    version: SubmissionFileAnnotationVersion,
    previousRevision: number | undefined,
  ) {
    const base = latestRef.current ?? saved?.document ?? initial.document;
    // A grading conflict may have refreshed the reviewed versions while this editor
    // still shows an older document. Reload instead of applying a new revision to it.
    if (
      !base ||
      initial.sourceSha256 !== version.sourceSha256 ||
      (saved?.revision ?? initial.revision) !== previousRevision
    ) {
      return null;
    }
    const document = removeRubricItemFromDocument(base, rubricItemId);
    const next = { document, revision: version.revision };
    lastSaveRef.current = Promise.resolve(next);
    latestRef.current = document;
    setSaved(next);
    setCurrent(document);
    return document;
  }

  const discardUnsavedAnnotations = useEffectEvent(() => {
    if (dirty) onSummary(summarizeAnnotations(file, saved?.document ?? initial.document), false);
  });
  // Leaving after a failed save restores the last saved rubric links.
  useLayoutEffect(() => () => discardUnsavedAnnotations(), []);

  return {
    document: current ?? initial.document,
    hasUnsaved,
    error: dirty ? saveMutation.error : null,
    save: saveChanges,
    retry: autosave,
    onChange: changeDocument,
    initialize(document: DraftDocument) {
      setSaved({ document, revision: initial.revision });
    },
    applyRemoval,
  };
}
