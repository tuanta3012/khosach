import test from 'node:test';
import assert from 'node:assert/strict';
import {
  areSyncedLibraryCurationsEqual,
  mergeSyncedLibraryCuration,
  normalizeSyncedLibraryCuration,
  queueUserSyncStatePatch,
  resetFirestoreStateSyncMemoryForTest,
} from './firestoreStateSyncService';

const PENDING_FIRESTORE_STATE_QUEUE_KEY = 'khosach_pending_firestore_state_v1';

test('normalizeSyncedLibraryCuration preserves long normalized paths (>128 chars) and raises tombstone cap to 1000', () => {
  const longDir = 'Very_Long_Nested_Directory_Name_Segment_'.repeat(4); // 160 chars
  const longPath = `${longDir}Book_Title_For_Regression_Test.epub`;
  assert.ok(longPath.length > 160);

  const deletedBooks: Record<string, { filePath: string; deletedAt: number; deletedBy?: string }> = {
    [longPath]: { filePath: longPath, deletedAt: 999_999, deletedBy: 'devA' },
  };
  for (let i = 0; i < 1050; i += 1) {
    const p = `Batch/Book_${i}.epub`;
    deletedBooks[p] = { filePath: p, deletedAt: 1_000 + i };
  }

  const normalized = normalizeSyncedLibraryCuration({
    deletedBooks,
    blockedFiles: ['Sub\\Blocked.epub', 'sub/blocked.epub'],
    ignoredDuplicatePairs: ['id1::id2', 'id1::id2'],
    updatedAt: 999_999,
  });

  assert.ok(normalized);
  const longKey = longPath.toLowerCase();
  assert.equal(longKey.length > 160, true);
  assert.equal(normalized.deletedBooks[longKey]?.deletedAt, 999_999);
  assert.equal(Object.keys(normalized.deletedBooks).length, 1000);
  // Oldest 51 entries from 1000..1050 should be evicted in favor of newer ones + longPath
  assert.equal('batch/book_0.epub' in normalized.deletedBooks, false);
  assert.equal('batch/book_1049.epub' in normalized.deletedBooks, true);
  assert.deepEqual(normalized.blockedFiles, ['sub/blocked.epub']);
  assert.deepEqual(normalized.ignoredDuplicatePairs, ['id1::id2']);
});

test('mergeSyncedLibraryCuration merges cross-device deletions monotonically and clears explicitly re-downloaded paths', () => {
  const deviceA = normalizeSyncedLibraryCuration({
    deletedBooks: {
      'a.epub': { filePath: 'A.epub', deletedAt: 2000, deletedBy: 'devA' },
      'shared.epub': { filePath: 'Shared.epub', deletedAt: 3000, deletedBy: 'devA' },
    },
    blockedFiles: ['BadA.epub', 'A.epub'],
    ignoredDuplicatePairs: ['p1::p2'],
    updatedAt: 3000,
  });
  const deviceB = normalizeSyncedLibraryCuration({
    deletedBooks: {
      'b.epub': { filePath: 'B.epub', deletedAt: 4000, deletedBy: 'devB' },
      'shared.epub': { filePath: 'Shared.epub', deletedAt: 5000, deletedBy: 'devB' },
    },
    blockedFiles: ['BadB.epub'],
    ignoredDuplicatePairs: ['p3::p4'],
    updatedAt: 5000,
  });

  const merged = mergeSyncedLibraryCuration(deviceA, deviceB);
  assert.ok(merged);
  assert.deepEqual(Object.keys(merged.deletedBooks).sort(), ['a.epub', 'b.epub', 'shared.epub']);
  assert.equal(merged.deletedBooks['shared.epub']?.deletedAt, 5000);
  assert.equal(merged.deletedBooks['shared.epub']?.deletedBy, 'devB');
  // A.epub is deleted, so it's excluded from blockedFiles
  assert.deepEqual(merged.blockedFiles.sort(), ['bada.epub', 'badb.epub']);
  assert.deepEqual(merged.ignoredDuplicatePairs.sort(), ['p1::p2', 'p3::p4']);
  assert.equal(areSyncedLibraryCurationsEqual(merged, merged), true);
  assert.equal(areSyncedLibraryCurationsEqual(merged, deviceA), false);

  // Explicit re-download clears only the specified path without erasing other tombstones
  const afterRedownload = mergeSyncedLibraryCuration(merged, undefined, {
    clearDeletedPaths: ['A.epub'],
  });
  assert.ok(afterRedownload);
  assert.equal('a.epub' in afterRedownload.deletedBooks, false);
  assert.equal('b.epub' in afterRedownload.deletedBooks, true);
  assert.equal('shared.epub' in afterRedownload.deletedBooks, true);
});

test('queueUserSyncStatePatch accumulates multi-step libraryCuration deletes, clearDeletedPaths, and filters recentEbooks', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: false },
  });

  try {
    resetFirestoreStateSyncMemoryForTest();
    localStorage.clear();

    queueUserSyncStatePatch({
      libraryCuration: {
        deletedBooks: {
          'first.epub': { filePath: 'First.epub', deletedAt: 2000, deletedBy: 'dev1' },
        },
        blockedFiles: [],
        ignoredDuplicatePairs: [],
        updatedAt: 2000,
      },
    });

    queueUserSyncStatePatch({
      libraryCuration: {
        deletedBooks: {
          'second.epub': { filePath: 'Second.epub', deletedAt: 3000, deletedBy: 'dev1' },
        },
        blockedFiles: [],
        ignoredDuplicatePairs: [],
        updatedAt: 3000,
      },
      recentEbooks: {
        items: [
          { normalizedPath: 'first.epub', format: 'epub', lastOpenedAt: 1500 },
          { normalizedPath: 'keep.epub', format: 'epub', lastOpenedAt: 2500 },
        ],
        updatedAt: 3000,
      },
    });

    let persisted = JSON.parse(localStorage.getItem(PENDING_FIRESTORE_STATE_QUEUE_KEY) || '{}');
    assert.deepEqual(
      Object.keys(persisted.statePatch?.libraryCuration?.deletedBooks || {}).sort(),
      ['first.epub', 'second.epub'],
    );
    assert.deepEqual(
      (persisted.statePatch?.recentEbooks?.items || []).map((i: { normalizedPath: string }) => i.normalizedPath),
      ['keep.epub'],
    );

    // Re-downloading First.epub clears only first.epub from pending curation and keeps second.epub
    queueUserSyncStatePatch({
      clearDeletedPaths: ['First.epub'],
    });
    persisted = JSON.parse(localStorage.getItem(PENDING_FIRESTORE_STATE_QUEUE_KEY) || '{}');
    assert.deepEqual(
      Object.keys(persisted.statePatch?.libraryCuration?.deletedBooks || {}),
      ['second.epub'],
    );
    assert.deepEqual(persisted.statePatch?.clearDeletedPaths, ['first.epub']);
  } finally {
    resetFirestoreStateSyncMemoryForTest();
    localStorage.clear();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  }
});
