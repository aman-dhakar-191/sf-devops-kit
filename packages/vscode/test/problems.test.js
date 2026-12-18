import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { problemsFor } from '../lib/problems.js';

test('findings become problems on the right file and line', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'noctan-problems-'));
  const cls = path.join(root, 'force-app/main/default/classes');
  mkdirSync(cls, { recursive: true });
  writeFileSync(path.join(cls, 'Foo.cls'), 'x');
  writeFileSync(path.join(cls, 'Bar.cls'), 'y');
  const files = { 'ApexClass:Foo': [path.join(cls, 'Foo.cls')], 'ApexClass:Bar': [path.join(cls, 'Bar.cls')] };
  const result = {
    blocking: [
      { kind: 'overwrite', key: 'ApexClass:Foo', message: 'Overwrite: Foo (ApexClass)', detail: 'changed in uat by Ravi Kumar at 2026-12-17 10:05Z\n--- diff', hint: 'run `sf noctan retrieve -m ApexClass:Foo` and merge' },
      { kind: 'tests', message: 'No test covers Foo' },
    ],
    warnings: [
      { kind: 'missing', key: 'CustomField:Account.Region__c', message: 'Missing piece: Account.Region__c (CustomField)' },
      { kind: 'note', key: 'ApexClass:Foo', message: 'just a note' },
      { kind: 'access', key: 'ApexClass:Gone', message: 'No access: ApexClass:Gone' },
    ],
    missing: {
      missing: [{ key: 'CustomField:Account.Region__c', usedBy: 'ApexClass:Bar', file: 'force-app/main/default/classes/Bar.cls', line: 12 }],
      notFound: [],
      accessGaps: [],
      stillUsed: [],
      references: 1,
    },
  };
  const problems = problemsFor(result, root, (k) => files[k] || []);
  assert.equal(problems.length, 2);
  assert.deepEqual(
    problems.map((p) => [path.basename(p.file), p.line, p.severity, p.code]),
    [
      ['Foo.cls', 0, 'error', 'overwrite'],
      ['Bar.cls', 11, 'warning', 'missing'],
    ],
  );
  assert.equal(problems[0].message, 'Overwrite: Foo (ApexClass): changed in uat by Ravi Kumar at 2026-12-17 10:05Z. run sf noctan retrieve -m ApexClass:Foo and merge');
});
