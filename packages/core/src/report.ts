// Plain-text report for a terminal, in the shape the v3 doc shows.
import { coveragePercent } from './org.js';
import { CheckResult, DeployResult, Finding } from './run.js';
import { countMembers } from './util.js';

const indent = (text: string, pad = '    ') => text.split('\n').map((l) => pad + l).join('\n');

function finding(mark: string, f: Finding): string {
  const lines = [`${mark} ${f.message}`];
  if (f.detail) lines.push(indent(f.detail));
  if (f.hint) lines.push(indent(f.hint));
  return lines.join('\n');
}

export function formatCheck(r: CheckResult | DeployResult): string {
  const out: string[] = [];
  const range = r.full
    ? `Full source (no earlier deploy or baseline for this org)`
    : `Delta ${r.from?.slice(0, 7)}..${r.dirty ? 'working tree' : r.to.slice(0, 7)}${r.fromBaseline ? ' since your baseline' : ''}`;
  out.push(`${range}: ${countMembers(r.deploy)} to deploy, ${countMembers(r.destroy)} to delete`);
  for (const w of r.deltaWarnings) out.push(`! ${w}`);
  if (r.tests.testLevel) out.push(`Tests: ${r.tests.testLevel}${r.tests.tests.length ? ` (${r.tests.tests.join(', ')})` : ''}. ${r.tests.reason}`);
  out.push('');
  for (const b of r.blocking) out.push(finding('✗', b), '');
  for (const w of r.warnings) out.push(finding('!', w), '');
  if (r.guard?.cleared.length) out.push(`Checked and fine: ${r.guard.cleared.join(', ')} (dates moved, contents match)`, '');
  if (r.seen.length) out.push(`${r.seen.length} change(s) made outside the tool since the last read were added to the activity log.`, '');
  const nBlock = r.blocking.length;
  const nWarn = r.warnings.filter((w) => w.kind !== 'note').length;
  const d = r as DeployResult;
  let tail: string;
  if ('deployed' in d) {
    if (nBlock) tail = 'Nothing deployed.';
    else if (d.dryRun) tail = 'Dry run: nothing deployed.';
    else if (!d.outcome) tail = 'Nothing to deploy.';
    else if (d.outcome.success) tail = `${d.checkOnly ? 'Validation passed' : 'Deployed'} (job ${d.outcome.jobId}).${d.tag ? ` Tagged ${d.tag}.` : ''}`;
    else tail = `${d.checkOnly ? 'Validation' : 'Deploy'} failed (job ${d.outcome.jobId || 'unknown'}, ${d.outcome.status}):\n${indent([...d.outcome.errors, ...(d.outcome.testFailures || [])].slice(0, 20).join('\n'))}`;
  } else tail = nBlock ? 'Nothing deployed.' : 'Ready to deploy.';
  const coverage = d.outcome?.coverage || [];
  if (coverage.length) out.push(`Coverage: ${coveragePercent(coverage)}%`, ...coverage.map((c) => `    ${c.name} ${coveragePercent([c])}% (${c.covered} of ${c.total} lines)`), '');
  out.push(`${nBlock} blocking, ${nWarn} warning${nWarn === 1 ? '' : 's'}. ${tail}`);
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** 0 clean, 1 a check blocked or the deploy failed. Tool errors exit 2 in the front end. */
export function exitCode(r: CheckResult | DeployResult): number {
  if (r.blocking.length) return 1;
  const d = r as DeployResult;
  if (d.outcome && !d.outcome.success) return 1;
  return 0;
}
