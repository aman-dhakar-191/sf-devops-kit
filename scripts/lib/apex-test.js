'use strict';
// apex-test: turns `sf apex run test --json` output into a report, outputs, JUnit and annotations.
const fs = require('fs');
const { junitXml } = require('./junit');
const { cell, MARKER_PREFIX } = require('./report');
const { testAnnotation, fileFinder } = require('./annotations');

const num = (x) => (x == null || x === '' ? 0 : Number(String(x).replace('%', '')) || 0);
const pctOrNull = (x) => (x == null || x === '' ? null : num(x));

function normalizeApexRun(out) {
  out = out || {};
  const result = out.result && typeof out.result === 'object' ? out.result : out.data && typeof out.data === 'object' ? out.data : {};
  const summary = result.summary || {};
  const tests = (result.tests || []).map((t) => {
    const outcome = String(t.Outcome || t.outcome || '');
    const cls = (t.ApexClass && t.ApexClass.Name) || String(t.FullName || '').split('.')[0];
    return {
      className: cls,
      methodName: t.MethodName || String(t.FullName || '').split('.').slice(1).join('.'),
      outcome,
      failed: /fail/i.test(outcome),
      skipped: /skip/i.test(outcome),
      message: t.Message || '',
      stackTrace: t.StackTrace || '',
      time: num(t.RunTime) / 1000,
    };
  });
  const cov = (result.coverage && result.coverage.coverage) || [];
  const coverage = cov.map((c) => ({ name: c.name, percent: pctOrNull(c.coveredPercent), covered: num(c.totalCovered), total: num(c.totalLines) }));
  const failed = tests.filter((t) => t.failed).length;
  return {
    outcome: summary.outcome || (out.status === 0 ? 'Passed' : 'Failed'),
    testRunId: summary.testRunId || '',
    testsRun: summary.testsRan != null ? num(summary.testsRan) : tests.length,
    testsFailed: summary.failing != null ? num(summary.failing) : failed,
    tests,
    coverage,
    testRunCoverage: pctOrNull(summary.testRunCoverage),
    orgWideCoverage: pctOrNull(summary.orgWideCoverage),
    message: out.status === 0 ? '' : out.message || '',
  };
}

function renderApexTests(r, ctx = {}) {
  const marker = `<!-- ${MARKER_PREFIX}:apex-test -->`;
  const footer = [];
  if (ctx.runUrl) footer.push(`[Workflow run](${ctx.runUrl})`);
  footer.push('Posted by [sf-devops-kit](https://github.com/aman-dhakar-191/sf-devops-kit)');
  const tail = `\n\n<sub>${footer.join(' · ')}</sub>\n${marker}\n`;
  if (ctx.noChanges) return `### Apex tests: nothing to run ⚪\n\n${cell(ctx.reason || 'No Apex changed.')}${tail}`;
  const threshold = Number(ctx.coverageThreshold || 75);
  const ok = !r.testsFailed && !r.message;
  const parts = [`### Apex tests ${ok ? 'passed ✅' : 'failed ❌'}`];
  const facts = [];
  if (ctx.testLevel) facts.push(`**Test level:** ${cell(ctx.testLevel)}`);
  facts.push(`**Tests run:** ${r.testsRun}`, `**Failed:** ${r.testsFailed}`);
  if (r.testRunCoverage != null) facts.push(`**Coverage:** ${r.testRunCoverage}% of the code these tests touch`);
  if (r.orgWideCoverage != null) facts.push(`**Org-wide:** ${r.orgWideCoverage}%`);
  parts.push(facts.join(' · '));
  if (r.message && !r.tests.length) parts.push(`> ${cell(r.message).slice(0, 1500)}`);
  const failures = r.tests.filter((t) => t.failed);
  if (failures.length) {
    const rows = failures.slice(0, 50).map((t) => {
      const stack = t.stackTrace ? ` <br><sub>${cell(t.stackTrace).slice(0, 300)}</sub>` : '';
      return `| ${cell(`${t.className}.${t.methodName}`)} | ${cell(t.message).slice(0, 500)}${stack} |`;
    });
    parts.push(`#### Test failures\n\n| Test | Message |\n|---|---|\n${rows.join('\n')}${failures.length > 50 ? `\n\n…and ${failures.length - 50} more.` : ''}`);
  }
  const low = r.coverage.filter((c) => c.percent != null && c.percent < threshold).sort((a, b) => a.percent - b.percent);
  if (low.length) {
    const rows = low.slice(0, 50).map((c) => `| ${cell(c.name)} | ${c.percent}% | ${c.covered}/${c.total} |`);
    parts.push(`<details><summary>Classes under ${threshold}% (${low.length})</summary>\n\n| Class | Coverage | Lines |\n|---|---|---|\n${rows.join('\n')}\n\n</details>`);
  }
  return parts.join('\n\n') + tail;
}

function toJunit(r) {
  const suites = new Map();
  for (const t of r.tests) {
    if (!suites.has(t.className)) suites.set(t.className, { name: t.className, cases: [] });
    suites.get(t.className).cases.push({
      name: t.methodName,
      classname: t.className,
      time: t.time,
      status: t.failed ? 'failed' : t.skipped ? 'skipped' : 'passed',
      message: t.message,
      details: [t.message, t.stackTrace].filter(Boolean).join('\n'),
    });
  }
  return junitXml('Apex tests', [...suites.values()]);
}

function main(args) {
  const noChanges = args['no-changes'] === 'true' || args['no-changes'] === true;
  const out = !noChanges && args.result && fs.existsSync(args.result) ? JSON.parse(fs.readFileSync(args.result, 'utf8')) : {};
  const r = normalizeApexRun(out);
  const server = process.env.GITHUB_SERVER_URL;
  const ctx = {
    noChanges,
    reason: args.reason,
    testLevel: args['test-level'],
    coverageThreshold: process.env.KIT_COVERAGE_THRESHOLD,
    runUrl: process.env.GITHUB_RUN_ID ? `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
  };
  fs.writeFileSync(args.md, renderApexTests(r, ctx));
  const values = {
    status: noChanges ? 'NoChanges' : !r.testsFailed && !r.message ? 'Succeeded' : 'Failed',
    'tests-run': noChanges ? 0 : r.testsRun,
    'tests-failed': noChanges ? 0 : r.testsFailed,
    coverage: r.testRunCoverage == null ? '' : r.testRunCoverage,
  };
  if (args.junit && !noChanges) {
    fs.writeFileSync(args.junit, toJunit(r));
    values['junit-file'] = args.junit;
  }
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  for (const l of lines) console.log(`[sf-devops-kit] output ${l}`);
  if (args.annotate && !noChanges) {
    const find = fileFinder(args.dirs ? String(args.dirs).split('\n').filter(Boolean) : []);
    for (const t of r.tests.filter((x) => x.failed)) {
      console.log(testAnnotation(t.className, t.methodName, t.message, t.stackTrace, find, args.annotate));
    }
  }
  if (args.summary) fs.writeFileSync(args.summary, JSON.stringify(values));
}

module.exports = { normalizeApexRun, renderApexTests, toJunit, main };
