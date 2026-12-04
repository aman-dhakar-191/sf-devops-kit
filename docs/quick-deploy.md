# Quick deploy

A validation that ran Apex tests can be deployed later without running the tests again.
The kit uses that so merging a pull request deploys in seconds.

## How it works

1. `command: validate` on a pull request runs `sf project deploy validate` with the tests for the change. When it passes, the pull request comment stores the job ID, the pull request head commit and the base commit it was validated on.
2. `command: deploy` on the push to `main` finds the merged pull request, reads that comment, and runs `sf project deploy quick --job-id ...` when all of these hold:
   - the comment was written by `comment-author` (default `github-actions[bot]`), so nobody can plant a job ID in a comment;
   - the validation passed and ran tests (Salesforce does not allow quick deploy otherwise);
   - nothing was pushed to the pull request after it;
   - the base branch didn't move between the validation and the merge (otherwise the validated package could undo someone else's change);
   - it is less than 10 days old.
3. If any check fails, or the quick deploy itself fails, it deploys the delta with smart tests instead. Set `quick-deploy-fallback: false` to fail instead.

The reason for skipping a quick deploy is written to the log.

## Requirements

- Validate and deploy must log in to the **same org**.
- Both jobs need `pull-requests: write` (deploy reads the comment and posts its own result).
- Check out with `fetch-depth: 0`.
- Works with merge commits and squash merges. Rebase merges create several commits, so they deploy the delta.

You can also pass a job ID yourself: `validation-id: 0Af...`. Use `validation-id: none` to always deploy the delta.
