import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, EbookRecord } from '../types';
import {
  BOOK_RANDOM_ORDER_STORAGE_KEY,
  compareBooksByRecent,
  createNextRandomBookOrder,
  getDefaultPrimaryLibraryCategory,
  getLatestLibraryTabTimestamp,
  getOrderedPrimaryLibraryTabs,
  isBookProgressCompleted,
  isEbookCompleted,
  isTrailingAppendixSection,
  persistRandomBookOrder,
  readLibraryTabInteraction,
  readPersistedRandomBookOrder,
  reconcilePersistedRandomOrder,
  recordLibraryTabInteraction,
  shuffleBookIds,
} from './bookSort';

function paper(overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id: 'paper-1',
    title: 'Sách giấy',
    author: 'Tác giả',
    updated_at: 20,
    ...overrides,
  };
}

function ebook(overrides: Partial<EbookRecord> = {}): EbookRecord {
  return {
    id: 'ebook-1',
    title: 'Ebook',
    author: 'Tác giả',
    filePath: 'ebook.epub',
    format: 'epub',
    fileAvailable: true,
    updated_at: 100,
    ...overrides,
  };
}

test('Recent sorts paper by metadata edit time and ebooks by last reader open time', () => {
  const paperBook = paper();
  const ebookBook = ebook();

  assert.ok(compareBooksByRecent(ebookBook, paperBook, { 'ebook-1': 10 }) > 0);
  assert.ok(compareBooksByRecent(ebookBook, paperBook, { 'ebook-1': 30 }) < 0);
});

test('Recent puts unread ebooks last regardless of ebook metadata updates', () => {
  const unreadEbook = ebook({ updated_at: 1000 });
  const editedPaper = paper({ updated_at: 1 });

  assert.ok(compareBooksByRecent(editedPaper, unreadEbook, {}) < 0);
});

test('Recent uses title order when timestamps tie', () => {
  assert.ok(
    compareBooksByRecent(paper({ title: 'B', updated_at: 10 }), paper({ title: 'A', updated_at: 10 }), {}) > 0,
  );
});

test('random book order preserves all ids and changes when the shuffle repeats', () => {
  const ids = ['book-a', 'book-b', 'book-c'];
  const firstOrder = shuffleBookIds(ids, () => 0);
  const nextOrder = shuffleBookIds(ids, () => 0, firstOrder);

  assert.deepEqual([...firstOrder].sort(), [...ids].sort());
  assert.deepEqual([...nextOrder].sort(), [...ids].sort());
  assert.notDeepEqual(nextOrder, firstOrder);
});

test('isBookProgressCompleted requires reaching the last content page (excluding trailing appendix)', () => {
  assert.equal(isBookProgressCompleted(0.96), false);
  assert.equal(isBookProgressCompleted(0.97), false);
  assert.equal(isBookProgressCompleted(0.994), false);
  assert.equal(isBookProgressCompleted(0.995), true);
  assert.equal(isBookProgressCompleted(1), true);
  assert.equal(isBookProgressCompleted(0.99, 99, 100), false);
  assert.equal(isBookProgressCompleted(1, 100, 100), true);
  assert.equal(isBookProgressCompleted(0.88, undefined, undefined, { isLastContentPage: true }), true);
  assert.equal(isBookProgressCompleted(0.99, undefined, undefined, { isLastContentPage: false }), false);
  assert.equal(isBookProgressCompleted(Number.NaN), false);
  assert.equal(isEbookCompleted(ebook({ isCompleted: true })), true);
  assert.equal(isEbookCompleted(ebook({ isCompleted: false, lastProgress: 0.98 })), false);
  assert.equal(isEbookCompleted(ebook({ lastProgress: 0.4 })), false);
});

test('isTrailingAppendixSection detects trailing Vietnamese and English appendix/back-matter sections', () => {
  assert.equal(isTrailingAppendixSection({ title: 'Phụ lục A' }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Tài liệu tham khảo' }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Lời cảm ơn' }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Về tác giả' }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Sách cùng tác giả' }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Appendix 1: Notes' }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Afterword' }), true);
  assert.equal(isTrailingAppendixSection({ href: 'OEBPS/Text/phu-luc-1.xhtml' }), true);
  assert.equal(isTrailingAppendixSection({ href: 'OEBPS/ch99.xhtml', semanticTokens: ['doc-appendix'] }), true);
  assert.equal(isTrailingAppendixSection({ title: 'Chương 12: Hồi kết', href: 'OEBPS/ch12.xhtml' }), false);
  assert.equal(isTrailingAppendixSection({ title: 'Chapter 20', href: 'OEBPS/chapter20.xhtml' }), false);
  assert.equal(isTrailingAppendixSection({ title: 'Lời mở đầu', href: 'OEBPS/preface.xhtml' }), false);
});

test('Recent pushes completed ebooks to the bottom when pushCompletedToBottom is enabled', () => {
  const activeNew = ebook({ id: 'active-new', title: 'Đang đọc mới', lastOpenedAt: 500 });
  const activeOld = ebook({ id: 'active-old', title: 'Đang đọc cũ', lastOpenedAt: 200 });
  const completedNew = ebook({
    id: 'done-new',
    title: 'Xong mới',
    lastOpenedAt: 900,
    isCompleted: true,
    completedAt: 950,
  });
  const completedOld = ebook({
    id: 'done-old',
    title: 'Xong cũ',
    lastOpenedAt: 800,
    isCompleted: true,
    completedAt: 820,
  });
  const openedAtMap = {
    'active-new': 500,
    'active-old': 200,
    'done-new': 900,
    'done-old': 800,
  };

  const sorted = [completedOld, activeOld, completedNew, activeNew].sort((a, b) =>
    compareBooksByRecent(a, b, openedAtMap, { pushCompletedToBottom: true }),
  );
  assert.deepEqual(
    sorted.map((item) => item.id),
    ['active-new', 'active-old', 'done-new', 'done-old'],
  );
});

test('primary library tab order uses user actions and ignores automatic sync or scan timestamps', () => {
  const syncedPapers = [paper({ created_at: 9000, updated_at: 9999 })];
  const syncedEbooks = [ebook({ created_at: 8000, updated_at: 9500, lastOpenedAt: 500, completedAt: 9800 })];

  const paperLatest = getLatestLibraryTabTimestamp(syncedPapers, syncedEbooks, 'paper', 200);
  const ebookLatest = getLatestLibraryTabTimestamp(syncedPapers, syncedEbooks, 'ebook', 100);
  assert.equal(paperLatest, 200);
  assert.equal(ebookLatest, 500);
  assert.deepEqual(getOrderedPrimaryLibraryTabs(paperLatest, ebookLatest), ['ebook', 'paper']);

  const paperInteracted = getLatestLibraryTabTimestamp(syncedPapers, syncedEbooks, 'paper', 700);
  assert.deepEqual(getOrderedPrimaryLibraryTabs(paperInteracted, ebookLatest), ['paper', 'ebook']);

  const ebookListened = getLatestLibraryTabTimestamp(
    syncedPapers,
    [ebook({ lastOpenedAt: 500, lastReaderUpdatedAt: 900 })],
    'ebook',
    100,
  );
  assert.equal(ebookListened, 900);
  assert.deepEqual(getOrderedPrimaryLibraryTabs(paperInteracted, ebookListened), ['ebook', 'paper']);
});

test('recordLibraryTabInteraction preserves monotonic latest user activity timestamp', () => {
  recordLibraryTabInteraction('ebook', 2000);
  recordLibraryTabInteraction('ebook', 1500);
  assert.equal(readLibraryTabInteraction('ebook'), 2000);

  recordLibraryTabInteraction('paper', 3000);
  assert.equal(readLibraryTabInteraction('paper'), 3000);
});

test('default active library category always selects the first visible primary tab', () => {
  assert.equal(getDefaultPrimaryLibraryCategory(['ebook', 'paper'], true), 'Ebook');
  assert.equal(getDefaultPrimaryLibraryCategory(['ebook', 'paper'], false), 'ALL');
  assert.equal(getDefaultPrimaryLibraryCategory(['paper', 'ebook'], true), 'ALL');
  assert.equal(getDefaultPrimaryLibraryCategory(['paper', 'ebook'], false), 'ALL');
});

test('reconcilePersistedRandomOrder freezes existing slots across tab switches and appends new books only', () => {
  const initial = reconcilePersistedRandomOrder([], ['p1', 'p2', 'e1'], () => 0);
  assert.equal(initial.changed, true);
  assert.deepEqual([...initial.order].sort(), ['e1', 'p1', 'p2']);

  // Switching to paper-only subset or before async ebook hydration must NOT alter or prune saved slots
  const paperSubset = reconcilePersistedRandomOrder(initial.order, ['p1', 'p2'], () => 0);
  assert.equal(paperSubset.changed, false);
  assert.deepEqual(paperSubset.order, initial.order);

  // Syncing a new book appends stably to the end without moving existing books
  const afterNewBook = reconcilePersistedRandomOrder(initial.order, ['p1', 'p2', 'e1', 'p3'], () => 0);
  assert.equal(afterNewBook.changed, true);
  assert.deepEqual(afterNewBook.order, [...initial.order, 'p3']);
});

test('createNextRandomBookOrder prunes deleted ids and forces a new order on explicit reshuffle', () => {
  const previousWithDeleted = ['book-a', 'deleted-book', 'book-b', 'book-c'];
  const currentIds = ['book-a', 'book-b', 'book-c'];
  const firstShuffle = createNextRandomBookOrder(currentIds, previousWithDeleted, () => 0);
  assert.deepEqual([...firstShuffle].sort(), currentIds);

  const nextShuffle = createNextRandomBookOrder(currentIds, firstShuffle, () => 0);
  assert.deepEqual([...nextShuffle].sort(), currentIds);
  assert.notDeepEqual(nextShuffle, firstShuffle);
});

test('persistRandomBookOrder and readPersistedRandomBookOrder roundtrip cleanly and deduplicate invalid items', () => {
  persistRandomBookOrder(['id-2', '', 'id-1', 'id-2']);
  assert.deepEqual(readPersistedRandomBookOrder(), ['id-2', 'id-1']);

  localStorage.setItem(BOOK_RANDOM_ORDER_STORAGE_KEY, '{broken-json');
  assert.deepEqual(readPersistedRandomBookOrder(), []);
});
