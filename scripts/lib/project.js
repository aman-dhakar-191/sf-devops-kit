'use strict';
const fs = require('fs');
const path = require('path');

/** Package directories from sfdx-project.json, relative to the project root. */
function packageDirectories(root) {
  const file = path.join(root, 'sfdx-project.json');
  if (!fs.existsSync(file)) return [];
  try {
    const project = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (project.packageDirectories || []).map((d) => d.path).filter(Boolean);
  } catch (e) {
    throw new Error(`Could not read sfdx-project.json: ${e.message}`);
  }
}

const SKIP = new Set(['node_modules', '.git', '.sf', '.sfdx', '.localdevserver']);

/** Recursively lists files under dir whose names end with one of exts. */
function listFiles(dir, exts, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, exts, out);
    else if (exts.some((x) => e.name.endsWith(x))) out.push(full);
  }
  return out;
}

module.exports = { packageDirectories, listFiles };
