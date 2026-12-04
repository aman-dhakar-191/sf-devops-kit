#!/usr/bin/env bash
# shellcheck shell=bash
# Steps shared by validate.sh and deploy.sh: delta, test selection, running the CLI
# and publishing the report. Source after lib.sh.

# Where the delta starts when delta-from is "auto".
default_delta_from() {
  case "${GITHUB_EVENT_NAME:-}" in
    pull_request | pull_request_target)
      kit_node event --field pull_request.base.sha
      ;;
    merge_group)
      kit_node event --field merge_group.base_sha
      ;;
    push)
      local before
      before="$(kit_node event --field before)"
      if [[ -n "$before" && ! "$before" =~ ^0+$ ]] && git cat-file -e "$before^{commit}" 2>/dev/null; then
        echo "$before"
      else
        echo "HEAD~1"
      fi
      ;;
    *) echo "HEAD~1" ;;
  esac
}

# Sets DELTA_FROM and DELTA_TO (full SHAs) from delta-from and delta-to.
resolve_range() {
  local from="${KIT_DELTA_FROM:-}" to="${KIT_DELTA_TO:-HEAD}"
  [[ -z "$from" || "$from" == "auto" ]] && from="$(default_delta_from)"
  if [[ "$(git rev-parse --is-shallow-repository 2>/dev/null)" == "true" ]]; then
    warn "This is a shallow clone. Use actions/checkout with fetch-depth: 0 so the delta can see the base commit."
  fi
  git rev-parse --verify --quiet "$from^{commit}" >/dev/null ||
    die "Cannot find commit '$from' for the delta. Check out with fetch-depth: 0, or set delta-from."
  git rev-parse --verify --quiet "$to^{commit}" >/dev/null || die "Cannot find commit '$to' for the delta."
  DELTA_FROM="$(git rev-parse "$from^{commit}")"
  DELTA_TO="$(git rev-parse "$to^{commit}")"
}

# Files changed between DELTA_FROM and DELTA_TO inside the source folders, relative to the
# current folder, one per line. Deleted files are left out.
changed_files() {
  local dirs=()
  mapfile -t dirs < <(kit_node source-dirs)
  [[ ${#dirs[@]} -gt 0 ]] || die "No source folders found. Add packageDirectories to sfdx-project.json or set source-dir."
  git -c core.quotepath=off diff --relative --name-only --no-renames --diff-filter=d "$DELTA_FROM" "$DELTA_TO" -- "${dirs[@]}"
}

# Sets PACKAGE_XML, DESTRUCTIVE_XML, PACKAGE_COUNT, DESTRUCTIVE_COUNT, DELTA_FROM, DELTA_TO.
compute_delta() {
  local work="$1"
  PACKAGE_XML="$work/package/package.xml"
  DESTRUCTIVE_XML="$work/destructiveChanges/destructiveChanges.xml"
  DELTA_FROM=""
  DELTA_TO=""

  local dirs=()
  mapfile -t dirs < <(kit_node source-dirs)
  [[ ${#dirs[@]} -gt 0 ]] || die "No source folders found. Add packageDirectories to sfdx-project.json or set source-dir."

  if is_true "${KIT_DELTA:-true}"; then
    resolve_range

    group "Delta from ${DELTA_FROM:0:7} to ${DELTA_TO:0:7} (sfdx-git-delta)"
    # sfdx-git-delta works from the git root, so paths are made relative to it.
    local top prefix
    top="$(git rev-parse --show-toplevel)"
    prefix="$(git rev-parse --show-prefix)"
    local args=(sgd source delta --from "$DELTA_FROM" --to "$DELTA_TO" --repo-dir "$top" --output-dir "$work" --json)
    local d
    for d in "${dirs[@]}"; do args+=(--source-dir "${prefix}${d#./}"); done
    if [[ -n "${KIT_IGNORE_FILE:-}" ]]; then
      [[ -f "$KIT_IGNORE_FILE" ]] || die "ignore-file $KIT_IGNORE_FILE does not exist"
      args+=(--ignore-file "$(cd "$(dirname "$KIT_IGNORE_FILE")" && pwd)/$(basename "$KIT_IGNORE_FILE")")
    fi
    [[ -n "${KIT_API_VERSION:-}" ]] && args+=(--api-version "$KIT_API_VERSION")
    if ! sf "${args[@]}" >"$work/sgd.json"; then
      cat "$work/sgd.json" || true
      die "sfdx-git-delta failed; see the log above."
    fi
  else
    group "Full manifest from ${dirs[*]}"
    local args=(project generate manifest --output-dir "$work/package" --name package.xml)
    local d
    for d in "${dirs[@]}"; do args+=(--source-dir "$d"); done
    sf "${args[@]}" >/dev/null
  fi

  PACKAGE_COUNT="$(kit_node count --manifest "$PACKAGE_XML")"
  DESTRUCTIVE_COUNT="$(kit_node count --manifest "$DESTRUCTIVE_XML")"
  log "Components to deploy: $PACKAGE_COUNT. Components to delete: $DESTRUCTIVE_COUNT."
  if [[ -f "$PACKAGE_XML" ]]; then cat "$PACKAGE_XML"; echo; fi
  if [[ "$DESTRUCTIVE_COUNT" -gt 0 ]]; then cat "$DESTRUCTIVE_XML"; echo; fi
  endgroup

  DESTRUCTIVE_MODE="${KIT_DESTRUCTIVE_CHANGES:-post}"
  case "$DESTRUCTIVE_MODE" in
    pre | post | none) ;;
    *) die "destructive-changes must be pre, post or none (got $DESTRUCTIVE_MODE)" ;;
  esac
  if [[ "$DESTRUCTIVE_COUNT" -gt 0 && "$DESTRUCTIVE_MODE" == "none" ]]; then
    warn "$DESTRUCTIVE_COUNT deleted component(s) found, but destructive-changes is none, so nothing will be deleted."
    DESTRUCTIVE_COUNT=0
  fi
  set_output has-changes "$([[ $((PACKAGE_COUNT + DESTRUCTIVE_COUNT)) -gt 0 ]] && echo true || echo false)"
  set_output components-deleted "$DESTRUCTIVE_COUNT"

  # What the change adds and what it only changes, for the deploy plan in the report.
  PLAN_JSON=""
  if [[ -n "$DELTA_FROM" ]]; then
    PLAN_JSON="$work/plan.json"
    git -c core.quotepath=off diff --name-status --find-renames "$DELTA_FROM" "$DELTA_TO" -- "${dirs[@]}" >"$work/name-status.txt"
    kit_node plan --name-status "$work/name-status.txt" --out "$PLAN_JSON"
  fi
}

# Fingerprint of everything in COMMIT that decides what gets deployed: the source folders,
# sfdx-project.json, .forceignore and ignore-file. Other files, such as workflows and docs,
# don't count, so changing them never makes a validation stale. Prints a hash; fails when
# git can't read the commit.
source_fingerprint() {
  local commit="$1" dirs=() paths=() listing
  git rev-parse --verify --quiet "$commit^{commit}" >/dev/null || return 1
  mapfile -t dirs < <(kit_node source-dirs)
  [[ ${#dirs[@]} -gt 0 ]] || return 1
  paths=("${dirs[@]}" sfdx-project.json .forceignore)
  if [[ -n "${KIT_IGNORE_FILE:-}" ]] && git ls-files --error-unmatch -- "$KIT_IGNORE_FILE" >/dev/null 2>&1; then
    paths+=("$KIT_IGNORE_FILE")
  fi
  listing="$(git ls-tree -r --full-name "$commit" -- "${paths[@]}")" || return 1
  printf 'sf-devops-kit source v1\n%s\n' "$listing" | git hash-object --stdin
}

# Sets SOURCE_JSON to the fingerprints of the delta's two ends, {"from":..,"to":..}, so the
# deploy command can prove the merged code is what was validated. "from" is null when delta
# is off (the whole source was validated). Empty when a fingerprint can't be taken.
source_json() {
  local to from=""
  SOURCE_JSON=""
  to="$(source_fingerprint "${DELTA_TO:-HEAD}")" || return 0
  if [[ -n "${DELTA_FROM:-}" ]]; then
    from="$(source_fingerprint "$DELTA_FROM")" || return 0
  fi
  SOURCE_JSON="$(node -e 'process.stdout.write(JSON.stringify({ from: process.argv[2] || null, to: process.argv[1] }))' "$to" "$from")"
}

# Sets TEST_LEVEL (RunSpecifiedTests|RunLocalTests|RunAllTestsInOrg|RunRelevantTests|NoTestRun|none),
# TESTS (array) and SELECTION_JSON.
resolve_tests() {
  local work="$1"
  local level="${KIT_TEST_LEVEL:-smart}"
  TESTS=()
  SELECTION_JSON=""
  case "$level" in
    smart)
      SELECTION_JSON="$work/selection.json"
      local destructive="$DESTRUCTIVE_XML"
      [[ "$DESTRUCTIVE_COUNT" -gt 0 ]] || destructive=""
      group "Smart test selection"
      kit_node select-tests --package "$PACKAGE_XML" --destructive "${destructive:-none}" --out "$SELECTION_JSON"
      endgroup
      TEST_LEVEL="$(kit_node json --file "$SELECTION_JSON" --field testLevel)"
      mapfile -t TESTS < <(kit_node json --file "$SELECTION_JSON" --field tests)
      if [[ "$TEST_LEVEL" == "fail" ]]; then
        die "$(kit_node json --file "$SELECTION_JSON" --field reason) test-fallback is fail, so the run stops here. Add a test, an '@tests' note, or set tests."
      fi
      ;;
    RunSpecifiedTests)
      mapfile -t TESTS < <(split_list "${KIT_TESTS:-}")
      [[ ${#TESTS[@]} -gt 0 ]] || die "test-level RunSpecifiedTests needs the tests input."
      TEST_LEVEL="$level"
      ;;
    RunLocalTests | RunAllTestsInOrg | RunRelevantTests | NoTestRun)
      TEST_LEVEL="$level"
      ;;
    *) die "test-level must be smart, RunSpecifiedTests, RunLocalTests, RunAllTestsInOrg, RunRelevantTests or NoTestRun (got $level)" ;;
  esac

  TEST_ARGS=()
  case "$TEST_LEVEL" in
    none) ;; # No Apex in the package: let Salesforce apply its default, which runs no tests.
    RunSpecifiedTests)
      TEST_ARGS=(--test-level RunSpecifiedTests)
      local t
      for t in "${TESTS[@]}"; do TEST_ARGS+=(--tests "$t"); done
      ;;
    *) TEST_ARGS=(--test-level "$TEST_LEVEL") ;;
  esac
  set_output test-level "$TEST_LEVEL"
  set_output tests "$(IFS=,; echo "${TESTS[*]}")"
}

# Options every deploy-like command shares.
deploy_args() {
  DEPLOY_ARGS=(--target-org "$KIT_ORG_ALIAS" --manifest "$PACKAGE_XML" --wait "${KIT_WAIT:-60}")
  [[ "$DESTRUCTIVE_COUNT" -gt 0 ]] && DEPLOY_ARGS+=("--$DESTRUCTIVE_MODE-destructive-changes" "$DESTRUCTIVE_XML")
  [[ -n "${KIT_API_VERSION:-}" ]] && DEPLOY_ARGS+=(--api-version "$KIT_API_VERSION")
  is_true "${KIT_IGNORE_WARNINGS:-false}" && DEPLOY_ARGS+=(--ignore-warnings)
  return 0
}

# Runs `sf ... --json`, keeps the JSON in $1 even when the CLI fails. Returns the CLI's exit code.
run_sf() {
  local out="$1"
  shift
  log "sf $*"
  local rc=0
  sf "$@" --json >"$out" 2>"$out.stderr" || rc=$?
  if [[ -s "$out.stderr" ]]; then
    group "Salesforce CLI messages"
    cat "$out.stderr"
    endgroup
  fi
  if ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$out" 2>/dev/null; then
    cat "$out" >&2 || true
    echo '{"status":1,"message":"The Salesforce CLI did not return JSON; see the workflow log."}' >"$out"
    [[ $rc -eq 0 ]] && rc=1
  fi
  return $rc
}

# publish_report KIND RESULT_JSON MARKER_KIND PR [extra report args...]
# Writes the job summary, comments on the PR (when there is one) and sets outputs.
publish_report() {
  local kind="$1" result="$2" marker_kind="$3" pr="$4"
  shift 4
  local md="$WORK/report.md"
  local extra=()
  [[ -n "${PLAN_JSON:-}" ]] && extra+=(--plan "$PLAN_JSON")
  is_true "${KIT_ANNOTATIONS:-true}" && extra+=(--annotate "$(git rev-parse --show-toplevel)")
  kit_node report --kind "$kind" --result "$result" --package "$PACKAGE_XML" --destructive "$DESTRUCTIVE_XML" \
    --destructive-mode "${DESTRUCTIVE_MODE:-post}" --test-level "${TEST_LEVEL:-}" --md "$md" \
    --summary "$WORK/summary.json" --marker-kind "$marker_kind" --set-outputs "${extra[@]}" "$@"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$md" >>"$GITHUB_STEP_SUMMARY"; fi
  if [[ -n "$pr" ]] && is_true "${KIT_PR_COMMENT:-true}"; then
    kit_node comment --kind "$marker_kind" --pr "$pr" --body "$md" ||
      warn "Could not comment on pull request #$pr. Give the job 'permissions: pull-requests: write', or set pr-comment: false."
  fi
}
