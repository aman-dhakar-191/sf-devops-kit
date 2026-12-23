// The six noctan operations for the editor. Each one calls the core, exactly as `sf noctan` does.
// Nothing here imports vscode, so it is tested with the core's fake org.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  ActivityEntry,
  ActivityLog,
  BackupFlags,
  BackupResult,
  BackupSelection,
  BaselineResult,
  CONFIG_FILE,
  CheckFlags,
  CheckResult,
  Config,
  Context,
  DeployFlags,
  DeployProgress,
  DeployResult,
  InitResult,
  LogResult,
  OrgClient,
  RetrieveResult,
  SourceIndex,
  backup,
  check,
  deploy,
  dirtyPaths,
  init,
  lastBackup,
  loadBackupSelection,
  loadConfig,
  readProject,
  retrieve,
  saveBackupSelection,
  showLog,
  takeBaseline,
} from '@sf-devops-kit/core';
import { OrgFactory } from './orgs.js';

export type RunnerOptions = {
  root: string;
  connect: OrgFactory;
  /** The org the user picked in the editor, or the noctan.targetOrg setting. */
  pickedOrg: () => string | undefined;
  progress?: (message: string) => void;
};

export type Components = { keys: string[]; unmatched: string[]; files: Map<string, string[]> };

export class Runner {
  constructor(private readonly opts: RunnerOptions) {}

  get root(): string {
    return this.opts.root;
  }

  isConfigured(): boolean {
    return existsSync(path.join(this.root, CONFIG_FILE));
  }

  /** The config, or the defaults with the error when the file can't be read. */
  config(): { config?: Config; error?: string } {
    try {
      return { config: loadConfig(this.root) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  /** Which org a command will use, and where that choice came from. */
  target(): { org?: string; source: 'picked' | 'config' | 'sf' } {
    const picked = this.opts.pickedOrg();
    if (picked) return { org: picked, source: 'picked' };
    const fromConfig = this.config().config?.defaultOrg;
    if (fromConfig) return { org: fromConfig, source: 'config' };
    return { source: 'sf' };
  }

  async context(org = this.target().org): Promise<Context> {
    const config = loadConfig(this.root);
    let client: OrgClient;
    try {
      client = await this.opts.connect(org);
    } catch (e) {
      throw new Error(`Could not connect to ${org ? `org '${org}'` : 'your default org'}: ${(e as Error).message}`);
    }
    return { root: this.root, config, org: client, orgLabel: org || client.alias || client.username, progress: this.opts.progress };
  }

  async init(orgs: string[], productionOrgs: string[] = []): Promise<InitResult> {
    const ctxs: Context[] = [];
    for (const o of orgs) ctxs.push(await this.context(o));
    return init(this.root, ctxs, { productionOrgs });
  }

  async check(flags: CheckFlags = {}): Promise<CheckResult> {
    return check(await this.context(), flags);
  }

  async deploy(flags: DeployFlags = {}, onDeployProgress?: (progress: DeployProgress) => void): Promise<DeployResult> {
    return deploy({ ...(await this.context()), onDeployProgress }, flags);
  }

  async retrieve(keys: string[]): Promise<RetrieveResult> {
    return retrieve(await this.context(), keys);
  }

  async baseline(keys: string[] = []): Promise<BaselineResult> {
    return takeBaseline(await this.context(), keys);
  }

  async backup(flags: BackupFlags = {}): Promise<BackupResult> {
    return backup(await this.context(), flags);
  }

  /** What is chosen for backup. A file that can't be read counts as nothing chosen. */
  backupSelection(): BackupSelection {
    try {
      return loadBackupSelection(this.root);
    } catch {
      return { metadata: [], keep: 30 };
    }
  }

  saveBackupSelection(metadata: string[]): BackupSelection {
    return saveBackupSelection(this.root, metadata);
  }

  lastBackup(accept?: (r: BackupResult) => boolean): BackupResult | undefined {
    return lastBackup(this.root, accept);
  }

  /** The project's own components, as Type:Name, for choosing what to back up. */
  localComponents(): string[] {
    return SourceIndex.build(this.root, this.packageDirectories())
      .topLevel()
      .map((c) => c.key)
      .sort();
  }

  /** With withOrg, reads the org for changes made outside the tool first. */
  async log(withOrg: boolean, since?: string): Promise<LogResult> {
    return showLog(this.root, withOrg ? await this.context() : undefined, { since });
  }

  /** The activity log as it is on disk, for the sidebar. Needs no org. */
  entries(): { entries: ActivityEntry[]; chain: ReturnType<ActivityLog['verify']>; error?: string } {
    const log = new ActivityLog(this.root);
    try {
      return { entries: existsSync(log.file) ? log.read() : [], chain: log.verify() };
    } catch (e) {
      return { entries: [], chain: { ok: false, entries: 0, reason: (e as Error).message }, error: (e as Error).message };
    }
  }

  /** A backup entry's report, if it is still on disk. Older entries name the folder in the message. */
  backupReport(entry: ActivityEntry): BackupResult | undefined {
    if (entry.action !== 'backup') return undefined;
    const dir = /copy in (.+)$/.exec(entry.message || '')?.[1];
    const file = entry.report || (dir ? `${dir}/report.json` : undefined);
    if (!file) return undefined;
    try {
      return JSON.parse(readFileSync(path.resolve(this.root, file), 'utf8')) as BackupResult;
    } catch {
      return undefined;
    }
  }

  /** Source folders from sfdx-project.json, relative to the root. */
  packageDirectories(): string[] {
    try {
      return readProject(this.root).packageDirectories;
    } catch {
      return [];
    }
  }

  /**
   * Maps files or folders to metadata components (Type:Name). A folder gives every component
   * with a file inside it. Paths outside the source folders are returned as unmatched.
   */
  components(paths: string[]): Components {
    const index = SourceIndex.build(this.root, this.packageDirectories());
    const keys = new Set<string>();
    const files = new Map<string, string[]>();
    const unmatched: string[] = [];
    for (const p of paths) {
      const abs = path.resolve(this.root, p);
      const inside = (f: string) => f === abs || f.startsWith(abs + path.sep);
      let hit = false;
      // Children (fields of an object, for example) win over their parent when the file is theirs.
      const all = [...index.byKey.values()].sort((a, b) => Number(Boolean(b.parent)) - Number(Boolean(a.parent)));
      const exact = all.find((c) => c.files.includes(abs));
      if (exact) {
        keys.add(exact.key);
        files.set(exact.key, exact.files);
        hit = true;
      } else {
        for (const c of all) {
          if (c.parent && keys.has(c.parent)) continue;
          if (c.files.some(inside)) {
            keys.add(c.key);
            files.set(c.key, c.files);
            hit = true;
          }
        }
        // Keep a parent and drop its children when the whole parent folder was picked.
        for (const k of [...keys]) {
          const c = index.get(k);
          if (c?.parent && keys.has(c.parent)) keys.delete(k);
        }
      }
      if (!hit) unmatched.push(p);
    }
    return { keys: [...keys].sort(), unmatched, files };
  }

  /** Files of a component on disk, content file first, for opening it or placing a problem. */
  filesOf(key: string): string[] {
    const index = SourceIndex.build(this.root, this.packageDirectories());
    const c = index.get(key);
    if (!c) return [];
    return [...c.files.filter((f) => !f.endsWith('-meta.xml')), ...c.files.filter((f) => f.endsWith('-meta.xml'))];
  }

  /** The source file whose path ends with the one the org reports, such as classes/Foo.cls. */
  findFile(orgPath: string): string | undefined {
    const suffix = orgPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!suffix.includes('/')) return undefined;
    const index = SourceIndex.build(this.root, this.packageDirectories());
    for (const c of index.byKey.values()) {
      const hit = c.files.find((f) => `/${index.relative(f)}`.endsWith(`/${suffix}`));
      if (hit) return hit;
    }
    return undefined;
  }

  /** Which of these files have uncommitted changes in git. */
  uncommitted(files: string[]): string[] {
    if (!files.length) return [];
    try {
      const rel = files.map((f) => path.relative(this.root, f).split(path.sep).join('/'));
      return dirtyPaths(this.root, rel);
    } catch {
      return [];
    }
  }
}
