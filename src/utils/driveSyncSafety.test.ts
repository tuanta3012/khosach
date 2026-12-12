import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRejectEmptyDriveSnapshot } from './driveSyncSafety';

test('protects a previously synced library when Drive returns no books', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 0,
    previouslySynced: true,
    pendingMutations: [],
    restoreRequired: false,
  }), true);
});

test('allows an intentionally empty new spreadsheet', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 3,
    previouslySynced: false,
    pendingMutations: [],
    restoreRequired: false,
  }), false);
});

test('allows an explicit deletion of every local book', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 0,
    previouslySynced: true,
    pendingMutations: [{ type: 'DELETE' }, { type: 'DELETE' }],
    restoreRequired: false,
  }), false);
});

test('protects a pending master restore even when local books were cleared', () => {
  assert.equal(shouldRejectEmptyDriveSnapshot({
    remoteBookCount: 0,
    localBookCount: 0,
    previouslySynced: true,
    pendingMutations: [],
    restoreRequired: true,
  }), true);
});
