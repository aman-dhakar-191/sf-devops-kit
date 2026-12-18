import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ActivityLog,
  apexReferences,
  computeDelta,
  dirtyPaths,
  headCommit,
  loadConfig,
  lwcReferences,
  manifestXml,
  mapFromKeys,
  parseManifest,
  parseSince,
  sameText,
  shortDiff,
  snapshotWorkingTree,
  sourceFingerprint,
  xmlReferences,
  selectTests,
} from '../lib/index.js';
import { commit, makeProject, sh, writeClass } from './helpers.js';

test('manifest round trip', () => {
  const map = { ApexClass: ['Foo', 'Bar'], CustomField: ['Account.Region__c'] };
  const back = parseManifest(manifestXml(map, '62.0'));
  assert.deepEqual(back, { ApexClass: ['Bar', 'Foo'], CustomField: ['Account.Region__c'] });
});

test('mapFromKeys groups and sorts', () => {
  assert.deepEqual(mapFromKeys(['ApexClass:B', 'ApexClass:A', 'Flow:X', 'ApexClass:A']), { ApexClass: ['A', 'B'], Flow: ['X'] });
});

test('config defaults, values and errors', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'noctan-cfg-'));
  assert.equal(loadConfig(root).overwriteGuard, 'block');
  assert.equal(loadConfig(root).missingPieces, 'warn');
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'default-org: uat\nproduction-orgs: [prod]\nmissing-pieces: block\nskip-types: [Profile]\n');
  const c = loadConfig(root);
  assert.equal(c.defaultOrg, 'uat');
  assert.deepEqual(c.productionOrgs, ['prod']);
  assert.equal(c.missingPieces, 'block');
  assert.deepEqual(c.skipTypes, ['Profile']);
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'overwrite-guard: maybe\n');
  assert.throws(() => loadConfig(root), /overwrite-guard must be block, warn, off/);
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'colour: blue\n');
  assert.throws(() => loadConfig(root), /unknown setting "colour"/);
});

test('activity log chains lines and spots edits', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'noctan-log-'));
  const log = new ActivityLog(root);
  log.append({ action: 'deploy', at: '2026-12-17T10:00:00Z', orgId: '00D1', status: 'Succeeded', to: 'aaa' });
  log.append({ action: 'deploy', at: '2026-12-17T11:00:00Z', orgId: '00D1', status: 'Succeeded', to: 'bbb', checkOnly: true });
  log.append({ action: 'check', at: '2026-12-17T12:00:00Z', orgId: '00D1', status: 'Clean' });
  assert.deepEqual(log.verify(), { ok: true, entries: 3 });
  assert.equal(log.lastSuccessfulDeploy('00D1').to, 'aaa', 'a validation is not a deploy');
  const lines = readFileSync(log.file, 'utf8').split('\n');
  lines[0] = lines[0].replace('aaa', 'zzz');
  writeFileSync(log.file, lines.join('\n'));
  const res = log.verify();
  assert.equal(res.ok, false);
  assert.equal(res.brokenAt, 2);
  const removed = readFileSync(log.file, 'utf8').split('\n').filter(Boolean);
  removed.splice(1, 1);
  writeFileSync(log.file, removed.join('\n') + '\n');
  assert.equal(log.verify().ok, false);
});

test('parseSince', () => {
  const now = new Date('2026-12-17T00:00:00Z');
  assert.equal(parseSince('7d', now), '2026-12-10T00:00:00.000Z');
  assert.equal(parseSince('2026-12-01', now), '2026-12-01T00:00:00.000Z');
  assert.throws(() => parseSince('soon', now));
});

test('sameText and shortDiff', () => {
  assert.ok(sameText('a  \r\nb\n', 'a\nb'));
  assert.ok(!sameText('a\nb', 'a\nc'));
  const d = shortDiff('a\nb\nc', 'a\nB\nc', 'mine', 'org');
  assert.match(d, /-\s+2 b/);
  assert.match(d, /\+\s+2 B/);
});

test('apexReferences finds fields, objects and local classes', () => {
  const src = `public class AccountService {
    // Account.Ignored__c in a comment
    public void run(Account acc) {
      String s = 'Account.InString__c';
      acc.Region__c = 'EU';
      List<Invoice__c> inv = [SELECT Id, Amount__c FROM Invoice__c WHERE Paid__c = true];
      Helper.go();
      Contact c = new Contact(Score__c = 3);
    }
  }`;
  const refs = apexReferences(src, new Set(['helper', 'accountservice']), 'AccountService').map((r) => r.key);
  assert.ok(refs.includes('CustomField:Account.Region__c'));
  assert.ok(refs.includes('CustomField:Invoice__c.Amount__c'));
  assert.ok(refs.includes('CustomField:Invoice__c.Paid__c'));
  assert.ok(refs.includes('CustomObject:Invoice__c'));
  assert.ok(refs.includes('CustomField:Contact.Score__c'));
  assert.ok(refs.includes('ApexClass:Helper'));
  assert.ok(!refs.some((r) => r.includes('Ignored') || r.includes('InString')));
  assert.ok(!refs.includes('ApexClass:AccountService'));
  const line = apexReferences(src, new Set(), 'AccountService').find((r) => r.key === 'CustomField:Account.Region__c').line;
  assert.equal(line, 5);
});

test('lwcReferences reads imports and child tags', () => {
  const refs = lwcReferences(
    [
      { name: 'a/b.js', text: "import REGION from '@salesforce/schema/Account.Region__c';\nimport go from '@salesforce/apex/AccountService.go';\nimport l from '@salesforce/label/c.Greeting';\nimport x from 'c/utils';" },
      { name: 'a/b.html', text: '<template><c-region-picker></c-region-picker></template>' },
    ],
    'b',
  ).map((r) => r.key);
  assert.deepEqual(refs.sort(), [
    'ApexClass:AccountService',
    'CustomField:Account.Region__c',
    'CustomLabel:Greeting',
    'LightningComponentBundle:regionPicker',
    'LightningComponentBundle:utils',
  ]);
});

test('xmlReferences for flows, layouts and permission sets', () => {
  const flow = `<Flow><recordLookups><object>Account</object><queriedFields>Region__c</queriedFields></recordLookups>
    <actionCalls><actionName>Notifier</actionName><actionType>apex</actionType></actionCalls></Flow>`;
  assert.deepEqual(xmlReferences('Flow', 'MyFlow', flow).map((r) => r.key).sort(), ['ApexClass:Notifier', 'CustomField:Account.Region__c']);
  const layout = '<Layout><layoutItems><field>Region__c</field></layoutItems><layoutItems><field>Name</field></layoutItems></Layout>';
  assert.deepEqual(xmlReferences('Layout', 'Account-Account Layout', layout).map((r) => r.key), ['CustomField:Account.Region__c']);
  const ps = '<PermissionSet><fieldPermissions><field>Invoice__c.Amount__c</field></fieldPermissions><classAccesses><apexClass>Svc</apexClass></classAccesses></PermissionSet>';
  assert.deepEqual(xmlReferences('PermissionSet', 'Sales', ps).map((r) => r.key).sort(), ['ApexClass:Svc', 'CustomField:Invoice__c.Amount__c', 'CustomObject:Invoice__c']);
});

test('delta via sfdx-git-delta: changed, added and deleted classes', async () => {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {}');
  writeClass(root, 'Baz', 'public class Baz {}');
  const a = commit(root, 'one');
  writeClass(root, 'Foo', 'public class Foo { void x() {} }');
  writeClass(root, 'Bar', 'public class Bar {}');
  sh(root, 'rm', '-q', 'force-app/main/default/classes/Baz.cls', 'force-app/main/default/classes/Baz.cls-meta.xml');
  const b = commit(root, 'two');
  const d = await computeDelta({ root, dirs: ['force-app'], from: a, to: b, workDir: path.join(root, '.tmp-delta') });
  assert.deepEqual(d.deploy, { ApexClass: ['Bar', 'Foo'] });
  assert.deepEqual(d.destroy, { ApexClass: ['Baz'] });
  assert.equal(d.full, false);
  const full = await computeDelta({ root, dirs: ['force-app'], to: b, workDir: path.join(root, '.tmp-delta') });
  assert.equal(full.full, true);
});

test('snapshot of uncommitted work leaves HEAD and the index alone', () => {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {}');
  const head = commit(root, 'one');
  writeClass(root, 'Foo', 'public class Foo { /* edit */ }');
  writeClass(root, 'New1', 'public class New1 {}');
  assert.equal(dirtyPaths(root, ['force-app']).length, 3);
  const snap = snapshotWorkingTree(root, 'snap');
  assert.equal(headCommit(root), head);
  assert.equal(sh(root, 'diff', '--cached', '--name-only'), '');
  assert.match(sh(root, 'show', `${snap}:force-app/main/default/classes/Foo.cls`), /edit/);
  assert.ok(sh(root, 'show', `${snap}:force-app/main/default/classes/New1.cls`));
  assert.equal(sh(root, 'rev-parse', `${snap}^`), head);
});

test('source fingerprint ignores files outside the source', () => {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {}');
  const a = commit(root, 'one');
  writeFileSync(path.join(root, 'README.md'), 'docs');
  const b = commit(root, 'docs');
  assert.equal(sourceFingerprint(root, a, ['force-app']), sourceFingerprint(root, b, ['force-app']));
  writeClass(root, 'Foo', 'public class Foo { }');
  const c = commit(root, 'code');
  assert.notEqual(sourceFingerprint(root, b, ['force-app']), sourceFingerprint(root, c, ['force-app']));
});

test('ported smart test selection still picks by naming', () => {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {}');
  writeClass(root, 'FooTest', '@isTest private class FooTest { @isTest static void t() { new Foo(); } }');
  const r = selectTests({ changed: { ApexClass: ['Foo'] }, dirs: [path.join(root, 'force-app')] });
  assert.equal(r.testLevel, 'RunSpecifiedTests');
  assert.deepEqual(r.tests, ['FooTest']);
});
