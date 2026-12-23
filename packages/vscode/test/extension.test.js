// The extension end to end in node: a stub vscode API, a real project in git, and the core's fake org.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { activate } from '../lib/extension.js';
import { COMMANDS, CORE_COMMANDS } from '../lib/commands.js';
import { FakeOrg, classFiles, commit, makeProject, writeClass } from '../../core/test/helpers.js';
import { makeVscode } from './vscode-stub.js';

const pkg = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf8'));

function project() {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 1; }\n}');
  writeClass(root, 'FooTest', '@isTest private class FooTest { @isTest static void t() { new Foo().a(); } }');
  commit(root, 'first');
  const org = new FakeOrg();
  org.clock = Date.now();
  return { root, org };
}

async function start(root, org, answers, settings) {
  const stub = makeVscode({ folder: root, answers, settings });
  const api = await activate(stub.context, stub.vscode, {
    connect: async () => org,
    listOrgs: async () => [{ username: 'priya@example.com', alias: 'uat' }],
  });
  return { ...stub, api, run: (id, ...args) => stub.vscode.commands.executeCommand(id, ...args) };
}

const fooPath = (root) => path.join(root, 'force-app/main/default/classes/Foo.cls');

test('package.json contributes exactly the commands the extension registers', async () => {
  const contributed = pkg.contributes.commands.map((c) => c.command).sort();
  assert.deepEqual(contributed, [...COMMANDS].sort());
  for (const id of CORE_COMMANDS) assert.ok(contributed.includes(id), id);
  assert.deepEqual(pkg.contributes.views.noctan.map((v) => v.id), ['noctan.status', 'noctan.activity']);
  assert.deepEqual(pkg.activationEvents, ['workspaceContains:sfdx-project.json']);
  for (const menu of Object.values(pkg.contributes.menus)) for (const m of menu) assert.ok(contributed.includes(m.command), m.command);

  const { root, org } = project();
  const s = await start(root, org);
  assert.deepEqual([...s.commands.keys()].sort(), [...COMMANDS].sort());
  assert.deepEqual(Object.keys(s.vscode.trees).sort(), ['noctan.activity', 'noctan.status']);
});

test('outside a Salesforce project it stays quiet and says why', async () => {
  const stub = makeVscode({ folder: undefined });
  const api = await activate(stub.context, stub.vscode, { connect: async () => new FakeOrg() });
  assert.equal(api.runner, undefined);
  await stub.vscode.commands.executeCommand('noctan.check');
  assert.ok(stub.executed.some((e) => e.id === 'setContext' && e.args[0] === 'noctan.project' && e.args[1] === false));
  assert.match(stub.shown.at(-1).message, /sfdx-project.json/);
});

test('set up, check, deploy, a blocked deploy, retrieve, outside changes and the log', async () => {
  const { root, org } = project();
  const s = await start(root, org, {
    quickPick: [(_t, items) => items.filter((i) => i.org === 'uat')],
    input: ['prod'],
    info: [undefined, undefined, 'Deploy', undefined],
  });

  // Not set up yet: the status view is empty, so the welcome text shows.
  assert.deepEqual(s.api.status(), []);
  await s.run('noctan.init');
  assert.ok(s.api.runner.isConfigured());
  assert.match(readFileSync(path.join(root, '.sf-devops-kit.yml'), 'utf8'), /default-org: uat/);
  assert.ok(s.executed.some((e) => e.id === 'setContext' && e.args[0] === 'noctan.configured' && e.args[1] === true));

  // A check with no earlier deploy: clean, the whole source.
  const r = await s.run('noctan.check');
  assert.equal(r.blocking.length, 0);
  assert.equal(r.full, true);
  assert.equal(s.diagnostics.size, 0);

  // Deploy: checks, asks, deploys.
  const d = await s.run('noctan.deploy');
  assert.equal(d.deployed, true, JSON.stringify(d.blocking));
  assert.equal(org.deploys.length, 1);
  const ask = s.shown.find((m) => m.modal && /^Deploy 2 component/.test(m.message));
  assert.ok(ask, 'asked before deploying');
  assert.match(ask.message, /to uat\?/);
  assert.match(s.api.status().find((n) => n.id === 'last-deploy').description, /2 components/);

  // A teammate changes Foo in the org; you change it locally too.
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {\n  public Integer a() { return 2; }\n}'));
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 3; }\n}');
  commit(root, 'my change');
  s.shown.length = 0;
  const blocked = await s.run('noctan.deploy');
  assert.equal(org.deploys.length, 1, 'nothing deployed');
  assert.equal(blocked.blocking[0].kind, 'overwrite');
  assert.match(s.shown.find((m) => m.kind === 'error').message, /nothing deployed/);
  const problems = s.diagnostics.get(fooPath(root));
  assert.ok(problems?.length, 'problem placed on Foo.cls');
  assert.match(problems[0].message, /Overwrite: Foo \(ApexClass\)/);
  const lastRun = s.api.status().find((n) => n.id === 'last-run');
  assert.match(lastRun.description, /blocked/);
  assert.equal(lastRun.children[0].command.command, 'vscode.open');

  // Retrieve the org's copy from the explorer.
  const got = await s.run('noctan.retrieve', s.vscode.Uri.file(fooPath(root)));
  assert.deepEqual(got.retrieved, ['ApexClass:Foo']);
  assert.match(readFileSync(fooPath(root), 'utf8'), /return 2/);
  // noctan's own retrieve doesn't count as an outside change.
  s.watchers[0].change.fire(s.vscode.Uri.file(fooPath(root)));
  assert.deepEqual(s.api.detector.flush(), []);

  // A retrieve done outside the tool (SFDX: Retrieve Source) writes FooTest.
  writeFileSync(path.join(root, 'force-app/main/default/classes/FooTest.cls'), '@isTest private class FooTest { @isTest static void t() { new Foo().a(); System.assert(true); } }');
  await new Promise((res) => setTimeout(res, 3100)); // past the quiet time after the retrieve
  s.shown.length = 0;
  s.watchers[0].change.fire(s.vscode.Uri.file(path.join(root, 'force-app/main/default/classes/FooTest.cls')));
  const flushed = s.api.detector.flush();
  assert.equal(flushed.length, 1);
  await new Promise((res) => setImmediate(res));
  const offer = s.shown.find((m) => m.kind === 'info' && /changed on disk outside the editor/.test(m.message));
  assert.ok(offer, 'offered to record the outside change');
  assert.deepEqual(offer.items, ['Record', 'Not Now', "Don't Ask Again"]);
  assert.deepEqual(s.api.status().find((n) => n.id === 'outside').command.arguments, [{ keys: ['ApexClass:FooTest'] }]);

  // Record it through the sidebar node.
  const b = await s.run('noctan.baseline', { keys: ['ApexClass:FooTest'] });
  assert.equal(b.recorded, 1);
  assert.equal(s.api.status().find((n) => n.id === 'outside'), undefined);

  // The log: every command is there, newest first in the view.
  const log = await s.run('noctan.log');
  const actions = log.entries.map((e) => e.action);
  for (const a of ['init', 'check', 'deploy', 'retrieve', 'baseline']) assert.ok(actions.includes(a), a);
  assert.equal(log.chain.ok, true);
  const labels = s.api.activity().map((n) => n.label);
  assert.match(labels[0], /Read uat for outside changes|Baseline of uat/);
  assert.ok(labels.includes('Retrieved from uat'));
  assert.ok(labels.includes('Check on uat: blocked'));
});

test('a save in the editor is not an outside change', async () => {
  const { root, org } = project();
  const s = await start(root, org, { quickPick: [() => []], input: [''] });
  await s.run('noctan.init');
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 9; }\n}');
  for (const fn of s.saveListeners) fn({ uri: s.vscode.Uri.file(fooPath(root)) });
  s.watchers[0].change.fire(s.vscode.Uri.file(fooPath(root)));
  assert.deepEqual(s.api.detector.flush(), []);
});

test('retrieve warns before replacing uncommitted work, and stops on no', async () => {
  const { root, org } = project();
  const s = await start(root, org, { quickPick: [() => []], input: [''], warning: [undefined] });
  await s.run('noctan.init');
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {}'));
  writeClass(root, 'Foo', 'public class Foo {\n  // not committed\n}');
  const r = await s.run('noctan.retrieve', { keys: ['ApexClass:Foo'] });
  assert.equal(r, undefined);
  assert.match(s.shown.find((m) => m.modal).message, /uncommitted changes/);
  assert.match(readFileSync(fooPath(root), 'utf8'), /not committed/);
});

test('deploy over a teammate’s change only after a second, explicit yes', async () => {
  const { root, org } = project();
  const s = await start(root, org, {
    quickPick: [(_t, items) => items.filter((i) => i.org === 'uat')],
    input: [''],
    info: [undefined, 'Deploy', undefined, 'Deploy', undefined],
    error: ['Deploy Over Them...'],
    warning: ['Deploy Over Them'],
  });
  await s.run('noctan.init');
  await s.run('noctan.deploy');
  assert.equal(org.deploys.length, 1);
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {\n  public Integer a() { return 2; }\n}'));
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 3; }\n}');
  commit(root, 'mine');
  const d = await s.run('noctan.deploy');
  assert.equal(d.deployed, true);
  assert.equal(org.deploys.length, 2);
  assert.deepEqual(d.overrides, ['allow-overwrite ApexClass:Foo']);
  assert.ok(s.shown.some((m) => m.modal && m.kind === 'warning' && /Deploy over the org's newer copy of ApexClass:Foo/.test(m.message)));
});

test('the org picker stores the choice for this workspace', async () => {
  const { root, org } = project();
  const s = await start(root, org, { quickPick: [(_t, items) => items.find((i) => i.org === 'uat')] });
  assert.equal(s.api.runner.target().source, 'sf');
  await s.run('noctan.selectOrg');
  assert.deepEqual(s.api.runner.target(), { org: 'uat', source: 'picked' });
});

test('a running deploy shows live status, and a failed one puts its errors on the files', async () => {
  const { root, org } = project();
  const s = await start(root, org, { quickPick: [() => []], input: [''], info: [undefined, 'Deploy'] });
  await s.run('noctan.init');
  const failures = [
    { kind: 'component', type: 'ApexClass', name: 'Foo', fileName: 'classes/Foo.cls', line: 2, column: 3, message: 'Missing ;' },
    { kind: 'test', type: 'ApexClass', name: 'FooTest', method: 't', stackTrace: 'Class.Foo.a: line 2, column 10', message: 'boom' },
    { kind: 'coverage', message: 'Average test coverage is 65%, at least 75% is required.' },
  ];
  let during;
  org.onDeploy = async (req) => {
    req.onProgress({ jobId: '0Af1', status: 'InProgress', componentsDeployed: 1, componentsTotal: 2, componentErrors: 1, testsCompleted: 0, testsTotal: 1, testErrors: 1, failures: failures.slice(0, 2) });
    during = s.api.status().find((n) => n.id === 'running:0Af1');
    return { jobId: '0Af1', status: 'Failed', success: false, errors: ['ApexClass Foo line 2: Missing ;'], testFailures: ['FooTest.t: boom'], failures };
  };
  const d = await s.run('noctan.deploy');
  assert.equal(d.outcome.success, false);

  assert.equal(during.description, 'InProgress');
  assert.equal(during.children.find((n) => n.id === 'live:components').description, '1 of 2 deployed, 1 error');
  assert.equal(during.children.find((n) => n.id === 'live:tests').description, '0 passed, 1 failed, of 1');
  assert.ok(during.children.some((n) => n.label === 'Test failed: FooTest.t'));
  assert.ok(s.reports.includes('Components: 1 of 2 deployed, 1 error. Tests: 0 passed, 1 failed, of 1'), s.reports.join(' | '));
  assert.equal(s.api.status().find((n) => n.id.startsWith('running')), undefined);

  const problems = s.diagnostics.get(fooPath(root)).filter((p) => p.code.startsWith('deploy-'));
  assert.deepEqual(problems.map((p) => [p.code, p.range.start.line, p.range.start.character]), [['deploy-component', 1, 2], ['deploy-test', 1, 9]]);
  const lastRun = s.api.status().find((n) => n.id === 'last-run');
  assert.match(lastRun.description, /deploy failed/);
  assert.ok(lastRun.children.some((n) => n.label === 'Coverage: the org'));
  assert.match(s.shown.find((m) => m.kind === 'error').message, /1 component error, 1 failed test, not enough test coverage/);
});

test('choose, back up, keep your change, and the schedule and before-deploy triggers', async () => {
  const { root, org } = project();
  for (const name of ['Foo', 'FooTest']) org.put(`ApexClass:${name}`, classFiles(name, readFileSync(path.join(root, `force-app/main/default/classes/${name}.cls`), 'utf8')));
  let clock = Date.now();
  const stub = makeVscode({ folder: root, settings: { 'backup.everyMinutes': 60 } });
  stub.vscode.window.showQuickPick = async (items) => items.filter((i) => i.label === 'ApexClass:*');
  stub.vscode.window.showInputBox = async () => '';
  const api = await activate(stub.context, stub.vscode, { connect: async () => org, listOrgs: async () => [], now: () => new Date(clock) });
  const run = (id, ...args) => stub.vscode.commands.executeCommand(id, ...args);

  assert.deepEqual(await run('noctan.chooseBackup'), ['ApexClass:*']);
  const first = await run('noctan.backup');
  assert.deepEqual(first.components, ['ApexClass:Foo', 'ApexClass:FooTest']);

  // Not due yet, then due after an hour: the org's change reaches the file.
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo { /* org */ }'));
  await api.tick();
  assert.doesNotMatch(readFileSync(fooPath(root), 'utf8'), /org/);
  clock += 61 * 60000;
  await api.tick();
  assert.match(readFileSync(fooPath(root), 'utf8'), /org/);

  writeFileSync(fooPath(root), 'public class Foo { /* mine */ }');
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo { /* org again */ }'));
  const kept = await run('noctan.backup');
  assert.equal(kept.kept[0].key, 'ApexClass:Foo');
  assert.match(readFileSync(fooPath(root), 'utf8'), /mine/);
});

test('package.json has the backup settings the extension reads', () => {
  const props = pkg.contributes.configuration.properties;
  for (const key of ['everyMinutes', 'dailyAt', 'onOpen', 'beforeDeploy', 'updateLocal']) assert.ok(props[`noctan.backup.${key}`], key);
});

test('clicking an Activity item opens that run', async () => {
  const { root, org } = project();
  const s = await start(root, org, {}, { confirmDeploy: false });
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'default-org: uat\n');
  commit(root, 'config');
  await s.run('noctan.deploy');
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo { /* org */ }'));
  await s.run('noctan.log');

  const nodes = s.api.activity();
  const deployed = nodes.find((n) => n.label.startsWith('Deployed to'));
  assert.equal(deployed.command.command, 'noctan.showRun');
  const text = await s.run(deployed.command.command, ...deployed.command.arguments);
  assert.match(text, /# Deployed to uat/);
  assert.match(text, /\*\*Job ID:\*\* 0Af/);
  assert.match(text, /## Deployed \(2\)/);
  assert.match(text, /ApexClass:Foo/);
  const shown = s.executed.find((e) => e.id === 'markdown.showPreview');
  assert.equal(s.vscode.contentProviders['noctan-run'].provideTextDocumentContent(shown.args[0]), text);
});

test('a backup run shows its report', async () => {
  const { root, org } = project();
  org.put('ApexClass:Foo', classFiles('Foo', readFileSync(fooPath(root), 'utf8')));
  const s = await start(root, org);
  s.api.runner.saveBackupSelection(['ApexClass:*']);
  await s.run('noctan.backup');
  const node = s.api.activity().find((n) => n.label.startsWith('Backed up'));
  const text = await s.run(node.command.command, ...node.command.arguments);
  assert.match(text, /## Backup report/);
  assert.match(text, /Files already the same:\*\* 2/);
});

test('the Status view shows the extension version', async () => {
  const { root, org } = project();
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'default-org: uat\n');
  const s = await start(root, org);
  assert.equal(s.api.status().find((n) => n.id === 'version').description, `version ${pkg.version}`);
});
