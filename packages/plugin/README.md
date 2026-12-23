# sf noctan

Stops Salesforce deploys from overwriting a teammate's changes.

An `sf` CLI plugin for small teams that work in local git with the Salesforce CLI, and have no
shared repository or pipeline. Before each deploy it checks the org for changes someone else
made, checks that the pieces your code uses are there, deploys only what changed since your
last deploy to that org, and keeps a log of every deploy.

> Status: v0.2.1 preview. Not on npm: install it from the file on a GitHub release (below).

## What it checks

| Check | What it does | Default |
|---|---|---|
| **Overwrite guard** | For every component in the deploy, compares the org's last-modified date and user with the copy you last synced. Reads Setup Audit Trail as a second signal. When something moved, it retrieves the org's copy and compares the contents with yours, so only real differences are reported. | blocks |
| **Missing pieces** | Reads Apex (SOQL, field references, classes), LWC imports and child components, flows, layouts and permission sets, and reports what they use that is in your repo but not in the org. Also warns when you delete something the org still uses. | warns (blocks in production) |
| **Delta** | Deploys what changed since the last successful deploy to *that* org, worked out with [sfdx-git-delta](https://github.com/scolladon/sfdx-git-delta). Before the first one, it starts from your baseline and adds whatever the baseline didn't find in the org. Deleted files become destructive changes. | |
| **Tests** | Picks the Apex tests for the changed classes (same rules as the GitHub Action), and falls back to `RunLocalTests`. Production always runs at least local tests. Sandbox, scratch, Developer Edition and trial orgs aren't production unless listed in `production-orgs`. | smart |
| **Activity log** | Every command, plus changes seen in the org that were made outside the tool, in `.sf-devops-kit/activity.jsonl`. Each line holds a hash of the one before, so an edited or removed line is reported. Commit the file to share it with the team. | |

## Commands

```
sf noctan init      -o uat [-o qa] [--production-org prod]
sf noctan check     -o uat [--from <commit>] [--json]
sf noctan deploy    -o uat [--validate] [--dry-run] [--allow-overwrite Type:Name] [--include-missing]
sf noctan retrieve  -o uat -m ApexTrigger:AccountTrigger
sf noctan baseline  -o uat [-m Type:Name]
sf noctan log       [--org uat] [--since 7d] [--org-history]
sf noctan backup    -o uat [-m ApexClass:* ...] [--save] [--snapshot-only] [--keep 30]
sf noctan update    [--check]
```

`-o` falls back to `default-org` in `.sf-devops-kit.yml`, then to your `sf` target org.

Exit codes: `0` clean, `1` a check blocked or the deploy failed, `2` the tool could not run
(no git, no project, cannot connect).

### A blocked deploy

```
$ sf noctan check -o uat
Delta 4c03dc3..2be34ec: 3 to deploy, 0 to delete

✗ Overwrite: AccountTrigger (ApexTrigger)
    changed in uat by Ravi Kumar at 2026-12-17 14:05Z, after your last sync at 2026-12-17 11:30Z
    run `sf noctan retrieve -m ApexTrigger:AccountTrigger` and merge, or pass --allow-overwrite ApexTrigger:AccountTrigger

! Missing piece: Account.Region__c (CustomField)
    used by force-app/main/default/classes/AccountService.cls line 42, in your repo but not in uat
    add it with --include-missing

1 blocking, 1 warning. Nothing deployed.
```

Retrieve the org's copy, merge it in git, commit, and deploy again.

### Backups

`sf noctan backup` keeps a dated copy of the org's version of what you chose (`Type:Name` or
`Type:*`, saved with `--save`) and updates your source where that can't lose your work: a file
is replaced only when it still has the text it had the last time it matched the org. Files you
changed or deleted are listed and left alone.

### Updating

`sf noctan update` installs the newest `noctan-v*` release, and updates the VS Code extension
too when VS Code already has it and the `code` command works.

## Config: `.sf-devops-kit.yml`

```yaml
default-org: uat
production-orgs: [prod]
test-level: smart          # smart, relevant, NoTestRun, RunSpecifiedTests, RunLocalTests, RunAllTestsInOrg
overwrite-guard: block     # block, warn, off
missing-pieces: warn       # block, warn, off
skip-types: [Profile]
```

Other keys: `test-fallback`, `tests`, `audit-trail`, `uncommitted` (block or include),
`destructive-changes` (post, pre or none), `wait`, `api-version`, `ignore-file`, `tag`.

## Files it keeps

| Path | Commit it? | What |
|---|---|---|
| `.sf-devops-kit.yml` | yes | Settings. |
| `.sf-devops-kit/activity.jsonl` | yes | The team's log. |
| `.sf-devops-kit/baseline/<orgId>.json` | no | What you last saw in each org. |
| `.sf-devops-kit/backup.json` | yes | What to back up. |
| `.sf-devops-kit/backups/<org>/` | no | Dated copies from `sf noctan backup`. |
| `.sf-devops-kit/synced/<orgId>.json` | no | The text each file had when it last matched the org. |
| git tags `noctan/deploy/<org>/<n>` | optional | One per successful deploy. |

`sf noctan init` adds the private folders to `.gitignore`.

## Install

Needs Node 22+, git, and the Salesforce CLI.

From the newest `noctan-v*` release on the [Releases page](https://github.com/aman-dhakar-191/sf-devops-kit/releases), for example:

```
sf plugins install https://github.com/aman-dhakar-191/sf-devops-kit/releases/download/noctan-v0.2.1/noctan-sf-plugin-0.2.1.tgz
sf noctan --help
```

Or download the file and install it from disk, with its full path:
`sf plugins install file:///path/to/noctan-sf-plugin-0.2.1.tgz`.

sf asks you to confirm because the plugin isn't signed; answer `y`. The core this plugin
uses is bundled inside the file, so nothing extra is fetched for it. To remove it:
`sf plugins uninstall sf-devops-kit-plugin`.

### From this repository (for development)

```
git clone https://github.com/aman-dhakar-191/sf-devops-kit
cd sf-devops-kit && npm install && npm run build
sf plugins link packages/plugin
```
