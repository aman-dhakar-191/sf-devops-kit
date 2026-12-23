// A small stand-in for the vscode API: enough for activate() and the commands to run in node.
// Dialogs answer from a script, and every message shown is recorded.
import { EventEmitter as NodeEmitter } from 'node:events';

export function makeVscode({ folder, answers = {}, settings = {} } = {}) {
  const shown = [];
  const commands = new Map();
  const executed = [];
  const watchers = [];
  const saveListeners = [];
  const diagnostics = new Map();
  const reports = [];
  const config = { 'watch.outsideChanges': 'ask', 'watch.quietMs': 1500, confirmDeploy: true, targetOrg: '', ...settings };

  // answers: { 'info' | 'warning' | 'error' | 'quickPick' | 'input': [values or functions] }
  const answer = (kind, message, items) => {
    const queue = answers[kind] || [];
    const next = queue.length ? queue.shift() : undefined;
    return typeof next === 'function' ? next(message, items) : next;
  };
  const dialog = (kind) => async (message, ...rest) => {
    const items = rest.filter((r) => typeof r === 'string');
    const modal = rest.some((r) => r && typeof r === 'object' && r.modal);
    shown.push({ kind, message, items, modal });
    return answer(kind, message, items);
  };

  class EventEmitter {
    constructor() {
      this.e = new NodeEmitter();
      this.event = (fn) => {
        this.e.on('x', fn);
        return { dispose: () => this.e.off('x', fn) };
      };
    }
    fire(v) {
      this.e.emit('x', v);
    }
    dispose() {}
  }

  class Uri {
    constructor(fsPath) {
      this.fsPath = fsPath;
      this.scheme = 'file';
    }
    static from({ scheme, path }) {
      return Object.assign(new Uri(path), { scheme, path });
    }
    static file(p) {
      return new Uri(p);
    }
    toString() {
      return `file://${this.fsPath}`;
    }
  }

  function makeWatcher(pattern) {
    const w = { pattern, create: new EventEmitter(), change: new EventEmitter(), del: new EventEmitter() };
    w.onDidCreate = w.create.event;
    w.onDidChange = w.change.event;
    w.onDidDelete = w.del.event;
    w.dispose = () => {};
    watchers.push(w);
    return w;
  }

  const state = new Map();
  const vscode = {
    EventEmitter,
    Uri,
    TreeItem: class {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    ThemeIcon: class {
      constructor(id, color) {
        this.id = id;
        this.color = color;
      }
    },
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
    Range: class {
      constructor(sl, sc, el, ec) {
        Object.assign(this, { start: { line: sl, character: sc }, end: { line: el, character: ec } });
      }
    },
    Diagnostic: class {
      constructor(range, message, severity) {
        Object.assign(this, { range, message, severity });
      }
    },
    RelativePattern: class {
      constructor(base, pattern) {
        Object.assign(this, { base, pattern });
      }
    },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    window: {
      createOutputChannel: () => {
        const lines = [];
        return { lines, appendLine: (l) => lines.push(l), append: (t) => lines.push(t), show: () => {}, dispose: () => {} };
      },
      registerTreeDataProvider: (id, provider) => {
        vscode.trees[id] = provider;
        return { dispose: () => {} };
      },
      showInformationMessage: dialog('info'),
      showWarningMessage: dialog('warning'),
      showErrorMessage: dialog('error'),
      showQuickPick: async (items, options) => {
        const list = await items;
        shown.push({ kind: 'quickPick', items: list.map((i) => i.label), options });
        return answer('quickPick', options?.title, list);
      },
      showInputBox: async (options) => {
        shown.push({ kind: 'input', message: options?.prompt });
        return answer('input', options?.prompt);
      },
      withProgress: async (_opts, task) => task({ report: (value) => reports.push(value.message) }, { isCancellationRequested: false }),
      activeTextEditor: undefined,
    },
    workspace: {
      registerTextDocumentContentProvider: (scheme, provider) => {
        vscode.contentProviders = { ...vscode.contentProviders, [scheme]: provider };
        return { dispose: () => {} };
      },
      workspaceFolders: folder ? [{ uri: Uri.file(folder), name: 'project', index: 0 }] : undefined,
      getConfiguration: () => ({
        get: (k) => config[k],
        update: async (k, v) => {
          config[k] = v;
        },
      }),
      createFileSystemWatcher: (pattern) => makeWatcher(pattern),
      onDidSaveTextDocument: (fn) => {
        saveListeners.push(fn);
        return { dispose: () => {} };
      },
    },
    languages: {
      createDiagnosticCollection: () => ({
        set: (uri, list) => diagnostics.set(uri.fsPath, list),
        clear: () => diagnostics.clear(),
        dispose: () => {},
      }),
    },
    commands: {
      registerCommand: (id, fn) => {
        commands.set(id, fn);
        return { dispose: () => commands.delete(id) };
      },
      executeCommand: async (id, ...args) => {
        executed.push({ id, args });
        const fn = commands.get(id);
        return fn ? fn(...args) : undefined;
      },
    },
    trees: {},
  };

  const context = {
    subscriptions: [],
    workspaceState: { get: (k) => state.get(k), update: async (k, v) => state.set(k, v) },
  };

  return { vscode, context, shown, commands, executed, watchers, saveListeners, diagnostics, config, reports };
}
