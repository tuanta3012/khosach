import test from 'node:test';
import assert from 'node:assert/strict';
import type { EbookRecord } from '../types';
import {
  computeProgressBookKey,
  hasMeaningfulReadingProgress,
  pickLatestReaderProgress,
  resetFirestoreProgressMemoryForTest,
  type RemoteEbookProgressDoc,
} from './firestoreProgressService';

test('computeProgressBookKey produces deterministic 64-char SHA-256 hex regardless of case or slashes', async () => {
  const keyA = await computeProgressBookKey('KhoSach\\Van Hoc\\Dế Mèn.epub');
  const keyB = await computeProgressBookKey('/KhoSach/van hoc/dế mèn.epub/');
  const keyDecomposed = await computeProgressBookKey('khosach/van hoc/De\u0302\u0301 Me\u0300n.epub');

  assert.match(keyA, /^[a-f0-9]{64}$/);
  assert.equal(keyA, keyB);
  assert.equal(keyA.length, 64);
  assert.match(keyDecomposed, /^[a-f0-9]{64}$/);
});

test('hasMeaningfulReadingProgress skips unread 0% books and keeps real progress', () => {
  assert.equal(
    hasMeaningfulReadingProgress({
      lastProgress: 0,
      lastLocator: '',
    }),
    false,
  );
  assert.equal(hasMeaningfulReadingProgress({ lastProgress: 0.05 }), true);
  assert.equal(hasMeaningfulReadingProgress({ lastLocator: 'epubcfi(/6/4!/2)' }), true);
  assert.equal(hasMeaningfulReadingProgress({ lastTtsLocator: 'epubcfi(/6/6!/2)' }), true);
  assert.equal(hasMeaningfulReadingProgress({ audio: { chunkIndex: 2, timeSec: 15, updatedAt: 100 } }), true);
  assert.equal(hasMeaningfulReadingProgress({ isCompleted: true }), true);
});

test('pickLatestReaderProgress resolves winner by latest updatedAt across IndexedDB, JSON, and Firestore', () => {
  resetFirestoreProgressMemoryForTest();

  const indexedDb = {
    fileKey: 'rel::book.epub',
    format: 'epub',
    locator: 'epubcfi(/6/4!/2)',
    progress: 0.25,
    updatedAt: 1000,
    lastOpenedAt: 1500,
  };
  const libraryBook: EbookRecord = {
    id: 'eb-1',
    title: 'Book',
    author: 'Author',
    category: 'Văn học',
    publisher: '',
    filePath: 'book.epub',
    format: 'epub',
    fileAvailable: true,
    lastLocator: 'epubcfi(/6/8!/2)',
    lastProgress: 0.55,
    lastReaderUpdatedAt: 2500,
    lastOpenedAt: 3000,
    isCompleted: true,
    completedAt: 2400,
  };
  const firestoreDoc: RemoteEbookProgressDoc = {
    userId: 'uid-1',
    bookKey: 'a'.repeat(64),
    normalizedPath: 'book.epub',
    format: 'epub',
    lastLocator: 'epubcfi(/6/12!/2)',
    lastProgress: 0.85,
    lastReaderUpdatedAt: 4000,
    lastOpenedAt: 2800,
    lastTtsLocator: 'epubcfi(/6/12!/2)',
    lastTtsOffset: 120,
    lastAudioChunkIndex: 4,
    lastAudioTimeSec: 32,
    lastAudioDurationSec: 90,
  };

  const resolved = pickLatestReaderProgress({
    format: 'epub',
    indexedDb,
    libraryBook,
    firestoreDoc,
  });

  assert.ok(resolved);
  assert.equal(resolved.source, 'firestore');
  assert.equal(resolved.locator, 'epubcfi(/6/12!/2)');
  assert.equal(resolved.progress, 0.85);
  assert.equal(resolved.audio?.chunkIndex, 4);
  assert.equal(resolved.audio?.timeSec, 32);
  // Preserves monotonic completion & earliest completedAt + highest lastOpenedAt across sources
  assert.equal(resolved.isCompleted, true);
  assert.equal(resolved.completedAt, 2400);
  assert.equal(resolved.lastOpenedAt, 3000);
});
