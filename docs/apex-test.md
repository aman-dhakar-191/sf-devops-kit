# Apex tests without a deploy

`command: apex-test` runs Apex tests in an org without deploying anything, with
`sf apex run test`. Use it for a nightly run against a sandbox, or to check an org after a
manual change.

```yaml
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: apex-test
          auth-url: ${{ secrets.SFDX_AUTH_URL }}
          test-level: RunLocalTests
```

| `test-level` | Runs |
|---|---|
| `smart` (default) | The tests for the Apex changed between `delta-from` and `delta-to`, picked the same way as for validate ([how](smart-tests.md)). With no Apex change, nothing runs. |
| `RunLocalTests` | Every test in the org outside managed packages. |
| `RunAllTestsInOrg` | Every test, managed packages included. |
| `RunSpecifiedTests` | The classes in `tests`. |

`RunRelevantTests` is a deploy-only test level, so `apex-test` doesn't take it.

## Output

- A job summary with the failures, the coverage of the run and of the org, and per-class coverage.
- Annotations on the test class lines that failed.
- A JUnit XML file (`junit-file` output) for test report actions, and outputs `tests-run`,
  `tests-failed` and `coverage`.

The org's code is what runs, so the line numbers in failures are from the org. They match
the repository when the org is up to date with it.
