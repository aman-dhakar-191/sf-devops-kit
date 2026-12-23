// Finds the newest noctan release on GitHub, for `sf noctan update`. noctan releases are tagged
// noctan-v<version> and marked pre-release, so GitHub's "latest release" is the Action's instead.
export const RELEASES_URL = 'https://api.github.com/repos/aman-dhakar-191/sf-devops-kit/releases?per_page=100';

export type NoctanRelease = { version: string; tag: string; plugin?: string; vsix?: string };

type ApiRelease = { tag_name?: string; draft?: boolean; assets?: { name?: string; browser_download_url?: string }[] };

/** Positive when a is newer than b. Versions are x.y.z. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

export function newestRelease(releases: ApiRelease[]): NoctanRelease | undefined {
  let best: NoctanRelease | undefined;
  for (const r of releases) {
    const m = /^noctan-v(\d+\.\d+\.\d+)$/.exec(r.tag_name || '');
    if (!m || r.draft || (best && compareVersions(m[1], best.version) <= 0)) continue;
    const asset = (name: string) => r.assets?.find((a) => a.name === name)?.browser_download_url;
    best = { version: m[1], tag: r.tag_name as string, plugin: asset(`noctan-sf-plugin-${m[1]}.tgz`), vsix: asset(`noctan-vscode-${m[1]}.vsix`) };
  }
  return best;
}

export async function latestRelease(get: typeof fetch = fetch): Promise<NoctanRelease> {
  const res = await get(RELEASES_URL, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'noctan-update' } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for the releases. Try again later.`);
  const release = newestRelease((await res.json()) as ApiRelease[]);
  if (!release) throw new Error('No noctan release was found on GitHub.');
  return release;
}
