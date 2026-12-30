import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, EbookRecord } from '../types';
import {
  deduplicateExactBooks,
  getBookPairSignatures,
  isAiNormalizedPair,
  groupDuplicateBooksAsync,
} from '../utils/fuzzyMatcher';
import { parseEbookFilenameMetadata } from '../utils/ebookMatcher';
import {
  MAX_SYNCED_RECENT_EBOOKS,
  applySyncedRecentEbooksToBooks,
  areEbookBookListsEqual,
  areSyncedRecentEbooksEqual,
  buildSyncedRecentEbooksFromBooks,
  canSafelyDeleteLegacyLibraryFile,
  classifyEpubWritebackError,
  enqueueEbookLibraryOperation,
  getEbookFilesRemovedFromLibrary,
  getEpubMetadataSignature,
  getTombstonedLocalFilesToDelete,
  isEpubMetadataComplete,
  isRecoverableEpubWritebackError,
  loadCachedEbookLibrary,
  loadEbookLibrary,
  mergeDeletedBookTombstones,
  mergeEbookBookmarks,
  mergeEbookLibrarySnapshots,
  mergeEbookRecords,
  mergeScannedEbookFiles,
  mergeSyncedRecentEbooks,
  mergeSyncedZLibraryQuota,
  mergeSyncedZLibraryTaste,
  normalizeSyncedRecentEbooks,
  normalizeSyncedZLibraryQuota,
  pruneTombstonedEbooks,
  reconcileEbookPairs,
  resolveScopedDeleteTargets,
  saveCachedEbookLibrary,
  saveEbookLibrary,
  unpairEbooksForDeletedPapers,
} from './ebookLibraryService';
import type { EbookLibraryFile } from '../types';

function paper(overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id: 'paper-1',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    category: 'Văn học',
    publisher: 'NXB Kim Đồng',
    summary: 'Bản tóm tắt hoàn chỉnh',
    cover_url: 'https://example.test/cover.jpg',
    is_ai_normalized: true,
    ...overrides,
  };
}

function ebook(overrides: Partial<EbookRecord> = {}): EbookRecord {
  return {
    id: 'ebook-1',
    title: 'Dế mèn phiêu lưu ký - Tô Hoài',
    author: 'Chưa rõ',
    category: 'Chung',
    publisher: '',
    filePath: 'De men phieu luu ky - To Hoai.epub',
    format: 'epub',
    fileAvailable: true,
    ...overrides,
  };
}

test('exact duplicate merging excludes AI-normalized books and does not collapse volumes', () => {
  const result = deduplicateExactBooks([
    paper({ id: 'paper-raw', title: 'Vang bong mot thoi', author: 'Nguyen Tuan', is_ai_normalized: false }),
    paper({
      id: 'paper-ai',
      title: 'Vàng bóng một thời',
      author: 'Nguyễn Tuân',
      summary: 'AI summary',
      ai_normalized_fields: ['title', 'author'],
    }),
    paper({ id: 'volume-1', title: 'Doraemon Tập 1', author: 'Fujiko F. Fujio' }),
    paper({ id: 'volume-2', title: 'Doraemon Tập 2', author: 'Fujiko F. Fujio' }),
  ]);

  assert.equal(result.books.length, 4);
  assert.ok(result.books.some((book) => book.id === 'paper-raw'));
  assert.ok(result.books.some((book) => book.id === 'paper-ai'));
  assert.equal(result.books.find((book) => book.id === 'paper-ai')?.summary, 'AI summary');
  assert.deepEqual(result.removedBooks, []);
});

test('AI-normalized duplicate stays isolated from unnormalized metadata', () => {
  const result = deduplicateExactBooks([
    paper({
      id: 'existing-metadata',
      title: 'Same title',
      author: 'Same author',
      category: 'Văn học',
      publisher: 'NXB Trẻ',
      summary: 'Tóm tắt có sẵn',
      cover_url: 'https://example.test/cover.jpg',
      is_ai_normalized: false,
    }),
    paper({
      id: 'ai-metadata',
      title: 'Same title',
      author: 'Same author',
      category: 'NONE',
      publisher: 'NONE',
      summary: 'NONE',
      cover_url: 'NONE',
      is_ai_normalized: true,
    }),
  ]);

  assert.equal(result.books.length, 2);
  const existing = result.books.find((book) => book.id === 'existing-metadata');
  const ai = result.books.find((book) => book.id === 'ai-metadata');
  assert.equal(existing?.category, 'Văn học');
  assert.equal(existing?.publisher, 'NXB Trẻ');
  assert.equal(existing?.summary, 'Tóm tắt có sẵn');
  assert.equal(existing?.cover_url, 'https://example.test/cover.jpg');
  assert.equal(ai?.category, 'NONE');
  assert.equal(ai?.publisher, 'NONE');
});

test('a unique ebook-paper match reuses AI metadata on both records', () => {
  const paperBook = paper({ ai_normalized_fields: ['title', 'publisher'] });
  const ebookBook = ebook();

  const result = reconcileEbookPairs([paperBook], [ebookBook]);

  assert.equal(result.pairedCount, 1);
  assert.equal(result.reusedAiMetadataCount, 1);
  assert.equal(result.ebooks[0].pairedBookId, paperBook.id);
  assert.equal(result.ebooks[0].title, paperBook.title);
  assert.equal(result.ebooks[0].summary, paperBook.summary);
  assert.equal(result.ebooks[0].is_ai_normalized, true);
  assert.equal(result.books[0].is_ai_normalized, true);
  assert.deepEqual(result.ebooks[0].ai_normalized_fields, ['title', 'publisher']);
  assert.deepEqual(result.books[0].ai_normalized_fields, ['title', 'publisher']);
});

test('already-normalized matches persist their pair link and merge only matching field markers', () => {
  const paperBook = paper({ ai_normalized_fields: ['title', 'publisher'] });
  const ebookBook = ebook({
    title: paperBook.title,
    author: paperBook.author,
    category: paperBook.category,
    publisher: paperBook.publisher,
    summary: paperBook.summary,
    cover_url: paperBook.cover_url,
    is_ai_normalized: true,
    ai_normalized_fields: ['author'],
  });

  const result = reconcileEbookPairs([paperBook], [ebookBook]);

  assert.equal(result.pairedCount, 1);
  assert.equal(result.ebooks[0].pairedBookId, paperBook.id);
  assert.deepEqual(result.ebooks[0].ai_normalized_fields, ['author', 'title', 'publisher']);
  assert.deepEqual(result.books[0].ai_normalized_fields, ['title', 'publisher', 'author']);
});

test('removing a paired paper book clears the stale link and can pair the ebook to its replacement', () => {
  const replacementPaper = paper({ id: 'paper-replacement' });
  const result = reconcileEbookPairs(
    [replacementPaper],
    [ebook({ pairedBookId: 'paper-removed' })],
  );

  assert.equal(result.ebooks[0].pairedBookId, replacementPaper.id);
  assert.equal(result.pairedCount, 1);
});

test('ambiguous matches stay unpaired while conflicting AI metadata keeps the unique pair without overwriting', () => {
  const ebookBook = ebook();
  const ambiguous = reconcileEbookPairs(
    [paper({ id: 'paper-a' }), paper({ id: 'paper-b' })],
    [ebookBook],
  );
  assert.equal(ambiguous.pairedCount, 0);
  assert.equal(ambiguous.ebooks[0].pairedBookId, undefined);

  const conflict = reconcileEbookPairs(
    [paper({ summary: 'Sách giấy summary' })],
    [ebook({
      title: 'Dế mèn phiêu lưu ký',
      author: 'Tô Hoài',
      is_ai_normalized: true,
      summary: 'Ebook summary',
      pairedBookId: 'paper-removed',
    })],
  );
  assert.equal(conflict.conflictCount, 1);
  assert.equal(conflict.pairedCount, 1);
  assert.equal(conflict.ebooks[0].pairedBookId, 'paper-1');
  assert.equal(conflict.books[0].summary, 'Sách giấy summary');
  assert.equal(conflict.ebooks[0].summary, 'Ebook summary');
});

test('a volume-marked filename does not pair with a different unnumbered volume', () => {
  const result = reconcileEbookPairs(
    [paper({ title: 'Foundation', author: 'Isaac Asimov' })],
    [ebook({
      title: 'Foundation 2',
      author: 'Isaac Asimov',
      filePath: 'Foundation 2.epub',
    })],
  );

  assert.equal(result.pairedCount, 0);
  assert.equal(result.ebooks[0].pairedBookId, undefined);
});

test('ebook scanning imports EPUB embedded metadata, accepts PDF, and ignores unsupported formats', () => {
  const books = mergeScannedEbookFiles(
    [],
    ['Library/embedded.epub', 'Library/sample.pdf', 'Library/ignored.mobi'],
    'Library',
    [],
    {
      'embedded.epub': {
        title: 'Tựa sách từ OPF',
        author: 'Tác giả OPF',
        publisher: 'Nhà xuất bản',
        category: 'Văn học',
        summary: 'Tóm tắt OPF',
        coverUrl: 'https://example.test/cover.png',
      },
    },
    { 'Library/embedded.epub': 12345 },
  );

  assert.equal(books.length, 2);
  const epubBook = books.find((b) => b.format === 'epub');
  const pdfBook = books.find((b) => b.format === 'pdf');
  assert.ok(epubBook);
  assert.ok(pdfBook);
  assert.equal(epubBook.title, 'Tựa sách từ OPF');
  assert.equal(epubBook.author, 'Tác giả OPF');
  assert.equal(epubBook.fileModifiedAt, 12345);
  assert.equal(isEpubMetadataComplete(epubBook), true);
  assert.ok(getEpubMetadataSignature(epubBook).includes('https://example.test/cover.png'));
  assert.equal(pdfBook.filePath, 'sample.pdf');
  assert.equal(pdfBook.metadataWritebackStatus, undefined);
});

test('unchanged EPUB scans preserve JSON records while additions and removals are detected', () => {
  const existing = ebook({ is_ai_normalized: true, fileModifiedAt: 123, lastOpenedAt: 456 });
  const rescanned = mergeScannedEbookFiles(
    [existing],
    [existing.filePath],
    'Library',
    [],
    {},
    { [existing.filePath]: 123 },
  );
  const withAddedFile = mergeScannedEbookFiles(
    [existing],
    [existing.filePath, 'New book.epub'],
    'Library',
    [],
    {},
    { [existing.filePath]: 123 },
  );
  const withMissingFile = mergeScannedEbookFiles([existing], [], 'Library');

  assert.equal(areEbookBookListsEqual([existing], rescanned), true);
  assert.equal(rescanned[0].lastOpenedAt, 456);
  assert.equal(areEbookBookListsEqual([existing], withAddedFile), false);
  assert.equal(areEbookBookListsEqual([existing], withMissingFile), false);
});

test('changed EPUB metadata imports only changed fields and clears their AI markers', () => {
  const existing = ebook({
    title: 'Dế mèn phiêu lưu ký',
    is_ai_normalized: true,
    ai_normalized_fields: ['title', 'author', 'summary'],
    fileModifiedAt: 123,
    author: 'Tô Hoài',
    category: 'Văn học',
    publisher: 'NXB Kim Đồng',
    summary: 'Bản tóm tắt',
    cover_url: 'https://example.test/cover.png',
  });
  existing.metadataWritebackSignature = getEpubMetadataSignature(existing);
  const scanned = mergeScannedEbookFiles(
    [existing],
    [existing.filePath],
    'Library',
    [],
    {
      [existing.filePath]: {
        title: 'Tựa sách đã cập nhật',
        author: existing.author,
        category: existing.category,
        publisher: existing.publisher,
        summary: existing.summary,
        coverUrl: existing.cover_url,
      },
    },
    { [existing.filePath]: 456 },
  );

  assert.equal(scanned[0].title, 'Tựa sách đã cập nhật');
  assert.equal(scanned[0].is_ai_normalized, true);
  assert.deepEqual(scanned[0].ai_normalized_fields, ['author', 'summary']);
  assert.equal(scanned[0].metadataWritebackStatus, 'synced');
});

test('EPUB timestamp-only changes preserve AI markers when metadata matches the sync baseline', () => {
  const existing = ebook({
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    category: 'Văn học',
    publisher: 'NXB Kim Đồng',
    summary: 'Bản tóm tắt',
    cover_url: 'https://example.test/cover.png',
    is_ai_normalized: true,
    ai_normalized_fields: ['title', 'author', 'summary'],
    fileModifiedAt: 123,
  });
  existing.metadataWritebackSignature = getEpubMetadataSignature(existing);
  const scanned = mergeScannedEbookFiles(
    [existing],
    [existing.filePath],
    'Library',
    [],
    {
      [existing.filePath]: {
        title: existing.title,
        author: existing.author,
        category: existing.category,
        publisher: existing.publisher,
        summary: existing.summary,
        coverUrl: existing.cover_url,
      },
    },
    { [existing.filePath]: 456 },
  );

  assert.deepEqual(scanned[0].ai_normalized_fields, ['title', 'author', 'summary']);
  assert.equal(scanned[0].metadataWritebackStatus, 'synced');
});

test('JSON-only metadata changes are preserved when an EPUB rescan finds no metadata change', () => {
  const existing = ebook({
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    category: 'Văn học',
    publisher: 'NXB Kim Đồng',
    summary: 'Bản tóm tắt cũ',
    cover_url: 'https://example.test/cover.png',
    fileModifiedAt: 123,
  });
  existing.metadataWritebackSignature = getEpubMetadataSignature(existing);
  const jsonUpdated = { ...existing, publisher: 'NXB cập nhật' };
  const scanned = mergeScannedEbookFiles(
    [jsonUpdated],
    [jsonUpdated.filePath],
    'Library',
    [],
    {
      [jsonUpdated.filePath]: {
        title: jsonUpdated.title,
        author: jsonUpdated.author,
        category: jsonUpdated.category,
        publisher: existing.publisher,
        summary: existing.summary,
        coverUrl: existing.cover_url,
      },
    },
    { [jsonUpdated.filePath]: 456 },
  );

  assert.equal(scanned[0].publisher, 'NXB cập nhật');
  assert.equal(scanned[0].metadataWritebackStatus, 'pending');
});

test('EPUB scan uses filename title and author as fallback and keeps OPF metadata authoritative', () => {
  const books = mergeScannedEbookFiles(
    [],
    ['Library/Kinh van hoa 10 Nguyen Nhat Anh.epub', 'Library/Novel Name - File Author.epub'],
    'Library',
    [],
    {
      'Novel Name - File Author.epub': {
        title: 'Official Book Title - Official Author',
        author: 'Official Author',
      },
    },
  );

  assert.equal(books[0].title, 'Kinh van hoa 10');
  assert.equal(books[0].author, 'Nguyen Nhat Anh');
  assert.equal(books[1].title, 'Official Book Title');
  assert.equal(books[1].author, 'Official Author');
});

test('duplicate scan does not group different volumes after EPUB filename normalization', async () => {
  const books = mergeScannedEbookFiles(
    [],
    [
      'Library/Kinh van hoa 10 Nguyen Nhat Anh.epub',
      'Library/Kinh van hoa 19 Nguyen Nhat Anh.epub',
    ],
    'Library',
  );

  assert.equal(books[0].title, 'Kinh van hoa 10');
  assert.equal(books[1].title, 'Kinh van hoa 19');
  assert.deepEqual(await groupDuplicateBooksAsync(books), []);
  const trueDuplicates = mergeScannedEbookFiles(
    [],
    [
      'Library/FolderA/De men phieu luu ky - To Hoai.epub',
      'Library/FolderB/De men phieu luu ky - To Hoai.epub',
    ],
    'Library',
  );
  assert.equal((await groupDuplicateBooksAsync(trueDuplicates)).length, 1);
  assert.deepEqual(
    parseEbookFilenameMetadata('Library/Vang bong mot thoi - Nguyen Tuan.epub'),
    { title: 'Vang bong mot thoi', author: 'Nguyen Tuan' },
  );
});

test('duplicate groups exclude AI-normalized records and still group unnormalized duplicates', async () => {
  const filenameBased = ebook({
    id: 'ebook-filename',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    category: 'Văn học',
    publisher: 'NXB Kim Đồng',
    cover_url: 'https://example.test/cover.jpg',
  });
  const normalized = ebook({
    id: 'ebook-normalized',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    is_ai_normalized: true,
  });
  const secondRaw = ebook({
    id: 'ebook-raw-copy',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    filePath: 'De men phieu luu ky copy.epub',
  });

  const groups = await groupDuplicateBooksAsync([filenameBased, normalized, secondRaw]);

  assert.equal(groups.length, 1);
  assert.deepEqual(new Set(groups[0].books.map((book) => book.id)), new Set([filenameBased.id, secondRaw.id]));
});

test('duplicate groups exclude paired records and caller-specified paired paper books', async () => {
  const paired = ebook({
    id: 'ebook-paired',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    pairedBookId: 'paper-paired',
  });
  const unpaired = ebook({
    id: 'ebook-unpaired',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    filePath: 'De men unpaired.epub',
  });
  const unpairedCopy = ebook({
    id: 'ebook-unpaired-copy',
    title: 'Dế mèn phiêu lưu ký',
    author: 'Tô Hoài',
    filePath: 'De men unpaired copy.epub',
  });

  const groups = await groupDuplicateBooksAsync(
    [unpaired, paired, unpairedCopy],
    undefined,
    undefined,
    undefined,
  );

  assert.equal(groups.length, 1);
  assert.deepEqual(new Set(groups[0].books.map((book) => book.id)), new Set([unpaired.id, unpairedCopy.id]));
  assert.equal(isAiNormalizedPair(paired, paper()), true);
  assert.equal(isAiNormalizedPair(paired, paper({ is_ai_normalized: false })), false);

  const pairedPaper = paper({ id: 'paper-paired', is_ai_normalized: false });
  const paperCopy = paper({ id: 'paper-copy', is_ai_normalized: false });
  assert.deepEqual(
    await groupDuplicateBooksAsync([pairedPaper, paperCopy], undefined, undefined, undefined, [pairedPaper.id]),
    [],
  );
});

test('folder reconciliation detects JSON-deleted files but leaves new and blocked EPUBs alone', () => {
  const orphanedPaths = getEbookFilesRemovedFromLibrary({
    books: [ebook({ filePath: 'Kept.epub' })],
    blockedFiles: ['Blocked.epub'],
    knownFilePaths: ['Kept.epub', 'Removed-from-json.epub', 'Blocked.epub'],
  }, [
    'Library/Kept.epub',
    'Library/Removed-from-json.epub',
    'Library/Blocked.epub',
    'Library/New-book.epub',
  ], 'Library');

  assert.deepEqual(orphanedPaths, ['Removed-from-json.epub']);
});

test('metadata writeback requires all six fields, including a cover result', () => {
  assert.equal(isEpubMetadataComplete(ebook()), false);
  assert.equal(isEpubMetadataComplete(ebook({
    publisher: 'NXB',
    category: 'Văn học',
    summary: 'Đã tóm tắt',
    cover_url: 'NONE',
  })), true);
});

test('explicit NONE metadata is complete and will not be retried as empty data', () => {
  const withSentinels = ebook({
    publisher: 'NONE',
    category: 'NONE',
    summary: 'NONE',
    cover_url: 'NONE',
  });
  const withEmptyFields = {
    ...withSentinels,
    publisher: '',
    category: '',
    summary: '',
    cover_url: '',
  };
  assert.equal(isEpubMetadataComplete(withSentinels), true);
  assert.equal(
    getEpubMetadataSignature(withSentinels),
    getEpubMetadataSignature(withEmptyFields),
  );
});

test('ebook metadata and duplicate exclusions persist in the library JSON and migrate old files', async () => {
  const storageValues = new Map<string, string>();
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storageValues.get(key) ?? null,
      setItem: (key: string, value: string) => storageValues.set(key, value),
    },
  });

  try {
    storageValues.set('ebook_library_web_v1', JSON.stringify({
      schemaVersion: 3,
      updatedAt: 1,
      books: [ebook()],
      blockedFiles: [],
    }));
    assert.deepEqual((await loadEbookLibrary('')).ignoredDuplicatePairs, []);

    await saveEbookLibrary('', [ebook({
      category: 'NONE',
      publisher: 'NONE',
      summary: 'NONE',
      cover_url: 'NONE',
      is_ai_normalized: true,
      ai_normalized_fields: ['title', 'author', 'summary'],
      lastOpenedAt: 456,
      hasAudioBook: true,
    })], [], [], ['Known.epub']);
    const sentinelLibrary = await loadEbookLibrary('');
    assert.equal(sentinelLibrary.books[0].category, 'NONE');
    assert.equal(sentinelLibrary.books[0].publisher, 'NONE');
    assert.equal(sentinelLibrary.books[0].summary, 'NONE');
    assert.equal(sentinelLibrary.books[0].cover_url, 'NONE');
    assert.deepEqual(sentinelLibrary.books[0].ai_normalized_fields, ['title', 'author', 'summary']);
    assert.equal(sentinelLibrary.books[0].lastOpenedAt, 456);
    assert.equal(sentinelLibrary.books[0].hasAudioBook, true);
    assert.deepEqual(sentinelLibrary.knownFilePaths, ['Known.epub']);

    const firstDuplicate = ebook({ title: 'Repeated title', author: 'Same author' });
    const secondDuplicate = ebook({
      id: 'ebook-2',
      title: 'Repeated title',
      author: 'Same author',
      filePath: 'Repeated title copy.epub',
    });
    const duplicateSignatures = getBookPairSignatures(firstDuplicate, secondDuplicate);
    await saveEbookLibrary('', [firstDuplicate], [], duplicateSignatures);
    await saveEbookLibrary('', [ebook({ title: 'Updated title' })]);

    const savedLibrary = await loadEbookLibrary('');
    assert.equal(savedLibrary.books[0].title, 'Updated title');
    assert.deepEqual(savedLibrary.ignoredDuplicatePairs, duplicateSignatures);
    assert.deepEqual(savedLibrary.knownFilePaths, ['Known.epub']);
    assert.deepEqual(
      await groupDuplicateBooksAsync(
        [firstDuplicate, secondDuplicate],
        undefined,
        new Set(savedLibrary.ignoredDuplicatePairs),
      ),
      [],
    );
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('mergeEbookRecords splits metadata, reader progress, and audio fields independently and flags two-device AI conflicts', () => {
  const phoneBook = ebook({
    id: 'phone-id',
    title: 'Tiêu Đề Trên Phone',
    author: 'Tác giả A',
    is_ai_normalized: true,
    metadataUpdatedAt: 2000,
    metadataUpdatedBy: 'phone01',
    lastLocator: 'epubcfi(/6/4!/2)',
    lastProgress: 0.4,
    lastReaderUpdatedAt: 9000,
    lastOpenedAt: 9100,
    hasAudioBook: false,
    audioBookUpdatedAt: 1000,
    audioBookUpdatedBy: 'phone01',
    fileAvailable: true,
  });

  const tabletBook = ebook({
    id: 'tablet-id',
    title: 'Tiêu Đề Trên Tablet',
    author: 'Tác giả A',
    is_ai_normalized: true,
    metadataUpdatedAt: 5000,
    metadataUpdatedBy: 'tablet01',
    lastLocator: 'epubcfi(/6/2!/2)',
    lastProgress: 0.1,
    lastReaderUpdatedAt: 3000,
    lastOpenedAt: 3000,
    hasAudioBook: true,
    audioBookUpdatedAt: 7000,
    audioBookUpdatedBy: 'tablet01',
    isCompleted: true,
    completedAt: 8500,
    fileAvailable: true,
  });

  const merged = mergeEbookRecords(phoneBook, tabletBook);
  // Metadata comes from tablet (5000 > 2000), flagged as conflict since both AI-normalized differently on two devices
  assert.equal(merged.title, 'Tiêu Đề Trên Tablet');
  assert.equal(merged.metadataConflict, true);
  // Reader position comes from phone (9000 > 3000), completion remains monotonic
  assert.equal(merged.lastLocator, 'epubcfi(/6/4!/2)');
  assert.equal(merged.lastProgress, 0.4);
  assert.equal(merged.isCompleted, true);
  assert.equal(merged.completedAt, 8500);
  // Audio comes from tablet (7000 > 1000)
  assert.equal(merged.hasAudioBook, true);
  assert.equal(merged.audioBookUpdatedBy, 'tablet01');
});

test('mergeEbookLibrarySnapshots merges Phone, Tablet, and Legacy safely, respects tombstones, and verifies legacy cleanup', () => {
  const legacyLib: EbookLibraryFile = {
    schemaVersion: 6,
    updatedAt: 999999,
    books: [
      ebook({ id: 'leg-1', title: 'Sách Cổ 1', filePath: 'sach1.epub', created_at: 1000, updated_at: 1000 }),
      ebook({ id: 'leg-2', title: 'Sách Bị Xóa', filePath: 'deleted.epub', created_at: 1000, updated_at: 1000 }),
    ],
    blockedFiles: ['bad.epub'],
    ignoredDuplicatePairs: ['id1::id2'],
  };

  const tabletLib: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 5000,
    deviceId: 'tablet01',
    deviceName: 'Galaxy Tab',
    books: [
      ebook({ id: 'tab-1', title: 'Sách Cổ 1', filePath: 'sach1.epub', created_at: 1000, metadataUpdatedAt: 1000 }),
      ebook({ id: 'tab-3', title: 'Sách Mới Chưa Sync', filePath: 'remote_only.epub', created_at: 4000, metadataUpdatedAt: 4000 }),
    ],
    blockedFiles: ['bad.epub'],
    ignoredDuplicatePairs: ['id1::id2'],
    deletedBooks: {
      'deleted.epub': { filePath: 'deleted.epub', deletedAt: 2000, deletedBy: 'tablet01' },
    },
  };

  const phoneLib: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 4500,
    deviceId: 'phone01',
    deviceName: 'Pixel Phone',
    books: [
      ebook({ id: 'ph-1', title: 'Sách Cổ 1', filePath: 'sach1.epub', created_at: 1000, metadataUpdatedAt: 1000 }),
    ],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
    knownFilePaths: ['sach1.epub'],
  };

  const mergedResult = mergeEbookLibrarySnapshots([
    { fileName: 'ebook-library.json', library: legacyLib, isLegacy: true },
    { fileName: 'ebook-library_Galaxy_Tab_tablet01.json', library: tabletLib, isCurrentDevice: false },
    { fileName: 'ebook-library_Pixel_Phone_phone01.json', library: phoneLib, isCurrentDevice: true },
  ]);

  assert.equal(mergedResult.library.books.length, 2);
  assert.ok(mergedResult.library.books.some((b: EbookRecord) => b.filePath === 'sach1.epub'));
  assert.ok(mergedResult.library.books.some((b: EbookRecord) => b.filePath === 'remote_only.epub'));
  assert.equal(mergedResult.remoteFilePaths.has('remote_only.epub'), true);

  // When scanning phone folder without remote_only.epub, pendingRemotePaths retains it with fileAvailable: false
  const afterScan = mergeScannedEbookFiles(
    mergedResult.library.books,
    ['KhoSach/sach1.epub', 'KhoSach/deleted.epub'],
    'KhoSach',
    mergedResult.library.blockedFiles,
    {},
    {},
    {
      pendingRemotePaths: mergedResult.remoteFilePaths,
      deletedBooks: mergedResult.library.deletedBooks,
    },
  );
  const pendingBook = afterScan.find((b) => b.filePath === 'remote_only.epub');
  assert.ok(pendingBook);
  assert.equal(pendingBook.fileAvailable, false);
  // Tombstoned deleted.epub is NOT re-added on scan, and getTombstonedLocalFilesToDelete schedules local deletion
  assert.equal(afterScan.some((b) => b.filePath === 'deleted.epub'), false);
  assert.deepEqual(
    getTombstonedLocalFilesToDelete(
      mergedResult.library.deletedBooks,
      ['KhoSach/sach1.epub', 'KhoSach/deleted.epub'],
      'KhoSach',
      afterScan,
    ),
    ['deleted.epub'],
  );

  // Legacy deletion check: passes only when readBack has all non-tombstoned metadata, blockedFiles, and ignoredPairs
  const safeDeviceLib: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 6000,
    books: afterScan,
    blockedFiles: mergedResult.library.blockedFiles,
    ignoredDuplicatePairs: mergedResult.library.ignoredDuplicatePairs,
    deletedBooks: mergedResult.library.deletedBooks,
  };
  assert.equal(canSafelyDeleteLegacyLibraryFile(legacyLib, safeDeviceLib, safeDeviceLib), true);

  const incompleteReadBack: EbookLibraryFile = {
    ...safeDeviceLib,
    blockedFiles: [],
  };
  assert.equal(canSafelyDeleteLegacyLibraryFile(legacyLib, safeDeviceLib, incompleteReadBack), false);
});


test('reconcileEbookPairs preserves exact object references and metadataWritebackStatus on repeat scans', () => {
  const bothAiPaper = paper({
    id: 'paper-both-ai',
    updated_at: 1000,
    ai_normalized_fields: ['title', 'author', 'category', 'publisher', 'summary', 'cover_url'],
  });
  const bothAiEbook = ebook({
    id: 'ebook-both-ai',
    pairedBookId: 'paper-both-ai',
    title: bothAiPaper.title,
    author: bothAiPaper.author,
    category: bothAiPaper.category,
    publisher: bothAiPaper.publisher,
    summary: bothAiPaper.summary,
    cover_url: bothAiPaper.cover_url,
    is_ai_normalized: true,
    ai_normalized_fields: ['cover_url', 'summary', 'publisher', 'category', 'author', 'title'],
    metadataWritebackStatus: 'synced',
    updated_at: 1000,
  });

  const paperAiOnly = paper({
    id: 'paper-ai-source',
    title: 'Số đỏ',
    author: 'Vũ Trọng Phụng',
    is_ai_normalized: true,
    updated_at: 2000,
  });
  const unnormalizedEbookSynced = ebook({
    id: 'ebook-from-paper',
    pairedBookId: 'paper-ai-source',
    title: paperAiOnly.title,
    author: paperAiOnly.author,
    category: paperAiOnly.category,
    publisher: paperAiOnly.publisher,
    summary: paperAiOnly.summary,
    cover_url: paperAiOnly.cover_url,
    is_ai_normalized: false,
    filePath: 'So do - Vu Trong Phung.epub',
    metadataWritebackStatus: 'synced',
    updated_at: 2000,
  });

  const unnormalizedPaper = paper({
    id: 'paper-unnormalized',
    title: 'Tắt đèn',
    author: 'Ngô Tất Tố',
    is_ai_normalized: false,
    updated_at: 3000,
  });
  const ebookAiOnly = ebook({
    id: 'ebook-ai-source',
    pairedBookId: 'paper-unnormalized',
    title: unnormalizedPaper.title,
    author: unnormalizedPaper.author,
    category: unnormalizedPaper.category,
    publisher: unnormalizedPaper.publisher,
    summary: unnormalizedPaper.summary,
    cover_url: unnormalizedPaper.cover_url,
    is_ai_normalized: true,
    filePath: 'Tat den - Ngo Tat To.epub',
    metadataWritebackStatus: 'synced',
    updated_at: 3000,
  });

  const conflictPaper = paper({
    id: 'paper-conflict',
    title: 'Chí Phèo',
    author: 'Nam Cao',
    summary: 'Paper conflict summary',
    updated_at: 4000,
  });
  const conflictEbook = ebook({
    id: 'ebook-conflict',
    pairedBookId: 'paper-conflict',
    title: 'Chí Phèo',
    author: 'Nam Cao',
    summary: 'Ebook conflict summary',
    is_ai_normalized: true,
    filePath: 'Chi Pheo - Nam Cao.epub',
    metadataWritebackStatus: 'synced',
    updated_at: 4000,
  });

  const unpairedBothRawPaper = paper({
    id: 'paper-both-raw',
    title: 'Lão Hạc',
    author: 'Nam Cao',
    is_ai_normalized: false,
    updated_at: 5000,
  });
  const pairedBothRawEbook = ebook({
    id: 'ebook-both-raw',
    pairedBookId: 'paper-both-raw',
    title: unpairedBothRawPaper.title,
    author: unpairedBothRawPaper.author,
    category: unpairedBothRawPaper.category,
    publisher: unpairedBothRawPaper.publisher,
    summary: unpairedBothRawPaper.summary,
    cover_url: unpairedBothRawPaper.cover_url,
    is_ai_normalized: false,
    filePath: 'Lao Hac - Nam Cao.epub',
    metadataWritebackStatus: 'synced',
    updated_at: 5000,
  });

  const initialBooks = [bothAiPaper, paperAiOnly, unnormalizedPaper, conflictPaper, unpairedBothRawPaper];
  const initialEbooks = [bothAiEbook, unnormalizedEbookSynced, ebookAiOnly, conflictEbook, pairedBothRawEbook];

  const firstRun = reconcileEbookPairs(initialBooks, initialEbooks);
  assert.equal(firstRun.pairedCount, 0);
  // Pair 2 and Pair 3 reuse AI status from their partner on first reconciliation; Pair 1, 4, and 5 are untouched.
  assert.equal(firstRun.reusedAiMetadataCount, 2);
  assert.equal(firstRun.conflictCount, 1);

  assert.equal(firstRun.books[0], bothAiPaper);
  assert.equal(firstRun.ebooks[0], bothAiEbook);
  assert.equal(firstRun.books[1], paperAiOnly);
  assert.equal(firstRun.ebooks[2], ebookAiOnly);
  assert.equal(firstRun.books[3], conflictPaper);
  assert.equal(firstRun.ebooks[3], conflictEbook);
  assert.equal(firstRun.books[4], unpairedBothRawPaper);
  assert.equal(firstRun.ebooks[4], pairedBothRawEbook);

  // Subsequent runs with the reconciled arrays must perform zero changes and keep every object reference intact.
  const secondRun = reconcileEbookPairs(firstRun.books, firstRun.ebooks);
  assert.equal(secondRun.pairedCount, 0);
  assert.equal(secondRun.reusedAiMetadataCount, 0);
  assert.equal(secondRun.conflictCount, 1);
  secondRun.books.forEach((book, index) => {
    assert.equal(book, firstRun.books[index]);
  });
  secondRun.ebooks.forEach((item, index) => {
    assert.equal(item, firstRun.ebooks[index]);
  });
});

test('synchronous ebook cache hydrates attached folders immediately and ignores disconnected or mismatched folders', async () => {
  const storageValues = new Map<string, string>();
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storageValues.get(key) ?? null,
      setItem: (key: string, value: string) => storageValues.set(key, value),
      removeItem: (key: string) => storageValues.delete(key),
    },
  });

  try {
    const cachedRecord = ebook({ id: 'ebook-cached', title: 'Sách Đã Lưu' });
    saveCachedEbookLibrary('content://folder-a', [cachedRecord]);

    assert.equal(loadCachedEbookLibrary({ folderName: '', fileNames: [] }).length, 0);
    assert.equal(
      loadCachedEbookLibrary({ folderName: 'Folder B', fileNames: ['b.epub'], folderUri: 'content://folder-b' }).length,
      0,
    );

    const hydrated = loadCachedEbookLibrary({
      folderName: 'Folder A',
      fileNames: [],
      folderUri: 'content://folder-a',
    });
    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].id, 'ebook-cached');

    storageValues.delete('ebook_library_cache_v1');
    storageValues.set('local_ebook_selection_v1', JSON.stringify({
      folderName: 'WebFolder',
      fileNames: ['De men phieu luu ky - To Hoai.epub'],
    }));
    await saveEbookLibrary('', [ebook({ id: 'ebook-web', title: 'Web Ebook' })], [], []);

    const webHydrated = loadCachedEbookLibrary({
      folderName: 'WebFolder',
      fileNames: ['De men phieu luu ky - To Hoai.epub'],
    });
    assert.equal(webHydrated.length, 1);
    assert.equal(webHydrated[0].id, 'ebook-web');
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
  }
});

test('mergeEbookRecords clears metadataConflict when explicitly resolved with a newer timestamp', () => {
  const conflicted = ebook({
    id: 'eb-1',
    title: 'Tên A',
    metadataUpdatedAt: 1000,
    metadataUpdatedBy: 'devA',
    is_ai_normalized: true,
    metadataConflict: true,
  });
  const resolved = ebook({
    id: 'eb-1',
    title: 'Tên chuẩn',
    metadataUpdatedAt: 2000,
    metadataUpdatedBy: 'devB',
    is_ai_normalized: true,
    metadataConflict: false,
  });

  const merged = mergeEbookRecords(conflicted, resolved);
  assert.equal(merged.title, 'Tên chuẩn');
  assert.equal(merged.metadataConflict, false);
});

test('mergeScannedEbookFiles marks synced EPUB as pending (not error) when mtime changes without extracted metadata', () => {
  const existing = ebook({
    id: 'eb-sync',
    filePath: 'Test Book.epub',
    format: 'epub',
    fileModifiedAt: 1000,
    metadataWritebackStatus: 'synced',
  });
  const merged = mergeScannedEbookFiles(
    [existing],
    ['Folder/Test Book.epub'],
    'Folder',
    [],
    {},
    { 'Folder/Test Book.epub': 2000 },
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].fileAvailable, true);
  assert.equal(merged[0].metadataWritebackStatus, 'pending');
});

test('canSafelyDeleteLegacyLibraryFile checks metadata and reading progress integrity', () => {
  const legacyBook = ebook({
    id: 'eb-leg',
    filePath: 'Books/Classic.epub',
    title: 'Classic',
    is_ai_normalized: true,
    pairedBookId: 'paper-1',
    lastLocator: 'epubcfi(/6/4!/2)',
    lastReaderUpdatedAt: 2000,
    metadataUpdatedAt: 2000,
  });
  const legacyLib = {
    schemaVersion: 6,
    updatedAt: 2000,
    books: [legacyBook],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
  };
  const missingLocatorReadBack = {
    schemaVersion: 7,
    updatedAt: 2000,
    books: [{ ...legacyBook, lastLocator: undefined, lastReaderUpdatedAt: 1000 }],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
  };
  const completeReadBack = {
    schemaVersion: 7,
    updatedAt: 3000,
    books: [legacyBook],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
  };

  assert.equal(
    canSafelyDeleteLegacyLibraryFile(legacyLib, missingLocatorReadBack, missingLocatorReadBack),
    false,
  );
  assert.equal(
    canSafelyDeleteLegacyLibraryFile(legacyLib, completeReadBack, completeReadBack),
    true,
  );
});

test('mergeScannedEbookFiles heals stale/recoverable EPUB writeback errors while preserving invalid_archive errors', () => {
  const baseFields = {
    title: 'Miếng Ngon Hà Nội',
    author: 'Vũ Bằng',
    publisher: 'NXB Văn Học',
    category: 'Văn học Việt Nam',
    summary: 'Tóm tắt sách',
    cover_url: 'https://example.com/cover.jpg',
    format: 'epub' as const,
    fileModifiedAt: 1000,
  };
  const matchingErrorBook = ebook({
    ...baseFields,
    id: 'eb-heal-synced',
    filePath: 'Mieng Ngon.epub',
    metadataWritebackStatus: 'error',
    metadataWritebackError: '[io_error] Transient error',
  });
  const emptyErrorBook = ebook({
    ...baseFields,
    id: 'eb-heal-empty',
    filePath: 'Empty Error.epub',
    metadataWritebackStatus: 'error',
    metadataWritebackError: '',
  });
  const corruptErrorBook = ebook({
    ...baseFields,
    id: 'eb-keep-corrupt',
    filePath: 'Corrupt.epub',
    metadataWritebackStatus: 'error',
    metadataWritebackError: '[invalid_archive] Cấu trúc tệp EPUB/OPF không hợp lệ để cập nhật metadata.',
  });

  const merged = mergeScannedEbookFiles(
    [matchingErrorBook, emptyErrorBook, corruptErrorBook],
    ['Folder/Mieng Ngon.epub', 'Folder/Empty Error.epub', 'Folder/Corrupt.epub'],
    'Folder',
    [],
    {
      'Mieng Ngon.epub': {
        title: baseFields.title,
        author: baseFields.author,
        publisher: baseFields.publisher,
        category: baseFields.category,
        summary: baseFields.summary,
        coverUrl: baseFields.cover_url,
      },
    },
    {
      'Folder/Mieng Ngon.epub': 1000,
      'Folder/Empty Error.epub': 1000,
      'Folder/Corrupt.epub': 1000,
    },
  );

  const byId = new Map(merged.map((item) => [item.id, item]));
  assert.equal(byId.get('eb-heal-synced')?.metadataWritebackStatus, 'synced');
  assert.equal(byId.get('eb-heal-synced')?.metadataWritebackError, undefined);
  assert.equal(byId.get('eb-heal-empty')?.metadataWritebackStatus, 'pending');
  assert.equal(byId.get('eb-heal-empty')?.metadataWritebackError, undefined);
  assert.equal(byId.get('eb-keep-corrupt')?.metadataWritebackStatus, 'error');
});

test('mergeEbookRecords preserves hasAudioBook on tied timestamps unless cleaned', () => {
  const withoutAudio = ebook({
    id: 'eb-1',
    hasAudioBook: false,
  });
  const withAudio = ebook({
    id: 'eb-1',
    hasAudioBook: true,
    audioBookLocalStatus: 'ready',
  });
  assert.equal(mergeEbookRecords(withoutAudio, withAudio).hasAudioBook, true);
  assert.equal(mergeEbookRecords(withAudio, withoutAudio).hasAudioBook, true);

  const cleaned = ebook({
    id: 'eb-1',
    hasAudioBook: false,
    audioBookCleanedAt: 5000,
  });
  assert.equal(mergeEbookRecords(withAudio, cleaned).hasAudioBook, false);
});

test('canSafelyDeleteLegacyLibraryFile checks hasAudioBook, isCompleted, and completedAt integrity', () => {
  const legacyBook = ebook({
    id: 'eb-audio-leg',
    filePath: 'Books/Audio.epub',
    title: 'Audio Book',
    hasAudioBook: true,
    isCompleted: true,
    completedAt: 123456,
  });
  const legacyLib: EbookLibraryFile = {
    schemaVersion: 6,
    updatedAt: 2000,
    books: [legacyBook],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
  };
  const missingAudio: EbookLibraryFile = {
    ...legacyLib,
    schemaVersion: 7,
    books: [{ ...legacyBook, hasAudioBook: false }],
  };
  const missingCompleted: EbookLibraryFile = {
    ...legacyLib,
    schemaVersion: 7,
    books: [{ ...legacyBook, isCompleted: false }],
  };
  const missingCompletedAt: EbookLibraryFile = {
    ...legacyLib,
    schemaVersion: 7,
    books: [{ ...legacyBook, completedAt: undefined }],
  };
  const complete: EbookLibraryFile = {
    ...legacyLib,
    schemaVersion: 7,
    books: [legacyBook],
  };

  assert.equal(canSafelyDeleteLegacyLibraryFile(legacyLib, missingAudio, missingAudio), false);
  assert.equal(canSafelyDeleteLegacyLibraryFile(legacyLib, missingCompleted, missingCompleted), false);
  assert.equal(canSafelyDeleteLegacyLibraryFile(legacyLib, missingCompletedAt, missingCompletedAt), false);
  assert.equal(canSafelyDeleteLegacyLibraryFile(legacyLib, complete, complete), true);
});

test('mergeEbookBookmarks keeps newest edits and honors delete tombstones', () => {
  const local = [
    {
      id: 'bm-1',
      locator: 'epubcfi(/6/4!/2)',
      label: 'Chương 1',
      note: 'Ghi chú cũ',
      progress: 0.1,
      createdAt: 1000,
      updatedAt: 1500,
    },
    {
      id: 'bm-2',
      locator: 'epubcfi(/6/8!/2)',
      label: 'Chương 2',
      progress: 0.3,
      createdAt: 1000,
      updatedAt: 1200,
    },
  ];
  const remote = [
    {
      id: 'bm-1',
      locator: 'epubcfi(/6/4!/2)',
      label: 'Chương 1',
      note: 'Ghi chú mới',
      progress: 0.1,
      createdAt: 1000,
      updatedAt: 2500,
    },
    {
      id: 'bm-2',
      locator: 'epubcfi(/6/8!/2)',
      label: 'Chương 2',
      progress: 0.3,
      createdAt: 1000,
      updatedAt: 3000,
      deleted: true,
    },
  ];

  const merged = mergeEbookBookmarks(local, remote);
  const byId = new Map(merged.map((item) => [item.id, item]));
  assert.equal(byId.get('bm-1')?.note, 'Ghi chú mới');
  assert.equal(byId.get('bm-2')?.deleted, true);
});

test('normalizeSyncedZLibraryQuota strips email-keyed entries and merges daily quota monotonically', () => {
  const normalized = normalizeSyncedZLibraryQuota({
    date: '2026-12-23',
    updatedAt: 2000,
    byAccount: {
      'user@example.com': { downloadsUsed: 9, downloadsLimit: 10, exhausted: true, updatedAt: 2000 },
      '12345678': { downloadsUsed: 4, downloadsLimit: 10, exhausted: false, updatedAt: 2000 },
    },
  });
  assert.ok(normalized);
  assert.equal('user@example.com' in normalized.byAccount, false);
  assert.equal(normalized.byAccount['12345678']?.downloadsUsed, 4);

  const merged = mergeSyncedZLibraryQuota(normalized, {
    date: '2026-12-23',
    updatedAt: 3000,
    byAccount: {
      '12345678': { downloadsUsed: 10, downloadsLimit: 10, exhausted: true, updatedAt: 3000 },
      '87654321': { downloadsUsed: 2, downloadsLimit: 10, exhausted: false, updatedAt: 2500 },
    },
  });
  assert.ok(merged);
  assert.equal(merged.byAccount['12345678']?.downloadsUsed, 10);
  assert.equal(merged.byAccount['12345678']?.exhausted, true);
  assert.equal(merged.byAccount['87654321']?.downloadsUsed, 2);
});

test('mergeEbookLibrarySnapshots merges readerPrefs, ttsPrefs, zlibraryQuota, zlibraryTaste, and bookmarks', () => {
  const olderLib: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 1000,
    deviceId: 'devA',
    books: [
      ebook({
        id: 'eb-sync',
        filePath: 'Sync/Book.epub',
        bookmarks: [
          {
            id: 'bm-a',
            locator: 'epubcfi(/6/2!/2)',
            label: 'Đoạn 1',
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        bookmarksUpdatedAt: 1000,
      }),
    ],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
    readerPrefs: { theme: 'light', fontSize: 16, pdfZoom: 1, updatedAt: 1000 },
    ttsPrefs: {
      mode: 'single',
      singleVoice: 'Charon',
      narratorVoice: 'Charon',
      character1Voice: 'Vindemiatrix',
      character2Voice: 'Aoede',
      stylePreset: 'night-vov',
      presetId: 'literature',
      presetManuallySelected: false,
      stylePrompt: 'Warm',
      languageOverride: 'auto',
      foreignGender: 'female',
      compressionMode: 'medium',
      updatedAt: 1000,
    },
    zlibraryQuota: {
      date: '2026-12-23',
      byAccount: { '111': { downloadsUsed: 3, downloadsLimit: 10, exhausted: false, updatedAt: 1000 } },
      updatedAt: 1000,
    },
    zlibraryTaste: {
      downloads: [{ externalSourceId: 'zlibrary:1:aaa', title: 'Book A', author: 'A', timestamp: 1000 }],
      clicks: [],
      dismissedIds: ['zlibrary:9:zzz'],
      updatedAt: 1000,
    },
  };
  const newerLib: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 2000,
    deviceId: 'devB',
    books: [
      ebook({
        id: 'eb-sync',
        filePath: 'Sync/Book.epub',
        bookmarks: [
          {
            id: 'bm-b',
            locator: 'epubcfi(/6/6!/2)',
            label: 'Đoạn 3',
            createdAt: 2000,
            updatedAt: 2000,
          },
        ],
        bookmarksUpdatedAt: 2000,
      }),
    ],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
    readerPrefs: { theme: 'sepia', fontSize: 20, pdfZoom: 1.25, updatedAt: 2000 },
    ttsPrefs: {
      ...olderLib.ttsPrefs!,
      compressionMode: 'max',
      updatedAt: 2000,
    },
    zlibraryQuota: {
      date: '2026-12-23',
      byAccount: { '111': { downloadsUsed: 7, downloadsLimit: 10, exhausted: false, updatedAt: 2000 } },
      updatedAt: 2000,
    },
    zlibraryTaste: {
      downloads: [{ externalSourceId: 'zlibrary:2:bbb', title: 'Book B', author: 'B', timestamp: 2000 }],
      clicks: [],
      dismissedIds: ['zlibrary:8:yyy'],
      updatedAt: 2000,
    },
  };

  const merged = mergeEbookLibrarySnapshots([
    { fileName: 'ebook-library_A_devA.json', library: olderLib, isCurrentDevice: true },
    { fileName: 'ebook-library_B_devB.json', library: newerLib },
  ]).library;
  assert.equal(merged.readerPrefs?.theme, 'sepia');
  assert.equal(merged.readerPrefs?.fontSize, 20);
  assert.equal(merged.ttsPrefs?.compressionMode, 'max');
  assert.equal(merged.zlibraryQuota?.byAccount['111']?.downloadsUsed, 7);
  assert.equal(merged.zlibraryTaste?.downloads.length, 2);
  assert.equal(merged.zlibraryTaste?.dismissedIds.length, 2);
  assert.equal(merged.books[0]?.bookmarks?.length, 2);

  const boundedTaste = mergeSyncedZLibraryTaste(
    {
      downloads: Array.from({ length: 25 }, (_, i) => ({
        externalSourceId: `zlibrary:${i}:h`,
        title: `D${i}`,
        author: 'A',
        timestamp: 1000 + i,
      })),
      clicks: [],
      dismissedIds: Array.from({ length: 40 }, (_, i) => `d-${i}`),
      updatedAt: 2000,
    },
    {
      downloads: Array.from({ length: 25 }, (_, i) => ({
        externalSourceId: `zlibrary:${i + 100}:h`,
        title: `D${i + 100}`,
        author: 'A',
        timestamp: 2000 + i,
      })),
      clicks: [],
      dismissedIds: Array.from({ length: 40 }, (_, i) => `x-${i}`),
      updatedAt: 3000,
    },
  );
  assert.ok(boundedTaste);
  assert.equal(boundedTaste.downloads.length, 30);
  assert.equal(boundedTaste.dismissedIds.length, 50);
});

test('recentEbooks sync helper caps at 50 most recent books, merges monotonically, and respects deletion tombstones', () => {
  const manyBooks: EbookRecord[] = Array.from({ length: 65 }, (_, index) =>
    ebook({
      id: `eb-r-${index}`,
      title: `Book ${index}`,
      filePath: `Sub/Book_${index}.epub`,
      lastOpenedAt: index === 0 ? undefined : 1_000 + index * 10,
    }),
  );

  const built = buildSyncedRecentEbooksFromBooks(manyBooks);
  assert.equal(MAX_SYNCED_RECENT_EBOOKS, 50);
  assert.equal(built.items.length, 50);
  assert.equal(built.items[0].normalizedPath, 'sub/book_64.epub');
  assert.equal(built.items[0].lastOpenedAt, 1_640);
  assert.equal(built.items[49].normalizedPath, 'sub/book_15.epub');
  assert.equal(built.items[49].lastOpenedAt, 1_150);

  const remote = normalizeSyncedRecentEbooks({
    items: [
      { normalizedPath: 'Sub/Book_10.epub', format: 'epub', lastOpenedAt: 5_000 },
      { normalizedPath: 'Sub/Book_64.epub', format: 'epub', lastOpenedAt: 1_200 },
      { normalizedPath: 'Sub/Deleted_Book.epub', format: 'epub', lastOpenedAt: 2_000 },
    ],
    updatedAt: 5_000,
  });
  const merged = mergeSyncedRecentEbooks(built, remote, {
    deletedBooks: {
      'sub/deleted_book.epub': {
        filePath: 'Sub/Deleted_Book.epub',
        deletedAt: 3_000,
      },
    },
  });
  assert.ok(merged);
  assert.equal(merged.items.length, 50);
  assert.equal(merged.items[0].normalizedPath, 'sub/book_10.epub');
  assert.equal(merged.items[0].lastOpenedAt, 5_000);
  // Existing higher local timestamp (1640) wins over older remote timestamp (1200)
  assert.equal(merged.items.find((i) => i.normalizedPath === 'sub/book_64.epub')?.lastOpenedAt, 1_640);
  // Tombstoned book opened before deletion is excluded
  assert.equal(merged.items.some((i) => i.normalizedPath === 'sub/deleted_book.epub'), false);
  assert.equal(areSyncedRecentEbooksEqual(merged, merged), true);
  assert.equal(areSyncedRecentEbooksEqual(merged, built), false);

  const applied = applySyncedRecentEbooksToBooks(manyBooks, merged);
  assert.equal(applied.patches.get('eb-r-10')?.lastOpenedAt, 5_000);
  assert.equal(applied.books.find((b) => b.id === 'eb-r-10')?.lastOpenedAt, 5_000);
  assert.equal(applied.patches.has('eb-r-64'), false);
});

test('saveEbookLibrary and mergeEbookLibrarySnapshots preserve and synchronize top 50 recentEbooks in Device JSON', async () => {
  localStorage.clear();
  const books = Array.from({ length: 55 }, (_, i) =>
    ebook({
      id: `eb-json-${i}`,
      title: `JSON Book ${i}`,
      filePath: `Folder/Book_${i}.epub`,
      lastOpenedAt: 10_000 + i * 100,
    }),
  );
  const saved = await saveEbookLibrary('', books);
  assert.ok(saved.recentEbooks);
  assert.equal(saved.recentEbooks.items.length, 50);
  assert.equal(saved.recentEbooks.items[0].normalizedPath, 'folder/book_54.epub');

  const reloaded = await loadEbookLibrary('');
  assert.ok(reloaded.recentEbooks);
  assert.equal(reloaded.recentEbooks.items.length, 50);
  assert.equal(reloaded.recentEbooks.items[0].normalizedPath, 'folder/book_54.epub');

  const devA: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 20_000,
    books: [
      ebook({ id: 'a1', filePath: 'A.epub', lastOpenedAt: 20_000 }),
      ebook({ id: 'a2', filePath: 'B.epub', lastOpenedAt: 10_000 }),
    ],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
  };
  const devB: EbookLibraryFile = {
    schemaVersion: 7,
    updatedAt: 25_000,
    books: [
      ebook({ id: 'b1', filePath: 'A.epub', lastOpenedAt: 15_000 }),
      ebook({ id: 'b2', filePath: 'B.epub', lastOpenedAt: 25_000 }),
    ],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
    recentEbooks: {
      items: [
        { normalizedPath: 'b.epub', format: 'epub', lastOpenedAt: 25_000 },
        { normalizedPath: 'a.epub', format: 'epub', lastOpenedAt: 15_000 },
      ],
      updatedAt: 25_000,
    },
  };
  const snapMerged = mergeEbookLibrarySnapshots([
    { fileName: 'ebook-library_A_a.json', library: devA, isCurrentDevice: true },
    { fileName: 'ebook-library_B_b.json', library: devB },
  ]).library;
  assert.equal(snapMerged.recentEbooks?.items[0].normalizedPath, 'b.epub');
  assert.equal(snapMerged.recentEbooks?.items[0].lastOpenedAt, 25_000);
  assert.equal(snapMerged.recentEbooks?.items[1].normalizedPath, 'a.epub');
  assert.equal(snapMerged.recentEbooks?.items[1].lastOpenedAt, 20_000);
});

test('pruneTombstonedEbooks removes matching tombstoned books regardless of slash or casing and keeps newer re-added files', () => {
  const books = [
    ebook({ id: 'keep-1', filePath: 'Keep.epub', updated_at: 1000 }),
    ebook({ id: 'del-1', filePath: 'Sub\\Deleted_Book.epub', updated_at: 2000 }),
    ebook({ id: 'readded-1', filePath: 'Readded.epub', updated_at: 9000 }),
  ];
  const result = pruneTombstonedEbooks(books, {
    'sub/deleted_book.epub': { filePath: 'Sub/Deleted_Book.epub', deletedAt: 5000 },
    'readded.epub': { filePath: 'Readded.epub', deletedAt: 4000 },
  });
  assert.deepEqual(result.books.map((b) => b.id), ['keep-1', 'readded-1']);
  assert.deepEqual(result.removedPaths, ['sub/deleted_book.epub']);
});

test('enqueueEbookLibraryOperation serializes concurrent read-modify-write operations so deletions are never overwritten', async () => {
  localStorage.clear();
  const initialBooks = [
    ebook({ id: 'keep', title: 'Keep', filePath: 'Keep.epub' }),
    ebook({ id: 'del', title: 'To Delete', filePath: 'ToDelete.epub' }),
  ];
  await saveEbookLibrary('content://lock-folder', initialBooks, [], []);

  const events: string[] = [];
  const p1 = enqueueEbookLibraryOperation('content://lock-folder', async () => {
    events.push('delete-start');
    const lib = await loadEbookLibrary('content://lock-folder');
    await new Promise((resolve) => setTimeout(resolve, 25));
    const nextDeleted = mergeDeletedBookTombstones(lib.deletedBooks, {
      'todelete.epub': { filePath: 'ToDelete.epub', deletedAt: 5000, deletedBy: 'dev1' },
    });
    await saveEbookLibrary(
      'content://lock-folder',
      lib.books.filter((b) => b.filePath !== 'ToDelete.epub'),
      lib.blockedFiles,
      lib.ignoredDuplicatePairs,
      lib.knownFilePaths,
      nextDeleted,
    );
    events.push('delete-end');
  });

  const p2 = enqueueEbookLibraryOperation('content://lock-folder', async () => {
    events.push('progress-start');
    const lib = await loadEbookLibrary('content://lock-folder');
    const updatedBooks = lib.books.map((b) =>
      b.filePath === 'Keep.epub' ? { ...b, lastProgress: 0.5, lastReaderUpdatedAt: 6000 } : b,
    );
    await saveEbookLibrary(
      'content://lock-folder',
      updatedBooks,
      lib.blockedFiles,
      lib.ignoredDuplicatePairs,
      lib.knownFilePaths,
      lib.deletedBooks,
    );
    events.push('progress-end');
  });

  await Promise.all([p1, p2]);
  assert.deepEqual(events, ['delete-start', 'delete-end', 'progress-start', 'progress-end']);

  const finalLib = await loadEbookLibrary('content://lock-folder');
  assert.deepEqual(finalLib.books.map((b) => b.id), ['keep']);
  assert.equal(finalLib.books[0]?.lastProgress, 0.5);
  assert.equal(finalLib.deletedBooks?.['todelete.epub']?.deletedAt, 5000);
});

test('mergeDeletedBookTombstones normalizes casing and slashes and keeps newest deletedAt across devices', () => {
  const merged = mergeDeletedBookTombstones(
    {
      'Sub\\Book One.epub': { filePath: 'Sub\\Book One.epub', deletedAt: 2000, deletedBy: 'devA' },
      'other.epub': { filePath: 'Other.epub', deletedAt: 3000, deletedBy: 'devA' },
    },
    {
      'sub/book one.epub': { filePath: 'Sub/Book One.epub', deletedAt: 7000, deletedBy: 'devB' },
    },
  );
  assert.deepEqual(Object.keys(merged).sort(), ['other.epub', 'sub/book one.epub']);
  assert.equal(merged['sub/book one.epub']?.deletedAt, 7000);
  assert.equal(merged['sub/book one.epub']?.deletedBy, 'devB');

  const scanned = mergeScannedEbookFiles(
    [ebook({ id: 'keep', filePath: 'Keep.epub' })],
    ['Library/Keep.epub', 'Library/Sub/Book One.epub'],
    'Library',
    [],
    {},
    { 'Library/Sub/Book One.epub': 4000 },
    { deletedBooks: merged },
  );
  assert.deepEqual(scanned.map((b) => b.filePath), ['Keep.epub']);
  assert.deepEqual(
    getTombstonedLocalFilesToDelete(merged, ['Library/Keep.epub', 'Library/Sub/Book One.epub'], 'Library', scanned),
    ['Sub/Book One.epub'],
  );
});

test('classifyEpubWritebackError and isRecoverableEpubWritebackError treat duplicate entry and invalid LFH as non-recoverable invalid_archive', () => {
  const dupError = classifyEpubWritebackError(new Error('Duplicate entry name: OEBPS/chapter1.xhtml'));
  assert.equal(dupError.kind, 'invalid_archive');
  assert.equal(isRecoverableEpubWritebackError(`[${dupError.kind}] ${dupError.userMessage}`), false);
  assert.equal(isRecoverableEpubWritebackError('Duplicate entry name: OEBPS/chapter1.xhtml'), false);

  const lfhError = classifyEpubWritebackError(new Error('Entry at offset zero has invalid LFH signature 0'));
  assert.equal(lfhError.kind, 'invalid_archive');
  assert.equal(isRecoverableEpubWritebackError(`[${lfhError.kind}] ${lfhError.userMessage}`), false);
  assert.equal(isRecoverableEpubWritebackError('Entry at offset zero has invalid LFH signature 0'), false);

  const localHeaderError = classifyEpubWritebackError(new Error('Corrupt local file header'));
  assert.equal(localHeaderError.kind, 'invalid_archive');
  assert.equal(isRecoverableEpubWritebackError(`[${localHeaderError.kind}] ${localHeaderError.userMessage}`), false);
  assert.equal(isRecoverableEpubWritebackError('Corrupt local file header'), false);

  const ioError = classifyEpubWritebackError(new Error('Temporary storage timeout'));
  assert.equal(ioError.kind, 'io_error');
  assert.equal(isRecoverableEpubWritebackError(`[${ioError.kind}] ${ioError.userMessage}`), true);
});

test('resolveScopedDeleteTargets defaults to deleting only the active tab record of a paired book', () => {
  const papers = [paper({ id: 'paper-1' }), paper({ id: 'paper-2', title: 'Số Đỏ' })];
  const ebooks = [
    ebook({ id: 'ebook-1', pairedBookId: 'paper-1' }),
    ebook({ id: 'ebook-2', title: 'Số Đỏ', filePath: 'SoDo.epub', pairedBookId: 'paper-2' }),
  ];

  // Deleting from Ebook tab -> deletes only ebook-1, keeps paper-1
  const fromEbookTab = resolveScopedDeleteTargets({
    idsToDelete: ['ebook-1'],
    currentPapers: papers,
    currentEbooks: ebooks,
  });
  assert.deepEqual(fromEbookTab.ebookIdsToDelete, ['ebook-1']);
  assert.deepEqual(fromEbookTab.paperDeleteCandidates, []);

  // Deleting from Kho sách tab -> deletes only paper-1, keeps ebook-1
  const fromPaperTab = resolveScopedDeleteTargets({
    idsToDelete: ['paper-1'],
    currentPapers: papers,
    currentEbooks: ebooks,
  });
  assert.deepEqual(fromPaperTab.requestedPaperIds, ['paper-1']);
  assert.deepEqual(fromPaperTab.paperDeleteCandidates, ['paper-1']);
  assert.deepEqual(fromPaperTab.ebookIdsToDelete, []);

  // unpairEbooksForDeletedPapers clears stale pairedBookId while preserving surviving ebooks
  const unpaired = unpairEbooksForDeletedPapers(ebooks, new Set(['paper-1']), 9999);
  assert.equal(unpaired.changed, true);
  assert.equal(unpaired.ebooks[0].id, 'ebook-1');
  assert.equal(unpaired.ebooks[0].pairedBookId, undefined);
  assert.equal(unpaired.ebooks[0].updated_at, 9999);
  assert.equal(unpaired.ebooks[1].pairedBookId, 'paper-2');
});
