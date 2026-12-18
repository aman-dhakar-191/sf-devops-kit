// Overwrite guard: stops a deploy that would undo someone else's change in the org.
// Cheap pass on listMetadata dates (and Setup Audit Trail), then proof by comparing the
// org's copy with yours.
import { readFileSync } from 'node:fs';
import { Baseline } from './baseline.js';
import { lastCommitDate, showFile, tryGit } from './git.js';
import { AuditEntry, OrgClient, OrgComponent } from './org.js';
import { SourceIndex, pathFromTypeFolder } from './sourceIndex.js';
import { TypeMap, mapFromKeys, sameText, shortDiff, splitKey } from './util.js';

export type Conflict = {
  key: string;
  changedBy?: string;
  changedAt?: string;
  /** When your copy was last in step with the org. */
  syncedAt?: string;
  basis: 'baseline' | 'last-commit' | 'none' | 'audit-trail';
  audit?: AuditEntry[];
  diff?: string;
  /** The org copy couldn't be compared, so the conflict is from dates only. */
  unconfirmed?: boolean;
  deleting?: boolean;
};

export type GuardResult = {
  checked: number;
  flagged: number;
  conflicts: Conflict[];
  /** Flagged by dates, but the org copy matched yours or your base. */
  cleared: string[];
  notes: string[];
};

export type GuardInput = {
  root: string;
  index: SourceIndex;
  baseline: Baseline;
  org: OrgClient;
  orgComponents: Map<string, OrgComponent>;
  audit: AuditEntry[];
  deployKeys: string[];
  destroyKeys: string[];
  /** Commit your copy started from: the delta's from, or HEAD. */
  baseCommit?: string;
  skipTypes: string[];
  tmpDir: string;
};

const after = (a: string | undefined, b: string | undefined) => !!a && (!b || new Date(a).getTime() > new Date(b).getTime() + 1000);

function auditMentions(entry: AuditEntry, fullName: string): boolean {
  const text = `${entry.display || ''} ${entry.section || ''}`.toLowerCase();
  const parts = fullName.toLowerCase().split('.');
  const last = parts[parts.length - 1].replace(/__c$/, '');
  if (last.length < 3) return false;
  return text.includes(fullName.toLowerCase()) || new RegExp(`\\b${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text);
}

export async function runGuard(input: GuardInput): Promise<GuardResult> {
  const { root, index, baseline, org } = input;
  const skip = new Set(input.skipTypes);
  const candidates = new Map<string, Conflict>();
  const keys = [...input.deployKeys.map((k) => ({ k, del: false })), ...input.destroyKeys.map((k) => ({ k, del: true }))].filter(
    ({ k }) => !skip.has(splitKey(k).type),
  );
  const lowerOrg = new Map<string, OrgComponent>();
  for (const [k, v] of input.orgComponents) lowerOrg.set(k.toLowerCase(), v);

  for (const { k, del } of keys) {
    const inOrg = lowerOrg.get(k.toLowerCase());
    const base = baseline.get(k);
    let syncedAt: string | undefined;
    let basis: Conflict['basis'];
    if (base) {
      syncedAt = base.lastModifiedDate;
      basis = 'baseline';
    } else {
      const local = index.get(k);
      syncedAt = local ? lastCommitDate(root, local.files.map((f) => index.relative(f))) : undefined;
      basis = syncedAt ? 'last-commit' : 'none';
    }
    const fullName = splitKey(k).fullName;
    const auditHits = input.audit.filter(
      (a) => a.createdById !== org.userId && after(a.createdDate, syncedAt) && auditMentions(a, fullName),
    );
    let flagged = false;
    if (inOrg && inOrg.lastModifiedById !== org.userId) {
      if (basis === 'none') flagged = true;
      else if (after(inOrg.lastModifiedDate, syncedAt)) {
        // With a baseline, the same date means nobody touched it since you synced.
        flagged = basis !== 'baseline' || inOrg.lastModifiedDate !== base?.lastModifiedDate;
      }
    }
    if (!flagged && auditHits.length && inOrg) {
      flagged = true;
      basis = basis === 'none' ? 'audit-trail' : basis;
    }
    if (flagged && inOrg) {
      candidates.set(k, {
        key: k,
        changedBy: inOrg.lastModifiedByName || inOrg.lastModifiedById,
        changedAt: inOrg.lastModifiedDate,
        syncedAt,
        basis,
        audit: auditHits.length ? auditHits : undefined,
        deleting: del,
      });
    }
  }

  const result: GuardResult = { checked: keys.length, flagged: candidates.size, conflicts: [], cleared: [], notes: [] };
  if (!candidates.size) return result;

  // Content pass: fetch the org's copy of each flagged component.
  let retrieved: { type: string; fullName: string; filePath: string }[] = [];
  try {
    const members: TypeMap = mapFromKeys(candidates.keys());
    retrieved = await org.retrieve(members, input.tmpDir);
  } catch (e) {
    result.notes.push(`Could not fetch the org's copies to compare (${(e as Error).message}), so flagged components are treated as conflicts.`);
  }
  const retrievedBySuffix = new Map<string, string>();
  for (const f of retrieved) {
    const local = index.get(`${f.type}:${f.fullName}`);
    const dirName = local?.directoryName;
    retrievedBySuffix.set(pathFromTypeFolder(f.filePath, dirName).toLowerCase(), f.filePath);
  }
  const retrievedFor = (key: string) => {
    const { type, fullName } = splitKey(key);
    return retrieved.filter((f) => f.type === type && f.fullName.toLowerCase() === fullName.toLowerCase());
  };

  for (const c of candidates.values()) {
    const local = index.get(c.key);
    const orgFiles = retrievedFor(c.key);
    if (!orgFiles.length) {
      c.unconfirmed = true;
      result.conflicts.push(c);
      continue;
    }
    // Pairs of (your base or current copy, org copy) for each file.
    let differs = false;
    let diff = '';
    const localFiles = local ? local.files : [];
    if (local) {
      for (const f of localFiles) {
        const suffix = pathFromTypeFolder(f, local.directoryName).toLowerCase();
        const orgPath = retrievedBySuffix.get(suffix);
        const rel = index.relative(f);
        const mine = readFileSync(f, 'utf8');
        const baseText = input.baseCommit ? showFile(root, input.baseCommit, rel) : undefined;
        if (!orgPath) {
          differs = true;
          diff += `${rel}: not in the org's copy\n`;
          continue;
        }
        const theirs = readFileSync(orgPath, 'utf8');
        if (sameText(theirs, mine)) continue; // The org already has your version.
        if (baseText !== undefined && sameText(theirs, baseText)) continue; // Unchanged since your base.
        differs = true;
        diff += shortDiff(baseText ?? mine, theirs, `${rel} (${baseText !== undefined ? 'your base' : 'yours'})`, `${rel} (org)`) + '\n';
      }
    } else {
      // Deleting: compare the org copy with the file as it was at your base.
      for (const f of orgFiles) {
        const suffix = pathFromTypeFolder(f.filePath).toLowerCase();
        const theirs = readFileSync(f.filePath, 'utf8');
        const candidatesInBase = input.baseCommit ? findInCommit(root, input.baseCommit, index.dirs, suffix) : undefined;
        if (candidatesInBase !== undefined && sameText(theirs, candidatesInBase)) continue;
        differs = true;
        diff += shortDiff(candidatesInBase ?? '', theirs, `${suffix} (your base)`, `${suffix} (org)`) + '\n';
      }
    }
    if (differs) {
      c.diff = diff.trim();
      result.conflicts.push(c);
    } else {
      result.cleared.push(c.key);
    }
  }
  return result;
}

/** Contents of the file whose path ends with suffix, in any source folder, at a commit. */
function findInCommit(root: string, commit: string, dirs: string[], suffix: string): string | undefined {
  const listing = tryGit(root, ['ls-tree', '-r', '--name-only', commit, '--', ...dirs]);
  const match = (listing || '').split('\n').find((p) => p.toLowerCase().endsWith('/' + suffix) || p.toLowerCase() === suffix);
  return match ? showFile(root, commit, match) : undefined;
}
