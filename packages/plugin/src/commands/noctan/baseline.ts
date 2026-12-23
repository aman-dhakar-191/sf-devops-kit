import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { takeBaseline } from '@sf-devops-kit/core';
import { context, projectRoot, targetOrgFlag, toolError } from '../../shared.js';

export type BaselineJson = { recorded: number; onlyLocal: number; seenInOrg: number };

export default class Baseline extends SfCommand<BaselineJson> {
  public static readonly summary = 'Record what the org has now, as your starting point for the overwrite guard.';
  public static readonly description =
    "Reads each component's last-modified date from the org (no files are retrieved) and stores it in .sf-devops-kit/baseline. Run it when your project already matches the org, for example right after setup or a full retrieve.";
  public static readonly examples = ['<%= config.bin %> <%= command.id %> -o uat', '<%= config.bin %> <%= command.id %> -o uat -m ApexClass:AccountService'];
  public static readonly flags = {
    'target-org': targetOrgFlag,
    metadata: Flags.string({ char: 'm', summary: 'Only these components, as Type:Name. Repeat for more.', multiple: true }),
  };

  public async run(): Promise<BaselineJson> {
    const { flags } = await this.parse(Baseline);
    const root = projectRoot();
    const ctx = await context(root, flags['target-org'], (m) => this.spinner.status = m);
    this.spinner.start('Reading the org');
    try {
      const r = await takeBaseline(ctx, flags.metadata || []);
      this.spinner.stop();
      this.log(`Recorded ${r.recorded} component(s). ${r.onlyLocal} are only in your project.`);
      this.log(
        r.commit
          ? `Until your first deploy, the delta starts from commit ${r.commit.slice(0, 7)} and includes what the org doesn't have yet.`
          : 'Commit your project and run this again, so the first delta can start from here.',
      );
      if (r.seen.length) this.log(`${r.seen.length} change(s) made outside the tool were added to the activity log.`);
      return { recorded: r.recorded, onlyLocal: r.onlyLocal, seenInOrg: r.seen.length };
    } catch (e) {
      this.spinner.stop('failed');
      throw toolError(e);
    }
  }
}
