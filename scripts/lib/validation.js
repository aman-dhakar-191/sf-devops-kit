'use strict';
// Finds the validation that the validate command recorded on a merged pull request,
// and decides whether it is still safe to quick deploy.
const { findComment } = require('./github');
const { parseMeta } = require('./report');

// Salesforce keeps a validation quick-deployable for 10 days; leave an hour of margin.
const MAX_AGE_MS = 10 * 24 * 3600 * 1000 - 3600 * 1000;
const JOB_ID_RE = /^0Af[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$/;

/**
 * Pure check, easy to test. Returns { ok: true, jobId } or { ok: false, stale, reason }.
 * `stale` is true when there is a validation that could have been quick deployed but no
 * longer matches; with quick-deploy-fallback false the deploy stops there.
 *  meta     the JSON the validate command stored in its PR comment
 *  current  source fingerprints of the commit being deployed ({ to }) and of the base
 *           branch tip it was merged onto ({ from }, its first parent)
 *
 * The validated package is the delta from meta.source.from to meta.source.to. It is safe to
 * reuse only when the org's starting point (the base tip) and the merged result have exactly
 * the same source as those two ends. Commits, merges and base moves that leave the source
 * alone (workflows, docs) don't matter; any source difference does.
 */
function checkValidation(meta, current, now = Date.now()) {
  if (!meta) return { ok: false, stale: false, reason: 'the pull request has no validation comment from sf-devops-kit' };
  if (!meta.quickDeployable) return { ok: false, stale: false, reason: 'the validation ran no Apex tests, so it cannot be quick deployed' };
  if (!meta.jobId || !JOB_ID_RE.test(meta.jobId)) return { ok: false, stale: false, reason: 'the validation comment has no valid job ID' };
  const stale = (reason) => ({ ok: false, stale: true, reason });
  const at = Date.parse(meta.validatedAt || '');
  if (!at || now - at > MAX_AGE_MS) return stale('the validation is older than 10 days');
  const source = meta.source;
  if (!source || !source.to) {
    return stale('the validation was recorded without a source fingerprint (by an older sf-devops-kit), so it cannot be matched to the merged code');
  }
  if (!current || !current.to) return stale('the merged commit could not be fingerprinted');
  if (source.to !== current.to) {
    return stale('the merged source is not what was validated (the base branch or the pull request changed after the validation)');
  }
  if (source.from) {
    if (!current.from) return stale('the base commit is not in this checkout (use fetch-depth: 0), so the validated delta cannot be checked');
    if (source.from !== current.from) {
      return stale("the base branch's source changed after the validation, so the validated delta started from older code");
    }
  }
  return { ok: true, jobId: meta.jobId };
}

/** Looks up the merged PR for `sha` and reads its validation comment. */
async function findValidation(gh, { repo, sha, current, author }) {
  const prs = await gh.request('GET', `/repos/${repo}/commits/${sha}/pulls`);
  const pr = (prs || []).find((p) => p.merged_at && p.merge_commit_sha === sha) || (prs || []).find((p) => p.merged_at);
  if (!pr) return { ok: false, stale: false, reason: `no merged pull request found for commit ${sha.slice(0, 7)}` };
  const comment = await findComment(gh, repo, pr.number, 'validate', author);
  const meta = comment ? parseMeta(comment.body) : null;
  return { ...checkValidation(meta, current), pr: pr.number };
}

module.exports = { checkValidation, findValidation, JOB_ID_RE };
