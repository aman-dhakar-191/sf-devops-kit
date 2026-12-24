// The real deploy call against the library's own polling, with only the org's answers faked.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ComponentSet, MetadataApiDeploy } from '@salesforce/source-deploy-retrieve';
import { DeployError, SalesforceOrg } from '../lib/index.js';

const ORG_ID = '00D000000000001';
const JOB = '0Af000000000001AAA';

const conn = (organization = {}) => ({
  getUsername: () => 'priya@example.com',
  query: async (soql) => ({ records: [soql.includes('FROM Organization') ? organization : { Id: '005PRIYA' }] }),
  retrieveMaxApiVersion: async () => '62.0',
  getApiVersion: () => '62.0',
  setApiVersion: () => {},
  getAuthInfoFields: () => ({ orgId: ORG_ID }),
});

/** Makes the next deploy a real library operation whose status reads come from the list. */
function fakeDeploy(t, connection, statuses) {
  const original = ComponentSet.fromManifest;
  t.after(() => {
    ComponentSet.fromManifest = original;
  });
  ComponentSet.fromManifest = async () => ({
    deploy: async () => {
      const op = new MetadataApiDeploy({ usernameOrConnection: connection, components: new ComponentSet(), id: JOB, apiOptions: {} });
      op.checkStatus = async () => {
        const next = statuses.shift();
        if (next instanceof Error) throw next;
        return { id: JOB, ...next };
      };
      return op;
    },
  });
}

const request = (onProgress) => ({ manifestPath: 'package.xml', destructiveMode: 'post', sourceDirs: [], checkOnly: false, waitMinutes: 1, onProgress });

test('a deploy waits for the org and reports progress and every reason it failed', async (t) => {
  const connection = conn();
  fakeDeploy(t, connection, [
    { done: false, status: 'InProgress', numberComponentsDeployed: 1, numberComponentsTotal: 2, numberTestsTotal: 2, stateDetail: 'Running Test: FooTest.t' },
    {
      done: true,
      status: 'Failed',
      success: false,
      numberComponentsDeployed: 2,
      numberComponentsTotal: 2,
      numberTestsCompleted: 1,
      numberTestErrors: 1,
      numberTestsTotal: 2,
      details: {
        componentFailures: { componentType: 'ApexClass', fullName: 'Foo', fileName: 'classes/Foo.cls', lineNumber: '3', columnNumber: '5', problem: 'Missing ;', problemType: 'Error' },
        runTestResult: {
          failures: [{ name: 'FooTest', methodName: 't', message: 'boom', stackTrace: 'Class.FooTest.t: line 1, column 1' }],
          codeCoverageWarnings: { name: { $: { 'xsi:nil': 'true' } }, message: 'Average test coverage is 65%, at least 75% is required.' },
        },
      },
    },
  ]);
  const org = await SalesforceOrg.connect(connection, ORG_ID);
  const progress = [];
  const out = await org.deploy(request((p) => progress.push(p)));
  assert.equal(out.success, false);
  assert.equal(out.jobId, JOB);
  assert.deepEqual(out.errors, ['ApexClass Foo line 3: Missing ;', 'Average test coverage is 65%, at least 75% is required.']);
  assert.deepEqual(out.testFailures, ['FooTest.t: boom']);
  assert.deepEqual(out.failures.map((f) => f.kind), ['component', 'test', 'coverage']);
  assert.deepEqual(progress.map((p) => p.status), ['Pending', 'InProgress', 'Failed']);
  assert.equal(progress[1].componentsDeployed, 1);
  assert.equal(progress[1].detail, 'Running Test: FooTest.t');
  assert.equal(progress[2].testErrors, 1);
});

test('when reading the status fails, the error carries the job id', async (t) => {
  const connection = conn();
  fakeDeploy(t, connection, [new Error('INVALID_SESSION_ID')]);
  const org = await SalesforceOrg.connect(connection, ORG_ID);
  await assert.rejects(
    () => org.deploy(request()),
    (e) => e instanceof DeployError && e.jobId === JOB && /may still be running/.test(e.message),
  );
});

test('connect reads what kind of org it is', async () => {
  const org = await SalesforceOrg.connect(conn({ IsSandbox: false, OrganizationType: 'Developer Edition', TrialExpirationDate: null }), ORG_ID);
  assert.equal(org.isSandbox, false);
  assert.equal(org.organizationType, 'Developer Edition');
  assert.equal(org.trialExpirationDate, undefined);
});

test('coverage is added up over the classes, rounding down', async () => {
  const { coveragePercent } = await import('../lib/org.js');
  assert.equal(coveragePercent([{ name: 'A', covered: 749, total: 1000 }]), 74);
  assert.equal(coveragePercent([{ name: 'A', covered: 1, total: 1 }, { name: 'B', covered: 0, total: 3 }]), 25);
});
