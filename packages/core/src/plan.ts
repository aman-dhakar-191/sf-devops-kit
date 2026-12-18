import { TypeMap } from './util.js';

// Deploy plan: splits the delta into components the change adds and components it only
// changes, from `git diff --name-status`. Salesforce metadata does not map files to
// components in one simple way, so a component counts as added only when a file added
// in the change names it and no changed or deleted file does; anything unsure is "changed".

const FOLDERED = new Set(['email', 'reports', 'dashboards', 'documents']);
const BUNDLES = new Set(['lwc', 'aura', 'staticresources', 'experiences', 'waveTemplates']);

/** Component names (lower case) a source file path can stand for. */
export function namesForPath(file: string): string[] {
  const parts = String(file).replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length) return [];
  const base = parts[parts.length - 1].replace(/-meta\.xml$/, '');
  const stem = base.includes('.') ? base.replace(/\.[^.]+$/, '') : base;
  const out = new Set<string>();
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = parts[i];
    // lwc/myCmp/..., aura/myCmp/..., staticresources/Res/...: the folder is the component.
    if (BUNDLES.has(dir) && i + 2 < parts.length) out.add(parts[i + 1]);
    // objects/Account/fields/Foo__c.field-meta.xml -> Account.Foo__c
    if (dir === 'objects' && i + 3 < parts.length) out.add(`${parts[i + 1]}.${stem}`);
    // email/Folder/Template.email -> Folder/Template
    if (FOLDERED.has(dir) && i + 2 < parts.length) out.add(`${parts.slice(i + 1, -1).join('/')}/${stem}`);
  }
  if (!out.size) out.add(stem);
  return [...out].map((n) => n.toLowerCase());
}

/** Parses `git diff --name-status` output into added and pre-existing component names. */
export function planFromNameStatus(text: string): { added: string[] } {
  const added = new Set<string>();
  const existing = new Set<string>();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [status, ...paths] = line.split('\t');
    const s = status[0];
    if (s === 'A' || s === 'C') {
      for (const n of namesForPath(paths[paths.length - 1])) added.add(n);
    } else if (s === 'R') {
      for (const n of namesForPath(paths[0])) existing.add(n);
      for (const n of namesForPath(paths[1])) added.add(n);
    } else {
      for (const n of namesForPath(paths[0])) existing.add(n);
    }
  }
  return { added: [...added].filter((n) => !existing.has(n)).sort() };
}

/** Rows per metadata type: { type, added: [], changed: [], deleted: [] }. */
export type PlanRow = { type: string; added: string[]; changed: string[]; deleted: string[] };

export function groupPlan(packageTypes: TypeMap = {}, destructiveTypes: TypeMap = {}, plan: { added: string[] } | null = null): PlanRow[] {
  const added = new Set(plan && plan.added ? plan.added : []);
  const rows = new Map<string, PlanRow>();
  const row = (type: string): PlanRow => {
    if (!rows.has(type)) rows.set(type, { type, added: [], changed: [], deleted: [] });
    return rows.get(type) as PlanRow;
  };
  for (const [type, members] of Object.entries(packageTypes)) {
    for (const m of members) row(type)[added.has(String(m).toLowerCase()) ? 'added' : 'changed'].push(m);
  }
  for (const [type, members] of Object.entries(destructiveTypes)) {
    for (const m of members) row(type).deleted.push(m);
  }
  return [...rows.values()].sort((a, b) => a.type.localeCompare(b.type));
}

