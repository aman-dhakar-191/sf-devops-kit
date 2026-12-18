# Releasing (maintainers)

Users pin a major tag like `@v1`, so every release has two tags: the exact version
(`v1.2.3`) and the major tag (`v1`), which moves to the newest release of that major.

## Release with the workflow

The **Release** workflow (`.github/workflows/release.yml`) does the whole release:

1. In the repository, open **Actions > Release > Run workflow**.
2. Pick **bump**: `patch` for fixes, `minor` for new features, `major` for breaking changes.
3. Leave **ref** as `main`, or give the branch, tag or commit to release.
4. Run it.

The workflow then:

- runs `npm test` on that commit, and stops if it fails;
- finds the latest `vX.Y.Z` tag (or starts from `v0.0.0` when there is none) and bumps it,
  so `v1.2.3` becomes `v1.2.4`, `v1.3.0` or `v2.0.0`;
- stops without changing anything if that tag already exists, or if the commit already has
  a version tag;
- creates the tag and a GitHub release with notes generated from the merged pull requests;
- moves the major tag (`v1`, or creates `v2` for a major bump) to the same commit.

Each step is in the run's log, and the run's summary links the release.

### The first release

`v1.0.0` was released from `main` on 2026-12-04, so the next runs start from it: fixes and
features go out as `v1.0.1`, `v1.1.0` and so on.

### Permissions

The workflow asks for `contents: write` itself, which is enough on a personal repository
with GitHub's default settings. If a run fails with "Resource not accessible by integration"
or a 403, open **Settings > Actions > General > Workflow permissions**, choose
**Read and write permissions** and save. A tag ruleset that blocks `v*` tags would also
stop it.

## noctan (sf plugin and VS Code extension)

The plugin and extension are released separately from the Action, as files on a GitHub
release tagged `noctan-v<version>`. That tag never matches the `vX.Y.Z` search above, and the
release is not marked Latest, so the Action's releases and `@v1` are untouched. Nothing is
published to npm or the VS Code Marketplace.

1. Set the same `version` in `packages/plugin/package.json` and `packages/vscode/package.json`.
2. Open **Actions > noctan release > Run workflow**, leave **ref** as `main` and run it
   (or push a `noctan-v<version>` tag).

The workflow builds and tests the packages, runs `tools/package-noctan.sh`, installs the plugin
with the Salesforce CLI and the `.vsix` with VS Code to check both, then creates the tag and a
pre-release with `noctan-sf-plugin-<version>.tgz` and `noctan-vscode-<version>.vsix`. It stops
if the tag already exists. Every pull request that touches the packages builds the same files
(Actions > Packages > the run's `noctan-packages` artifact).

## GitHub Marketplace

Listing a free action is free. The workflow doesn't publish to the Marketplace: edit the
release and tick **Publish this Action to the GitHub Marketplace** (the first time, GitHub
asks the repo owner to accept the Marketplace developer agreement and to turn on two-factor
authentication). Marketplace lists the root `action.yml` only, which is why it dispatches
to the others with `command`. GitHub refuses the listing if the action `name` is already
taken; then change `name` in `tools/generate-actions.js` and run `npm run generate`.

The examples live in `examples/` rather than `.github/workflows`, so they never run in this
repository. GitHub's Marketplace requirements don't forbid workflow files (they ask for one
`action.yml` at the root), so the release workflow can live here.

## By hand

If the workflow can't run, the same release by hand, from a clone:

```sh
git fetch origin --tags
git tag v1.2.3 <commit> && git tag -f v1 <commit>
git push origin v1.2.3 && git push -f origin v1
```

Then create the release from the `v1.2.3` tag on GitHub's Releases page.
