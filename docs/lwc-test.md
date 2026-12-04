# LWC tests

`command: lwc-test` runs the Jest tests of the Lightning web components a pull request changes,
with [`sfdx-lwc-jest`](https://github.com/salesforce/sfdx-lwc-jest). It needs no org and no
Salesforce CLI.

```yaml
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: lwc-test
```

## Which tests run

For each changed file under an `lwc/` folder, the component's tests are found with Jest's
`--findRelatedTests`, from the changed file, the component's main module and its `__tests__`
files. A change to a template or CSS file therefore runs the component's tests.

With no LWC change, nothing runs. Set `delta: false` to run every test.

## Requirements

- `@salesforce/sfdx-lwc-jest` in your `package.json` `devDependencies`, and a `jest.config.js`
  (the Salesforce project template has both).
- With `install-dependencies: true` (the default), `npm ci` runs when `node_modules` is missing.
  Set it to `false` if an earlier step installs them.

## Output

- A pull request comment and job summary with the failures.
- Annotations on the line of the failing `expect`.
- A JUnit XML file (`junit-file` output), and outputs `tests-run`, `tests-failed` and `status`.
