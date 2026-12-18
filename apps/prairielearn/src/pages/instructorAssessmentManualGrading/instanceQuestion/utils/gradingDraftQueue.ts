import type {
  DraftChange,
  GradingVersion,
  ManualGradeDraft,
  ManualGradingState,
} from '../../../../lib/manual-grading-draft.js';

export interface DraftStatus {
  changed: boolean;
  stale: boolean;
  saving: boolean;
  error?: Error;
}

type AnnotationWrite<T> = (draft?: DraftChange) => Promise<T>;
interface RubricChange {
  add?: string[];
  remove?: string;
}

// The grading form and its file editors share one sequence of writes.
// A request gets its revision only after the preceding request has been acknowledged.
export class GradingDraftQueue {
  private tail = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private status: DraftStatus;
  private version: GradingVersion;
  private pending = 0;
  private dirty = false;

  constructor(
    state: ManualGradingState,
    private grade: ManualGradeDraft,
    private readonly save: (draft: DraftChange) => Promise<{ draftRevision: number }>,
    private readonly notify: (status: DraftStatus) => void,
  ) {
    this.version = { revision: state.revision, baseVersion: state.baseVersion };
    this.status = { changed: !!state.grade, stale: state.stale, saving: false };
  }

  get currentVersion() {
    return this.version;
  }

  get unsaved() {
    return this.dirty || this.pending > 0;
  }

  private update(values: Partial<DraftStatus>) {
    this.status = { ...this.status, ...values, saving: this.unsaved };
    this.notify(this.status);
  }

  edit(grade: ManualGradeDraft, immediate: boolean) {
    this.grade = grade;
    this.dirty = true;
    clearTimeout(this.timer);
    this.update({ changed: true });
    if (this.status.stale) return;
    const submit = () => void this.flush().catch(() => {});
    if (immediate) submit();
    else this.timer = setTimeout(submit, 450);
  }

  private enqueue<T>(
    write: (draft: DraftChange) => Promise<T>,
    review: boolean,
    change?: RubricChange,
  ) {
    this.pending++;
    this.update({});
    const request = this.tail
      .then(async () => {
        if (this.status.stale && !review) {
          throw new Error('Review the updated grade or rubric first.');
        }
        const grade = this.grade;
        const selected = new Set(grade.selectedRubricItemIds);
        if (change?.remove) selected.delete(change.remove);
        for (const id of change?.add ?? []) selected.add(id);
        const next = { ...grade, selectedRubricItemIds: [...selected] };
        const result = await write({ ...this.version, grade: next, review });
        if (
          !result ||
          typeof result !== 'object' ||
          !('draftRevision' in result) ||
          typeof result.draftRevision !== 'number'
        ) {
          throw new Error('Reload the grading page to check the saved draft.');
        }
        this.version = { ...this.version, revision: result.draftRevision };
        if (this.grade === grade) {
          this.grade = next;
          this.dirty = false;
        }
        this.update({ changed: true, stale: false, error: undefined });
        return result;
      })
      .catch((error: unknown) => {
        this.update({ error: error instanceof Error ? error : new Error(String(error)) });
        throw error;
      })
      .finally(() => {
        this.pending--;
        this.update({});
      });
    // Let a retry run after a rejected request, without advancing the revision.
    this.tail = request.then(
      () => {},
      () => {},
    );
    return request;
  }

  async flush(review = false) {
    clearTimeout(this.timer);
    await this.tail;
    if (this.dirty || review) await this.enqueue(this.save, review);
    if (this.status.error) throw this.status.error;
  }

  annotate<T>(write: AnnotationWrite<T>, change: RubricChange) {
    return this.enqueue(write, false, change);
  }

  async discard(remove: (expected: GradingVersion) => Promise<unknown>) {
    clearTimeout(this.timer);
    await this.tail;
    await remove(this.version);
    this.dirty = false;
  }

  dispose() {
    clearTimeout(this.timer);
  }
}

export async function saveWithGrade<T>(
  queue: GradingDraftQueue | undefined,
  write: AnnotationWrite<T>,
  change: RubricChange,
) {
  if (!queue) return await write();
  return await queue.annotate(write, change);
}
