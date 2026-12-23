// The parts of `sf noctan update` that change the machine. Tests swap them out.
import { exec, execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '@oclif/core';

const EXTENSION = 'noctan.noctan-vscode';

/** VS Code's command line. On Windows it is a .cmd file, which needs the shell. */
async function code(args: string[]): Promise<string> {
  const { stdout } =
    process.platform === 'win32'
      ? await promisify(exec)(['code', ...args.map((a) => `"${a}"`)].join(' '))
      : await promisify(execFile)('code', args);
  return stdout;
}

export const updater = {
  fetch: ((...args: Parameters<typeof fetch>) => fetch(...args)) as typeof fetch,

  /** The same as `sf plugins install <url>`, including its question about unsigned plugins. */
  installPlugin: async (config: Config, url: string): Promise<void> => {
    await config.runCommand('plugins:install', [url]);
  },

  /** Throws when the "code" command does not run, so the caller can say why. */
  hasExtension: async (): Promise<boolean> =>
    (await code(['--list-extensions'])).toLowerCase().split(/\r?\n/).includes(EXTENSION),

  installExtension: async (url: string): Promise<void> => {
    const res = await updater.fetch(url);
    if (!res.ok) throw new Error(`download failed with ${res.status}`);
    const dir = await mkdtemp(path.join(tmpdir(), 'noctan-update-'));
    try {
      const file = path.join(dir, path.basename(new URL(url).pathname));
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
      await code(['--install-extension', file, '--force']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};
