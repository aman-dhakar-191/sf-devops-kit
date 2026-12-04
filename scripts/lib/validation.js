'use strict';
// Finds the validation that the validate command recorded on a merged pull request,
// and decides whether it is still safe to quick deploy.
const { findComment } = require('./github');
const { parseMeta } = require('./report');

// Salesforce keeps a validation quick-deployable for 10 days; leave an hour of margin.
const MAX_AGE_MS = 10 * 24 * 3600 * 1000 - 3600 * 1000;
const JOB_ID_RE = /^0Af[0-9A-Za-z]{12}([0-9A-Za-z]{3})?$/;

/**
 * Pure check, easy to test. Returns { ok: true, jobId } or { ok: false, reason }.
 *  meta       the JSON the validate command stored in its PR comment
 *  pr         the merged pull request (GitHub API object)
 *  parentSha  first parent of the commit being deployed (the base branch tip at merge time)
 */
function checkValidation(meta, pr, parentSha, now = Date.now()) {
  if (!meta) return { ok: false, reason: 'the pull request has no validation comment from sf-devops-kit' };
  if (!meta.quickDeployable) return { ok: false, reason: 'the validation ran no Apex tests, so it cannot be quick deployed' };
  if (!meta.jobId || !JOB_ID_RE.test(meta.jobId)) return { ok: false, reason: 'the validation comment has no valid job ID' };
  if (pr && pr.head && meta.headSha !== pr.head.sha) {
    return { ok: false, reason: 'the pull request got new commits after the last successful validation' };
  }
  if (parentSha && meta.baseSha && meta.baseSha !== parentSha) {
    return { ok: false, reason: 'the base branch moved after the validation, so the validated package may be stale' };
  }
  const at = Date.parse(meta.validatedAt || '');
  if (!at || now - at > MAX_AGE_MS) return { ok: false, reason: 'the validation is older than 10 days' };
  return { ok: true, jobId: meta.jobId };
}

/** Looks up the merged PR for `sha` and reads its validation comment. */
async function findValidation(gh, { repo, sha, parentSha, author }) {
  const prs = await gh.request('GET', `/repos/${repo}/commits/${sha}/pulls`);
  const pr = (prs || []).find((p) => p.merged_at && p.merge_commit_sha === sha) || (prs || []).find((p) => p.merged_at);
  if (!pr) return { ok: false, reason: `no merged pull request found for commit ${sha.slice(0, 7)}` };
  const comment = await findComment(gh, repo, pr.number, 'validate', author);
  const meta = comment ? parseMeta(comment.body) : null;
  return { ...checkValidation(meta, pr, parentSha), pr: pr.number };
}

module.exports = { checkValidation, findValidation, JOB_ID_RE };
