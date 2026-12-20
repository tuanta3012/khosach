import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, EbookRecord } from '../types';
import {
  compareBooksByRecent,
  getDefaultPrimaryLibraryCategory,
  getLatestLibraryTabTimestamp,
  getOrderedPrimaryLibraryTabs,
  isBookProgressCompleted,
  isEbookCompleted,
  readLibraryTabInteraction,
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

test('isBookProgressCompleted marks end or near-end progress as completed', () => {
  assert.equal(isBookProgressCompleted(0.96), false);
  assert.equal(isBookProgressCompleted(0.97), true);
  assert.equal(isBookProgressCompleted(1), true);
  assert.equal(isBookProgressCompleted(0.93, 99, 100), true);
  assert.equal(isBookProgressCompleted(0.91, 99, 100), false);
  assert.equal(isBookProgressCompleted(0.93, 97, 100), false);
  assert.equal(isBookProgressCompleted(Number.NaN), false);
  assert.equal(isEbookCompleted(ebook({ isCompleted: true })), true);
  assert.equal(isEbookCompleted(ebook({ isCompleted: false, lastProgress: 0.98 })), false);
  assert.equal(isEbookCompleted(ebook({ lastProgress: 0.4 })), false);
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
