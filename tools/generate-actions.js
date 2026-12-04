#!/usr/bin/env node
'use strict';
// Generates action.yml (root, for GitHub Marketplace), one action.yml per command folder,
// and docs/inputs.md from one list of inputs, so the actions never drift apart.
//
//   node tools/generate-actions.js          write the files
//   node tools/generate-actions.js --check  exit 1 if any file is out of date
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Every command, in the order the docs list them.
const COMMANDS = ['setup', 'validate', 'deploy', 'scan', 'apex-test', 'lwc-test', 'notify', 'open-prs', 'revalidate'];
// How each command uses the shared setup step: `login` installs the CLI and logs in,
// `cli` only installs the CLI (plus the Code Analyzer plugin for scan), `none` skips it.
const SETUP = {
  setup: 'login', validate: 'login', deploy: 'login', 'apex-test': 'login', revalidate: 'login',
  scan: 'cli', 'lwc-test': 'none', notify: 'none', 'open-prs': 'none',
};
const ORG = COMMANDS.filter((c) => SETUP[c] === 'login');
const CLI = COMMANDS.filter((c) => SETUP[c] !== 'none');
const RUN = ['validate', 'deploy'];
// validate, and revalidate, which runs validate for each pull request.
const VAL = ['validate', 'revalidate'];
const TESTS = ['validate', 'deploy', 'apex-test'];
const CHANGES = ['validate', 'deploy', 'scan', 'apex-test', 'lwc-test'];
const PR = ['validate', 'deploy', 'scan', 'lwc-test', 'revalidate'];
const REVAL = ['open-prs', 'revalidate'];
const PROJECT = COMMANDS.filter((c) => !['setup', 'notify', 'open-prs'].includes(c));

// name, description, default, commands, env (env var; null: used only in YAML),
// setup (true: read by the setup step rather than the command's own step)
const I = (name, description, def, on, env, setup = false) => ({ name, description, def, on, env, setup });
const INPUTS = [
  I('auth-url', 'SFDX auth URL of the target org (`force://...`), from `sf org display --verbose`. Store it in a secret. Use this or the three JWT inputs.', '', ORG, 'KIT_AUTH_URL', true),
  I('jwt-client-id', 'Consumer key of the connected app, for JWT login.', '', ORG, 'KIT_JWT_CLIENT_ID', true),
  I('jwt-key', 'Private key (PEM text, not a path) that matches the connected app certificate, for JWT login. Store it in a secret.', '', ORG, 'KIT_JWT_KEY', true),
  I('username', 'Salesforce username to log in as, for JWT login.', '', ORG, 'KIT_USERNAME', true),
  I('instance-url', 'Login URL for JWT login. Use https://test.salesforce.com for sandboxes, or your My Domain URL.', 'https://login.salesforce.com', ORG, 'KIT_INSTANCE_URL', true),
  I('org-alias', 'Alias the logged-in org gets. Later steps in the job can use it with `sf ... --target-org`.', 'sf-devops-kit-org', ORG, 'KIT_ORG_ALIAS', true),
  I('login', 'For setup: set to false to only install the CLI.', 'true', ['setup'], 'KIT_LOGIN', true),
  I('sf-cli-version', 'Exact @salesforce/cli version to install. Pinned so a CLI release cannot break your pipeline.', '2.160.6', CLI, 'KIT_SF_VERSION', true),
  I('sgd-version', 'Exact sfdx-git-delta plugin version to install, or `none`.', '6.45.1', CLI, 'KIT_SGD_VERSION', true),
  I('code-analyzer-version', 'For scan: exact Salesforce Code Analyzer plugin version to install.', '5.16.0', ['scan'], 'KIT_CODE_ANALYZER_VERSION', true),
  I('cache', 'Cache the installed CLI and plugins between runs.', 'true', CLI, null),
  I('working-directory', 'Folder that holds sfdx-project.json, relative to the repository root.', '.', PROJECT, 'KIT_WORKING_DIRECTORY'),
  I('source-dir', 'Source folders to look at, comma separated. Defaults to the packageDirectories in sfdx-project.json.', '', PROJECT, 'KIT_SOURCE_DIR'),
  I('delta', 'Work only on what changed. Set to false to deploy everything in source-dir (validate, deploy) or run every Jest test (lwc-test).', 'true', ['validate', 'deploy', 'apex-test', 'lwc-test', 'revalidate'], 'KIT_DELTA'),
  I('delta-from', 'Commit the change starts from. `auto` uses the pull request base, or the commit before the push.', 'auto', CHANGES, 'KIT_DELTA_FROM'),
  I('delta-to', 'Commit the change ends at.', 'HEAD', CHANGES, 'KIT_DELTA_TO'),
  I('ignore-file', 'File listing paths sfdx-git-delta should ignore (same format as .forceignore).', '', ['validate', 'deploy', 'apex-test', 'revalidate'], 'KIT_IGNORE_FILE'),
  I('destructive-changes', 'What to do with deleted metadata: `post` deletes after the deploy, `pre` before it, `none` never deletes.', 'post', [...RUN, 'revalidate'], 'KIT_DESTRUCTIVE_CHANGES'),
  I('test-level', '`smart` picks the tests for the changed Apex. Or a Salesforce test level: RunSpecifiedTests, RunLocalTests, RunAllTestsInOrg, RunRelevantTests (beta, validate and deploy only), NoTestRun.', 'smart', [...TESTS, 'revalidate'], 'KIT_TEST_LEVEL'),
  I('tests', 'Test classes to run, comma separated. Required for RunSpecifiedTests; with `smart` they are added to the picked tests.', '', [...TESTS, 'revalidate'], 'KIT_TESTS'),
  I('test-fallback', 'With `smart`, what to run when a changed class has no test found: RunLocalTests, RunAllTestsInOrg, or `fail` to stop.', 'RunLocalTests', [...TESTS, 'revalidate'], 'KIT_TEST_FALLBACK'),
  I('coverage-threshold', 'Coverage percent under which a class is flagged in the report (and fails the run with coverage-gate).', '75', [...TESTS, 'revalidate'], 'KIT_COVERAGE_THRESHOLD'),
  I('coverage-gate', 'For validate: fail when a changed Apex class or trigger is under coverage-threshold.', 'false', VAL, 'KIT_COVERAGE_GATE'),
  I('deletion-guard', 'For validate: fail while the pull request deletes metadata and does not have the allow-deletions-label label.', 'false', VAL, 'KIT_DELETION_GUARD'),
  I('allow-deletions-label', 'For validate: pull request label that approves deletions when deletion-guard is on.', 'allow-deletions', VAL, 'KIT_ALLOW_DELETIONS_LABEL'),
  I('wait', 'Minutes to wait for Salesforce to finish.', '60', [...TESTS, 'revalidate'], 'KIT_WAIT'),
  I('api-version', 'Metadata API version override, such as 62.0.', '', ['validate', 'deploy', 'apex-test', 'revalidate'], 'KIT_API_VERSION'),
  I('ignore-warnings', 'Let the deploy succeed when Salesforce reports warnings.', 'false', [...RUN, 'revalidate'], 'KIT_IGNORE_WARNINGS'),
  I('validation-id', "For deploy: `auto` quick deploys the merged pull request's validation when the merged source is exactly what was validated; a job ID (0Af...) quick deploys that validation without checks; `none` always deploys the delta.", 'auto', ['deploy'], 'KIT_VALIDATION_ID'),
  I('quick-deploy-fallback', "For deploy: when the merged pull request's validation no longer matches the merged source, or the quick deploy fails, deploy the delta instead of failing.", 'true', ['deploy'], 'KIT_QUICK_DEPLOY_FALLBACK'),
  I('dry-run', 'For deploy: check the deploy and run tests, but save nothing to the org.', 'false', ['deploy'], 'KIT_DRY_RUN'),
  I('scan-scope', 'For scan: `changed-lines` reports only findings on lines the change touches, `changed-files` everything in changed files, `all` the whole source-dir.', 'changed-lines', ['scan'], 'KIT_SCAN_SCOPE'),
  I('scan-severity-threshold', 'For scan: fail on findings at this severity or worse: 1 (Critical), 2 (High), 3 (Moderate), 4 (Low), 5 (Info), or `none` to only report.', '2', ['scan'], 'KIT_SCAN_SEVERITY_THRESHOLD'),
  I('scan-rule-selector', 'For scan: Code Analyzer rule selector, comma separated, such as Recommended or pmd:Security.', 'Recommended', ['scan'], 'KIT_SCAN_RULE_SELECTOR'),
  I('scan-config', 'For scan: path to a code-analyzer.yml, relative to working-directory. One in working-directory is used automatically.', '', ['scan'], 'KIT_SCAN_CONFIG'),
  I('install-dependencies', 'For lwc-test: run `npm ci` (or `npm install`) when node_modules is missing.', 'true', ['lwc-test'], 'KIT_INSTALL_DEPENDENCIES'),
  I('annotations', 'Put errors, test failures and findings on the changed lines of the pull request diff.', 'true', [...CHANGES], 'KIT_ANNOTATIONS'),
  I('commit-status', "Name of a commit status to set on the pull request's head commit with the validation result, such as sf-devops-kit/validate. Use the same name for validate and revalidate and make it a required check, so a re-validation updates it. Needs `statuses: write`. Empty sets none.", '', VAL, 'KIT_COMMIT_STATUS'),
  I('base-branch', 'For open-prs and revalidate: the branch whose open pull requests to re-validate. Defaults to the branch that was pushed.', '', REVAL, 'KIT_BASE_BRANCH'),
  I('pull-request', 'For revalidate: the pull request number to re-validate. Empty re-validates every open pull request into base-branch, up to max-pull-requests.', '', ['revalidate'], 'KIT_PULL_REQUEST'),
  I('max-pull-requests', 'For open-prs and revalidate: the most pull requests one run re-validates, most recently updated first. Each costs one validation in the org.', '10', REVAL, 'KIT_MAX_PULL_REQUESTS'),
  I('include-drafts', 'For open-prs and revalidate: re-validate draft pull requests too.', 'false', REVAL, 'KIT_INCLUDE_DRAFTS'),
  I('pr-comment', 'Post the results as a pull request comment (updated in place on each run).', 'true', PR, 'KIT_PR_COMMENT'),
  I('comment-author', 'Login whose sf-devops-kit comments are trusted and updated. Change it only if you pass a personal token as github-token.', 'github-actions[bot]', PR, 'KIT_COMMENT_AUTHOR'),
  I('github-token', 'Token for the pull request comment and lookups.', '${{ github.token }}', [...PR, 'open-prs'], 'KIT_GITHUB_TOKEN'),
  I('slack-webhook-url', 'For notify: Slack incoming webhook URL. Store it in a secret.', '', ['notify'], 'KIT_SLACK_WEBHOOK_URL'),
  I('teams-webhook-url', 'For notify: Microsoft Teams webhook URL (a Workflows "post to a channel when a webhook request is received" URL). Store it in a secret.', '', ['notify'], 'KIT_TEAMS_WEBHOOK_URL'),
  I('notify-status', 'For notify: the result to report, such as the job status (job.status in a workflow expression) or a status output (Succeeded, Failed).', '', ['notify'], 'KIT_NOTIFY_STATUS'),
  I('notify-title', 'For notify: headline. Defaults to the workflow name and the result.', '', ['notify'], 'KIT_NOTIFY_TITLE'),
  I('notify-message', 'For notify: extra text, one fact per line as `Label: value`.', '', ['notify'], 'KIT_NOTIFY_MESSAGE'),
];

// name, description, commands, step that sets it (null: the command's own step)
const O = (name, description, on, step = null) => ({ name, description, on, step });
const OUTPUTS = [
  O('org-alias', 'Alias of the logged-in org.', ORG, 'setup'),
  O('cli-path', 'Folder that holds the sf binary.', CLI, 'setup'),
  O('job-id', 'Salesforce deploy job ID. For a validation, this is the ID to quick deploy.', RUN),
  O('status', 'Result: Succeeded, Failed, Canceled, or NoChanges.', CHANGES),
  O('deploy-type', 'What ran: validation, deploy, dry-run, quick-deploy, or none.', RUN),
  O('quick-deployable', 'true when the validation can be quick deployed.', ['validate']),
  O('pull-requests', 'For open-prs: JSON array of the pull request numbers to re-validate, for a matrix.', ['open-prs']),
  O('count', 'For open-prs: how many pull requests to re-validate.', ['open-prs']),
  O('revalidated', 'For revalidate: pull requests validated again, comma separated.', ['revalidate']),
  O('failed', 'For revalidate: pull requests whose validation failed, comma separated.', ['revalidate']),
  O('skipped', 'Pull requests left out (draft, fork, conflict, over the limit), comma separated.', REVAL),
  O('has-changes', 'true when the change has anything to deploy, delete, scan or test.', CHANGES),
  O('components-deleted', 'Number of components the change deletes.', RUN),
  O('deletions-blocked', 'true when deletion-guard stopped the run.', ['validate']),
  O('below-coverage', 'Changed Apex classes and triggers under coverage-threshold, comma separated.', ['validate']),
  O('test-level', 'Test level that was used (none means no Apex changed).', TESTS),
  O('tests', 'Comma-separated tests run with RunSpecifiedTests.', TESTS),
  O('tests-run', 'Number of tests run.', [...TESTS, 'lwc-test']),
  O('tests-failed', 'Number of tests that failed.', [...TESTS, 'lwc-test']),
  O('coverage', 'Code coverage percent of the changed Apex (apex-test: of the test run).', TESTS),
  O('components-deployed', 'Number of components deployed.', RUN),
  O('component-errors', 'Number of component errors.', RUN),
  O('violations', 'Number of Code Analyzer findings in scan-scope.', ['scan']),
  O('blocking-violations', 'Number of findings at or above scan-severity-threshold.', ['scan']),
  O('junit-file', 'Path of a JUnit XML file with the test results, for test reporters.', ['apex-test', 'lwc-test']),
];

const META = {
  root: ['SF DevOps Kit', 'Salesforce CI/CD: delta validate and deploy, smart Apex tests, code scan, LWC tests, PR comments and quick deploy.'],
  setup: ['SF DevOps Kit - Setup', 'Install a pinned, cached Salesforce CLI with sfdx-git-delta and log in with an auth URL or JWT.'],
  validate: ['SF DevOps Kit - Validate', 'Validate only what a pull request changed, run the right Apex tests and comment the results on the pull request.'],
  deploy: ['SF DevOps Kit - Deploy', "Quick deploy the merged pull request's validation, or deploy the delta with smart test selection."],
  scan: ['SF DevOps Kit - Scan', 'Run Salesforce Code Analyzer on the lines a pull request changes and fail on new findings above a severity.'],
  'apex-test': ['SF DevOps Kit - Apex Test', 'Run Apex tests in an org without deploying, with coverage and a JUnit report.'],
  'lwc-test': ['SF DevOps Kit - LWC Test', 'Run Jest tests for the Lightning web components a pull request changes. Needs no org.'],
  notify: ['SF DevOps Kit - Notify', 'Post a result to Slack or Microsoft Teams.'],
  'open-prs': ['SF DevOps Kit - Open PRs', 'List the open pull requests into a branch that need validating again after it moved. Needs no org.'],
  revalidate: ['SF DevOps Kit - Revalidate', 'Validate open pull requests again against their base branch after it moves, so their checks and quick deploy stay current.'],
};

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const HEADER = '# Generated by tools/generate-actions.js. Edit the list there, then run `npm run generate`.';
const stepId = (c) => c.replace(/-/g, '_');
const title = (c) => c.split('-').map((w) => (w === 'prs' ? 'PRs' : w[0].toUpperCase() + w.slice(1))).join(' ');

function actionYml(kind) {
  const root = kind === 'root';
  const cmds = root ? COMMANDS : [kind];
  const scripts = root ? '${{ github.action_path }}/scripts' : '${{ github.action_path }}/../scripts';
  const L = [HEADER, `name: ${q(META[kind][0])}`, `description: ${q(META[kind][1])}`, "author: 'aman-dhakar-191'"];
  if (root) L.push('branding:', "  icon: 'upload-cloud'", "  color: 'blue'");
  L.push('inputs:');
  if (root) L.push('  command:', `    description: ${q(`What to run: ${COMMANDS.join(', ')}.`)}`, '    required: true');
  for (const i of INPUTS) {
    if (!i.on.some((c) => cmds.includes(c))) continue;
    L.push(`  ${i.name}:`, `    description: ${q(i.description)}`, '    required: false', `    default: ${q(i.def)}`);
  }
  L.push('outputs:');
  for (const o of OUTPUTS) {
    const on = o.on.filter((c) => cmds.includes(c));
    if (!on.length) continue;
    let value;
    if (o.step) value = `\${{ steps.${o.step}.outputs.${o.name} }}`;
    else value = `\${{ ${on.map((c) => `steps.${stepId(c)}.outputs.${o.name}`).join(' || ')} }}`;
    L.push(`  ${o.name}:`, `    description: ${q(o.description)}`, `    value: ${value}`);
  }
  L.push('runs:', '  using: composite', '  steps:');
  if (root) {
    L.push(
      '    - name: Check command',
      '      shell: bash',
      '      env:',
      '        KIT_COMMAND: ${{ inputs.command }}',
      '      run: |',
      '        case "$KIT_COMMAND" in',
      `          ${COMMANDS.join(' | ')}) ;;`,
      `          *) echo "::error title=sf-devops-kit::command must be one of ${COMMANDS.join(', ')} (got '$KIT_COMMAND')"; exit 1 ;;`,
      '        esac',
    );
  }

  const mode = root ? 'mixed' : SETUP[kind];
  if (mode !== 'none') {
    const noSetup = COMMANDS.filter((c) => SETUP[c] === 'none');
    const runsSetup = root ? noSetup.map((c) => `inputs.command != '${c}'`).join(' && ') : '';
    const ifCache = ["inputs.cache == 'true'", runsSetup].filter(Boolean).join(' && ');
    // Scan adds the Code Analyzer plugin, so it gets its own cache entry.
    let ca = '';
    if (root) ca = "${{ inputs.command == 'scan' && format('-ca-{0}', inputs.code-analyzer-version) || '' }}";
    else if (kind === 'scan') ca = '-ca-${{ inputs.code-analyzer-version }}';
    const cacheDir = `~/.sf-devops-kit/sf-\${{ inputs.sf-cli-version }}-sgd-\${{ inputs.sgd-version }}${ca}`;
    const cacheKey = `sf-devops-kit-\${{ runner.os }}-\${{ runner.arch }}-sf-\${{ inputs.sf-cli-version }}-sgd-\${{ inputs.sgd-version }}${ca}`;
    L.push(
      '    - name: Restore cached Salesforce CLI',
      '      id: cache',
      `      if: ${ifCache}`,
      '      uses: actions/cache/restore@v6',
      '      with:',
      `        path: ${cacheDir}`,
      `        key: ${cacheKey}`,
      '    - name: Set up Salesforce CLI and log in',
      '      id: setup',
    );
    if (root) L.push(`      if: ${runsSetup}`);
    L.push('      shell: bash', '      env:');
    for (const i of INPUTS) {
      if (!i.env || !i.setup) continue;
      if (i.name === 'login') {
        if (root) L.push("        KIT_LOGIN: ${{ inputs.command != 'scan' && (inputs.command != 'setup' || inputs.login) }}");
        else if (kind === 'setup') L.push(`        ${i.env}: \${{ inputs.${i.name} }}`);
        else if (mode === 'cli') L.push(`        ${i.env}: 'false'`);
        continue;
      }
      if (i.name === 'code-analyzer-version') {
        if (root) L.push("        KIT_CODE_ANALYZER_VERSION: ${{ inputs.command == 'scan' && inputs.code-analyzer-version || 'none' }}");
        else if (kind === 'scan') L.push(`        ${i.env}: \${{ inputs.${i.name} }}`);
        continue;
      }
      if (!i.on.some((c) => cmds.includes(c))) continue;
      L.push(`        ${i.env}: \${{ inputs.${i.name} }}`);
    }
    L.push(
      `      run: bash "${scripts}/setup.sh"`,
      '    - name: Save Salesforce CLI to cache',
      `      if: ${ifCache} && steps.cache.outputs.cache-hit != 'true'`,
      '      uses: actions/cache/save@v6',
      '      continue-on-error: true',
      '      with:',
      `        path: ${cacheDir}`,
      `        key: ${cacheKey}`,
    );
  }
  for (const c of COMMANDS) {
    if (c === 'setup' || !cmds.includes(c)) continue;
    L.push(`    - name: ${title(c)}`, `      id: ${stepId(c)}`);
    if (root) L.push(`      if: inputs.command == '${c}'`);
    L.push('      shell: bash', '      env:');
    for (const i of INPUTS) {
      if (i.env && !i.setup && i.on.includes(c)) L.push(`        ${i.env}: \${{ inputs.${i.name} }}`);
    }
    L.push(`      run: bash "${scripts}/${c}.sh"`);
  }
  return L.join('\n') + '\n';
}

function inputsDoc() {
  const md = (s) => String(s).replace(/\|/g, '\\|');
  const L = ['<!-- Generated by tools/generate-actions.js; edit the list there. -->', '# Inputs and outputs', ''];
  L.push('The root action takes every input plus `command`. Each folder action takes the inputs listed for it.', '');
  L.push('## Inputs', '', '| Input | Default | Used by | Description |', '|---|---|---|---|');
  L.push(`| \`command\` | (required) | root action | What to run: ${COMMANDS.map((c) => `\`${c}\``).join(', ')}. |`);
  for (const i of INPUTS) {
    L.push(`| \`${i.name}\` | ${i.def === '' ? '' : `\`${md(i.def)}\``} | ${i.on.join(', ')} | ${md(i.description)} |`);
  }
  L.push('', '## Outputs', '', '| Output | Set by | Description |', '|---|---|---|');
  for (const o of OUTPUTS) L.push(`| \`${o.name}\` | ${o.on.join(', ')} | ${md(o.description)} |`);
  return L.join('\n') + '\n';
}

// GitHub evaluates ${{ }} anywhere in action.yml, descriptions included, and refuses to load
// an action whose description has one. Stop the generator before it writes such a file.
function checkDescriptions() {
  const bad = [...INPUTS, ...OUTPUTS, ...Object.values(META).map(([name, description]) => ({ name, description }))]
    .filter((x) => String(x.description).includes('${{'))
    .map((x) => x.name);
  if (bad.length) throw new Error(`Descriptions must not contain \${{ (GitHub would refuse the action): ${bad.join(', ')}`);
}

function files() {
  checkDescriptions();
  const out = { 'action.yml': actionYml('root') };
  for (const c of COMMANDS) out[`${c}/action.yml`] = actionYml(c);
  out['docs/inputs.md'] = inputsDoc();
  return out;
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const [rel, content] of Object.entries(files())) {
    const full = path.join(ROOT, rel);
    const current = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
    if (current === content) continue;
    if (check) {
      console.error(`${rel} is out of date; run npm run generate`);
      stale++;
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      console.log(`wrote ${rel}`);
    }
  }
  process.exit(stale ? 1 : 0);
}

module.exports = { files, INPUTS, OUTPUTS, COMMANDS };
