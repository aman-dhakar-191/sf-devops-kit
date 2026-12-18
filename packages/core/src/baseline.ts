// What each org looked like when this machine last retrieved or deployed a component.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { baselineFile } from './state.js';
import { ensureDir } from './util.js';

export type BaselineEntry = {
  lastModifiedDate: string;
  lastModifiedById?: string;
  lastModifiedByName?: string;
  contentHash?: string;
  commit?: string;
};

export type BaselineData = {
  version: 1;
  orgId: string;
  /** When the tool last listed this org's components; seen-in-org starts after it. */
  lastReadAt?: string;
  /** Newest Setup Audit Trail entry already logged. */
  auditTrailReadTo?: string;
  components: Record<string, BaselineEntry>;
};

export class Baseline {
  data: BaselineData;

  private constructor(private readonly file: string, data: BaselineData) {
    this.data = data;
  }

  static load(root: string, orgId: string): Baseline {
    const file = baselineFile(root, orgId);
    if (!existsSync(file)) return new Baseline(file, { version: 1, orgId, components: {} });
    let data: BaselineData;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`Could not read ${file}: ${(e as Error).message}. Run sf noctan baseline to rebuild it.`);
    }
    if (!data.components) data = { version: 1, orgId, components: data as unknown as Record<string, BaselineEntry> };
    return new Baseline(file, data);
  }

  get exists(): boolean {
    return existsSync(this.file);
  }

  get(key: string): BaselineEntry | undefined {
    return this.data.components[key];
  }

  set(key: string, entry: BaselineEntry): void {
    this.data.components[key] = entry;
  }

  remove(key: string): void {
    delete this.data.components[key];
  }

  get size(): number {
    return Object.keys(this.data.components).length;
  }

  save(): void {
    ensureDir(path.dirname(this.file));
    const sorted: Record<string, BaselineEntry> = {};
    for (const k of Object.keys(this.data.components).sort()) sorted[k] = this.data.components[k];
    this.data.components = sorted;
    writeFileSync(this.file, JSON.stringify(this.data, null, 2) + '\n');
  }
}
