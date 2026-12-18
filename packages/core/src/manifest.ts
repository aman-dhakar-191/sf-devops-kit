// package.xml reading and writing. Manifests here are machine-written, so a small parser is enough.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { TypeMap } from './util.js';

function decode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function encode(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function parseManifest(xml: string): TypeMap {
  const types: TypeMap = {};
  const typeRe = /<types>([\s\S]*?)<\/types>/g;
  let m;
  while ((m = typeRe.exec(xml))) {
    const block = m[1];
    const name = (block.match(/<name>([\s\S]*?)<\/name>/) || [])[1];
    if (!name) continue;
    const members: string[] = [];
    const memRe = /<members>([\s\S]*?)<\/members>/g;
    let mm;
    while ((mm = memRe.exec(block))) members.push(decode(mm[1].trim()));
    const key = decode(name.trim());
    types[key] = (types[key] || []).concat(members);
  }
  return types;
}

export function readManifest(file: string | undefined): TypeMap {
  if (!file || !existsSync(file)) return {};
  return parseManifest(readFileSync(file, 'utf8'));
}

export function manifestXml(types: TypeMap, apiVersion?: string): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<Package xmlns="http://soap.sforce.com/2006/04/metadata">'];
  for (const type of Object.keys(types).sort()) {
    const members = [...new Set(types[type])].sort();
    if (!members.length) continue;
    lines.push('    <types>');
    for (const m of members) lines.push(`        <members>${encode(m)}</members>`);
    lines.push(`        <name>${encode(type)}</name>`);
    lines.push('    </types>');
  }
  if (apiVersion) lines.push(`    <version>${encode(apiVersion)}</version>`);
  lines.push('</Package>', '');
  return lines.join('\n');
}

export function writeManifest(file: string, types: TypeMap, apiVersion?: string): string {
  writeFileSync(file, manifestXml(types, apiVersion));
  return file;
}
