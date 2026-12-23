// Backup of chosen metadata. Every run keeps a dated copy of what the org has, then brings your
// local source up to date where that can't lose your work: a file is replaced only when it still
// has the text it had when it last matched the org.
import { closeSync, copyFileSync, existsSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ForceIgnore, RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { dirtyPaths, headCommit, resolveCommit, showFile, tryGit } from './git.js';
import { OrgComponent, RetrievedFile } from './org.js';
import { Context, Prepared, base, now, prepare, readOrg } from './run.js';
import { SourceIndex, pathFromTypeFolder } from './sourceIndex.js';
import { stateDir } from './state.js';
import { SyncedFiles, contentHashOf, isBinary } from './synced.js';
import { componentKey, ensureDir, ensurePrivateDir, mapFromKeys, splitKey } from './util.js';

/** Retrieved alone, these come back partial, so they are copied to the backup only. */
export const SNAPSHOT_ONLY_TYPES = ['Profile', 'Translations', 'CustomObjectTranslation'];

export const DEFAULT_KEEP = 30;

export type BackupSelection = {
  /** "ApexClass:AccountService", or "ApexClass:*" for every one of a type. */
  metadata: string[];
  /** Dated copies to keep for each org; 0 keeps them all. */
  keep: number;
};

export type BackupFlags = {
  /** Instead of the saved selection. */
  metadata?: string[];
  /** false takes the dated copy and leaves your source alone. */
  updateLocal?: boolean;
  keep?: number;
  /** Files with unsaved editor changes: never replaced. */
  protect?: string[];
};

export type KeptFile = {
  key: string;
  /** Your file, from the project root. */
  file: string;
  /** The org's copy in the backup folder, from the project root. */
  orgCopy: string;
  reason: string;
};

export type BackupResult = {
  orgId: string;
  alias?: string;
  at: string;
  /** The dated backup folder, from the project root. */
  dir: string;
  components: string[];
  /** Local files replaced with the org's copy. */
  updated: string[];
  /** Local files that didn't exist before. */
  added: string[];
  /** Files already the same as the org's. */
  unchanged: number;
  /** Differences left alone, with where to find the org's copy. */
  kept: KeptFile[];
  /** Selected, but the org doesn't have it or returned nothing. */
  missing: string[];
  updateLocal: boolean;
  notes: string[];
};

export function backupSelectionFile(root: string): string {
  return path.join(stateDir(root), 'backup.json');
}

/** "ApexClass" and "ApexClass:*" both mean every Apex class. */
export function parseSelection(specs: string[]): { type: string; name: string }[] {
  const registry = new RegistryAccess();
  return specs
    .map((s) => s.trim())
    .filter(Boolean)
    .map((spec) => {
      const { type, fullName } = spec.includes(':') ? splitKey(spec) : { type: spec, fullName: '*' };
      try {
        return { type: registry.getTypeByName(type).name, name: fullName || '*' };
      } catch {
        throw new Error(`"${type}" is not a metadata type, for example ApexClass or CustomObject.`);
      }
    });
}

export function loadBackupSelection(root: string): BackupSelection {
  const file = backupSelectionFile(root);
  if (!existsSync(file)) return { metadata: [], keep: DEFAULT_KEEP };
  let raw: Partial<BackupSelection>;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Could not read ${file}: ${(e as Error).message}`);
  }
  const keep = Number(raw.keep ?? DEFAULT_KEEP);
  return { metadata: Array.isArray(raw.metadata) ? raw.metadata.map(String) : [], keep: Number.isFinite(keep) && keep >= 0 ? keep : DEFAULT_KEEP };
}

export function saveBackupSelection(root: string, metadata: string[], keep?: number): BackupSelection {
  const specs = [...new Set(parseSelection(metadata).map((s) => `${s.type}:${s.name}`))].sort();
  const selection = { metadata: specs, keep: keep ?? loadBackupSelection(root).keep };
  ensureDir(stateDir(root));
  writeFileSync(backupSelectionFile(root), JSON.stringify(selection, null, 2) + '\n');
  return selection;
}

function backupsDir(root: string): string {
  return path.join(stateDir(root), 'backups');
}

const folderName = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');
const STAMP = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/;

function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** The newest finished backup in this project that the filter accepts. */
export function lastBackup(root: string, accept: (r: BackupResult) => boolean = () => true): BackupResult | undefined {
  let best: BackupResult | undefined;
  for (const label of subfolders(backupsDir(root))) {
    const stamps = subfolders(path.join(backupsDir(root), label)).filter((s) => STAMP.test(s)).sort().reverse();
    for (const stamp of stamps) {
      let report: BackupResult;
      try {
        report = JSON.parse(readFileSync(path.join(backupsDir(root), label, stamp, 'report.json'), 'utf8'));
      } catch {
        continue;
      }
      if (!accept(report)) continue;
      if (!best || report.at > best.at) best = report;
      break;
    }
  }
  return best;
}

/** Only one backup at a time, so a scheduled run and a manual one don't write together. */
function lock(root: string): () => void {
  const file = path.join(ensurePrivateDir(backupsDir(root)), 'running.lock');
  try {
    // A run that died leaves its lock; after half an hour it no longer counts.
    if (existsSync(file) && Date.now() - statSync(file).mtimeMs > 30 * 60000) rmSync(file, { force: true });
    closeSync(openSync(file, 'wx'));
  } catch {
    throw new Error(`Another backup is running. If it isn't, delete ${file}.`);
  }
  return () => rmSync(file, { force: true });
}

function prune(orgDir: string, keep: number): void {
  if (!keep) return;
  const done = subfolders(orgDir)
    .filter((s) => STAMP.test(s) && existsSync(path.join(orgDir, s, 'report.json')))
    .sort();
  for (const stamp of done.slice(0, Math.max(0, done.length - keep))) rmSync(path.join(orgDir, stamp), { recursive: true, force: true });
}

/** Has git ever had this path in a commit? Then a file that's missing now was deleted by you. */
function inHistory(root: string, rel: string): boolean {
  return Boolean(tryGit(root, ['log', '-1', '--format=%H', '--', `:(literal)${rel}`]));
}

/**
 * Why a local file that differs from the org must stay as it is, or undefined when replacing it
 * can't lose anything you wrote.
 */
function whyKeep(root: string, synced: SyncedFiles, rel: string, mine: Buffer): string | undefined {
  const known = synced.get(rel);
  if (!known) return "differs from the org's copy, and noctan hasn't seen them match, so it may hold your changes";
  if (contentHashOf(mine) !== known.hash) return 'you changed it since it last matched the org';
  if (!known.written) {
    const tracked = tryGit(root, ['ls-files', '--error-unmatch', '--', `:(literal)${rel}`]) !== undefined;
    if (!tracked || dirtyPaths(root, [`:(literal)${rel}`]).length) return 'it has changes you have not committed';
  }
  // Changed and changed back in git, such as a rollback you haven't deployed yet.
  if (!known.commit || !resolveCommit(root, known.commit)) return 'its history since it last matched the org is unknown';
  const commits = tryGit(root, ['log', '--format=%H', `${known.commit}..HEAD`, '--', `:(literal)${rel}`]);
  for (const commit of (commits || '').split('\n').filter(Boolean)) {
    const then = isBinary(mine) ? undefined : showFile(root, commit, `./${rel}`);
    if (then === undefined || contentHashOf(then) !== known.hash) return 'you committed changes to it since it last matched the org';
  }
  return undefined;
}

type Plan = { from: string; to: string; rel: string; action: 'same' | 'replace' | 'add' | 'keep' | 'skip' | 'copy'; reason?: string };

/** Objects of your own and ones the project has, plus standard objects you have added parts to. */
function yourObjects(objects: OrgComponent[], listed: Map<string, OrgComponent>, index: SourceIndex): OrgComponent[] {
  const changed = new Set<string>();
  for (const c of listed.values()) {
    const [object, part = ''] = c.fullName.split('.');
    if ((c.type === 'CustomField' && part.endsWith('__c')) || c.type === 'ValidationRule' || c.type === 'RecordType') changed.add(object.toLowerCase());
  }
  return objects.filter((c) => c.fullName.includes('__') || changed.has(c.fullName.toLowerCase()) || index.has(componentKey(c.type, c.fullName)));
}

/** Where a retrieved file belongs in the project. */
function targetFor(root: string, p: Prepared, index: SourceIndex, file: RetrievedFile, sourceDir: string): string {
  const local = index.get(componentKey(file.type, file.fullName));
  if (local) {
    const suffix = pathFromTypeFolder(file.filePath, local.directoryName).toLowerCase();
    const same = local.files.find((f) => pathFromTypeFolder(f, local.directoryName).toLowerCase() === suffix);
    if (same) return same;
    // A new file in a bundle you have: next to the files already there.
    const parts = (local.files[0] || '').split(path.sep);
    const at = local.directoryName ? parts.lastIndexOf(local.directoryName) : -1;
    if (at >= 0) return path.join(parts.slice(0, at).join(path.sep), pathFromTypeFolder(file.filePath, local.directoryName));
  }
  const rel = path.relative(sourceDir, file.filePath).split(path.sep).join('/').replace(/^(.*\/)?main\/default\//, '');
  return path.resolve(root, p.project.defaultPackageDirectory, 'main', 'default', rel);
}

/**
 * A type whose retrieved file holds less than your local one: a profile, or one entry of a file
 * that keeps many, such as a custom label.
 */
function partial(type: string): boolean {
  if (SNAPSHOT_ONLY_TYPES.includes(type)) return true;
  const parent = new RegistryAccess().getParentType(type);
  return Boolean(parent && parent.strategies?.transformer !== 'decomposed');
}

/** Dates the org listed before the retrieve, by lower-case key. */
function byKey(components: Map<string, OrgComponent>): Map<string, OrgComponent> {
  return new Map([...components].map(([k, v]) => [k.toLowerCase(), v]));
}

export async function backup(ctx: Context, flags: BackupFlags = {}): Promise<BackupResult> {
  const p = prepare(ctx);
  const saved = loadBackupSelection(ctx.root);
  const specs = parseSelection(flags.metadata?.length ? flags.metadata : saved.metadata);
  if (!specs.length) throw new Error('Nothing is chosen for backup. Pass --metadata ApexClass:* (and --save to keep it), or use "noctan: Choose What to Back Up" in VS Code.');
  const updateLocal = flags.updateLocal !== false;
  const unlock = lock(ctx.root);
  const at = now(ctx).toISOString();
  const orgDir = path.join(backupsDir(ctx.root), folderName(ctx.org.alias || ctx.orgLabel || ctx.org.orgId));
  const dir = path.join(orgDir, at.replace(/[:.]/g, '-'));
  const rel = (file: string) => path.relative(ctx.root, file).split(path.sep).join('/');
  let done = false;
  try {
    // List first: an org change made during the retrieve then still counts as newer.
    const registry = new RegistryAccess();
    const types = [...new Set(specs.map((s) => s.type))].filter((t) => !p.config.skipTypes.includes(t)).sort();
    const orgRead = await readOrg(ctx, p, types);
    if (types.length && !types.some((t) => orgRead.typesRead.has(t))) throw new Error(orgRead.notes[0] || 'Could not list the org.');
    const listed = byKey(orgRead.components);
    // Parts that live inside a chosen type, such as an object's fields, for their dates.
    for (const type of types)
      for (const child of Object.values(registry.getTypeByName(type).children?.types || {})) {
        try {
          for (const c of await ctx.org.listMetadata([child.name])) listed.set(componentKey(c.type, c.fullName).toLowerCase(), c);
        } catch {
          // Not every part can be listed; those keep their old record.
        }
      }

    const wanted = new Map<string, string>();
    const missing: string[] = [];
    const notes: string[] = [...orgRead.notes];
    for (const { type, name } of specs) {
      if (name === '*') {
        let all = [...orgRead.components.values()].filter((c) => c.type === type && c.manageableState !== 'installed');
        if (!all.length && orgRead.typesRead.has(type)) missing.push(`${type}:*`);
        if (type === 'CustomObject') {
          const mine = yourObjects(all, listed, p.index);
          const left = all.length - mine.length;
          if (left)
            notes.push(
              `${left} standard object(s) with no custom fields, validation rules or record types of yours were left out of CustomObject:*. Add one by name, such as CustomObject:Account, to back it up.`,
            );
          all = mine;
        }
        for (const c of all) wanted.set(componentKey(c.type, c.fullName).toLowerCase(), componentKey(c.type, c.fullName));
      } else {
        const c = listed.get(`${type}:${name}`.toLowerCase());
        if (c) wanted.set(`${type}:${name}`.toLowerCase(), componentKey(c.type, c.fullName));
        else if (orgRead.typesRead.has(type)) missing.push(`${type}:${name}`);
        else wanted.set(`${type}:${name}`.toLowerCase(), `${type}:${name}`);
      }
    }

    const sourceDir = path.join(dir, 'source');
    ensurePrivateDir(backupsDir(ctx.root));
    ensureDir(sourceDir);
    let files: RetrievedFile[] = [];
    if (wanted.size) {
      ctx.progress?.(`Retrieving ${wanted.size} component(s)`);
      const problems = new Set<string>();
      files = await ctx.org.retrieve(mapFromKeys(wanted.values()), sourceDir, { onProblem: (m) => problems.add(m) });
      // Nothing back is a failure, not a backup with everything missing.
      if (!files.length)
        throw new Error(`The org sent no files for the ${wanted.size} component(s) asked for, so nothing was backed up. ${[...problems].slice(0, 3).join(' ')}`.trim());
      notes.push(...[...problems].slice(0, 20));
      if (problems.size > 20) notes.push(`${problems.size - 20} more message(s) from the org.`);
    }
    // A field or other part that came back counts for its object too.
    const got = new Set(
      files.flatMap((f) => {
        const parent = registry.getParentType(f.type);
        const own = componentKey(f.type, f.fullName).toLowerCase();
        return parent ? [own, `${parent.name}:${f.fullName.split('.')[0]}`.toLowerCase()] : [own];
      }),
    );
    // A CustomObject also returns its fields and other parts, under their own names.
    for (const [lower, key] of wanted) if (!got.has(lower)) missing.push(key);

    const grouped = new Map<string, RetrievedFile[]>();
    for (const f of files) {
      const key = componentKey(f.type, f.fullName);
      // A retrieve can bring a parent's file along, such as an object for one of its fields.
      const parent = registry.getParentType(f.type);
      const asked = wanted.has(key.toLowerCase()) || (parent && wanted.has(`${parent.name}:${f.fullName.split('.')[0]}`.toLowerCase()));
      if (!asked) continue;
      grouped.set(key, [...(grouped.get(key) || []), f]);
    }

    const synced = SyncedFiles.load(ctx.root, ctx.org.orgId);
    const head = headCommit(ctx.root);
    const ignore = ForceIgnore.findAndCreate(ctx.root);
    const protect = new Set((flags.protect || []).map((f) => path.resolve(ctx.root, f)));
    const updated: string[] = [];
    const added: string[] = [];
    const kept: KeptFile[] = [];
    const inStep: string[] = [];
    let unchanged = 0;
    let copied = 0;
    ctx.progress?.(updateLocal ? 'Updating files you have not changed' : 'Comparing with your files');

    for (const [key, orgFiles] of grouped) {
      const { type } = splitKey(key);
      if (p.config.skipTypes.includes(type)) continue;
      const local = p.index.get(key);
      const plans: Plan[] = orgFiles.map((file) => {
        const to = targetFor(ctx.root, p, p.index, file, sourceDir);
        const plan: Plan = { from: file.filePath, to, rel: rel(to), action: 'keep' };
        const theirs = readFileSync(file.filePath);
        if (existsSync(to)) {
          const mine = readFileSync(to);
          if (contentHashOf(mine) === contentHashOf(theirs)) return { ...plan, action: 'same' };
          if (protect.has(to)) return { ...plan, reason: 'it has unsaved changes in the editor' };
          if (partial(type)) return { ...plan, reason: `${type} comes back from the org incomplete, so it is only backed up` };
          const why = whyKeep(ctx.root, synced, plan.rel, mine);
          return why ? { ...plan, reason: why } : { ...plan, action: 'replace' };
        }
        if (ignore.denies(to)) return { ...plan, action: 'skip' };
        if (synced.get(plan.rel) || inHistory(ctx.root, plan.rel)) return { ...plan, reason: 'you deleted or moved it, and the org still has it' };
        if (partial(type)) return { ...plan, action: 'copy' };
        return { ...plan, action: 'add' };
      });

      // One file you changed keeps the whole component, so its parts stay consistent.
      const blocked = plans.some((x) => x.action === 'keep');
      for (const plan of plans) {
        if (plan.action === 'skip') continue;
        if (plan.action === 'copy') {
          copied++;
          continue;
        }
        if (plan.action === 'same') {
          unchanged++;
          synced.set(plan.rel, readFileSync(plan.to), head);
          continue;
        }
        const keep = (reason: string) => kept.push({ key, file: plan.rel, orgCopy: rel(plan.from), reason });
        if (plan.action === 'keep') keep(plan.reason as string);
        else if (blocked) keep('another file of this component has your changes');
        else if (!updateLocal) keep('local files were not updated in this run');
        else {
          ensureDir(path.dirname(plan.to));
          copyFileSync(plan.from, plan.to);
          synced.set(plan.rel, readFileSync(plan.to), head, true);
          (plan.action === 'add' ? added : updated).push(plan.rel);
        }
      }

      // Only a component that now matches the org counts as seen, so the overwrite guard
      // still stops a deploy over a change you haven't taken.
      const matches = !blocked && (updateLocal || plans.every((x) => x.action === 'same'));
      const onlyMine = (local?.files || []).some((f) => !plans.some((x) => x.to === f));
      if (matches && !onlyMine) inStep.push(key);
    }
    synced.save();
    if (copied) notes.push(`${copied} file(s) you don't have locally, such as profiles, are in the backup folder only.`);

    if (inStep.length) {
      const index = SourceIndex.build(ctx.root, p.project.packageDirectories);
      for (const key of inStep) {
        const c = listed.get(key.toLowerCase());
        const mine = index.get(key);
        if (!c || !mine) continue;
        p.baseline.set(mine.key, {
          lastModifiedDate: c.lastModifiedDate,
          lastModifiedById: c.lastModifiedById,
          lastModifiedByName: c.lastModifiedByName,
          contentHash: index.contentHash(mine.key),
          commit: head,
        });
      }
    }

    const result: BackupResult = {
      orgId: ctx.org.orgId,
      alias: ctx.org.alias || ctx.orgLabel,
      at,
      dir: rel(dir),
      components: [...grouped.keys()].sort(),
      updated: updated.sort(),
      added: added.sort(),
      unchanged,
      kept,
      missing: missing.sort(),
      updateLocal,
      notes,
    };
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify(result, null, 2) + '\n');
    done = true;
    prune(orgDir, flags.keep ?? saved.keep);
    p.log.append(...orgRead.seen, {
      ...base(ctx, p, 'backup'),
      status: 'Succeeded',
      components: result.components,
      message: `${updated.length} updated, ${added.length} added, ${kept.length} kept as yours; copy in ${result.dir}`,
      report: `${result.dir}/report.json`,
    });
    p.baseline.save();
    return result;
  } catch (e) {
    if (!done) rmSync(dir, { recursive: true, force: true });
    p.log.append({ ...base(ctx, p, 'backup'), status: 'Failed', message: (e as Error).message });
    throw e;
  } finally {
    unlock();
  }
}

export function formatBackup(r: BackupResult): string {
  const out = [`Backed up ${r.components.length} component(s) from ${r.alias || r.orgId} to ${r.dir}`];
  const list = (title: string, files: string[]) => {
    if (files.length) out.push('', title, ...files.map((f) => `  ${f}`));
  };
  list(`Updated from the org (${r.updated.length}):`, r.updated);
  list(`New from the org (${r.added.length}):`, r.added);
  if (r.kept.length) {
    out.push('', `Left as yours (${r.kept.length}):`);
    for (const k of r.kept) out.push(`! ${k.file}`, `    ${k.reason}`, `    org's copy: ${k.orgCopy}`);
  }
  list('Not in the org, or not returned:', r.missing);
  for (const n of r.notes) out.push(`! ${n}`);
  out.push('', `${r.unchanged} file(s) already match the org.`);
  return out.join('\n');
}
