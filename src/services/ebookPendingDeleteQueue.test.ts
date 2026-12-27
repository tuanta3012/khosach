import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canStartDeleteDuringBatchState,
  dequeuePendingEbookDeletes,
  enqueuePendingEbookDeletes,
  loadPendingEbookDeletes,
  markPendingEbookDeletesFailed,
  shouldKeepBatchLockAfterDeleteFinishes,
  type PendingEbookDeleteStorage,
} from './ebookPendingDeleteQueue.ts';

function createMemoryStorage(): PendingEbookDeleteStorage {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
  };
}

test('enqueuePendingEbookDeletes deduplicates normalized paths and preserves initial metadata', () => {
  const storage = createMemoryStorage();
  const folder = 'content://com.android.externalstorage.documents/tree/primary%3ABooks';

  const first = enqueuePendingEbookDeletes(
    folder,
    ['Medical\\Skin Deep.epub', '/Medical/skin deep.epub/', 'Handbook.epub'],
    storage,
    1000,
  );
  assert.equal(first.length, 2);
  assert.equal(first[0].normalizedPath, 'medical/skin deep.epub');
  assert.equal(first[0].enqueuedAt, 1000);
  assert.equal(first[0].attempts, 0);

  const failed = markPendingEbookDeletesFailed(
    folder,
    [{ relativePath: 'medical/skin deep.epub', error: 'SAF busy' }],
    storage,
    2000,
  );
  assert.equal(failed[0].attempts, 1);
  assert.equal(failed[0].lastAttemptAt, 2000);
  assert.equal(failed[0].lastError, 'SAF busy');

  // Re-enqueuing keeps enqueuedAt and attempts intact while updating display path
  const reEnqueued = enqueuePendingEbookDeletes(
    folder,
    ['Medical/Skin Deep.epub'],
    storage,
    3000,
  );
  assert.equal(reEnqueued.length, 2);
  const skinDeep = reEnqueued.find((item) => item.normalizedPath === 'medical/skin deep.epub');
  assert.ok(skinDeep);
  assert.equal(skinDeep.enqueuedAt, 1000);
  assert.equal(skinDeep.attempts, 1);
  assert.equal(skinDeep.lastError, 'SAF busy');
  assert.equal(skinDeep.filePath, 'Medical/Skin Deep.epub');
});

test('pending delete queue isolates entries by folder URI and dequeues cleanly', () => {
  const storage = createMemoryStorage();
  const folderA = 'content://folder-a';
  const folderB = 'content://folder-b';

  enqueuePendingEbookDeletes(folderA, ['A.epub', 'Shared.epub'], storage, 100);
  enqueuePendingEbookDeletes(folderB, ['Shared.epub', 'B.epub'], storage, 200);

  assert.equal(loadPendingEbookDeletes(folderA, storage).length, 2);
  assert.equal(loadPendingEbookDeletes(folderB, storage).length, 2);

  dequeuePendingEbookDeletes(folderA, ['/shared.epub/'], storage);
  assert.deepEqual(
    loadPendingEbookDeletes(folderA, storage).map((item) => item.filePath),
    ['A.epub'],
  );
  assert.deepEqual(
    loadPendingEbookDeletes(folderB, storage).map((item) => item.filePath),
    ['Shared.epub', 'B.epub'],
  );

  dequeuePendingEbookDeletes(folderA, ['a.epub'], storage);
  assert.deepEqual(loadPendingEbookDeletes(folderA, storage), []);
});

test('markPendingEbookDeletesFailed increments attempts and tracks error for new items too', () => {
  const storage = createMemoryStorage();
  const folder = 'content://folder-x';

  const first = markPendingEbookDeletesFailed(
    folder,
    [{ relativePath: 'NewFail.epub', error: 'Permission denied' }],
    storage,
    500,
  );
  assert.equal(first.length, 1);
  assert.equal(first[0].enqueuedAt, 500);
  assert.equal(first[0].attempts, 1);
  assert.equal(first[0].lastError, 'Permission denied');

  const second = markPendingEbookDeletesFailed(
    folder,
    [{ relativePath: 'newfail.epub', error: 'Still locked' }],
    storage,
    900,
  );
  assert.equal(second.length, 1);
  assert.equal(second[0].enqueuedAt, 500);
  assert.equal(second[0].attempts, 2);
  assert.equal(second[0].lastAttemptAt, 900);
  assert.equal(second[0].lastError, 'Still locked');
});

test('concurrent delete lock helpers allow delete during auto-normalize and keep lock afterwards', () => {
  // No batch task active
  assert.equal(
    canStartDeleteDuringBatchState({
      isBatchTaskActive: false,
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: false,
    }),
    true,
  );

  // Blocked during non-delete, non-auto-normalize batch task (e.g. duplicate cleanup / restore)
  assert.equal(
    canStartDeleteDuringBatchState({
      isBatchTaskActive: true,
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: false,
    }),
    false,
  );

  // Allowed when another delete is already running
  assert.equal(
    canStartDeleteDuringBatchState({
      isBatchTaskActive: true,
      activeDeleteTasksCount: 1,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: false,
    }),
    true,
  );

  // Allowed while ebook or paper AI auto-normalize is running
  assert.equal(
    canStartDeleteDuringBatchState({
      isBatchTaskActive: true,
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: true,
    }),
    true,
  );
  assert.equal(
    canStartDeleteDuringBatchState({
      isBatchTaskActive: true,
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: true,
      isEbookAutoNormalizeRunning: false,
    }),
    true,
  );

  // Finishing delete keeps lock if another delete or auto-normalize is still running
  assert.equal(
    shouldKeepBatchLockAfterDeleteFinishes({
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: true,
    }),
    true,
  );
  assert.equal(
    shouldKeepBatchLockAfterDeleteFinishes({
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: true,
      isEbookAutoNormalizeRunning: false,
    }),
    true,
  );
  assert.equal(
    shouldKeepBatchLockAfterDeleteFinishes({
      activeDeleteTasksCount: 1,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: false,
    }),
    true,
  );
  assert.equal(
    shouldKeepBatchLockAfterDeleteFinishes({
      activeDeleteTasksCount: 0,
      isPaperAutoNormalizeRunning: false,
      isEbookAutoNormalizeRunning: false,
    }),
    false,
  );
});
