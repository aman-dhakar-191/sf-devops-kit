import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Config } from '@oclif/core';
import { connectOrg } from '../lib/shared.js';
import { updater } from '../lib/updater.js';
import { FakeOrg, classFiles, commit, makeProject, writeClass } from '../../core/test/helpers.js';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let config;
let org;

test.before(async () => {
  config = await Config.load(pluginRoot);
  connectOrg.factory = async () => org;
});

async function run(id, argv) {
  const out = [];
  process.exitCode = undefined;
  let result;
  let error;
  const Cmd = await config.findCommand(id).load();
  const origLog = Cmd.prototype.log;
  Cmd.prototype.log = function (msg = '') {
    out.push(String(msg));
  };
  try {
    result = await Cmd.run(argv, config);
  } catch (e) {
    error = e;
  } finally {
    Cmd.prototype.log = origLog;
  }
  const code = process.exitCode;
  process.exitCode = undefined;
  return { result, error, code, out: out.join('\n') };
}

function project() {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 1; }\n}');
  writeClass(root, 'FooTest', '@isTest private class FooTest { @isTest static void t() { new Foo().a(); } }');
  commit(root, 'first');
  process.chdir(root);
  org = new FakeOrg();
  org.clock = Date.now();
  return root;
}

test('the commands load under the noctan topic', () => {
  const ids = config.commands.map((c) => c.id).sort();
  assert.deepEqual(ids, ['noctan:backup', 'noctan:baseline', 'noctan:check', 'noctan:deploy', 'noctan:init', 'noctan:log', 'noctan:retrieve', 'noctan:update']);
  assert.ok(config.topics.find((t) => t.name === 'noctan'));
});

test('init, deploy, a blocked check, retrieve and log, end to end', async () => {
  const root = project();
  const i = await run('noctan:init', ['-o', 'uat', '--production-org', 'prod']);
  assert.equal(i.error, undefined, i.error?.stack);
  assert.match(readFileSync(path.join(root, '.sf-devops-kit.yml'), 'utf8'), /default-org: uat/);
  commit(root, 'setup');

  const d = await run('noctan:deploy', []);
  assert.equal(d.error, undefined, d.error?.stack);
  assert.equal(d.code, undefined);
  assert.equal(d.result.deployed, true);
  assert.match(d.out, /Deployed \(job/);

  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 2; }\n}');
  commit(root, 'mine');
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {\n  public Integer a() { return 3; }\n}'));
  const c = await run('noctan:check', ['-o', 'uat']);
  assert.equal(c.code, 1);
  assert.match(c.out, /✗ Overwrite: Foo \(ApexClass\)/);
  assert.equal(c.result.blocking[0].key, 'ApexClass:Foo');

  const blocked = await run('noctan:deploy', ['-o', 'uat']);
  assert.equal(blocked.code, 1);
  assert.equal(blocked.result.deployed, false);

  const r = await run('noctan:retrieve', ['-o', 'uat', '-m', 'ApexClass:Foo']);
  assert.equal(r.error, undefined, r.error?.stack);
  assert.match(readFileSync(path.join(root, 'force-app/main/default/classes/Foo.cls'), 'utf8'), /return 3/);

  const l = await run('noctan:log', []);
  assert.match(l.out, /deploy\s+uat\s+Succeeded/);
  assert.match(l.out, /seen\s+uat\s+ApexClass:Foo changed by Ravi Kumar/);
  assert.match(l.out, /retrieve/);
});

test('tool errors exit 2 with a plain message', async () => {
  project();
  const r = await run('noctan:check', ['--from', 'no-such-commit']);
  assert.ok(r.error);
  assert.equal(r.error.exitCode, 2);
  assert.match(r.error.message, /no-such-commit/);
});

test('a connection failure names the org', async () => {
  project();
  const saved = connectOrg.factory;
  connectOrg.factory = async () => {
    throw new Error('No authorization information found for nope.');
  };
  try {
    const r = await run('noctan:check', ['-o', 'nope']);
    assert.equal(r.error.exitCode, 2);
    assert.match(r.error.message, /Could not connect to org 'nope'/);
  } finally {
    connectOrg.factory = saved;
  }
});

test('backup saves the choice and reports what it did', async () => {
  const root = project();
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {\n  public Integer a() { return 1; }\n}'));
  const b = await run('noctan:backup', ['-o', 'uat', '-m', 'ApexClass:*', '--save']);
  assert.equal(b.error, undefined, b.error?.stack);
  assert.match(b.out, /Backed up 1 component/);
  assert.match(readFileSync(path.join(root, '.sf-devops-kit/backup.json'), 'utf8'), /ApexClass:\*/);
  const again = await run('noctan:backup', ['-o', 'uat']);
  assert.equal(again.result.components.length, 1);
});

test('update installs the newest noctan release, and only when it is newer', async () => {
  const installed = [];
  const release = (v) => async () => ({
    ok: true,
    json: async () => [{ tag_name: `noctan-v${v}`, assets: [{ name: `noctan-sf-plugin-${v}.tgz`, browser_download_url: `https://example.test/${v}.tgz` }] }],
  });
  updater.installPlugin = async (_config, url) => installed.push(url);
  updater.hasExtension = async () => false;

  updater.fetch = release('0.0.1');
  const none = await run('noctan:update', []);
  assert.equal(none.error, undefined, none.error?.stack);
  assert.match(none.out, /You have the newest/);

  updater.fetch = release('99.0.0');
  const only = await run('noctan:update', ['--check']);
  assert.match(only.out, /99\.0\.0 is available/);
  assert.deepEqual(installed, []);
  const done = await run('noctan:update', []);
  assert.equal(done.result.updated, true);
  assert.deepEqual(installed, ['https://example.test/99.0.0.tgz']);

  // With an extension file in the release, a skipped extension says why.
  updater.fetch = async () => ({
    ok: true,
    json: async () => [{ tag_name: 'noctan-v99.0.0', assets: [
      { name: 'noctan-sf-plugin-99.0.0.tgz', browser_download_url: 'https://example.test/99.0.0.tgz' },
      { name: 'noctan-vscode-99.0.0.vsix', browser_download_url: 'https://example.test/99.0.0.vsix' },
    ] }],
  });
  const unlisted = await run('noctan:update', []);
  assert.match(unlisted.out, /extension not updated: the "code" command does not list it/);
  updater.hasExtension = async () => { throw new Error("'code' is not recognized"); };
  const noCode = await run('noctan:update', []);
  assert.match(noCode.out, /extension not updated: 'code' is not recognized/);
  assert.match(noCode.out, /99\.0\.0\.vsix/);
  assert.equal(noCode.result.extensionUpdated, false);
});
