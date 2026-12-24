'use strict';
// Unit tests for the v1.x commands and checks. Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { namesForPath, planFromNameStatus, groupPlan } = require('../scripts/lib/plan');
const { annotation, testAnnotation } = require('../scripts/lib/annotations');
const { coverageGate, renderReport, summarize } = require('../scripts/lib/report');
const { parseThreshold, parseDiff, analyze, renderScan } = require('../scripts/lib/scan');
const { junitXml } = require('../scripts/lib/junit');
const { normalizeApexRun, toJunit } = require('../scripts/lib/apex-test');
const { normalizeJest, shortMessage, failureLocation } = require('../scripts/lib/lwc-test');
const { parseMessage, build, slackPayload, teamsPayload, context } = require('../scripts/lib/notify');

test('plan: file paths map to component names', () => {
  assert.deepEqual(namesForPath('force-app/main/default/classes/Foo.cls'), ['foo']);
  assert.deepEqual(namesForPath('force-app/main/default/classes/Foo.cls-meta.xml'), ['foo']);
  assert.deepEqual(namesForPath('force-app/main/default/lwc/greet/greet.html'), ['greet']);
  assert.deepEqual(namesForPath('force-app/main/default/objects/Account/fields/Tier__c.field-meta.xml'), ['account.tier__c']);
  assert.deepEqual(namesForPath('force-app/main/default/reports/Sales/Pipeline.report-meta.xml'), ['sales/pipeline']);
});

test('plan: added files are new components unless something else in them already existed', () => {
  const plan = planFromNameStatus(
    ['A\tforce-app/main/default/classes/New.cls', 'A\tforce-app/main/default/classes/New.cls-meta.xml',
      'M\tforce-app/main/default/classes/Old.cls',
      'A\tforce-app/main/default/lwc/greet/__tests__/greet.test.js', 'M\tforce-app/main/default/lwc/greet/greet.js',
      'R100\tforce-app/main/default/classes/A.cls\tforce-app/main/default/classes/B.cls'].join('\n'),
  );
  assert.deepEqual(plan.added, ['b', 'new']);
  const rows = groupPlan({ ApexClass: ['New', 'Old', 'B'] }, { ApexClass: ['A'] }, plan);
  assert.deepEqual(rows, [{ type: 'ApexClass', added: ['New', 'B'], changed: ['Old'], deleted: ['A'] }]);
});

test('annotations escape workflow-command characters', () => {
  assert.equal(
    annotation('error', { file: 'a,b.cls', line: 3, col: 2, title: 'X: y', message: '50% done\nnext' }),
    '::error file=a%2Cb.cls,line=3,col=2,title=X%3A y::50%25 done%0Anext',
  );
  const find = () => 'force-app/main/default/classes/FooTest.cls';
  assert.match(testAnnotation('FooTest', 'u', 'Boom', 'Class.FooTest.u: line 12, column 1', find, process.cwd()), /^::error file=force-app\/main\/default\/classes\/FooTest.cls,line=12/);
});

test('coverage gate: changed classes under the threshold fail, test classes are skipped', () => {
  const out = { status: 0, result: { success: true, details: { runTestResult: { codeCoverage: [
    { name: 'Foo', numLocations: '4', numLocationsNotCovered: '2' },
    { name: 'Bar', numLocations: '4', numLocationsNotCovered: '0' },
  ] } } } };
  const gate = coverageGate(out, { ApexClass: ['Foo', 'Bar', 'FooTest', 'Baz'] }, ['FooTest'], 75);
  assert.deepEqual(gate.failed, [{ name: 'Foo', percent: 50 }]);
  assert.deepEqual(gate.unmeasured, ['Baz']);
  assert.equal(gate.checked, 3);
});

test('report: a passing validation blocked by the deletion guard says so', () => {
  const out = { status: 0, result: { id: '0Af', status: 'Succeeded', success: true } };
  const ctx = { kind: 'validation', guard: { count: 2, label: 'allow-deletions', blocked: true }, destructiveTypes: { ApexClass: ['A', 'B'] } };
  assert.equal(summarize(out, ctx).deletionsBlocked, true);
  const md = renderReport(out, ctx);
  assert.match(md, /blocked ⛔/);
  assert.match(md, /Deletions need approval/);
});

test('scan: thresholds, diff parsing and changed-line scope', () => {
  assert.equal(parseThreshold('High'), 2);
  assert.equal(parseThreshold('4'), 4);
  assert.equal(parseThreshold('none'), null);
  assert.throws(() => parseThreshold('severe'));

  const diff = parseDiff(
    ['diff --git a/c/Foo.cls b/c/Foo.cls', '--- a/c/Foo.cls', '+++ b/c/Foo.cls', '@@ -3,0 +4,2 @@', '+x', '+y',
      'diff --git a/c/New.cls b/c/New.cls', 'new file mode 100644', '--- /dev/null', '+++ b/c/New.cls', '@@ -0,0 +1 @@', '+z'].join('\n'),
    '/repo',
  );
  assert.deepEqual([...diff.lines.get(path.resolve('/repo/c/Foo.cls'))], [4, 5]);
  assert.ok(diff.added.has(path.resolve('/repo/c/New.cls')));

  const v = (file, line, severity, endLine) => ({ rule: 'R', engine: 'pmd', severity, message: 'm', locations: [{ file, startLine: line, endLine }] });
  const results = { runDir: '/repo/', violations: [v('c/Foo.cls', 4, 2), v('c/Foo.cls', 20, 1), v('c/Foo.cls', 1, 3, 30), v('c/New.cls', 9, 1)] };
  const a = analyze(results, { diff, threshold: 2 });
  assert.equal(a.inScope.length, 3);
  assert.equal(a.outOfScope, 1);
  assert.equal(a.blocking.length, 2);
  assert.deepEqual(a.counts, [1, 1, 1, 0, 0]);
  assert.equal(analyze(results, { scope: 'all', threshold: null }).blocking.length, 0);
  assert.match(renderScan(a, { gitTop: '/repo' }), /Code scan failed ❌/);
});

test('junit: escapes text and counts failures', () => {
  const xml = junitXml('Suite', [{ name: 'S', cases: [
    { name: 'ok', classname: 'C', status: 'passed', time: 0.1 },
    { name: 'bad <1>', classname: 'C', status: 'failed', message: 'a & b', details: 'x' },
  ] }]);
  assert.match(xml, /<testsuites name="Suite" tests="2" failures="1"/);
  assert.match(xml, /<testcase name="bad &lt;1&gt;" classname="C"/);
  assert.match(xml, /<failure message="a &amp; b">x<\/failure>/);
});

test('apex-test: normalizes sf apex run test JSON', () => {
  const r = normalizeApexRun({ status: 100, result: {
    summary: { outcome: 'Failed', testsRan: 2, failing: 1, testRunCoverage: '80%', orgWideCoverage: '77%' },
    tests: [{ MethodName: 't', Outcome: 'Pass', ApexClass: { Name: 'FooTest' } }, { MethodName: 'u', Outcome: 'Fail', Message: 'nope', ApexClass: { Name: 'FooTest' } }],
    coverage: { coverage: [{ name: 'Foo', totalLines: 4, totalCovered: 3, coveredPercent: 75 }] },
  } });
  assert.equal(r.testsRun, 2);
  assert.equal(r.testsFailed, 1);
  assert.equal(r.orgWideCoverage, 77);
  assert.deepEqual(r.coverage, [{ name: 'Foo', percent: 75, covered: 3, total: 4 }]);
  assert.match(toJunit(r), /<testcase name="u" classname="FooTest"/);
});

test('lwc-test: Jest results, short messages and the failing line', () => {
  const file = '/repo/force-app/lwc/greet/__tests__/greet.test.js';
  const msg = `\u001b[31mError: expected 2\u001b[39m\n    at Object.toBe (${file}:10:15)\n    at run (/repo/node_modules/jest-circus/build/run.js:71:3)`;
  const r = normalizeJest({ numTotalTests: 2, numFailedTests: 1, testResults: [
    { name: file, status: 'failed', assertionResults: [
      { fullName: 'c-greet ok', title: 'ok', status: 'passed', ancestorTitles: ['c-greet'] },
      { fullName: 'c-greet bad', title: 'bad', status: 'failed', ancestorTitles: ['c-greet'], failureMessages: [msg], location: { line: 9, column: 3 } },
    ] },
    { name: '/repo/force-app/lwc/x/__tests__/x.test.js', status: 'failed', message: 'Cannot find module', assertionResults: [] },
  ] });
  assert.equal(r.testsFailed, 2, 'a test file that cannot load counts as a failure');
  const bad = r.files[0].tests[1];
  assert.equal(shortMessage(bad.message), `Error: expected 2\n    at Object.toBe (${file}:10:15)`);
  assert.deepEqual(failureLocation(bad.message, file), { line: 10, col: 15 });
});

test('notify: Slack and Teams payloads from "Label: value" lines', () => {
  assert.deepEqual(parseMessage('Coverage: 71%\nSee the run\nhttps://x.y/z'), {
    facts: [{ title: 'Coverage', value: '71%' }], text: 'See the run\nhttps://x.y/z',
  });
  const ctx = context({ GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9', GITHUB_ACTOR: 'a' }, { pull_request: { number: 7, title: 'T <b>' } });
  const card = build({ status: 'failure', message: 'Tests failed: 2' }, ctx);
  const slack = slackPayload(card, ctx);
  assert.equal(slack.text, '❌ Salesforce failed');
  assert.match(slack.blocks[1].text.text, /\*Pull request:\* PR #7: T &lt;b&gt;/);
  assert.match(slack.blocks[1].text.text, /\*Tests failed:\* 2/);
  assert.equal(slack.blocks[2].elements[0].text, '<https://github.com/o/r/actions/runs/9|Open the workflow run>');
  const teams = teamsPayload(card, ctx);
  const content = teams.attachments[0].content;
  assert.equal(content.type, 'AdaptiveCard');
  assert.equal(content.body[0].color, 'Attention');
  assert.equal(content.actions[0].url, 'https://github.com/o/r/actions/runs/9');
});
