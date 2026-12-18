# SF DevOps Kit

GitHub Actions for Salesforce CI/CD. Validate pull requests by deploying only what changed,
run only the Apex tests that matter, get the results as a pull request comment, and quick
deploy on merge without running the tests twice. Scan the changed code, test changed
Lightning web components, and tell the team in Slack or Teams.

| | |
|---|---|
| **Delta deploys** | Only the metadata the pull request changes is validated and deployed, and deleted files become destructive changes ([sfdx-git-delta](https://github.com/scolladon/sfdx-git-delta)). |
| **Smart test selection** | Runs the tests for the changed Apex with `RunSpecifiedTests`, and falls back to `RunLocalTests` when it can't tell. [How](docs/smart-tests.md) |
| **Pull request comment** | One comment per pull request, updated on each run, with status, component errors, test failures and coverage of the changed classes. |
| **Quick deploy** | On merge, deploys the pull request's validation by job ID only when the merged source is exactly what was validated, and otherwise deploys the delta. [How](docs/quick-deploy.md) |
| **Pinned, cached CLI** | Exact Salesforce CLI and plugin versions, cached between runs, so a CLI release can't break the pipeline. |
| **Auth URL or JWT** | Log in with an SFDX auth URL or a connected app certificate. [How](docs/authentication.md) |
| **Annotations and deploy plan** | Errors, test failures and findings on the lines of the diff; the comment opens with what will be added, changed and deleted. [How](docs/pr-checks.md) |
| **Coverage gate and deletion guard** | Optional: fail a pull request when a changed class is under the coverage threshold, or when it deletes metadata without an `allow-deletions` label. [How](docs/pr-checks.md) |
| **Code scan** | Salesforce Code Analyzer on the changed files, failing only on new findings above a severity. [How](docs/scan.md) |
| **Apex and LWC tests** | Run Apex tests without a deploy (nightly, JUnit output), and the Jest tests of changed components with no org. [Apex](docs/apex-test.md) · [LWC](docs/lwc-test.md) |
| **Notifications** | Post results to Slack or Microsoft Teams. [How](docs/notify.md) |
| **Re-validate when the base moves** | Optional: when `main` moves, validate open pull requests again against it and update their comment and required status. [How](docs/revalidate.md) |

## Quick start

Add an `SFDX_AUTH_URL` secret ([how](docs/authentication.md)), then add two workflows to your
Salesforce project.

**`.github/workflows/validate-pull-request.yml`**

```yaml
name: Validate pull request
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
  pull-requests: write
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: validate
          auth-url: ${{ secrets.SFDX_AUTH_URL }}
```

**`.github/workflows/deploy-on-merge.yml`**

```yaml
name: Deploy on merge
on:
  push:
    branches: [main]
permissions:
  contents: read
  pull-requests: write
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: deploy
          auth-url: ${{ secrets.SFDX_AUTH_URL }}
```

More in [`examples/`](examples), including [all the pull request checks](examples/pull-request-checks.yml)
and [nightly Apex tests](examples/nightly-apex-tests.yml).

## Commands

The root action runs one command, picked with `command`. Each command is also its own action,
if you prefer that style.

| Command | Same as | What it does |
|---|---|---|
| `validate` | `aman-dhakar-191/sf-devops-kit/validate@v1` | Check-only deploy of the delta with smart tests; comments the result; records the job ID for quick deploy. |
| `deploy` | `aman-dhakar-191/sf-devops-kit/deploy@v1` | Quick deploys the merged pull request's validation, or deploys the delta with smart tests. Supports `dry-run`. |
| `scan` | `aman-dhakar-191/sf-devops-kit/scan@v1` | Code Analyzer on the changed code; fails on new findings at or above a severity. No org needed. |
| `apex-test` | `aman-dhakar-191/sf-devops-kit/apex-test@v1` | Runs Apex tests in an org without deploying; JUnit output. |
| `lwc-test` | `aman-dhakar-191/sf-devops-kit/lwc-test@v1` | Runs the Jest tests of the changed Lightning web components. No org needed. |
| `notify` | `aman-dhakar-191/sf-devops-kit/notify@v1` | Posts a result to Slack and/or Teams webhooks. |
| `open-prs` | `aman-dhakar-191/sf-devops-kit/open-prs@v1` | Lists the open pull requests into a branch to validate again, for a matrix. No org needed. |
| `revalidate` | `aman-dhakar-191/sf-devops-kit/revalidate@v1` | Validates open pull requests again on a fresh merge with the moved base branch. [How](docs/revalidate.md) |
| `setup` | `aman-dhakar-191/sf-devops-kit/setup@v1` | Installs the pinned, cached CLI and logs in, for your own `sf` steps. |

All inputs and outputs: [docs/inputs.md](docs/inputs.md). The ones you are most likely to set:

| Input | Default | |
|---|---|---|
| `test-level` | `smart` | Or any Salesforce test level, e.g. `RunLocalTests`. |
| `tests` | | Extra tests to always run, or the list for `RunSpecifiedTests`. |
| `destructive-changes` | `post` | `pre`, `post` or `none` for deleted metadata. |
| `delta` | `true` | `false` deploys everything in the package directories. |
| `validation-id` | `auto` | For deploy: `auto`, a job ID, or `none`. |
| `coverage-gate` | `false` | For validate: fail when a changed class is under `coverage-threshold`. |
| `deletion-guard` | `false` | For validate: fail on deletions until the pull request has the `allow-deletions` label. |
| `scan-severity-threshold` | `2` | For scan: fail on findings at this severity or worse (1 Critical ... 5 Info, or `none`). |
| `sf-cli-version` | `2.160.6` | Pinned CLI version. |

Useful outputs: `job-id`, `status`, `deploy-type`, `test-level`, `tests-run`, `tests-failed`,
`coverage`, `quick-deployable`, `below-coverage`, `deletions-blocked`, `violations`,
`junit-file`.

## No pipeline? `sf noctan` (preview)

For teams that work in local git with the Salesforce CLI and have no shared repository or
pipeline, [`packages/plugin`](packages/plugin) is an sf CLI plugin that checks the org for a
teammate's changes before you deploy over them, checks for missing pieces, deploys only what
changed since your last deploy to that org, and keeps a team activity log.
[`packages/vscode`](packages/vscode) is the same thing as a VS Code extension, on the same core.
Neither is on npm or the Marketplace yet. Install them from the files on a `noctan-v*`
[release](https://github.com/aman-dhakar-191/sf-devops-kit/releases):

```sh
sf plugins install https://github.com/aman-dhakar-191/sf-devops-kit/releases/download/noctan-v0.1.0/noctan-sf-plugin-0.1.0.tgz
code --install-extension noctan-vscode-0.1.0.vsix   # or Extensions > ... > Install from VSIX
```

## Requirements

- `actions/checkout` with `fetch-depth: 0`, so the delta can see the base commit.
- An `sfdx-project.json` with `packageDirectories` (or set `source-dir`).
- Node.js 18 or later and bash on the runner. GitHub-hosted Ubuntu runners have both.
- `pull-requests: write` permission for the comment and for quick deploy.

## Moving from jawills/sf-deploy

| sf-deploy | sf-devops-kit |
|---|---|
| `SFDX_AUTH_URL` | `auth-url` |
| `DRY_RUN: true` | `command: validate` (or `command: deploy` with `dry-run: true`) |
| `TEST_LEVEL` | `test-level` (default `smart`) |
| `MANIFEST_PATH` | not needed: the manifest comes from the delta (`delta: false` for a full deploy) |
| `POST_DESTRUCTIVE_CHANGES` | not needed: deletions are found from git (`destructive-changes`) |
| `DEPLOYMENT_ID` | `validation-id` (found automatically on merge) |

Thanks to [jawills/sf-deploy](https://github.com/jawills/sf-deploy) for the idea.

## Development

```sh
npm test            # unit tests, plus an end-to-end run when the sf CLI with sfdx-git-delta is installed
npm run generate    # rebuild the action.yml files and docs/inputs.md after changing inputs
```

```sh
npm install && npm run build && npm run test:packages   # the core package, the sf noctan plugin and the VS Code extension
bash tools/package-noctan.sh                            # builds dist/noctan/*.tgz and *.vsix to install from file
```

The `action.yml` files are generated from one list in `tools/generate-actions.js`.
The logic lives in `scripts/` (bash for the steps, Node.js with no dependencies for parsing,
test selection and the GitHub API). Releases are made by the **Release** workflow (Actions > Release > Run workflow, pick
patch, minor or major); see [docs/releasing.md](docs/releasing.md).
