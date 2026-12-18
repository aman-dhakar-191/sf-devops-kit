// Spots source files that change on disk outside the editor and outside noctan, such as a
// retrieve with "SFDX: Retrieve Source from Org". The extension then offers to record those
// components as in step with the org, so the overwrite guard's baseline stays current.
// No vscode import: the extension feeds it events, and tests feed it events with a fake clock.

export type DetectorOptions = {
  /** How long the folder must be quiet before a batch is looked at. */
  quietMs: number;
  /** A change this close to an editor save of the same file counts as that save. */
  saveGraceMs?: number;
  /** Files under the project's source folders, outside noctan's own state. */
  isTracked: (file: string) => boolean;
  /** True when the file matches HEAD (nothing to record: a checkout or an undo, not a retrieve). */
  matchesHead: (file: string) => boolean;
  /** Current HEAD commit, to drop batches written by git itself (checkout, pull, rebase). */
  headCommit: () => string | undefined;
  onBatch: (files: string[]) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export class OutsideChangeDetector {
  private readonly changed = new Map<string, number>();
  private readonly saved = new Map<string, number>();
  private timer: unknown;
  private headAtStart: string | undefined;
  private suppressDepth = 0;
  private suppressedUntil = 0;
  private disposed = false;

  constructor(private readonly opts: DetectorOptions) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private get grace(): number {
    return this.opts.saveGraceMs ?? 3000;
  }

  private suppressed(at: number): boolean {
    return this.suppressDepth > 0 || at <= this.suppressedUntil;
  }

  /** The editor saved this file: its next change on disk is the user's own edit. */
  noteSaved(file: string): void {
    this.saved.set(file, this.now());
  }

  /** A file was created or changed on disk. */
  fileChanged(file: string): void {
    if (this.disposed || !this.opts.isTracked(file)) return;
    const at = this.now();
    if (this.suppressed(at)) return;
    if (!this.changed.size) this.headAtStart = this.opts.headCommit();
    this.changed.set(file, at);
    this.schedule();
  }

  /** Ignores every change while the work runs, and for a short while after (noctan's own retrieve). */
  async quietDuring<T>(work: () => Promise<T>): Promise<T> {
    this.suppressDepth++;
    try {
      return await work();
    } finally {
      this.suppressDepth--;
      // File events can arrive a moment after the write, so keep ignoring them briefly.
      this.suppressedUntil = this.now() + this.grace;
    }
  }

  private schedule(): void {
    const set = this.opts.setTimer || ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clear = this.opts.clearTimer || ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
    if (this.timer !== undefined) clear(this.timer);
    this.timer = set(() => this.flush(), this.opts.quietMs);
  }

  /** Looks at the batch now. Normally called by the timer once the folder is quiet. */
  flush(): string[] {
    this.timer = undefined;
    const batch = [...this.changed.entries()];
    this.changed.clear();
    const headNow = this.opts.headCommit();
    if (!batch.length || this.disposed) return [];
    // git moved HEAD while these files changed: a checkout, pull or rebase wrote them.
    if (headNow !== this.headAtStart) return [];
    const files = batch
      .filter(([file, at]) => {
        const s = this.saved.get(file);
        return s === undefined || Math.abs(at - s) > this.grace;
      })
      .map(([file]) => file)
      .filter((file) => !this.opts.matchesHead(file))
      .sort();
    // Old save marks are no longer needed.
    const cutoff = this.now() - 10 * this.grace;
    for (const [f, t] of this.saved) if (t < cutoff) this.saved.delete(f);
    if (files.length) this.opts.onBatch(files);
    return files;
  }

  dispose(): void {
    this.disposed = true;
    const clear = this.opts.clearTimer || ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
    if (this.timer !== undefined) clear(this.timer);
    this.changed.clear();
  }
}
