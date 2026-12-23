import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { BackupResult, backup, formatBackup, saveBackupSelection } from '@sf-devops-kit/core';
import { context, projectRoot, targetOrgFlag, toolError } from '../../shared.js';

export default class Backup extends SfCommand<BackupResult> {
  public static readonly summary = 'Back up chosen metadata, and update the local files you have not changed.';
  public static readonly description =
    "Keeps a dated copy of the org's version in .sf-devops-kit/backups. A local file is replaced only when it still has the text it had when it last matched the org; files you changed or deleted are listed and left alone. Run it from a scheduler to back up while VS Code is closed.";
  public static readonly examples = [
    '<%= config.bin %> <%= command.id %> -m ApexClass:* -m Flow:* --save -o uat',
    '<%= config.bin %> <%= command.id %> -o uat',
    '<%= config.bin %> <%= command.id %> -o uat --snapshot-only',
  ];
  public static readonly flags = {
    'target-org': targetOrgFlag,
    metadata: Flags.string({ char: 'm', summary: 'What to back up, as Type:Name or Type:*. Repeat for more. Defaults to the saved choice.', multiple: true }),
    save: Flags.boolean({ summary: 'Save the --metadata choice for later runs and for VS Code.' }),
    'snapshot-only': Flags.boolean({ summary: 'Take the dated copy and leave your source files alone.' }),
    keep: Flags.integer({ summary: 'Dated copies to keep for this org; 0 keeps them all. Defaults to 30.', min: 0 }),
  };

  public async run(): Promise<BackupResult> {
    const { flags } = await this.parse(Backup);
    const root = projectRoot();
    let r: BackupResult;
    try {
      if (flags.save) {
        if (!flags.metadata?.length) throw new Error('--save needs --metadata.');
        const saved = saveBackupSelection(root, flags.metadata, flags.keep);
        this.log(`Saved the choice: ${saved.metadata.join(', ')}`);
      }
      const ctx = await context(root, flags['target-org'], (m) => this.spinner.status = m);
      this.spinner.start('Backing up');
      r = await backup(ctx, { metadata: flags.metadata, updateLocal: !flags['snapshot-only'], keep: flags.keep });
    } catch (e) {
      this.spinner.stop('failed');
      throw toolError(e);
    }
    this.spinner.stop();
    this.log(formatBackup(r));
    return r;
  }
}
