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

compute_delta "$WORK"

if [[ $((PACKAGE_COUNT + DESTRUCTIVE_COUNT)) -eq 0 ]]; then
  log "Nothing to validate."
  echo '{"status":0,"result":{}}' >"$WORK/result.json"
  publish_report validation "$WORK/result.json" validate "$pr" --no-changes true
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

meta=""
if [[ $rc -eq 0 ]]; then
  job_id="$(kit_node json --file "$WORK/result.json" --field result.id)"
  meta="$(node -e '
    const [jobId, quick, headSha, baseSha, mergeSha] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      v: 1, jobId, quickDeployable: quick === "true", headSha, baseSha, mergeSha,
      validatedAt: new Date().toISOString(),
    }));' "$job_id" "$quick_deployable" "$head_sha" "$base_sha" "$(git rev-parse HEAD)")"
else
  quick_deployable=false
fi

publish_report validation "$WORK/result.json" validate "$pr" \
  --quick-deployable "$quick_deployable" ${meta:+--meta "$meta"} ${SELECTION_JSON:+--selection "$SELECTION_JSON"}
set_output deploy-type validation
set_output quick-deployable "$quick_deployable"

if [[ $rc -ne 0 ]]; then
  die "Validation failed: $(kit_node json --file "$WORK/result.json" --field message | head -c 500)"
fi
log "Validation succeeded."
