// The noctan extension: a sidebar, the six commands and a folder watch, all on the core.
// The vscode API is handed in by extension.cjs (only require() can load it), so tests pass a stub.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type * as vscodeTypes from 'vscode';
import {
  CONFIG_FILE,
  CheckResult,
  DeployFailure,
  DeployProgress,
  DeployResult,
  Finding,
  STATE_DIR,
  findProjectRoot,
  formatCheck,
  headCommit,
  progressLine,
} from '@sf-devops-kit/core';
import { COMMANDS } from './commands.js';
import { KnownOrg, OrgFactory, OrgLister, connectOrg, listOrgs } from './orgs.js';
import { locateFailure, problemsFor } from './problems.js';
import { Runner } from './runner.js';
import { LastRun, Node, activityLine, activityNodes, statusNodes } from './views.js';
import { OutsideChangeDetector } from './watch.js';

type VSCode = typeof vscodeTypes;

export type Deps = { connect?: OrgFactory; listOrgs?: OrgLister };

/** What activate returns: used by tests, and handy for other extensions. */
export type NoctanApi = {
  root?: string;
  runner?: Runner;
  detector?: OutsideChangeDetector;
  status: () => Node[];
  activity: () => Node[];
  refresh: () => void;
};

const PICKED_ORG = 'noctan.pickedOrg';

let disposeAll: (() => void) | undefined;

class Tree implements vscodeTypes.TreeDataProvider<Node> {
  private readonly changed: vscodeTypes.EventEmitter<Node | undefined | void>;
  readonly onDidChangeTreeData: vscodeTypes.Event<Node | undefined | void>;

  constructor(private readonly vscode: VSCode, private readonly build: () => Node[]) {
    this.changed = new vscode.EventEmitter<Node | undefined | void>();
    this.onDidChangeTreeData = this.changed.event;
  }

  refresh(): void {
    this.changed.fire();
  }

  getChildren(node?: Node): Node[] {
    return node ? node.children || [] : this.build();
  }

  getTreeItem(node: Node): vscodeTypes.TreeItem {
    const v = this.vscode;
    const state = node.children?.length
      ? node.expanded
        ? v.TreeItemCollapsibleState.Expanded
        : v.TreeItemCollapsibleState.Collapsed
      : v.TreeItemCollapsibleState.None;
    const item = new v.TreeItem(node.label, state);
    item.id = node.id;
    item.description = node.description;
    item.tooltip = node.tooltip;
    if (node.icon) item.iconPath = new v.ThemeIcon(node.icon, node.color ? new v.ThemeColor(node.color) : undefined);
    if (node.command) item.command = node.command;
    item.contextValue = node.contextValue;
    return item;
  }
}

function overwriteKeys(r: CheckResult): string[] {
  return r.blocking.filter((f) => f.kind === 'overwrite' && f.key).map((f) => f.key as string);
}

function count(map: Record<string, string[]>): number {
  return Object.values(map).reduce((n, v) => n + v.length, 0);
}

/** "2 component errors, 1 failed test" and the first message, for a notification. */
function failureSummary(failures: DeployFailure[]): string {
  const real = failures.filter((f) => !f.warning);
  const n = (kind: DeployFailure['kind']) => real.filter((f) => f.kind === kind).length;
  const parts: string[] = [];
  if (n('component')) parts.push(`${n('component')} component error${n('component') === 1 ? '' : 's'}`);
  if (n('test')) parts.push(`${n('test')} failed test${n('test') === 1 ? '' : 's'}`);
  if (n('coverage')) parts.push('not enough test coverage');
  const first = real[0];
  return [parts.join(', '), first ? `${first.name ? `${first.name}: ` : ''}${first.message}` : ''].filter(Boolean).join('. ');
}

function summary(findings: Finding[]): string {
  return findings
    .slice(0, 3)
    .map((f) => f.message)
    .join('; ') + (findings.length > 3 ? `; and ${findings.length - 3} more` : '');
}

export async function activate(context: vscodeTypes.ExtensionContext, vscode: VSCode, deps: Deps = {}): Promise<NoctanApi> {
  const subs = context.subscriptions;
  const output = vscode.window.createOutputChannel('noctan');
  subs.push(output);

  const folder = (vscode.workspace.workspaceFolders || []).map((f) => findProjectRoot(f.uri.fsPath)).find(Boolean);
  const root = folder && existsSync(path.join(folder, 'sfdx-project.json')) ? folder : undefined;
  void vscode.commands.executeCommand('setContext', 'noctan.project', Boolean(root));

  const settings = () => vscode.workspace.getConfiguration('noctan');
  const runner = root
    ? new Runner({
        root,
        connect: deps.connect || connectOrg,
        pickedOrg: () => context.workspaceState.get<string>(PICKED_ORG) || settings().get<string>('targetOrg') || undefined,
        progress: (m) => output.appendLine(`  ${m}`),
      })
    : undefined;
  const lister = deps.listOrgs || listOrgs;

  let lastRun: LastRun | undefined;
  let running: string | undefined;
  let outside: string[] = [];
  let live: DeployProgress | undefined;
  const diagnostics = vscode.languages.createDiagnosticCollection('noctan');
  subs.push(diagnostics);

  const openFor = (key: string): Node['command'] | undefined => {
    const file = runner?.filesOf(key)[0];
    return file ? { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(file)] } : undefined;
  };

  const openFailure = (f: DeployFailure): Node['command'] | undefined => {
    if (!runner) return undefined;
    const where = locateFailure(f, { filesOf: (k) => runner.filesOf(k), findFile: (p) => runner.findFile(p) });
    if (!where) return undefined;
    const selection = new vscode.Range(where.line, where.column, where.line, where.column);
    return { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(where.file), { selection }] };
  };

  const buildStatus = (): Node[] => {
    if (!runner || !runner.isConfigured()) return [];
    const { entries, chain } = runner.entries();
    const t = runner.target();
    return statusNodes({ configured: true, configError: runner.config().error, org: t.org, orgSource: t.source, entries, chain, lastRun, running, live, outside, openFor, openFailure });
  };
  const buildActivity = (): Node[] => (runner ? activityNodes(runner.entries().entries) : []);

  const statusTree = new Tree(vscode, buildStatus);
  const activityTree = new Tree(vscode, buildActivity);
  subs.push(vscode.window.registerTreeDataProvider('noctan.status', statusTree));
  subs.push(vscode.window.registerTreeDataProvider('noctan.activity', activityTree));

  const refresh = () => {
    void vscode.commands.executeCommand('setContext', 'noctan.configured', Boolean(runner?.isConfigured()));
    statusTree.refresh();
    activityTree.refresh();
  };

  const showProblems = (r: CheckResult) => {
    diagnostics.clear();
    if (!runner) return;
    const byFile = new Map<string, vscodeTypes.Diagnostic[]>();
    for (const p of problemsFor(r, runner.root, (k) => runner.filesOf(k), (f) => runner.findFile(f))) {
      const d = new vscode.Diagnostic(
        new vscode.Range(p.line, p.column || 0, p.line, 1000),
        p.message,
        p.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning,
      );
      d.source = 'noctan';
      d.code = p.code;
      byFile.set(p.file, [...(byFile.get(p.file) || []), d]);
    }
    for (const [file, list] of byFile) diagnostics.set(vscode.Uri.file(file), list);
  };

  // One noctan command at a time: two deploys at once would race on the log and the baseline.
  let busy = false;
  async function step<T>(title: string, work: (report: (message: string) => void) => Promise<T>): Promise<T | undefined> {
    if (!runner) {
      void vscode.window.showWarningMessage('Open a folder with an sfdx-project.json to use noctan.');
      return undefined;
    }
    if (busy) {
      void vscode.window.showWarningMessage(`noctan is still busy with "${running}". Try again when it finishes.`);
      return undefined;
    }
    busy = true;
    running = title;
    statusTree.refresh();
    output.appendLine(`\n${new Date().toISOString()}  ${title}`);
    try {
      return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `noctan: ${title}` }, (progress) =>
        work((message) => progress.report({ message })),
      );
    } catch (e) {
      const msg = (e as Error).message || String(e);
      output.appendLine(`Error: ${msg}`);
      const pick = await vscode.window.showErrorMessage(`noctan: ${msg}`, 'Show Output');
      if (pick === 'Show Output') output.show(true);
      return undefined;
    } finally {
      busy = false;
      running = undefined;
      live = undefined;
      refresh();
    }
  }

  const requireSetup = async (): Promise<boolean> => {
    if (!runner) {
      void vscode.window.showWarningMessage('Open a folder with an sfdx-project.json to use noctan.');
      return false;
    }
    if (runner.isConfigured()) return true;
    const pick = await vscode.window.showWarningMessage('noctan is not set up in this project yet.', 'Set Up');
    if (pick === 'Set Up') await vscode.commands.executeCommand('noctan.init');
    return false;
  };

  /** Components for a command run from the explorer, the editor or the palette. */
  const pickComponents = async (uri?: vscodeTypes.Uri, uris?: vscodeTypes.Uri[], prompt = 'Component to use, as Type:Name'): Promise<string[]> => {
    if (!runner) return [];
    const files = (uris?.length ? uris : uri ? [uri] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [])
      .filter((u) => u.scheme === 'file')
      .map((u) => u.fsPath);
    if (files.length) {
      const { keys, unmatched } = runner.components(files);
      if (unmatched.length && !keys.length) void vscode.window.showWarningMessage(`noctan: ${path.basename(unmatched[0])} is not a metadata file in your source folders.`);
      if (keys.length) return keys;
    }
    const typed = await vscode.window.showInputBox({ prompt, placeHolder: 'ApexClass:AccountService, CustomField:Account.Region__c' });
    return (typed || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.includes(':'));
  };

  const afterRun = (action: LastRun['action'], r: CheckResult | DeployResult) => {
    lastRun = { action, at: new Date().toISOString(), result: r, org: runner?.target().org };
    output.appendLine(formatCheck(r));
    showProblems(r);
  };

  // --- folder watch -------------------------------------------------------------------------
  let detector: OutsideChangeDetector | undefined;
  if (runner) {
    const dirs = runner.packageDirectories().map((d) => path.resolve(runner.root, d));
    const state = path.join(runner.root, STATE_DIR);
    detector = new OutsideChangeDetector({
      quietMs: settings().get<number>('watch.quietMs') ?? 1500,
      isTracked: (f) => !f.startsWith(state + path.sep) && dirs.some((d) => f.startsWith(d + path.sep)),
      matchesHead: (f) => runner.uncommitted([f]).length === 0,
      headCommit: () => headCommit(runner.root),
      onBatch: (files) => void onOutsideChange(files),
    });
    const d = detector;
    subs.push({ dispose: () => d.dispose() });
    subs.push(vscode.workspace.onDidSaveTextDocument((doc) => d.noteSaved(doc.uri.fsPath)));
    for (const dir of runner.packageDirectories()) {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(runner.root, `${dir}/**`));
      subs.push(w);
      subs.push(w.onDidCreate((u) => d.fileChanged(u.fsPath)));
      subs.push(w.onDidChange((u) => d.fileChanged(u.fsPath)));
    }
    // The log and the config change when a teammate's log comes in through git, or by hand.
    const logWatch = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(runner.root, `{${CONFIG_FILE},${STATE_DIR}/activity.jsonl}`));
    subs.push(logWatch);
    subs.push(logWatch.onDidChange(() => refresh()));
    subs.push(logWatch.onDidCreate(() => refresh()));
    subs.push(logWatch.onDidDelete(() => refresh()));
  }

  async function onOutsideChange(files: string[]): Promise<void> {
    if (!runner || !runner.isConfigured() || settings().get<string>('watch.outsideChanges') === 'off') return;
    const { keys } = runner.components(files);
    if (!keys.length) return;
    outside = [...new Set([...outside, ...keys])].sort();
    statusTree.refresh();
    output.appendLine(`\nChanged on disk outside the editor and noctan: ${keys.join(', ')}`);
    const org = runner.target().org || 'your default org';
    const list = keys.length > 3 ? `${keys.slice(0, 3).join(', ')} and ${keys.length - 3} more` : keys.join(', ');
    const pick = await vscode.window.showInformationMessage(
      `${list} changed on disk outside the editor, as a retrieve does. If they came from ${org}, record them as in step so the overwrite guard knows you have the org's copy.`,
      'Record',
      'Not Now',
      "Don't Ask Again",
    );
    if (pick === 'Record') await vscode.commands.executeCommand('noctan.baseline', { keys: outside });
    else if (pick === "Don't Ask Again") await settings().update('watch.outsideChanges', 'off', vscode.ConfigurationTarget.Global);
  }

  // --- commands -----------------------------------------------------------------------------
  const handlers: Record<(typeof COMMANDS)[number], (...args: any[]) => Promise<unknown>> = {
    'noctan.init': async () => {
      if (!runner) return step('Set up', async () => undefined);
      const known = await lister();
      let orgs: string[] = [];
      if (known.length) {
        const picks = await vscode.window.showQuickPick(
          known.map((o: KnownOrg) => ({ label: o.alias || o.username, description: o.alias ? o.username : undefined, detail: o.instanceUrl, org: o.alias || o.username })),
          { canPickMany: true, title: 'noctan: orgs to record a baseline for', placeHolder: 'The first one becomes default-org. Pick none to set up without a baseline.' },
        );
        if (!picks) return undefined;
        orgs = picks.map((p) => p.org);
      } else {
        const typed = await vscode.window.showInputBox({ title: 'noctan: orgs to record a baseline for', prompt: 'Org aliases, comma separated. Leave empty to set up without a baseline.' });
        if (typed === undefined) return undefined;
        orgs = typed.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const prod = await vscode.window.showInputBox({ title: 'noctan: production orgs', prompt: 'Aliases to treat as production (stricter checks), comma separated. Optional.' });
      if (prod === undefined) return undefined;
      const r = await step('Set up', () => runner.init(orgs, prod.split(',').map((s) => s.trim()).filter(Boolean)));
      if (!r) return undefined;
      output.appendLine(r.configWritten ? `Wrote ${CONFIG_FILE}.` : `${CONFIG_FILE} already exists, left as it is.`);
      for (const b of r.baselines) output.appendLine(`Baseline for ${b.org}: ${b.recorded} component(s), ${b.onlyLocal} only in your project.`);
      const lines = r.baselines.map((b) => `${b.org}: ${b.recorded} recorded`).join(', ');
      void vscode.window.showInformationMessage(`noctan is set up${lines ? ` (${lines})` : ''}. Commit ${CONFIG_FILE} and .gitignore so your team shares them.`);
      return r;
    },

    'noctan.check': async () => {
      if (!(await requireSetup())) return undefined;
      const r = await step('Check before deploy', () => runner!.check());
      if (!r) return undefined;
      afterRun('check', r);
      if (r.blocking.length) {
        const overwrite = overwriteKeys(r);
        const pick = await vscode.window.showErrorMessage(
          `noctan: ${r.blocking.length} problem(s) would block a deploy: ${summary(r.blocking)}`,
          ...(overwrite.length ? ["Retrieve the Org's Copy"] : []),
          'Show Problems',
        );
        if (pick === 'Show Problems') await vscode.commands.executeCommand('workbench.actions.view.problems');
        else if (pick) await vscode.commands.executeCommand('noctan.retrieve', { keys: overwrite });
      } else {
        const pick = await vscode.window.showInformationMessage(`noctan: clean. ${count(r.deploy)} to deploy, ${count(r.destroy)} to delete.`, 'Deploy');
        if (pick === 'Deploy') await vscode.commands.executeCommand('noctan.deploy');
      }
      return r;
    },

    'noctan.deploy': async (opts?: { allowOverwrite?: string[] }) => {
      if (!(await requireSetup())) return undefined;
      const allowOverwrite = opts?.allowOverwrite || [];
      const org = runner!.target().org || 'your default org';
      let includeUncommitted = false;
      let checkOnly = false;
      if (settings().get<boolean>('confirmDeploy') !== false) {
        const r = await step('Check before deploy', () => runner!.check({ allowOverwrite }));
        if (!r) return undefined;
        afterRun('check', r);
        if (r.blocking.length) {
          const overwrite = overwriteKeys(r);
          const pick = await vscode.window.showErrorMessage(
            `noctan: nothing deployed. ${r.blocking.length} problem(s) block it: ${summary(r.blocking)}`,
            ...(overwrite.length ? ["Retrieve the Org's Copy", 'Deploy Over Them...'] : []),
            'Show Problems',
          );
          if (pick === 'Show Problems') await vscode.commands.executeCommand('workbench.actions.view.problems');
          else if (pick === "Retrieve the Org's Copy") await vscode.commands.executeCommand('noctan.retrieve', { keys: overwrite });
          else if (pick === 'Deploy Over Them...') {
            const sure = await vscode.window.showWarningMessage(
              `Deploy over the org's newer copy of ${overwrite.join(', ')}? This replaces a change someone made in ${org}, and the activity log records that you allowed it.`,
              { modal: true },
              'Deploy Over Them',
            );
            if (sure === 'Deploy Over Them') return vscode.commands.executeCommand('noctan.deploy', { allowOverwrite: [...allowOverwrite, ...overwrite] });
          }
          return r;
        }
        const n = count(r.deploy);
        const del = count(r.destroy);
        if (!n && !del) {
          void vscode.window.showInformationMessage(`noctan: nothing to deploy to ${org}. It has everything since your ${r.fromBaseline ? 'baseline' : 'last deploy'}.`);
          return r;
        }
        const tests = r.tests.testLevel ? ` Tests: ${r.tests.testLevel}${r.tests.tests.length ? ` (${r.tests.tests.join(', ')})` : ''}.` : '';
        const dirty = r.dirty ? ' This includes uncommitted files.' : '';
        const deployLabel = r.dirty ? 'Deploy with Uncommitted Work' : 'Deploy';
        const pick = await vscode.window.showInformationMessage(
          `Deploy ${n} component(s)${del ? ` and delete ${del}` : ''} to ${org}?${tests}${dirty}`,
          { modal: true },
          deployLabel,
          'Validate Only',
        );
        if (!pick) return r;
        checkOnly = pick === 'Validate Only';
        includeUncommitted = r.dirty;
      }
      const d = await step(checkOnly ? 'Validate' : 'Deploy', (report) =>
        runner!.deploy({ allowOverwrite, includeUncommitted, checkOnly }, (progress) => {
          live = progress;
          report(progressLine(progress));
          statusTree.refresh();
        }),
      );
      if (!d) {
        // The error is in the activity log; show that rather than the check before it.
        lastRun = undefined;
        refresh();
        return undefined;
      }
      afterRun('deploy', d);
      if (d.blocking.length) {
        void vscode.window.showErrorMessage(`noctan: nothing deployed. ${summary(d.blocking)}`, 'Show Problems');
      } else if (d.outcome && !d.outcome.success) {
        const why = d.outcome.failures?.length ? failureSummary(d.outcome.failures) : d.outcome.errors[0] || '';
        const pick = await vscode.window.showErrorMessage(`noctan: ${checkOnly ? 'validation' : 'deploy'} failed. ${why}`, 'Show Problems', 'Show Output');
        if (pick === 'Show Problems') await vscode.commands.executeCommand('workbench.actions.view.problems');
        else if (pick === 'Show Output') output.show(true);
      } else if (d.outcome) {
        void vscode.window.showInformationMessage(
          `noctan: ${checkOnly ? 'validation passed' : `deployed ${count(d.deploy)} component(s) to ${org}`}${d.tag ? `, tagged ${d.tag}` : ''}.`,
        );
      } else void vscode.window.showInformationMessage('noctan: nothing to deploy.');
      return d;
    },

    'noctan.retrieve': async (arg?: vscodeTypes.Uri | { keys: string[] }, uris?: vscodeTypes.Uri[]) => {
      if (!runner) return step('Retrieve', async () => undefined);
      const keys = arg && 'keys' in arg ? arg.keys : await pickComponents(arg as vscodeTypes.Uri | undefined, uris, 'Component to retrieve, as Type:Name');
      if (!keys.length) return undefined;
      const files = keys.flatMap((k) => runner.filesOf(k));
      const dirty = runner.uncommitted(files);
      if (dirty.length) {
        const sure = await vscode.window.showWarningMessage(
          `Retrieving replaces your local copy, and ${dirty.length} file(s) have uncommitted changes: ${dirty.slice(0, 3).join(', ')}. Commit or stash them first to merge afterwards.`,
          { modal: true },
          'Retrieve Anyway',
        );
        if (sure !== 'Retrieve Anyway') return undefined;
      }
      const r = await step(`Retrieve ${keys.length === 1 ? keys[0] : `${keys.length} components`}`, () => detector ? detector.quietDuring(() => runner.retrieve(keys)) : runner.retrieve(keys));
      if (!r) return undefined;
      outside = outside.filter((k) => !r.retrieved.includes(k));
      for (const f of r.files) output.appendLine(`  ${f}`);
      if (!r.retrieved.length) void vscode.window.showWarningMessage('noctan: the org returned nothing for those names.');
      else void vscode.window.showInformationMessage(`noctan: retrieved ${r.retrieved.join(', ')}. Review the changes in Source Control, merge, commit, then deploy.`);
      return r;
    },

    'noctan.baseline': async (arg?: vscodeTypes.Uri | { keys: string[] }, uris?: vscodeTypes.Uri[]) => {
      if (!(await requireSetup())) return undefined;
      let keys: string[] = [];
      if (arg && 'keys' in arg) keys = arg.keys;
      else if (arg || uris?.length) keys = await pickComponents(arg as vscodeTypes.Uri | undefined, uris);
      const org = runner!.target().org || 'your default org';
      if (!keys.length) {
        const sure = await vscode.window.showWarningMessage(
          `Record what ${org} has now for every component in your project? Do this only when your project matches the org, for example right after a full retrieve.`,
          { modal: true },
          'Record',
        );
        if (sure !== 'Record') return undefined;
      }
      const r = await step(`Record baseline of ${org}`, () => runner!.baseline(keys));
      if (!r) return undefined;
      if (keys.length) outside = outside.filter((k) => !keys.includes(k));
      output.appendLine(`Recorded ${r.recorded} component(s). ${r.onlyLocal} are only in your project.`);
      void vscode.window.showInformationMessage(`noctan: recorded ${r.recorded} component(s) as in step with ${org}.`);
      return r;
    },

    'noctan.log': async () => {
      if (!(await requireSetup())) return undefined;
      // Falls back to the log on disk when the org can't be reached.
      const r = await step('Read the org for outside changes', () => runner!.log(true));
      const shown = r || (await runner!.log(false));
      output.appendLine(shown.entries.length ? '' : 'No entries yet.');
      for (const e of shown.entries) output.appendLine(activityLine(e));
      for (const n of shown.notes) output.appendLine(`! ${n}`);
      if (!shown.chain.ok) output.appendLine(`! The activity log was changed by hand at line ${shown.chain.brokenAt}: ${shown.chain.reason}`);
      output.show(true);
      if (r?.seen.length) void vscode.window.showInformationMessage(`noctan: ${r.seen.length} change(s) made outside the tool were added to the activity log.`);
      return shown;
    },

    'noctan.selectOrg': async () => {
      if (!runner) return undefined;
      const known = await lister();
      const fromConfig = runner.config().config?.defaultOrg;
      type Pick = vscodeTypes.QuickPickItem & { org?: string; typed?: boolean };
      const items: Pick[] = [
        { label: fromConfig ? `default-org (${fromConfig})` : 'Your sf default org', description: 'from .sf-devops-kit.yml, then sf', org: '' },
        ...known.map((o) => ({ label: o.alias || o.username, description: o.alias ? o.username : undefined, org: o.alias || o.username })),
        { label: 'Enter an alias or username...', typed: true },
      ];
      const pick = await vscode.window.showQuickPick(items, { title: 'noctan: org to check and deploy to' });
      if (!pick) return undefined;
      let org = pick.org;
      if (pick.typed) org = (await vscode.window.showInputBox({ prompt: 'Org alias or username' }))?.trim();
      if (org === undefined) return undefined;
      await context.workspaceState.update(PICKED_ORG, org || undefined);
      lastRun = undefined;
      diagnostics.clear();
      refresh();
      return org;
    },

    'noctan.refresh': async () => {
      refresh();
    },

    'noctan.showOutput': async () => {
      output.show(true);
    },
  };

  for (const id of COMMANDS) subs.push(vscode.commands.registerCommand(id, handlers[id]));
  refresh();
  disposeAll = () => {
    for (const s of subs.splice(0)) s.dispose();
  };

  return {
    root,
    runner,
    detector,
    status: buildStatus,
    activity: buildActivity,
    refresh,
  };
}

export function deactivate(): void {
  disposeAll?.();
  disposeAll = undefined;
}
