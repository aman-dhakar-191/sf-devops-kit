#!/usr/bin/env bash
# deploy: quick deploy the merged pull request's validation when it is still valid,
# otherwise deploy the delta (with smart test selection).
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=pipeline.sh
source "$KIT_SCRIPTS_DIR/pipeline.sh"

require_org
cd "${KIT_WORKING_DIRECTORY:-.}" || die "working-directory ${KIT_WORKING_DIRECTORY:-.} does not exist"
WORK="$(kit_workdir)"
PACKAGE_XML=""
DESTRUCTIVE_XML=""
DESTRUCTIVE_MODE="${KIT_DESTRUCTIVE_CHANGES:-post}"

sha="$(git rev-parse HEAD)"
dry_run=false
is_true "${KIT_DRY_RUN:-false}" && dry_run=true
validation="${KIT_VALIDATION_ID:-auto}"
pr="$(kit_node event --field pull_request.number)"
quick_id=""

if [[ "$dry_run" == true ]]; then
  log "dry-run is on, so quick deploy is skipped."
elif [[ "$validation" == "auto" ]]; then
  if [[ "${GITHUB_EVENT_NAME:-}" == "push" ]]; then
    parent="$(git rev-parse --verify --quiet HEAD^1 || true)"
    [[ -n "$parent" ]] || warn "HEAD has no parent in this checkout; use fetch-depth: 0 so the base commit can be checked."
    found="$(kit_node find-validation --sha "$sha" --parent "$parent")" || found='{"ok":false,"reason":"the lookup failed"}'
    printf '%s' "$found" >"$WORK/found.json"
    pr="$(kit_node json --file "$WORK/found.json" --field pr)"
    if [[ "$(kit_node json --file "$WORK/found.json" --field ok)" == "true" ]]; then
      quick_id="$(kit_node json --file "$WORK/found.json" --field jobId)"
      log "Found validation $quick_id from pull request #$pr."
    else
      log "No quick deploy: $(kit_node json --file "$WORK/found.json" --field reason). Deploying the delta instead."
    fi
  else
    log "validation-id auto only looks for validations on push events; deploying the delta."
  fi
elif [[ "$validation" != "none" && -n "$validation" ]]; then
  [[ "$validation" =~ ^0Af[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$ ]] || die "validation-id '$validation' is not a deploy job ID (0Af...)."
  quick_id="$validation"
fi

if [[ -z "$pr" && "${GITHUB_EVENT_NAME:-}" == "push" ]] && is_true "${KIT_PR_COMMENT:-true}"; then
  pr="$(kit_node pr-for-sha --sha "$sha" 2>/dev/null || true)"
fi

if [[ -n "$quick_id" ]]; then
  rc=0
  group "Quick deploy $quick_id"
  run_sf "$WORK/quick.json" project deploy quick --job-id "$quick_id" --target-org "$KIT_ORG_ALIAS" --wait "${KIT_WAIT:-60}" || rc=$?
  endgroup
  if [[ $rc -eq 0 ]]; then
    TEST_LEVEL="validated"
    publish_report quick-deploy "$WORK/quick.json" deploy "$pr" \
      --note "Quick deployed the validation from pull request #${pr:-?}, so no tests were rerun."
    set_output deploy-type quick-deploy
    log "Quick deploy succeeded."
    exit 0
  fi
  reason="$(kit_node json --file "$WORK/quick.json" --field message | head -c 300)"
  if ! is_true "${KIT_QUICK_DEPLOY_FALLBACK:-true}"; then
    publish_report quick-deploy "$WORK/quick.json" deploy "$pr"
    set_output deploy-type quick-deploy
    die "Quick deploy failed: $reason"
  fi
  warn "Quick deploy failed ($reason). Falling back to a delta deploy."
fi

compute_delta "$WORK"

kind=deploy
[[ "$dry_run" == true ]] && kind=dry-run

if [[ $((PACKAGE_COUNT + DESTRUCTIVE_COUNT)) -eq 0 ]]; then
  log "Nothing to deploy."
  echo '{"status":0,"result":{}}' >"$WORK/result.json"
  publish_report "$kind" "$WORK/result.json" deploy "$pr" --no-changes true
  set_output deploy-type none
  exit 0
fi

resolve_tests "$WORK"
deploy_args
cmd=(project deploy start "${DEPLOY_ARGS[@]}" "${TEST_ARGS[@]}")
[[ "$dry_run" == true ]] && cmd+=(--dry-run)

rc=0
group "Deploy to Salesforce"
run_sf "$WORK/result.json" "${cmd[@]}" || rc=$?
endgroup

publish_report "$kind" "$WORK/result.json" deploy "$pr" ${SELECTION_JSON:+--selection "$SELECTION_JSON"}
set_output deploy-type "$kind"

if [[ $rc -ne 0 ]]; then
  die "Deploy failed: $(kit_node json --file "$WORK/result.json" --field message | head -c 500)"
fi
log "Deploy succeeded."
