import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, EbookRecord } from '../types';
import { deduplicateExactBooks } from '../utils/fuzzyMatcher';
import { groupDuplicateBooksAsync } from '../utils/fuzzyMatcher';
import { parseEbookFilenameMetadata } from '../utils/ebookMatcher';
import {
  getEpubMetadataSignature,
  isEpubMetadataComplete,
  mergeScannedEbookFiles,
  reconcileEbookPairs,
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
    paper({ id: 'paper-ai', title: 'Vàng bóng một thời', author: 'Nguyễn Tuân', summary: 'AI summary' }),
    paper({ id: 'volume-1', title: 'Doraemon Tập 1', author: 'Fujiko F. Fujio' }),
    paper({ id: 'volume-2', title: 'Doraemon Tập 2', author: 'Fujiko F. Fujio' }),
  ]);

  assert.equal(result.books.length, 3);
  const merged = result.books.find((book) => book.is_ai_normalized && book.summary === 'AI summary');
  assert.ok(merged);
  assert.equal(merged.is_ai_normalized, true);
  assert.deepEqual(result.removedBooks.map((book) => book.id), ['paper-raw']);
});

test('a unique ebook-paper match reuses AI metadata on both records', () => {
  const paperBook = paper();
  const ebookBook = ebook();

  const result = reconcileEbookPairs([paperBook], [ebookBook]);

  assert.equal(result.pairedCount, 1);
  assert.equal(result.reusedAiMetadataCount, 1);
  assert.equal(result.ebooks[0].pairedBookId, paperBook.id);
  assert.equal(result.ebooks[0].title, paperBook.title);
  assert.equal(result.ebooks[0].summary, paperBook.summary);
  assert.equal(result.ebooks[0].is_ai_normalized, true);
  assert.equal(result.books[0].is_ai_normalized, true);
});

test('ambiguous and conflicting AI matches are left for manual resolution', () => {
  const ebookBook = ebook();
  const ambiguous = reconcileEbookPairs(
    [paper({ id: 'paper-a' }), paper({ id: 'paper-b' })],
    [ebookBook],
  );
  assert.equal(ambiguous.pairedCount, 0);
  assert.equal(ambiguous.ebooks[0].pairedBookId, undefined);

  const conflict = reconcileEbookPairs(
    [paper({ summary: 'Sách giấy summary' })],
    [ebook({ title: 'Dế mèn phiêu lưu ký', author: 'Tô Hoài', is_ai_normalized: true, summary: 'Ebook summary' })],
  );
  assert.equal(conflict.conflictCount, 1);
  assert.equal(conflict.ebooks[0].pairedBookId, undefined);
  assert.equal(conflict.books[0].summary, 'Sách giấy summary');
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
