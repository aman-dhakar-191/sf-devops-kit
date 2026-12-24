// What the sidebar shows, as plain data. The extension turns these nodes into tree items.
import { componentsText, coveragePercent, failureText, testsText } from '@sf-devops-kit/core';
import type { ActivityEntry, BackupResult, CheckResult, DeployFailure, DeployProgress, DeployResult, Finding } from '@sf-devops-kit/core';

export type Node = {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  /** A codicon name, such as shield or cloud-upload. */
  icon?: string;
  /** A theme color id for the icon, such as errorForeground. */
  color?: string;
  command?: { command: string; title: string; arguments?: unknown[] };
  contextValue?: string;
  children?: Node[];
  expanded?: boolean;
};

export type LastRun = { action: 'check' | 'deploy'; at: string; result: CheckResult | DeployResult; org?: string };

export type StatusInput = {
  configured: boolean;
  configError?: string;
  /** The extension's own version. */
  version?: string;
  org?: string;
  orgSource: 'picked' | 'config' | 'sf';
  entries: ActivityEntry[];
  chain?: { ok: boolean; brokenAt?: number; reason?: string };
  lastRun?: LastRun;
  running?: string;
  /** What the running command is doing now. */
  step?: string;
  /** Where the running deploy stands. */
  live?: DeployProgress;
  /** Opens the place a deploy error points to, when it points anywhere. */
  openFailure?: (failure: DeployFailure) => Node['command'] | undefined;
  /** Components changed on disk outside noctan and not yet recorded. */
  outside?: string[];
  /** Opens a component's file, when it has one. */
  openFor?: (key: string) => Node['command'] | undefined;
  now?: Date;
  backup?: {
    last?: BackupResult;
    /** How many Type:Name or Type:* entries are chosen. */
    chosen: number;
    /** "every 60 min", or empty when nothing is scheduled. */
    schedule: string;
    /** Opens your file beside the org's copy. */
    openKept: (file: string, orgCopy: string) => Node['command'];
  };
};

const short = (sha?: string) => (sha ? sha.slice(0, 7) : '');

export function ago(iso: string, now = new Date()): string {
  const s = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} day${d === 1 ? '' : 's'} ago`;
  return iso.slice(0, 10);
}

function when(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
}

/** Does this entry belong to the org the user is working with? */
function forOrg(e: ActivityEntry, org?: string): boolean {
  if (!org) return true;
  const o = org.toLowerCase();
  return [e.alias, e.user].some((v) => v && v.toLowerCase() === o) || !e.alias;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function findingNode(f: Finding, i: number, blocking: boolean, openFor?: StatusInput['openFor']): Node {
  return {
    id: `finding:${i}:${f.key || f.message}`,
    label: f.message,
    description: f.detail ? f.detail.split('\n')[0] : undefined,
    tooltip: [f.message, f.detail, f.hint].filter(Boolean).join('\n\n'),
    icon: blocking ? 'error' : f.kind === 'note' ? 'info' : 'warning',
    color: blocking ? 'errorForeground' : f.kind === 'note' ? undefined : 'list.warningForeground',
    command: f.key ? openFor?.(f.key) : undefined,
    contextValue: f.kind === 'overwrite' ? 'noctan.finding.overwrite' : 'noctan.finding',
  };
}

function failureNode(f: DeployFailure, id: string, open?: StatusInput['openFailure'], oneClass = false): Node {
  // The sidebar is narrow: the method and its message matter, and the icon already says it failed.
  const label = f.kind === 'test' ? (oneClass ? `${f.method}` : `${f.name}.${f.method}`) : f.kind === 'coverage' ? `Coverage: ${f.name || 'the org'}` : f.name ? `${f.name}${f.line ? ` line ${f.line}` : ''}` : 'Deploy error';
  return {
    id,
    label,
    description: f.message.split('\n')[0],
    tooltip: [failureText(f), f.stackTrace].filter(Boolean).join('\n\n'),
    icon: f.warning ? 'warning' : 'error',
    color: f.warning ? 'list.warningForeground' : 'errorForeground',
    command: open?.(f),
  };
}

/** The class is left out of the rows when every failed test is in the same one. */
function failureNodes(failures: DeployFailure[], prefix: string, open?: StatusInput['openFailure']): Node[] {
  const oneClass = new Set(failures.filter((f) => f.kind === 'test').map((f) => f.name)).size === 1;
  return failures.map((f, i) => failureNode(f, `${prefix}:${i}`, open, oneClass));
}

/** Component and test progress of a running deploy, then what has gone wrong so far. */
function liveNodes(p: DeployProgress, open?: StatusInput['openFailure']): Node[] {
  const out: Node[] = [];
  if (p.status === 'Pending') out.push({ id: 'live:pending', label: 'Waiting for the org to start', icon: 'watch' });
  else {
    out.push({
      id: 'live:components',
      label: 'Components',
      description: componentsText(p),
      icon: p.componentErrors ? 'error' : 'package',
      color: p.componentErrors ? 'errorForeground' : undefined,
    });
    if (p.testsTotal)
      out.push({ id: 'live:tests', label: 'Tests', description: testsText(p), icon: p.testErrors ? 'error' : 'beaker', color: p.testErrors ? 'errorForeground' : undefined });
    if (p.detail) out.push({ id: 'live:detail', label: p.detail, icon: 'arrow-right' });
  }
  return [...out, ...failureNodes(p.failures, 'live:failure', open)];
}

function backupNode(b: NonNullable<StatusInput['backup']>, now: Date): Node {
  const schedule = b.schedule ? `Runs ${b.schedule} while VS Code is open.` : 'No schedule set (settings: noctan.backup).';
  if (!b.chosen)
    return {
      id: 'backup',
      label: 'Backup',
      description: 'choose what to back up',
      tooltip: schedule,
      icon: 'archive',
      command: { command: 'noctan.chooseBackup', title: 'Choose What to Back Up' },
    };
  const last = b.last;
  if (!last)
    return { id: 'backup', label: 'Backup', description: 'none yet: click to back up', tooltip: schedule, icon: 'archive', command: { command: 'noctan.backup', title: 'Back Up Now' } };
  const parts = [ago(last.at, now), plural(last.components.length, 'component')];
  if (last.updated.length) parts.push(`${last.updated.length} updated`);
  if (last.added.length) parts.push(`${last.added.length} added`);
  if (last.kept.length) parts.push(`${last.kept.length} kept as yours`);
  return {
    id: 'backup',
    label: 'Backup',
    description: parts.join(', '),
    tooltip: `${when(last.at)} from ${last.alias || 'the org'}\nCopy in ${last.dir}\n${schedule}`,
    icon: 'archive',
    color: last.kept.length ? 'list.warningForeground' : undefined,
    children: last.kept.map((k, i) => ({
      id: `backup-kept:${i}:${k.file}`,
      label: k.file.split('/').pop() as string,
      description: k.reason,
      tooltip: `${k.file}\n${k.reason}\nOrg's copy: ${k.orgCopy}`,
      icon: 'diff',
      color: 'list.warningForeground',
      command: b.openKept(k.file, k.orgCopy),
    })),
  };
}

export function statusNodes(s: StatusInput): Node[] {
  const now = s.now || new Date();
  const nodes: Node[] = [];
  if (s.running)
    nodes.push(
      s.live
        ? { id: `running:${s.live.jobId || 'deploy'}`, label: s.running, description: s.live.status, icon: 'sync~spin', children: liveNodes(s.live, s.openFailure), expanded: true }
        : { id: 'running', label: s.running, description: s.step, tooltip: s.step, icon: 'sync~spin' },
    );
  if (s.configError) nodes.push({ id: 'config-error', label: '.sf-devops-kit.yml has a problem', description: s.configError, tooltip: s.configError, icon: 'error', color: 'errorForeground' });

  nodes.push({
    id: 'org',
    label: 'Org',
    description: s.org ? `${s.org}${s.orgSource === 'config' ? ' (default-org)' : ''}` : 'your sf default org',
    tooltip: 'Click to choose the org noctan checks and deploys to.',
    icon: 'organization',
    command: { command: 'noctan.selectOrg', title: 'Choose Target Org' },
  });

  const mine = s.entries.filter((e) => forOrg(e, s.org));
  const lastDeploy = [...mine].reverse().find((e) => e.action === 'deploy' && e.status === 'Succeeded' && !e.checkOnly);
  nodes.push(
    lastDeploy
      ? {
          id: 'last-deploy',
          label: 'Last deploy',
          description: `${ago(lastDeploy.at, now)}, ${plural((lastDeploy.components || []).length, 'component')}, ${short(lastDeploy.to)}${lastDeploy.dirty ? '+uncommitted' : ''}`,
          tooltip: `${when(lastDeploy.at)} to ${lastDeploy.alias || 'the org'} by ${lastDeploy.user || 'unknown'}\nCommit ${lastDeploy.to}\n\nThe next delta starts here.`,
          icon: 'cloud-upload',
        }
      : {
          id: 'last-deploy',
          label: 'Last deploy',
          description: mine.some((e) => e.action === 'baseline' && e.status === 'Succeeded')
            ? 'none yet: the next deploy starts from your baseline'
            : 'none yet: the next deploy sends the whole source',
          icon: 'cloud-upload',
        },
  );

  if (s.lastRun) {
    const r = s.lastRun.result;
    const nBlock = r.blocking.length;
    const warnings = r.warnings.filter((w) => w.kind !== 'note');
    const d = r as DeployResult;
    let state: string;
    if (s.lastRun.action === 'deploy' && 'deployed' in d && !nBlock) {
      if (d.outcome && !d.outcome.success) state = `${d.checkOnly ? 'validation' : 'deploy'} failed`;
      else if (d.outcome) state = d.checkOnly ? 'validated' : 'deployed';
      else state = d.dryRun ? 'dry run' : 'nothing to deploy';
    } else state = nBlock ? `blocked: ${plural(nBlock, 'problem')}` : 'clean';
    const failed = d.outcome && !d.outcome.success ? d.outcome.failures || [] : [];
    const children = [
      ...failureNodes(failed, 'failure', s.openFailure),
      ...r.blocking.map((f, i) => findingNode(f, i, true, s.openFor)),
      ...r.warnings.map((f, i) => findingNode(f, i + r.blocking.length, false, s.openFor)),
    ];
    const failedTests = failed.filter((f) => f.kind === 'test').length;
    if (failedTests) state += `: ${plural(failedTests, 'test')}`;
    const coverage = d.outcome?.coverage || [];
    if (coverage.length) state += `, ${coveragePercent(coverage)}% coverage`;
    children.push(
      ...coverage.map((c) => ({
        id: `coverage:${c.name}`,
        label: c.name,
        description: `${coveragePercent([c])}% covered (${c.covered} of ${c.total} lines)`,
        tooltip: `Apex coverage of ${c.name} from the tests this run ran.`,
        icon: coveragePercent([c]) < 75 ? 'warning' : 'beaker',
        color: coveragePercent([c]) < 75 ? 'list.warningForeground' : undefined,
        command: s.openFor?.(`ApexClass:${c.name}`) || s.openFor?.(`ApexTrigger:${c.name}`),
        contextValue: 'noctan.coverage',
      })),
    );
    nodes.push({
      id: 'last-run',
      label: s.lastRun.action === 'check' ? 'Last check' : d.checkOnly ? 'Last validation' : 'Last deploy run',
      description: `${state}, ${plural(warnings.length, 'warning')}, ${ago(s.lastRun.at, now)}`,
      tooltip: `${Object.values(r.deploy).flat().length} to deploy, ${Object.values(r.destroy).flat().length} to delete${r.tests.testLevel ? `\nTests: ${r.tests.testLevel}` : ''}`,
      icon: nBlock || (d.outcome && !d.outcome.success) ? 'error' : 'pass',
      color: nBlock || (d.outcome && !d.outcome.success) ? 'errorForeground' : 'testing.iconPassed',
      children,
      expanded: nBlock > 0 || failed.length > 0 || coverage.length > 0,
    });
  } else {
    const last = [...mine].reverse().find((e) => e.action === 'check' || e.action === 'deploy');
    if (last) {
      const blocking = last.blocking || [];
      nodes.push({
        id: 'last-run',
        label: last.action !== 'deploy' ? 'Last check' : last.checkOnly ? 'Last validation' : 'Last deploy run',
        description: `${(last.status || '').toLowerCase()}, ${ago(last.at, now)}`,
        tooltip: `From the activity log: ${when(last.at)} by ${last.user || 'unknown'}`,
        icon: last.status === 'Blocked' || last.status === 'Failed' || last.status === 'Error' ? 'error' : 'pass',
        children: [...blocking, ...(last.status !== 'Succeeded' && last.message ? last.message.split('\n') : [])].map((m, i) => ({
          id: `logged-block:${i}`,
          label: m,
          tooltip: m,
          icon: 'error',
          color: 'errorForeground',
        })),
      });
    }
  }

  if (s.backup) nodes.push(backupNode(s.backup, now));

  if (s.outside?.length) {
    nodes.push({
      id: 'outside',
      label: `${plural(s.outside.length, 'component')} changed outside noctan`,
      description: 'click to record as in step',
      tooltip: `${s.outside.join('\n')}\n\nThese changed on disk outside the editor, as a retrieve does. Record them only if they came from ${s.org || 'this org'}.`,
      icon: 'cloud-download',
      color: 'list.warningForeground',
      command: { command: 'noctan.baseline', title: 'Record as in step', arguments: [{ keys: s.outside }] },
    });
  }

  if (s.version) nodes.push({ id: 'version', label: 'noctan', description: `version ${s.version}`, tooltip: 'The version of this extension. For the sf plugin, run: sf plugins', icon: 'info' });

  if (s.chain && !s.chain.ok) {
    nodes.push({
      id: 'chain',
      label: 'Activity log was changed by hand',
      description: s.chain.brokenAt ? `at line ${s.chain.brokenAt}` : s.chain.reason,
      tooltip: s.chain.reason,
      icon: 'warning',
      color: 'list.warningForeground',
    });
  }
  return nodes;
}

const ICONS: Record<string, string> = {
  init: 'gear',
  check: 'shield',
  deploy: 'cloud-upload',
  retrieve: 'cloud-download',
  backup: 'archive',
  baseline: 'pin',
  log: 'history',
  'seen-in-org': 'eye',
};

/** One line per entry, for the output channel. Same shape as `sf noctan log`. */
export function activityLine(e: ActivityEntry): string {
  const at = when(e.at);
  const who = e.changedBy || e.user || '';
  const where = e.alias || '';
  switch (e.action) {
    case 'seen-in-org':
      return `${at}  seen      ${where}  ${e.component || e.detail || ''} changed by ${who} at ${e.changedAt || '?'} (${e.source})`;
    case 'deploy':
      return `${at}  ${e.checkOnly ? 'validate' : 'deploy  '}  ${where}  ${e.status}  ${(e.components || []).length} component(s), ${(e.deleted || []).length} deleted  ${short(e.to)}${e.dirty ? '+uncommitted' : ''}  by ${who}${e.overrides?.length ? `  [${e.overrides.join(', ')}]` : ''}`;
    default:
      return `${at}  ${e.action.padEnd(9)} ${where}  ${e.status || ''}  ${e.message || (e.components || []).join(', ')}  by ${who}`;
  }
}

function activityLabel(e: ActivityEntry): string {
  const org = e.alias || 'the org';
  switch (e.action) {
    case 'deploy':
      if (e.status === 'Succeeded') return `${e.checkOnly ? 'Validated on' : 'Deployed to'} ${org}`;
      if (e.status === 'Blocked') return `Deploy to ${org} blocked`;
      if (e.status === 'DryRun') return `Dry run on ${org}`;
      if (e.status === 'NothingToDeploy') return `Nothing to deploy to ${org}`;
      return `${e.checkOnly ? 'Validation' : 'Deploy'} to ${org} ${(e.status || 'failed').toLowerCase()}`;
    case 'check':
      return `Check on ${org}: ${(e.status || '').toLowerCase()}`;
    case 'retrieve':
      return `Retrieved from ${org}`;
    case 'backup':
      return e.status === 'Succeeded' ? `Backed up ${org}` : `Backup of ${org} failed`;
    case 'baseline':
      return `Baseline of ${org}`;
    case 'init':
      return 'Set up';
    case 'log':
      return `Read ${org} for outside changes`;
    case 'seen-in-org':
      return `Seen in ${org}: ${e.component || e.detail || 'a change'}`;
    default:
      return e.action;
  }
}

/** The activity log, newest first. */
export function activityNodes(entries: ActivityEntry[], now = new Date(), limit = 200): Node[] {
  const out: Node[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    const e = entries[i];
    const bad = e.status === 'Blocked' || e.status === 'Failed' || e.status === 'Error';
    const who = e.action === 'seen-in-org' ? e.changedBy : e.user;
    const parts: string[] = [];
    if (e.components?.length) parts.push(plural(e.components.length, 'component'));
    if (e.deleted?.length) parts.push(`${e.deleted.length} deleted`);
    out.push({
      id: `activity:${i}:${e.at}`,
      command: { command: 'noctan.showRun', title: 'Show Details', arguments: [i] },
      label: activityLabel(e),
      description: [ago(e.action === 'seen-in-org' && e.changedAt ? e.changedAt : e.at, now), who, ...parts].filter(Boolean).join(', '),
      tooltip: [
        activityLine(e),
        e.components?.length ? `\nComponents:\n${e.components.join('\n')}` : '',
        e.blocking?.length ? `\nBlocked by:\n${e.blocking.join('\n')}` : '',
        e.message ? `\n${e.message}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      icon: ICONS[e.action] || 'circle-outline',
      color: bad ? 'errorForeground' : e.action === 'seen-in-org' ? 'list.warningForeground' : undefined,
    });
  }
  return out;
}

/** Everything the log holds about one run, as Markdown. A backup also shows its report. */
export function runDetails(e: ActivityEntry, report?: BackupResult): string {
  const out = [`# ${activityLabel(e)}`, ''];
  const row = (name: string, value: unknown) => {
    if (value !== undefined && value !== '' && value !== null) out.push(`- **${name}:** ${String(value)}`);
  };
  const local = (iso?: string) => (iso ? `${new Date(iso).toLocaleString()} (${when(iso)})` : undefined);
  const list = (title: string, items: string[] | undefined) => {
    if (items?.length) out.push('', `## ${title} (${items.length})`, '', ...items.map((x) => `- ${x.split('\n').join(' ')}`));
  };
  const done = e.action === 'deploy' && e.status === 'Succeeded' && !e.checkOnly;
  row('Time', local(e.at));
  row('Finished', local(e.finishedAt));
  row('Action', e.checkOnly ? 'validate' : e.action);
  row('Status', e.status);
  row('User', e.user);
  row('Org', [e.alias, e.orgId].filter(Boolean).join(', '));
  if (e.action === 'seen-in-org') {
    row('Component', e.component);
    row('What', e.detail);
    row('Changed by', e.changedBy);
    row('Changed at', local(e.changedAt));
    row('Found through', e.source);
  }
  row('Commit', e.to ? `${e.from ? `${short(e.from)}..` : ''}${short(e.to)}${e.dirty ? ' plus uncommitted work' : ''}` : undefined);
  row('Job ID', e.jobId);
  row('Tag', e.tag);
  row('Tests', e.testLevel);
  row('Why those tests', e.testReason);
  row('Tests run', e.testsRun);
  row('Components the org deployed', e.componentsDeployed);
  list('Coverage', e.coverage?.map((c) => `${c.name}: ${coveragePercent([c])}% (${c.covered} of ${c.total} lines)`));
  list('Test classes', e.tests);
  list(done ? 'Deployed' : 'Components', e.components);
  list(done ? 'Deleted' : 'To delete', e.deleted);
  list('Allowed by you', e.overrides);
  list('Blocked by', e.blocking);
  list('Warnings', e.warnings);
  if (e.message) out.push('', e.status === 'Succeeded' ? '## Result' : '## Errors', '', ...e.message.split('\n').map((l) => `- ${l}`));
  if (report) {
    out.push('', '## Backup report', '');
    row('Folder', report.dir);
    row('Files already the same', report.unchanged);
    list('Updated from the org', report.updated);
    list('New from the org', report.added);
    list('Left as yours', report.kept.map((k) => `${k.file}: ${k.reason}`));
    list('Not in the org, or not returned', report.missing);
    list('Notes', report.notes);
  } else if (e.action === 'backup' && e.status === 'Succeeded') out.push('', "This backup's report is no longer on disk.");
  return out.join('\n') + '\n';
}
