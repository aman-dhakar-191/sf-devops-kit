// Missing pieces: finds what the changed components refer to and checks that each piece is
// in the deploy or already in the target org. A fast pre-check, not a replacement for a
// check-only deploy.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SourceIndex } from './sourceIndex.js';
import { splitApex } from './tests.js';
import { splitKey } from './util.js';

export type Reference = { key: string; usedBy: string; file?: string; line?: number };

export type MissingResult = {
  /** In your repo but neither in the deploy nor in the org: the deploy would fail. */
  missing: Reference[];
  /** Nowhere: not in the deploy, the org or your repo. A typo or a deleted piece. */
  notFound: Reference[];
  /** New fields or classes that no permission set or profile in the deploy grants. */
  accessGaps: { key: string; reason: string }[];
  /** Components being deleted that something in the org still uses. */
  stillUsed: { key: string; usedBy: string[] }[];
  references: number;
};

export type MissingInput = {
  index: SourceIndex;
  deployKeys: string[];
  destroyKeys: string[];
  /** Is this component in the target org? */
  inOrg: (key: string) => boolean;
  /** Types whose org listing could be read; references of other types aren't judged "not found". */
  orgTypesRead: Set<string>;
  skipTypes: string[];
  stillUsed?: { component: string; usedBy: string }[];
};

const CUSTOM = /__(c|mdt|e|x|b|kav|share|history)$/i;
const isCustomName = (n: string) => CUSTOM.test(n);
// Objects whose fields commonly appear in Apex; anything custom is also an object.
const STANDARD_OBJECTS = new Set(
  'account contact lead opportunity case user task event campaign contract order product2 pricebook2 pricebookentry quote asset solution entitlement workorder orderitem opportunitylineitem campaignmember accountcontactrelation contentversion contentdocument'.split(
    ' ',
  ),
);

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function blank(code: string, start: number, end: number): string {
  return code.slice(0, start) + code.slice(start, end).replace(/[^\n]/g, ' ') + code.slice(end);
}

/** References in Apex code (comments and strings removed first). */
export function apexReferences(src: string, localClasses: Set<string>, selfName: string): { key: string; line: number }[] {
  let { code } = splitApex(src);
  const out: { key: string; line: number }[] = [];
  const add = (key: string, at: number) => out.push({ key, line: lineOf(code, at) });

  // SOQL: fields belong to the FROM object.
  const soqlRe = /\[\s*SELECT\s+([\s\S]*?)\s+FROM\s+([A-Za-z][A-Za-z0-9_]*)([\s\S]*?)\]/gi;
  let m: RegExpExecArray | null;
  const soqlSpans: [number, number][] = [];
  while ((m = soqlRe.exec(code))) {
    const obj = m[2];
    if (isCustomName(obj)) add(`CustomObject:${obj}`, m.index);
    const fieldText = `${m[1]} ${m[3]}`;
    const fieldRe = /(^|[^.\w])([A-Za-z][A-Za-z0-9_]*__c)\b/g;
    let f: RegExpExecArray | null;
    while ((f = fieldRe.exec(fieldText))) add(`CustomField:${obj}.${f[2]}`, m.index);
    soqlSpans.push([m.index, m.index + m[0].length]);
  }
  for (const [a, b] of soqlSpans) code = blank(code, a, b);

  // new Obj__c(Field__c = ...)
  const newRe = /\bnew\s+([A-Za-z][A-Za-z0-9_]*)\s*\(([^()]*)\)/g;
  while ((m = newRe.exec(code))) {
    const obj = m[1];
    const isObj = isCustomName(obj) || STANDARD_OBJECTS.has(obj.toLowerCase());
    if (!isObj) continue;
    const fRe = /\b([A-Za-z][A-Za-z0-9_]*__c)\s*=/g;
    let f: RegExpExecArray | null;
    while ((f = fRe.exec(m[2]))) add(`CustomField:${obj}.${f[1]}`, m.index);
  }

  // Variable types, so acc.Region__c can be read as Account.Region__c.
  const varTypes = new Map<string, string>();
  const declRe = /\b([A-Za-z][A-Za-z0-9_]*)(?:\s*<\s*([A-Za-z][A-Za-z0-9_]*)\s*>)?\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?=[=;,):])/g;
  while ((m = declRe.exec(code))) {
    const t = (m[2] || m[1]).toLowerCase();
    if (['return', 'new', 'else', 'throw'].includes(m[1].toLowerCase())) continue;
    varTypes.set(m[3].toLowerCase(), m[2] || m[1]);
    void t;
  }
  const dotRe = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z][A-Za-z0-9_]*__c)\b/g;
  while ((m = dotRe.exec(code))) {
    let obj = m[1];
    if (!isCustomName(obj) && !STANDARD_OBJECTS.has(obj.toLowerCase())) {
      const t = varTypes.get(obj.toLowerCase());
      if (!t || (!isCustomName(t) && !STANDARD_OBJECTS.has(t.toLowerCase()))) continue;
      obj = t;
    }
    add(`CustomField:${obj}.${m[2]}`, m.index);
  }

  // Custom objects named in code (types, sObject tokens).
  const objRe = /(^|[^.\w])([A-Za-z][A-Za-z0-9_]*__(?:c|mdt|e))\b(?!\s*=)/g;
  while ((m = objRe.exec(code))) {
    const prefix = code.slice(Math.max(0, m.index - 1), m.index + 1);
    if (prefix.includes('.')) continue;
    add(`CustomObject:${m[2]}`, m.index);
  }

  // Classes from this project.
  const idRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
  const seen = new Set<string>();
  while ((m = idRe.exec(code))) {
    const id = m[1].toLowerCase();
    if (id === selfName.toLowerCase() || seen.has(id) || !localClasses.has(id)) continue;
    seen.add(id);
    add(`ApexClass:${m[1]}`, m.index);
  }
  return out;
}

/** References in an LWC bundle's JavaScript and HTML. */
export function lwcReferences(files: { name: string; text: string }[], self: string): { key: string; line: number; file: string }[] {
  const out: { key: string; line: number; file: string }[] = [];
  for (const { name, text } of files) {
    const at = (i: number) => lineOf(text, i);
    if (name.endsWith('.js')) {
      const re = /from\s+['"]([^'"]+)['"]/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        const mod = m[1];
        let r: RegExpExecArray | null;
        if ((r = /^@salesforce\/schema\/([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)$/.exec(mod))) {
          if (isCustomName(r[2])) out.push({ key: `CustomField:${r[1]}.${r[2]}`, line: at(m.index), file: name });
          if (isCustomName(r[1])) out.push({ key: `CustomObject:${r[1]}`, line: at(m.index), file: name });
        } else if ((r = /^@salesforce\/schema\/([A-Za-z0-9_]+)$/.exec(mod))) {
          if (isCustomName(r[1])) out.push({ key: `CustomObject:${r[1]}`, line: at(m.index), file: name });
        } else if ((r = /^@salesforce\/apex\/(?:[A-Za-z0-9_]+\.)?([A-Za-z0-9_]+)\.[A-Za-z0-9_]+$/.exec(mod))) {
          out.push({ key: `ApexClass:${r[1]}`, line: at(m.index), file: name });
        } else if ((r = /^@salesforce\/label\/c\.([A-Za-z0-9_]+)$/.exec(mod))) {
          out.push({ key: `CustomLabel:${r[1]}`, line: at(m.index), file: name });
        } else if ((r = /^c\/([A-Za-z0-9_]+)$/.exec(mod)) && r[1] !== self) {
          out.push({ key: `LightningComponentBundle:${r[1]}`, line: at(m.index), file: name });
        }
      }
    } else if (name.endsWith('.html')) {
      const re = /<c-([a-z0-9-]+)/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        const camel = m[1].replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
        if (camel !== self) out.push({ key: `LightningComponentBundle:${camel}`, line: at(m.index), file: name });
      }
    }
  }
  return out;
}

function tagValues(xml: string, tag: string): { value: string; index: number }[] {
  const re = new RegExp(`<${tag}>([^<]+)</${tag}>`, 'g');
  const out: { value: string; index: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push({ value: m[1].trim(), index: m.index });
  return out;
}

/** References in metadata XML: flows, layouts, permission sets, profiles, fields. */
export function xmlReferences(type: string, fullName: string, xml: string): { key: string; line: number }[] {
  const out: { key: string; line: number }[] = [];
  const add = (key: string, i: number) => out.push({ key, line: lineOf(xml, i) });
  if (type === 'Flow') {
    const blockRe = /<(recordLookups|recordUpdates|recordCreates|recordDeletes)>([\s\S]*?)<\/\1>/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(xml))) {
      const obj = (/<object>([^<]+)<\/object>/.exec(m[2]) || [])[1];
      if (!obj) continue;
      if (isCustomName(obj)) add(`CustomObject:${obj}`, m.index);
      for (const tag of ['field', 'queriedFields']) for (const v of tagValues(m[2], tag)) if (isCustomName(v.value)) add(`CustomField:${obj}.${v.value}`, m.index + v.index);
    }
    const actionRe = /<actionCalls>([\s\S]*?)<\/actionCalls>/g;
    while ((m = actionRe.exec(xml))) {
      if (!/<actionType>apex<\/actionType>/.test(m[1])) continue;
      const cls = (/<actionName>([^<]+)<\/actionName>/.exec(m[1]) || [])[1];
      if (cls) add(`ApexClass:${cls.trim()}`, m.index);
    }
    for (const v of tagValues(xml, 'apexClass')) add(`ApexClass:${v.value}`, v.index);
  } else if (type === 'Layout') {
    const obj = fullName.split('-')[0];
    for (const v of tagValues(xml, 'field')) if (isCustomName(v.value)) add(`CustomField:${obj}.${v.value}`, v.index);
  } else if (type === 'PermissionSet' || type === 'Profile') {
    for (const v of tagValues(xml, 'field')) {
      const [obj, field] = v.value.split('.');
      if (field && isCustomName(field)) add(`CustomField:${v.value}`, v.index);
      if (field && isCustomName(obj)) add(`CustomObject:${obj}`, v.index);
    }
    for (const v of tagValues(xml, 'apexClass')) add(`ApexClass:${v.value}`, v.index);
    for (const v of tagValues(xml, 'object')) if (isCustomName(v.value)) add(`CustomObject:${v.value}`, v.index);
  } else if (type === 'CustomField') {
    const obj = fullName.split('.')[0];
    if (isCustomName(obj)) add(`CustomObject:${obj}`, 0);
    for (const v of tagValues(xml, 'referenceTo')) if (isCustomName(v.value)) add(`CustomObject:${v.value}`, v.index);
  }
  return out;
}

const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return '';
  }
};

/** Fields that need no field-level access: required and master-detail fields. */
function needsAccess(fieldXml: string): boolean {
  if (/<required>true<\/required>/.test(fieldXml)) return false;
  if (/<type>MasterDetail<\/type>/.test(fieldXml)) return false;
  return true;
}

export function findMissing(input: MissingInput): MissingResult {
  const { index } = input;
  const skip = new Set(input.skipTypes);
  const deploy = new Set(input.deployKeys.map((k) => k.toLowerCase()));
  const destroy = new Set(input.destroyKeys.map((k) => k.toLowerCase()));
  const localClasses = new Set(index.of('ApexClass').map((c) => c.fullName.toLowerCase()));
  const refs: Reference[] = [];

  for (const key of input.deployKeys) {
    const { type, fullName } = splitKey(key);
    if (skip.has(type)) continue;
    const local = index.get(key);
    if (!local) continue;
    const rel = (f: string) => index.relative(f);
    if (type === 'ApexClass' || type === 'ApexTrigger') {
      const file = local.files.find((f) => /\.(cls|trigger)$/.test(f));
      if (!file) continue;
      for (const r of apexReferences(read(file), localClasses, fullName)) refs.push({ key: r.key, usedBy: key, file: rel(file), line: r.line });
    } else if (type === 'LightningComponentBundle') {
      const files = local.files.filter((f) => /\.(js|html)$/.test(f) && !f.includes('__tests__')).map((f) => ({ name: f, text: read(f) }));
      for (const r of lwcReferences(files, fullName)) refs.push({ key: r.key, usedBy: key, file: rel(r.file), line: r.line });
    } else if (local.files[0]?.endsWith('.xml')) {
      const xmlFile = local.files[0];
      for (const r of xmlReferences(type, fullName, read(xmlFile))) refs.push({ key: r.key, usedBy: key, file: rel(xmlFile), line: r.line });
    }
  }

  // One finding per piece and user.
  const uniq = new Map<string, Reference>();
  for (const r of refs) {
    const k = `${r.key.toLowerCase()}|${r.usedBy}`;
    if (!uniq.has(k)) uniq.set(k, r);
  }

  const covered = (key: string): boolean => {
    const lower = key.toLowerCase();
    if (deploy.has(lower)) return true;
    const { type, fullName } = splitKey(key);
    // A custom object deployed from source carries its fields.
    if (type === 'CustomField' && deploy.has(`customobject:${fullName.split('.')[0].toLowerCase()}`)) return true;
    return false;
  };

  const result: MissingResult = { missing: [], notFound: [], accessGaps: [], stillUsed: [], references: uniq.size };
  for (const r of uniq.values()) {
    const { type, fullName } = splitKey(r.key);
    if (skip.has(type)) continue;
    if (type === 'CustomField' || type === 'CustomObject') {
      const name = fullName.split('.').pop() as string;
      if (!isCustomName(name)) continue;
    }
    if (covered(r.key)) continue;
    if (destroy.has(r.key.toLowerCase())) {
      result.missing.push({ ...r });
      continue;
    }
    if (input.inOrg(r.key)) continue;
    if (index.has(r.key)) result.missing.push(r);
    else if (input.orgTypesRead.has(type)) result.notFound.push(r);
  }

  // Access gaps for new fields and Apex reachable from the UI.
  const grants = { fields: new Set<string>(), classes: new Set<string>() };
  for (const key of input.deployKeys) {
    const { type } = splitKey(key);
    if (type !== 'PermissionSet' && type !== 'Profile') continue;
    const xml = read(index.get(key)?.files[0] || '');
    const fpRe = /<fieldPermissions>([\s\S]*?)<\/fieldPermissions>/g;
    let m: RegExpExecArray | null;
    while ((m = fpRe.exec(xml))) {
      const f = (/<field>([^<]+)<\/field>/.exec(m[1]) || [])[1];
      if (f && /<readable>true<\/readable>/.test(m[1])) grants.fields.add(f.trim().toLowerCase());
    }
    const caRe = /<classAccesses>([\s\S]*?)<\/classAccesses>/g;
    while ((m = caRe.exec(xml))) {
      const c = (/<apexClass>([^<]+)<\/apexClass>/.exec(m[1]) || [])[1];
      if (c && /<enabled>true<\/enabled>/.test(m[1])) grants.classes.add(c.trim().toLowerCase());
    }
  }
  for (const key of input.deployKeys) {
    const { type, fullName } = splitKey(key);
    if (skip.has(type) || input.inOrg(key)) continue;
    const local = index.get(key);
    if (!local) continue;
    if (type === 'CustomField') {
      if (!needsAccess(read(local.files[0]))) continue;
      if (!grants.fields.has(fullName.toLowerCase()))
        result.accessGaps.push({ key, reason: 'new field, and no permission set or profile in this deploy gives read access' });
    } else if (type === 'ApexClass') {
      const src = read(local.files.find((f) => f.endsWith('.cls')) || '');
      if (!/@AuraEnabled|@RestResource|\bwebservice\b/i.test(src)) continue;
      if (!grants.classes.has(fullName.toLowerCase()))
        result.accessGaps.push({ key, reason: 'new class called from the UI or API, and no permission set or profile in this deploy grants it' });
    }
  }

  // Deletions still in use in the org.
  const byComponent = new Map<string, Set<string>>();
  for (const d of input.stillUsed || []) {
    if (destroy.has(d.usedBy.toLowerCase())) continue;
    (byComponent.get(d.component) || byComponent.set(d.component, new Set()).get(d.component)!).add(d.usedBy);
  }
  for (const [key, users] of byComponent) result.stillUsed.push({ key, usedBy: [...users].sort() });

  void path;
  return result;
}
