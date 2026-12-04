'use strict';
// Picks the open pull requests to validate again after their base branch moved, and builds
// the pull_request event the validate command reads for each one.

/**
 * Why a pull request is left out, or '' when it should be re-validated.
 *  repo    owner/name of this repository
 *  base    the branch that moved
 *  drafts  re-validate drafts too
 */
function skipReason(pr, { repo, base, drafts = false }) {
  if (!pr || pr.state !== 'open') return 'it is not open';
  if (pr.base && pr.base.ref !== base) return `it targets ${pr.base.ref}, not ${base}`;
  if (pr.draft && !drafts) return 'it is a draft (set include-drafts to re-validate drafts)';
  const headRepo = pr.head && pr.head.repo && pr.head.repo.full_name;
  // A push run has the org credentials, so it never runs code from someone else's fork.
  if (!headRepo || headRepo.toLowerCase() !== String(repo).toLowerCase()) {
    return "it comes from a fork, and re-validating would run the fork's code with this workflow's org credentials";
  }
  return '';
}

/** Open pull requests to re-validate, most recently updated first, at most `max`. */
function selectPullRequests(prs, { repo, base, drafts = false, max = 10 }) {
  const selected = [];
  const skipped = [];
  const sorted = [...(prs || [])].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  for (const pr of sorted) {
    const reason = skipReason(pr, { repo, base, drafts });
    if (reason) skipped.push({ number: pr.number, reason });
    else if (selected.length >= max) skipped.push({ number: pr.number, reason: `over max-pull-requests (${max})` });
    else selected.push(pr.number);
  }
  return { selected, skipped };
}

/** The pull_request event validate reads, with the base moved to baseSha. */
function pullRequestEvent(pr, baseSha) {
  return {
    action: 'synchronize',
    number: pr.number,
    pull_request: { ...pr, base: { ...pr.base, sha: baseSha } },
    sf_devops_kit: { revalidation: true },
  };
}

function parseMax(value) {
  const n = Number(value === undefined || value === '' ? 10 : value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`max-pull-requests must be a whole number (got ${value})`);
  return n;
}

module.exports = { skipReason, selectPullRequests, pullRequestEvent, parseMax };
