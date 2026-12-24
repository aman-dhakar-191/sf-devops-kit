// Everything the core asks of a Salesforce org, behind one interface so tests can use a fake.
import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeTemp } from './state.js';
import type { Connection } from '@salesforce/core';
import { Duration } from '@salesforce/kit';
import { ComponentSet, RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { TypeMap } from './util.js';

export type OrgComponent = {
  type: string;
  fullName: string;
  lastModifiedDate: string;
  lastModifiedById?: string;
  lastModifiedByName?: string;
  createdDate?: string;
  /** "installed" for a managed package's component. */
  manageableState?: string;
};

export type AuditEntry = {
  id: string;
  createdDate: string;
  createdById?: string;
  createdByName?: string;
  action?: string;
  section?: string;
  display?: string;
};

export type RetrievedFile = { type: string; fullName: string; filePath: string };

export type RetrieveOptions = {
  merge?: boolean;
  sourceDirs?: string[];
  /** Something the org says it could not include, when the rest still came. */
  onProblem?: (message: string) => void;
};

export type DeployRequest = {
  manifestPath: string;
  destructivePath?: string;
  destructiveMode: 'pre' | 'post';
  sourceDirs: string[];
  checkOnly: boolean;
  testLevel?: string;
  tests?: string[];
  waitMinutes: number;
  apiVersion?: string;
  /** Called as soon as the org has the deploy, then each time its status is read. */
  onProgress?: (progress: DeployProgress) => void;
};

/** One thing the org says is wrong with a deploy. */
export type DeployFailure = {
  kind: 'component' | 'test' | 'coverage' | 'deploy';
  /** Metadata type and name, when the org names them. For coverage, name only. */
  type?: string;
  name?: string;
  method?: string;
  /** Path the org reports, such as classes/Foo.cls. */
  fileName?: string;
  /** 1-based. */
  line?: number;
  column?: number;
  stackTrace?: string;
  warning?: boolean;
  message: string;
};

/** Where a running deploy stands. */
export type DeployProgress = {
  jobId?: string;
  /** Pending, InProgress, Succeeded, Failed, ... */
  status: string;
  componentsDeployed: number;
  componentsTotal: number;
  componentErrors: number;
  testsCompleted: number;
  testsTotal: number;
  testErrors: number;
  /** What the org says it is doing, for example the test it is running. */
  detail?: string;
  failures: DeployFailure[];
};

/** The deploy reached the org, then reading its result failed, so the org may still be running it. */
export class DeployError extends Error {
  constructor(message: string, readonly jobId: string | undefined) {
    super(message);
    this.name = 'DeployError';
  }
}

/** Apex lines the tests of a deploy ran, for one class or trigger. */
export type Coverage = { name: string; covered: number; total: number };

/** Percent over one or more classes, rounded down so 74.9% never reads as the 75% the org wants. */
export function coveragePercent(list: Coverage[]): number {
  const total = list.reduce((n, c) => n + c.total, 0);
  return total ? Math.floor((100 * list.reduce((n, c) => n + c.covered, 0)) / total) : 100;
}

function coverageIn(details: RawDetails | undefined): Coverage[] {
  return many<Record<string, unknown>>(details?.runTestResult?.codeCoverage).flatMap((c) => {
    const name = text(c.name);
    const total = num(c.numLocations);
    return name ? [{ name, total, covered: total - num(c.numLocationsNotCovered) }] : [];
  });
}

export type DeployOutcome = {
  coverage?: Coverage[];
  jobId?: string;
  status: string;
  success: boolean;
  errors: string[];
  componentsDeployed?: number;
  testsRun?: number;
  testFailures?: string[];
  failures?: DeployFailure[];
};

export type Dependency = { component: string; usedBy: string };

export type DeployHistoryRow = {
  id: string;
  status: string;
  createdByName?: string;
  startDate?: string;
  completedDate?: string;
  checkOnly?: boolean;
  componentsDeployed?: number;
};

export interface OrgClient {
  readonly orgId: string;
  readonly username: string;
  readonly userId: string;
  readonly alias?: string;
  readonly isSandbox?: boolean;
  /** Organization.OrganizationType, such as "Developer Edition". */
  readonly organizationType?: string;
  /** Set while the org is a trial. */
  readonly trialExpirationDate?: string;
  listMetadata(types: string[]): Promise<OrgComponent[]>;
  queryAuditTrail(since: string): Promise<AuditEntry[]>;
  retrieve(members: TypeMap, outputDir: string, opts?: RetrieveOptions): Promise<RetrievedFile[]>;
  deploy(req: DeployRequest): Promise<DeployOutcome>;
  dependenciesOf(components: { type: string; name: string }[]): Promise<Dependency[]>;
  deployHistory(since: string): Promise<DeployHistoryRow[]>;
}

const soqlString = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

const many = <T>(v: unknown): T[] => (v === undefined || v === null ? [] : Array.isArray(v) ? (v as T[]) : [v as T]);
// SOAP gives an empty element as an object, so only real strings and numbers count.
const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number => Number(v) || 0;

type RawDetails = {
  componentFailures?: unknown;
  runTestResult?: { failures?: unknown; codeCoverage?: unknown; codeCoverageWarnings?: unknown };
};

type RawStatus = {
  status?: unknown;
  success?: unknown;
  stateDetail?: unknown;
  errorMessage?: unknown;
  numberComponentsDeployed?: unknown;
  numberComponentsTotal?: unknown;
  numberComponentErrors?: unknown;
  numberTestsCompleted?: unknown;
  numberTestsTotal?: unknown;
  numberTestErrors?: unknown;
  details?: RawDetails;
};

/** Component errors and test failures, as far as the org has reported them. */
function failuresIn(details: RawDetails | undefined): DeployFailure[] {
  const out: DeployFailure[] = [];
  for (const f of many<Record<string, unknown>>(details?.componentFailures)) {
    out.push({
      kind: 'component',
      type: text(f.componentType),
      name: text(f.fullName),
      fileName: text(f.fileName),
      line: num(f.lineNumber) || undefined,
      column: num(f.columnNumber) || undefined,
      warning: f.problemType === 'Warning' || undefined,
      message: text(f.problem) || 'failed',
    });
  }
  for (const t of many<Record<string, unknown>>(details?.runTestResult?.failures)) {
    out.push({
      kind: 'test',
      type: 'ApexClass',
      name: text(t.name),
      method: text(t.methodName),
      stackTrace: text(t.stackTrace),
      message: text(t.message) || 'failed',
    });
  }
  return out;
}

/** Why a finished deploy failed: the above, plus coverage shortfalls and the org's own message. */
function finalFailures(r: RawStatus): DeployFailure[] {
  const out = failuresIn(r.details);
  if (r.success === true || r.success === 'true') return out;
  for (const w of many<Record<string, unknown>>(r.details?.runTestResult?.codeCoverageWarnings)) {
    out.push({ kind: 'coverage', name: text(w.name), message: text(w.message) || 'Not enough test coverage.' });
  }
  const message = text(r.errorMessage);
  if (message) out.push({ kind: 'deploy', message });
  return out;
}

export function toProgress(r: RawStatus, jobId?: string): DeployProgress {
  return {
    jobId,
    status: text(r.status) || 'Pending',
    componentsDeployed: num(r.numberComponentsDeployed),
    componentsTotal: num(r.numberComponentsTotal),
    componentErrors: num(r.numberComponentErrors),
    testsCompleted: num(r.numberTestsCompleted),
    testsTotal: num(r.numberTestsTotal),
    testErrors: num(r.numberTestErrors),
    detail: text(r.stateDetail),
    failures: failuresIn(r.details),
  };
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function componentsText(p: DeployProgress): string {
  return `${p.componentsDeployed} of ${p.componentsTotal} deployed${p.componentErrors ? `, ${count(p.componentErrors, 'error')}` : ''}`;
}

export function testsText(p: DeployProgress): string {
  return `${p.testsCompleted} passed${p.testErrors ? `, ${p.testErrors} failed` : ''}, of ${p.testsTotal}`;
}

/** One line for a spinner or a notification. */
export function progressLine(p: DeployProgress): string {
  if (p.status === 'Pending') return 'Waiting for the org to start';
  const parts = [`Components: ${componentsText(p)}`];
  if (p.testsTotal) parts.push(`Tests: ${testsText(p)}`);
  return parts.join('. ');
}

export function testFailureText(f: DeployFailure): string {
  return `${f.name}.${f.method}: ${f.message}`;
}

export function failureText(f: DeployFailure): string {
  if (f.kind === 'test') return testFailureText(f);
  if (f.kind === 'component') return `${f.type || ''} ${f.name || ''}${f.line ? ` line ${f.line}` : ''}: ${f.message}`.trim();
  if (f.kind === 'coverage') return f.name ? `${f.name}: ${f.message}` : f.message;
  return f.message;
}

export class SalesforceOrg implements OrgClient {
  private constructor(
    private readonly conn: Connection,
    readonly orgId: string,
    readonly username: string,
    readonly userId: string,
    readonly alias: string | undefined,
    readonly isSandbox: boolean | undefined,
    readonly organizationType?: string,
    readonly trialExpirationDate?: string,
  ) {}

  static async connect(conn: Connection, orgId: string, alias?: string): Promise<SalesforceOrg> {
    const username = conn.getUsername() || '';
    const user = await conn.query<{ Id: string }>(`SELECT Id FROM User WHERE Username = ${soqlString(username)} LIMIT 1`);
    let info: { IsSandbox?: boolean; OrganizationType?: string; TrialExpirationDate?: string | null } | undefined;
    try {
      const org = await conn.query<NonNullable<typeof info>>('SELECT IsSandbox, OrganizationType, TrialExpirationDate FROM Organization LIMIT 1');
      info = org.records[0];
    } catch {
      info = undefined;
    }
    return new SalesforceOrg(
      conn,
      orgId,
      username,
      user.records[0]?.Id || '',
      alias,
      info?.IsSandbox,
      info?.OrganizationType,
      info?.TrialExpirationDate || undefined,
    );
  }

  async listMetadata(types: string[]): Promise<OrgComponent[]> {
    const out: OrgComponent[] = [];
    // listMetadata takes at most 3 queries per call.
    for (let i = 0; i < types.length; i += 3) {
      const queries = types.slice(i, i + 3).map((type) => ({ type }));
      const res = await this.conn.metadata.list(queries);
      for (const p of Array.isArray(res) ? res : res ? [res] : []) {
        out.push({
          type: p.type,
          fullName: decodeURIComponent(p.fullName),
          lastModifiedDate: p.lastModifiedDate,
          lastModifiedById: p.lastModifiedById,
          lastModifiedByName: p.lastModifiedByName,
          createdDate: p.createdDate,
          manageableState: p.manageableState || undefined,
        });
      }
    }
    return out;
  }

  async queryAuditTrail(since: string): Promise<AuditEntry[]> {
    const res = await this.conn.query<{
      Id: string;
      CreatedDate: string;
      CreatedById: string;
      CreatedBy?: { Name: string };
      Action: string;
      Section: string;
      Display: string;
    }>(
      `SELECT Id, CreatedDate, CreatedById, CreatedBy.Name, Action, Section, Display FROM SetupAuditTrail WHERE CreatedDate > ${since} ORDER BY CreatedDate ASC LIMIT 2000`,
    );
    return res.records.map((r) => ({
      id: r.Id,
      createdDate: r.CreatedDate,
      createdById: r.CreatedById,
      createdByName: r.CreatedBy?.Name,
      action: r.Action,
      section: r.Section,
      display: r.Display,
    }));
  }

  private componentSet(members: TypeMap): ComponentSet {
    const registry = new RegistryAccess();
    const set = new ComponentSet([], registry);
    for (const [type, names] of Object.entries(members))
      for (const fullName of names) set.add({ fullName, type: registry.getTypeByName(type) });
    return set;
  }

  async retrieve(members: TypeMap, outputDir: string, opts: RetrieveOptions = {}): Promise<RetrievedFile[]> {
    let set = this.componentSet(members);
    if (opts.merge) {
      // Merge into the local files that already exist, as `sf project retrieve start` does.
      if (opts.sourceDirs?.length) {
        const local = ComponentSet.fromSource({ fsPaths: opts.sourceDirs, include: set });
        for (const c of set) local.add(c);
        set = local;
      }
      return this.fetch(set, outputDir, true, opts.onProblem);
    }
    // A copy for comparing or backing up lives in .sf-devops-kit. In a project with a
    // .forceignore the library silently writes nothing under a dot folder, so fetch outside
    // the project and copy the files in.
    const work = mkdtempSync(path.join(tmpdir(), 'noctan-retrieve-'));
    try {
      const files = await this.fetch(set, work, false, opts.onProblem);
      const packaged = /^metadataPackage_\d+$/;
      for (const name of readdirSync(work))
        cpSync(path.join(work, name), packaged.test(name) ? outputDir : path.join(outputDir, name), { recursive: true });
      return files.map((f) => {
        const parts = path.relative(work, f.filePath).split(path.sep);
        if (packaged.test(parts[0])) parts.shift();
        return { ...f, filePath: path.resolve(outputDir, ...parts) };
      });
    } finally {
      removeTemp(work);
    }
  }

  /** One retrieve from the org. Throws with the org's reason when it doesn't succeed. */
  private async fetch(set: ComponentSet, output: string, merge: boolean, onProblem?: (message: string) => void): Promise<RetrievedFile[]> {
    const op = await set.retrieve({ usernameOrConnection: this.conn, output, merge });
    const result = await op.pollStatus();
    const response = result.response as unknown as { status?: unknown; errorStatusCode?: unknown; errorMessage?: unknown; messages?: unknown };
    const problems = many<{ problem?: unknown }>(response.messages)
      .map((m) => text(m.problem))
      .filter((m): m is string => Boolean(m));
    if (String(response.status) !== 'Succeeded') {
      const why = [text(response.errorStatusCode), text(response.errorMessage), ...problems.slice(0, 3)].filter(Boolean).join(': ');
      throw new Error(`The org could not retrieve this (${String(response.status)}). ${why}`.trim());
    }
    problems.forEach((m) => onProblem?.(m));
    return result
      .getFileResponses()
      .filter((f) => f.filePath && f.state !== 'Failed')
      .map((f) => ({ type: f.type, fullName: f.fullName, filePath: path.resolve(f.filePath as string) }));
  }

  async deploy(req: DeployRequest): Promise<DeployOutcome> {
    const set = await ComponentSet.fromManifest({
      manifestPath: req.manifestPath,
      resolveSourcePaths: req.sourceDirs,
      ...(req.destructivePath
        ? req.destructiveMode === 'pre'
          ? { destructivePre: req.destructivePath }
          : { destructivePost: req.destructivePath }
        : {}),
    });
    if (req.apiVersion) set.apiVersion = req.apiVersion;
    const op = await set.deploy({
      usernameOrConnection: this.conn,
      apiOptions: {
        checkOnly: req.checkOnly,
        ...(req.testLevel ? { testLevel: req.testLevel as 'NoTestRun' } : {}),
        ...(req.tests?.length ? { runTests: req.tests } : {}),
        rollbackOnError: true,
      },
    });
    const jobId = op.id;
    const report = (status: RawStatus) => {
      try {
        req.onProgress?.(toProgress(status, jobId));
      } catch {
        // Showing progress must never stop the deploy.
      }
    };
    report({ status: 'Pending' });
    op.onUpdate((status) => report(status as unknown as RawStatus));
    let result;
    try {
      // The library takes Durations: with anything else it gives up at once.
      result = await op.pollStatus({ frequency: Duration.seconds(3), timeout: Duration.minutes(req.waitMinutes) });
    } catch (e) {
      throw new DeployError(
        `${(e as Error).message} The deploy was sent${jobId ? ` (job ${jobId})` : ''} and may still be running: check Setup > Deployment Status in the org.`,
        jobId,
      );
    }
    const r = result.response;
    report(r as unknown as RawStatus);
    const failures = finalFailures(r as unknown as RawStatus);
    return {
      jobId: r.id,
      status: String(r.status),
      success: Boolean(r.success),
      errors: failures.filter((f) => f.kind !== 'test').map(failureText),
      componentsDeployed: Number(r.numberComponentsDeployed || 0),
      testsRun: Number(r.numberTestsCompleted || 0),
      coverage: coverageIn((r as unknown as RawStatus).details),
      testFailures: failures.filter((f) => f.kind === 'test').map(testFailureText),
      failures,
    };
  }

  async dependenciesOf(components: { type: string; name: string }[]): Promise<Dependency[]> {
    if (!components.length) return [];
    const out: Dependency[] = [];
    for (const c of components) {
      // Tooling API, beta in some orgs: names only, so treat results as hints.
      const name = c.type === 'CustomField' ? c.name.split('.').pop()!.replace(/__c$/, '') : c.name;
      try {
        const res = await this.conn.tooling.query<{
          MetadataComponentName: string;
          MetadataComponentType: string;
          RefMetadataComponentName: string;
        }>(
          `SELECT MetadataComponentName, MetadataComponentType, RefMetadataComponentName FROM MetadataComponentDependency WHERE RefMetadataComponentType = ${soqlString(c.type)} AND RefMetadataComponentName = ${soqlString(name)} LIMIT 200`,
        );
        for (const r of res.records) out.push({ component: `${c.type}:${c.name}`, usedBy: `${r.MetadataComponentType}:${r.MetadataComponentName}` });
      } catch {
        // Not available in this org or for this type.
      }
    }
    return out;
  }

  async deployHistory(since: string): Promise<DeployHistoryRow[]> {
    const res = await this.conn.tooling.query<{
      Id: string;
      Status: string;
      CreatedBy?: { Name: string };
      StartDate: string;
      CompletedDate: string;
      CheckOnly: boolean;
      NumberComponentsDeployed: number;
    }>(
      `SELECT Id, Status, CreatedBy.Name, StartDate, CompletedDate, CheckOnly, NumberComponentsDeployed FROM DeployRequest WHERE CreatedDate > ${since} ORDER BY CreatedDate ASC LIMIT 500`,
    );
    return res.records.map((r) => ({
      id: r.Id,
      status: r.Status,
      createdByName: r.CreatedBy?.Name,
      startDate: r.StartDate,
      completedDate: r.CompletedDate,
      checkOnly: r.CheckOnly,
      componentsDeployed: r.NumberComponentsDeployed,
    }));
  }
}


