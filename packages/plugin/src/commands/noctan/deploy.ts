import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { deploy, formatCheck } from '@sf-devops-kit/core';
import { checkFlags, context, jsonResult, projectRoot, rangeFlags, setExit, targetOrgFlag, toolError } from '../../shared.js';

export default class Deploy extends SfCommand<ReturnType<typeof jsonResult>> {
  public static readonly summary = 'Check, then deploy the delta and record it.';
  public static readonly description =
    'Runs the same checks as sf noctan check. If nothing blocks, deploys what changed since your last successful deploy to this org (deleted components go in a destructive manifest), records it in the activity log and tags the commit. Exits 1 when a check blocks or the deploy fails.';
  public static readonly examples = [
    '<%= config.bin %> <%= command.id %> -o uat',
    '<%= config.bin %> <%= command.id %> -o uat --validate',
    '<%= config.bin %> <%= command.id %> -o uat --allow-overwrite ApexTrigger:AccountTrigger',
  ];
  public static readonly flags = {
    'target-org': targetOrgFlag,
    ...rangeFlags,
    validate: Flags.boolean({ summary: 'Validate only (check-only deploy). It is logged, but the next delta still starts from the last real deploy.' }),
    'dry-run': Flags.boolean({ summary: 'Run the checks and show what would be deployed, without calling the org deploy.' }),
    wait: Flags.integer({ summary: 'Minutes to wait for the deploy. Defaults to wait in the config (60).', min: 1 }),
  };

  public async run(): Promise<ReturnType<typeof jsonResult>> {
    const { flags } = await this.parse(Deploy);
    const root = projectRoot();
    const ctx = await context(root, flags['target-org'], (m) => this.spinner.status = m);
    this.spinner.start(flags.validate ? 'Validating' : 'Deploying');
    let r;
    try {
      r = await deploy(ctx, { ...checkFlags(flags), checkOnly: flags.validate, dryRun: flags['dry-run'], wait: flags.wait });
    } catch (e) {
      this.spinner.stop('failed');
      throw toolError(e);
    }
    this.spinner.stop();
    this.log(formatCheck(r));
    setExit(r);
    return jsonResult(r);
  }
}
