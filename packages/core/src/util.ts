import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Metadata members by type: { ApexClass: ['Foo', 'Bar'] }. */
export type TypeMap = Record<string, string[]>;

export function sha256(text: string): string {
  return 'sha256:' + createHash('sha256').update(text).digest('hex');
}

export function sha1(text: string | Buffer): string {
  return 'sha1:' + createHash('sha1').update(text).digest('hex');
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A folder for one machine's files, which git ignores without touching your .gitignore. */
export function ensurePrivateDir(dir: string): string {
  ensureDir(dir);
  const ignore = path.join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  return dir;
}

/** "ApexClass:Foo" */
export function componentKey(type: string, fullName: string): string {
  return `${type}:${fullName}`;
}

export function splitKey(key: string): { type: string; fullName: string } {
  const i = key.indexOf(':');
  if (i < 1) throw new Error(`"${key}" is not Type:Name, for example ApexClass:AccountService`);
  return { type: key.slice(0, i), fullName: key.slice(i + 1) };
}

export function keysOf(map: TypeMap): string[] {
  const out: string[] = [];
  for (const [type, members] of Object.entries(map)) for (const m of members) out.push(componentKey(type, m));
  return out.sort();
}

export function mapFromKeys(keys: Iterable<string>): TypeMap {
  const out: TypeMap = {};
  for (const key of keys) {
    const { type, fullName } = splitKey(key);
    (out[type] ||= []).includes(fullName) || out[type].push(fullName);
  }
  for (const list of Object.values(out)) list.sort();
  return out;
}

export function countMembers(map: TypeMap): number {
  return Object.values(map).reduce((n, list) => n + list.length, 0);
}

export function mergeMaps(...maps: TypeMap[]): TypeMap {
  return mapFromKeys(maps.flatMap(keysOf));
}

/** Parses "7d", "12h", "30m" or an ISO date into an ISO timestamp. */
export function parseSince(value: string, now = new Date()): string {
  const m = /^(\d+)\s*([dhm])$/i.exec(value.trim());
  if (m) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit === 'd' ? n * 86400000 : unit === 'h' ? n * 3600000 : n * 60000;
    return new Date(now.getTime() - ms).toISOString();
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`Cannot read "${value}" as a time. Use 7d, 12h, 30m or a date like 2026-12-01.`);
  return d.toISOString();
}

/** Lines of a and b that differ, as a short unified-looking diff (no context lines). */
export function shortDiff(a: string, b: string, labelA: string, labelB: string, max = 40): string {
  const al = a.replace(/\r\n/g, '\n').split('\n');
  const bl = b.replace(/\r\n/g, '\n').split('\n');
  // Longest common subsequence on lines; fine for source files of normal size.
  const n = al.length;
  const m = bl.length;
  if (n * m > 4_000_000) return `--- ${labelA}\n+++ ${labelB}\n(files too large to compare line by line)`;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = al[i] === bl[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [`--- ${labelA}`, `+++ ${labelB}`];
  let i = 0;
  let j = 0;
  let shown = 0;
  while ((i < n || j < m) && shown < max) {
    if (i < n && j < m && al[i] === bl[j]) {
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
      out.push(`+${String(j + 1).padStart(5)} ${bl[j++]}`);
      shown++;
    } else {
      out.push(`-${String(i + 1).padStart(5)} ${al[i++]}`);
      shown++;
    }
  }
  if (shown >= max) out.push('(more lines differ)');
  return out.join('\n');
}

/** Compares two text files ignoring line endings and trailing white space. */
export function sameText(a: string, b: string): boolean {
  return normalizeText(a) === normalizeText(b);
}

export function normalizeText(s: string): string {
  return s
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .trim();
}
