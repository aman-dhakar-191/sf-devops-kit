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
if [[ "$1 $2" == "project deploy" || "$1 $2" == "apex run" ]]; then
  echo "$*" >>"$FAKE_LOG"
  cat "$FAKE_RESULT"
  exit "${FAKE_RC:-0}"
fi
if [[ "$1 $2" == "code-analyzer run" ]]; then
  echo "$*" >>"$FAKE_LOG"
  out=""
  while [[ $# -gt 0 ]]; do [[ "$1" == "--output-file" ]] && out="$2"; shift; done
  sed "s#@RUNDIR@#$PWD/#" "$FAKE_SCAN" >"$out"
  exit 0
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
check "meta has the source fingerprint" grep -q '"source":{"from":"[0-9a-f]\{40\}","to":"[0-9a-f]\{40\}"}' "$GITHUB_STEP_SUMMARY"
check "summary has meta" grep -q 'sf-devops-kit:meta {"v":2,"jobId":"0Af000000000009AAA","quickDeployable":true' "$GITHUB_STEP_SUMMARY"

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

# 6. Deletion guard without the label: Salesforce still validates, the run fails.
common_env
export GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/event.json" FAKE_RESULT="$T/ok.json" FAKE_RC=0 KIT_DELETION_GUARD=true
unset KIT_VALIDATION_ID KIT_GITHUB_TOKEN GITHUB_TOKEN
if bash "$ROOT/scripts/validate.sh" >"$T/guard.log" 2>&1; then cat "$T/guard.log"; echo "not ok - guard should fail without the label"; exit 1; fi
check "guard still validates" grep -q '^project deploy validate ' "$FAKE_LOG"
check "guard output" grep -qx 'deletions-blocked=true' "$GITHUB_OUTPUT"
check "blocked validation is not offered for quick deploy" grep -qx "quick-deployable=false" "$GITHUB_OUTPUT"
check "guard explains in the report" grep -q 'Deletions need approval' "$GITHUB_STEP_SUMMARY"

# 7. Deletion guard with the label passes; the deploy plan counts what changes.
common_env
cat >"$T/labelled.json" <<EOF
{"pull_request":{"number":7,"base":{"sha":"$BASE"},"head":{"sha":"$HEAD_SHA"},"labels":[{"name":"allow-deletions"}]}}
EOF
export GITHUB_EVENT_PATH="$T/labelled.json"
bash "$ROOT/scripts/validate.sh" >"$T/guard2.log" 2>&1 || { cat "$T/guard2.log"; exit 1; }
check "label approves deletions" grep -qx 'deletions-blocked=false' "$GITHUB_OUTPUT"
check "deploy plan in report" grep -q 'Adds 0, changes 1, deletes 1.' "$GITHUB_STEP_SUMMARY"
check "components-deleted output" grep -qx 'components-deleted=1' "$GITHUB_OUTPUT"
unset KIT_DELETION_GUARD

# 8. Coverage gate fails a passing validation when a changed class is under the threshold.
common_env
export KIT_COVERAGE_GATE=true
cat >"$T/low.json" <<'EOF'
{"status":0,"result":{"id":"0Af000000000011AAA","status":"Succeeded","success":true,"numberComponentsDeployed":2,"numberComponentsTotal":2,
 "details":{"runTestResult":{"numTestsRun":"1","numFailures":"0","codeCoverage":[{"name":"Foo","numLocations":"4","numLocationsNotCovered":"2"}]}}}}
EOF
export FAKE_RESULT="$T/low.json"
if bash "$ROOT/scripts/validate.sh" >"$T/gate.log" 2>&1; then cat "$T/gate.log"; echo "not ok - coverage gate should fail"; exit 1; fi
check "gate names the class" grep -qx 'below-coverage=Foo' "$GITHUB_OUTPUT"
check "gate in report" grep -q 'Coverage gate ❌' "$GITHUB_STEP_SUMMARY"
common_env
export FAKE_RESULT="$T/ok.json"
bash "$ROOT/scripts/validate.sh" >"$T/gate2.log" 2>&1 || { cat "$T/gate2.log"; exit 1; }
check "gate passes at 100%" grep -q 'every changed class is at or above 75%' "$GITHUB_STEP_SUMMARY"
unset KIT_COVERAGE_GATE

# 9. A failed deploy puts the component error on its source line.
common_env
cat >"$T/fail2.json" <<'EOF'
{"status":1,"message":"Deploy failed.","result":{"id":"0Af000000000010AAA","status":"Failed","success":false,
 "details":{"componentFailures":{"componentType":"ApexClass","fullName":"Foo","fileName":"classes/Foo.cls","problem":"Bad thing","problemType":"Error","lineNumber":"1","columnNumber":"8"}}}}
EOF
export FAKE_RESULT="$T/fail2.json" FAKE_RC=1
bash "$ROOT/scripts/validate.sh" >"$T/annot.log" 2>&1 || true
check "annotation on the source line" grep -q '^::error file=force-app/main/default/classes/Foo.cls,line=1,col=8' "$T/annot.log"
export FAKE_RESULT="$T/ok.json" FAKE_RC=0

# 10. Scan counts only findings on changed lines and fails at the threshold.
common_env
cat >"$T/scan.json" <<'EOF'
{"runDir":"@RUNDIR@","violationCounts":{"total":2},"violations":[
 {"rule":"ApexSharingViolations","engine":"pmd","severity":2,"tags":[],"primaryLocationIndex":0,"locations":[{"file":"force-app/main/default/classes/Foo.cls","startLine":1,"endLine":1}],"message":"Declare sharing","resources":[]},
 {"rule":"OldRule","engine":"pmd","severity":1,"tags":[],"primaryLocationIndex":0,"locations":[{"file":"force-app/main/default/classes/Foo.cls","startLine":40}],"message":"Old finding","resources":[]}]}
EOF
export FAKE_SCAN="$T/scan.json"
if bash "$ROOT/scripts/scan.sh" >"$T/scan.log" 2>&1; then cat "$T/scan.log"; echo "not ok - scan should fail on a High finding"; exit 1; fi
check "scan targets the changed class" grep -q -- '--target force-app/main/default/classes/Foo.cls' "$FAKE_LOG"
check "scan skips deleted files" bash -c "! grep -q 'Old.txt' '$FAKE_LOG'"
check "scan counts one finding in scope" grep -qx 'violations=1' "$GITHUB_OUTPUT"
check "scan blocking output" grep -qx 'blocking-violations=1' "$GITHUB_OUTPUT"
check "scan annotation" grep -q '^::error file=force-app/main/default/classes/Foo.cls,line=1' "$T/scan.log"
common_env
export KIT_SCAN_SEVERITY_THRESHOLD=1
bash "$ROOT/scripts/scan.sh" >"$T/scan2.log" 2>&1 || { cat "$T/scan2.log"; exit 1; }
check "scan passes when only Critical blocks" grep -qx 'status=Succeeded' "$GITHUB_OUTPUT"
unset KIT_SCAN_SEVERITY_THRESHOLD

# 11. apex-test runs the tests in the org and writes JUnit.
common_env
cat >"$T/apex.json" <<'EOF'
{"status":100,"result":{"summary":{"outcome":"Failed","testsRan":2,"passing":1,"failing":1,"testRunCoverage":"80%","orgWideCoverage":"77%"},
 "tests":[{"MethodName":"t","Outcome":"Pass","ApexClass":{"Name":"FooTest"},"RunTime":12},
          {"MethodName":"u","Outcome":"Fail","Message":"Assertion Failed","StackTrace":"Class.FooTest.u: line 1, column 1","ApexClass":{"Name":"FooTest"},"RunTime":5}],
 "coverage":{"coverage":[{"name":"Foo","totalLines":4,"totalCovered":3,"coveredPercent":75}]}}}
EOF
export FAKE_RESULT="$T/apex.json" FAKE_RC=100 KIT_TEST_LEVEL=RunLocalTests
if bash "$ROOT/scripts/apex-test.sh" >"$T/apex.log" 2>&1; then cat "$T/apex.log"; echo "not ok - apex-test should fail"; exit 1; fi
check "apex-test runs local tests" grep -q '^apex run test --target-org fake-org --code-coverage --wait 60 --test-level RunLocalTests' "$FAKE_LOG"
check "apex-test outputs" grep -qx 'tests-failed=1' "$GITHUB_OUTPUT"
junit="$(sed -n 's/^junit-file=//p' "$GITHUB_OUTPUT")"
check "apex-test JUnit" grep -q '<testcase name="u" classname="FooTest"' "$junit"
check "apex-test annotation" grep -q '^::error file=force-app/main/default/classes/FooTest.cls,line=1' "$T/apex.log"
common_env
export FAKE_RC=0 KIT_TEST_LEVEL=smart KIT_DELTA_FROM="$BASE"
bash "$ROOT/scripts/apex-test.sh" >"$T/apex2.log" 2>&1 || true
check "apex-test smart picks FooTest" grep -q -- '--tests FooTest' "$FAKE_LOG"
unset KIT_TEST_LEVEL KIT_DELTA_FROM

# 12. lwc-test passes the changed component's files to Jest.
common_env
mkdir -p force-app/main/default/lwc/hello/__tests__ node_modules/.bin
echo 'export default class Hello {}' >force-app/main/default/lwc/hello/hello.js
echo '<template></template>' >force-app/main/default/lwc/hello/hello.html
echo 'test("x", () => {});' >force-app/main/default/lwc/hello/__tests__/hello.test.js
echo node_modules >.gitignore
git add -A && git commit -qm lwc
LWC_SHA="$(git rev-parse HEAD)"
cat >node_modules/.bin/sfdx-lwc-jest <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$FAKE_LOG"
for a in "$@"; do case "$a" in --outputFile=*) out="${a#--outputFile=}" ;; esac; done
echo '{"success":true,"numTotalTests":1,"numFailedTests":0,"numPassedTests":1,"testResults":[{"name":"'"$PWD"'/force-app/main/default/lwc/hello/__tests__/hello.test.js","status":"passed","message":"","assertionResults":[{"fullName":"x","title":"x","status":"passed","ancestorTitles":[],"failureMessages":[]}]}]}' >"$out"
EOF
chmod +x node_modules/.bin/sfdx-lwc-jest
echo '<template><p>hi</p></template>' >force-app/main/default/lwc/hello/hello.html
git commit -qam 'lwc template'
export KIT_DELTA_FROM="$LWC_SHA"
bash "$ROOT/scripts/lwc-test.sh" >"$T/lwc.log" 2>&1 || { cat "$T/lwc.log"; exit 1; }
check "lwc-test passes the changed component files" grep -q -- '--findRelatedTests .*force-app/main/default/lwc/hello/hello.html' "$FAKE_LOG"
check "lwc-test outputs" grep -qx 'tests-run=1' "$GITHUB_OUTPUT"
common_env
export KIT_DELTA_FROM=HEAD
bash "$ROOT/scripts/lwc-test.sh" >"$T/lwc2.log" 2>&1 || { cat "$T/lwc2.log"; exit 1; }
check "lwc-test with no component change skips Jest" test ! -s "$FAKE_LOG"
unset KIT_DELTA_FROM

# 13. Quick deploy on merge reuses the validation only when the merged source matches it.
# A fake GitHub API serves the merged pull request and its validation comment.
cat >"$T/github.js" <<'EOF'
// State lives in files under $FAKE_GH, so the test can read and change it.
const http = require('http');
const fs = require('fs');
const path = require('path');
const dir = process.env.FAKE_GH;
const read = (f, d) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return d; } };
const write = (f, text) => fs.writeFileSync(path.join(dir, f), text);
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const p = new URL(req.url, 'http://x').pathname;
    const pulls = JSON.parse(read('pulls.json', '[]'));
    let body = {};
    let m;
    if ((m = p.match(/^\/repos\/o\/r\/commits\/([0-9a-f]+)\/pulls$/))) {
      body = [{ number: Number(read('merged-pr', '7')), merged_at: '2026-12-04T00:00:00Z', merge_commit_sha: m[1] }];
    } else if ((m = p.match(/^\/repos\/o\/r\/issues\/(\d+)\/comments$/))) {
      if (req.method === 'POST') {
        write(`comment-${m[1]}.md`, JSON.parse(raw).body);
        body = { id: Number(m[1]), html_url: 'https://example.com/c' };
      } else {
        const c = read(`comment-${m[1]}.md`, null);
        body = c === null ? [] : [{ id: Number(m[1]), user: { login: 'github-actions[bot]' }, body: c }];
      }
    } else if ((m = p.match(/^\/repos\/o\/r\/issues\/comments\/(\d+)$/))) {
      write(`comment-${m[1]}.md`, JSON.parse(raw).body);
      body = { id: Number(m[1]), html_url: 'https://example.com/c' };
    } else if ((m = p.match(/^\/repos\/o\/r\/issues\/(\d+)\/labels$/))) {
      body = (pulls.find((x) => x.number === Number(m[1])) || {}).labels || [];
    } else if (p === '/repos/o/r/pulls') {
      body = pulls;
    } else if ((m = p.match(/^\/repos\/o\/r\/pulls\/(\d+)$/))) {
      body = pulls.find((x) => x.number === Number(m[1]));
      if (!body) { res.statusCode = 404; body = {}; }
    } else if ((m = p.match(/^\/repos\/o\/r\/statuses\/([0-9a-f]+)$/))) {
      const st = JSON.parse(raw);
      fs.appendFileSync(path.join(dir, 'statuses.log'), `${m[1]} ${st.state} ${st.context} ${st.description}\n`);
    } else {
      res.statusCode = 404;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.FAKE_PORT_FILE, String(server.address().port)));
EOF
export FAKE_GH="$T/gh" FAKE_PORT_FILE="$T/port"
mkdir -p "$FAKE_GH"
export FAKE_COMMENT="$FAKE_GH/comment-7.md"
node "$T/github.js" &
GH_PID=$!
trap 'kill $GH_PID 2>/dev/null || true; [[ -n "${KEEP:-}" ]] || rm -rf "$T"' EXIT
for _ in $(seq 50); do [[ -s "$FAKE_PORT_FILE" ]] && break; sleep 0.1; done
export GITHUB_API_URL="http://127.0.0.1:$(cat "$FAKE_PORT_FILE")" GITHUB_REPOSITORY=o/r KIT_GITHUB_TOKEN=fake NO_PROXY=127.0.0.1
unset NODE_USE_ENV_PROXY

git checkout -q -b feature
apex Foo 'public class Foo { public Integer x() { return 2; } }'
git commit -qam 'feature change'
FEATURE="$(git rev-parse HEAD)"
git checkout -q master 2>/dev/null || git checkout -q main
MAIN_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
M0="$(git rev-parse HEAD)"

# Validate the pull request's merge commit; its report becomes the PR comment.
git checkout -q -b merge-ref "$M0" && git merge -q --no-ff feature -m 'merge ref'
common_env
cat >"$T/pr.json" <<EOF
{"pull_request":{"number":7,"base":{"sha":"$M0"},"head":{"sha":"$FEATURE"}}}
EOF
export GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/pr.json" FAKE_RESULT="$T/ok.json" FAKE_RC=0 GITHUB_STEP_SUMMARY="$T/validated.md"
: >"$GITHUB_STEP_SUMMARY"
bash "$ROOT/scripts/validate.sh" >"$T/qd-validate.log" 2>&1 || { cat "$T/qd-validate.log"; exit 1; }
cp "$GITHUB_STEP_SUMMARY" "$FAKE_COMMENT"
git checkout -q "$MAIN_BRANCH"

# merge_onto COMMIT: merges feature onto COMMIT as a push to main would, and checks it out.
merge_onto() {
  local base
  base="$(git rev-parse "$1")"
  git checkout -q --detach "$base"
  git merge -q --no-ff feature -m 'Merge pull request #7'
  printf '{"before":"%s"}' "$base" >"$T/push.json"
}
deploy_auto() { # deploy_auto LOG
  common_env
  export GITHUB_EVENT_NAME=push GITHUB_EVENT_PATH="$T/push.json" KIT_VALIDATION_ID=auto GITHUB_STEP_SUMMARY="$T/deployed.md"
  : >"$GITHUB_STEP_SUMMARY"
  bash "$ROOT/scripts/deploy.sh" >"$1" 2>&1
}

# a. Base moved only by a workflow change: the source still matches, so it quick deploys.
git checkout -q --detach "$M0"
mkdir -p .github/workflows && echo 'on: push' >.github/workflows/ci.yml
git add .github && git commit -qm 'workflow only'
merge_onto HEAD
deploy_auto "$T/qd-a.log" || { cat "$T/qd-a.log"; exit 1; }
check "matching source quick deploys" grep -q '^project deploy quick --job-id 0Af000000000009AAA' "$FAKE_LOG"
check "matching source deploy-type" grep -qx 'deploy-type=quick-deploy' "$GITHUB_OUTPUT"

# b. Base moved with a source change: the validated package is stale, so it deploys the delta.
git checkout -q --detach "$M0"
apex Bar 'public class Bar { }'
git add -A force-app && git commit -qm 'base source change'
merge_onto HEAD
deploy_auto "$T/qd-b.log" || { cat "$T/qd-b.log"; exit 1; }
check "stale validation is not quick deployed" bash -c "! grep -q '^project deploy quick' '$FAKE_LOG'"
check "stale validation deploys the delta" grep -q '^project deploy start ' "$FAKE_LOG"
check "stale validation reason in the log" grep -q 'merged source is not what was validated' "$T/qd-b.log"
check "stale validation reason in the report" grep -q 'No quick deploy: the merged source is not what was validated' "$GITHUB_STEP_SUMMARY"

# c. Same, with quick-deploy-fallback false: nothing is deployed and the run fails.
export KIT_QUICK_DEPLOY_FALLBACK=false
if deploy_auto "$T/qd-c.log"; then cat "$T/qd-c.log"; echo "not ok - stale validation with fallback false should fail"; exit 1; fi
check "fallback false deploys nothing" test ! -s "$FAKE_LOG"
check "fallback false explains" grep -q 'quick-deploy-fallback is false' "$T/qd-c.log"
unset KIT_QUICK_DEPLOY_FALLBACK

# d. A validation recorded without a fingerprint (older kit) is never quick deployed.
sed -i 's/,"source":{[^}]*}//; s/{"v":2,/{"v":1,/' "$FAKE_COMMENT"
check "comment now has no fingerprint" bash -c "! grep -q '\"source\"' '$FAKE_COMMENT'"
git checkout -q --detach "$M0"
merge_onto HEAD
deploy_auto "$T/qd-d.log" || { cat "$T/qd-d.log"; exit 1; }
check "no fingerprint deploys the delta" grep -q '^project deploy start ' "$FAKE_LOG"
check "no fingerprint is not quick deployed" bash -c "! grep -q '^project deploy quick' '$FAKE_LOG'"
check "no fingerprint reason" grep -q 'without a source fingerprint' "$T/qd-d.log"
unset KIT_VALIDATION_ID

# 14. revalidate: after main moves, open pull requests are validated again on a fresh merge.
git init -q --bare "$T/origin.git"
git remote add origin "$T/origin.git"
# main moves: a new class and an edit to FooTest.
git checkout -q --detach "$M0"
apex Baz 'public class Baz { }'
apex FooTest '@isTest private class FooTest { @isTest static void t() { new Foo(); } } // main'
git add -A force-app && git commit -qm 'main moves'
NEW_BASE="$(git rev-parse HEAD)"
# A pull request that edits the same FooTest line, so it conflicts with the new main.
git checkout -q -b conflict "$M0"
apex FooTest '@isTest private class FooTest { @isTest static void t() { new Foo(); } } // pr'
git commit -qam 'conflicting change'
CONFLICT="$(git rev-parse HEAD)"
git -c push.negotiate=false push -q origin "feature:refs/pull/21/head" "conflict:refs/pull/22/head"
pull() { # pull NUMBER HEAD_SHA UPDATED_DAY [DRAFT] [HEAD_REPO]
  printf '{"number":%s,"state":"open","draft":%s,"updated_at":"2026-12-0%sT00:00:00Z","base":{"ref":"main","sha":"%s"},"head":{"sha":"%s","repo":{"full_name":"%s"}},"labels":[]}' \
    "$1" "${4:-false}" "$3" "$M0" "$2" "${5:-o/r}"
}
printf '[%s,%s,%s,%s]' "$(pull 21 "$FEATURE" 4)" "$(pull 22 "$CONFLICT" 3)" "$(pull 23 "$FEATURE" 2 false someone/r)" "$(pull 24 "$FEATURE" 1 true)" >"$FAKE_GH/pulls.json"
git checkout -q --detach "$NEW_BASE"

revalidate_env() {
  common_env
  export GITHUB_EVENT_NAME=push GITHUB_REF=refs/heads/main GITHUB_EVENT_PATH="$T/push.json" GITHUB_STEP_SUMMARY="$T/revalidated.md"
  export KIT_PR_COMMENT=true KIT_COMMIT_STATUS=sf-devops-kit/validate
  : >"$GITHUB_STEP_SUMMARY"
  : >"$FAKE_GH/statuses.log"
}

# a. open-prs lists only the pull request that can be validated again.
revalidate_env
bash "$ROOT/scripts/open-prs.sh" >"$T/open-prs.log" 2>&1 || { cat "$T/open-prs.log"; exit 1; }
check "open-prs lists the pull requests to try" grep -qx 'pull-requests=\[21,22\]' "$GITHUB_OUTPUT"
check "open-prs skips the fork and the draft" grep -qx 'skipped=23,24' "$GITHUB_OUTPUT"
check "open-prs says why it skips the fork" grep -q 'Skipping pull request #23: it comes from a fork' "$T/open-prs.log"

# b. revalidate validates the clean one, skips the conflict, and reports both on the pull requests.
revalidate_env
export FAKE_RESULT="$T/ok.json" FAKE_RC=0
bash "$ROOT/scripts/revalidate.sh" >"$T/reval.log" 2>&1 || { cat "$T/reval.log"; exit 1; }
check "revalidate runs one validation" test "$(grep -c '^project deploy validate ' "$FAKE_LOG")" -eq 1
check "revalidate validates only the pull request's change" grep -q -- '--test-level RunSpecifiedTests --tests FooTest' "$FAKE_LOG"
check "revalidate outputs" grep -qx 'revalidated=21' "$GITHUB_OUTPUT"
check "revalidate skips the conflict, fork and draft" grep -qx 'skipped=23,24,22' "$GITHUB_OUTPUT"
check "pending status on the head" grep -q "^$FEATURE pending sf-devops-kit/validate Validating against main" "$FAKE_GH/statuses.log"
check "success status on the head" grep -q "^$FEATURE success sf-devops-kit/validate Validated against main ($(git rev-parse --short=7 "$NEW_BASE"))" "$FAKE_GH/statuses.log"
check "conflict gets a failing status" grep -q "^$CONFLICT failure sf-devops-kit/validate Conflicts with main" "$FAKE_GH/statuses.log"
check "the comment says why it ran" grep -q 'Validated again because main moved' "$FAKE_GH/comment-21.md"
check "the comment has the fingerprint" grep -q '"source":{"from":"[0-9a-f]\{40\}","to":"[0-9a-f]\{40\}"}' "$FAKE_GH/comment-21.md"
check "worktrees are cleaned up" test "$(git worktree list | wc -l)" -eq 1

# c. Merging it as GitHub would then quick deploys the re-validation.
echo 21 >"$FAKE_GH/merged-pr"
merge_onto "$NEW_BASE"
unset KIT_COMMIT_STATUS
deploy_auto "$T/qd-reval.log" || { cat "$T/qd-reval.log"; exit 1; }
check "the re-validation is quick deployed after the merge" grep -q '^project deploy quick --job-id 0Af000000000009AAA' "$FAKE_LOG"
git checkout -q --detach "$NEW_BASE"

# d. A failed re-validation fails the run and the status.
revalidate_env
export KIT_PULL_REQUEST=21 FAKE_RESULT="$T/fail.json" FAKE_RC=1
if bash "$ROOT/scripts/revalidate.sh" >"$T/reval2.log" 2>&1; then cat "$T/reval2.log"; echo "not ok - a failed re-validation should fail"; exit 1; fi
check "failed output" grep -qx 'failed=21' "$GITHUB_OUTPUT"
check "failed status on the head" grep -q "^$FEATURE failure sf-devops-kit/validate Validation against main" "$FAKE_GH/statuses.log"
unset KIT_PULL_REQUEST
export FAKE_RESULT="$T/ok.json" FAKE_RC=0

# e. The pull request's own run, on a merge GitHub built before main moved, finishes last:
#    it must not replace the newer result. (The event already names the new base; the merge
#    commit's parent shows what was really validated.)
cp "$FAKE_GH/comment-21.md" "$T/comment-21.before"
git checkout -q merge-ref
cat >"$T/pr21.json" <<EOF
{"pull_request":{"number":21,"base":{"ref":"main","sha":"$NEW_BASE"},"head":{"sha":"$FEATURE"}}}
EOF
revalidate_env
export GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/pr21.json"
bash "$ROOT/scripts/validate.sh" >"$T/late.log" 2>&1 || { cat "$T/late.log"; exit 1; }
check "a late run against an older base says why it stops" grep -q 'already shows a validation against a newer base' "$T/late.log"
check "a late run does not validate" test ! -s "$FAKE_LOG"
check "a late run leaves the comment" cmp -s "$FAKE_GH/comment-21.md" "$T/comment-21.before"
check "a late run sets no status" test ! -s "$FAKE_GH/statuses.log"

# f. A run against the same new base does replace it.
git checkout -q --detach "$NEW_BASE"
git merge -q --no-ff feature -m 'merge ref on the new base'
revalidate_env
export GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="$T/pr21.json"
bash "$ROOT/scripts/validate.sh" >"$T/fresh.log" 2>&1 || { cat "$T/fresh.log"; exit 1; }
check "a run against the newest base validates" grep -q '^project deploy validate ' "$FAKE_LOG"
check "a run against the newest base updates the comment" bash -c "! cmp -s '$FAKE_GH/comment-21.md' '$T/comment-21.before'"
check "the comment records what it validated" grep -q "sf-devops-kit:against {\"base\":\"$NEW_BASE\",\"head\":\"$FEATURE\"}" "$FAKE_GH/comment-21.md"
check "a run against the newest base sets the status" grep -q "^$FEATURE success sf-devops-kit/validate" "$FAKE_GH/statuses.log"
unset KIT_COMMIT_STATUS
git checkout -q --detach "$NEW_BASE"

echo "# $pass checks passed"
