import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatAudioTime,
  getNativePlaybackSnapshotOutcome,
  hasExceededDragThreshold,
  READER_SCROLL_DRAG_THRESHOLD_PX,
} from './readerViewHelpers';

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
