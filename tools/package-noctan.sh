#!/usr/bin/env bash
# Builds the two installable noctan files into dist/noctan/:
#   noctan-sf-plugin-<version>.tgz   sf plugin, with the core's code inside it
#   noctan-vscode-<version>.vsix     VS Code extension, with all its dependencies inside it
# Nothing is published. Run it from the repository root after `npm install && npm run build`.
#
# The core (@sf-devops-kit/core) is not on npm, so neither file may look it up there:
# - the plugin tarball carries the core's code in lib/core, and lists the core's own
#   dependencies as its own, so `sf plugins install` fetches those from npm as usual;
# - the .vsix carries a full node_modules, installed from a tarball of the core.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/dist/noctan"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

for pkg in core plugin vscode; do
  if [[ ! -d "$root/packages/$pkg/lib" ]]; then
    echo "packages/$pkg/lib is missing. Run npm install && npm run build first." >&2
    exit 1
  fi
done

rm -rf "$out"
mkdir -p "$out"

# 1. The core as a tarball (only lib/ and package.json, per its "files").
(cd "$root" && npm pack --workspace packages/core --pack-destination "$work" --silent >/dev/null)
core_tgz="$(ls "$work"/sf-devops-kit-core-*.tgz)"
mv "$core_tgz" "$work/core.tgz"
core_tgz="$work/core.tgz"
echo "Core packed: $(tar -tzf "$core_tgz" | wc -l) files"

# 2. The sf plugin, with the core's code inside its own lib/. It is not a bundled package:
# installing a newer plugin over an older one, npm keeps the old bundled copy.
plugin="$work/plugin"
mkdir -p "$plugin/lib/core"
cp -R "$root/packages/plugin/lib/." "$plugin/lib/"
cp "$root/packages/plugin/README.md" "$root/packages/plugin/package.json" "$plugin/"
if [[ -f "$root/packages/plugin/oclif.manifest.json" ]]; then
  cp "$root/packages/plugin/oclif.manifest.json" "$plugin/"
fi
tar -xzf "$core_tgz" --strip-components=2 -C "$plugin/lib/core" package/lib
node - "$plugin" "$root/packages/core/package.json" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [dir, coreFile] = process.argv.slice(2);
const core = JSON.parse(fs.readFileSync(coreFile, 'utf8'));
// Point the plugin's imports at the copy of the core in lib/core.
const lib = path.join(dir, 'lib');
for (const name of fs.readdirSync(lib, { recursive: true })) {
  const file = path.join(lib, name);
  if (name.split(path.sep)[0] === 'core' || !/\.(js|d\.ts)$/.test(name)) continue;
  let to = path.relative(path.dirname(file), path.join(lib, 'core', 'index.js')).split(path.sep).join('/');
  if (!to.startsWith('.')) to = `./${to}`;
  const text = fs.readFileSync(file, 'utf8');
  const next = text.replace(/(['"])@sf-devops-kit\/core\1/g, (_, quote) => `${quote}${to}${quote}`);
  if (next !== text) fs.writeFileSync(file, next);
}
const file = path.join(dir, 'package.json');
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
// The core's own dependencies become the plugin's.
const deps = { ...core.dependencies, ...pkg.dependencies };
delete deps[core.name];
pkg.dependencies = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
delete pkg.devDependencies;
delete pkg.scripts;
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
NODE
plugin_version="$(node -p "require('$plugin/package.json').version")"
(cd "$plugin" && npm pack --pack-destination "$work" --silent >/dev/null)
mv "$work"/sf-devops-kit-plugin-*.tgz "$out/noctan-sf-plugin-$plugin_version.tgz"
# List to a file first: grep -q stopping early would break the pipe under pipefail.
tar -tzf "$out/noctan-sf-plugin-$plugin_version.tgz" >"$work/plugin-files.txt"
if ! grep -qx 'package/lib/core/index.js' "$work/plugin-files.txt"; then
  echo "The plugin tarball does not contain the core." >&2
  exit 1
fi
echo "Built dist/noctan/noctan-sf-plugin-$plugin_version.tgz"

# 3. The VS Code extension.
ext="$work/vscode"
mkdir -p "$ext"
cp -R "$root/packages/vscode/lib" "$root/packages/vscode/media" "$ext/"
cp "$root/packages/vscode/extension.cjs" "$root/packages/vscode/README.md" "$root/packages/vscode/package.json" "$ext/"
node - "$ext/package.json" "$root/packages/core/package.json" <<'NODE'
const fs = require('node:fs');
const [file, coreFile] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const core = JSON.parse(fs.readFileSync(coreFile, 'utf8'));
// Installed from the tarball beside this folder, never from npm.
pkg.dependencies[core.name] = 'file:../core.tgz';
delete pkg.devDependencies;
delete pkg.scripts;
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
NODE
cat >"$ext/.vscodeignore" <<'IGNORE'
**/*.map
**/*.ts
!**/*.d.ts
**/.github/**
IGNORE
# Never ignore **/*.md here: libraries such as sfdx-git-delta read their messages from .md files.
ext_version="$(node -p "require('$ext/package.json').version")"
(cd "$ext" && npm install --omit=dev --no-audit --no-fund --no-package-lock --loglevel=error)
if [[ -L "$ext/node_modules/@sf-devops-kit/core" || ! -f "$ext/node_modules/@sf-devops-kit/core/lib/index.js" ]]; then
  echo "The core was not installed into the extension's node_modules." >&2
  exit 1
fi
vsce_version="${VSCE_VERSION:-3}"
(cd "$ext" && npx --yes "@vscode/vsce@$vsce_version" package --skip-license \
  --out "$out/noctan-vscode-$ext_version.vsix")
echo "Built dist/noctan/noctan-vscode-$ext_version.vsix"
# Every file a library ships must be inside, apart from source maps,
# TypeScript sources, .github and npm's own lock file.
(cd "$ext" && find node_modules -type f ! -name '*.map' ! \( -name '*.ts' ! -name '*.d.ts' \) ! -path '*/.github/*' ! -name .package-lock.json | LC_ALL=C sort) >"$work/staged.txt"
unzip -Z1 "$out/noctan-vscode-$ext_version.vsix" | sed -n 's|^extension/||p' | LC_ALL=C sort >"$work/packed.txt"
LC_ALL=C comm -23 "$work/staged.txt" "$work/packed.txt" >"$work/left-out.txt"
if [[ -s "$work/left-out.txt" ]]; then
  echo "$(wc -l <"$work/left-out.txt") library file(s) were left out of the .vsix, for example:" >&2
  sed -n '1,40p' "$work/left-out.txt" >&2
  exit 1
fi

ls -la "$out"
