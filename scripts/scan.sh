#!/usr/bin/env bash
# scan: runs Salesforce Code Analyzer on the files a change touches and fails on findings
# at or above scan-severity-threshold. By default only findings on changed lines count,
# so an org with years of old warnings can still turn the gate on.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=pipeline.sh
source "$KIT_SCRIPTS_DIR/pipeline.sh"

cd "${KIT_WORKING_DIRECTORY:-.}" || die "working-directory ${KIT_WORKING_DIRECTORY:-.} does not exist"
WORK="$(kit_workdir)"
command -v sf >/dev/null || die "The Salesforce CLI is not installed; the setup step must run first."

pr="$(kit_node event --field pull_request.number)"
head_sha="$(kit_node event --field pull_request.head.sha)"
[[ -n "$head_sha" ]] && export KIT_REPORT_SHA="$head_sha"
scope="${KIT_SCAN_SCOPE:-changed-lines}"
case "$scope" in
  changed-lines | changed-files | all) ;;
  *) die "scan-scope must be changed-lines, changed-files or all (got $scope)" ;;
esac
threshold="${KIT_SCAN_SEVERITY_THRESHOLD:-2}"
rules="${KIT_SCAN_RULE_SELECTOR:-Recommended}"
git_top="$(git rev-parse --show-toplevel)"

report_args=(--scope "$scope" --threshold "$threshold" --rules "$rules" --md "$WORK/report.md" --summary "$WORK/summary.json" --git-top "$git_top")
is_true "${KIT_ANNOTATIONS:-true}" && report_args+=(--annotate true)

publish() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$WORK/report.md" >>"$GITHUB_STEP_SUMMARY"; fi
  if [[ -n "$pr" ]] && is_true "${KIT_PR_COMMENT:-true}"; then
    kit_node comment --kind scan --pr "$pr" --body "$WORK/report.md" ||
      warn "Could not comment on pull request #$pr. Give the job 'permissions: pull-requests: write', or set pr-comment: false."
  fi
}

targets=()
if [[ "$scope" == "all" ]]; then
  mapfile -t targets < <(kit_node source-dirs)
else
  resolve_range
  mapfile -t targets < <(changed_files)
  if [[ "$scope" == "changed-lines" ]]; then
    mapfile -t dirs < <(kit_node source-dirs)
    git -c core.quotepath=off diff -U0 --no-color --no-ext-diff --relative "$DELTA_FROM" "$DELTA_TO" -- "${dirs[@]}" >"$WORK/diff.txt"
    report_args+=(--diff "$WORK/diff.txt")
  fi
fi

if [[ ${#targets[@]} -eq 0 ]]; then
  log "No changed source files to scan."
  set_output has-changes false
  kit_node scan-report "${report_args[@]}" --no-changes true
  publish
  exit 0
fi
set_output has-changes true

args=(code-analyzer run --workspace . --output-file "$WORK/scan.json" --view table)
while IFS= read -r selector; do
  [[ -n "$selector" ]] && args+=(--rule-selector "$selector")
done < <(printf '%s\n' "$rules")
if [[ -n "${KIT_SCAN_CONFIG:-}" ]]; then
  [[ -f "$KIT_SCAN_CONFIG" ]] || die "scan-config $KIT_SCAN_CONFIG does not exist"
  args+=(--config-file "$KIT_SCAN_CONFIG")
fi
group "Files to scan (${#targets[@]})"
printf '%s\n' "${targets[@]}"
endgroup
for t in "${targets[@]}"; do args+=(--target "$t"); done

group "Salesforce Code Analyzer"
log "sf code-analyzer run (scope: $scope)"
rc=0
sf "${args[@]}" || rc=$?
endgroup
[[ -s "$WORK/scan.json" ]] || die "Code Analyzer did not write results (exit code $rc); see the log above."

kit_node scan-report "${report_args[@]}" --result "$WORK/scan.json"
publish

blocking="$(kit_node json --file "$WORK/summary.json" --field blocking-violations)"
if [[ "${blocking:-0}" -gt 0 ]]; then
  die "Code scan found $blocking finding(s) at or above the severity threshold; see the annotations or the pull request comment."
fi
log "Code scan passed."
