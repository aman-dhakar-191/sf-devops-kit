import { readFileSync } from 'node:fs';
import { Flags, SfCommand } from '@salesforce/sf-plugins-core';
import { compareVersions, latestRelease } from '@sf-devops-kit/core';
import { toolError } from '../../shared.js';
import { updater } from '../../updater.js';

export type UpdateJson = { current: string; latest: string; updated: boolean; extensionUpdated: boolean };

/** This plugin's version. Inside sf, this.config.version is the Salesforce CLI's. */
const VERSION: string = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;

export default class Update extends SfCommand<UpdateJson> {
  public static readonly summary = 'Update noctan to the newest release.';
  public static readonly description =
    'Installs the newest noctan-v* release from GitHub: this plugin, and the VS Code extension when VS Code already has it and the "code" command works.';
  public static readonly examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --check'];
  public static readonly flags = {
    check: Flags.boolean({ summary: 'Only say whether a newer release exists.' }),
    force: Flags.boolean({ summary: 'Install the newest release even when it is the version you have.' }),
  };

  public async run(): Promise<UpdateJson> {
    const { flags } = await this.parse(Update);
    const current = VERSION;
    try {
      const release = await latestRelease(updater.fetch);
      const result: UpdateJson = { current, latest: release.version, updated: false, extensionUpdated: false };
      if (!flags.force && compareVersions(release.version, current) <= 0) {
        this.log(`You have the newest noctan (${current}).`);
        return result;
      }
      if (flags.check) {
        this.log(`noctan ${release.version} is available (you have ${current}). Run sf noctan update to install it.`);
        return result;
      }
      if (!release.plugin) throw new Error(`Release ${release.tag} has no plugin file yet. Try again in a few minutes.`);
      this.log(`Installing noctan ${release.version} (you have ${current}).`);
      this.log('sf asks you to confirm because the plugin is not signed: answer y.');
      await updater.installPlugin(this.config, release.plugin);
      result.updated = true;
      if (release.vsix) result.extensionUpdated = await this.updateExtension(release.vsix);
      this.log(`Updated to ${release.version}.`);
      return result;
    } catch (e) {
      throw toolError(e);
    }
  }

  /** Updates the extension where VS Code has it, and otherwise says why not. */
  private async updateExtension(vsix: string): Promise<boolean> {
    let why = `the "code" command does not list it; it may be in another VS Code profile or editor`;
    try {
      if (await updater.hasExtension()) {
        await updater.installExtension(vsix);
        this.log('Updated the VS Code extension. Reload VS Code to use it.');
        return true;
      }
    } catch (e) {
      why = (e as Error).message.trim().replace(/\s+/g, ' ');
    }
    this.log(`VS Code extension not updated: ${why}.`);
    this.log(`If you use it, install it from ${vsix}`);
    return false;
  }
}
