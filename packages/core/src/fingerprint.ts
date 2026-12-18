// Fingerprint of everything in a commit that decides what gets deployed, ported from
// source_fingerprint in scripts/pipeline.sh: the source folders, sfdx-project.json and
// .forceignore. Other files, such as docs, don't change it.
import { execFileSync } from 'node:child_process';
import { git, resolveCommit } from './git.js';

export function sourceFingerprint(root: string, commit: string, dirs: string[], ignoreFile?: string): string | undefined {
  if (!resolveCommit(root, commit)) return undefined;
  const paths = [...dirs, 'sfdx-project.json', '.forceignore'];
  if (ignoreFile) paths.push(ignoreFile);
  let listing: string;
  try {
    listing = git(root, ['ls-tree', '-r', '--full-name', commit, '--', ...paths]);
  } catch {
    return undefined;
  }
  return execFileSync('git', ['hash-object', '--stdin'], {
    cwd: root,
    input: `sf-devops-kit source v1\n${listing}\n`,
    encoding: 'utf8',
  }).trim();
}
