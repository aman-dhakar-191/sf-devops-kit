// Turns a check's findings into editor problems, placed on the file they are about.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CheckResult, DeployFailure, DeployResult, Finding, Reference } from '@sf-devops-kit/core';

export type Problem = {
  file: string;
  /** 0-based. */
  line: number;
  severity: 'error' | 'warning';
  message: string;
  code: Finding['kind'] | `deploy-${DeployFailure['kind']}`;
  key?: string;
  /** 0-based. */
  column?: number;
};

export type Location = { file: string; line: number; column: number; key?: string };

export type FileLookup = {
  /** Files of a component, content file first. */
  filesOf: (key: string) => string[];
  /** A source file by the path the org reports, such as classes/Foo.cls. */
  findFile?: (orgPath: string) => string | undefined;
};

const at = (file: string, line = 1, column = 1, key?: string): Location => ({ file, line: Math.max(0, line - 1), column: Math.max(0, column - 1), key });

/** Where in the project an org's deploy error points, when it points anywhere. */
export function locateFailure(f: DeployFailure, { filesOf, findFile }: FileLookup): Location | undefined {
  if (f.kind === 'component') {
    const key = f.type && f.name ? `${f.type}:${f.name}` : undefined;
    const file = (f.fileName ? findFile?.(f.fileName) : undefined) || (key ? filesOf(key)[0] : undefined);
    return file ? at(file, f.line, f.column, key) : undefined;
  }
  if (f.kind === 'test') {
    // The first stack frame says where it broke: "Class.Foo.run: line 12, column 1".
    const frame = /^(?:Class|Trigger)\.([\w.]+?):? line (\d+), column (\d+)/.exec(f.stackTrace || '');
    if (frame) {
      for (const name of frame[1].split('.')) {
        const file = filesOf(`ApexClass:${name}`)[0] || filesOf(`ApexTrigger:${name}`)[0];
        if (file) return at(file, Number(frame[2]), Number(frame[3]), f.name ? `ApexClass:${f.name}` : undefined);
      }
    }
  }
  if (!f.name || f.kind === 'deploy') return undefined;
  for (const key of [`ApexClass:${f.name}`, `ApexTrigger:${f.name}`]) {
    const file = filesOf(key)[0];
    if (file) return at(file, 1, 1, key);
  }
  return undefined;
}

/**
 * Overwrite, access and still-used findings go on the component's own file. Missing and
 * not-found findings go on the line that uses the missing piece. Findings with no file
 * (notes, test selection, uncommitted work) stay in the sidebar and the output.
 */
export function problemsFor(r: CheckResult | DeployResult, root: string, filesOf: FileLookup['filesOf'], findFile?: FileLookup['findFile']): Problem[] {
  const out: Problem[] = [];
  const refsFor = (f: Finding): Reference[] => {
    if (!r.missing || !f.key) return [];
    const list = f.kind === 'missing' ? r.missing.missing : f.kind === 'not-found' ? r.missing.notFound : [];
    return list.filter((m) => m.key.toLowerCase() === f.key!.toLowerCase());
  };
  const resolve = (file?: string): string | undefined => {
    if (!file) return undefined;
    const abs = path.isAbsolute(file) ? file : path.join(root, file);
    return existsSync(abs) ? abs : undefined;
  };
  const add = (f: Finding, severity: Problem['severity']) => {
    if (f.kind === 'note' || !f.key) return;
    const message = [f.message, f.detail?.split('\n')[0]].filter(Boolean).join(': ') + (f.hint ? `. ${f.hint.replace(/`/g, '')}` : '');
    const refs = refsFor(f);
    if (refs.length) {
      for (const ref of refs) {
        const file = resolve(ref.file) || filesOf(ref.usedBy)[0];
        if (file) out.push({ file, line: Math.max(0, (ref.line || 1) - 1), severity, message, code: f.kind, key: f.key });
      }
      return;
    }
    const file = filesOf(f.key)[0];
    if (file) out.push({ file, line: 0, severity, message, code: f.kind, key: f.key });
  };
  r.blocking.forEach((f) => add(f, 'error'));
  r.warnings.forEach((f) => add(f, 'warning'));
  for (const f of (r as DeployResult).outcome?.failures || []) {
    const where = locateFailure(f, { filesOf, findFile });
    if (!where) continue;
    const message =
      f.kind === 'test' ? `Test ${f.name}.${f.method} failed: ${f.message}` : f.kind === 'coverage' ? `Coverage: ${f.message}` : `Deploy error: ${f.message}`;
    out.push({ file: where.file, line: where.line, column: where.column, severity: f.warning ? 'warning' : 'error', message, code: `deploy-${f.kind}`, key: where.key });
  }
  return out;
}
