#!/usr/bin/env bash
# End-to-end check of validate.sh and deploy.sh against a throwaway git project.
# The real Salesforce CLI and sfdx-git-delta compute the delta; deploy commands go to a
# fake `sf` that records its arguments and returns canned JSON, so no org is needed.
#
#   REAL_SF=/path/to/sf bash tests/e2e.sh      (sf must have sfdx-git-delta installed)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REAL_SF="${REAL_SF:-$(command -v sf || true)}"
if [[ -z "$REAL_SF" ]]; then
  echo "SKIP: no Salesforce CLI found (set REAL_SF)."
  exit 0
fi
export REAL_SF

T="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf "$T"' EXIT; echo "work: $T"
pass=0
check() { # check DESCRIPTION COMMAND...
  if "${@:2}"; then pass=$((pass + 1)); echo "ok - $1"; else echo "not ok - $1"; exit 1; fi
}

# Fake sf: deploy commands are recorded and answered from $FAKE_RESULT; the rest is real.
mkdir -p "$T/bin"
cat >"$T/bin/sf" <<'EOF'
#!/usr/bin/env bash
if [[ "$1 $2" == "project deploy" ]]; then
  echo "$*" >>"$FAKE_LOG"
  cat "$FAKE_RESULT"
  exit "${FAKE_RC:-0}"
fi
exec "$REAL_SF" "$@"
EOF
chmod +x "$T/bin/sf"
export PATH="$T/bin:$PATH"
export FAKE_LOG="$T/sf.log"

# A small project with two commits: base and the "pull request".
P="$T/project"
mkdir -p "$P/force-app/main/default/classes"
cd "$P"
git init -q
git config user.email test@example.com
git config user.name test
echo '{"packageDirectories":[{"path":"force-app","default":true}],"sourceApiVersion":"62.0"}' >sfdx-project.json
meta='<?xml version="1.0" encoding="UTF-8"?><ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>62.0</apiVersion><status>Active</status></ApexClass>'
apex() { printf '%s' "$2" >"force-app/main/default/classes/$1.cls"; echo "$meta" >"force-app/main/default/classes/$1.cls-meta.xml"; }
apex Foo 'public class Foo { }'
apex FooTest '@isTest private class FooTest { @isTest static void t() { new Foo(); } }'
mkdir -p force-app/main/default/staticresources
echo 'hello' >force-app/main/default/staticresources/Old.txt
echo '<?xml version="1.0" encoding="UTF-8"?><StaticResource xmlns="http://soap.sforce.com/2006/04/metadata"><cacheControl>Private</cacheControl><contentType>text/plain</contentType></StaticResource>' >force-app/main/default/staticresources/Old.resource-meta.xml
git add -A && git commit -qm base
BASE="$(git rev-parse HEAD)"
apex Foo 'public class Foo { public Integer x() { return 1; } }'
git rm -q force-app/main/default/staticresources/Old.txt force-app/main/default/staticresources/Old.resource-meta.xml
git add -A && git commit -qm change
HEAD_SHA="$(git rev-parse HEAD)"

cat >"$T/event.json" <<EOF
{"pull_request":{"number":7,"base":{"sha":"$BASE"},"head":{"sha":"$HEAD_SHA"}}}
EOF
cat >"$T/ok.json" <<'EOF'
{"status":0,"result":{"id":"0Af000000000009AAA","status":"Succeeded","success":true,"numberComponentsDeployed":2,"numberComponentsTotal":2,
 "details":{"runTestResult":{"numTestsRun":"1","numFailures":"0","codeCoverage":[{"name":"Foo","numLocations":"2","numLocationsNotCovered":"0"}]}}}}
EOF

common_env() {
  export GITHUB_EVENT_PATH="$T/event.json" GITHUB_OUTPUT="$T/out" GITHUB_STEP_SUMMARY="$T/summary.md"
  export KIT_ORG_ALIAS=fake-org KIT_PR_COMMENT=false RUNNER_TEMP="$T"
  : >"$GITHUB_OUTPUT"
  : >"$FAKE_LOG"
}

# 1. Validate: picks FooTest, uses `deploy validate`, deletes the Old static resource after the deploy.
common_env
export GITHUB_EVENT_NAME=pull_request FAKE_RESULT="$T/ok.json" FAKE_RC=0
bash "$ROOT/scripts/validate.sh" >"$T/validate.log" 2>&1 || { cat "$T/validate.log"; exit 1; }
check "validate runs project deploy validate" grep -q '^project deploy validate ' "$FAKE_LOG"
check "validate picks FooTest" grep -q -- '--test-level RunSpecifiedTests --tests FooTest' "$FAKE_LOG"
check "validate passes post destructive changes" grep -q -- '--post-destructive-changes .*destructiveChanges.xml' "$FAKE_LOG"
check "validate output job-id" grep -qx 'job-id=0Af000000000009AAA' "$GITHUB_OUTPUT"
check "validate is quick deployable" grep -qx 'quick-deployable=true' "$GITHUB_OUTPUT"
check "summary has meta" grep -q 'sf-devops-kit:meta {"v":1,"jobId":"0Af000000000009AAA","quickDeployable":true' "$GITHUB_STEP_SUMMARY"

# 2. Validate failure exits non-zero and still writes the report.
common_env
cat >"$T/fail.json" <<'EOF'
{"status":1,"message":"Deploy failed.","result":{"id":"0Af000000000010AAA","status":"Failed","success":false,
 "details":{"componentFailures":{"componentType":"ApexClass","fullName":"Foo","problem":"Bad","problemType":"Error"}}}}
EOF
export FAKE_RESULT="$T/fail.json" FAKE_RC=1
if bash "$ROOT/scripts/validate.sh" >"$T/validate2.log" 2>&1; then echo "not ok - failed validation should fail"; exit 1; fi
check "failed validation is reported" grep -q 'validation failed' "$GITHUB_STEP_SUMMARY"
check "failed validation is not quick deployable" grep -qx 'quick-deployable=false' "$GITHUB_OUTPUT"

# 3. Deploy with an explicit validation ID quick deploys.
common_env
export GITHUB_EVENT_NAME=push FAKE_RESULT="$T/ok.json" FAKE_RC=0 KIT_VALIDATION_ID=0Af000000000009AAA
bash "$ROOT/scripts/deploy.sh" >"$T/deploy.log" 2>&1 || { cat "$T/deploy.log"; exit 1; }
check "deploy quick deploys the given ID" grep -q '^project deploy quick --job-id 0Af000000000009AAA' "$FAKE_LOG"
check "deploy-type is quick-deploy" grep -qx 'deploy-type=quick-deploy' "$GITHUB_OUTPUT"

# 4. Quick deploy failure falls back to a delta deploy with smart tests.
common_env
cat >"$T/before.json" <<EOF
{"before":"$BASE"}
EOF
export GITHUB_EVENT_PATH="$T/before.json" KIT_VALIDATION_ID=0Af000000000009AAA
cat >"$T/sf2" <<'EOF'
#!/usr/bin/env bash
if [[ "$1 $2 $3" == "project deploy quick" ]]; then echo "$*" >>"$FAKE_LOG"; echo '{"status":1,"message":"expired"}'; exit 1; fi
exec "$FAKE_SF" "$@"
EOF
chmod +x "$T/sf2"
mkdir -p "$T/bin2" && mv "$T/sf2" "$T/bin2/sf"
FAKE_SF="$T/bin/sf" PATH="$T/bin2:$PATH" bash "$ROOT/scripts/deploy.sh" >"$T/deploy2.log" 2>&1 || { cat "$T/deploy2.log"; exit 1; }
check "fallback runs project deploy start" grep -q '^project deploy start .*--tests FooTest' "$FAKE_LOG"
check "deploy-type is deploy" grep -qx 'deploy-type=deploy' "$GITHUB_OUTPUT"

# 5. No metadata changes.
common_env
cat >"$T/none.json" <<EOF
{"pull_request":{"number":7,"base":{"sha":"$HEAD_SHA"},"head":{"sha":"$HEAD_SHA"}}}
EOF
export GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/none.json"
bash "$ROOT/scripts/validate.sh" >"$T/validate3.log" 2>&1 || { cat "$T/validate3.log"; exit 1; }
check "no changes skips Salesforce" test ! -s "$FAKE_LOG"
check "no changes status" grep -qx 'status=NoChanges' "$GITHUB_OUTPUT"

echo "# $pass checks passed"
