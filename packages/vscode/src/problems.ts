// Turns a check's findings into editor problems, placed on the file they are about.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CheckResult, Finding, Reference } from '@sf-devops-kit/core';

export type Problem = {
  file: string;
  /** 0-based. */
  line: number;
  severity: 'error' | 'warning';
  message: string;
  code: Finding['kind'];
  key?: string;
};

/**
 * Overwrite, access and still-used findings go on the component's own file. Missing and
 * not-found findings go on the line that uses the missing piece. Findings with no file
 * (notes, test selection, uncommitted work) stay in the sidebar and the output.
 */
export function problemsFor(r: CheckResult, root: string, filesOf: (key: string) => string[]): Problem[] {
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
  return out;
}
