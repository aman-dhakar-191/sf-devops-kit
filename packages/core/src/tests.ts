// Smart Apex test selection, ported from scripts/lib/select-tests.js.
//
// Given the delta manifests, pick the test classes that cover what changed:
//   1. a changed test class runs itself;
//   2. an explicit "@tests: FooTest, BarTest" note in a changed class or trigger;
//   3. naming conventions (Foo -> FooTest, Foo_Test, FooTests, TestFoo, Test_Foo);
//   4. test classes that reference the changed class (or a trigger's handler class).
// When any changed Apex has no test, or Apex is deleted, fall back to RunLocalTests
// (or fail, if the caller asked for that), because a guess would be unsafe.
import fs from 'node:fs';
import path from 'node:path';
import { listFiles } from './project.js';
import { TypeMap } from './util.js';

type ApexEntry = { name: string; file: string; code: string; comments: string; isTest: boolean };

export type TestSelection = {
  testLevel: string;
  tests: string[];
  reason: string;
  reasons: Record<string, string[]>;
  unresolved: string[];
  notes: string[];
  apexChanged: boolean;
};

const NAME_PATTERNS: ((n: string) => string)[] = [
  (n) => `${n}Test`,
  (n) => `${n}_Test`,
  (n) => `${n}Tests`,
  (n) => `${n}_Tests`,
  (n) => `Test${n}`,
  (n) => `Test_${n}`,
];

/**
 * Removes comments and the contents of string literals so that names inside them
 * don't count as references. Returns { code, comments }.
 */
export function splitApex(src: string): { code: string; comments: string } {
  let code = '';
  let comments = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comments += src.slice(i + 2, stop) + '\n';
      i = stop;
    } else if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      const body = src.slice(i + 2, end === -1 ? n : end);
      comments += body + '\n';
      // Keep the line breaks so line numbers in code still match the file.
      code += ' ' + body.replace(/[^\n]/g, '');
      i = stop;
    } else if (c === "'") {
      code += "''";
      i++;
      while (i < n && src[i] !== "'") i += src[i] === '\\' ? 2 : 1;
      i++;
    } else {
      code += c;
      i++;
    }
  }
  return { code, comments };
}

export function isTestSource(code: string): boolean {
  // @isTest before the class keyword, or legacy testMethod methods.
  const head = code.slice(0, code.search(/\bclass\b/i) + 1 || code.length);
  return /@istest\b/i.test(head) || /\btestmethod\b/i.test(code);
}

export function annotatedTests(comments: string): string[] {
  const out: string[] = [];
  const re = /@tests\s*[:=]?\s*([A-Za-z0-9_][A-Za-z0-9_,\s]*)/gi;
  let m;
  while ((m = re.exec(comments))) {
    for (const t of m[1].split(/[\s,]+/)) if (t) out.push(t);
  }
  return out;
}

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Builds an index of Apex classes and triggers under the given directories. */
export function indexApex(dirs: string[]): { classes: Map<string, ApexEntry>; triggers: Map<string, ApexEntry> } {
  const classes = new Map<string, ApexEntry>();
  const triggers = new Map<string, ApexEntry>();
  for (const dir of dirs) {
    for (const file of listFiles(dir, ['.cls', '.trigger'])) {
      const isTrigger = file.endsWith('.trigger');
      const name = path.basename(file).replace(/\.(cls|trigger)$/, '');
      const { code, comments } = splitApex(fs.readFileSync(file, 'utf8'));
      const entry = { name, file, code, comments, isTest: !isTrigger && isTestSource(code) };
      (isTrigger ? triggers : classes).set(name.toLowerCase(), entry);
    }
  }
  return { classes, triggers };
}

export function selectTests({
  changed = {},
  deleted = {},
  dirs = [],
  extraTests = [],
  fallback = 'RunLocalTests',
}: {
  changed?: TypeMap;
  deleted?: TypeMap;
  dirs?: string[];
  extraTests?: string[];
  fallback?: string;
}): TestSelection {
  const index = indexApex(dirs);
  const testClasses = [...index.classes.values()].filter((c) => c.isTest);
  const selected = new Map<string, string>(); // lower name -> real name
  const reasons: Record<string, string[]> = {}; // changed component -> [ "FooTest (naming)" ]
  const unresolved: string[] = [];
  const notes: string[] = [];

  const add = (component: string, test: string, why: string) => {
    selected.set(test.toLowerCase(), test);
    const list = (reasons[component] = reasons[component] || []);
    if (!list.some((r) => r.startsWith(`${test} (`))) list.push(`${test} (${why})`);
  };

  const referencing = (name: string) => {
    const re = new RegExp(`\\b${escapeRe(name)}\\b`, 'i');
    return testClasses.filter((t) => t.name.toLowerCase() !== name.toLowerCase() && re.test(t.code));
  };

  const fromAnnotations = (component: string, entry: ApexEntry) => {
    let found = false;
    for (const t of annotatedTests(entry.comments)) {
      const test = index.classes.get(t.toLowerCase());
      if (test && test.isTest) {
        add(component, test.name, '@tests note');
        found = true;
      } else {
        notes.push(`${component} names ${t} in an @tests note, but no such test class was found.`);
      }
    }
    return found;
  };

  const testsForClass = (component: string, cls: ApexEntry) => {
    let found = fromAnnotations(component, cls);
    for (const pattern of NAME_PATTERNS) {
      const test = index.classes.get(pattern(cls.name).toLowerCase());
      if (test && test.isTest) {
        add(component, test.name, 'naming');
        found = true;
      }
    }
    for (const test of referencing(cls.name)) {
      add(component, test.name, 'references it');
      found = true;
    }
    return found;
  };

  const changedClasses = changed.ApexClass || [];
  const changedTriggers = changed.ApexTrigger || [];
  const deletedApex = [...(deleted.ApexClass || []), ...(deleted.ApexTrigger || [])];

  for (const name of changedClasses) {
    const cls = index.classes.get(name.toLowerCase());
    if (!cls) {
      unresolved.push(name);
      notes.push(`ApexClass ${name} is in the delta but its source was not found.`);
      continue;
    }
    if (cls.isTest) {
      add(name, cls.name, 'changed test class');
      continue;
    }
    if (!testsForClass(name, cls)) unresolved.push(name);
  }

  for (const name of changedTriggers) {
    const trg = index.triggers.get(name.toLowerCase());
    if (!trg) {
      unresolved.push(name);
      notes.push(`ApexTrigger ${name} is in the delta but its source was not found.`);
      continue;
    }
    let found = fromAnnotations(name, trg);
    for (const test of referencing(trg.name)) {
      add(name, test.name, 'references it');
      found = true;
    }
    // Tests of the handler classes the trigger calls.
    for (const cls of index.classes.values()) {
      if (cls.isTest) continue;
      if (!new RegExp(`\\b${escapeRe(cls.name)}\\b`, 'i').test(trg.code)) continue;
      if (testsForClass(name, cls)) found = true;
    }
    if (!found) unresolved.push(name);
  }

  const apexChanged = changedClasses.length + changedTriggers.length > 0;
  for (const t of extraTests) selected.set(t.toLowerCase(), t);

  let testLevel: string;
  let reason: string;
  if (deletedApex.length) {
    testLevel = fallback;
    reason = `Apex is being deleted (${deletedApex.join(', ')}), so every local test must run.`;
  } else if (unresolved.length) {
    testLevel = fallback;
    reason = `No test found for ${unresolved.join(', ')}.`;
  } else if (selected.size) {
    testLevel = 'RunSpecifiedTests';
    reason = apexChanged ? 'Tests picked from the changed Apex.' : 'Tests given in the tests input.';
  } else {
    testLevel = 'none';
    reason = 'No Apex changed.';
  }

  const tests = testLevel === 'RunSpecifiedTests' ? [...selected.values()].sort((a, b) => a.localeCompare(b)) : [];
  return { testLevel, tests, reason, reasons, unresolved, notes, apexChanged };
}

