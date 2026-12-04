#!/usr/bin/env bash
# lwc-test: runs the Jest tests (sfdx-lwc-jest) of the Lightning web components a change
# touches, plus tests that import them. Needs no org and no Salesforce CLI.
# shellcheck source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
# shellcheck source=pipeline.sh
source "$KIT_SCRIPTS_DIR/pipeline.sh"

cd "${KIT_WORKING_DIRECTORY:-.}" || die "working-directory ${KIT_WORKING_DIRECTORY:-.} does not exist"
WORK="$(kit_workdir)"
pr="$(kit_node event --field pull_request.number)"
git_top="$(git rev-parse --show-toplevel)"
scope=changed
is_true "${KIT_DELTA:-true}" || scope=all

report_args=(--scope "$scope" --md "$WORK/report.md" --summary "$WORK/summary.json" --git-top "$git_top")
is_true "${KIT_ANNOTATIONS:-true}" && report_args+=(--annotate true)

publish() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then cat "$WORK/report.md" >>"$GITHUB_STEP_SUMMARY"; fi
  if [[ -n "$pr" ]] && is_true "${KIT_PR_COMMENT:-true}"; then
    kit_node comment --kind lwc-test --pr "$pr" --body "$WORK/report.md" ||
      warn "Could not comment on pull request #$pr. Give the job 'permissions: pull-requests: write', or set pr-comment: false."
  fi
}

related=()
components=()
if [[ "$scope" == "changed" ]]; then
  resolve_range
  changed=()
  mapfile -t changed < <(changed_files | grep -E '(^|/)lwc/[^/]+/' || true)
  if [[ ${#changed[@]} -eq 0 ]]; then
    log "No Lightning web components changed."
    set_output has-changes false
    kit_node lwc-test-report "${report_args[@]}" --no-changes true
    publish
    exit 0
  fi
  declare -A seen=()
  for f in "${changed[@]}"; do
    related+=("$f")
    # A template or style change has no import edge for Jest to follow, so also pass
    # the component's main module and its own tests.
    bundle="$(sed -E 's#^(.*(^|/)lwc/[^/]+)/.*$#\1#' <<<"$f")"
    [[ -n "${seen[$bundle]:-}" ]] && continue
    seen[$bundle]=1
    name="$(basename "$bundle")"
    components+=("$name")
    for main in "$bundle/$name.js" "$bundle/$name.ts"; do [[ -f "$main" ]] && related+=("$main"); done
    if [[ -d "$bundle/__tests__" ]]; then
      while IFS= read -r t; do related+=("$t"); done < <(find "$bundle/__tests__" -type f \( -name '*.test.js' -o -name '*.test.ts' \) | sort)
    fi
  done
fi
set_output has-changes true

if [[ ! -d node_modules ]]; then
  is_true "${KIT_INSTALL_DEPENDENCIES:-true}" || die "node_modules is missing. Run npm ci before this step, or set install-dependencies: true."
  [[ -f package.json ]] || die "No package.json in ${KIT_WORKING_DIRECTORY:-.}; lwc-test needs @salesforce/sfdx-lwc-jest in devDependencies."
  group "Install Node.js dependencies"
  if [[ -f package-lock.json || -f npm-shrinkwrap.json ]]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
  endgroup
fi
jest_bin="node_modules/.bin/sfdx-lwc-jest"
[[ -x "$jest_bin" ]] || die "@salesforce/sfdx-lwc-jest is not installed. Add it to devDependencies (npm install --save-dev @salesforce/sfdx-lwc-jest)."

args=(-- --ci --json --outputFile="$WORK/jest.json" --testLocationInResults --passWithNoTests)
if [[ "$scope" == "changed" ]]; then
  log "Changed components: ${components[*]}"
  args+=(--findRelatedTests "${related[@]}")
fi

rc=0
group "Jest (sfdx-lwc-jest)"
"$jest_bin" "${args[@]}" || rc=$?
endgroup
[[ -s "$WORK/jest.json" ]] || die "Jest wrote no results (exit code $rc); see the log above."

kit_node lwc-test-report "${report_args[@]}" --result "$WORK/jest.json" --junit "$WORK/lwc-tests-junit.xml" \
  ${components[0]:+--components "$(IFS=,; echo "${components[*]}")"}
publish

status="$(kit_node json --file "$WORK/summary.json" --field status)"
[[ "$status" == "Succeeded" ]] || die "$(kit_node json --file "$WORK/summary.json" --field tests-failed) LWC test(s) failed."
log "LWC tests passed."
