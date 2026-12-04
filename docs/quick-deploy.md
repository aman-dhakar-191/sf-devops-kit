# Quick deploy

A validation that ran Apex tests can be deployed later without running the tests again.
The kit uses that so merging a pull request deploys in seconds.

## How it works

1. `command: validate` on a pull request runs `sf project deploy validate` with the tests for the change. When it passes, the pull request comment stores the job ID and a **source fingerprint** of what was validated: a hash of the source at both ends of the delta (the base commit it started from and the merge commit it ended at).
2. `command: deploy` on the push to `main` finds the merged pull request, reads that comment, takes the same fingerprint of the commit being deployed and of the base branch tip it was merged onto (its first parent), and runs `sf project deploy quick --job-id ...` only when all of these hold:
   - the comment was written by `comment-author` (default `github-actions[bot]`), so nobody can plant a job ID in a comment;
   - the validation passed and ran tests (Salesforce does not allow quick deploy otherwise);
   - both fingerprints match exactly, so the merged code is what was validated, and it was validated against the code the org already has;
   - it is less than 10 days old.
3. Otherwise it deploys the delta with smart tests, and says why in the log and in the deploy comment. If the quick deploy itself fails, it does the same.

### What the fingerprint covers

The source folders (`packageDirectories` in `sfdx-project.json`, or `source-dir`), `sfdx-project.json`, `.forceignore` and `ignore-file`. Nothing else counts, so a base branch that only moved by workflow, docs or other non-Salesforce changes keeps the validation usable. Any change to those files does not: for example, if someone merges Apex to `main` after your pull request was validated, your merge deploys the delta instead of a package built without their change.

This also covers a case that commit SHAs miss: GitHub can validate a pull request's merge commit built on an older base than the one the event reports. The fingerprint is taken from the code that was actually checked out and validated, so that validation is never reused for different code.

To keep validations current when the base branch moves, so merges still quick deploy, see
[Re-validate open pull requests](revalidate.md).

### When it can't be used

- **Validations from an older kit** (comments without a fingerprint) are never quick deployed. The merge deploys the delta; validate again to quick deploy.
- **`quick-deploy-fallback: false`** makes the deploy fail instead of deploying the delta when a validation exists but can't be used (stale, too old or missing a fingerprint) or the quick deploy fails. Nothing is deployed; validate again, or run deploy with `validation-id: none`. A pull request with no validation to quick deploy (no comment, or no Apex tests) still deploys the delta.

## Requirements

- Validate and deploy must log in to the **same org**.
- Both jobs need `pull-requests: write` (deploy reads the comment and posts its own result).
- Check out with `fetch-depth: 0`.
- Works with merge commits and squash merges. Rebase merges create several commits, so they deploy the delta.

You can also pass a job ID yourself: `validation-id: 0Af...`. That ID is trusted as given, with no fingerprint check. Use `validation-id: none` to always deploy the delta.
