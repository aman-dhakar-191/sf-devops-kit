#!/usr/bin/env bash
# Checks the files that tools/package-noctan.sh built in dist/noctan/.
#
# Always: the .vsix holds the extension and every module it loads, and the plugin tarball
# holds the core.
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
# Loading is not enough: some libraries read their own files only once they are used.
node "$root/tools/check-vsix.mjs" "$tmp/vsix/extension"
# A backup with the core and libraries the .vsix carries.
node "$root/tools/backup-smoke.mjs" "$tmp/vsix/extension/node_modules/@sf-devops-kit/core"
echo "$(unzip -l "$vsix" | tail -n 1 | awk '{print $2}') files, $(du -h "$vsix" | cut -f1)"

echo "== plugin tarball contents"
mkdir "$tmp/plugin"
tar -xzf "$plugin_tgz" -C "$tmp/plugin"
[[ -f "$tmp/plugin/package/lib/core/index.js" ]] || { echo "The core is not in the plugin tarball" >&2; exit 1; }
if grep -rEl "['\"]@sf-devops-kit/core['\"]" "$tmp/plugin/package/lib"; then
  echo "These files still import @sf-devops-kit/core, which the tarball does not carry as a package." >&2
  exit 1
fi
node -e "
  const p = require(process.argv[1]);
  if (p.dependencies['@sf-devops-kit/core'] || p.bundleDependencies) throw new Error('the core must not be a separate package');
  console.log(p.name + ' ' + p.version + ', core in lib/core');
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
  # And a backup with the core and libraries sf installed for the plugin.
  data="${SF_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/sf}"
  installed="$(find "$data/node_modules" -type d -path '*sf-devops-kit-plugin/node_modules/@sf-devops-kit/core' | head -n 1)"
  [[ -n "$installed" ]] || { echo "Cannot find the installed core under $data" >&2; exit 1; }
  node "$root/tools/backup-smoke.mjs" "$installed"
  sf plugins uninstall sf-devops-kit-plugin

  # On top of an older release, which is how people upgrade.
  want="$(basename "$plugin_tgz" .tgz)"
  want="${want#noctan-sf-plugin-}"
  data="${SF_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/sf}"
  releases=https://github.com/aman-dhakar-191/sf-devops-kit/releases/download
  for from in 0.1.1 0.2.0 0.2.1; do
    echo "== upgrading from $from to $want"
    echo y | sf plugins install "$releases/noctan-v$from/noctan-sf-plugin-$from.tgz"
    echo y | sf plugins install "$url"
    # sf colours the version, so take the colour codes out before matching.
    listed="$(sf plugins | sed 's/\x1b\[[0-9;]*m//g')"
    echo "$listed"
    help="$(sf noctan backup --help 2>&1; sf noctan update --help 2>&1)" || true
    if ! grep -q "sf-devops-kit-plugin $want" <<<"$listed" || grep -q 'does not provide an export' <<<"$help"; then
      echo "Upgrading from $from left the plugin broken." >&2
      sed -n '1,30p' <<<"$help" >&2
      find "$data" -path '*sf-devops-kit*' -name package.json -not -path '*/node_modules/*/node_modules/*/node_modules/*' |
        while read -r f; do echo "$f $(node -p "require(process.argv[1]).version" "$f")" >&2; done
      cat "$data/package.json" >&2
      exit 1
    fi
    sf plugins uninstall sf-devops-kit-plugin
  done

  # From the file on disk.
  if echo y | sf plugins install "file://$plugin_tgz"; then
    sf noctan --help >/dev/null && echo "sf noctan works from a file:// install"
    sf plugins uninstall sf-devops-kit-plugin
  else
    echo "::warning::sf plugins install from a file:// path failed (the URL install works)"
  fi
fi

echo "All checks passed."
