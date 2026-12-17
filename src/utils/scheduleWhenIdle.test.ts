import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleWhenIdle } from './scheduleWhenIdle';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('scheduleWhenIdle waits for a busy task to release its lock', async () => {
  let busy = true;
  let runCount = 0;
  const cancel = scheduleWhenIdle(() => busy, () => { runCount += 1; }, 5);

  await wait(20);
  assert.equal(runCount, 0);

  busy = false;
  await wait(20);
  cancel();
  assert.equal(runCount, 1);
});

test('scheduleWhenIdle cancels a pending callback', async () => {
  let runCount = 0;
  const cancel = scheduleWhenIdle(() => false, () => { runCount += 1; }, 5);
  cancel();

  await wait(15);
  assert.equal(runCount, 0);
});
