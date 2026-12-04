'use strict';
// Turns `sf project deploy ... --json` output into a short summary and a Markdown
// report used for the pull request comment and the job summary.

const { groupPlan } = require('./plan');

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

/**
 * Coverage gate: every changed Apex class or trigger (test classes aside) must reach the
 * threshold. One with no coverage row has no lines to cover (an interface, say) and passes.
 */
function coverageGate(out, packageTypes = {}, testClasses = [], threshold = 75) {
  const r = normalize(out);
  const tests = new Set(testClasses.map((t) => String(t).toLowerCase()));
  const byName = new Map(r.coverage.map((c) => [String(c.name).toLowerCase(), c]));
  const names = [...(packageTypes.ApexClass || []), ...(packageTypes.ApexTrigger || [])].filter(
    (n) => !tests.has(String(n).toLowerCase()),
  );
  const failed = [];
  const unmeasured = [];
  for (const n of names) {
    const c = byName.get(String(n).toLowerCase());
    if (!c || c.percent == null) unmeasured.push(n);
    else if (c.percent < threshold) failed.push({ name: n, percent: c.percent });
  }
  return { threshold: Number(threshold), checked: names.length, failed, unmeasured };
}

function summarize(out, ctx = {}) {
  const r = normalize(out);
  const cov = deployedCoverage(r.coverage, ctx.packageTypes || {});
  const gate = ctx.gate || null;
  return {
    belowCoverage: gate ? gate.failed.map((f) => f.name).join(',') : '',
    gateFailed: !!(gate && gate.failed.length),
    deletionsBlocked: !!(ctx.guard && ctx.guard.blocked),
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

function listBlock(title, types, open = false) {
  const lines = [];
  for (const [type, members] of Object.entries(types)) {
    for (const m of members) lines.push(`| ${cell(type)} | ${cell(m)} |`);
  }
  if (!lines.length) return '';
  const shown = lines.slice(0, MAX_ROWS);
  const more = lines.length > MAX_ROWS ? `\n\n…and ${lines.length - MAX_ROWS} more.` : '';
  return `<details${open ? ' open' : ''}><summary>${title} (${lines.length})</summary>\n\n| Type | Name |\n|---|---|\n${shown.join('\n')}${more}\n\n</details>`;
}

/** Deploy plan: what the change adds, changes and deletes, grouped by metadata type. */
function planBlock(packageTypes, destructiveTypes, plan, destructiveMode) {
  const rows = groupPlan(packageTypes, destructiveTypes, plan);
  if (!rows.length) return '';
  const total = (k) => rows.reduce((n, r) => n + r[k].length, 0);
  const deletes = destructiveMode === 'none' ? 0 : total('deleted');
  const counts = plan
    ? `Adds ${total('added')}, changes ${total('changed')}, deletes ${deletes}.`
    : `Deploys ${total('added') + total('changed')}, deletes ${deletes}.`;
  const head = plan ? '| Type | New | Changed | Deleted |\n|---|---|---|---|' : '| Type | Deployed | Deleted |\n|---|---|---|';
  const shown = rows.slice(0, MAX_ROWS).map((r) =>
    plan
      ? `| ${cell(r.type)} | ${r.added.length || ''} | ${r.changed.length || ''} | ${r.deleted.length || ''} |`
      : `| ${cell(r.type)} | ${r.added.length + r.changed.length || ''} | ${r.deleted.length || ''} |`,
  );
  const more = rows.length > MAX_ROWS ? `\n\n…and ${rows.length - MAX_ROWS} more types.` : '';
  const members = [];
  for (const r of rows) {
    for (const m of r.added) members.push(`| ${cell(r.type)} | ${cell(m)} | new |`);
    for (const m of r.changed) members.push(`| ${cell(r.type)} | ${cell(m)} | ${plan ? 'changed' : 'deployed'} |`);
  }
  const list = members.length
    ? `\n\n<details><summary>Components to deploy (${members.length})</summary>\n\n| Type | Name | Change |\n|---|---|---|\n${members.slice(0, MAX_ROWS).join('\n')}${members.length > MAX_ROWS ? `\n\n…and ${members.length - MAX_ROWS} more.` : ''}\n\n</details>`
    : '';
  return `#### Deploy plan\n\n${counts}\n\n${head}\n${shown.join('\n')}${more}${list}`;
}

/**
 * ctx: { kind, packageTypes, destructiveTypes, destructiveMode, selection, coverageThreshold,
 *        quickDeployable, meta, against, sha, runUrl, note, noChanges }
 */
function renderReport(out, ctx = {}) {
  const kind = ctx.kind || 'validation';
  const marker = `<!-- ${MARKER_PREFIX}:${ctx.markerKind || (kind === 'validation' ? 'validate' : 'deploy')} -->`;
  const metaLine = [
    ctx.meta ? `<!-- ${MARKER_PREFIX}:meta ${JSON.stringify(ctx.meta)} -->` : '',
    ctx.against ? `<!-- ${MARKER_PREFIX}:against ${JSON.stringify(ctx.against)} -->` : '',
  ].filter(Boolean).join('\n');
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

  const gate = ctx.gate || null;
  const guard = ctx.guard || null;
  const held = r.success && ((gate && gate.failed.length) || (guard && guard.blocked));
  const verdict = held ? 'blocked ⛔' : r.success ? 'passed ✅' : r.status === 'Canceled' ? 'canceled ⚪' : 'failed ❌';
  parts.push(`### ${title} ${verdict}`);
  const facts = [`**Status:** ${cell(r.status)}`];
  if (r.id) facts.push(`**Job ID:** \`${cell(r.id)}\``);
  if (ctx.testLevel) facts.push(`**Test level:** ${cell(ctx.testLevel)}`);
  parts.push(facts.join(' · '));
  if (ctx.note) parts.push(ctx.note);
  if (held) parts.push('Salesforce accepted the change, but a check below needs attention before this can merge.');
  if (guard && guard.count) {
    parts.push(
      guard.blocked
        ? `**Deletions need approval:** this change deletes ${guard.count} component(s), listed below. Add the \`${cell(guard.label)}\` label to the pull request to approve them, then run this check again.`
        : `**Deletions approved:** ${guard.count} component(s) will be deleted; the pull request has the \`${cell(guard.label)}\` label.`,
    );
  }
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

  if (gate && r.success) {
    if (gate.failed.length) {
      const rows = gate.failed.map((f) => `| ${cell(f.name)} | ${f.percent}% |`);
      parts.push(`#### Coverage gate ❌\n\nThese changed classes are under ${gate.threshold}%:\n\n| Class | Coverage |\n|---|---|\n${rows.join('\n')}`);
    } else if (gate.checked) {
      parts.push(`**Coverage gate:** every changed class is at or above ${gate.threshold}% ✅`);
    }
  }

  if (sel.testLevel) {
    const lines = [`Why: ${cell(sel.reason)}`];
    for (const [component, picks] of Object.entries(sel.reasons || {})) {
      lines.push(`- **${cell(component)}** → ${picks.map(cell).join(', ')}`);
    }
    for (const n of sel.notes || []) lines.push(`- ${cell(n)}`);
    parts.push(`<details><summary>How tests were chosen</summary>\n\n${lines.join('\n')}\n\n</details>`);
  }

  const plan = planBlock(ctx.packageTypes || {}, ctx.destructiveTypes || {}, ctx.plan, ctx.destructiveMode);
  if (plan) parts.push(plan);
  const destructive = listBlock(
    `Deletions, ${ctx.destructiveMode === 'pre' ? 'before' : 'after'} the deploy`,
    ctx.destructiveTypes || {},
    guard && guard.blocked,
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

module.exports = { normalize, summarize, renderReport, parseMeta, deployedCoverage, coverageGate, planBlock, cell, MARKER_PREFIX };
