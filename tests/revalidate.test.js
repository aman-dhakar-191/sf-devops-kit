'use strict';
// Unit tests for picking the pull requests to validate again. Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const { skipReason, selectPullRequests, pullRequestEvent, parseMax } = require('../scripts/lib/revalidate');

const pr = (number, extra = {}) => ({
  number, state: 'open', draft: false, updated_at: `2026-12-0${number % 9}T00:00:00Z`,
  base: { ref: 'main', sha: 'old' }, head: { sha: `h${number}`, repo: { full_name: 'o/r' } }, ...extra,
});
const opts = { repo: 'o/r', base: 'main' };

test('revalidate: drafts, forks, other bases and closed pull requests are left out', () => {
  assert.equal(skipReason(pr(1), opts), '');
  assert.match(skipReason(pr(1, { draft: true }), opts), /draft/);
  assert.equal(skipReason(pr(1, { draft: true }), { ...opts, drafts: true }), '');
  assert.match(skipReason(pr(1, { head: { sha: 'x', repo: { full_name: 'someone/r' } } }), opts), /fork/);
  assert.match(skipReason(pr(1, { head: { sha: 'x', repo: null } }), opts), /fork/, 'a deleted fork counts as a fork');
  assert.match(skipReason(pr(1, { base: { ref: 'develop' } }), opts), /targets develop/);
  assert.match(skipReason(pr(1, { state: 'closed' }), opts), /not open/);
});

test('revalidate: newest first, capped at max-pull-requests', () => {
  const res = selectPullRequests([pr(1), pr(3), pr(2), pr(4, { draft: true })], { ...opts, max: 2 });
  assert.deepEqual(res.selected, [3, 2]);
  assert.deepEqual(res.skipped.map((s) => s.number), [4, 1]);
  assert.match(res.skipped[1].reason, /over max-pull-requests \(2\)/);
  assert.deepEqual(selectPullRequests([pr(1)], { ...opts, max: 0 }).selected, []);
});

test('revalidate: the event moves the base to the pushed commit and keeps the rest', () => {
  const event = pullRequestEvent(pr(5, { labels: [{ name: 'allow-deletions' }] }), 'new');
  assert.equal(event.pull_request.base.sha, 'new');
  assert.equal(event.pull_request.base.ref, 'main');
  assert.equal(event.pull_request.head.sha, 'h5');
  assert.equal(event.pull_request.labels[0].name, 'allow-deletions');
  assert.equal(event.number, 5);
});

test('revalidate: max-pull-requests must be a whole number', () => {
  assert.equal(parseMax(''), 10);
  assert.equal(parseMax('3'), 3);
  assert.throws(() => parseMax('-1'));
  assert.throws(() => parseMax('lots'));
});
