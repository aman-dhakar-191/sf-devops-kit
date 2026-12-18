import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

export const CONFIG_FILE = '.sf-devops-kit.yml';

export type CheckMode = 'block' | 'warn' | 'off';
export type TestLevel = 'smart' | 'relevant' | 'RunLocalTests' | 'RunAllTestsInOrg' | 'RunSpecifiedTests' | 'NoTestRun';

export type Config = {
  defaultOrg?: string;
  productionOrgs: string[];
  testLevel: TestLevel;
  testFallback: 'RunLocalTests' | 'RunAllTestsInOrg' | 'fail';
  tests: string[];
  overwriteGuard: CheckMode;
  missingPieces: CheckMode;
  auditTrail: boolean;
  skipTypes: string[];
  uncommitted: 'block' | 'include';
  destructiveChanges: 'post' | 'pre' | 'none';
  wait: number;
  apiVersion?: string;
  ignoreFile?: string;
  tag: boolean;
};

export const DEFAULT_CONFIG: Config = {
  productionOrgs: [],
  testLevel: 'smart',
  testFallback: 'RunLocalTests',
  tests: [],
  overwriteGuard: 'block',
  missingPieces: 'warn',
  auditTrail: true,
  skipTypes: [],
  uncommitted: 'block',
  destructiveChanges: 'post',
  wait: 60,
  tag: true,
};

const MODES = ['block', 'warn', 'off'];
const LEVELS = ['smart', 'relevant', 'RunLocalTests', 'RunAllTestsInOrg', 'RunSpecifiedTests', 'NoTestRun'];

function list(v: unknown, key: string): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.map(String);
  throw new Error(`${CONFIG_FILE}: ${key} must be a list`);
}

function oneOf<T extends string>(v: unknown, key: string, allowed: string[], def: T): T {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean' && allowed.includes(v ? 'block' : 'off')) return (v ? 'block' : 'off') as T;
  if (!allowed.includes(String(v))) throw new Error(`${CONFIG_FILE}: ${key} must be ${allowed.join(', ')} (got ${String(v)})`);
  return String(v) as T;
}

/** Reads .sf-devops-kit.yml from the project root. A missing file gives the defaults. */
export function loadConfig(root: string): Config {
  const file = path.join(root, CONFIG_FILE);
  if (!existsSync(file)) return { ...DEFAULT_CONFIG };
  let raw: Record<string, unknown>;
  try {
    raw = (parse(readFileSync(file, 'utf8')) as Record<string, unknown>) || {};
  } catch (e) {
    throw new Error(`Could not read ${CONFIG_FILE}: ${(e as Error).message}`);
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${CONFIG_FILE} must be a list of settings (key: value)`);
  const known = new Set([
    'default-org', 'production-orgs', 'test-level', 'test-fallback', 'tests', 'overwrite-guard', 'missing-pieces',
    'audit-trail', 'skip-types', 'uncommitted', 'destructive-changes', 'wait', 'api-version', 'ignore-file', 'tag',
  ]);
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new Error(`${CONFIG_FILE}: unknown setting "${k}"`);
  const wait = raw.wait === undefined ? DEFAULT_CONFIG.wait : Number(raw.wait);
  if (!Number.isFinite(wait) || wait <= 0) throw new Error(`${CONFIG_FILE}: wait must be a number of minutes`);
  return {
    defaultOrg: raw['default-org'] ? String(raw['default-org']) : undefined,
    productionOrgs: list(raw['production-orgs'], 'production-orgs'),
    testLevel: oneOf(raw['test-level'], 'test-level', LEVELS, DEFAULT_CONFIG.testLevel),
    testFallback: oneOf(raw['test-fallback'], 'test-fallback', ['RunLocalTests', 'RunAllTestsInOrg', 'fail'], DEFAULT_CONFIG.testFallback),
    tests: list(raw.tests, 'tests'),
    overwriteGuard: oneOf(raw['overwrite-guard'], 'overwrite-guard', MODES, DEFAULT_CONFIG.overwriteGuard),
    missingPieces: oneOf(raw['missing-pieces'], 'missing-pieces', MODES, DEFAULT_CONFIG.missingPieces),
    auditTrail: raw['audit-trail'] === undefined ? true : Boolean(raw['audit-trail']),
    skipTypes: list(raw['skip-types'], 'skip-types'),
    uncommitted: oneOf(raw.uncommitted, 'uncommitted', ['block', 'include'], DEFAULT_CONFIG.uncommitted),
    destructiveChanges: oneOf(raw['destructive-changes'], 'destructive-changes', ['post', 'pre', 'none'], DEFAULT_CONFIG.destructiveChanges),
    wait,
    apiVersion: raw['api-version'] ? String(raw['api-version']) : undefined,
    ignoreFile: raw['ignore-file'] ? String(raw['ignore-file']) : undefined,
    tag: raw.tag === undefined ? true : Boolean(raw.tag),
  };
}

export function starterConfig(defaultOrg?: string, productionOrgs: string[] = []): string {
  return [
    '# Settings for sf noctan. A flag on the command line overrides these for one run.',
    `default-org: ${defaultOrg || ''}            # org used when --target-org is left out`,
    `production-orgs: [${productionOrgs.join(', ')}]       # aliases or usernames; RunLocalTests at least`,
    'test-level: smart              # smart | relevant | RunLocalTests | RunAllTestsInOrg | NoTestRun',
    'test-fallback: RunLocalTests   # what smart runs when a changed class has no test: RunLocalTests | RunAllTestsInOrg | fail',
    'overwrite-guard: block         # block | warn | off',
    'missing-pieces: warn           # block | warn | off',
    'audit-trail: true              # also read Setup Audit Trail for who changed what',
    'skip-types: []                 # metadata types the checks ignore, for example [Profile]',
    'uncommitted: block             # block | include (deploy uncommitted changes on top of HEAD)',
    'destructive-changes: post      # post | pre | none',
    'wait: 60                       # minutes to wait for a deploy',
    'tag: true                      # tag each successful deploy in local git',
    '',
  ].join('\n');
}

export function writeStarterConfig(root: string, defaultOrg?: string, productionOrgs: string[] = []): boolean {
  const file = path.join(root, CONFIG_FILE);
  if (existsSync(file)) return false;
  writeFileSync(file, starterConfig(defaultOrg, productionOrgs));
  return true;
}
