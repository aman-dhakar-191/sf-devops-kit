// The six operations behind `sf noctan`, front-end neutral. Each one writes to the activity log.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ActivityEntry, ActivityLog } from './activity.js';
import { Baseline } from './baseline.js';
import { CheckMode, Config, loadConfig, writeStarterConfig } from './config.js';
import { Delta, computeDelta } from './delta.js';
import { dirtyPaths, gitUser, headCommit, isRepo, mergeBase, resolveCommit, showFile, snapshotWorkingTree, tag, tagsMatching } from './git.js';
import { GuardResult, runGuard } from './guard.js';
import { writeManifest } from './manifest.js';
import { MissingResult, findMissing } from './missing.js';
import { AuditEntry, DeployHistoryRow, DeployOutcome, DeployProgress, OrgClient, OrgComponent, progressLine } from './org.js';
import { ProjectInfo, readProject } from './project.js';
import { SourceIndex } from './sourceIndex.js';
import { SyncedFiles, isBinary } from './synced.js';
import { cleanTmp, ensureState, tmpDir, updateGitignore } from './state.js';
import { TestSelection, selectTests } from './tests.js';
import { TypeMap, componentKey, countMembers, keysOf, mapFromKeys, mergeMaps, splitKey } from './util.js';

export type Finding = { kind: 'overwrite' | 'missing' | 'not-found' | 'access' | 'still-used' | 'uncommitted' | 'tests' | 'note'; key?: string; message: string; detail?: string; hint?: string };

export type Context = {
  root: string;
  config?: Config;
  org: OrgClient;
  /** What the user typed for --target-org, for messages and tags. */
  orgLabel?: string;
  now?: () => Date;
  progress?: (message: string) => void;
  /** Where a running deploy stands, each time the org is asked. */
  onDeployProgress?: (progress: DeployProgress) => void;
};

export type CheckFlags = {
  from?: string;
  to?: string;
  /** Component keys, or "*" for all. */
  allowOverwrite?: string[];
  allowMissing?: boolean;
  includeMissing?: boolean;
  includeUncommitted?: boolean;
  testLevel?: string;
  tests?: string[];
};

export type CheckResult = {
  orgId: string;
  alias?: string;
  from?: string;
  to: string;
  dirty: boolean;
  full: boolean;
  /** The delta starts from the baseline, as there is no earlier deploy to this org. */
  fromBaseline: boolean;
  deploy: TypeMap;
  destroy: TypeMap;
  added: TypeMap;
  guard?: GuardResult;
  missing?: MissingResult;
  tests: { testLevel?: string; tests: string[]; reason: string; selection?: TestSelection };
  blocking: Finding[];
  warnings: Finding[];
  overrides: string[];
  seen: ActivityEntry[];
  deltaWarnings: string[];
};

export type DeployResult = CheckResult & { deployed: boolean; dryRun: boolean; checkOnly: boolean; outcome?: DeployOutcome; tag?: string };

export type Prepared = {
  project: ProjectInfo;
  config: Config;
  log: ActivityLog;
  baseline: Baseline;
  index: SourceIndex;
  user: string;
};

export const now = (ctx: Context) => (ctx.now ? ctx.now() : new Date());

export function prepare(ctx: Context): Prepared {
  const project = readProject(ctx.root);
  if (!isRepo(ctx.root)) throw new Error('This project is not in a git repository. sf noctan needs local git: run git init and commit your work.');
  const config = ctx.config || loadConfig(ctx.root);
  ensureState(ctx.root);
  return {
    project,
    config,
    log: new ActivityLog(ctx.root),
    baseline: Baseline.load(ctx.root, ctx.org.orgId),
    index: SourceIndex.build(ctx.root, project.packageDirectories),
    user: ctx.org.username || gitUser(ctx.root),
  };
}

export function base(ctx: Context, p: Prepared, action: ActivityEntry['action']): ActivityEntry {
  return { action, at: now(ctx).toISOString(), orgId: ctx.org.orgId, alias: ctx.org.alias || ctx.orgLabel, user: p.user };
}

function isProduction(ctx: Context, config: Config): boolean {
  const names = [ctx.orgLabel, ctx.org.alias, ctx.org.username].filter(Boolean).map((s) => String(s).toLowerCase());
  if (config.productionOrgs.some((o) => names.includes(o.toLowerCase()))) return true;
  // IsSandbox is false for Developer Edition and trial orgs too, and Salesforce treats those
  // as development orgs.
  if (ctx.org.isSandbox !== false || ctx.org.organizationType === 'Developer Edition') return false;
  const trialEnds = ctx.org.trialExpirationDate;
  return !(trialEnds && new Date(trialEnds).getTime() > now(ctx).getTime());
}

/** Lower-case keys of the components the baseline recorded at a commit this repository has. */
function recordedInBaseline(root: string, baseline: Baseline): { keys: Set<string>; commits: string[] } {
  const keys = new Set<string>();
  const known = new Map<string, boolean>();
  for (const [key, entry] of Object.entries(baseline.data.components)) {
    if (!entry.commit) continue;
    if (!known.has(entry.commit)) known.set(entry.commit, Boolean(resolveCommit(root, entry.commit)));
    if (known.get(entry.commit)) keys.add(key.toLowerCase());
  }
  return { keys, commits: [...known].filter(([, ok]) => ok).map(([c]) => c) };
}

/**
 * Lists the org's components for the given types, logs changes made outside the tool since the
 * last read as "seen-in-org" entries, and moves the baseline's read marker forward.
 */
export async function readOrg(
  ctx: Context,
  p: Prepared,
  types: string[],
): Promise<{ components: Map<string, OrgComponent>; typesRead: Set<string>; audit: AuditEntry[]; seen: ActivityEntry[]; notes: string[] }> {
  const notes: string[] = [];
  const components = new Map<string, OrgComponent>();
  const typesRead = new Set<string>();
  ctx.progress?.(`Reading ${types.length} metadata type(s) from the org`);
  for (let i = 0; i < types.length; i += 3) {
    const batch = types.slice(i, i + 3);
    try {
      for (const c of await ctx.org.listMetadata(batch)) components.set(componentKey(c.type, c.fullName), c);
      batch.forEach((t) => typesRead.add(t));
    } catch (e) {
      notes.push(`Could not list ${batch.join(', ')} in the org: ${(e as Error).message}`);
    }
  }
  const lastRead = p.baseline.data.lastReadAt;
  const seen: ActivityEntry[] = [];
  const at = now(ctx).toISOString();
  if (lastRead) {
    for (const c of components.values()) {
      if (new Date(c.lastModifiedDate).getTime() <= new Date(lastRead).getTime()) continue;
      seen.push({
        ...base(ctx, p, 'seen-in-org'),
        at,
        source: 'listMetadata',
        component: componentKey(c.type, c.fullName),
        changedBy: c.lastModifiedByName || c.lastModifiedById,
        changedAt: c.lastModifiedDate,
      });
    }
  }
  let audit: AuditEntry[] = [];
  if (p.config.auditTrail) {
    // Enough history for the guard: back to the oldest baseline date, at most 180 days.
    const dates = Object.values(p.baseline.data.components).map((b) => b.lastModifiedDate).filter(Boolean).sort();
    const floor = new Date(now(ctx).getTime() - 180 * 86400000).toISOString();
    const oldest = [dates[0], lastRead].filter(Boolean).sort()[0];
    const from = oldest && oldest > floor ? oldest : floor;
    try {
      audit = await ctx.org.queryAuditTrail(from);
    } catch (e) {
      notes.push(`Could not read Setup Audit Trail (${(e as Error).message}); the guard uses dates and contents only.`);
    }
    const readTo = p.baseline.data.auditTrailReadTo || lastRead;
    if (readTo) {
      for (const a of audit) {
        if (a.createdDate <= readTo) continue;
        seen.push({
          ...base(ctx, p, 'seen-in-org'),
          at,
          source: 'auditTrail',
          changedBy: a.createdByName || a.createdById,
          changedAt: a.createdDate,
          detail: [a.section, a.display].filter(Boolean).join(': '),
        });
      }
    }
    const newest = audit.map((a) => a.createdDate).sort().pop();
    if (newest) p.baseline.data.auditTrailReadTo = newest;
    else if (!p.baseline.data.auditTrailReadTo) p.baseline.data.auditTrailReadTo = at;
  }
  p.baseline.data.lastReadAt = at;
  return { components, typesRead, audit, seen, notes };
}

function overridden(key: string, allow: string[] = []): boolean {
  return allow.includes('*') || allow.some((a) => a.toLowerCase() === key.toLowerCase());
}

/** Production orgs get stricter checks: a warning there blocks. */
function modeFor(mode: CheckMode, production: boolean): CheckMode {
  return production && mode === 'warn' ? 'block' : mode;
}

function fmtTime(iso?: string): string {
  if (!iso) return 'an unknown time';
  return iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z').replace(/:\d\dZ$/, 'Z');
}

/** Runs delta, overwrite guard, missing pieces and test selection. Deploys nothing. */
async function runChecks(ctx: Context, p: Prepared, flags: CheckFlags, forDeploy: boolean): Promise<CheckResult> {
  const { project, config, log, baseline } = p;
  const dirs = project.packageDirectories;
  const blocking: Finding[] = [];
  const warnings: Finding[] = [];
  const overrides: string[] = [];

  // Range: from the last successful deploy to this org, to HEAD (plus uncommitted work).
  const head = headCommit(ctx.root);
  if (!head) throw new Error('This repository has no commits yet. Commit your work, then run this again.');
  let to = flags.to ? resolveCommit(ctx.root, flags.to) : head;
  if (!to) throw new Error(`Cannot find commit '${flags.to}'.`);
  let dirty = false;
  if (!flags.to || to === head) {
    const changed = dirtyPaths(ctx.root, dirs);
    if (changed.length) {
      const include = flags.includeUncommitted || config.uncommitted === 'include' || !forDeploy;
      if (include) {
        to = snapshotWorkingTree(ctx.root, `noctan: uncommitted work on top of ${head.slice(0, 7)}`);
        dirty = true;
        warnings.push({
          kind: 'uncommitted',
          message: `${changed.length} uncommitted file(s) are included on top of ${head.slice(0, 7)}.`,
          hint: 'Commit them so the activity log points at a real commit.',
        });
      } else {
        blocking.push({
          kind: 'uncommitted',
          message: `${changed.length} file(s) in your source folders are not committed: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', ...' : ''}`,
          hint: 'Commit them, or pass --include-uncommitted to deploy them on top of HEAD.',
        });
      }
    }
  } else if (forDeploy) {
    throw new Error('sf noctan deploy deploys the files on disk, so --to must be HEAD. Check out that commit first.');
  }

  let from = flags.from;
  const deltaWarnings: string[] = [];
  let recorded: Set<string> | undefined;
  if (!from) {
    const last = log.lastSuccessfulDeploy(ctx.org.orgId);
    if (last?.to) {
      if (resolveCommit(ctx.root, last.to)) from = last.to;
      else deltaWarnings.push(`The last deploy to this org was from commit ${last.to.slice(0, 7)}, which this repository doesn't have, so the whole source is used.`);
    } else {
      // No deploy yet: start where the baseline was taken. The merge base keeps the start on this branch.
      const b = recordedInBaseline(ctx.root, baseline);
      from = b.commits.length ? mergeBase(ctx.root, [to, ...b.commits]) : undefined;
      if (from) recorded = b.keys;
    }
  }
  ctx.progress?.(from ? `Working out the delta from ${from.slice(0, 7)}` : 'No earlier deploy or baseline for this org: using the whole source');
  const work = tmpDir(ctx.root, 'delta');
  let delta: Delta;
  try {
    delta = await computeDelta({ root: ctx.root, dirs, from, to, workDir: work, apiVersion: config.apiVersion, ignoreFile: config.ignoreFile });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  deltaWarnings.push(...delta.warnings);
  const index = p.index;
  let deploy = delta.deploy;
  let destroy = config.destructiveChanges === 'none' ? {} : delta.destroy;
  if (delta.full) deploy = mapFromKeys(index.topLevel().map((c) => c.key));
  if (recorded) {
    // What the baseline didn't find in the org still has to go, however old its commit.
    const known = recorded;
    const unrecorded = [...index.byKey.values()].filter((c) => !known.has(c.key.toLowerCase()));
    const adding = new Set(unrecorded.map((c) => c.key));
    deploy = mergeMaps(deploy, mapFromKeys(unrecorded.filter((c) => !c.parent || !adding.has(c.parent)).map((c) => c.key)));
    // Only delete what the org is known to have had.
    const gone = keysOf(destroy);
    const had = gone.filter((k) => known.has(k.toLowerCase()));
    if (had.length < gone.length)
      deltaWarnings.push(`${gone.length - had.length} deleted component(s) are not in your baseline, so nothing is deleted for them in the org.`);
    destroy = mapFromKeys(had);
  }
  if (config.destructiveChanges === 'none' && countMembers(delta.destroy))
    warnings.push({ kind: 'note', message: `${countMembers(delta.destroy)} deleted component(s) found, but destructive-changes is none, so nothing will be deleted.` });

  const deployKeys = keysOf(deploy);
  const destroyKeys = keysOf(destroy);
  const production = isProduction(ctx, config);

  // One read of the org for everything the checks need.
  const refTypes = ['ApexClass', 'CustomField', 'CustomObject', 'CustomLabel', 'LightningComponentBundle'];
  const types = [...new Set([...index.types(), ...Object.keys(deploy), ...Object.keys(destroy), ...refTypes])]
    .filter((t) => !config.skipTypes.includes(t))
    .sort();
  const orgRead = await readOrg(ctx, p, types);
  orgRead.notes.forEach((n) => warnings.push({ kind: 'note', message: n }));
  const lowerOrg = new Set([...orgRead.components.keys()].map((k) => k.toLowerCase()));
  const inOrg = (key: string) => lowerOrg.has(key.toLowerCase());
  const added = mapFromKeys(deployKeys.filter((k) => !inOrg(k)));

  // Overwrite guard.
  let guard: GuardResult | undefined;
  const guardMode = modeFor(config.overwriteGuard, production);
  if (guardMode !== 'off' && deployKeys.length + destroyKeys.length) {
    ctx.progress?.('Checking for changes made by others in the org');
    const gtmp = tmpDir(ctx.root, 'guard');
    try {
      guard = await runGuard({
        root: ctx.root,
        index,
        baseline,
        org: ctx.org,
        orgComponents: orgRead.components,
        audit: orgRead.audit,
        deployKeys,
        destroyKeys,
        baseCommit: delta.from || head,
        skipTypes: config.skipTypes,
        tmpDir: gtmp,
      });
    } finally {
      rmSync(gtmp, { recursive: true, force: true });
    }
    guard.notes.forEach((n) => warnings.push({ kind: 'note', message: n }));
    for (const c of guard.conflicts) {
      const { type, fullName } = splitKey(c.key);
      const when = c.syncedAt ? `, after your last sync at ${fmtTime(c.syncedAt)}` : c.basis === 'none' ? ', and you have no earlier copy of it' : '';
      const finding: Finding = {
        kind: 'overwrite',
        key: c.key,
        message: `${c.deleting ? 'Deleting ' : 'Overwrite: '}${fullName} (${type})`,
        detail:
          `changed in ${ctx.orgLabel || ctx.org.alias || ctx.org.username} by ${c.changedBy || 'someone'} at ${fmtTime(c.changedAt)}${when}` +
          (c.unconfirmed ? '\n(could not compare contents, so this is from dates only)' : '') +
          (c.audit?.length ? `\nSetup Audit Trail: ${c.audit.map((a) => `${a.createdByName || a.createdById} ${fmtTime(a.createdDate)} ${a.display || ''}`.trim()).join('; ')}` : '') +
          (c.diff ? `\n${c.diff}` : ''),
        hint: `run \`sf noctan retrieve -m ${c.key}\` and merge, or pass --allow-overwrite ${c.key}`,
      };
      if (overridden(c.key, flags.allowOverwrite)) {
        overrides.push(`allow-overwrite ${c.key}`);
        warnings.push({ ...finding, message: `${finding.message} (allowed)` });
      } else (guardMode === 'block' ? blocking : warnings).push(finding);
    }
  }

  // Missing pieces.
  let missing: MissingResult | undefined;
  const missingMode = modeFor(config.missingPieces, production);
  if (missingMode !== 'off' && deployKeys.length + destroyKeys.length) {
    ctx.progress?.('Checking for missing pieces');
    let stillUsed: { component: string; usedBy: string }[] = [];
    if (destroyKeys.length) {
      try {
        stillUsed = await ctx.org.dependenciesOf(destroyKeys.map((k) => ({ type: splitKey(k).type, name: splitKey(k).fullName })));
      } catch {
        stillUsed = [];
      }
    }
    missing = findMissing({ index, deployKeys, destroyKeys, inOrg, orgTypesRead: orgRead.typesRead, skipTypes: config.skipTypes, stillUsed });
    const where = ctx.orgLabel || ctx.org.alias || 'the org';
    for (const m of missing.missing) {
      const { type, fullName } = splitKey(m.key);
      const finding: Finding = {
        kind: 'missing',
        key: m.key,
        message: `Missing piece: ${fullName} (${type})`,
        detail: `used by ${m.file || m.usedBy}${m.line ? ` line ${m.line}` : ''}, ${destroyKeys.some((k) => k.toLowerCase() === m.key.toLowerCase()) ? 'but this deploy deletes it' : `in your repo but not in ${where}`}`,
        hint: 'add it with --include-missing',
      };
      if (flags.includeMissing && index.has(m.key)) continue;
      if (flags.allowMissing) {
        overrides.push(`allow-missing ${m.key}`);
        warnings.push({ ...finding, message: `${finding.message} (allowed)` });
      } else (missingMode === 'block' ? blocking : warnings).push(finding);
    }
    for (const m of missing.notFound) {
      const { type, fullName } = splitKey(m.key);
      warnings.push({ kind: 'not-found', key: m.key, message: `Not found: ${fullName} (${type})`, detail: `used by ${m.file || m.usedBy}${m.line ? ` line ${m.line}` : ''}, but it is not in your repo or in ${where}. A typo, or deleted?` });
    }
    for (const g of missing.accessGaps) warnings.push({ kind: 'access', key: g.key, message: `No access: ${g.key}`, detail: g.reason });
    for (const s of missing.stillUsed) warnings.push({ kind: 'still-used', key: s.key, message: `Still used: ${s.key}`, detail: `this deploy deletes it, but the org still uses it in ${s.usedBy.join(', ')}` });
  }
  let finalDeploy = deploy;
  if (flags.includeMissing && missing) finalDeploy = mergeMaps(deploy, mapFromKeys(missing.missing.filter((m) => index.has(m.key)).map((m) => index.get(m.key)!.key)));

  // Tests.
  const requested = flags.testLevel || config.testLevel;
  let tests: CheckResult['tests'];
  const hasApex = Boolean(finalDeploy.ApexClass?.length || finalDeploy.ApexTrigger?.length || destroy.ApexClass?.length || destroy.ApexTrigger?.length);
  if (requested === 'smart') {
    const selection = selectTests({
      changed: finalDeploy,
      deleted: destroy,
      dirs: project.packageDirectories.map((d) => path.resolve(ctx.root, d)),
      extraTests: flags.tests || config.tests,
      fallback: config.testFallback,
    });
    tests = { testLevel: selection.testLevel === 'none' ? undefined : selection.testLevel, tests: selection.tests, reason: selection.reason, selection };
    if (selection.testLevel === 'fail')
      blocking.push({ kind: 'tests', message: selection.reason, hint: 'Add a test, an @tests note, or set test-fallback to RunLocalTests.' });
  } else if (requested === 'relevant') {
    tests = { testLevel: 'RunRelevantTests', tests: [], reason: "Salesforce picks the relevant tests (RunRelevantTests, beta)." };
  } else if (requested === 'RunSpecifiedTests') {
    const list = flags.tests || config.tests;
    if (!list.length) throw new Error('test-level RunSpecifiedTests needs --tests or tests in .sf-devops-kit.yml.');
    tests = { testLevel: 'RunSpecifiedTests', tests: list, reason: 'Tests you named.' };
  } else {
    tests = { testLevel: requested, tests: [], reason: `Test level ${requested}.` };
  }
  if (production && (!tests.testLevel || tests.testLevel === 'NoTestRun' || tests.testLevel === 'RunSpecifiedTests') && hasApex) {
    tests = { ...tests, testLevel: 'RunLocalTests', tests: [], reason: `${tests.reason} This is a production org, so at least RunLocalTests runs.` };
  }

  return {
    orgId: ctx.org.orgId,
    alias: ctx.org.alias || ctx.orgLabel,
    from: delta.from,
    to,
    dirty,
    full: delta.full,
    fromBaseline: Boolean(recorded),
    deploy: finalDeploy,
    destroy,
    added,
    guard,
    missing,
    tests,
    blocking,
    warnings,
    overrides,
    seen: orgRead.seen,
    deltaWarnings,
  };
}

function summary(r: CheckResult): Partial<ActivityEntry> {
  return {
    from: r.from,
    to: r.to,
    dirty: r.dirty,
    components: keysOf(r.deploy),
    deleted: keysOf(r.destroy),
    testLevel: r.tests.testLevel,
    tests: r.tests.tests.length ? r.tests.tests : undefined,
    testReason: r.tests.testLevel ? r.tests.reason : undefined,
    overrides: r.overrides,
    blocking: r.blocking.map((b) => b.message),
    warnings: r.warnings.filter((w) => w.kind !== 'note').map((w) => w.message),
  };
}

export async function check(ctx: Context, flags: CheckFlags = {}): Promise<CheckResult> {
  const p = prepare(ctx);
  try {
    const r = await runChecks(ctx, p, flags, false);
    p.log.append(...r.seen, { ...base(ctx, p, 'check'), ...summary(r), status: r.blocking.length ? 'Blocked' : 'Clean' });
    p.baseline.save();
    return r;
  } catch (e) {
    p.log.append({ ...base(ctx, p, 'check'), status: 'Error', message: (e as Error).message });
    throw e;
  } finally {
    cleanTmp(ctx.root);
  }
}

export type DeployFlags = CheckFlags & { dryRun?: boolean; checkOnly?: boolean; wait?: number };

/** Lists the org again for what was just deployed or retrieved, and records it as in step. */
async function refreshBaseline(ctx: Context, p: Prepared, keys: string[], commit: string | undefined): Promise<number> {
  if (!keys.length) return 0;
  const want = new Set(keys.map((k) => k.toLowerCase()));
  const types = [...new Set(keys.map((k) => splitKey(k).type))];
  // Children deployed with their parent, such as fields with an object.
  for (const k of keys) for (const c of p.index.byKey.values()) if (c.parent && c.parent.toLowerCase() === k.toLowerCase()) {
    want.add(c.key.toLowerCase());
    if (!types.includes(c.type)) types.push(c.type);
  }
  let n = 0;
  for (let i = 0; i < types.length; i += 3) {
    for (const c of await ctx.org.listMetadata(types.slice(i, i + 3))) {
      const key = componentKey(c.type, c.fullName);
      if (!want.has(key.toLowerCase())) continue;
      const local = p.index.get(key);
      p.baseline.set(local?.key || key, {
        lastModifiedDate: c.lastModifiedDate,
        lastModifiedById: c.lastModifiedById,
        lastModifiedByName: c.lastModifiedByName,
        contentHash: p.index.contentHash(key),
        commit,
      });
      n++;
    }
  }
  return n;
}

/** Remembers that the org now has these components' files as they were in the deployed commit. */
function rememberDeployed(ctx: Context, p: Prepared, keys: string[], commit: string, head: string | undefined): void {
  const synced = SyncedFiles.load(ctx.root, ctx.org.orgId);
  for (const key of keys)
    for (const file of p.index.get(key)?.files || []) {
      const rel = p.index.relative(file);
      const sent = showFile(ctx.root, commit, `./${rel}`);
      if (sent !== undefined && !isBinary(Buffer.from(sent))) synced.set(rel, sent, head);
    }
  synced.save();
}

export async function deploy(ctx: Context, flags: DeployFlags = {}): Promise<DeployResult> {
  const p = prepare(ctx);
  const checkOnly = Boolean(flags.checkOnly);
  try {
    const r = await runChecks(ctx, p, flags, true);
    const out: DeployResult = { ...r, deployed: false, dryRun: Boolean(flags.dryRun), checkOnly };
    const entry = { ...base(ctx, p, 'deploy'), ...summary(r), checkOnly: checkOnly || undefined };
    if (r.blocking.length) {
      p.log.append(...r.seen, { ...entry, status: 'Blocked' });
      p.baseline.save();
      return out;
    }
    if (flags.dryRun) {
      p.log.append(...r.seen, { ...entry, status: 'DryRun' });
      p.baseline.save();
      return out;
    }
    if (!countMembers(r.deploy) && !countMembers(r.destroy)) {
      p.log.append(...r.seen, { ...entry, status: 'NothingToDeploy' });
      p.baseline.save();
      return out;
    }
    const work = tmpDir(ctx.root, 'deploy');
    const manifestPath = writeManifest(path.join(work, 'package.xml'), r.deploy, p.config.apiVersion || p.project.sourceApiVersion);
    const destructivePath = countMembers(r.destroy) ? writeManifest(path.join(work, 'destructiveChanges.xml'), r.destroy, p.config.apiVersion || p.project.sourceApiVersion) : undefined;
    ctx.progress?.(`${checkOnly ? 'Validating' : 'Deploying'} ${countMembers(r.deploy)} component(s)${destructivePath ? ` and deleting ${countMembers(r.destroy)}` : ''}`);
    let outcome: DeployOutcome;
    let jobId: string | undefined;
    let lastLine = '';
    try {
      outcome = await ctx.org.deploy({
        manifestPath,
        destructivePath,
        destructiveMode: p.config.destructiveChanges === 'pre' ? 'pre' : 'post',
        sourceDirs: p.project.packageDirectories.map((d) => path.resolve(ctx.root, d)),
        checkOnly,
        testLevel: r.tests.testLevel,
        tests: r.tests.tests,
        waitMinutes: flags.wait || p.config.wait,
        apiVersion: p.config.apiVersion,
        onProgress: (progress) => {
          jobId = progress.jobId || jobId;
          ctx.onDeployProgress?.(progress);
          const line = progressLine(progress);
          if (line !== lastLine) ctx.progress?.((lastLine = line));
        },
      });
    } catch (e) {
      p.log.append(...r.seen, { ...entry, status: 'Error', jobId, message: (e as Error).message });
      p.baseline.save();
      throw e;
    }
    // The org lists every class the tests touched; only the ones being deployed matter here.
    const sent = new Set([...(r.deploy.ApexClass || []), ...(r.deploy.ApexTrigger || [])].map((n) => n.toLowerCase()));
    outcome = { ...outcome, coverage: (outcome.coverage || []).filter((c) => sent.has(c.name.toLowerCase())) };
    out.outcome = outcome;
    out.deployed = outcome.success && !checkOnly;
    const status = outcome.success ? 'Succeeded' : outcome.status || 'Failed';
    let tagName: string | undefined;
    if (out.deployed) {
      ctx.progress?.('Recording what the org has now');
      await refreshBaseline(ctx, p, keysOf(r.deploy), r.to);
      for (const k of keysOf(r.destroy)) p.baseline.remove(k);
      rememberDeployed(ctx, p, keysOf(r.deploy), r.to, r.dirty ? resolveCommit(ctx.root, `${r.to}^`) : r.to);
      p.baseline.data.lastReadAt = now(ctx).toISOString();
      if (p.config.tag) {
        const label = (ctx.org.alias || ctx.orgLabel || ctx.org.orgId).replace(/[^A-Za-z0-9._-]/g, '_');
        const n = tagsMatching(ctx.root, `noctan/deploy/${label}/*`).length + 1;
        tagName = `noctan/deploy/${label}/${n}`;
        try {
          tag(ctx.root, tagName, r.to, `sf noctan deploy to ${label}${r.dirty ? ' (uncommitted work)' : ''}, job ${outcome.jobId || ''}`.trim());
          out.tag = tagName;
        } catch {
          tagName = undefined;
        }
      }
    }
    p.log.append(...r.seen, {
      ...entry,
      status,
      jobId: outcome.jobId,
      testsRun: outcome.testsRun,
      coverage: outcome.coverage?.length ? outcome.coverage : undefined,
      componentsDeployed: outcome.componentsDeployed,
      tag: tagName,
      finishedAt: now(ctx).toISOString(),
      message: outcome.success ? undefined : [...outcome.errors, ...(outcome.testFailures || [])].slice(0, 20).join('\n') || undefined,
    });
    p.baseline.save();
    return out;
  } finally {
    cleanTmp(ctx.root);
  }
}

export type RetrieveResult = { retrieved: string[]; baselined: number; files: string[] };

export async function retrieve(ctx: Context, metadata: string[]): Promise<RetrieveResult> {
  if (!metadata.length) throw new Error('Name what to retrieve with --metadata, for example -m ApexClass:AccountService.');
  const p = prepare(ctx);
  const members = mapFromKeys(metadata);
  const out = path.resolve(ctx.root, p.project.defaultPackageDirectory);
  try {
    ctx.progress?.(`Retrieving ${metadata.length} component(s)`);
    const files = await ctx.org.retrieve(members, out, { merge: true, sourceDirs: p.project.packageDirectories.map((d) => path.resolve(ctx.root, d)) });
    p.index = SourceIndex.build(ctx.root, p.project.packageDirectories);
    const keys = [...new Set(files.map((f) => componentKey(f.type, f.fullName)))];
    const head = headCommit(ctx.root);
    const baselined = await refreshBaseline(ctx, p, keys, head);
    const synced = SyncedFiles.load(ctx.root, ctx.org.orgId);
    for (const f of files) if (existsSync(f.filePath)) synced.set(p.index.relative(f.filePath), readFileSync(f.filePath), head, true);
    synced.save();
    p.log.append({ ...base(ctx, p, 'retrieve'), status: 'Succeeded', components: keys.sort() });
    p.baseline.save();
    return { retrieved: keys.sort(), baselined, files: files.map((f) => p.index.relative(f.filePath)) };
  } catch (e) {
    p.log.append({ ...base(ctx, p, 'retrieve'), status: 'Failed', components: keysOf(members), message: (e as Error).message });
    throw e;
  }
}

export type BaselineResult = { recorded: number; onlyLocal: number; seen: ActivityEntry[]; commit?: string };

/** Records the org's current dates for every local component, without retrieving files. */
export async function takeBaseline(ctx: Context, metadata: string[] = []): Promise<BaselineResult> {
  const p = prepare(ctx);
  const wanted = metadata.length ? new Set(metadata.map((k) => k.toLowerCase())) : undefined;
  const types = wanted ? [...new Set(metadata.map((k) => splitKey(k).type))] : p.index.types();
  const orgRead = await readOrg(ctx, p, types);
  const head = headCommit(ctx.root);
  let recorded = 0;
  let onlyLocal = 0;
  for (const local of p.index.byKey.values()) {
    if (wanted && !wanted.has(local.key.toLowerCase())) continue;
    if (!types.includes(local.type)) continue;
    const c = [...orgRead.components.values()].find((o) => componentKey(o.type, o.fullName).toLowerCase() === local.key.toLowerCase());
    if (!c) {
      onlyLocal++;
      // An older record would make the next delta think the org still has it.
      if (orgRead.typesRead.has(local.type)) p.baseline.remove(local.key);
      continue;
    }
    p.baseline.set(local.key, {
      lastModifiedDate: c.lastModifiedDate,
      lastModifiedById: c.lastModifiedById,
      lastModifiedByName: c.lastModifiedByName,
      contentHash: p.index.contentHash(local.key),
      commit: head,
    });
    recorded++;
  }
  // A full baseline also forgets components the project no longer has, so their old commit
  // doesn't hold the next delta back.
  if (!wanted)
    for (const key of Object.keys(p.baseline.data.components))
      if (!p.index.has(key) && orgRead.typesRead.has(splitKey(key).type)) p.baseline.remove(key);
  p.log.append(...orgRead.seen, { ...base(ctx, p, 'baseline'), status: 'Succeeded', message: `${recorded} component(s) recorded, ${onlyLocal} only in your repo` });
  p.baseline.save();
  return { recorded, onlyLocal, seen: orgRead.seen, commit: head };
}

export type InitResult = { configWritten: boolean; gitignoreUpdated: boolean; baselines: { org: string; recorded: number; onlyLocal: number }[] };

export async function init(root: string, orgs: Context[], opts: { productionOrgs?: string[] } = {}): Promise<InitResult> {
  readProject(root);
  if (!isRepo(root)) throw new Error('This project is not in a git repository. Run git init and commit your work first.');
  ensureState(root);
  const configWritten = writeStarterConfig(root, orgs[0]?.orgLabel, opts.productionOrgs);
  const gitignoreUpdated = updateGitignore(root);
  const baselines: InitResult['baselines'] = [];
  for (const ctx of orgs) {
    const b = await takeBaseline(ctx);
    baselines.push({ org: ctx.orgLabel || ctx.org.alias || ctx.org.username, recorded: b.recorded, onlyLocal: b.onlyLocal });
  }
  const log = new ActivityLog(root);
  log.append({
    action: 'init',
    at: new Date().toISOString(),
    user: orgs[0]?.org.username || gitUser(root),
    message: `Set up for ${orgs.map((o) => o.orgLabel || o.org.username).join(', ') || 'no orgs yet'}`,
  });
  return { configWritten, gitignoreUpdated, baselines };
}

export type LogResult = { entries: ActivityEntry[]; chain: ReturnType<ActivityLog['verify']>; seen: ActivityEntry[]; orgHistory?: DeployHistoryRow[]; notes: string[] };

/** Reads the org for outside changes first (when an org is given), then returns the log. */
export async function showLog(
  root: string,
  ctx: Context | undefined,
  opts: { since?: string; withOrgHistory?: boolean } = {},
): Promise<LogResult> {
  const log = new ActivityLog(root);
  const notes: string[] = [];
  let seen: ActivityEntry[] = [];
  let orgHistory: DeployHistoryRow[] | undefined;
  if (ctx) {
    const p = prepare(ctx);
    const orgRead = await readOrg(ctx, p, p.index.types().filter((t) => !p.config.skipTypes.includes(t)));
    notes.push(...orgRead.notes);
    seen = orgRead.seen;
    p.log.append(...seen, { ...base(ctx, p, 'log'), status: 'Succeeded', message: `${seen.length} outside change(s) found` });
    p.baseline.save();
    if (opts.withOrgHistory) {
      try {
        orgHistory = await ctx.org.deployHistory(opts.since || new Date(Date.now() - 30 * 86400000).toISOString());
      } catch (e) {
        notes.push(`Could not read the org's deploy history: ${(e as Error).message}`);
      }
    }
  }
  const chain = log.verify();
  let entries = existsSync(log.file) ? log.read() : [];
  if (ctx) entries = entries.filter((e) => !e.orgId || e.orgId === ctx.org.orgId);
  if (opts.since) entries = entries.filter((e) => e.at >= (opts.since as string));
  return { entries, chain, seen, orgHistory, notes };
}
