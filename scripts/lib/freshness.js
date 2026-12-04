'use strict';
// Which validation result a pull request should show when several finish out of order.
//
// A pull request can be validated against different bases: its own run on GitHub's merge
// commit, and revalidate after the base branch moved. GitHub refreshes the merge commit some
// time after the base moves, so a run that started against an older base can finish last.
// Each validate comment records the base and head it validated, and a result only replaces
// the one on the pull request when it is not older.
const { MARKER_PREFIX } = require('./report');

const AGAINST_RE = new RegExp(`<!-- ${MARKER_PREFIX}:against (\\{[^>]*?\\}) -->`);

/** The base and head a validate comment was written for, or null. */
function parseAgainst(body) {
  const text = String(body || '');
  const m = text.match(AGAINST_RE);
  if (m) {
    try {
      const v = JSON.parse(m[1]);
      if (v && v.base && v.head) return { base: v.base, head: v.head };
    } catch {
      // fall through to the older meta line
    }
  }
  // Comments written before this marker existed still carry the meta of a successful run.
  const meta = text.match(new RegExp(`<!-- ${MARKER_PREFIX}:meta (\\{[\\s\\S]*?\\}) -->`));
  if (meta) {
    try {
      const v = JSON.parse(meta[1]);
      if (v && v.baseSha && v.headSha) return { base: v.baseSha, head: v.headSha };
    } catch {
      return null;
    }
  }
  return null;
}

const short = (sha) => String(sha || '').slice(0, 7);

/**
 * Why this result should not replace what the pull request shows, or '' when it should.
 *  ours          { base, head } this run validated
 *  currentHead   the pull request's head commit now ('' when unknown)
 *  recorded      { base, head } from the pull request's comment, or null
 *  relation      how recorded.base relates to ours.base: 'newer', 'older', 'same' or 'unknown'
 */
function supersededReason({ ours, currentHead, recorded, relation }) {
  if (currentHead && ours.head && currentHead !== ours.head) {
    return `the pull request has a newer commit (${short(currentHead)}) than the one validated (${short(ours.head)})`;
  }
  if (!recorded || recorded.head !== ours.head || recorded.base === ours.base) return '';
  if (relation === 'newer') {
    return `the pull request already shows a validation against a newer base (${short(recorded.base)}) than this one (${short(ours.base)})`;
  }
  return '';
}

module.exports = { parseAgainst, supersededReason };
