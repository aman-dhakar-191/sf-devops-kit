// Append-only activity log. Each line carries `prev`, the hash of the line before it, so an
// edited or deleted line shows up when the chain is checked.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { activityFile, ensureState } from './state.js';
import { sha256 } from './util.js';

export type Action = 'init' | 'check' | 'deploy' | 'retrieve' | 'backup' | 'baseline' | 'log' | 'seen-in-org';

export type ActivityEntry = {
  action: Action;
  at: string;
  orgId?: string;
  alias?: string;
  user?: string;
  status?: string;
  from?: string;
  to?: string;
  dirty?: boolean;
  components?: string[];
  deleted?: string[];
  testLevel?: string;
  checkOnly?: boolean;
  tests?: string[];
  jobId?: string;
  /** Why those tests were picked. */
  testReason?: string;
  testsRun?: number;
  /** Apex coverage of the classes and triggers that were sent. */
  coverage?: { name: string; covered: number; total: number }[];
  componentsDeployed?: number;
  tag?: string;
  finishedAt?: string;
  /** A backup's report, from the project root. */
  report?: string;
  overrides?: string[];
  blocking?: string[];
  warnings?: string[];
  message?: string;
  // seen-in-org
  source?: 'listMetadata' | 'auditTrail' | 'deployRequest';
  component?: string;
  changedBy?: string;
  changedAt?: string;
  detail?: string;
  prev?: string;
};

export type ChainCheck = { ok: boolean; entries: number; brokenAt?: number; reason?: string };

const FIRST = 'sha256:start';

export class ActivityLog {
  constructor(private readonly root: string) {}

  get file(): string {
    return activityFile(this.root);
  }

  private lines(): string[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter((l) => l.trim());
  }

  read(): ActivityEntry[] {
    return this.lines().map((l, i) => {
      try {
        return JSON.parse(l) as ActivityEntry;
      } catch {
        throw new Error(`${this.file} line ${i + 1} is not valid JSON. The log may have been edited by hand.`);
      }
    });
  }

  /** Appends entries in order and returns them with their prev hashes. */
  append(...entries: ActivityEntry[]): ActivityEntry[] {
    if (!entries.length) return [];
    ensureState(this.root);
    const lines = this.lines();
    let prev = lines.length ? sha256(lines[lines.length - 1]) : FIRST;
    const written: ActivityEntry[] = [];
    let text = '';
    for (const e of entries) {
      const { prev: _ignored, ...rest } = e;
      const entry: ActivityEntry = { ...rest, prev };
      const line = JSON.stringify(entry);
      text += line + '\n';
      prev = sha256(line);
      written.push(entry);
    }
    appendFileSync(this.file, text);
    return written;
  }

  verify(): ChainCheck {
    const lines = this.lines();
    let prev = FIRST;
    for (let i = 0; i < lines.length; i++) {
      let entry: ActivityEntry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        return { ok: false, entries: lines.length, brokenAt: i + 1, reason: 'not valid JSON' };
      }
      if (entry.prev !== prev) {
        return {
          ok: false,
          entries: lines.length,
          brokenAt: i + 1,
          reason: i === 0 ? 'the first line does not start the chain' : 'a line before it was edited or removed',
        };
      }
      prev = sha256(lines[i]);
    }
    return { ok: true, entries: lines.length };
  }

  /** The newest successful real deploy to the org, where the next delta starts. */
  lastSuccessfulDeploy(orgId: string): ActivityEntry | undefined {
    const all = this.read();
    for (let i = all.length - 1; i >= 0; i--) {
      const e = all[i];
      if (e.action === 'deploy' && e.orgId === orgId && e.status === 'Succeeded' && e.to && !e.checkOnly)
        return e;
    }
    return undefined;
  }

  deploysTo(orgId: string): number {
    return this.read().filter((e) => e.action === 'deploy' && e.orgId === orgId && e.status === 'Succeeded' && !e.checkOnly).length;
  }
}
