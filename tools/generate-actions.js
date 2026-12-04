#!/usr/bin/env node
'use strict';
// Generates action.yml (root, for GitHub Marketplace), setup/, validate/ and deploy/ action.yml,
// and docs/inputs.md from one list of inputs, so the four actions never drift apart.
//
//   node tools/generate-actions.js          write the files
//   node tools/generate-actions.js --check  exit 1 if any file is out of date
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ALL = ['setup', 'validate', 'deploy'];
const RUN = ['validate', 'deploy'];

// [name, description, default, commands, env var (null: used only in YAML)]
const INPUTS = [
  ['auth-url', 'SFDX auth URL of the target org (`force://...`), from `sf org display --verbose`. Store it in a secret. Use this or the three JWT inputs.', '', ALL, 'KIT_AUTH_URL'],
  ['jwt-client-id', 'Consumer key of the connected app, for JWT login.', '', ALL, 'KIT_JWT_CLIENT_ID'],
  ['jwt-key', 'Private key (PEM text, not a path) that matches the connected app certificate, for JWT login. Store it in a secret.', '', ALL, 'KIT_JWT_KEY'],
  ['username', 'Salesforce username to log in as, for JWT login.', '', ALL, 'KIT_USERNAME'],
  ['instance-url', 'Login URL for JWT login. Use https://test.salesforce.com for sandboxes, or your My Domain URL.', 'https://login.salesforce.com', ALL, 'KIT_INSTANCE_URL'],
  ['org-alias', 'Alias the logged-in org gets. Later steps in the job can use it with `sf ... --target-org`.', 'sf-devops-kit-org', ALL, 'KIT_ORG_ALIAS'],
  ['login', 'For setup: set to false to only install the CLI.', 'true', ['setup'], 'KIT_LOGIN'],
  ['sf-cli-version', 'Exact @salesforce/cli version to install. Pinned so a CLI release cannot break your pipeline.', '2.160.6', ALL, 'KIT_SF_VERSION'],
  ['sgd-version', 'Exact sfdx-git-delta plugin version to install, or `none`.', '6.45.1', ALL, 'KIT_SGD_VERSION'],
  ['cache', 'Cache the installed CLI and plugin between runs.', 'true', ALL, null],
  ['working-directory', 'Folder that holds sfdx-project.json, relative to the repository root.', '.', RUN, 'KIT_WORKING_DIRECTORY'],
  ['source-dir', 'Source folders to look at, comma separated. Defaults to the packageDirectories in sfdx-project.json.', '', RUN, 'KIT_SOURCE_DIR'],
  ['delta', 'Deploy only what changed (sfdx-git-delta). Set to false to deploy everything in source-dir.', 'true', RUN, 'KIT_DELTA'],
  ['delta-from', 'Commit the delta starts from. `auto` uses the pull request base, or the commit before the push.', 'auto', RUN, 'KIT_DELTA_FROM'],
  ['delta-to', 'Commit the delta ends at.', 'HEAD', RUN, 'KIT_DELTA_TO'],
  ['ignore-file', 'File listing paths sfdx-git-delta should ignore (same format as .forceignore).', '', RUN, 'KIT_IGNORE_FILE'],
  ['destructive-changes', 'What to do with deleted metadata: `post` deletes after the deploy, `pre` before it, `none` never deletes.', 'post', RUN, 'KIT_DESTRUCTIVE_CHANGES'],
  ['test-level', '`smart` picks the tests for the changed Apex. Or a Salesforce test level: RunSpecifiedTests, RunLocalTests, RunAllTestsInOrg, RunRelevantTests, NoTestRun.', 'smart', RUN, 'KIT_TEST_LEVEL'],
  ['tests', 'Test classes to run, comma separated. Required for RunSpecifiedTests; with `smart` they are added to the picked tests.', '', RUN, 'KIT_TESTS'],
  ['test-fallback', 'With `smart`, what to run when a changed class has no test found: RunLocalTests, RunAllTestsInOrg, or `fail` to stop.', 'RunLocalTests', RUN, 'KIT_TEST_FALLBACK'],
  ['coverage-threshold', 'Coverage percent under which a class is flagged in the report.', '75', RUN, 'KIT_COVERAGE_THRESHOLD'],
  ['wait', 'Minutes to wait for Salesforce to finish.', '60', RUN, 'KIT_WAIT'],
  ['api-version', 'Metadata API version override, such as 62.0.', '', RUN, 'KIT_API_VERSION'],
  ['ignore-warnings', 'Let the deploy succeed when Salesforce reports warnings.', 'false', RUN, 'KIT_IGNORE_WARNINGS'],
  ['validation-id', "For deploy: `auto` quick deploys the merged pull request's validation when it is still valid; a job ID (0Af...) quick deploys that validation; `none` always deploys the delta.", 'auto', ['deploy'], 'KIT_VALIDATION_ID'],
  ['quick-deploy-fallback', 'For deploy: when a quick deploy fails, deploy the delta instead of failing.', 'true', ['deploy'], 'KIT_QUICK_DEPLOY_FALLBACK'],
  ['dry-run', 'For deploy: check the deploy and run tests, but save nothing to the org.', 'false', ['deploy'], 'KIT_DRY_RUN'],
  ['pr-comment', 'Post the results as a pull request comment (updated in place on each run).', 'true', RUN, 'KIT_PR_COMMENT'],
  ['comment-author', 'Login whose sf-devops-kit comments are trusted and updated. Change it only if you pass a personal token as github-token.', 'github-actions[bot]', RUN, 'KIT_COMMENT_AUTHOR'],
  ['github-token', 'Token for the pull request comment and lookups.', '${{ github.token }}', RUN, 'KIT_GITHUB_TOKEN'],
];

// [name, description, commands, step that sets it (null: the command's own step)]
const OUTPUTS = [
  ['org-alias', 'Alias of the logged-in org.', ALL, 'setup'],
  ['cli-path', 'Folder that holds the sf binary.', ALL, 'setup'],
  ['job-id', 'Salesforce deploy job ID. For a validation, this is the ID to quick deploy.', RUN, null],
  ['status', 'Salesforce status: Succeeded, Failed, Canceled, or NoChanges.', RUN, null],
  ['deploy-type', 'What ran: validation, deploy, dry-run, quick-deploy, or none.', RUN, null],
  ['quick-deployable', 'true when the validation can be quick deployed.', ['validate'], null],
  ['has-changes', 'true when the delta has anything to deploy or delete.', RUN, null],
  ['test-level', 'Test level that was used (none means no Apex changed).', RUN, null],
  ['tests', 'Comma-separated tests run with RunSpecifiedTests.', RUN, null],
  ['tests-run', 'Number of Apex tests run.', RUN, null],
  ['tests-failed', 'Number of Apex tests that failed.', RUN, null],
  ['coverage', 'Code coverage percent of the changed Apex.', RUN, null],
  ['components-deployed', 'Number of components deployed.', RUN, null],
  ['component-errors', 'Number of component errors.', RUN, null],
];

const META = {
  root: ['SF DevOps Kit', 'Salesforce CI/CD: delta validate and deploy, smart Apex test selection, PR comments, quick deploy and a cached CLI.'],
  setup: ['SF DevOps Kit - Setup', 'Install a pinned, cached Salesforce CLI with sfdx-git-delta and log in with an auth URL or JWT.'],
  validate: ['SF DevOps Kit - Validate', 'Validate only what a pull request changed, run the right Apex tests and comment the results on the pull request.'],
  deploy: ['SF DevOps Kit - Deploy', "Quick deploy the merged pull request's validation, or deploy the delta with smart test selection."],
};

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
const HEADER = '# Generated by tools/generate-actions.js. Edit the list there, then run `npm run generate`.';

function actionYml(kind) {
  const cmds = kind === 'root' ? ALL : [kind];
  const scripts = kind === 'root' ? '${{ github.action_path }}/scripts' : '${{ github.action_path }}/../scripts';
  const L = [HEADER, `name: ${q(META[kind][0])}`, `description: ${q(META[kind][1])}`, "author: 'aman-dhakar-191'"];
  if (kind === 'root') L.push('branding:', "  icon: 'upload-cloud'", "  color: 'blue'");
  L.push('inputs:');
  if (kind === 'root') L.push('  command:', "    description: 'What to run: validate, deploy or setup.'", '    required: true');
  for (const [name, desc, def, on] of INPUTS) {
    if (!on.some((c) => cmds.includes(c))) continue;
    L.push(`  ${name}:`, `    description: ${q(desc)}`, '    required: false', `    default: ${q(def)}`);
  }
  L.push('outputs:');
  for (const [name, desc, on, step] of OUTPUTS) {
    if (!on.some((c) => cmds.includes(c))) continue;
    let value;
    if (step) value = `\${{ steps.${step}.outputs.${name} }}`;
    else if (kind === 'root') value = `\${{ steps.validate.outputs.${name} || steps.deploy.outputs.${name} }}`;
    else value = `\${{ steps.${kind}.outputs.${name} }}`;
    L.push(`  ${name}:`, `    description: ${q(desc)}`, `    value: ${value}`);
  }
  L.push('runs:', '  using: composite', '  steps:');
  if (kind === 'root') {
    L.push(
      '    - name: Check command',
      '      shell: bash',
      '      env:',
      '        KIT_COMMAND: ${{ inputs.command }}',
      '      run: |',
      '        case "$KIT_COMMAND" in',
      '          setup | validate | deploy) ;;',
      `          *) echo "::error title=sf-devops-kit::command must be setup, validate or deploy (got '$KIT_COMMAND')"; exit 1 ;;`,
      '        esac',
    );
  }
  const cacheDir = '~/.sf-devops-kit/sf-${{ inputs.sf-cli-version }}-sgd-${{ inputs.sgd-version }}';
  const cacheKey = 'sf-devops-kit-${{ runner.os }}-${{ runner.arch }}-sf-${{ inputs.sf-cli-version }}-sgd-${{ inputs.sgd-version }}';
  L.push(
    '    - name: Restore cached Salesforce CLI',
    '      id: cache',
    "      if: inputs.cache == 'true'",
    '      uses: actions/cache/restore@v4',
    '      with:',
    `        path: ${cacheDir}`,
    `        key: ${cacheKey}`,
    '    - name: Set up Salesforce CLI and log in',
    '      id: setup',
    '      shell: bash',
    '      env:',
  );
  for (const [name, , , on, env] of INPUTS) {
    if (!env || !on.includes('setup')) continue;
    if (name === 'login') {
      if (kind === 'root') L.push("        KIT_LOGIN: ${{ inputs.command != 'setup' || inputs.login }}");
      else if (kind === 'setup') L.push(`        ${env}: \${{ inputs.${name} }}`);
      continue;
    }
    L.push(`        ${env}: \${{ inputs.${name} }}`);
  }
  L.push(
    `      run: bash "${scripts}/setup.sh"`,
    '    - name: Save Salesforce CLI to cache',
    "      if: inputs.cache == 'true' && steps.cache.outputs.cache-hit != 'true'",
    '      uses: actions/cache/save@v4',
    '      continue-on-error: true',
    '      with:',
    `        path: ${cacheDir}`,
    `        key: ${cacheKey}`,
  );
  for (const c of RUN) {
    if (!cmds.includes(c)) continue;
    L.push(`    - name: ${c[0].toUpperCase()}${c.slice(1)}`, `      id: ${c}`);
    if (kind === 'root') L.push(`      if: inputs.command == '${c}'`);
    L.push('      shell: bash', '      env:');
    for (const [name, , , on, env] of INPUTS) {
      if (env && on.includes(c) && !on.includes('setup')) L.push(`        ${env}: \${{ inputs.${name} }}`);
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
  L.push('| `command` | (required) | root action | What to run: `validate`, `deploy` or `setup`. |');
  for (const [name, desc, def, on] of INPUTS) {
    L.push(`| \`${name}\` | ${def === '' ? '' : `\`${md(def)}\``} | ${on.join(', ')} | ${md(desc)} |`);
  }
  L.push('', '## Outputs', '', '| Output | Set by | Description |', '|---|---|---|');
  for (const [name, desc, on] of OUTPUTS) L.push(`| \`${name}\` | ${on.join(', ')} | ${md(desc)} |`);
  return L.join('\n') + '\n';
}

function files() {
  return {
    'action.yml': actionYml('root'),
    'setup/action.yml': actionYml('setup'),
    'validate/action.yml': actionYml('validate'),
    'deploy/action.yml': actionYml('deploy'),
    'docs/inputs.md': inputsDoc(),
  };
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

module.exports = { files, INPUTS, OUTPUTS };
