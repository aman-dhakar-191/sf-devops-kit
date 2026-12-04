'use strict';
// Turns `sf project deploy ... --json` output into a short summary and a Markdown
// report used for the pull request comment and the job summary.

const MARKER_PREFIX = 'sf-devops-kit';
const MAX_ROWS = 50;

const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const num = (x) => (x == null || x === '' ? 0 : Number(x) || 0);

function cell(s) {
  return String(s == null ? '' : s)
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .trim();
}

function pct(covered, total) {
  if (!total) return null;
  return Math.round((covered / total) * 1000) / 10;
}

/** Normalises the CLI JSON (success or error shape) into one flat object. */
function normalize(out) {
  out = out || {};
  const result = out.result && typeof out.result === 'object' ? out.result : out.data && typeof out.data === 'object' ? out.data : {};
  const details = result.details || {};
  const rtr = details.runTestResult || {};
  const componentFailures = arr(details.componentFailures);
  const coverage = arr(rtr.codeCoverage).map((c) => {
    const total = num(c.numLocations);
    const uncovered = num(c.numLocationsNotCovered);
    return { name: c.name, type: c.type || '', total, covered: total - uncovered, percent: pct(total - uncovered, total) };
  });
  let status = result.status || (out.status === 0 ? 'Succeeded' : 'Error');
  if (!result.status && out.status !== 0) status = 'Error';
  const success = result.success === true || result.success === 'true' || status === 'Succeeded';
  return {
    id: result.id || '',
    status,
    success,
    message: out.status === 0 ? '' : out.message || result.errorMessage || '',
    componentsDeployed: num(result.numberComponentsDeployed),
    componentsTotal: num(result.numberComponentsTotal),
    componentErrors: componentFailures.filter((f) => f.problemType !== 'Warning'),
    componentWarnings: componentFailures.filter((f) => f.problemType === 'Warning'),
    testsRun: num(rtr.numTestsRun || result.numberTestsCompleted),
    testsFailed: num(rtr.numFailures || result.numberTestErrors),
    testFailures: arr(rtr.failures),
    coverage,
    coverageWarnings: arr(rtr.codeCoverageWarnings),
  };
}

/** Coverage of the Apex that is being deployed (falls back to everything the tests touched). */
function deployedCoverage(coverage, packageTypes) {
  const names = new Set([...(packageTypes.ApexClass || []), ...(packageTypes.ApexTrigger || [])].map((n) => n.toLowerCase()));
  const relevant = names.size ? coverage.filter((c) => names.has(String(c.name).toLowerCase())) : coverage;
  const total = relevant.reduce((n, c) => n + c.total, 0);
  const covered = relevant.reduce((n, c) => n + c.covered, 0);
  return { rows: relevant, percent: pct(covered, total) };
}

function summarize(out, ctx = {}) {
  const r = normalize(out);
  const cov = deployedCoverage(r.coverage, ctx.packageTypes || {});
  return {
    jobId: r.id,
    status: r.status,
    success: r.success,
    testsRun: r.testsRun,
    testsFailed: r.testsFailed,
    coverage: cov.percent == null ? '' : String(cov.percent),
    componentsDeployed: r.componentsDeployed,
    componentErrors: r.componentErrors.length,
    message: r.message,
  };
}

const TITLES = {
  validation: 'Salesforce validation',
  deploy: 'Salesforce deployment',
  'quick-deploy': 'Salesforce quick deploy',
  'dry-run': 'Salesforce deployment (dry run)',
};

function listBlock(title, types) {
  const lines = [];
  for (const [type, members] of Object.entries(types)) {
    for (const m of members) lines.push(`| ${cell(type)} | ${cell(m)} |`);
  }
  if (!lines.length) return '';
  const shown = lines.slice(0, MAX_ROWS);
  const more = lines.length > MAX_ROWS ? `\n\n…and ${lines.length - MAX_ROWS} more.` : '';
  return `<details><summary>${title} (${lines.length})</summary>\n\n| Type | Name |\n|---|---|\n${shown.join('\n')}${more}\n\n</details>`;
}

/**
 * ctx: { kind, packageTypes, destructiveTypes, destructiveMode, selection, coverageThreshold,
 *        quickDeployable, meta, sha, runUrl, note, noChanges }
 */
function renderReport(out, ctx = {}) {
  const kind = ctx.kind || 'validation';
  const marker = `<!-- ${MARKER_PREFIX}:${ctx.markerKind || (kind === 'validation' ? 'validate' : 'deploy')} -->`;
  const metaLine = ctx.meta ? `<!-- ${MARKER_PREFIX}:meta ${JSON.stringify(ctx.meta)} -->` : '';
  const footer = [];
  if (ctx.sha) footer.push(`Commit \`${String(ctx.sha).slice(0, 7)}\``);
  if (ctx.runUrl) footer.push(`[Workflow run](${ctx.runUrl})`);
  footer.push('Posted by [sf-devops-kit](https://github.com/aman-dhakar-191/sf-devops-kit)');
  const tail = `\n\n<sub>${footer.join(' · ')}</sub>\n${marker}\n${metaLine}`.trimEnd() + '\n';
  const title = TITLES[kind] || TITLES.validation;

  if (ctx.noChanges) {
    return `### ${title}: nothing to deploy ⚪\n\nThis change has no Salesforce metadata to ${kind === 'validation' ? 'validate' : 'deploy'}.${tail}`;
  }

  const r = normalize(out);
  const threshold = Number(ctx.coverageThreshold || 75);
  const cov = deployedCoverage(r.coverage, ctx.packageTypes || {});
  const sel = ctx.selection || {};
  const parts = [];

  const verdict = r.success ? 'passed ✅' : r.status === 'Canceled' ? 'canceled ⚪' : 'failed ❌';
  parts.push(`### ${title} ${verdict}`);
  const facts = [`**Status:** ${cell(r.status)}`];
  if (r.id) facts.push(`**Job ID:** \`${cell(r.id)}\``);
  if (ctx.testLevel) facts.push(`**Test level:** ${cell(ctx.testLevel)}`);
  parts.push(facts.join(' · '));
  if (ctx.note) parts.push(ctx.note);
  if (!r.success && r.message && !r.componentErrors.length && !r.testFailures.length) {
    parts.push(`> ${cell(r.message).slice(0, 1500)}`);
  }

  const covText = cov.percent == null ? 'n/a' : `${cov.percent}%${cov.percent < threshold ? ' ⚠️' : ''}`;
  parts.push(
    [
      '| Components | Errors | Tests run | Tests failed | Coverage of changed Apex |',
      '|---|---|---|---|---|',
      `| ${r.componentsDeployed}/${r.componentsTotal} | ${r.componentErrors.length} | ${r.testsRun} | ${r.testsFailed} | ${covText} |`,
    ].join('\n'),
  );

  if (r.componentErrors.length) {
    const rows = r.componentErrors
      .slice(0, MAX_ROWS)
      .map((f) => `| ${cell(f.componentType)} | ${cell(f.fullName)} | ${cell(f.lineNumber ? `${f.lineNumber}:${f.columnNumber || ''}` : '')} | ${cell(f.problem)} |`);
    const more = r.componentErrors.length > MAX_ROWS ? `\n\n…and ${r.componentErrors.length - MAX_ROWS} more.` : '';
    parts.push(`#### Component errors\n\n| Type | Name | Line | Problem |\n|---|---|---|---|\n${rows.join('\n')}${more}`);
  }

  if (r.testFailures.length) {
    const rows = r.testFailures.slice(0, MAX_ROWS).map((f) => {
      const where = `${f.name || ''}${f.methodName ? `.${f.methodName}` : ''}`;
      const stack = f.stackTrace ? ` <br><sub>${cell(f.stackTrace).slice(0, 300)}</sub>` : '';
      return `| ${cell(where)} | ${cell(f.message).slice(0, 500)}${stack} |`;
    });
    const more = r.testFailures.length > MAX_ROWS ? `\n\n…and ${r.testFailures.length - MAX_ROWS} more.` : '';
    parts.push(`#### Test failures\n\n| Test | Message |\n|---|---|\n${rows.join('\n')}${more}`);
  }

  if (cov.rows.length) {
    const rows = [...cov.rows]
      .sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101))
      .slice(0, MAX_ROWS)
      .map((c) => `| ${cell(c.name)} | ${c.percent == null ? 'n/a' : `${c.percent}%`}${c.percent != null && c.percent < threshold ? ' ⚠️' : ''} | ${c.covered}/${c.total} |`);
    parts.push(`<details${cov.percent != null && cov.percent < threshold ? ' open' : ''}><summary>Code coverage (${cov.rows.length} ${cov.rows.length === 1 ? 'class' : 'classes'}, target ${threshold}%)</summary>\n\n| Class | Coverage | Lines |\n|---|---|---|\n${rows.join('\n')}\n\n</details>`);
  }

  if (r.coverageWarnings.length) {
    const lines = r.coverageWarnings.slice(0, 20).map((w) => `- ${cell(w.name ? `${w.name}: ` : '')}${cell(w.message)}`);
    parts.push(`#### Coverage warnings\n\n${lines.join('\n')}`);
  }

  if (sel.testLevel) {
    const lines = [`Why: ${cell(sel.reason)}`];
    for (const [component, picks] of Object.entries(sel.reasons || {})) {
      lines.push(`- **${cell(component)}** → ${picks.map(cell).join(', ')}`);
    }
    for (const n of sel.notes || []) lines.push(`- ${cell(n)}`);
    parts.push(`<details><summary>How tests were chosen</summary>\n\n${lines.join('\n')}\n\n</details>`);
  }

  const changed = listBlock('Changed metadata', ctx.packageTypes || {});
  if (changed) parts.push(changed);
  const destructive = listBlock(
    `Deletions, ${ctx.destructiveMode === 'pre' ? 'before' : 'after'} the deploy`,
    ctx.destructiveTypes || {},
  );
  if (destructive) parts.push(destructive);
  if (r.componentWarnings.length) parts.push(`${r.componentWarnings.length} component warning(s) were reported; see the workflow log.`);

  if (kind === 'validation' && r.success) {
    parts.push(
      ctx.quickDeployable
        ? 'When this pull request is merged, the deploy job can **quick deploy** this validation without rerunning tests. Salesforce keeps it for 10 days, and a new commit on this branch or on the base branch makes it stale.'
        : 'This validation ran no Apex tests, so Salesforce does not allow a quick deploy of it; the deploy job will run a normal delta deploy.',
    );
  }

  return parts.join('\n\n') + tail;
}

/** Reads the JSON meta block back out of a comment body. */
function parseMeta(body) {
  const m = String(body || '').match(/<!-- sf-devops-kit:meta (\{[\s\S]*?\}) -->/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

module.exports = { normalize, summarize, renderReport, parseMeta, deployedCoverage, MARKER_PREFIX };
