import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHUNK_NAV_DEBOUNCE_MS,
  createChunkNavigationCoordinator,
  formatAudioTime,
  getNativePlaybackSnapshotOutcome,
  hasExceededDragThreshold,
  isCopyrightFallbackAbort,
  READER_SCROLL_DRAG_THRESHOLD_PX,
} from './readerViewHelpers';
import { CopyrightRetryFailedError } from '../services/readerTtsService';

test('hasExceededDragThreshold ignores small tap jitter under threshold', () => {
  const start = { x: 180, y: 360 };
  assert.equal(hasExceededDragThreshold(null, start), false);
  assert.equal(hasExceededDragThreshold(start, { x: 180, y: 360 }), false);
  assert.equal(hasExceededDragThreshold(start, { x: 183, y: 364 }), false);
  assert.equal(
    hasExceededDragThreshold(start, { x: 180, y: 360 + READER_SCROLL_DRAG_THRESHOLD_PX - 1 }),
    false,
  );
});

test('hasExceededDragThreshold detects vertical or diagonal scroll swipes', () => {
  const start = { x: 180, y: 360 };
  assert.equal(
    hasExceededDragThreshold(start, { x: 180, y: 360 + READER_SCROLL_DRAG_THRESHOLD_PX }),
    true,
  );
  assert.equal(hasExceededDragThreshold(start, { x: 186, y: 354 }), true);
});

test('formatAudioTime formats non-negative finite durations cleanly', () => {
  assert.equal(formatAudioTime(0), '0:00');
  assert.equal(formatAudioTime(65), '1:05');
  assert.equal(formatAudioTime(-5), '0:00');
  assert.equal(formatAudioTime(Number.NaN), '0:00');
});

test('pre-queued playback treats loading as pending, not already finished', () => {
  assert.equal(getNativePlaybackSnapshotOutcome('idle'), 'ended');
  assert.equal(getNativePlaybackSnapshotOutcome('loading'), 'waiting');
  assert.equal(getNativePlaybackSnapshotOutcome('playing'), 'active');
  assert.equal(getNativePlaybackSnapshotOutcome('paused'), 'active');
});

test('createChunkNavigationCoordinator coalesces rapid taps within debounce window and preserves wasPlaying', () => {
  let scheduledFn: (() => void) | null = null;
  let scheduledDelay = -1;
  let cancelCount = 0;
  let fakeTimerId = 1;
  const committed: Array<{ intentId: number; netDelta: number; wasPlaying: boolean }> = [];

  const coordinator = createChunkNavigationCoordinator({
    debounceMs: CHUNK_NAV_DEBOUNCE_MS,
    schedule: (fn, ms) => {
      scheduledFn = fn;
      scheduledDelay = ms;
      return (fakeTimerId++) as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: () => {
      cancelCount += 1;
      scheduledFn = null;
    },
  });

  // First tap while playing (+1), then rapid follow-ups (+1, -1, +1) while UI shows paused/loading
  const intent1 = coordinator.requestMove(1, true, (intent) => {
    committed.push(intent);
  });
  const intent2 = coordinator.requestMove(1, false, (intent) => {
    committed.push(intent);
  });
  const intent3 = coordinator.requestMove(-1, false, (intent) => {
    committed.push(intent);
  });
  const intent4 = coordinator.requestMove(1, false, (intent) => {
    committed.push(intent);
  });

  assert.equal(scheduledDelay, CHUNK_NAV_DEBOUNCE_MS);
  assert.equal(cancelCount, 3);
  assert.equal(committed.length, 0);
  assert.equal(coordinator.isLatest(intent1), false);
  assert.equal(coordinator.isLatest(intent2), false);
  assert.equal(coordinator.isLatest(intent3), false);
  assert.equal(coordinator.isLatest(intent4), true);

  // Fire debounced commit
  scheduledFn?.();
  assert.deepEqual(committed, [{ intentId: intent4, netDelta: 2, wasPlaying: true }]);

  // Invalidate mid-flight async step marks intent4 stale
  coordinator.invalidate();
  assert.equal(coordinator.isLatest(intent4), false);
});

test('isCopyrightFallbackAbort detects CopyrightRetryFailedError and HTTP 400 recitation errors', () => {
  assert.equal(
    isCopyrightFallbackAbort(
      new CopyrightRetryFailedError('Blocked', 'post_rewrite_tts_copyright_blocked', 'gemini-3.8-flash-lite-tts'),
    ),
    true,
  );
  assert.equal(
    isCopyrightFallbackAbort(Object.assign(new Error('RECITATION'), { status: 400 })),
    true,
  );
  assert.equal(
    isCopyrightFallbackAbort(Object.assign(new Error('Invalid speechConfig'), { status: 400 })),
    false,
  );
  assert.equal(
    isCopyrightFallbackAbort(Object.assign(new Error('Service unavailable copyright'), { status: 503 })),
    false,
  );
});

