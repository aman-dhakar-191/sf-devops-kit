# Pull request checks

The `validate` command can do more than check the deploy. These checks are added in v1.x.
Annotations and the deploy plan are on by default; the coverage gate and the deletion guard
are off until you turn them on, so existing workflows keep working as before.

## Annotations (on by default)

Component errors, Apex test failures, Code Analyzer findings and Jest failures appear on the
lines of the pull request diff, as well as in the comment. Salesforce reports a component error
with the file and line; a test failure is placed from its stack trace. Set `annotations: false`
to turn them off. GitHub shows at most 10 error and 10 warning annotations per step.

## Deploy plan (on by default)

The pull request comment opens with what the deploy would do, per metadata type:

| Type | New | Changed | Deleted |
|---|---|---|---|
| ApexClass | 1 | 2 | |
| CustomField | | 1 | |
| StaticResource | | | 1 |

"New" means the component's files are all new in this change. A file moved to another folder
counts as new. The full list is under **Components to deploy**, and deletions are listed
separately. This replaces the plain "Changed metadata" list from v1.

## Coverage gate (`coverage-gate: true`)

Salesforce checks coverage per class only for production deploys with `RunSpecifiedTests`, and
only after you deploy. The gate fails the validation when any changed Apex class or trigger
(test classes aside) is under `coverage-threshold` (default 75). The comment lists the classes
under the threshold, and the `below-coverage` output names them.

A changed class that no test ran for counts as 0%. When no tests ran at all (for example
`test-level: NoTestRun`), every changed class fails the gate.

```yaml
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: validate
          auth-url: ${{ secrets.SFDX_AUTH_URL }}
          coverage-gate: true
          coverage-threshold: 80
```

## Deletion guard (`deletion-guard: true`)

Deleting metadata is easy to miss in a review. With the guard on, a pull request that deletes
anything fails until it has the `allow-deletions` label (change it with `allow-deletions-label`).
The validation still runs, so the comment shows exactly what would be deleted.

Adding a label does not start a new run unless the workflow listens for it, so add the label
events:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]
```

The label is read through the GitHub API (so a re-run sees a label added since), and from the
event if the API can't be reached.

## How the gate and the guard fail

Both fail the job after Salesforce has validated, and the comment says "blocked ⛔". Make the
validate job a required status check in your branch protection, so a blocked pull request
can't be merged.

A validation that passes the coverage gate is quick deployable as before. One blocked by the
deletion guard is not offered for quick deploy: approving the deletions needs a new run anyway.

## Commit status (`commit-status: <name>`)

Sets a commit status with that name on the pull request's head commit: pending while it runs,
then success or failure. Needs `permissions: statuses: write`. Use it with
[revalidate](revalidate.md), which sets the same status after the base branch moves, and make
it a required check.
