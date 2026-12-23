#!/usr/bin/env bash
# Checks the files that tools/package-noctan.sh built in dist/noctan/.
#
# Always: the .vsix holds the extension and every module it loads, and the plugin tarball
# holds the bundled core.
# When CODE_BIN points at a VS Code `code` binary: installs the .vsix into a throwaway profile.
# When the `sf` CLI is on PATH: installs the plugin tarball and runs `sf noctan --help`.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/dist/noctan"
vsix="$(ls "$out"/noctan-vscode-*.vsix)"
plugin_tgz="$(ls "$out"/noctan-sf-plugin-*.tgz)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"; if [[ -n "${server_pid:-}" ]]; then kill "$server_pid" 2>/dev/null || true; fi' EXIT

echo "== .vsix contents"
mkdir "$tmp/vsix"
unzip -q "$vsix" -d "$tmp/vsix"
for f in extension.vsixmanifest extension/package.json extension/extension.cjs extension/lib/extension.js \
  extension/node_modules/@sf-devops-kit/core/lib/index.js extension/node_modules/@salesforce/core/package.json; do
  [[ -e "$tmp/vsix/$f" ]] || { echo "Missing from the .vsix: $f" >&2; exit 1; }
done
# lib/extension.js gets the vscode API from extension.cjs, so plain Node can load it. That
# proves every package it imports (the core, @salesforce/core, ...) is inside the .vsix.
(cd "$tmp" && node --input-type=module -e "
  const ext = await import(process.argv[1]);
  if (typeof ext.activate !== 'function') throw new Error('lib/extension.js has no activate()');
  console.log('Loaded lib/extension.js from the .vsix with all its imports');
" "$tmp/vsix/extension/lib/extension.js")
echo "$(unzip -l "$vsix" | tail -n 1 | awk '{print $2}') files, $(du -h "$vsix" | cut -f1)"

echo "== plugin tarball contents"
mkdir "$tmp/plugin"
tar -xzf "$plugin_tgz" -C "$tmp/plugin"
[[ -f "$tmp/plugin/package/node_modules/@sf-devops-kit/core/lib/index.js" ]] || { echo "The core is not bundled in the plugin tarball" >&2; exit 1; }
node -e "
  const p = require(process.argv[1]);
  if (!p.bundleDependencies || !p.bundleDependencies.includes('@sf-devops-kit/core')) throw new Error('core is not a bundled dependency');
  console.log(p.name + ' ' + p.version + ', bundles ' + p.bundleDependencies.join(', '));
" "$tmp/plugin/package/package.json"

if [[ -n "${CODE_BIN:-}" ]]; then
  echo "== installing the .vsix in VS Code ($("$CODE_BIN" --version | head -n 1))"
  ext_dir="$tmp/code-extensions"
  "$CODE_BIN" --extensions-dir "$ext_dir" --user-data-dir "$tmp/code-data" --install-extension "$vsix" --force
  listed="$("$CODE_BIN" --extensions-dir "$ext_dir" --user-data-dir "$tmp/code-data" --list-extensions --show-versions)"
  echo "$listed"
  grep -q '^noctan\.noctan-vscode@' <<<"$listed" || { echo "VS Code did not list the extension" >&2; exit 1; }
fi

if command -v sf >/dev/null 2>&1; then
  echo "== installing the plugin with sf ($(sf --version))"
  # From a URL, as from the GitHub release. sf asks to confirm a plugin that isn't signed.
  port=8765
  (cd "$out" && python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) &
  server_pid=$!
  sleep 2
  url="http://127.0.0.1:$port/$(basename "$plugin_tgz")"
  if ! echo y | sf plugins install "$url"; then
    echo "sf plugins install from a URL failed" >&2
    exit 1
  fi
  sf plugins --core | grep -i 'sf-devops-kit-plugin' || { echo "sf does not list the plugin" >&2; exit 1; }
  sf noctan --help
  sf noctan check --help >/dev/null
  sf noctan backup --help >/dev/null
  sf noctan update --help >/dev/null
  echo "sf noctan works from the URL install"
  # TEMPORARY, to see update install a real release over this one under the real sf.
  echo y | sf noctan update --force
  sf plugins --core | grep -i 'sf-devops-kit-plugin'
  sf noctan --help >/dev/null
  sf plugins uninstall sf-devops-kit-plugin

  # From the file on disk.
  if echo y | sf plugins install "file://$plugin_tgz"; then
    sf noctan --help >/dev/null && echo "sf noctan works from a file:// install"
    sf plugins uninstall sf-devops-kit-plugin
  else
    echo "::warning::sf plugins install from a file:// path failed (the URL install works)"
  fi
fi

echo "All checks passed."
