'use strict';
// lwc-test: turns Jest's --json results into a report, outputs, JUnit and annotations.
const fs = require('fs');
const path = require('path');
const { junitXml } = require('./junit');
const { cell, MARKER_PREFIX } = require('./report');
const { annotation, repoPath } = require('./annotations');

// Jest failure messages carry terminal colours.
const strip = (s) => String(s || '').replace(/\u001b\[[0-9;]*m/g, '');

// The assertion message without stack frames from node_modules or Node itself.
function shortMessage(message) {
  return message
    .split('\n')
    .filter((l) => !/^\s+at .*(node_modules|node:internal|<anonymous>)/.test(l))
    .join('\n')
    .trim();
}

// Where the failing expect() is: the first stack frame inside the test file itself.
function failureLocation(message, file) {
  if (!file) return null;
  const esc = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${esc}:(\\d+):(\\d+)`).exec(message);
  return m ? { line: Number(m[1]), col: Number(m[2]) } : null;
}

function normalizeJest(out) {
  out = out || {};
  const files = (out.testResults || []).map((f) => ({
    file: f.name || f.testFilePath || '',
    status: f.status,
    message: strip(f.message || f.failureMessage),
    tests: (f.assertionResults || []).map((t) => ({
      name: t.fullName || [...(t.ancestorTitles || []), t.title].join(' '),
      title: t.title,
      suite: (t.ancestorTitles || []).join(' › '),
      status: t.status,
      failed: t.status === 'failed',
      skipped: t.status === 'pending' || t.status === 'skipped' || t.status === 'todo',
      message: strip((t.failureMessages || []).join('\n')),
      line: t.location && t.location.line,
      col: t.location && t.location.column,
      time: (Number(t.duration) || 0) / 1000,
    })),
  }));
  // A test file that fails to load has no assertions, only a message.
  const brokenFiles = files.filter((f) => f.status === 'failed' && !f.tests.some((t) => t.failed));
  return {
    testsRun: Number(out.numTotalTests) || 0,
    testsFailed: (Number(out.numFailedTests) || 0) + brokenFiles.length,
    passed: Number(out.numPassedTests) || 0,
    success: out.success === true && !brokenFiles.length,
    files,
    brokenFiles,
  };
}

function renderLwcTests(r, ctx = {}) {
  const marker = `<!-- ${MARKER_PREFIX}:lwc-test -->`;
  const footer = [];
  if (ctx.runUrl) footer.push(`[Workflow run](${ctx.runUrl})`);
  footer.push('Posted by [sf-devops-kit](https://github.com/aman-dhakar-191/sf-devops-kit)');
  const tail = `\n\n<sub>${footer.join(' · ')}</sub>\n${marker}\n`;
  if (ctx.noChanges) return `### LWC tests: nothing to run ⚪\n\nThis change touches no Lightning web components.${tail}`;
  const ok = r.success && !r.testsFailed;
  const parts = [`### LWC tests ${ok ? 'passed ✅' : 'failed ❌'}`];
  const facts = [`**Scope:** ${ctx.scope === 'all' ? 'every test' : 'tests for the changed components'}`, `**Tests run:** ${r.testsRun}`, `**Failed:** ${r.testsFailed}`];
  if (ctx.components) facts.push(`**Components:** ${cell(ctx.components)}`);
  parts.push(facts.join(' · '));
  const rows = [];
  for (const f of r.files) {
    const rel = repoPath(f.file, ctx.gitTop);
    for (const t of f.tests.filter((x) => x.failed)) {
      rows.push(`| ${cell(t.name)} | ${cell(rel)}${t.line ? `:${t.line}` : ''} | ${cell(t.message.split('\n').find((l) => l.trim()) || '').slice(0, 300)} |`);
    }
  }
  for (const f of r.brokenFiles) rows.push(`| (test file failed to run) | ${cell(repoPath(f.file, ctx.gitTop))} | ${cell(f.message.split('\n').find((l) => l.trim()) || '').slice(0, 300)} |`);
  if (rows.length) parts.push(`#### Test failures\n\n| Test | File | Message |\n|---|---|---|\n${rows.slice(0, 50).join('\n')}${rows.length > 50 ? `\n\n…and ${rows.length - 50} more.` : ''}`);
  if (!r.testsRun && ok) parts.push('No Jest tests were found for the changed components.');
  return parts.join('\n\n') + tail;
}

function toJunit(r, gitTop) {
  const suites = r.files.map((f) => {
    const rel = repoPath(f.file, gitTop);
    const cases = f.tests.map((t) => ({
      name: t.name,
      classname: rel,
      time: t.time,
      status: t.failed ? 'failed' : t.skipped ? 'skipped' : 'passed',
      message: t.message.split('\n').find((l) => l.trim()) || '',
      details: t.message,
    }));
    if (f.status === 'failed' && !cases.some((c) => c.status === 'failed')) {
      cases.push({ name: 'Test file failed to run', classname: rel, status: 'failed', message: f.message.split('\n').find((l) => l.trim()) || '', details: f.message });
    }
    return { name: rel, cases };
  });
  return junitXml('LWC Jest tests', suites);
}

function annotations(r, gitTop) {
  const out = [];
  for (const f of r.files) {
    const file = f.file ? repoPath(f.file, gitTop) : '';
    for (const t of f.tests.filter((x) => x.failed)) {
      const at = failureLocation(t.message, f.file) || { line: t.line, col: t.col };
      out.push(annotation('error', { file, line: at.line, col: at.col, title: `Jest: ${t.name}`, message: shortMessage(t.message) }));
    }
  }
  for (const f of r.brokenFiles) out.push(annotation('error', { file: repoPath(f.file, gitTop), title: 'Jest: test file failed to run', message: f.message }));
  return out;
}

function main(args) {
  const noChanges = args['no-changes'] === 'true' || args['no-changes'] === true;
  let out = {};
  if (!noChanges && args.result && fs.existsSync(args.result)) out = JSON.parse(fs.readFileSync(args.result, 'utf8') || '{}');
  const r = normalizeJest(out);
  const server = process.env.GITHUB_SERVER_URL;
  const ctx = {
    noChanges,
    scope: args.scope,
    components: args.components,
    gitTop: args['git-top'],
    runUrl: process.env.GITHUB_RUN_ID ? `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
  };
  fs.writeFileSync(args.md, renderLwcTests(r, ctx));
  const values = {
    status: noChanges ? 'NoChanges' : r.success && !r.testsFailed ? 'Succeeded' : 'Failed',
    'tests-run': r.testsRun,
    'tests-failed': r.testsFailed,
  };
  if (args.junit && !noChanges) {
    fs.writeFileSync(args.junit, toJunit(r, ctx.gitTop));
    values['junit-file'] = path.resolve(args.junit);
  }
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  for (const l of lines) console.log(`[sf-devops-kit] output ${l}`);
  if (args.annotate && !noChanges) for (const l of annotations(r, ctx.gitTop)) console.log(l);
  if (args.summary) fs.writeFileSync(args.summary, JSON.stringify(values));
}

module.exports = { shortMessage, failureLocation, normalizeJest, renderLwcTests, toJunit, annotations, main };
