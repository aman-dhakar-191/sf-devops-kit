#!/usr/bin/env bash
# Installs a pinned Salesforce CLI (and the sfdx-git-delta plugin) into a versioned
# folder that actions/cache can restore, then logs in to the target org.
#
# Inputs (environment):
#   KIT_SF_VERSION     exact @salesforce/cli version, e.g. 2.160.6
#   KIT_SGD_VERSION    exact sfdx-git-delta version, e.g. 6.45.1 ("none" skips the plugin)
#   KIT_CODE_ANALYZER_VERSION  exact Code Analyzer plugin version, for scan ("none" skips it)
#   KIT_HOME           cache root, default ~/.sf-devops-kit
#   KIT_LOGIN          "false" to install only
#   KIT_AUTH_URL       SFDX auth URL (force://...)
#   KIT_JWT_CLIENT_ID, KIT_JWT_KEY, KIT_USERNAME, KIT_INSTANCE_URL   JWT bearer flow
#   KIT_ORG_ALIAS      alias for the logged-in org
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SF_VERSION="${KIT_SF_VERSION:?sf-cli-version is required}"
SGD_VERSION="${KIT_SGD_VERSION:-none}"
CA_VERSION="${KIT_CODE_ANALYZER_VERSION:-none}"
KIT_HOME="${KIT_HOME:-$HOME/.sf-devops-kit}"
ORG_ALIAS="${KIT_ORG_ALIAS:-sf-devops-kit-org}"

version_re='^[0-9A-Za-z][0-9A-Za-z.+-]*$'
[[ "$SF_VERSION" =~ $version_re ]] || die "sf-cli-version '$SF_VERSION' is not an exact version like 2.160.6"
[[ "$SGD_VERSION" =~ $version_re ]] || die "sgd-version '$SGD_VERSION' is not an exact version like 6.45.1"
[[ "$CA_VERSION" =~ $version_re ]] || die "code-analyzer-version '$CA_VERSION' is not an exact version like 5.16.0"
[[ "$ORG_ALIAS" =~ ^[A-Za-z0-9._-]+$ ]] || die "org-alias may only contain letters, digits, dot, dash and underscore"

command -v node >/dev/null || die "Node.js is required on the runner (GitHub-hosted runners have it; otherwise add actions/setup-node first)."
command -v npm >/dev/null || die "npm is required on the runner."
command -v git >/dev/null || die "git is required on the runner."

install_root="$KIT_HOME/sf-$SF_VERSION-sgd-$SGD_VERSION"
# Must match the cache path in the action.yml files.
[[ "$CA_VERSION" != "none" ]] && install_root="$install_root-ca-$CA_VERSION"
cli_prefix="$install_root/cli"
data_dir="$install_root/data"
mkdir -p "$cli_prefix" "$data_dir"

# Keep the CLI quiet and predictable in CI, and keep plugins inside the cached folder.
export_env SF_DATA_DIR "$data_dir"
export_env SF_AUTOUPDATE_DISABLE true
export_env SF_DISABLE_AUTOUPDATE true
export_env SF_DISABLE_TELEMETRY true
export_env SF_SKIP_NEW_VERSION_CHECK true
export_env SF_USE_PROGRESS_BAR false
export_env SF_CONTAINER_MODE true

group "Install Salesforce CLI $SF_VERSION"
current=""
if [[ -x "$cli_prefix/bin/sf" ]]; then
  current="$("$cli_prefix/bin/sf" --version 2>/dev/null || true)"
fi
if [[ "$current" == "@salesforce/cli/$SF_VERSION "* ]]; then
  log "Using cached Salesforce CLI: $current"
else
  log "Installing @salesforce/cli@$SF_VERSION"
  npm install --global --prefix "$cli_prefix" --no-audit --no-fund --loglevel error "@salesforce/cli@$SF_VERSION"
fi
export PATH="$cli_prefix/bin:$PATH"
if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$cli_prefix/bin" >>"$GITHUB_PATH"
fi
sf --version
endgroup

if [[ "$SGD_VERSION" != "none" ]]; then
  group "Install sfdx-git-delta $SGD_VERSION"
  installed="$(sf plugins --json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const out = JSON.parse(s);
        const list = Array.isArray(out) ? out : out.result || [];
        const p = list.find((x) => x.name === "sfdx-git-delta");
        process.stdout.write(p ? p.version : "");
      } catch { process.stdout.write(""); }
    });')"
  if [[ "$installed" == "$SGD_VERSION" ]]; then
    log "Using cached sfdx-git-delta $installed"
  else
    # sfdx-git-delta is not signed, so allow-list it instead of answering the prompt.
    config_dir="${XDG_CONFIG_HOME:-$HOME/.config}/sf"
    mkdir -p "$config_dir"
    allow="$config_dir/unsignedPluginAllowList.json"
    node -e '
      const fs = require("fs");
      const f = process.argv[1];
      let list = [];
      try { list = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
      if (!Array.isArray(list)) list = [];
      if (!list.includes("sfdx-git-delta")) list.push("sfdx-git-delta");
      fs.writeFileSync(f, JSON.stringify(list, null, 2));
    ' "$allow"
    sf plugins install "sfdx-git-delta@$SGD_VERSION"
  fi
  endgroup
fi

plugin_version() { # plugin_version NAME: installed version of a user plugin, or empty
  sf plugins --json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const out = JSON.parse(s);
        const list = Array.isArray(out) ? out : out.result || [];
        const p = list.find((x) => x.name === process.argv[1]);
        process.stdout.write(p ? p.version : "");
      } catch { process.stdout.write(""); }
    });' "$1"
}

if [[ "$CA_VERSION" != "none" ]]; then
  group "Install Salesforce Code Analyzer $CA_VERSION"
  installed="$(plugin_version @salesforce/plugin-code-analyzer)"
  if [[ "$installed" == "$CA_VERSION" ]]; then
    log "Using cached Code Analyzer $installed"
  else
    # Signed by Salesforce, so the CLI verifies it without a prompt.
    sf plugins install "code-analyzer@$CA_VERSION" </dev/null ||
      die "Could not install the Code Analyzer plugin $CA_VERSION; see the log above."
  fi
  endgroup
fi

export_env KIT_CLI_PATH "$cli_prefix/bin"
set_output cli-path "$cli_prefix/bin"

if ! is_true "${KIT_LOGIN:-true}"; then
  log "Login skipped (login: false)."
  exit 0
fi

group "Log in to Salesforce"
secret_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/sf-devops-kit-auth.XXXXXX")"
chmod 700 "$secret_dir"
trap 'rm -rf "$secret_dir"' EXIT

if [[ -n "${KIT_AUTH_URL:-}" ]]; then
  log "Logging in with an SFDX auth URL"
  printf '%s' "$KIT_AUTH_URL" >"$secret_dir/auth-url.txt"
  sf org login sfdx-url --sfdx-url-file "$secret_dir/auth-url.txt" --alias "$ORG_ALIAS" --set-default >/dev/null
elif [[ -n "${KIT_JWT_CLIENT_ID:-}" || -n "${KIT_JWT_KEY:-}" ]]; then
  [[ -n "${KIT_JWT_CLIENT_ID:-}" ]] || die "jwt-client-id is required for JWT login"
  [[ -n "${KIT_JWT_KEY:-}" ]] || die "jwt-key is required for JWT login"
  [[ -n "${KIT_USERNAME:-}" ]] || die "username is required for JWT login"
  instance="${KIT_INSTANCE_URL:-https://login.salesforce.com}"
  log "Logging in with JWT as the user given in 'username' at $instance"
  printf '%s\n' "$KIT_JWT_KEY" >"$secret_dir/server.key"
  chmod 600 "$secret_dir/server.key"
  sf org login jwt \
    --client-id "$KIT_JWT_CLIENT_ID" \
    --jwt-key-file "$secret_dir/server.key" \
    --username "$KIT_USERNAME" \
    --instance-url "$instance" \
    --alias "$ORG_ALIAS" \
    --set-default >/dev/null
else
  die "No credentials. Set auth-url, or jwt-client-id + jwt-key + username (use repository secrets)."
fi

log "Logged in; the org is available as alias $ORG_ALIAS"
endgroup

export_env KIT_ORG_ALIAS "$ORG_ALIAS"
set_output org-alias "$ORG_ALIAS"
