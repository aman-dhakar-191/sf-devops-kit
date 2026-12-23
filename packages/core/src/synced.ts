// The text each source file had when it was last seen to match the org. A backup only
// replaces a local file that still has exactly that text, so your own edits stay.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stateDir } from './state.js';
import { ensurePrivateDir, sha1, normalizeText } from './util.js';

export type SyncedFile = {
  hash: string;
  /** HEAD when the file matched the org. Later commits that changed it count as your changes. */
  commit?: string;
  /** noctan wrote this text itself, so it may replace it even before you commit it. */
  written?: boolean;
};

export function isBinary(data: Buffer): boolean {
  return data.includes(0);
}

/** A hash that ignores line endings and trailing white space in text files. */
export function contentHashOf(data: Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return isBinary(buf) ? sha1(buf) : sha1(normalizeText(buf.toString('utf8')));
}

export class SyncedFiles {
  private changed = false;

  private constructor(private readonly file: string, private readonly files: Record<string, SyncedFile>) {}

  static load(root: string, orgId: string): SyncedFiles {
    if (!/^[A-Za-z0-9]+$/.test(orgId)) throw new Error(`Unexpected org ID "${orgId}"`);
    const file = path.join(stateDir(root), 'synced', `${orgId}.json`);
    let files: Record<string, SyncedFile> = {};
    if (existsSync(file)) {
      try {
        files = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        // A damaged record only means nothing is known, so nothing gets replaced.
        files = {};
      }
    }
    return new SyncedFiles(file, files);
  }

  /** rel is the path from the project root, with forward slashes. */
  get(rel: string): SyncedFile | undefined {
    return this.files[rel];
  }

  set(rel: string, data: Buffer | string, commit: string | undefined, written = false): void {
    const hash = contentHashOf(data);
    const old = this.files[rel];
    this.files[rel] = { hash, commit, written: written || (old?.hash === hash && old.written) || undefined };
    this.changed = true;
  }

  save(): void {
    if (!this.changed) return;
    ensurePrivateDir(path.dirname(this.file));
    writeFileSync(this.file, JSON.stringify(this.files, null, 2) + '\n');
    this.changed = false;
  }
}
