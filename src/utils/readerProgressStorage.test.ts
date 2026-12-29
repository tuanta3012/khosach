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

test('flushPendingLibraryJsonProgressSync writes canonical rel:: key progress to library JSON via registered binding', async () => {
  const { flushPendingLibraryJsonProgressSync } = await import('./readerProgressStorage');
  const { saveEbookLibrary, loadEbookLibrary } = await import('../services/ebookLibraryService');

  const storageMap = new Map<string, string>();
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
  });

  try {
    const filePath = 'Van Hoc/Test Progress.epub';
    await saveEbookLibrary(
      'content://test-folder',
      [
        {
          id: 'eb-prog-1',
          title: 'Test Progress',
          author: 'Author',
          category: 'Văn học',
          publisher: '',
          filePath,
          format: 'epub',
          fileAvailable: true,
        },
      ],
      [],
      [],
      [filePath],
    );

    const canonicalKey = buildCanonicalReaderProgressKey(filePath);
    registerReaderProgressBinding(canonicalKey, {
      folderUri: 'content://test-folder',
      relativePath: filePath,
      bookTitle: 'Test Progress',
    });

    await saveReaderProgress(
      {
        fileKey: canonicalKey,
        format: 'epub',
        locator: 'epubcfi(/6/14!/4/2/1:0)',
        progress: 0.63,
        updatedAt: 9999,
      },
      { immediate: true },
    );

    await flushPendingLibraryJsonProgressSync('content://test-folder');
    const saved = await loadEbookLibrary('content://test-folder');
    assert.equal(saved.books.length, 1);
    assert.equal(saved.books[0].lastLocator, 'epubcfi(/6/14!/4/2/1:0)');
    assert.equal(saved.books[0].lastProgress, 0.63);
    assert.equal(saved.books[0].lastReaderUpdatedAt, 9999);
    assert.deepEqual(saved.knownFilePaths, [filePath]);
  } finally {
    if (origLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', origLocalStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('saveReaderProgress honors skipCloud and prevents older out-of-order writes from overwriting newer progress', async () => {
  const hookEvents: number[] = [];
  const { setReaderProgressCloudSyncHook } = await import('./readerProgressStorage');
  setReaderProgressCloudSyncHook((ev) => {
    hookEvents.push(ev.progress.updatedAt);
  });

  try {
    const key = buildCanonicalReaderProgressKey('Van Hoc/Order Test.epub');
    await saveReaderProgress(
      {
        fileKey: key,
        format: 'epub',
        locator: 'epubcfi(/6/20!/2)',
        progress: 0.75,
        updatedAt: 5000,
        lastOpenedAt: 5100,
      },
      { immediate: true, skipCloud: true },
    );
    assert.deepEqual(hookEvents, []);

    await saveReaderProgress(
      {
        fileKey: key,
        format: 'epub',
        locator: 'epubcfi(/6/4!/2)',
        progress: 0.1,
        updatedAt: 2000,
        lastOpenedAt: 2100,
      },
      { immediate: true, skipCloud: true },
    );

    const loaded = await loadReaderProgress(key);
    assert.ok(loaded);
    assert.equal(loaded.locator, 'epubcfi(/6/20!/2)');
    assert.equal(loaded.progress, 0.75);
    assert.equal(loaded.updatedAt, 5000);
    assert.equal(loaded.lastOpenedAt, 5100);
  } finally {
    setReaderProgressCloudSyncHook(null);
  }
});

test('saveReaderProgress coalesces concurrent immediate saves and retains the latest progress', async () => {
  const key = buildCanonicalReaderProgressKey('Van Hoc/Burst Test.pdf');
  await Promise.all([
    saveReaderProgress(
      { fileKey: key, format: 'pdf', locator: '210', progress: 0.2, updatedAt: 1000 },
      { immediate: true, skipCloud: true },
    ),
    saveReaderProgress(
      { fileKey: key, format: 'pdf', locator: '210', progress: 0.2, updatedAt: 1000 },
      { immediate: true, skipCloud: true },
    ),
    saveReaderProgress(
      { fileKey: key, format: 'pdf', locator: '212', progress: 0.22, updatedAt: 1200 },
      { immediate: true, skipCloud: true },
    ),
    saveReaderProgress(
      { fileKey: key, format: 'pdf', locator: '211', progress: 0.21, updatedAt: 1100 },
      { immediate: true, skipCloud: true },
    ),
  ]);

  const loaded = await loadReaderProgress(key);
  assert.ok(loaded);
  assert.equal(loaded.locator, '212');
  assert.equal(loaded.progress, 0.22);
  assert.equal(loaded.updatedAt, 1200);
});

