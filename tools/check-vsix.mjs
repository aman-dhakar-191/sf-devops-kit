// Runs a real check with the extension as it sits inside the .vsix, so a file that packaging
// left out shows up here and not on someone's machine.
// Usage: node tools/check-vsix.mjs <unzipped .vsix>/extension
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FakeOrg, commit, makeProject, writeClass } from '../packages/core/test/helpers.js';
import { makeVscode } from '../packages/vscode/test/vscode-stub.js';

const extension = path.resolve(process.argv[2]);
const { activate } = await import(pathToFileURL(path.join(extension, 'lib/extension.js')));

const root = makeProject();
writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 1; }\n}');
writeClass(root, 'FooTest', '@isTest private class FooTest { @isTest static void t() { new Foo().a(); } }');
commit(root, 'first');
const org = new FakeOrg();
org.clock = Date.now();

// The answers: no orgs picked, no production orgs, "set up" message, then Deploy.
const stub = makeVscode({ folder: root, answers: { quickPick: [() => []], input: [''], info: [undefined, 'Deploy'] } });
await activate(stub.context, stub.vscode, { connect: async () => org, listOrgs: async () => [{ username: 'priya@example.com', alias: 'uat' }] });
const run = (id) => stub.vscode.commands.executeCommand(id);
const errors = () => stub.shown.filter((m) => m.kind === 'error').map((m) => m.message).join('\n');

await run('noctan.init');
const first = await run('noctan.deploy');
assert.equal(first?.deployed, true, errors());

// The second check works out a delta, which loads what the first one never touched.
writeClass(root, 'Foo', 'public class Foo {\n  public Integer a() { return 2; }\n}');
commit(root, 'change');
const check = await run('noctan.check');
assert.ok(check, errors());
assert.equal(check.full, false);
assert.deepEqual(check.deploy, { ApexClass: ['Foo'] });
console.log('Checked and deployed with the extension from the .vsix');
