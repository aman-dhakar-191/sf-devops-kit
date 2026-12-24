import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeTemp } from './state.js';

export class GitError extends Error {}

/** Runs git in root and returns stdout without the final newline. */
export function git(root: string, args: string[], env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
      env: env ? { ...process.env, ...env } : process.env,
    }).replace(/\n$/, '');
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new GitError(`git ${args.join(' ')} failed: ${(err.stderr || err.message).trim()}`);
  }
}

export function tryGit(root: string, args: string[]): string | undefined {
  try {
    return git(root, args);
  } catch {
    return undefined;
  }
}

export function isRepo(root: string): boolean {
  return tryGit(root, ['rev-parse', '--is-inside-work-tree']) === 'true';
}

export function repoRoot(root: string): string {
  return git(root, ['rev-parse', '--show-toplevel']);
}

/** Full SHA of a commit, or undefined when git can't find it. */
export function resolveCommit(root: string, ref: string): string | undefined {
  return tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

/** The newest commit that all of these share, or undefined when they share none. */
export function mergeBase(root: string, commits: string[]): string | undefined {
  return tryGit(root, ['merge-base', '--octopus', ...commits]) || undefined;
}

export function headCommit(root: string): string | undefined {
  return resolveCommit(root, 'HEAD');
}

/** Paths (relative to root) with uncommitted changes, untracked files included. */
export function dirtyPaths(root: string, pathspecs: string[] = []): string[] {
  const out = git(root, ['status', '--porcelain', '--untracked-files=all', '--', ...pathspecs]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3).replace(/^.* -> /, ''));
}

/**
 * Makes a commit object of the working tree, untracked files included, on top of HEAD,
 * without touching the index, HEAD or any branch. Used to deploy uncommitted work.
 */
export function snapshotWorkingTree(root: string, message: string): string {
  const head = headCommit(root);
  const dir = mkdtempSync(path.join(tmpdir(), 'noctan-index-'));
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    if (head) git(root, ['read-tree', head], env);
    git(root, ['add', '-A', '--', '.'], env);
    const tree = git(root, ['write-tree'], env);
    const args = ['commit-tree', tree, '-m', message];
    if (head) args.push('-p', head);
    return git(root, args, {
      GIT_AUTHOR_NAME: 'noctan',
      GIT_AUTHOR_EMAIL: 'noctan@localhost',
      GIT_COMMITTER_NAME: 'noctan',
      GIT_COMMITTER_EMAIL: 'noctan@localhost',
    });
  } finally {
    removeTemp(dir);
  }
}

/** Date (ISO) of the last commit that touched any of the paths, or undefined. */
export function lastCommitDate(root: string, paths: string[], ref = 'HEAD'): string | undefined {
  if (!paths.length) return undefined;
  const out = tryGit(root, ['log', '-1', '--format=%cI', ref, '--', ...paths]);
  return out ? new Date(out).toISOString() : undefined;
}

/** File contents at a commit, or undefined when the file isn't there. */
export function showFile(root: string, commit: string, relPath: string): string | undefined {
  return tryGit(root, ['show', `${commit}:${relPath.split(path.sep).join('/')}`]);
}

export function gitUser(root: string): string {
  return tryGit(root, ['config', 'user.email']) || tryGit(root, ['config', 'user.name']) || process.env.USER || 'unknown';
}

export function tag(root: string, name: string, commit: string, message: string): void {
  git(root, ['tag', '-a', name, commit, '-m', message], {
    GIT_COMMITTER_NAME: tryGit(root, ['config', 'user.name']) || 'noctan',
    GIT_COMMITTER_EMAIL: tryGit(root, ['config', 'user.email']) || 'noctan@localhost',
  });
}

export function tagsMatching(root: string, pattern: string): string[] {
  return (tryGit(root, ['tag', '--list', pattern]) || '').split('\n').filter(Boolean);
}

export function isShallow(root: string): boolean {
  return tryGit(root, ['rev-parse', '--is-shallow-repository']) === 'true';
}
