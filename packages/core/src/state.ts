import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensureDir } from './util.js';

export const STATE_DIR = '.sf-devops-kit';

export function stateDir(root: string): string {
  return path.join(root, STATE_DIR);
}

export function activityFile(root: string): string {
  return path.join(stateDir(root), 'activity.jsonl');
}

export function baselineFile(root: string, orgId: string): string {
  if (!/^[A-Za-z0-9]+$/.test(orgId)) throw new Error(`Unexpected org ID "${orgId}"`);
  return path.join(stateDir(root), 'baseline', `${orgId}.json`);
}

/** A fresh temp folder inside the state folder, removed by the caller with cleanTmp. */
export function tmpDir(root: string, name: string): string {
  const dir = path.join(stateDir(root), 'tmp', `${name}-${process.pid}-${Date.now()}`);
  return ensureDir(dir);
}

export function cleanTmp(root: string): void {
  removeTemp(path.join(stateDir(root), 'tmp'));
}

export function ensureState(root: string): void {
  ensureDir(path.join(stateDir(root), 'baseline'));
}

const IGNORE_LINES = [`${STATE_DIR}/baseline/`, `${STATE_DIR}/tmp/`];

/** Adds the per-machine folders to .gitignore. Returns true when the file changed. */
export function updateGitignore(root: string): boolean {
  const file = path.join(root, '.gitignore');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const add = IGNORE_LINES.filter((l) => !have.has(l));
  if (!add.length) return false;
  const prefix = text && !text.endsWith('\n') ? '\n' : '';
  writeFileSync(file, `${text}${prefix}# sf noctan: one machine's view of each org\n${add.join('\n')}\n`);
  return true;
}

/**
 * Deletes a temporary folder. On Windows a scanner or file watcher can hold a new file for a
 * moment (ENOTEMPTY, EPERM), so this retries, and never fails the command over a leftover.
 */
export function removeTemp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Left in .sf-devops-kit/tmp or the system temp folder; it is only scratch space.
  }
}
