// Map of the project's local components to their files, built with the same resolver
// `sf project deploy` uses (@salesforce/source-deploy-retrieve).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ComponentSet, type SourceComponent } from '@salesforce/source-deploy-retrieve';
import { componentKey } from './util.js';

export type LocalComponent = {
  key: string;
  type: string;
  fullName: string;
  /** Absolute paths: the -meta.xml file first, then content files. */
  files: string[];
  parent?: string;
  /** Folder name the type lives in, such as classes or objects. */
  directoryName?: string;
};

export class SourceIndex {
  readonly byKey = new Map<string, LocalComponent>();
  private readonly lower = new Map<string, string>();

  constructor(readonly root: string, readonly dirs: string[]) {}

  static build(root: string, dirs: string[]): SourceIndex {
    const index = new SourceIndex(root, dirs);
    const fsPaths = dirs.map((d) => path.resolve(root, d));
    const set = ComponentSet.fromSource({ fsPaths });
    for (const c of set.getSourceComponents()) index.addComponent(c);
    return index;
  }

  private addComponent(c: SourceComponent, parent?: string): void {
    const files: string[] = [];
    if (c.xml) files.push(c.xml);
    try {
      for (const f of c.walkContent()) if (!files.includes(f)) files.push(f);
    } catch {
      // Some types have no content to walk.
    }
    const key = componentKey(c.type.name, c.fullName);
    this.byKey.set(key, { key, type: c.type.name, fullName: c.fullName, files, parent, directoryName: c.type.directoryName });
    this.lower.set(key.toLowerCase(), key);
    for (const child of c.getChildren()) this.addComponent(child, key);
  }

  get(key: string): LocalComponent | undefined {
    return this.byKey.get(key) || this.byKey.get(this.lower.get(key.toLowerCase()) || '');
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /** Top-level metadata types plus child types, for listing the org. */
  types(): string[] {
    return [...new Set([...this.byKey.values()].map((c) => c.type))].sort();
  }

  topLevel(): LocalComponent[] {
    return [...this.byKey.values()].filter((c) => !c.parent);
  }

  of(type: string): LocalComponent[] {
    return [...this.byKey.values()].filter((c) => c.type === type);
  }

  relative(file: string): string {
    return path.relative(this.root, file).split(path.sep).join('/');
  }

  /** Hash of a component's files as they are on disk now. */
  contentHash(key: string): string | undefined {
    const c = this.get(key);
    if (!c || !c.files.length) return undefined;
    const h = createHash('sha1');
    for (const f of [...c.files].sort()) {
      h.update(this.relative(f));
      h.update('\0');
      try {
        h.update(readFileSync(f));
      } catch {
        // Missing file: hash what is there.
      }
      h.update('\0');
    }
    return 'sha1:' + h.digest('hex');
  }
}

/**
 * The part of a path from the type's folder on, for matching a retrieved file to a local one:
 * force-app/main/default/classes/Foo.cls -> classes/Foo.cls
 */
export function pathFromTypeFolder(file: string, directoryName?: string): string {
  const parts = file.split(/[\\/]/);
  if (directoryName) {
    const i = parts.lastIndexOf(directoryName);
    if (i >= 0) return parts.slice(i).join('/');
  }
  return parts.slice(-2).join('/');
}
