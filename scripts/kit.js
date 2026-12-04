#!/usr/bin/env node
'use strict';
// Command-line entry point the shell scripts call for anything that needs real parsing.
//
//   node kit.js source-dirs
//   node kit.js count --manifest package.xml
//   node kit.js event --field pull_request.base.sha
//   node kit.js select-tests --package P --destructive D --out sel.json
//   node kit.js report --kind validation --result R --package P --destructive D --selection S --md out.md --summary out.json
//   node kit.js comment --kind validate --pr 12 --body out.md
//   node kit.js find-validation --sha SHA --parent SHA
const fs = require('fs');
const { readManifest, countMembers } = require('./lib/manifest');
const { packageDirectories } = require('./lib/project');
const { selectTests } = require('./lib/select-tests');
const { renderReport, summarize } = require('./lib/report');
const gh = require('./lib/github');
const { findValidation } = require('./lib/validation');

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const list = (s) => String(s || '').split(/[\s,]+/).filter(Boolean);
const readJson = (f) => (f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8') || 'null') : null);

function sourceDirs() {
  const given = list(process.env.KIT_SOURCE_DIR);
  return given.length ? given : packageDirectories(process.cwd());
}

function event() {
  const f = process.env.GITHUB_EVENT_PATH;
  return f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
}

function setOutputs(summary) {
  const values = {
    'job-id': summary.jobId,
    status: summary.status,
    'tests-run': summary.testsRun,
    'tests-failed': summary.testsFailed,
    coverage: summary.coverage,
    'components-deployed': summary.componentsDeployed,
    'component-errors': summary.componentErrors,
  };
  const lines = Object.entries(values).map(([k, v]) => `${k}=${String(v == null ? '' : v).replace(/\r?\n/g, ' ')}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  for (const l of lines) console.log(`[sf-devops-kit] output ${l}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = args(rest);
  switch (cmd) {
    case 'source-dirs': {
      process.stdout.write(sourceDirs().join('\n'));
      return;
    }
    case 'count': {
      process.stdout.write(String(countMembers(readManifest(a.manifest))));
      return;
    }
    case 'event':
    case 'json': {
      const source = cmd === 'event' ? event() : readJson(a.file);
      const value = String(a.field || '')
        .split('.')
        .reduce((o, k) => (o == null ? undefined : o[k]), source);
      process.stdout.write(value == null ? '' : Array.isArray(value) ? value.join('\n') : String(value));
      return;
    }
    case 'select-tests': {
      const fallback = process.env.KIT_TEST_FALLBACK || 'RunLocalTests';
      if (!['RunLocalTests', 'RunAllTestsInOrg', 'fail'].includes(fallback)) {
        throw new Error(`test-fallback must be RunLocalTests, RunAllTestsInOrg or fail (got ${fallback})`);
      }
      const result = selectTests({
        changed: readManifest(a.package),
        deleted: readManifest(a.destructive),
        dirs: sourceDirs(),
        extraTests: list(process.env.KIT_TESTS),
        fallback,
      });
      fs.writeFileSync(a.out, JSON.stringify(result, null, 2));
      console.log(`Test level: ${result.testLevel}. ${result.reason}`);
      for (const [component, picks] of Object.entries(result.reasons)) console.log(`  ${component} -> ${picks.join(', ')}`);
      for (const n of result.notes) console.log(`  note: ${n}`);
      return;
    }
    case 'report': {
      const out = readJson(a.result);
      const ctx = {
        kind: a.kind,
        packageTypes: readManifest(a.package),
        destructiveTypes: a['destructive-mode'] === 'none' ? {} : readManifest(a.destructive),
        destructiveMode: a['destructive-mode'],
        selection: readJson(a.selection),
        testLevel: a['test-level'],
        coverageThreshold: process.env.KIT_COVERAGE_THRESHOLD,
        quickDeployable: a['quick-deployable'] === 'true',
        meta: a.meta ? JSON.parse(a.meta) : null,
        note: a.note,
        noChanges: a['no-changes'] === true || a['no-changes'] === 'true',
        markerKind: a['marker-kind'],
        sha: process.env.KIT_REPORT_SHA || process.env.GITHUB_SHA,
        runUrl: process.env.GITHUB_RUN_ID
          ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
          : '',
      };
      fs.writeFileSync(a.md, renderReport(out, ctx));
      const summary = summarize(out, ctx);
      if (ctx.noChanges) summary.status = 'NoChanges';
      if (a.summary) fs.writeFileSync(a.summary, JSON.stringify(summary));
      if (a['set-outputs']) setOutputs(summary);
      return;
    }
    case 'comment': {
      const client = gh.client();
      const body = fs.readFileSync(a.body, 'utf8');
      const res = await gh.upsertComment(client, process.env.GITHUB_REPOSITORY, a.pr, a.kind, body, process.env.KIT_COMMENT_AUTHOR || '');
      console.log(`Pull request comment ${res.action}: ${res.url}`);
      return;
    }
    case 'pr-for-sha': {
      const client = gh.client();
      const prs = await client.request('GET', `/repos/${process.env.GITHUB_REPOSITORY}/commits/${a.sha}/pulls`);
      const pr = (prs || []).find((p) => p.merged_at && p.merge_commit_sha === a.sha) || (prs || [])[0];
      process.stdout.write(pr ? String(pr.number) : '');
      return;
    }
    case 'find-validation': {
      const client = gh.client();
      const res = await findValidation(client, {
        repo: process.env.GITHUB_REPOSITORY,
        sha: a.sha,
        parentSha: a.parent,
        author: process.env.KIT_COMMENT_AUTHOR || '',
      });
      process.stdout.write(JSON.stringify(res));
      return;
    }
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch((e) => {
  console.error(`::error title=sf-devops-kit::${e.message}`);
  process.exit(1);
});
