import assert from 'node:assert/strict';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ActivityLog, Baseline, check, deploy, exitCode, formatCheck, init, retrieve, showLog, takeBaseline } from '../lib/index.js';
import { FakeOrg, classFiles, commit, makeProject, sh, writeClass, writeField } from './helpers.js';

const SERVICE = `public class AccountService {
  public void run(Account acc) {
    acc.Region__c = 'EU';
  }
}`;

function setup() {
  const root = makeProject();
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 1; }\n}');
  writeClass(root, 'FooTest', '@isTest private class FooTest { @isTest static void t() { new Foo().a(); } }');
  writeClass(root, 'AccountService', SERVICE);
  writeField(root, 'Account', 'Region__c');
  const first = commit(root, 'first');
  const org = new FakeOrg();
  const ctx = { root, org, orgLabel: 'uat', now: () => new Date(org.clock) };
  return { root, org, ctx, first };
}

test('first deploy sends everything, records the baseline, the log and a tag', async () => {
  const { root, org, ctx, first } = setup();
  const r = await deploy(ctx);
  assert.equal(r.blocking.length, 0, formatCheck(r));
  assert.equal(r.full, true);
  assert.ok(r.deployed);
  assert.deepEqual(r.deploy.ApexClass, ['AccountService', 'Foo', 'FooTest']);
  assert.equal(r.tag, 'noctan/deploy/uat/1');
  assert.equal(sh(root, 'rev-parse', 'noctan/deploy/uat/1^{commit}'), first);
  const log = new ActivityLog(root);
  assert.equal(log.lastSuccessfulDeploy(org.orgId).to, first);
  assert.ok(log.verify().ok);
  const b = Baseline.load(root, org.orgId);
  assert.equal(b.get('ApexClass:Foo').lastModifiedById, '005PRIYA');
  assert.equal(org.deploys.length, 1);
  // AccountService has no test, so the fallback runs.
  assert.equal(org.deploys[0].testLevel, 'RunLocalTests');
  assert.match(r.tests.reason, /No test found for AccountService/);
});

test("a teammate's change in the org blocks the deploy until allowed", async () => {
  const { root, org, ctx } = setup();
  await deploy(ctx);
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 2; }\n}');
  commit(root, 'mine');
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {\n  public Integer a() { return 3; }\n}'));

  const c = await check(ctx);
  assert.deepEqual(c.deploy, { ApexClass: ['Foo'] }, 'delta from the last deploy');
  assert.equal(c.blocking.length, 1);
  assert.equal(c.blocking[0].kind, 'overwrite');
  assert.match(c.blocking[0].detail, /Ravi Kumar/);
  assert.equal(exitCode(c), 1);
  const text = formatCheck(c);
  assert.match(text, /Overwrite: Foo \(ApexClass\)/);
  assert.match(text, /--allow-overwrite ApexClass:Foo/);
  assert.match(text, /Nothing deployed/);

  const blocked = await deploy(ctx);
  assert.equal(blocked.deployed, false);
  assert.equal(org.deploys.length, 1, 'nothing sent to the org');

  const allowed = await deploy(ctx, { allowOverwrite: ['ApexClass:Foo'] });
  assert.ok(allowed.deployed, formatCheck(allowed));
  assert.deepEqual(allowed.overrides, ['allow-overwrite ApexClass:Foo']);
  assert.equal(allowed.tag, 'noctan/deploy/uat/2');
  assert.equal(org.deploys.at(-1).testLevel, 'RunSpecifiedTests');
  assert.deepEqual(org.deploys.at(-1).tests, ['FooTest']);

  const entries = new ActivityLog(root).read();
  assert.ok(entries.some((e) => e.action === 'seen-in-org' && e.component === 'ApexClass:Foo' && e.changedBy === 'Ravi Kumar'));
  assert.deepEqual(entries.filter((e) => e.action === 'deploy').map((e) => e.status), ['Succeeded', 'Blocked', 'Succeeded']);
});

test('an org change that already matches your file is cleared by the content check', async () => {
  const { root, org, ctx } = setup();
  await deploy(ctx);
  const body = 'public class Foo {\n  public Integer a() { return 5; }\n}';
  writeClass(root, 'Foo', body);
  commit(root, 'mine');
  org.put('ApexClass:Foo', classFiles('Foo', body));
  const c = await check(ctx);
  assert.equal(c.blocking.length, 0, formatCheck(c));
  assert.ok(c.guard.cleared.includes('ApexClass:Foo'));
});

test('uncommitted work blocks a deploy unless included', async () => {
  const { root, org, ctx } = setup();
  await deploy(ctx);
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 9; }\n}');
  const r = await deploy(ctx);
  assert.equal(r.deployed, false);
  assert.equal(r.blocking[0].kind, 'uncommitted');
  const head = sh(root, 'rev-parse', 'HEAD');
  const ok = await deploy(ctx, { includeUncommitted: true });
  assert.ok(ok.deployed, formatCheck(ok));
  assert.equal(ok.dirty, true);
  assert.equal(sh(root, 'rev-parse', 'HEAD'), head, 'HEAD did not move');
  assert.match(sh(root, 'status', '--porcelain'), /Foo.cls/, 'the change is still uncommitted');
  assert.equal(new ActivityLog(root).lastSuccessfulDeploy(org.orgId).dirty, true);
});

test('missing pieces warn by default and --include-missing adds them', async () => {
  const { root, org, ctx } = setup();
  await deploy(ctx);
  org.components.delete('CustomField:Account.Region__c');
  writeClass(root, 'AccountService', SERVICE.replace("'EU'", "'APAC'"));
  commit(root, 'service');
  const c = await check(ctx);
  assert.equal(c.blocking.length, 0);
  const w = c.warnings.find((x) => x.kind === 'missing');
  assert.ok(w, formatCheck(c));
  assert.equal(w.key, 'CustomField:Account.Region__c');
  assert.match(w.detail, /AccountService.cls line 3/);
  const d = await deploy(ctx, { includeMissing: true });
  assert.ok(d.deployed);
  assert.deepEqual(d.deploy.CustomField, ['Account.Region__c']);
});

test('production orgs turn missing-piece warnings into blocks and run local tests', async () => {
  const { root, org, ctx } = setup();
  org.isSandbox = false;
  ctx.orgLabel = 'prod';
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'production-orgs: [prod]\ntest-level: NoTestRun\n');
  commit(root, 'config');
  const first = await deploy(ctx);
  assert.ok(first.deployed);
  assert.equal(org.deploys[0].testLevel, 'RunLocalTests');
  org.components.delete('CustomField:Account.Region__c');
  writeClass(root, 'AccountService', SERVICE.replace("'EU'", "'US'"));
  commit(root, 'service');
  const c = await check(ctx);
  assert.equal(c.blocking[0].kind, 'missing');
});

test('a failed deploy does not move the delta start', async () => {
  const { root, org, ctx, first } = setup();
  await deploy(ctx);
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 4; }\n}');
  commit(root, 'mine');
  org.failNext = true;
  const r = await deploy(ctx);
  assert.equal(r.deployed, false);
  assert.equal(r.outcome.success, false);
  assert.equal(exitCode(r), 1);
  const log = new ActivityLog(root);
  assert.equal(log.lastSuccessfulDeploy(org.orgId).to, first);
  assert.equal(log.read().at(-1).status, 'Failed');
});

test('a validation (--validate) is logged but is not the last deploy', async () => {
  const { root, org, ctx, first } = setup();
  await deploy(ctx);
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 8; }\n}');
  commit(root, 'mine');
  const v = await deploy(ctx, { checkOnly: true });
  assert.equal(v.deployed, false);
  assert.equal(v.outcome.success, true);
  assert.equal(new ActivityLog(root).lastSuccessfulDeploy(org.orgId).to, first);
});

test('deletes go in a destructive manifest', async () => {
  const { root, org, ctx } = setup();
  await deploy(ctx);
  sh(root, 'rm', '-q', 'force-app/main/default/classes/Foo.cls', 'force-app/main/default/classes/Foo.cls-meta.xml', 'force-app/main/default/classes/FooTest.cls', 'force-app/main/default/classes/FooTest.cls-meta.xml');
  commit(root, 'remove foo');
  const r = await deploy(ctx);
  assert.ok(r.deployed, formatCheck(r));
  assert.deepEqual(r.destroy, { ApexClass: ['Foo', 'FooTest'] });
  assert.ok(org.deploys.at(-1).destructivePath);
  assert.ok(!org.components.has('ApexClass:Foo'));
});

test('init writes config, gitignore and a baseline; log and retrieve record entries', async () => {
  const { root, org, ctx } = setup();
  org.put('ApexClass:Foo', classFiles('Foo', 'public class Foo {\n  public Integer a() { return 7; }\n}'));
  const i = await init(root, [ctx], { productionOrgs: ['prod'] });
  assert.ok(i.configWritten);
  assert.match(readFileSync(path.join(root, '.sf-devops-kit.yml'), 'utf8'), /default-org: uat/);
  assert.match(readFileSync(path.join(root, '.gitignore'), 'utf8'), /\.sf-devops-kit\/baseline\//);
  assert.equal(i.baselines[0].recorded, 1);
  assert.equal(i.baselines[0].onlyLocal, 3);

  const got = await retrieve(ctx, ['ApexClass:Foo']);
  assert.deepEqual(got.retrieved, ['ApexClass:Foo']);
  assert.match(readFileSync(path.join(root, 'force-app/main/default/classes/Foo.cls'), 'utf8'), /return 7/);

  org.put('ApexClass:AccountService', classFiles('AccountService', SERVICE));
  const l = await showLog(root, ctx);
  assert.equal(l.seen.length, 1);
  assert.equal(l.seen[0].component, 'ApexClass:AccountService');
  assert.ok(l.chain.ok);
  assert.deepEqual([...new Set(l.entries.map((e) => e.action))].sort(), ['baseline', 'init', 'log', 'retrieve', 'seen-in-org']);
  const b = await takeBaseline(ctx, ['ApexClass:AccountService']);
  assert.equal(b.recorded, 1);
});

test('a repo without git or without commits gives a clear error', async () => {
  const { root, org } = setup();
  const fresh = makeProject();
  writeClass(fresh, 'Foo', 'public class Foo {}');
  await assert.rejects(() => check({ root: fresh, org }), /no commits yet/);
  assert.ok(existsSync(root));
});

test('Developer Edition and trial orgs are not production unless listed', async () => {
  const cases = [
    [{ organizationType: 'Developer Edition' }, false],
    [{ organizationType: 'Enterprise Edition', trialExpirationDate: '2027-01-30T00:00:00.000+0000' }, false],
    [{ organizationType: 'Enterprise Edition', trialExpirationDate: '2020-01-30T00:00:00.000+0000' }, true],
    [{ organizationType: 'Enterprise Edition' }, true],
  ];
  for (const [info, production] of cases) {
    const { root, org, ctx } = setup();
    Object.assign(org, { isSandbox: false }, info);
    writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'test-level: NoTestRun\n');
    commit(root, 'config');
    const r = await check(ctx);
    assert.equal(r.tests.testLevel, production ? 'RunLocalTests' : 'NoTestRun', JSON.stringify(info));
  }
  const { root, org, ctx } = setup();
  Object.assign(org, { isSandbox: false, organizationType: 'Developer Edition' });
  writeFileSync(path.join(root, '.sf-devops-kit.yml'), 'production-orgs: [uat]\ntest-level: NoTestRun\n');
  commit(root, 'config');
  assert.equal((await check(ctx)).tests.testLevel, 'RunLocalTests', 'listed in production-orgs');
});

const inOrg = (org, name) => org.put(`ApexClass:${name}`, classFiles(name, `public class ${name} {}`), { byId: org.userId, byName: 'Priya' });

test('a baseline is where the first delta starts, and what it did not find still goes', async () => {
  const { root, org, ctx, first } = setup();
  for (const name of ['Foo', 'FooTest', 'AccountService']) inOrg(org, name);
  org.put('CustomField:Account.Region__c', {}, { byId: org.userId, byName: 'Priya' });
  writeClass(root, 'OnlyLocal', 'public class OnlyLocal {}');
  const second = commit(root, 'not in the org yet');
  await takeBaseline(ctx);

  const same = await check(ctx);
  assert.equal(same.full, false);
  assert.equal(same.fromBaseline, true);
  assert.equal(same.from, second);
  assert.deepEqual(same.deploy, { ApexClass: ['OnlyLocal'] });
  assert.match(formatCheck(same), /since your baseline: 1 to deploy/);
  assert.notEqual(same.from, first);

  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 2; }\n}');
  commit(root, 'change foo');
  const r = await deploy(ctx);
  assert.ok(r.deployed, formatCheck(r));
  assert.deepEqual(r.deploy, { ApexClass: ['Foo', 'OnlyLocal'] });

  const next = await check(ctx);
  assert.equal(next.fromBaseline, false, 'then the last deploy takes over');
  assert.deepEqual(next.deploy, {});
});

test('after a baseline, only what the org had is deleted', async () => {
  const { root, org, ctx } = setup();
  for (const name of ['Foo', 'FooTest', 'AccountService']) inOrg(org, name);
  writeClass(root, 'Draft', 'public class Draft {}');
  commit(root, 'draft, not in the org');
  await takeBaseline(ctx);
  sh(root, 'rm', '-q', ...['Draft', 'FooTest'].flatMap((n) => [`force-app/main/default/classes/${n}.cls`, `force-app/main/default/classes/${n}.cls-meta.xml`]));
  commit(root, 'remove');
  const r = await check(ctx);
  assert.deepEqual(r.destroy, { ApexClass: ['FooTest'] });
  assert.match(formatCheck(r), /not in your baseline/);
});

test('recording one component does not hide the others from the first delta', async () => {
  const { org, ctx } = setup();
  inOrg(org, 'Foo');
  await takeBaseline(ctx, ['ApexClass:Foo']);
  const r = await check(ctx);
  assert.equal(r.fromBaseline, true);
  assert.deepEqual(r.deploy.ApexClass, ['AccountService', 'FooTest']);
});

test('progress is passed on, and a lost deploy is logged with its job id', async () => {
  const { root, org, ctx } = setup();
  const seen = [];
  const lines = [];
  ctx.onDeployProgress = (p) => seen.push(p);
  ctx.progress = (m) => lines.push(m);
  const step = { jobId: '0Af000000000XYZ', status: 'InProgress', componentsDeployed: 2, componentsTotal: 3, componentErrors: 0, testsCompleted: 1, testsTotal: 4, testErrors: 1, failures: [] };
  org.onDeploy = async (req) => {
    req.onProgress(step);
    req.onProgress(step);
    throw new Error('The client has timed out.');
  };
  await assert.rejects(() => deploy(ctx), /timed out/);
  assert.equal(seen.length, 2);
  assert.deepEqual(lines.filter((l) => /^Components:/.test(l)), ['Components: 2 of 3 deployed. Tests: 1 passed, 1 failed, of 4']);
  const entry = new ActivityLog(root).read().at(-1);
  assert.equal(entry.status, 'Error');
  assert.equal(entry.jobId, '0Af000000000XYZ');
});

test('a validation takes uncommitted work without being asked, since it saves nothing', async () => {
  const { root, ctx } = setup();
  await deploy(ctx);
  writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 9; }\n}');
  const r = await deploy(ctx, { checkOnly: true });
  assert.equal(r.blocking.length, 0, formatCheck(r));
  assert.equal(r.dirty, true);
  assert.equal(r.outcome.success, true);
});
