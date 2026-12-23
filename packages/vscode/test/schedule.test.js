import assert from 'node:assert/strict';
import test from 'node:test';
import { BackupScheduler, describeSchedule, isDue } from '../lib/schedule.js';

const at = (h, m = 0) => new Date(2026, 11, 23, h, m);
const off = { everyMinutes: 0, dailyAt: '' };

test('interval and daily time', () => {
  assert.equal(isDue(off, undefined, at(9)), false);
  assert.equal(isDue({ ...off, everyMinutes: 60 }, undefined, at(9)), true);
  assert.equal(isDue({ ...off, everyMinutes: 60 }, at(9).getTime(), at(9, 59)), false);
  assert.equal(isDue({ ...off, everyMinutes: 60 }, at(9).getTime(), at(10)), true);
  const daily = { ...off, dailyAt: '18:30' };
  assert.equal(isDue(daily, at(9).getTime(), at(18, 29)), false);
  assert.equal(isDue(daily, at(9).getTime(), at(18, 30)), true);
  assert.equal(isDue(daily, at(18, 31).getTime(), at(19)), false, 'once a day');
  assert.equal(isDue({ ...off, dailyAt: 'noon' }, undefined, at(19)), false);
  assert.equal(describeSchedule({ everyMinutes: 30, dailyAt: '18:30' }), 'every 30 min and daily at 18:30');
});

test('a busy run is retried next tick, a failed one after a while', async () => {
  let now = at(9);
  let outcome = 'busy';
  let runs = 0;
  const s = new BackupScheduler({ schedule: () => ({ everyMinutes: 1, dailyAt: '' }), lastAt: () => undefined, now: () => now, run: async () => (runs++, outcome) });
  await s.tick();
  await s.tick();
  assert.equal(runs, 2);
  outcome = 'failed';
  await s.tick();
  now = at(9, 14);
  await s.tick();
  assert.equal(runs, 3);
  now = at(9, 15);
  await s.tick();
  assert.equal(runs, 4);
});
