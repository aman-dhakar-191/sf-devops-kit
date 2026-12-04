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
//   node kit.js find-validation --sha SHA --source-to HASH --source-from HASH
//   node kit.js plan --name-status FILE --out plan.json
//   node kit.js pr-has-label --pr 12 --label allow-deletions
//   node kit.js open-prs --base main
//   node kit.js pr-event --pr 12 --base main --base-sha SHA --out event.json
//   node kit.js commit-status --sha SHA --state success --description TEXT
//   node kit.js superseded --pr 12 --head SHA --base SHA
//   node kit.js scan-report | apex-test-report | lwc-test-report | notify   (see the scripts)
const fs = require('fs');
const { readManifest, countMembers } = require('./lib/manifest');
const { packageDirectories } = require('./lib/project');
const { selectTests } = require('./lib/select-tests');
const { renderReport, summarize, coverageGate } = require('./lib/report');
const { indexApex } = require('./lib/select-tests');
const { planFromNameStatus } = require('./lib/plan');
const { deployAnnotations } = require('./lib/annotations');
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

function setOutputs(summary, kind) {
  const values = {
    'job-id': summary.jobId,
    status: summary.status,
    'tests-run': summary.testsRun,
    'tests-failed': summary.testsFailed,
    coverage: summary.coverage,
    'components-deployed': summary.componentsDeployed,
    'component-errors': summary.componentErrors,
  };
  if (kind === 'validation') {
    values['below-coverage'] = summary.belowCoverage;
    values['deletions-blocked'] = summary.deletionsBlocked;
  }
  const lines = Object.entries(values).map(([k, v]) => `${k}=${String(v == null ? '' : v).replace(/\r?\n/g, ' ')}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  for (const l of lines) console.log(`[sf-devops-kit] output ${l}`);
}

/** How `other` relates to `ours`: 'newer' when ours is an ancestor of it, 'older', 'same' or 'unknown'. */
async function baseRelation(client, repo, ours, other) {
  if (ours === other) return 'same';
  const { spawnSync } = require('child_process');
  const isAncestor = (a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b]).status;
  const fwd = isAncestor(ours, other);
  if (fwd === 0) return 'newer';
  if (fwd === 1) return isAncestor(other, ours) === 0 ? 'older' : 'unknown';
  // One of the commits is not in this clone; ask GitHub.
  try {
    const cmp = await client.request('GET', `/repos/${repo}/compare/${ours}...${other}`);
    return { ahead: 'newer', behind: 'older', identical: 'same' }[cmp && cmp.status] || 'unknown';
  } catch {
    return 'unknown';
  }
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
        against: a.against ? JSON.parse(a.against) : null,
        note: a.note,
        noChanges: a['no-changes'] === true || a['no-changes'] === 'true',
        markerKind: a['marker-kind'],
        sha: process.env.KIT_REPORT_SHA || process.env.GITHUB_SHA,
        runUrl: process.env.GITHUB_RUN_ID
          ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
          : '',
      };
      ctx.plan = readJson(a.plan);
      ctx.guard = a.guard ? JSON.parse(a.guard) : null;
      if (a['coverage-gate'] === 'true' && !ctx.noChanges && summarize(out, ctx).success) {
        const tests = [...indexApex(sourceDirs()).classes.values()].filter((c) => c.isTest).map((c) => c.name);
        ctx.gate = coverageGate(out, ctx.packageTypes, tests, Number(ctx.coverageThreshold || 75));
        if (!summarize(out, ctx).testsRun && ctx.gate.checked) {
          // Nothing measured the changed Apex, so none of it can pass the gate.
          ctx.gate.failed = ctx.gate.unmeasured.map((name) => ({ name, percent: 0 }));
          ctx.gate.unmeasured = [];
        }
      }
      fs.writeFileSync(a.md, renderReport(out, ctx));
      const summary = summarize(out, ctx);
      if (ctx.noChanges) summary.status = 'NoChanges';
      if (a.summary) fs.writeFileSync(a.summary, JSON.stringify(summary));
      if (a['set-outputs']) setOutputs(summary, ctx.kind);
      if (a.annotate && !ctx.noChanges) {
        for (const line of deployAnnotations(out, { gitTop: a.annotate, dirs: sourceDirs() })) console.log(line);
      }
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
    case 'plan': {
      const text = fs.existsSync(a['name-status']) ? fs.readFileSync(a['name-status'], 'utf8') : '';
      fs.writeFileSync(a.out, JSON.stringify(planFromNameStatus(text)));
      return;
    }
    case 'pr-has-label': {
      const want = String(a.label || '').toLowerCase();
      let labels;
      try {
        const client = gh.client();
        labels = await client.paginate(`/repos/${process.env.GITHUB_REPOSITORY}/issues/${a.pr}/labels`);
      } catch (e) {
        // Fall back to the labels in the event (they can be stale on a re-run).
        console.error(`::warning title=sf-devops-kit::Could not read the pull request labels (${e.message}); using the labels from the event.`);
        labels = (event().pull_request || {}).labels || [];
      }
      process.stdout.write(labels.some((l) => String(l.name || '').toLowerCase() === want) ? 'true' : 'false');
      return;
    }
    case 'scan-report':
      return require('./lib/scan').main(a);
    case 'apex-test-report':
      return require('./lib/apex-test').main(a);
    case 'lwc-test-report':
      return require('./lib/lwc-test').main(a);
    case 'notify':
      return require('./lib/notify').main(a);
    case 'open-prs': {
      const { selectPullRequests, parseMax } = require('./lib/revalidate');
      const repo = process.env.GITHUB_REPOSITORY;
      const base = a.base;
      const prs = await gh.client().paginate(`/repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}`);
      const res = selectPullRequests(prs, {
        repo, base, drafts: ['true', 'yes', '1'].includes(String(process.env.KIT_INCLUDE_DRAFTS || '').toLowerCase()),
        max: parseMax(process.env.KIT_MAX_PULL_REQUESTS),
      });
      process.stdout.write(JSON.stringify(res));
      return;
    }
    case 'pr-event': {
      // Prints { ok, reason, headSha } and, when ok, writes the event for validate to a.out.
      const { skipReason, pullRequestEvent } = require('./lib/revalidate');
      const repo = process.env.GITHUB_REPOSITORY;
      const pr = await gh.client().request('GET', `/repos/${repo}/pulls/${a.pr}`);
      const reason = skipReason(pr, {
        repo, base: a.base, drafts: ['true', 'yes', '1'].includes(String(process.env.KIT_INCLUDE_DRAFTS || '').toLowerCase()),
      });
      if (!reason) fs.writeFileSync(a.out, JSON.stringify(pullRequestEvent(pr, a['base-sha'])));
      process.stdout.write(JSON.stringify({ ok: !reason, reason, headSha: pr.head && pr.head.sha }));
      return;
    }
    case 'commit-status': {
      const repo = process.env.GITHUB_REPOSITORY;
      const runUrl = process.env.GITHUB_RUN_ID
        ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : undefined;
      await gh.client().request('POST', `/repos/${repo}/statuses/${a.sha}`, {
        state: a.state,
        context: process.env.KIT_COMMIT_STATUS,
        description: String(a.description || '').slice(0, 140),
        ...(runUrl ? { target_url: runUrl } : {}),
      });
      return;
    }
    case 'superseded': {
      // Prints why this run's result is older than what the pull request shows, or nothing.
      const { parseAgainst, supersededReason } = require('./lib/freshness');
      const repo = process.env.GITHUB_REPOSITORY;
      const client = gh.client();
      let currentHead = '';
      try {
        const pr = await client.request('GET', `/repos/${repo}/pulls/${a.pr}`);
        currentHead = (pr && pr.head && pr.head.sha) || '';
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      const comment = await gh.findComment(client, repo, a.pr, 'validate', process.env.KIT_COMMENT_AUTHOR || '');
      const recorded = comment ? parseAgainst(comment.body) : null;
      let relation = 'unknown';
      if (recorded && recorded.head === a.head && recorded.base !== a.base) {
        relation = await baseRelation(client, repo, a.base, recorded.base);
      }
      process.stdout.write(supersededReason({ ours: { base: a.base, head: a.head }, currentHead, recorded, relation }));
      return;
    }
    case 'find-validation': {
      const client = gh.client();
      const res = await findValidation(client, {
        repo: process.env.GITHUB_REPOSITORY,
        sha: a.sha,
        current: { to: a['source-to'] || '', from: a['source-from'] || '' },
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
