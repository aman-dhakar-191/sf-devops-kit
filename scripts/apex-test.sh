#!/usr/bin/env bash
# apex-test: runs Apex tests in the org without deploying anything, for nightly runs or a
# check before a release. `smart` runs the tests for the Apex the change touches.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=pipeline.sh
source "$KIT_SCRIPTS_DIR/pipeline.sh"

require_org
cd "${KIT_WORKING_DIRECTORY:-.}" || die "working-directory ${KIT_WORKING_DIRECTORY:-.} does not exist"
WORK="$(kit_workdir)"

level="${KIT_TEST_LEVEL:-smart}"
case "$level" in
  RunRelevantTests | NoTestRun) die "apex-test cannot use test-level $level. Use smart, RunSpecifiedTests, RunLocalTests or RunAllTestsInOrg." ;;
esac

PACKAGE_XML=""
DESTRUCTIVE_XML=""
DESTRUCTIVE_COUNT=0
if [[ "$level" == "smart" ]]; then
  compute_delta "$WORK"
else
  set_output has-changes true
fi
resolve_tests "$WORK"

report_args=(--md "$WORK/report.md" --summary "$WORK/summary.json" --test-level "$TEST_LEVEL")
if is_true "${KIT_ANNOTATIONS:-true}"; then
  report_args+=(--annotate "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" --dirs "$(kit_node source-dirs)")
fi

if [[ "$TEST_LEVEL" == "none" ]]; then
  log "No Apex changed, so no tests to run."
  kit_node apex-test-report "${report_args[@]}" --no-changes true --reason "No Apex changed."
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$WORK/report.md" >>"$GITHUB_STEP_SUMMARY"; fi
  exit 0
fi

cmd=(apex run test --target-org "$KIT_ORG_ALIAS" --code-coverage --wait "${KIT_WAIT:-60}" "${TEST_ARGS[@]}")
[[ -n "${KIT_API_VERSION:-}" ]] && cmd+=(--api-version "$KIT_API_VERSION")

rc=0
group "Run Apex tests"
run_sf "$WORK/result.json" "${cmd[@]}" || rc=$?
endgroup

junit="$WORK/apex-tests-junit.xml"
kit_node apex-test-report "${report_args[@]}" --result "$WORK/result.json" --junit "$junit"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$WORK/report.md" >>"$GITHUB_STEP_SUMMARY"; fi

status="$(kit_node json --file "$WORK/summary.json" --field status)"
if [[ "$status" != "Succeeded" ]]; then
  failed="$(kit_node json --file "$WORK/summary.json" --field tests-failed)"
  if [[ "${failed:-0}" -gt 0 ]]; then die "$failed Apex test(s) failed."; fi
  die "Apex tests did not run (exit code $rc): $(kit_node json --file "$WORK/result.json" --field message | head -c 500)"
fi
log "Apex tests passed."
