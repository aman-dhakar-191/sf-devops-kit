# Smart test selection

With `test-level: smart` (the default), the kit looks at the Apex classes and triggers
in the delta and picks the test classes that cover them, then runs those with
`RunSpecifiedTests`. A one-class change no longer waits for the whole test suite.

## How a test is picked for a changed class

In order, every match is added:

1. **A changed test class** runs itself.
2. **An `@tests` note** in the changed class or trigger, in any comment:
   ```apex
   // @tests: AccountServiceTest, AccountIntegrationTest
   public with sharing class AccountService { ... }
   ```
3. **Naming**: `Foo` is covered by `FooTest`, `Foo_Test`, `FooTests`, `Foo_Tests`, `TestFoo` or `Test_Foo` if one exists.
4. **References**: any test class whose code mentions `Foo` (comments and strings are ignored).

For a **trigger**, tests that mention the trigger, plus the tests of every handler class the trigger calls, are picked.

## When it falls back

Guessing is unsafe, so it runs `test-fallback` (default `RunLocalTests`) when:

- a changed class or trigger has no test found by any of the rules above, or
- Apex is being deleted.

Set `test-fallback: fail` to stop the run instead, so that every class must have a test.

If no Apex changed, no tests run (Salesforce's default for a package without Apex).
Add `tests: SmokeTest` to always include some tests.

## Coverage

Salesforce requires 75% coverage for each class and trigger deployed to production with
`RunSpecifiedTests`. The pull request comment lists the coverage of each changed class and
flags anything under `coverage-threshold`. If a validation fails on coverage, add an
`@tests` note pointing at the tests that cover the class, or set `test-level: RunLocalTests`.

The **How tests were chosen** section of the comment shows which rule picked each test.

## Salesforce's RunRelevantTests

Salesforce is adding its own selection, the `RunRelevantTests` test level, in beta.
Salesforce picks the tests from the deployed components on its side. You can try it with
`test-level: RunRelevantTests` for `validate` and `deploy`; the kit passes it through as is.
`smart` stays the default: it works in every org today, shows in the comment why each test
was picked, and honours `@tests` notes.
