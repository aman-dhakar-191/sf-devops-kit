// Pieces every `sf noctan` command shares: the org connection, common flags and error handling.
import { Org, SfError, StateAggregator } from '@salesforce/core';
import { Flags } from '@salesforce/sf-plugins-core';
import { Context, OrgClient, SalesforceOrg, exitCode, findProjectRoot, loadConfig, CheckResult } from '@sf-devops-kit/core';

export const targetOrgFlag = Flags.string({
  char: 'o',
  summary: 'Org alias or username. Defaults to default-org in .sf-devops-kit.yml, then your sf target-org.',
});

export const rangeFlags = {
  from: Flags.string({ summary: 'Start of the delta. Defaults to the commit of the last successful deploy to this org.' }),
  to: Flags.string({ summary: 'End of the delta. Defaults to HEAD plus uncommitted work.' }),
  'test-level': Flags.string({
    summary: 'smart, relevant, NoTestRun, RunSpecifiedTests, RunLocalTests or RunAllTestsInOrg. Defaults to test-level in the config.',
    options: ['smart', 'relevant', 'NoTestRun', 'RunSpecifiedTests', 'RunLocalTests', 'RunAllTestsInOrg'],
  }),
  tests: Flags.string({ summary: 'Test classes to run as well, comma separated.' }),
  'include-missing': Flags.boolean({ summary: 'Add missing pieces that are in your repo to the deploy.' }),
  'allow-missing': Flags.boolean({ summary: "Don't block on missing pieces." }),
  'allow-overwrite': Flags.string({ summary: 'Deploy over a change made in the org, for example ApexClass:Foo. Repeat for more, or pass * for all.', multiple: true }),
  'include-uncommitted': Flags.boolean({ summary: 'Include uncommitted files on top of HEAD.' }),
};

/** Turns an error from the core into an sf error with exit code 2 (tool error). */
export function toolError(e: unknown): SfError {
  if (e instanceof SfError) return e;
  const err = new SfError((e as Error)?.message || String(e), 'NoctanError');
  err.exitCode = 2;
  return err;
}

export function projectRoot(): string {
  const root = findProjectRoot(process.cwd());
  if (!root) throw toolError(new Error('No sfdx-project.json found here or in a parent folder. Run this inside a Salesforce DX project.'));
  return root;
}

export type OrgFactory = (aliasOrUsername: string | undefined) => Promise<OrgClient>;

/** Real connection through the sf CLI's stored auth. Tests swap this out. */
export const connectOrg: { factory: OrgFactory } = {
  factory: async (aliasOrUsername) => {
    const org = await Org.create(aliasOrUsername ? { aliasOrUsername } : {});
    const username = org.getUsername();
    let alias: string | undefined;
    try {
      const state = await StateAggregator.getInstance();
      alias = username ? state.aliases.get(username) || undefined : undefined;
    } catch {
      alias = undefined;
    }
    return SalesforceOrg.connect(org.getConnection(), org.getOrgId(), alias || aliasOrUsername);
  },
};

export async function context(root: string, targetOrg: string | undefined, log: (m: string) => void): Promise<Context> {
  const config = loadConfig(root);
  const label = targetOrg || config.defaultOrg;
  try {
    const org = await connectOrg.factory(label);
    return { root, config, org, orgLabel: label || org.alias || org.username, progress: log };
  } catch (e) {
    throw toolError(new Error(`Could not connect to ${label ? `org '${label}'` : 'your default org'}: ${(e as Error).message}`));
  }
}

export function splitList(value?: string): string[] | undefined {
  if (!value) return undefined;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

export function checkFlags(flags: Record<string, unknown>) {
  return {
    from: flags.from as string | undefined,
    to: flags.to as string | undefined,
    testLevel: flags['test-level'] as string | undefined,
    tests: splitList(flags.tests as string | undefined),
    includeMissing: Boolean(flags['include-missing']),
    allowMissing: Boolean(flags['allow-missing']),
    allowOverwrite: (flags['allow-overwrite'] as string[] | undefined) || [],
    includeUncommitted: Boolean(flags['include-uncommitted']),
  };
}

/** Sets the exit code from a check or deploy: 0 clean, 1 blocked or failed. */
export function setExit(r: CheckResult): void {
  const code = exitCode(r);
  if (code) process.exitCode = code;
}

/** A smaller JSON shape for --json: what a script needs, not every internal detail. */
export function jsonResult(r: CheckResult & { deployed?: boolean; tag?: string; outcome?: unknown; checkOnly?: boolean; dryRun?: boolean }) {
  return {
    org: { id: r.orgId, alias: r.alias },
    from: r.from,
    to: r.to,
    uncommitted: r.dirty,
    full: r.full,
    deploy: r.deploy,
    destroy: r.destroy,
    newInOrg: r.added,
    tests: { testLevel: r.tests.testLevel, tests: r.tests.tests, reason: r.tests.reason },
    blocking: r.blocking,
    warnings: r.warnings,
    overrides: r.overrides,
    seenInOrg: r.seen.length,
    ...(r.deployed !== undefined ? { deployed: r.deployed, checkOnly: r.checkOnly, dryRun: r.dryRun, tag: r.tag, outcome: r.outcome } : {}),
  };
}
