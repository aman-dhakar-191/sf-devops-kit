import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ActivityLog, backup, check, deploy, lastBackup, newestRelease, saveBackupSelection } from '../lib/index.js';
import { FakeOrg, classFiles, commit, makeProject, sh, writeClass } from './helpers.js';

const body = (name, n) => `public class ${name} {\n  public Integer a() { return ${n}; }\n}`;
const cls = (root, name) => path.join(root, `force-app/main/default/classes/${name}.cls`);
const read = (root, name) => readFileSync(cls(root, name), 'utf8');

/** A project and an org that hold the same two classes. */
function setup() {
  const root = makeProject();
  const org = new FakeOrg();
  for (const name of ['Foo', 'Bar']) {
    writeClass(root, name, body(name, 1));
    org.put(`ApexClass:${name}`, classFiles(name, body(name, 1)));
  }
  commit(root, 'first');
  let minute = 0;
  const ctx = { root, org, orgLabel: 'uat', now: () => new Date(org.clock + ++minute * 1000) };
  const orgHas = (name, n) => org.put(`ApexClass:${name}`, classFiles(name, body(name, n)));
  return { root, org, ctx, orgHas };
}

const all = { metadata: ['ApexClass:*'] };

test('a backup keeps a dated copy and leaves matching files alone', async () => {
  const { root, ctx, org } = setup();
  const r = await backup(ctx, all);
  assert.deepEqual(r.components, ['ApexClass:Bar', 'ApexClass:Foo']);
  assert.deepEqual([r.updated, r.added, r.kept, r.missing], [[], [], [], []]);
  assert.equal(r.unchanged, 4);
  assert.equal(readFileSync(path.join(root, r.dir, 'source/main/default/classes/Foo.cls'), 'utf8'), body('Foo', 1));
  assert.equal(sh(root, 'status', '--porcelain', 'force-app'), '');
  assert.doesNotMatch(sh(root, 'status', '--porcelain', '--untracked-files=all'), /backups|synced/, 'copies stay out of git');
  assert.equal(new ActivityLog(root).read().at(-1).action, 'backup');
  assert.equal(lastBackup(root).at, r.at);
  assert.equal(org.deploys.length, 0);
});

test('an org change reaches a file you have not changed, again and again before you commit', async () => {
  const { root, ctx, orgHas } = setup();
  await backup(ctx, all);
  orgHas('Foo', 2);
  const r = await backup(ctx, all);
  assert.deepEqual(r.updated, ['force-app/main/default/classes/Foo.cls']);
  assert.equal(read(root, 'Foo'), body('Foo', 2));
  orgHas('Foo', 3);
  const again = await backup(ctx, all);
  assert.deepEqual(again.updated, ['force-app/main/default/classes/Foo.cls'], 'noctan wrote the uncommitted text itself');
  assert.equal(read(root, 'Foo'), body('Foo', 3));
});

test('your own changes are never replaced, committed or not', async () => {
  const { root, ctx, orgHas } = setup();
  await backup(ctx, all);
  writeClass(root, 'Foo', body('Foo', 10));
  writeClass(root, 'Bar', body('Bar', 10));
  sh(root, 'add', cls(root, 'Bar'));
  sh(root, 'commit', '-q', '-m', 'mine');
  orgHas('Foo', 2);
  orgHas('Bar', 2);
  const r = await backup(ctx, all);
  assert.deepEqual(r.updated, []);
  assert.equal(read(root, 'Foo'), body('Foo', 10));
  assert.equal(read(root, 'Bar'), body('Bar', 10));
  assert.deepEqual(r.kept.map((k) => k.key).sort(), ['ApexClass:Bar', 'ApexClass:Foo']);
  const foo = r.kept.find((k) => k.key === 'ApexClass:Foo');
  assert.equal(readFileSync(path.join(root, foo.orgCopy), 'utf8'), body('Foo', 2));
});

test('a change you committed and rolled back is still yours', async () => {
  const { root, ctx, orgHas } = setup();
  await backup(ctx, all);
  writeClass(root, 'Foo', body('Foo', 10));
  commit(root, 'try');
  writeClass(root, 'Foo', body('Foo', 1));
  commit(root, 'roll back');
  orgHas('Foo', 2);
  const r = await backup(ctx, all);
  assert.equal(read(root, 'Foo'), body('Foo', 1));
  assert.match(r.kept[0].reason, /committed changes/);
});

test('the first backup replaces nothing it has never seen match', async () => {
  const { root, ctx, orgHas } = setup();
  orgHas('Foo', 2);
  const r = await backup(ctx, all);
  assert.equal(read(root, 'Foo'), body('Foo', 1));
  assert.match(r.kept[0].reason, /hasn't seen them match/);
});

test('after a noctan deploy, a later org change reaches your file', async () => {
  const { root, ctx, orgHas } = setup();
  await deploy(ctx);
  orgHas('Foo', 2);
  const r = await backup(ctx, all);
  assert.deepEqual(r.updated, ['force-app/main/default/classes/Foo.cls'], JSON.stringify(r.kept));
  assert.equal(read(root, 'Foo'), body('Foo', 2));
});

test('a change left alone still blocks a deploy over it', async () => {
  const { root, ctx, orgHas } = setup();
  await deploy(ctx);
  writeClass(root, 'Foo', body('Foo', 10));
  commit(root, 'mine');
  orgHas('Foo', 2);
  await backup(ctx, all);
  const c = await check(ctx);
  assert.equal(c.blocking[0]?.kind, 'overwrite');
});

test('new components are added, deleted ones are not brought back, unsaved files are left', async () => {
  const { root, ctx, orgHas } = setup();
  await backup(ctx, all);
  orgHas('New', 1);
  rmSync(cls(root, 'Bar'));
  rmSync(`${cls(root, 'Bar')}-meta.xml`);
  orgHas('Foo', 2);
  const r = await backup(ctx, { ...all, protect: [cls(root, 'Foo')] });
  assert.deepEqual(r.added, ['force-app/main/default/classes/New.cls', 'force-app/main/default/classes/New.cls-meta.xml']);
  assert.equal(read(root, 'New'), body('New', 1));
  assert.ok(!existsSync(cls(root, 'Bar')));
  assert.equal(read(root, 'Foo'), body('Foo', 1));
  assert.ok(r.kept.some((k) => /deleted or moved/.test(k.reason)));
  assert.ok(r.kept.some((k) => /unsaved/.test(k.reason)));
});

test('a copy-only run changes no source; the saved choice is used; old copies are pruned', async () => {
  const { root, ctx, orgHas } = setup();
  saveBackupSelection(root, ['ApexClass', 'ApexClass:Nope']);
  const first = await backup(ctx);
  assert.deepEqual(first.missing, ['ApexClass:Nope']);
  orgHas('Foo', 2);
  const copy = await backup(ctx, { updateLocal: false, keep: 1 });
  assert.equal(read(root, 'Foo'), body('Foo', 1));
  assert.equal(copy.kept[0].key, 'ApexClass:Foo');
  assert.ok(!existsSync(path.join(root, first.dir)));
  assert.ok(existsSync(path.join(root, copy.dir)));
  const later = await backup(ctx);
  assert.deepEqual(later.updated, ['force-app/main/default/classes/Foo.cls'], 'a copy-only run must not count the change as taken');
});

test('nothing chosen is an error', async () => {
  const { ctx } = setup();
  await assert.rejects(backup(ctx), /Nothing is chosen/);
});

test('the newest noctan release wins; drafts and the Action releases do not count', () => {
  const asset = (name) => ({ name, browser_download_url: `https://example.test/${name}` });
  const r = newestRelease([
    { tag_name: 'v1.0.1', assets: [] },
    { tag_name: 'noctan-v0.9.0', draft: true, assets: [] },
    { tag_name: 'noctan-v0.2.0', assets: [asset('noctan-sf-plugin-0.2.0.tgz'), asset('noctan-vscode-0.2.0.vsix')] },
    { tag_name: 'noctan-v0.10.0', assets: [asset('noctan-sf-plugin-0.10.0.tgz')] },
  ]);
  assert.equal(r.version, '0.10.0');
  assert.equal(r.plugin, 'https://example.test/noctan-sf-plugin-0.10.0.tgz');
  assert.equal(r.vsix, undefined);
});
