#!/usr/bin/env bash
# Shared helpers for the sf-devops-kit shell scripts.
# Every script is driven by KIT_* environment variables that the action.yml files set from inputs.

set -euo pipefail

KIT_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export KIT_SCRIPTS_DIR

# The setup step records where it installed the CLI; put it first on PATH.
if [[ -n "${KIT_CLI_PATH:-}" ]]; then
  export PATH="$KIT_CLI_PATH:$PATH"
fi

log() { echo "[sf-devops-kit] $*"; }
warn() { echo "::warning title=sf-devops-kit::$*"; }
err() { echo "::error title=sf-devops-kit::$*"; }
die() { err "$*"; exit 1; }
group() { echo "::group::$*"; }
endgroup() { echo "::endgroup::"; }

is_true() {
  case "${1,,}" in
    true | yes | y | 1 | on) return 0 ;;
    *) return 1 ;;
  esac
}

set_output() {
  local name="$1" value="$2"
  if [[ "$value" == *$'\n'* ]]; then
    die "output $name must be a single line"
  fi
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s=%s\n' "$name" "$value" >>"$GITHUB_OUTPUT"
  fi
  log "output $name=$value"
}

export_env() {
  local name="$1" value="$2"
  export "$name=$value"
  if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf '%s=%s\n' "$name" "$value" >>"$GITHUB_ENV"
  fi
}

# Splits a comma, space or newline separated list into one item per line.
split_list() {
  tr ',\n' '  ' <<<"${1:-}" | xargs -n1 2>/dev/null || true
}

kit_node() {
  node "$KIT_SCRIPTS_DIR/kit.js" "$@"
}

# A fresh work directory per run, outside the repository so nothing leaks into git.
kit_workdir() {
  local base="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
  mktemp -d "$base/sf-devops-kit.XXXXXX"
}

require_org() {
  [[ -n "${KIT_ORG_ALIAS:-}" ]] || die "No org alias set; the setup step must run first."
}

# The branch whose open pull requests open-prs and revalidate look at: base-branch, or the
# branch that was pushed.
base_branch() {
  if [[ -n "${KIT_BASE_BRANCH:-}" ]]; then echo "$KIT_BASE_BRANCH"; return; fi
  case "${GITHUB_EVENT_NAME:-}" in
    pull_request | pull_request_target)
      err "base-branch is empty, and a pull request run has no pushed branch. Run this on push, or set base-branch." >&2
      return 1
      ;;
  esac
  if [[ "${GITHUB_REF:-}" != refs/heads/* ]]; then
    err "base-branch is empty and this run is not for a branch (GITHUB_REF is '${GITHUB_REF:-}'). Set base-branch." >&2
    return 1
  fi
  echo "${GITHUB_REF#refs/heads/}"
}
