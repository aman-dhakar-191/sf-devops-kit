# Code scan

`command: scan` runs [Salesforce Code Analyzer](https://developer.salesforce.com/docs/platform/salesforce-code-analyzer/overview)
v5 on the files the pull request changes, and fails only on **new** findings: findings on lines
the change touches, at or above a severity. It needs no org and no login.

```yaml
      - uses: aman-dhakar-191/sf-devops-kit@v1
        with:
          command: scan
```

## What counts

| `scan-scope` | Findings reported |
|---|---|
| `changed-lines` (default) | On lines the change adds or edits, or anywhere in a new file. A finding that spans lines (a whole method or class) counts when any of its lines changed. |
| `changed-files` | Anywhere in a changed file. |
| `all` | Everything in the source folders. Useful on a schedule. |

`scan-severity-threshold` sets what fails the job: `1` Critical, `2` High (default), `3` Moderate,
`4` Low, `5` Info, or `none` to only report. Findings below the threshold are still shown, as
warnings.

## Rules

`scan-rule-selector` is passed to `sf code-analyzer run --rule-selector`. The default is
`Recommended`. Examples: `pmd:Security`, `Recommended,pmd:Performance`, `eslint`. A
`code-analyzer.yml` in `working-directory` is picked up by Code Analyzer itself; set
`scan-config` to use one elsewhere.

## Output

- A pull request comment with the counts per severity, the findings that fail the scan, and
  the others folded away. Each finding links to the line and to the rule's documentation.
- Annotations on the diff: errors for blocking findings, warnings for the rest.
- Outputs `violations`, `blocking-violations` and `status`.

## Version

The plugin is pinned with `code-analyzer-version` (default `5.16.0`, the version Salesforce CLI
2.160.6 installs) and cached with the CLI. Code Analyzer needs Java 11 or later for PMD;
GitHub-hosted Ubuntu runners have it.
