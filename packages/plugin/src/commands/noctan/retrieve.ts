import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { RetrieveResult, retrieve } from '@sf-devops-kit/core';
import { context, projectRoot, targetOrgFlag, toolError } from '../../shared.js';

export default class Retrieve extends SfCommand<RetrieveResult> {
  public static readonly summary = "Retrieve components from the org into your project and mark them as in step.";
  public static readonly description =
    "Use it after the overwrite guard blocks: retrieve the org's copy, merge it with your change in git, commit, and deploy again. The retrieve is logged and the baseline is updated, so the guard knows you have seen the org's copy.";
  public static readonly examples = ['<%= config.bin %> <%= command.id %> -m ApexTrigger:AccountTrigger -o uat'];
  public static readonly flags = {
    'target-org': targetOrgFlag,
    metadata: Flags.string({ char: 'm', summary: 'Component to retrieve, as Type:Name. Repeat for more.', multiple: true, required: true }),
  };

  public async run(): Promise<RetrieveResult> {
    const { flags } = await this.parse(Retrieve);
    const root = projectRoot();
    const ctx = await context(root, flags['target-org'], (m) => this.spinner.status = m);
    this.spinner.start('Retrieving');
    let r: RetrieveResult;
    try {
      r = await retrieve(ctx, flags.metadata);
    } catch (e) {
      this.spinner.stop('failed');
      throw toolError(e);
    }
    this.spinner.stop();
    if (!r.retrieved.length) this.warn('The org returned nothing for those names.');
    else {
      this.log(`Retrieved ${r.retrieved.join(', ')}.`);
      for (const f of r.files) this.log(`  ${f}`);
      this.log('Review the changes with git diff, merge, commit, then run sf noctan deploy.');
    }
    return r;
  }
}
