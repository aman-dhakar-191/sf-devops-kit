#!/usr/bin/env bash
# revalidate: validate open pull requests again after their base branch moved.
# GitHub reruns a pull request's checks only when the pull request itself changes, and a
# re-run reuses the old merge commit. So for each pull request this builds a fresh merge of
# its head onto the pushed base, runs validate on it, and updates the pull request comment
# (with the source fingerprint quick deploy checks) and the commit-status check.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_org
WORK="$(kit_workdir)"
branch="$(base_branch)" || exit 1
prefix="$(git rev-parse --show-prefix)" # where the job runs, relative to the repository root
base_sha="$(git rev-parse HEAD)"
[[ "$(git rev-parse --is-shallow-repository)" == "true" ]] &&
  die "This is a shallow clone. Check out with fetch-depth: 0 so pull requests can be merged onto $branch."

revalidated=()
failed=()
skip_list=()
prs=()
if [[ -n "${KIT_PULL_REQUEST:-}" ]]; then
  mapfile -t prs < <(split_list "$KIT_PULL_REQUEST")
  for n in "${prs[@]}"; do [[ "$n" =~ ^[0-9]+$ ]] || die "pull-request must be a number (got '$n')."; done
else
  kit_node open-prs --base "$branch" >"$WORK/open.json" || die "Could not list the open pull requests into $branch."
  mapfile -t prs < <(kit_node json --file "$WORK/open.json" --field selected)
  node -e 'for (const s of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).skipped) console.log(`[sf-devops-kit] Skipping pull request #${s.number}: ${s.reason}.`)' "$WORK/open.json"
  mapfile -t skip_list < <(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).skipped.map((s) => s.number).join("\n"))' "$WORK/open.json")
  [[ -n "${skip_list[0]:-}" ]] || skip_list=()
fi
log "Validating ${#prs[@]} pull request(s) again against $branch at ${base_sha:0:7}."

status_for() { # status_for SHA STATE DESCRIPTION
  [[ -n "${KIT_COMMIT_STATUS:-}" ]] || return 0
  kit_node commit-status --sha "$1" --state "$2" --description "$3" ||
    warn "Could not set the ${KIT_COMMIT_STATUS} commit status. Give the job 'permissions: statuses: write'."
}

revalidate_one() {
  local n="$1" info ok head wt rc=0
  info="$WORK/pr-$n.json"
  kit_node pr-event --pr "$n" --base "$branch" --base-sha "$base_sha" --out "$WORK/event-$n.json" >"$info" ||
    { warn "Could not read pull request #$n; skipping it."; skip_list+=("$n"); return 0; }
  ok="$(kit_node json --file "$info" --field ok)"
  if [[ "$ok" != "true" ]]; then
    log "Skipping pull request #$n: $(kit_node json --file "$info" --field reason)."
    skip_list+=("$n")
    return 0
  fi
  head="$(kit_node json --file "$info" --field headSha)"

  if ! git fetch --quiet --no-tags origin "+refs/pull/$n/head:refs/sf-devops-kit/pr-$n"; then
    warn "Could not fetch pull request #$n; skipping it."
    skip_list+=("$n")
    return 0
  fi
  if [[ "$(git rev-parse "refs/sf-devops-kit/pr-$n")" != "$head" ]]; then
    log "Skipping pull request #$n: it got a new commit while this ran, and its own run validates that."
    skip_list+=("$n")
    return 0
  fi

  # A fresh merge of the head onto the pushed base, in its own worktree.
  wt="$WORK/pr-$n"
  git worktree add --quiet --detach "$wt" "$base_sha"
  if ! git -C "$wt" -c user.name=sf-devops-kit -c user.email=sf-devops-kit@users.noreply.github.com \
    merge --quiet --no-ff --no-edit -m "Merge pull request #$n into $branch (re-validation)" "$head" >"$WORK/merge-$n.log" 2>&1; then
    git -C "$wt" merge --abort >/dev/null 2>&1 || true
    git worktree remove --force "$wt"
    warn "Pull request #$n has conflicts with $branch, so it was not validated. Resolve them to validate it again."
    status_for "$head" failure "Conflicts with $branch (${base_sha:0:7}); resolve them to validate again"
    skip_list+=("$n")
    return 0
  fi

  [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] && printf '\n## Pull request #%s\n\n' "$n" >>"$GITHUB_STEP_SUMMARY"
  group "Validate pull request #$n against $branch (${base_sha:0:7})"
  (
    cd "$wt/$prefix"
    export GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$WORK/event-$n.json" GITHUB_OUTPUT="$WORK/out-$n"
    export KIT_DELTA_FROM="$base_sha" KIT_DELTA_TO=HEAD KIT_ANNOTATIONS=false KIT_REPORT_SHA="$head"
    export KIT_REPORT_NOTE="Validated again because $branch moved to ${base_sha:0:7}."
    bash "$KIT_SCRIPTS_DIR/validate.sh"
  ) || rc=$?
  endgroup
  git worktree remove --force "$wt"
  if [[ $rc -eq 0 ]]; then
    log "Pull request #$n passed against $branch."
    revalidated+=("$n")
  else
    err "Pull request #$n failed against $branch. Its comment has the details."
    revalidated+=("$n")
    failed+=("$n")
  fi
}

for n in "${prs[@]}"; do revalidate_one "$n"; done

join() { local IFS=,; echo "$*"; }
set_output revalidated "$(join "${revalidated[@]}")"
set_output failed "$(join "${failed[@]}")"
set_output skipped "$(join "${skip_list[@]}")"
[[ ${#failed[@]} -eq 0 ]] || die "Validation failed for pull request(s) #$(join "${failed[@]}" | sed 's/,/, #/g') against $branch."
log "Done: ${#revalidated[@]} validated again, ${#skip_list[@]} skipped."
