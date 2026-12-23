// A whole backup through the real Salesforce libraries, with only the org connection faked.
// Run by the core's tests, and by verify-noctan-packages.sh against the built packages:
//   node tools/backup-smoke.mjs <folder of the core: the package, or the plugin's lib/core>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NS = 'xmlns="http://soap.sforce.com/2006/04/metadata"';
const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n${body}\n`;
const classMeta = xml(`<ApexClass ${NS}>\n    <apiVersion>62.0</apiVersion>\n    <status>Active</status>\n</ApexClass>`);
const field = (name) => `    <fields>\n        <fullName>${name}</fullName>\n        <label>${name}</label>\n        <length>40</length>\n        <type>Text</type>\n    </fields>`;

/** What the fake org holds, in the shape a metadata retrieve sends it. */
const ORG = {
  ApexClass: {
    Foo: { 'classes/Foo.cls': 'public class Foo {}\n', 'classes/Foo.cls-meta.xml': classMeta },
    Bar: { 'classes/Bar.cls': 'public class Bar {}\n', 'classes/Bar.cls-meta.xml': classMeta },
  },
  CustomObject: {
    Thing__c: { 'objects/Thing__c.object': xml(`<CustomObject ${NS}>\n    <label>Thing</label>\n${field('Note__c')}\n</CustomObject>`) },
    Account: { 'objects/Account.object': xml(`<CustomObject ${NS}>\n</CustomObject>`) },
    Case: { 'objects/Case.object': xml(`<CustomObject ${NS}>\n${field('Extra__c')}\n</CustomObject>`) },
  },
  CustomField: { 'Thing__c.Note__c': {}, 'Case.Extra__c': {} },
};

function fakeConnection(JSZip, state) {
  const retrieved = new Map();
  return {
    getUsername: () => 'dev@example.com',
    getApiVersion: () => '62.0',
    setApiVersion: () => {},
    retrieveMaxApiVersion: async () => '62.0',
    getAuthInfoFields: () => ({ orgId: '00D000000000001' }),
    query: async (soql) =>
      /FROM User/.test(soql) ? { records: [{ Id: '005DEV' }] } : /FROM Organization/.test(soql) ? { records: [{ IsSandbox: false, OrganizationType: 'Developer Edition' }] } : { records: [] },
    metadata: {
      list: async (queries) =>
        [queries].flat().flatMap(({ type }) =>
          Object.keys(ORG[type] || {}).map((fullName) => ({ type, fullName, lastModifiedDate: '2026-01-01T00:00:00.000Z', lastModifiedById: '005X', lastModifiedByName: 'Ravi' })),
        ),
      retrieve: async (request) => {
        const id = `09S${String(retrieved.size + 1).padStart(12, '0')}`;
        retrieved.set(id, request);
        state.requests.push(request);
        return { id };
      },
      checkRetrieveStatus: async (id) => {
        if (state.fail) return { id, status: 'Failed', success: 'false', done: 'true', errorStatusCode: 'LIMIT_EXCEEDED', errorMessage: state.fail };
        const zip = new JSZip();
        for (const { name, members } of [retrieved.get(id).unpackaged.types].flat())
          for (const member of [members].flat())
            for (const [file, body] of Object.entries(ORG[name]?.[member] || {})) zip.file(`unpackaged/${file}`, body);
        zip.file('unpackaged/package.xml', xml(`<Package ${NS}><version>62.0</version></Package>`));
        return { id, status: 'Succeeded', success: 'true', done: 'true', zipFile: (await zip.generateAsync({ type: 'nodebuffer' })).toString('base64'), fileProperties: [] };
      },
    },
  };
}

export async function runBackupSmoke(coreDir) {
  // A package folder, or the built code itself, as the plugin carries it in lib/core.
  const entry = ['lib/index.js', 'index.js'].map((p) => path.resolve(coreDir, p)).find(existsSync);
  assert.ok(entry, `no core in ${coreDir}`);
  const core = await import(pathToFileURL(entry).href);
  const sdr = createRequire(entry).resolve('@salesforce/source-deploy-retrieve');
  const JSZip = createRequire(sdr)('jszip');

  const root = mkdtempSync(path.join(tmpdir(), 'noctan-smoke-'));
  const put = (file, body) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), body);
  };
  const read = (file) => readFileSync(path.join(root, file), 'utf8');
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  try {
    put('sfdx-project.json', JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }));
    // Every Salesforce project has one, and with it the library ignores dot folders.
    put('.forceignore', 'package.xml\n**/jsconfig.json\n');
    put('force-app/main/default/classes/Foo.cls', ORG.ApexClass.Foo['classes/Foo.cls']);
    put('force-app/main/default/classes/Foo.cls-meta.xml', classMeta);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'dev@example.com');
    git('config', 'user.name', 'Dev');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');

    const state = { requests: [], fail: undefined };
    const org = await core.SalesforceOrg.connect(fakeConnection(JSZip, state), '00D000000000001', 'dev');
    const ctx = { root, org, orgLabel: 'dev' };

    const r = await core.backup(ctx, { metadata: ['ApexClass:*', 'CustomObject:*'] });
    assert.deepEqual(r.missing, [], 'everything chosen came back');
    assert.ok(r.added.includes('force-app/main/default/classes/Bar.cls'), r.added.join());
    assert.equal(read('force-app/main/default/classes/Bar.cls'), ORG.ApexClass.Bar['classes/Bar.cls']);
    assert.ok(r.added.includes('force-app/main/default/objects/Thing__c/fields/Note__c.field-meta.xml'), r.added.join());
    assert.ok(r.added.some((f) => f.includes('/objects/Case/')), 'a standard object with your field is taken');
    assert.ok(!r.added.some((f) => f.includes('/objects/Account/')), 'an untouched standard object is not');
    assert.ok(r.notes.some((n) => /1 standard object/.test(n)), r.notes.join());
    assert.equal(r.unchanged, 2, 'Foo was already the same');
    assert.ok(existsSync(path.join(root, r.dir, 'source/main/default/classes/Bar.cls')), 'the dated copy holds the files');

    // The overwrite guard fetches the org's copy into the same hidden folder.
    const copies = await org.retrieve({ ApexClass: ['Bar'] }, path.join(root, '.sf-devops-kit/tmp/guard'));
    assert.ok(copies.length && copies.every((f) => existsSync(f.filePath)), 'the guard gets files to compare');

    state.fail = 'Too many files in retrieve';
    await assert.rejects(core.backup(ctx, { metadata: ['ApexClass:*'] }), /Too many files in retrieve/);
    assert.equal(core.lastBackup(root).at, r.at, 'a failed run is not kept as a backup');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runBackupSmoke(process.argv[2] || 'packages/core');
  console.log('Backup through the real Salesforce libraries works');
}
