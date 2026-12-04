'use strict';
// Minimal package.xml reader. Manifests produced by sfdx-git-delta and the
// Salesforce CLI are simple and machine-written, so a small parser is enough.
const fs = require('fs');

function decode(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Returns { TypeName: [member, ...] } for a package.xml string. */
function parseManifest(xml) {
  const types = {};
  const typeRe = /<types>([\s\S]*?)<\/types>/g;
  let m;
  while ((m = typeRe.exec(xml))) {
    const block = m[1];
    const name = (block.match(/<name>([\s\S]*?)<\/name>/) || [])[1];
    if (!name) continue;
    const members = [];
    const memRe = /<members>([\s\S]*?)<\/members>/g;
    let mm;
    while ((mm = memRe.exec(block))) members.push(decode(mm[1].trim()));
    const key = decode(name.trim());
    types[key] = (types[key] || []).concat(members);
  }
  return types;
}

function readManifest(file) {
  if (!file || !fs.existsSync(file)) return {};
  return parseManifest(fs.readFileSync(file, 'utf8'));
}

function countMembers(types) {
  return Object.values(types).reduce((n, list) => n + list.length, 0);
}

module.exports = { parseManifest, readManifest, countMembers };
