import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, EbookRecord } from '../types';
import { deduplicateExactBooks, getBookPairSignatures } from '../utils/fuzzyMatcher';
import { groupDuplicateBooksAsync } from '../utils/fuzzyMatcher';
import { parseEbookFilenameMetadata } from '../utils/ebookMatcher';
import {
  areEbookBookListsEqual,
  getEpubMetadataSignature,
  isEpubMetadataComplete,
  loadEbookLibrary,
  mergeScannedEbookFiles,
  reconcileEbookPairs,
  saveEbookLibrary,
} from './ebookLibraryService';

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

test('exact duplicate merging keeps the AI-completed metadata and does not collapse volumes', () => {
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

  assert.equal(result.books.length, 3);
  const merged = result.books.find((book) => book.is_ai_normalized && book.summary === 'AI summary');
  assert.ok(merged);
  assert.equal(merged.is_ai_normalized, true);
  assert.deepEqual(merged.ai_normalized_fields, ['title', 'author']);
  assert.deepEqual(result.removedBooks.map((book) => book.id), ['paper-raw']);
});

test('not-found metadata does not overwrite real values when merging duplicate books', () => {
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

  assert.equal(result.books.length, 1);
  assert.equal(result.books[0].category, 'Văn học');
  assert.equal(result.books[0].publisher, 'NXB Trẻ');
  assert.equal(result.books[0].summary, 'Tóm tắt có sẵn');
  assert.equal(result.books[0].cover_url, 'https://example.test/cover.jpg');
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

test('EPUB scanning imports embedded metadata and ignores other formats', () => {
  const books = mergeScannedEbookFiles(
    [],
    ['Library/embedded.epub', 'Library/ignored.pdf'],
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

  assert.equal(books.length, 1);
  assert.equal(books[0].format, 'epub');
  assert.equal(books[0].title, 'Tựa sách từ OPF');
  assert.equal(books[0].author, 'Tác giả OPF');
  assert.equal(books[0].fileModifiedAt, 12345);
  assert.equal(isEpubMetadataComplete(books[0]), true);
  assert.ok(getEpubMetadataSignature(books[0]).includes('https://example.test/cover.png'));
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

test('duplicate groups put an AI-normalized record first for the default keep selection', async () => {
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

  const groups = await groupDuplicateBooksAsync([filenameBased, normalized]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].books[0].id, normalized.id);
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
    })], [], []);
    const sentinelLibrary = await loadEbookLibrary('');
    assert.equal(sentinelLibrary.books[0].category, 'NONE');
    assert.equal(sentinelLibrary.books[0].publisher, 'NONE');
    assert.equal(sentinelLibrary.books[0].summary, 'NONE');
    assert.equal(sentinelLibrary.books[0].cover_url, 'NONE');
    assert.deepEqual(sentinelLibrary.books[0].ai_normalized_fields, ['title', 'author', 'summary']);
    assert.equal(sentinelLibrary.books[0].lastOpenedAt, 456);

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
