#!/usr/bin/env bash
# validate: check-only deploy of what changed, with smart test selection and a PR comment.
# When tests run, the job ID is recorded so the deploy command can quick deploy it later.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=pipeline.sh
source "$KIT_SCRIPTS_DIR/pipeline.sh"

require_org
cd "${KIT_WORKING_DIRECTORY:-.}" || die "working-directory ${KIT_WORKING_DIRECTORY:-.} does not exist"
WORK="$(kit_workdir)"

pr="$(kit_node event --field pull_request.number)"
head_sha="$(kit_node event --field pull_request.head.sha)"
base_sha="$(kit_node event --field pull_request.base.sha)"
base_ref="$(kit_node event --field pull_request.base.ref)"
# On a merge commit of the pull request (GitHub's, or the one revalidate makes), the base that
# was really validated is its first parent: GitHub can build the merge before it updates the
# base in the event.
read -r _ parent1 parent2 _ < <(git rev-list --parents -n 1 HEAD 2>/dev/null) || true
if [[ -n "${parent2:-}" && "$parent2" == "$head_sha" ]]; then base_sha="$parent1"; fi

# A run that started against an older base can finish after a newer one (revalidate runs when
# the base moves). Its result must not replace the newer one on the pull request.
SUPERSEDED=""
check_superseded() {
  [[ -n "$pr" && -n "$head_sha" && -n "$base_sha" ]] || return 0
  is_true "${KIT_PR_COMMENT:-true}" || [[ -n "${KIT_COMMIT_STATUS:-}" ]] || return 0
  local why
  why="$(kit_node superseded --pr "$pr" --head "$head_sha" --base "$base_sha")" || {
    warn "Could not check for a newer validation on pull request #$pr; reporting this one."
    return 0
  }
  if [[ -n "$why" ]]; then
    SUPERSEDED="$why"
    log "Not updating pull request #$pr's comment or status: $why."
    export KIT_PR_COMMENT=false
  fi
}
against_json() {
  [[ -n "$head_sha" && -n "$base_sha" ]] || return 0
  printf '{"base":"%s","head":"%s"}' "$base_sha" "$head_sha"
}

# commit-status: report the result on the pull request's head commit, so a required check
# follows the newest validation, including one revalidate ran after the base branch moved.
post_status() { # post_status STATE DESCRIPTION
  [[ -n "${KIT_COMMIT_STATUS:-}" && -n "$head_sha" && -z "$SUPERSEDED" ]] || return 0
  kit_node commit-status --sha "$head_sha" --state "$1" --description "$2" ||
    warn "Could not set the ${KIT_COMMIT_STATUS} commit status. Give the job 'permissions: statuses: write'."
}
against="${base_ref:-the base}${base_sha:+ (${base_sha:0:7})}"
finish_status() {
  local rc=$?
  # Check again at the end: a newer result may have landed while this one ran.
  [[ -n "$SUPERSEDED" ]] || check_superseded
  if [[ $rc -eq 0 ]]; then post_status success "Validated against $against"
  else post_status failure "Validation against $against failed; see the run"
  fi
  exit "$rc"
}
check_superseded
if [[ -n "$SUPERSEDED" ]]; then
  # Validating again would cost org time for a result nobody sees.
  log "Skipping this validation."
  set_output deploy-type none
  set_output quick-deployable false
  exit 0
fi
if [[ -n "${KIT_COMMIT_STATUS:-}" ]]; then
  post_status pending "Validating against $against"
  trap finish_status EXIT
fi

compute_delta "$WORK"

# Deletion guard: deleting metadata needs a label on the pull request.
guard=""
deletions_blocked=false
if is_true "${KIT_DELETION_GUARD:-false}" && [[ "$DESTRUCTIVE_COUNT" -gt 0 ]]; then
  label="${KIT_ALLOW_DELETIONS_LABEL:-allow-deletions}"
  if [[ -z "$pr" ]]; then
    warn "deletion-guard checks pull request labels, and this run has no pull request, so it is skipped."
  else
    approved="$(kit_node pr-has-label --pr "$pr" --label "$label")" || approved=false
    [[ "$approved" == "true" ]] || deletions_blocked=true
    guard="$(node -e 'process.stdout.write(JSON.stringify({ count: Number(process.argv[1]), label: process.argv[2], blocked: process.argv[3] === "true" }))' \
      "$DESTRUCTIVE_COUNT" "$label" "$deletions_blocked")"
    if [[ "$deletions_blocked" == "true" ]]; then
      log "This change deletes $DESTRUCTIVE_COUNT component(s) and the pull request has no '$label' label. Validating anyway so the comment shows them; the run fails at the end."
    fi
  fi
fi

if [[ $((PACKAGE_COUNT + DESTRUCTIVE_COUNT)) -eq 0 ]]; then
  log "Nothing to validate."
  echo '{"status":0,"result":{}}' >"$WORK/result.json"
  check_superseded
  against_meta="$(against_json)"
  publish_report validation "$WORK/result.json" validate "$pr" --no-changes true ${against_meta:+--against "$against_meta"}
  set_output deploy-type none
  set_output quick-deployable false
  exit 0
fi

resolve_tests "$WORK"
deploy_args

quick_deployable=false
case "$TEST_LEVEL" in
  RunSpecifiedTests | RunLocalTests | RunAllTestsInOrg | RunRelevantTests)
    # A validation that runs tests can be quick deployed for 10 days.
    cmd=(project deploy validate "${DEPLOY_ARGS[@]}" "${TEST_ARGS[@]}")
    quick_deployable=true
    ;;
  *)
    # `deploy validate` always runs tests, so with no Apex use a dry-run deploy instead.
    cmd=(project deploy start --dry-run "${DEPLOY_ARGS[@]}" "${TEST_ARGS[@]}")
    ;;
esac

rc=0
group "Validate in Salesforce"
run_sf "$WORK/result.json" "${cmd[@]}" || rc=$?
endgroup

# Blocked deletions are not offered for quick deploy: approving them means a new run anyway.
[[ "$deletions_blocked" == "true" ]] && quick_deployable=false

meta=""
if [[ $rc -eq 0 ]]; then
  job_id="$(kit_node json --file "$WORK/result.json" --field result.id)"
  # The source fingerprint is what deploy checks before it reuses this validation.
  source_json
  if [[ "$quick_deployable" == "true" && -z "$SOURCE_JSON" ]]; then
    warn "Could not fingerprint the validated source, so this validation will not be quick deployed."
    quick_deployable=false
  fi
  meta="$(node -e '
    const [jobId, quick, headSha, baseSha, mergeSha, deltaFrom, deltaTo, source] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      v: 2, jobId, quickDeployable: quick === "true", headSha, baseSha, mergeSha,
      deltaFrom: deltaFrom || null, deltaTo: deltaTo || null, source: source ? JSON.parse(source) : null,
      validatedAt: new Date().toISOString(),
    }));' "$job_id" "$quick_deployable" "$head_sha" "$base_sha" "$(git rev-parse HEAD)" \
    "${DELTA_FROM:-}" "${DELTA_TO:-}" "${SOURCE_JSON:-}")"
else
  quick_deployable=false
fi

[[ -n "$SUPERSEDED" ]] || check_superseded
against_meta="$(against_json)"
publish_report validation "$WORK/result.json" validate "$pr" ${KIT_REPORT_NOTE:+--note "$KIT_REPORT_NOTE"} ${against_meta:+--against "$against_meta"} \
  --quick-deployable "$quick_deployable" ${meta:+--meta "$meta"} ${SELECTION_JSON:+--selection "$SELECTION_JSON"} \
  ${guard:+--guard "$guard"} --coverage-gate "$(is_true "${KIT_COVERAGE_GATE:-false}" && echo true || echo false)"
set_output deploy-type validation
set_output quick-deployable "$quick_deployable"

if [[ $rc -ne 0 ]]; then
  die "Validation failed: $(kit_node json --file "$WORK/result.json" --field message | head -c 500)"
fi
below="$(kit_node json --file "$WORK/summary.json" --field belowCoverage)"
failed_checks=0
if [[ -n "$below" ]]; then
  err "Coverage gate: ${below//,/, } under ${KIT_COVERAGE_THRESHOLD:-75}% coverage."
  failed_checks=1
fi
if [[ "$deletions_blocked" == "true" ]]; then
  err "Deletion guard: this change deletes $DESTRUCTIVE_COUNT component(s). Add the '${KIT_ALLOW_DELETIONS_LABEL:-allow-deletions}' label to the pull request to approve them, then rerun this check."
  failed_checks=1
fi
[[ $failed_checks -eq 0 ]] || exit 1
log "Validation succeeded."
