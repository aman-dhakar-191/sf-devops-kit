'use strict';
// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseManifest, countMembers } = require('../scripts/lib/manifest');
const { selectTests, splitApex, isTestSource } = require('../scripts/lib/select-tests');
const { renderReport, summarize, parseMeta, normalize } = require('../scripts/lib/report');
const { checkValidation } = require('../scripts/lib/validation');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-test-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

const cls = (dir, name, body) => ({ [`${dir}/classes/${name}.cls`]: body });

test('parseManifest reads types and members', () => {
  const xml = `<?xml version="1.0"?><Package><types><members>A</members><members>B&amp;C</members><name>ApexClass</name></types>
  <types><members>Acc__c.F__c</members><name>CustomField</name></types><version>62.0</version></Package>`;
  const t = parseManifest(xml);
  assert.deepEqual(t, { ApexClass: ['A', 'B&C'], CustomField: ['Acc__c.F__c'] });
  assert.equal(countMembers(t), 3);
  assert.equal(countMembers(parseManifest('<Package><version>62.0</version></Package>')), 0);
});

test('splitApex ignores names in comments and strings but keeps comments for notes', () => {
  const { code, comments } = splitApex("public class A { // uses Foo\n String s = 'Bar'; /* Baz */ Qux q; }");
  assert.ok(!/Foo|Bar|Baz/.test(code));
  assert.ok(/Qux/.test(code));
  assert.ok(/Foo/.test(comments) && /Baz/.test(comments));
});

test('isTestSource spots @isTest classes and legacy testMethod', () => {
  assert.equal(isTestSource('@isTest\nprivate class FooTest {}'), true);
  assert.equal(isTestSource('@IsTest(SeeAllData=false) public class X {}'), true);
  assert.equal(isTestSource('public class X { static testMethod void t() {} }'), true);
  assert.equal(isTestSource('public class X { }'), false);
});

test('smart selection: naming, references, changed test class and @tests notes', () => {
  const d = 'force-app/main/default';
  const root = project({
    ...cls(d, 'Foo', 'public class Foo {}'),
    ...cls(d, 'FooTest', '@isTest private class FooTest { @isTest static void t() { new Foo(); } }'),
    ...cls(d, 'Bar', 'public class Bar {}'),
    ...cls(d, 'IntegrationTests', '@isTest private class IntegrationTests { static void t() { Bar b; } }'),
    ...cls(d, 'Baz', '// @tests: SpecialTest\npublic class Baz {}'),
    ...cls(d, 'SpecialTest', '@isTest private class SpecialTest {}'),
    ...cls(d, 'OtherTest', '@isTest private class OtherTest {}'),
  });
  const r = selectTests({
    changed: { ApexClass: ['Foo', 'Bar', 'Baz', 'OtherTest'] },
    dirs: [path.join(root, 'force-app')],
  });
  assert.equal(r.testLevel, 'RunSpecifiedTests');
  assert.deepEqual(r.tests, ['FooTest', 'IntegrationTests', 'OtherTest', 'SpecialTest']);
  assert.deepEqual(r.unresolved, []);
});

test('smart selection: trigger is covered through its handler tests', () => {
  const d = 'force-app/main/default';
  const root = project({
    [`${d}/triggers/AccountTrigger.trigger`]: 'trigger AccountTrigger on Account (before insert) { AccountHandler.run(); }',
    ...cls(d, 'AccountHandler', 'public class AccountHandler { public static void run() {} }'),
    ...cls(d, 'AccountHandlerTest', '@isTest class AccountHandlerTest {}'),
  });
  const r = selectTests({ changed: { ApexTrigger: ['AccountTrigger'] }, dirs: [path.join(root, 'force-app')] });
  assert.equal(r.testLevel, 'RunSpecifiedTests');
  assert.deepEqual(r.tests, ['AccountHandlerTest']);
});

test('smart selection falls back when a class has no test, or Apex is deleted', () => {
  const d = 'force-app/main/default';
  const root = project({ ...cls(d, 'Lonely', 'public class Lonely {}') });
  const dirs = [path.join(root, 'force-app')];
  let r = selectTests({ changed: { ApexClass: ['Lonely'] }, dirs });
  assert.equal(r.testLevel, 'RunLocalTests');
  assert.deepEqual(r.unresolved, ['Lonely']);
  r = selectTests({ changed: { ApexClass: ['Lonely'] }, dirs, fallback: 'fail' });
  assert.equal(r.testLevel, 'fail');
  r = selectTests({ changed: {}, deleted: { ApexClass: ['Gone'] }, dirs });
  assert.equal(r.testLevel, 'RunLocalTests');
});

test('smart selection: no Apex means no tests, unless tests are given', () => {
  const r = selectTests({ changed: { CustomField: ['A__c.B__c'] }, dirs: [] });
  assert.equal(r.testLevel, 'none');
  const r2 = selectTests({ changed: { CustomField: ['A__c.B__c'] }, dirs: [], extraTests: ['SmokeTest'] });
  assert.equal(r2.testLevel, 'RunSpecifiedTests');
  assert.deepEqual(r2.tests, ['SmokeTest']);
});

const failedDeploy = {
  status: 1,
  name: 'FailedValidationError',
  message: 'Deploy failed.',
  result: {
    id: '0Af000000000001AAA',
    status: 'Failed',
    success: false,
    numberComponentsDeployed: 1,
    numberComponentsTotal: 2,
    details: {
      componentFailures: { componentType: 'ApexClass', fullName: 'Foo', problem: 'Unexpected token | here', problemType: 'Error', lineNumber: '3', columnNumber: '7' },
      runTestResult: {
        numTestsRun: '4',
        numFailures: '1',
        failures: [{ name: 'FooTest', methodName: 'works', message: 'Assertion failed', stackTrace: 'Class.FooTest.works: line 9' }],
        codeCoverage: [
          { name: 'Foo', type: 'Class', numLocations: '10', numLocationsNotCovered: '4' },
          { name: 'Unrelated', type: 'Class', numLocations: '10', numLocationsNotCovered: '0' },
        ],
      },
    },
  },
};

test('report: summary and Markdown for a failed validation', () => {
  const ctx = { kind: 'validation', packageTypes: { ApexClass: ['Foo'] }, testLevel: 'RunSpecifiedTests' };
  const s = summarize(failedDeploy, ctx);
  assert.equal(s.status, 'Failed');
  assert.equal(s.testsRun, 4);
  assert.equal(s.testsFailed, 1);
  assert.equal(s.coverage, '60');
  assert.equal(s.componentErrors, 1);
  const md = renderReport(failedDeploy, ctx);
  assert.match(md, /validation failed ❌/);
  assert.match(md, /Unexpected token \\\| here/);
  assert.match(md, /FooTest\.works/);
  assert.match(md, /<!-- sf-devops-kit:validate -->/);
});

test('report: success records meta that can be read back', () => {
  const ok = { status: 0, result: { id: '0Af000000000002AAA', status: 'Succeeded', success: true, details: {} } };
  const meta = { v: 1, jobId: '0Af000000000002AAA', quickDeployable: true, headSha: 'h', baseSha: 'b', validatedAt: '2026-12-04T00:00:00Z' };
  const md = renderReport(ok, { kind: 'validation', quickDeployable: true, meta });
  assert.match(md, /quick deploy/);
  assert.deepEqual(parseMeta(md), meta);
  assert.equal(normalize(ok).success, true);
});

test('report: no changes', () => {
  const md = renderReport({}, { kind: 'validation', noChanges: true });
  assert.match(md, /nothing to deploy/);
});

test('checkValidation quick deploys only when the merged source is exactly what was validated', () => {
  const now = Date.parse('2026-12-05T00:00:00Z');
  const meta = {
    v: 2, jobId: '0Af000000000002AAA', quickDeployable: true, headSha: 'h1', baseSha: 'b1',
    source: { from: 'base-src', to: 'merged-src' }, validatedAt: '2026-12-04T00:00:00Z',
  };
  const same = { from: 'base-src', to: 'merged-src' };
  // Match: commits and base moves that leave the source alone don't matter.
  assert.deepEqual(checkValidation(meta, same, now), { ok: true, jobId: '0Af000000000002AAA' });
  // Mismatch: the merged code or the base it started from differs.
  const merged = checkValidation(meta, { ...same, to: 'other' }, now);
  assert.equal(merged.ok, false);
  assert.equal(merged.stale, true);
  assert.match(merged.reason, /merged source is not what was validated/);
  const base = checkValidation(meta, { ...same, from: 'other' }, now);
  assert.equal(base.stale, true);
  assert.match(base.reason, /base branch's source changed/);
  assert.match(checkValidation(meta, { to: 'merged-src', from: '' }, now).reason, /fetch-depth: 0/);
  assert.match(checkValidation(meta, { to: '', from: 'base-src' }, now).reason, /could not be fingerprinted/);
  // Delta off: the whole source was validated, so only the merged end counts.
  assert.equal(checkValidation({ ...meta, source: { from: null, to: 'merged-src' } }, { to: 'merged-src', from: 'x' }, now).ok, true);
  // Missing fingerprint (a validation from an older kit) never quick deploys.
  const old = { ...meta, v: 1 };
  delete old.source;
  const legacy = checkValidation(old, same, now);
  assert.equal(legacy.ok, false);
  assert.equal(legacy.stale, true);
  assert.match(legacy.reason, /without a source fingerprint/);
  // The other checks still hold.
  assert.equal(checkValidation({ ...meta, quickDeployable: false }, same, now).stale, false);
  assert.equal(checkValidation({ ...meta, jobId: 'evil; rm -rf' }, same, now).ok, false);
  assert.equal(checkValidation(meta, same, Date.parse('2026-12-20T00:00:00Z')).stale, true);
  assert.equal(checkValidation(null, same, now).stale, false);
});

test('generated action.yml files and docs/inputs.md are up to date', () => {
  const { files } = require('../tools/generate-actions');
  for (const [rel, content] of Object.entries(files())) {
    assert.equal(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'), content, `${rel} is stale; run npm run generate`);
  }
});

test('no action.yml has an expression in a description (GitHub refuses to load it)', () => {
  const root = path.join(__dirname, '..');
  const ymls = ['action.yml', ...fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, 'action.yml'))).map((d) => `${d}/action.yml`)];
  assert.ok(ymls.length > 1);
  for (const rel of ymls) {
    fs.readFileSync(path.join(root, rel), 'utf8').split('\n').forEach((line, i) => {
      assert.ok(!(/^\s*description:/.test(line) && line.includes('${{')), `${rel}:${i + 1} has \${{ in a description`);
    });
  }
});
