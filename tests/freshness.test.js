'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseAgainst, supersededReason } = require('../scripts/lib/freshness');
const { renderReport } = require('../scripts/lib/report');

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const H = 'c'.repeat(40);
const H2 = 'd'.repeat(40);

test('the comment records what it validated, and older comments fall back to meta', () => {
  const body = renderReport({ status: 0, result: {} }, { kind: 'validation', noChanges: true, against: { base: A, head: H } });
  assert.deepStrictEqual(parseAgainst(body), { base: A, head: H });
  const old = `x\n<!-- sf-devops-kit:meta {"v":2,"jobId":"0Af","headSha":"${H}","baseSha":"${B}"} -->\n`;
  assert.deepStrictEqual(parseAgainst(old), { base: B, head: H });
  assert.strictEqual(parseAgainst('no markers'), null);
  assert.strictEqual(parseAgainst('<!-- sf-devops-kit:against {not json} -->'), null);
});

test('a result against an older base does not replace a newer one', () => {
  const ours = { base: A, head: H };
  const recorded = { base: B, head: H };
  assert.match(supersededReason({ ours, currentHead: H, recorded, relation: 'newer' }), /newer base \(bbbbbbb\) than this one \(aaaaaaa\)/);
  assert.strictEqual(supersededReason({ ours, currentHead: H, recorded, relation: 'older' }), '');
  // When the order can't be told (say the base was force-pushed), the run that finishes last wins.
  assert.strictEqual(supersededReason({ ours, currentHead: H, recorded, relation: 'unknown' }), '');
});

test('the same base, another head or no comment never blocks', () => {
  const ours = { base: A, head: H };
  assert.strictEqual(supersededReason({ ours, currentHead: H, recorded: { base: A, head: H }, relation: 'same' }), '');
  assert.strictEqual(supersededReason({ ours, currentHead: H, recorded: { base: B, head: H2 }, relation: 'unknown' }), '');
  assert.strictEqual(supersededReason({ ours, currentHead: H, recorded: null, relation: 'unknown' }), '');
  assert.strictEqual(supersededReason({ ours, currentHead: '', recorded: null, relation: 'unknown' }), '');
});

test('a result for a commit the pull request has moved past is superseded', () => {
  assert.match(
    supersededReason({ ours: { base: A, head: H }, currentHead: H2, recorded: null, relation: 'unknown' }),
    /newer commit \(ddddddd\) than the one validated \(ccccccc\)/,
  );
});
