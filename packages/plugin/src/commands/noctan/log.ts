import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { ActivityEntry, LogResult, parseSince, showLog } from '@sf-devops-kit/core';
import { context, projectRoot, toolError } from '../../shared.js';

function line(e: ActivityEntry): string {
  const when = e.at.replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  const who = e.changedBy || e.user || '';
  const where = e.alias ? ` ${e.alias}` : '';
  switch (e.action) {
    case 'seen-in-org':
      return `${when}  seen     ${where.trim()}  ${e.component || e.detail || ''} changed by ${who} at ${e.changedAt || '?'} (${e.source})`;
    case 'deploy':
      return `${when}  ${e.checkOnly ? 'validate' : 'deploy  '} ${where.trim()}  ${e.status}  ${(e.components || []).length} ${e.status === 'Succeeded' ? 'deployed' : 'to deploy'}, ${(e.deleted || []).length} ${e.status === 'Succeeded' ? 'deleted' : 'to delete'}  ${e.to?.slice(0, 7) || ''}${e.dirty ? '+uncommitted' : ''}  by ${who}${e.overrides?.length ? `  [${e.overrides.join(', ')}]` : ''}`;
    default:
      return `${when}  ${e.action.padEnd(8)} ${where.trim()}  ${e.status || ''}  ${e.message || (e.components || []).join(', ')}  by ${who}`;
  }
}

export default class Log extends SfCommand<LogResult> {
  public static readonly summary = 'Show the activity log: every command, and changes seen in the org.';
  public static readonly description =
    'With --org, reads the org first and adds any changes made outside the tool. The log is hash-chained, so an edited or removed line is reported.';
  public static readonly examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --org uat --since 7d'];
  public static readonly flags = {
    org: Flags.string({ char: 'o', summary: 'Read this org for outside changes first, and show only its entries.' }),
    since: Flags.string({ summary: 'Only entries since then: 7d, 12h, 30m or a date.' }),
    'org-history': Flags.boolean({ summary: "Also list the org's own deploy history (from the Tooling API)." }),
  };

  public async run(): Promise<LogResult> {
    const { flags } = await this.parse(Log);
    const root = projectRoot();
    let r: LogResult;
    try {
      const since = flags.since ? parseSince(flags.since) : undefined;
      const ctx = flags.org ? await context(root, flags.org, (m) => this.spinner.status = m) : undefined;
      r = await showLog(root, ctx, { since, withOrgHistory: flags['org-history'] });
    } catch (e) {
      throw toolError(e);
    }
    if (!r.entries.length) this.log('No entries yet.');
    for (const e of r.entries) this.log(line(e));
    for (const n of r.notes) this.warn(n);
    if (!r.chain.ok) {
      this.warn(`The activity log was changed by hand at line ${r.chain.brokenAt}: ${r.chain.reason}`);
      process.exitCode = 1;
    }
    if (r.orgHistory?.length) {
      this.log('');
      this.log("Org's deploy history:");
      for (const h of r.orgHistory) this.log(`  ${h.completedDate || h.startDate}  ${h.status}  ${h.createdByName || ''}  ${h.id}`);
    }
    return r;
  }
}
