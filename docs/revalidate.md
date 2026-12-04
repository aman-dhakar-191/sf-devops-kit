# Re-validate open pull requests when the base moves

GitHub reruns a pull request's checks only when the pull request itself changes. When `main`
moves, every open pull request keeps the validation it had, which was against the old `main`.
It can show green and merge even though the code it would deploy has never been validated.
Re-running the old workflow run doesn't help, because a re-run uses the same commit as the
original run, so it validates the old merge again.

`revalidate` fixes that. It is opt-in, because it costs org time.

## How it works

On a push to the base branch, for each open pull request into it:

1. It builds a fresh merge of the pull request's head onto the pushed commit, on the runner.
   It doesn't use GitHub's `refs/pull/N/merge`, which GitHub refreshes some time after the
   base moves and can still point at the old base.
2. If the merge has conflicts, it skips the pull request and sets the commit status to failed
   ("Conflicts with main"), because there is nothing current to validate.
3. Otherwise it runs `validate` on the merge, with the same inputs as your pull request
   workflow: smart tests, coverage gate, deletion guard.
4. It updates the pull request's sf-devops-kit comment, with "Validated again because main
   moved" and the source fingerprint. Quick deploy on merge then uses this validation. The
   fresh merge has the same source as the merge GitHub makes, so the fingerprint matches.
   ([Quick deploy](quick-deploy.md))
5. With `commit-status` set, it sets that commit status on the pull request's head commit:
   pending, then success or failure.

## Set it up

1. Add `commit-status: sf-devops-kit/validate` to the validate step of your pull request
   workflow, and give it `permissions: statuses: write`. See
   [pull-request-checks.yml](../examples/pull-request-checks.yml).
2. Copy [revalidate-open-prs.yml](../examples/revalidate-open-prs.yml) and give it the same
   validate settings.
3. In branch protection for `main`, require the `sf-devops-kit/validate` status. Your pull
   request workflow and `revalidate` both set it, so it always shows the newest result.

The example has two jobs. `open-prs` lists the pull requests and needs no org. `revalidate`
then runs once per pull request in a matrix, with one concurrency group per pull request
(the same group as the pull request's own validate job), so the same pull request is never
validated twice at once.

For a simpler single job, leave `pull-request` empty: `revalidate` lists the pull requests
itself and validates them one after another.

## Which pull requests

- Open pull requests into the pushed branch (or `base-branch`), most recently updated first.
- At most `max-pull-requests` per run (default 10). The rest are skipped and named in the log.
- Drafts are skipped unless `include-drafts: true`.
- **Pull requests from forks are always skipped.** A push run has your org credentials, and
  validating would run the fork's Apex tests in your org. GitHub doesn't give fork pull
  requests secrets for the same reason.
- A pull request that gets a new commit while the run is going is skipped; its own run
  validates the new commit.

## Cost

Each re-validated pull request is one `sf project deploy validate` in the org, with its Apex
tests. That's one validation per open pull request per push to the base branch, up to
`max-pull-requests`. Keep the cap low on busy repositories, use `max-parallel` in the matrix to
limit validations at once, and remember that a newer push cancels the older run (the
`concurrency` block in the example).

## Outputs

- `open-prs`: `pull-requests` (JSON array, for a matrix), `count`, `skipped`.
- `revalidate`: `revalidated`, `failed`, `skipped` (comma separated numbers). The step fails
  when any re-validation fails.

## When results finish out of order

A pull request's own run can start on GitHub's merge commit before GitHub has rebuilt it
against the moved base, and finish after `revalidate`. So every validate comment records the
base and head it validated, and `validate` (in both kinds of run) only writes the comment and
the commit status when its result is not older than the one the pull request shows:

- A run whose base is older than the base in the pull request's comment stops before it
  validates, and logs why. It checks again before it writes, in case a newer result landed
  while it ran.
- A run for a commit the pull request has moved past stops the same way; the run for the new
  commit reports.
- The base that counts is the merge commit's first parent, which is what was really
  validated, not the base in the event.
- When the order can't be told, for example after the base branch was force-pushed, the run
  that finishes last reports.

## Limits

- Check out with `fetch-depth: 0`, so the pull request can be merged onto the base and the
  bases can be compared without asking GitHub.
