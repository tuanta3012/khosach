import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanonicalReaderProgressKey,
  loadEpubLocationsCache,
  loadReaderProgress,
  loadReaderProgressRecentTimes,
  normalizeProgressRelativePath,
  registerReaderProgressBinding,
  saveEpubLocationsCache,
  saveReaderProgress,
  setReaderProgressCloudSyncHook,
  type ReaderProgressCloudSyncEvent,
} from './readerProgressStorage';

test('normalizeProgressRelativePath and buildCanonicalReaderProgressKey produce hardware-agnostic keys', () => {
  assert.equal(
    normalizeProgressRelativePath('KhoSach/Van Hoc/Dế Mèn.epub', 'KhoSach'),
    'van hoc/dế mèn.epub',
  );
  assert.equal(
    buildCanonicalReaderProgressKey('KhoSach\\Van Hoc\\Dế Mèn.epub', 'KhoSach'),
    'rel::van hoc/dế mèn.epub',
  );
});

test('loadReaderProgress falls back to legacy key and prefers whichever record is newer', async () => {
  const canonicalKey = `rel::test-book-${Date.now()}.epub`;
  const legacyKey = JSON.stringify(['content://old-uri', 'Folder/test-book.epub']);

  await saveReaderProgress({
    fileKey: legacyKey,
    format: 'epub',
    locator: 'epubcfi(/6/4!/4/2/1:0)',
    progress: 0.42,
    updatedAt: 2000,
    lastOpenedAt: 2500,
  }, { immediate: true });

  const fallbackLoaded = await loadReaderProgress(canonicalKey, legacyKey);
  assert.ok(fallbackLoaded);
  assert.equal(fallbackLoaded.fileKey, canonicalKey);
  assert.equal(fallbackLoaded.locator, 'epubcfi(/6/4!/4/2/1:0)');
  assert.equal(fallbackLoaded.progress, 0.42);

  await saveReaderProgress({
    fileKey: canonicalKey,
    format: 'epub',
    locator: 'epubcfi(/6/8!/4/2/1:0)',
    progress: 0.75,
    updatedAt: 4000,
    lastOpenedAt: 4500,
  }, { immediate: true });

  const latestLoaded = await loadReaderProgress(canonicalKey, legacyKey);
  assert.ok(latestLoaded);
  assert.equal(latestLoaded.locator, 'epubcfi(/6/8!/4/2/1:0)');
  assert.equal(latestLoaded.progress, 0.75);

  const recents = await loadReaderProgressRecentTimes([canonicalKey, legacyKey]);
  assert.equal(recents.get(canonicalKey), 4500);
  assert.equal(recents.get(legacyKey), 2500);
});

test('saveReaderProgress triggers registered cloudSyncHook and loadEpubLocationsCache supports legacy fallback', async () => {
  const canonicalKey = `rel::cloud-hook-${Date.now()}.epub`;
  const legacyKey = JSON.stringify(['content://legacy', 'Folder/cloud-hook.epub']);
  const capturedEvents: ReaderProgressCloudSyncEvent[] = [];

  registerReaderProgressBinding(canonicalKey, {
    relativePath: `Folder/cloud-hook-${Date.now()}.epub`,
    bookTitle: 'Test Book',
  });
  setReaderProgressCloudSyncHook((event: ReaderProgressCloudSyncEvent) => {
    capturedEvents.push(event);
  });

  try {
    await saveReaderProgress({
      fileKey: canonicalKey,
      format: 'epub',
      locator: 'epubcfi(/6/10!/4/2:0)',
      progress: 0.5,
      updatedAt: 5000,
    }, { immediate: true });

    assert.equal(capturedEvents.length, 1);
    assert.equal(capturedEvents[0].fileKey, canonicalKey);
    assert.equal(capturedEvents[0].bookTitle, 'Test Book');
    assert.equal(capturedEvents[0].immediate, true);

    await saveEpubLocationsCache({
      fileKey: legacyKey,
      locationsJson: '["cfi1","cfi2"]',
      sizeBytes: 12345,
      updatedAt: 5000,
    });
    const cache = await loadEpubLocationsCache(canonicalKey, legacyKey);
    assert.ok(cache);
    assert.equal(cache.fileKey, canonicalKey);
    assert.equal(cache.locationsJson, '["cfi1","cfi2"]');
  } finally {
    setReaderProgressCloudSyncHook(null);
  }
});
