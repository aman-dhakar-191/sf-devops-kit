import { SfCommand } from '@salesforce/sf-plugins-core';
import { check, formatCheck } from '@sf-devops-kit/core';
import { checkFlags, context, jsonResult, projectRoot, rangeFlags, setExit, targetOrgFlag, toolError } from '../../shared.js';

export default class Check extends SfCommand<ReturnType<typeof jsonResult>> {
  public static readonly summary = 'Check what a deploy would send, without deploying.';
  public static readonly description =
    'Works out the delta since your last successful deploy to the org, then checks it for changes someone else made in the org (overwrites), and for pieces your code uses that the org does not have. Exits 1 when something blocks.';
  public static readonly examples = ['<%= config.bin %> <%= command.id %> -o uat', '<%= config.bin %> <%= command.id %> -o uat --from main~3 --json'];
  public static readonly flags = { 'target-org': targetOrgFlag, ...rangeFlags };

  public async run(): Promise<ReturnType<typeof jsonResult>> {
    const { flags } = await this.parse(Check);
    const root = projectRoot();
    const ctx = await context(root, flags['target-org'], (m) => this.spinner.status = m);
    this.spinner.start('Checking');
    let r;
    try {
      r = await check(ctx, checkFlags(flags));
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
