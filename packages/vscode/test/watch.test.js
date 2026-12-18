import assert from 'node:assert/strict';
import test from 'node:test';
import { OutsideChangeDetector } from '../lib/watch.js';

function setup(over = {}) {
  let clock = 1_000_000;
  let timer;
  let head = 'aaa';
  const batches = [];
  const atHead = new Set(over.atHead || []);
  const d = new OutsideChangeDetector({
    quietMs: 1500,
    saveGraceMs: 3000,
    isTracked: (f) => f.startsWith('/p/force-app/'),
    matchesHead: (f) => atHead.has(f),
    headCommit: () => head,
    onBatch: (files) => batches.push(files),
    now: () => clock,
    setTimer: (fn) => (timer = fn),
    clearTimer: () => (timer = undefined),
  });
  return {
    d,
    batches,
    advance: (ms) => (clock += ms),
    fire: () => timer && timer(),
    moveHead: (h) => (head = h),
  };
}

test('a batch of outside changes is reported once the folder is quiet', () => {
  const t = setup();
  t.d.fileChanged('/p/force-app/main/default/classes/Foo.cls');
  t.d.fileChanged('/p/force-app/main/default/classes/Foo.cls-meta.xml');
  assert.equal(t.batches.length, 0);
  t.fire();
  assert.deepEqual(t.batches, [['/p/force-app/main/default/classes/Foo.cls', '/p/force-app/main/default/classes/Foo.cls-meta.xml']]);
});

test('files outside the source folders are ignored', () => {
  const t = setup();
  t.d.fileChanged('/p/README.md');
  t.fire();
  assert.deepEqual(t.batches, []);
});

test('a change right after an editor save is the user’s own edit', () => {
  const t = setup();
  t.d.noteSaved('/p/force-app/a.cls');
  t.advance(200);
  t.d.fileChanged('/p/force-app/a.cls');
  t.d.fileChanged('/p/force-app/b.cls');
  t.fire();
  assert.deepEqual(t.batches, [['/p/force-app/b.cls']]);
});

test('a change long after a save counts again', () => {
  const t = setup();
  t.d.noteSaved('/p/force-app/a.cls');
  t.advance(60_000);
  t.d.fileChanged('/p/force-app/a.cls');
  t.fire();
  assert.deepEqual(t.batches, [['/p/force-app/a.cls']]);
});

test('files that match HEAD are dropped (a checkout or an undo)', () => {
  const t = setup({ atHead: ['/p/force-app/a.cls'] });
  t.d.fileChanged('/p/force-app/a.cls');
  t.fire();
  assert.deepEqual(t.batches, []);
});

test('a batch during which HEAD moved came from git and is dropped', () => {
  const t = setup();
  t.d.fileChanged('/p/force-app/a.cls');
  t.moveHead('bbb');
  t.fire();
  assert.deepEqual(t.batches, []);
  // The next batch starts fresh.
  t.d.fileChanged('/p/force-app/c.cls');
  t.fire();
  assert.deepEqual(t.batches, [['/p/force-app/c.cls']]);
});

test('noctan’s own retrieve is not reported, during or just after', async () => {
  const t = setup();
  await t.d.quietDuring(async () => {
    t.d.fileChanged('/p/force-app/a.cls');
  });
  t.advance(500);
  t.d.fileChanged('/p/force-app/a.cls-meta.xml');
  t.fire();
  assert.deepEqual(t.batches, []);
  t.advance(10_000);
  t.d.fileChanged('/p/force-app/later.cls');
  t.fire();
  assert.deepEqual(t.batches, [['/p/force-app/later.cls']]);
});

test('nothing is reported after dispose', () => {
  const t = setup();
  t.d.dispose();
  t.d.fileChanged('/p/force-app/a.cls');
  t.fire();
  assert.deepEqual(t.batches, []);
});
