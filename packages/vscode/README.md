# noctan for VS Code

Stops Salesforce deploys from overwriting a teammate's changes, from inside VS Code.

The same checks as `sf noctan`, on the same core package: before each deploy it checks the
org for changes someone else made, checks that the pieces your code uses are there, deploys
only what changed since your last deploy to that org, and keeps a log of every deploy.

> Status: v0.2.5, preview. Not on the Marketplace. The org calls (deploy, retrieve,
> org dates, Setup Audit Trail, dependency lookup) come from the core and have only been tested
> against a fake org so far.

## What you get

| Part | What it does |
|---|---|
| **noctan sidebar: Status** | The org you're working with, your last deploy to it (where the next delta starts), the last check with each problem, components changed outside noctan, and the extension's version. |
| **noctan sidebar: Activity** | The activity log, newest first: every command, plus changes seen in the org that were made outside the tool. Click one for its details: time, user, commit, components, tests, warnings, errors and job ID, and for a backup its report. |
| **Live deploy status** | While a deploy or validation runs, the Status view and the notification show components and tests so far, what the org is doing, and each error as it is reported. |
| **Problems** | An overwrite goes on the component's file; a missing piece goes on the line that uses it. After a failed deploy, compile errors and failed tests go on their lines; a coverage shortfall shows on the class it names, or in Status when it is for the whole org. |
| **Folder watch** | When source files change on disk outside the editor and outside noctan (for example `SFDX: Retrieve Source from Org`), it offers to record those components as in step with the org, so the overwrite guard's baseline stays current. |

## Commands

| Command palette | Same as |
|---|---|
| `noctan: Set Up in This Project` | `sf noctan init` |
| `noctan: Check Before Deploy` | `sf noctan check` |
| `noctan: Deploy with Checks` | `sf noctan deploy` (asks first; offers Validate Only) |
| `noctan: Retrieve from Org` | `sf noctan retrieve` (also on files and folders in the explorer) |
| `noctan: Record What the Org Has Now (Baseline)` | `sf noctan baseline` |
| `noctan: Show Activity Log` | `sf noctan log --org` |
| `noctan: Back Up Now` | `sf noctan backup` |
| `noctan: Choose What to Back Up` | `sf noctan backup -m ... --save` |
| `noctan: Add to Backup` | on files and folders in the explorer |
| `noctan: Choose Target Org` | picks the org for this workspace |

The org comes from, in order: the one you chose with **Choose Target Org**, the
`noctan.targetOrg` setting, `default-org` in `.sf-devops-kit.yml`, then your `sf` target org.
Logins are the ones the `sf` CLI already has; the extension doesn't log in for you.

When a deploy is blocked by an overwrite, you can retrieve the org's copy and merge, or deploy
over it after a second confirmation. The activity log records that you allowed it.

## Backups

Choose what to back up (`ApexClass:*` takes every class, or pick single components), then use
**Back Up Now** or a schedule. Each run keeps a dated copy of the org's version in
`.sf-devops-kit/backups/<org>/`, the newest 30 per org, which git ignores. The choice is in
`.sf-devops-kit/backup.json`; commit it to share it.

A backup also updates your source, but a local file is replaced only when it still has the text
it had the last time it matched the org. Files you changed (committed or not), deleted, or have
unsaved in the editor are left alone, and the Status view lists them; click one to compare it
with the org's copy. If one file of a component is left, the whole component is left. Nothing is
ever deleted. The first time, a file that already differs is left, because noctan can't tell
whose change it is. Profiles, translations and single custom labels are only copied, never
written to your source, because the org returns them incomplete. `CustomObject:*` takes your own
objects, ones your project has, and standard objects with your custom fields, validation rules or
record types; name any other, such as `CustomObject:Account`, to include it.

| Trigger | Setting |
|---|---|
| Every N minutes | `noctan.backup.everyMinutes` |
| Once a day | `noctan.backup.dailyAt`, such as `18:30` |
| On opening the project | `noctan.backup.onOpen` |
| Before a deploy (copy only) | `noctan.backup.beforeDeploy` |

Set `noctan.backup.updateLocal` to `false` to only keep copies.

**Schedules run only while VS Code is open.** To back up while it is closed, install the sf
plugin and let Windows Task Scheduler run it, for example every day at 18:30:

```
schtasks /create /tn "noctan backup" /sc daily /st 18:30 /tr "cmd /c cd /d C:\path\to\project && sf noctan backup -o uat"
```

## How the folder watch decides

A file change counts as "outside noctan" when it is in a source folder, it wasn't an editor
save, noctan didn't write it, git didn't write it (HEAD didn't move), and the file now differs
from HEAD. Recording only tells the guard you have the org's copy, so record a change only when
it really came from that org. Turn the watch off with `"noctan.watch.outsideChanges": "off"`.

## Settings

| Setting | Default | |
|---|---|---|
| `noctan.targetOrg` | empty | Org alias or username. |
| `noctan.confirmDeploy` | `true` | Ask before each deploy, after the checks pass. |
| `noctan.watch.outsideChanges` | `ask` | `ask` or `off`. |
| `noctan.watch.quietMs` | `1500` | How long the folder must be quiet before a batch is looked at. |

## Install

Needs VS Code 1.101 or later. The extension isn't on the Marketplace: get
`noctan-vscode-<version>.vsix` from the newest `noctan-v*` release on the
[Releases page](https://github.com/aman-dhakar-191/sf-devops-kit/releases), then in VS Code open **Extensions**, the **...** menu,
**Install from VSIX...** and pick the file. From a terminal:

```
code --install-extension noctan-vscode-0.2.5.vsix
```

Everything the extension needs is inside the file. It doesn't need the sf plugin, but it
uses the orgs you have logged in to with the Salesforce CLI.

## Develop

From the repository root:

```
npm install
npm run build
npm test --workspace packages/vscode
```

To try it, open `packages/vscode` in VS Code and press F5. That opens a second window with
the extension loaded; open a Salesforce DX project there.

VS Code loads extensions with `require()`, so `extension.cjs` is a small shim that loads the
ES module build in `lib/` and hands it the `vscode` API. The core needs Node 22, which VS Code
ships from 1.101.
