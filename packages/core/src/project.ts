import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

export type ProjectInfo = {
  root: string;
  packageDirectories: string[];
  defaultPackageDirectory: string;
  sourceApiVersion?: string;
};

/** Walks up from start to the folder that holds sfdx-project.json. */
export function findProjectRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, 'sfdx-project.json'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

export function readProject(root: string): ProjectInfo {
  const file = path.join(root, 'sfdx-project.json');
  if (!existsSync(file)) throw new Error(`No sfdx-project.json in ${root}. Run this inside a Salesforce DX project.`);
  let project: { packageDirectories?: { path?: string; default?: boolean }[]; sourceApiVersion?: string };
  try {
    project = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Could not read sfdx-project.json: ${(e as Error).message}`);
  }
  const dirs = (project.packageDirectories || []).filter((d) => d.path);
  if (!dirs.length) throw new Error('sfdx-project.json lists no packageDirectories.');
  const def = dirs.find((d) => d.default) || dirs[0];
  const clean = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  return {
    root,
    packageDirectories: dirs.map((d) => clean(d.path as string)),
    defaultPackageDirectory: clean(def.path as string),
    sourceApiVersion: project.sourceApiVersion,
  };
}

const SKIP = new Set(['node_modules', '.git', '.sf', '.sfdx', '.localdevserver', '.sf-devops-kit']);

/** Recursively lists files under dir whose names end with one of exts. */
export function listFiles(dir: string, exts: string[], out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(full);
  }
  return out;
}
