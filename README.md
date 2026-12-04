# SF DevOps Kit

GitHub Actions for Salesforce CI/CD. Validate pull requests by deploying only what changed,
run only the Apex tests that matter, get the results as a pull request comment, and quick
deploy on merge without running the tests twice.

| | |
|---|---|
| **Delta deploys** | Only the metadata the pull request changes is validated and deployed, and deleted files become destructive changes ([sfdx-git-delta](https://github.com/scolladon/sfdx-git-delta)). |
| **Smart test selection** | Runs the tests for the changed Apex with `RunSpecifiedTests`, and falls back to `RunLocalTests` when it can't tell. [How](docs/smart-tests.md) |
| **Pull request comment** | One comment per pull request, updated on each run, with status, component errors, test failures and coverage of the changed classes. |
| **Quick deploy** | On merge, deploys the pull request's validation by job ID, with safety checks, and falls back to a delta deploy. [How](docs/quick-deploy.md) |
| **Pinned, cached CLI** | Exact Salesforce CLI and plugin versions, cached between runs, so a CLI release can't break the pipeline. |
| **Auth URL or JWT** | Log in with an SFDX auth URL or a connected app certificate. [How](docs/authentication.md) |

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
      - uses: actions/checkout@v4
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
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: deploy
          auth-url: ${{ secrets.SFDX_AUTH_URL }}
```

More in [`examples/`](examples). Until the first release, use `@main` in place of `@v1`.

## Commands

The root action runs one command, picked with `command`. Each command is also its own action,
if you prefer that style.

| Command | Same as | What it does |
|---|---|---|
| `validate` | `aman-dhakar-191/sf-devops-kit/validate@v1` | Check-only deploy of the delta with smart tests; comments the result; records the job ID for quick deploy. |
| `deploy` | `aman-dhakar-191/sf-devops-kit/deploy@v1` | Quick deploys the merged pull request's validation, or deploys the delta with smart tests. Supports `dry-run`. |
| `setup` | `aman-dhakar-191/sf-devops-kit/setup@v1` | Installs the pinned, cached CLI and logs in, for your own `sf` steps. |

All inputs and outputs: [docs/inputs.md](docs/inputs.md). The ones you are most likely to set:

| Input | Default | |
|---|---|---|
| `test-level` | `smart` | Or any Salesforce test level, e.g. `RunLocalTests`. |
| `tests` | | Extra tests to always run, or the list for `RunSpecifiedTests`. |
| `destructive-changes` | `post` | `pre`, `post` or `none` for deleted metadata. |
| `delta` | `true` | `false` deploys everything in the package directories. |
| `validation-id` | `auto` | For deploy: `auto`, a job ID, or `none`. |
| `sf-cli-version` | `2.160.6` | Pinned CLI version. |

Useful outputs: `job-id`, `status`, `deploy-type`, `test-level`, `tests-run`, `tests-failed`,
`coverage`, `quick-deployable`.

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

The four `action.yml` files are generated from one list in `tools/generate-actions.js`.
The logic lives in `scripts/` (bash for the steps, Node.js with no dependencies for parsing,
test selection and the GitHub API). Releasing and Marketplace: [docs/releasing.md](docs/releasing.md).
