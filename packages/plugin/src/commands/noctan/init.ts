import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { Context, InitResult, init } from '@sf-devops-kit/core';
import { context, projectRoot, toolError } from '../../shared.js';

export default class Init extends SfCommand<InitResult> {
  public static readonly summary = 'Set up sf noctan in this project.';
  public static readonly description =
    'Writes .sf-devops-kit.yml, adds the private state folders to .gitignore, and takes a baseline of each org you name. The activity log (.sf-devops-kit/activity.jsonl) stays in the project so the team can commit and share it.';
  public static readonly examples = ['<%= config.bin %> <%= command.id %> -o uat -o qa --production-org prod'];
  public static readonly flags = {
    'target-org': Flags.string({ char: 'o', summary: 'Org to baseline. Repeat for more. The first becomes default-org.', multiple: true }),
    'production-org': Flags.string({ summary: 'Org alias to treat as production (stricter checks). Repeat for more.', multiple: true }),
  };

  public async run(): Promise<InitResult> {
    const { flags } = await this.parse(Init);
    const root = projectRoot();
    const ctxs: Context[] = [];
    for (const o of flags['target-org'] || []) ctxs.push(await context(root, o, (m) => this.spinner.status = m));
    this.spinner.start('Setting up');
    let r: InitResult;
    try {
      r = await init(root, ctxs, { productionOrgs: flags['production-org'] });
    } catch (e) {
      this.spinner.stop('failed');
      throw toolError(e);
    }
    this.spinner.stop();
    this.log(r.configWritten ? 'Wrote .sf-devops-kit.yml.' : '.sf-devops-kit.yml already exists, left as it is.');
    if (r.gitignoreUpdated) this.log('Added .sf-devops-kit/baseline/ and .sf-devops-kit/tmp/ to .gitignore.');
    for (const b of r.baselines) this.log(`Baseline for ${b.org}: ${b.recorded} component(s), ${b.onlyLocal} only in your project.`);
    if (!r.baselines.length) this.log('No org given, so no baseline yet. Run sf noctan baseline -o <org> when your project matches the org.');
    this.log('Next: sf noctan check -o <org>');
    return r;
  }
}
