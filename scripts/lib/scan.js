'use strict';
// scan: reads Salesforce Code Analyzer's JSON results, keeps the findings in scope
// (the lines or files the change touches), and writes the report, outputs and annotations.
const fs = require('fs');
const path = require('path');
const { annotation, repoPath } = require('./annotations');
const { cell, MARKER_PREFIX } = require('./report');

const SEVERITIES = ['Critical', 'High', 'Moderate', 'Low', 'Info'];

/** "2", "High" or "none" -> 2, 2, null. */
function parseThreshold(value) {
  const v = String(value == null ? '' : value).trim();
  if (!v || v.toLowerCase() === 'none') return null;
  if (/^[1-5]$/.test(v)) return Number(v);
  const i = SEVERITIES.findIndex((s) => s.toLowerCase() === v.toLowerCase());
  if (i >= 0) return i + 1;
  throw new Error(`scan-severity-threshold must be 1-5, Critical, High, Moderate, Low, Info or none (got ${v})`);
}

const severityName = (n) => SEVERITIES[Number(n) - 1] || String(n);

/**
 * Parses `git diff -U0` into { lines: Map(absolute path -> Set of new line numbers), added: Set }.
 * Paths in the diff are resolved against `base`.
 */
function parseDiff(text, base = process.cwd()) {
  const lines = new Map();
  const added = new Set();
  let file = null;
  let isNew = false;
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = null;
      isNew = false;
    } else if (line.startsWith('new file mode')) {
      isNew = true;
    } else if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      if (p === '/dev/null') file = null;
      else {
        file = path.resolve(base, p.replace(/^b\//, '').replace(/^"(.*)"$/, '$1'));
        if (!lines.has(file)) lines.set(file, new Set());
        if (isNew) added.add(file);
      }
    } else if (file && line.startsWith('@@')) {
      const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (!m) continue;
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let n = start; n < start + count; n++) lines.get(file).add(n);
    }
  }
  return { lines, added };
}

/** Flattens a violation to its primary location. */
function flatten(v, runDir) {
  const locs = Array.isArray(v.locations) ? v.locations : [];
  const loc = locs[v.primaryLocationIndex || 0] || locs[0] || {};
  return {
    rule: v.rule,
    engine: v.engine,
    severity: Number(v.severity) || 5,
    message: v.message || '',
    resource: (v.resources || [])[0] || '',
    file: loc.file ? path.resolve(runDir || process.cwd(), loc.file) : '',
    line: loc.startLine,
    endLine: loc.endLine,
    col: loc.startColumn,
  };
}

/** True when the finding sits on a line (or in a new file) that the change touches. */
function onChangedLines(f, diff) {
  if (!f.file) return false;
  if (diff.added.has(f.file)) return true;
  const changed = diff.lines.get(f.file);
  if (!changed || !f.line) return false;
  const end = f.endLine && f.endLine >= f.line ? Math.min(f.endLine, f.line + 500) : f.line;
  for (let n = f.line; n <= end; n++) if (changed.has(n)) return true;
  return false;
}

function analyze(results, { scope = 'changed-lines', diff = null, threshold = 2 } = {}) {
  const runDir = results && results.runDir;
  const all = ((results && results.violations) || []).map((v) => flatten(v, runDir));
  const inScope = scope === 'changed-lines' && diff ? all.filter((f) => onChangedLines(f, diff)) : all;
  inScope.sort((a, b) => a.severity - b.severity || a.file.localeCompare(b.file) || (a.line || 0) - (b.line || 0));
  const blocking = threshold == null ? [] : inScope.filter((f) => f.severity <= threshold);
  const counts = SEVERITIES.map((_, i) => inScope.filter((f) => f.severity === i + 1).length);
  return { all, inScope, blocking, counts, outOfScope: all.length - inScope.length, threshold, scope };
}

const MAX_ROWS = 50;
const SCOPE_TEXT = { 'changed-lines': 'lines this change touches', 'changed-files': 'files this change touches', all: 'all source' };

function renderScan(a, ctx = {}) {
  const marker = `<!-- ${MARKER_PREFIX}:scan -->`;
  const footer = [];
  if (ctx.sha) footer.push(`Commit \`${String(ctx.sha).slice(0, 7)}\``);
  if (ctx.runUrl) footer.push(`[Workflow run](${ctx.runUrl})`);
  footer.push('Posted by [sf-devops-kit](https://github.com/aman-dhakar-191/sf-devops-kit)');
  const tail = `\n\n<sub>${footer.join(' · ')}</sub>\n${marker}\n`;
  if (ctx.noChanges) return `### Code scan: nothing to scan ⚪\n\nThis change has no source files to scan.${tail}`;

  const failed = a.blocking.length > 0;
  const parts = [`### Code scan ${failed ? 'failed ❌' : 'passed ✅'}`];
  const facts = [`**Scope:** ${SCOPE_TEXT[a.scope] || a.scope}`];
  if (ctx.rules) facts.push(`**Rules:** ${cell(ctx.rules)}`);
  facts.push(a.threshold == null ? '**Fails at:** never (report only)' : `**Fails at:** ${severityName(a.threshold)} or worse`);
  parts.push(facts.join(' · '));
  parts.push(
    ['| ' + SEVERITIES.join(' | ') + ' |', '|' + SEVERITIES.map(() => '---').join('|') + '|', '| ' + a.counts.join(' | ') + ' |'].join('\n'),
  );
  const link = (f) => {
    const rel = repoPath(f.file, ctx.gitTop);
    const label = `${cell(rel)}${f.line ? `:${f.line}` : ''}`;
    return ctx.blobBase ? `[${label}](${ctx.blobBase}/${encodeURI(rel)}${f.line ? `#L${f.line}` : ''})` : label;
  };
  const row = (f) =>
    `| ${link(f)} | ${f.resource ? `[${cell(f.rule)}](${f.resource})` : cell(f.rule)} | ${severityName(f.severity)} | ${cell(f.message).slice(0, 300)} |`;
  const table = (list) =>
    `| File | Rule | Severity | Finding |\n|---|---|---|---|\n${list.slice(0, MAX_ROWS).map(row).join('\n')}${list.length > MAX_ROWS ? `\n\n…and ${list.length - MAX_ROWS} more; see the workflow log.` : ''}`;
  if (a.blocking.length) parts.push(`#### Findings that fail the scan (${a.blocking.length})\n\n${table(a.blocking)}`);
  const others = a.inScope.filter((f) => !a.blocking.includes(f));
  if (others.length) parts.push(`<details><summary>Other findings (${others.length})</summary>\n\n${table(others)}\n\n</details>`);
  if (!a.inScope.length) parts.push('No findings in scope.');
  if (a.outOfScope > 0) {
    parts.push(`${a.outOfScope} more finding(s) in the changed files are on lines this change did not touch, so they are not counted.`);
  }
  return parts.join('\n\n') + tail;
}

function annotations(a, gitTop) {
  const blocking = new Set(a.blocking);
  return a.inScope.map((f) =>
    annotation(blocking.has(f) ? 'error' : 'warning', {
      file: f.file ? repoPath(f.file, gitTop) : '',
      line: f.line,
      endLine: f.endLine,
      col: f.col,
      title: `${f.engine}/${f.rule} (${severityName(f.severity)})`,
      message: f.message,
    }),
  );
}

function main(args) {
  const scope = args.scope || 'changed-lines';
  const threshold = parseThreshold(args.threshold);
  const noChanges = args['no-changes'] === 'true' || args['no-changes'] === true;
  const results = !noChanges && args.result && fs.existsSync(args.result) ? JSON.parse(fs.readFileSync(args.result, 'utf8')) : {};
  const diff = args.diff && fs.existsSync(args.diff) ? parseDiff(fs.readFileSync(args.diff, 'utf8')) : null;
  const a = analyze(results, { scope, diff, threshold });
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const sha = process.env.KIT_REPORT_SHA || process.env.GITHUB_SHA;
  const ctx = {
    noChanges,
    rules: args.rules,
    gitTop: args['git-top'],
    sha,
    blobBase: server && repo && sha ? `${server}/${repo}/blob/${sha}` : '',
    runUrl: process.env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : '',
  };
  fs.writeFileSync(args.md, renderScan(a, ctx));
  const status = noChanges ? 'NoChanges' : a.blocking.length ? 'Failed' : 'Succeeded';
  const out = { status, violations: a.inScope.length, 'blocking-violations': a.blocking.length };
  const lines = Object.entries(out).map(([k, v]) => `${k}=${v}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  for (const l of lines) console.log(`[sf-devops-kit] output ${l}`);
  if (args.annotate && !noChanges) for (const l of annotations(a, args['git-top'])) console.log(l);
  if (args.summary) fs.writeFileSync(args.summary, JSON.stringify(out));
}

module.exports = { parseThreshold, parseDiff, analyze, renderScan, annotations, onChangedLines, main, SEVERITIES };
