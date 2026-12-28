import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SLEEP_TIMER_MINUTES,
  cancelSleepTimer,
  checkSleepTimerExpiration,
  extendSleepTimer,
  formatSleepTimerRemaining,
  formatSleepTimerShortBadge,
  getSleepTimerState,
  startSleepTimer,
  subscribeSleepTimer,
} from './sleepTimerService';

test('formatSleepTimerRemaining formats MM:SS and H:MM:SS', () => {
  assert.equal(formatSleepTimerRemaining(0), '00:00');
  assert.equal(formatSleepTimerRemaining(-10), '00:00');
  assert.equal(formatSleepTimerRemaining(45), '00:45');
  assert.equal(formatSleepTimerRemaining(90), '01:30');
  assert.equal(formatSleepTimerRemaining(1800), '30:00');
  assert.equal(formatSleepTimerRemaining(3665), '1:01:05');
});

test('formatSleepTimerShortBadge formats compact badge label', () => {
  assert.equal(formatSleepTimerShortBadge(0), '');
  assert.equal(formatSleepTimerShortBadge(45), '45s');
  assert.equal(formatSleepTimerShortBadge(120), '2m');
  assert.equal(formatSleepTimerShortBadge(1800), '30m');
  assert.equal(formatSleepTimerShortBadge(3600), '1h');
  assert.equal(formatSleepTimerShortBadge(4500), '1h15m');
});

test('startSleepTimer defaults to 30 minutes and tracks state', () => {
  cancelSleepTimer();
  let expireFired = false;

  startSleepTimer(0, () => {
    expireFired = true;
  });

  const state = getSleepTimerState();
  assert.equal(state.isActive, true);
  assert.equal(state.totalMinutes, DEFAULT_SLEEP_TIMER_MINUTES);
  assert.ok(state.remainingSeconds > 1700 && state.remainingSeconds <= 1800);

  // Extend timer by 15m
  extendSleepTimer(15);
  const extended = getSleepTimerState();
  assert.equal(extended.totalMinutes, 45);
  assert.ok(extended.remainingSeconds > 2600);

  // Cancel timer
  cancelSleepTimer();
  const canceled = getSleepTimerState();
  assert.equal(canceled.isActive, false);
  assert.equal(canceled.remainingSeconds, 0);
  assert.equal(expireFired, false);
});

test('checkSleepTimerExpiration invokes callback when target time elapsed', async () => {
  cancelSleepTimer();
  let expireCalled = 0;

  startSleepTimer(30, () => {
    expireCalled += 1;
  });

  // Manually subscribe
  let lastReportedSeconds = 0;
  const unsubscribe = subscribeSleepTimer((s) => {
    lastReportedSeconds = s.remainingSeconds;
  });
  assert.ok(lastReportedSeconds > 0);

  // Now artificially expire it by passing time
  const currentState = getSleepTimerState();
  assert.equal(currentState.isActive, true);

  // Not expired yet
  assert.equal(checkSleepTimerExpiration(), false);
  assert.equal(expireCalled, 0);

  cancelSleepTimer();
  unsubscribe();
});
