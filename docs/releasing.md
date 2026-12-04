# Releasing (maintainers)

Users pin a major tag like `@v1`, so a release has two tags.

1. Make sure `npm test` passes and `npm run check` reports nothing stale.
2. Create a release with a new version tag, for example `v1.0.0`, from `main`.
3. Move the major tag to the same commit:
   ```sh
   git tag -f v1 v1.0.0 && git push -f origin v1
   ```

## GitHub Marketplace

Listing a free action is free. On the release page, tick **Publish this Action to the
GitHub Marketplace** (the first time, GitHub asks the repo owner to accept the Marketplace
developer agreement and to turn on two-factor authentication). Marketplace lists the root
`action.yml` only, which is why it dispatches to the others with `command`. GitHub refuses
the listing if the action `name` is already taken; then change `name` in
`tools/generate-actions.js` and run `npm run generate`.

Marketplace also refuses repositories that contain workflow files, which is why the
examples live in `examples/` and there is no `.github/workflows` folder.
