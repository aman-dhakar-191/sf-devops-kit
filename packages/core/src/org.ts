// Everything the core asks of a Salesforce org, behind one interface so tests can use a fake.
import path from 'node:path';
import type { Connection } from '@salesforce/core';
import { ComponentSet, RegistryAccess } from '@salesforce/source-deploy-retrieve';
import { TypeMap } from './util.js';

export type OrgComponent = {
  type: string;
  fullName: string;
  lastModifiedDate: string;
  lastModifiedById?: string;
  lastModifiedByName?: string;
  createdDate?: string;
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
};

export type DeployOutcome = {
  jobId?: string;
  status: string;
  success: boolean;
  errors: string[];
  componentsDeployed?: number;
  testsRun?: number;
  testFailures?: string[];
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
  listMetadata(types: string[]): Promise<OrgComponent[]>;
  queryAuditTrail(since: string): Promise<AuditEntry[]>;
  retrieve(members: TypeMap, outputDir: string, opts?: { merge?: boolean; sourceDirs?: string[] }): Promise<RetrievedFile[]>;
  deploy(req: DeployRequest): Promise<DeployOutcome>;
  dependenciesOf(components: { type: string; name: string }[]): Promise<Dependency[]>;
  deployHistory(since: string): Promise<DeployHistoryRow[]>;
}

const soqlString = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export class SalesforceOrg implements OrgClient {
  private constructor(
    private readonly conn: Connection,
    readonly orgId: string,
    readonly username: string,
    readonly userId: string,
    readonly alias: string | undefined,
    readonly isSandbox: boolean | undefined,
  ) {}

  static async connect(conn: Connection, orgId: string, alias?: string): Promise<SalesforceOrg> {
    const username = conn.getUsername() || '';
    const user = await conn.query<{ Id: string }>(`SELECT Id FROM User WHERE Username = ${soqlString(username)} LIMIT 1`);
    let isSandbox: boolean | undefined;
    try {
      const org = await conn.query<{ IsSandbox: boolean }>('SELECT IsSandbox FROM Organization LIMIT 1');
      isSandbox = org.records[0]?.IsSandbox;
    } catch {
      isSandbox = undefined;
    }
    return new SalesforceOrg(conn, orgId, username, user.records[0]?.Id || '', alias, isSandbox);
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

  async retrieve(members: TypeMap, outputDir: string, opts: { merge?: boolean; sourceDirs?: string[] } = {}): Promise<RetrievedFile[]> {
    let set = this.componentSet(members);
    if (opts.merge && opts.sourceDirs?.length) {
      // Merge into the local files that already exist, as `sf project retrieve start` does.
      const local = ComponentSet.fromSource({ fsPaths: opts.sourceDirs, include: set });
      for (const c of set) local.add(c);
      set = local;
    }
    const op = await set.retrieve({ usernameOrConnection: this.conn, output: outputDir, merge: Boolean(opts.merge) });
    const result = await op.pollStatus();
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
    const result = await op.pollStatus({ timeout: { quantity: req.waitMinutes, unit: 'minutes' } as never, frequency: { quantity: 3, unit: 'seconds' } as never });
    const r = result.response;
    const failures = ([] as unknown[]).concat(r.details?.componentFailures || []) as { componentType?: string; fullName?: string; problem?: string; lineNumber?: string }[];
    const testFailures = ([] as unknown[]).concat(r.details?.runTestResult?.failures || []) as { name?: string; methodName?: string; message?: string }[];
    return {
      jobId: r.id,
      status: String(r.status),
      success: Boolean(r.success),
      errors: failures.map((f) => `${f.componentType || ''} ${f.fullName || ''}${f.lineNumber ? ` line ${f.lineNumber}` : ''}: ${f.problem || ''}`.trim()),
      componentsDeployed: Number(r.numberComponentsDeployed || 0),
      testsRun: Number(r.numberTestsCompleted || 0),
      testFailures: testFailures.map((t) => `${t.name}.${t.methodName}: ${t.message}`),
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


