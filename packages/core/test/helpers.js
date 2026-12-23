// Test helpers: a throwaway Salesforce DX project in a git repo, and a fake org.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const CLASS_META = '<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">\n    <apiVersion>62.0</apiVersion>\n    <status>Active</status>\n</ApexClass>\n';

export function makeProject() {
  const root = mkdtempSync(path.join(tmpdir(), 'noctan-test-'));
  writeFileSync(path.join(root, 'sfdx-project.json'), JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }));
  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.email', 'priya@example.com');
  sh(root, 'config', 'user.name', 'Priya');
  sh(root, 'config', 'commit.gpgsign', 'false');
  sh(root, 'config', 'tag.gpgsign', 'false');
  return root;
}

export function writeClass(root, name, body) {
  const dir = path.join(root, 'force-app/main/default/classes');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.cls`), body);
  writeFileSync(path.join(dir, `${name}.cls-meta.xml`), CLASS_META);
}

export function writeField(root, object, field, extra = '<type>Text</type><length>40</length>') {
  const dir = path.join(root, `force-app/main/default/objects/${object}/fields`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, `${field}.field-meta.xml`),
    `<?xml version="1.0" encoding="UTF-8"?>\n<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">\n    <fullName>${field}</fullName>\n    <label>${field}</label>\n    ${extra}\n</CustomField>\n`,
  );
}

export function commit(root, message) {
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', message);
  return sh(root, 'rev-parse', 'HEAD');
}

const DIRS = { ApexClass: 'classes', ApexTrigger: 'triggers', CustomField: 'objects' };

/** Fake org: components with dates and file contents keyed by path from the type folder. */
export class FakeOrg {
  constructor({ orgId = '00D000000000001', username = 'priya@example.com', userId = '005PRIYA', alias = 'uat', isSandbox = true } = {}) {
    Object.assign(this, { orgId, username, userId, alias, isSandbox });
    this.components = new Map(); // key -> { type, fullName, lastModifiedDate, lastModifiedById, lastModifiedByName, files: { suffix: text } }
    this.audit = [];
    this.deploys = [];
    this.clock = new Date('2026-12-17T10:00:00Z').getTime();
    this.deps = [];
  }
  tick(minutes = 5) {
    this.clock += minutes * 60000;
    return new Date(this.clock).toISOString();
  }
  put(key, files, { byId = '005RAVI', byName = 'Ravi Kumar', at } = {}) {
    const [type, fullName] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    this.components.set(key, { type, fullName, lastModifiedDate: at || this.tick(), lastModifiedById: byId, lastModifiedByName: byName, files });
  }
  async listMetadata(types) {
    return [...this.components.values()].filter((c) => types.includes(c.type)).map(({ files, ...rest }) => ({ ...rest }));
  }
  async queryAuditTrail(since) {
    return this.audit.filter((a) => a.createdDate > since);
  }
  async retrieve(members, outputDir) {
    const out = [];
    for (const [type, names] of Object.entries(members))
      for (const fullName of names) {
        const c = this.components.get(`${type}:${fullName}`);
        if (!c) continue;
        for (const [suffix, text] of Object.entries(c.files)) {
          const file = path.join(outputDir, 'main', 'default', suffix);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, text);
          out.push({ type, fullName, filePath: file });
        }
      }
    return out;
  }
  async deploy(req) {
    this.deploys.push(req);
    if (this.onDeploy) return this.onDeploy(req);
    if (this.failNext) {
      this.failNext = false;
      return { jobId: '0Af000000000BAD', status: 'Failed', success: false, errors: ['ApexClass Foo line 1: boom'] };
    }
    if (req.checkOnly) return { jobId: '0Af000000000VAL', status: 'Succeeded', success: true, errors: [] };
    const manifest = readFileSync(req.manifestPath, 'utf8');
    const at = this.tick(1);
    const typeRe = /<types>([\s\S]*?)<\/types>/g;
    let m;
    while ((m = typeRe.exec(manifest))) {
      const type = /<name>(.*?)<\/name>/.exec(m[1])[1];
      for (const mm of m[1].matchAll(/<members>(.*?)<\/members>/g)) {
        const fullName = mm[1];
        const files = {};
        const dir = DIRS[type] || type.toLowerCase();
        for (const d of req.sourceDirs) {
          if (type === 'ApexClass') {
            for (const f of [`${fullName}.cls`, `${fullName}.cls-meta.xml`]) {
              try {
                files[`${dir}/${f}`] = readFileSync(path.join(d, 'main/default/classes', f), 'utf8');
              } catch {}
            }
          }
        }
        this.components.set(`${type}:${fullName}`, { type, fullName, lastModifiedDate: at, lastModifiedById: this.userId, lastModifiedByName: 'Priya', files });
      }
    }
    if (req.destructivePath) {
      const d = readFileSync(req.destructivePath, 'utf8');
      for (const t of d.matchAll(/<types>([\s\S]*?)<\/types>/g)) {
        const type = /<name>(.*?)<\/name>/.exec(t[1])[1];
        for (const mm of t[1].matchAll(/<members>(.*?)<\/members>/g)) this.components.delete(`${type}:${mm[1]}`);
      }
    }
    return { jobId: `0Af00000000${String(this.deploys.length).padStart(4, '0')}`, status: 'Succeeded', success: true, errors: [], componentsDeployed: 1 };
  }
  async dependenciesOf(components) {
    return this.deps.filter((d) => components.some((c) => `${c.type}:${c.name}` === d.component));
  }
  async deployHistory() {
    return [];
  }
}

export function classFiles(name, body) {
  return { [`classes/${name}.cls`]: body, [`classes/${name}.cls-meta.xml`]: CLASS_META };
}
