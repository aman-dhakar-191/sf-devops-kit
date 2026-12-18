// What changed between two commits, as metadata. Uses the same sfdx-git-delta engine the
// GitHub Action runs, called as a library instead of through `sf sgd source delta`.
import path from 'node:path';
import { readManifest } from './manifest.js';
import { git, isShallow, repoRoot, resolveCommit } from './git.js';
import { TypeMap, ensureDir } from './util.js';

export type Delta = {
  /** Full SHA the delta starts from; undefined for a full deploy. */
  from?: string;
  to: string;
  deploy: TypeMap;
  destroy: TypeMap;
  full: boolean;
  warnings: string[];
};

export type DeltaOptions = {
  root: string;
  dirs: string[];
  from?: string;
  to: string;
  workDir: string;
  apiVersion?: string;
  ignoreFile?: string;
};

function toMap(m: Map<string, Set<string>>): TypeMap {
  const out: TypeMap = {};
  for (const [type, members] of m) if (members.size) out[type] = [...members].sort();
  return out;
}

export async function computeDelta(opts: DeltaOptions): Promise<Delta> {
  const to = resolveCommit(opts.root, opts.to);
  if (!to) throw new Error(`Cannot find commit '${opts.to}'.`);
  if (!opts.from) return { to, deploy: {}, destroy: {}, full: true, warnings: [] };
  const from = resolveCommit(opts.root, opts.from);
  if (!from) {
    const hint = isShallow(opts.root) ? ' This is a shallow clone; fetch more history.' : '';
    throw new Error(`Cannot find commit '${opts.from}' for the delta.${hint} Pass --from with a commit you have.`);
  }
  const top = repoRoot(opts.root);
  const prefix = git(opts.root, ['rev-parse', '--show-prefix']);
  const output = ensureDir(opts.workDir);
  const { default: sgd } = await import('sfdx-git-delta');
  const work = await sgd({
    from,
    to,
    output,
    repo: top,
    source: opts.dirs.map((d) => path.posix.join(prefix, d).replace(/\/$/, '')),
    ignore: opts.ignoreFile ? path.resolve(opts.root, opts.ignoreFile) : undefined,
    apiVersion: opts.apiVersion ? parseInt(opts.apiVersion, 10) : undefined,
    ignoreWhitespace: false,
    generateDelta: false,
  });
  // Prefer the change set in memory; fall back to the manifests sgd writes.
  const changes = work.changes as unknown as {
    forPackageManifest?: () => Map<string, Set<string>>;
    forDestructiveManifest?: () => Map<string, Set<string>>;
  };
  const deploy = changes.forPackageManifest
    ? toMap(changes.forPackageManifest())
    : readManifest(path.join(output, 'package', 'package.xml'));
  const destroy = changes.forDestructiveManifest
    ? toMap(changes.forDestructiveManifest())
    : readManifest(path.join(output, 'destructiveChanges', 'destructiveChanges.xml'));
  return { from, to, deploy, destroy, full: false, warnings: work.warnings.map((w) => w.message) };
}
