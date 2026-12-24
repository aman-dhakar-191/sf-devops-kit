import assert from 'node:assert/strict';
import test from 'node:test';
import { activityLine, activityNodes, ago, statusNodes } from '../lib/views.js';

const now = new Date('2026-12-18T12:00:00Z');
const entries = [
  { action: 'init', at: '2026-12-18T09:00:00.000Z', user: 'priya@example.com', message: 'Set up for uat' },
  { action: 'deploy', at: '2026-12-18T10:00:00.000Z', alias: 'uat', user: 'priya@example.com', status: 'Succeeded', to: 'abcdef1234567', components: ['ApexClass:Foo', 'ApexClass:FooTest'] },
  { action: 'seen-in-org', at: '2026-12-18T11:00:00.000Z', alias: 'uat', source: 'listMetadata', component: 'ApexClass:Foo', changedBy: 'Ravi Kumar', changedAt: '2026-12-18T10:30:00.000Z' },
  { action: 'check', at: '2026-12-18T11:30:00.000Z', alias: 'uat', user: 'priya@example.com', status: 'Blocked', blocking: ['Overwrite: Foo (ApexClass)'] },
];

test('ago reads like a person would say it', () => {
  assert.equal(ago('2026-12-18T11:59:30Z', now), 'just now');
  assert.equal(ago('2026-12-18T11:30:00Z', now), '30 min ago');
  assert.equal(ago('2026-12-18T09:00:00Z', now), '3 h ago');
  assert.equal(ago('2026-12-16T12:00:00Z', now), '2 days ago');
});

test('status shows the org, the last deploy and the last check from the log', () => {
  const nodes = statusNodes({ configured: true, org: 'uat', orgSource: 'config', entries, now });
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
  assert.equal(byId.org.description, 'uat (default-org)');
  assert.equal(byId.org.command.command, 'noctan.selectOrg');
  assert.match(byId['last-deploy'].description, /2 h ago, 2 components, abcdef1/);
  assert.match(byId['last-run'].description, /blocked/);
  assert.equal(byId['last-run'].children[0].label, 'Overwrite: Foo (ApexClass)');
});

test('with no deploy yet, status says the next one sends the whole source', () => {
  const nodes = statusNodes({ configured: true, orgSource: 'sf', entries: [], now });
  assert.equal(nodes.find((n) => n.id === 'org').description, 'your sf default org');
  assert.match(nodes.find((n) => n.id === 'last-deploy').description, /whole source/);
});

test('a check from this session lists its findings, blocking first, and links to the file', () => {
  const result = {
    deploy: { ApexClass: ['Foo'] },
    destroy: {},
    tests: { tests: [], reason: '' },
    blocking: [{ kind: 'overwrite', key: 'ApexClass:Foo', message: 'Overwrite: Foo (ApexClass)', detail: 'changed in uat by Ravi Kumar', hint: 'retrieve' }],
    warnings: [{ kind: 'missing', key: 'CustomField:Account.X__c', message: 'Missing piece: Account.X__c (CustomField)' }, { kind: 'note', message: 'a note' }],
  };
  const nodes = statusNodes({
    configured: true,
    org: 'uat',
    orgSource: 'picked',
    entries,
    now,
    lastRun: { action: 'check', at: now.toISOString(), result },
    openFor: (key) => (key === 'ApexClass:Foo' ? { command: 'vscode.open', title: 'Open', arguments: ['/x/Foo.cls'] } : undefined),
    outside: ['ApexClass:Bar'],
  });
  const run = nodes.find((n) => n.id === 'last-run');
  assert.equal(run.label, 'Last check');
  assert.match(run.description, /blocked: 1 problem, 1 warning/);
  assert.equal(run.expanded, true);
  assert.deepEqual(run.children.map((c) => c.icon), ['error', 'warning', 'info']);
  assert.equal(run.children[0].command.command, 'vscode.open');
  assert.equal(run.children[0].contextValue, 'noctan.finding.overwrite');
  const outside = nodes.find((n) => n.id === 'outside');
  assert.equal(outside.command.command, 'noctan.baseline');
  assert.deepEqual(outside.command.arguments, [{ keys: ['ApexClass:Bar'] }]);
});

test('a log edited by hand is flagged', () => {
  const nodes = statusNodes({ configured: true, orgSource: 'sf', entries, now, chain: { ok: false, brokenAt: 3, reason: 'a line before it was edited or removed' } });
  assert.match(nodes.find((n) => n.id === 'chain').description, /line 3/);
});

test('activity is newest first, with who and when', () => {
  const nodes = activityNodes(entries, now);
  assert.deepEqual(
    nodes.map((n) => n.label),
    ['Check on uat: blocked', 'Seen in uat: ApexClass:Foo', 'Deployed to uat', 'Set up'],
  );
  assert.match(nodes[1].description, /90 min ago|2 h ago/);
  assert.match(nodes[1].description, /Ravi Kumar/);
  assert.equal(nodes[0].color, 'errorForeground');
  assert.equal(activityNodes(entries, now, 2).length, 2);
});

test('activityLine matches the shape of sf noctan log', () => {
  assert.match(activityLine(entries[1]), /deploy {2}\s+uat {2}Succeeded {2}2 component\(s\), 0 deleted {2}abcdef1 {2}by priya@example.com/);
  assert.match(activityLine(entries[2]), /seen .*ApexClass:Foo changed by Ravi Kumar/);
});

test('a failed validation says so, counts the tests and keeps the rows short', () => {
  const failure = (method) => ({ kind: 'test', name: 'FooTest', method, message: 'Expected 1' });
  const result = { deploy: {}, destroy: {}, tests: { tests: [], reason: '' }, blocking: [], warnings: [], deployed: false, checkOnly: true, outcome: { success: false, failures: [failure('a'), failure('b')] } };
  const nodes = statusNodes({ configured: true, orgSource: 'sf', entries: [], now, lastRun: { action: 'deploy', at: now.toISOString(), result } });
  const run = nodes.find((n) => n.id === 'last-run');
  assert.equal(run.label, 'Last validation');
  assert.match(run.description, /validation failed: 2 tests/);
  assert.deepEqual(run.children.map((c) => [c.label, c.description]), [['a', 'Expected 1'], ['b', 'Expected 1']]);
});

test('a running command shows what it is doing', () => {
  const nodes = statusNodes({ configured: true, orgSource: 'sf', entries: [], now, running: 'Validate', step: 'Checking for missing pieces' });
  assert.equal(nodes[0].description, 'Checking for missing pieces');
});

test('a passed validation shows the coverage of what it sent', () => {
  const result = { deploy: {}, destroy: {}, tests: { tests: [], reason: '' }, blocking: [], warnings: [], deployed: false, checkOnly: true, outcome: { success: true, coverage: [{ name: 'Foo', covered: 9, total: 10 }] } };
  const run = statusNodes({ configured: true, orgSource: 'sf', entries: [], now, lastRun: { action: 'deploy', at: now.toISOString(), result } }).find((n) => n.id === 'last-run');
  assert.match(run.description, /validated, 90% coverage/);
  assert.equal(run.children.at(-1).description, '90% covered (9 of 10 lines)');
  assert.equal(run.expanded, true);
});
