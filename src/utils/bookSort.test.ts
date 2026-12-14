import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord, EbookRecord } from '../types';
import { compareBooksByRecent, shuffleBookIds } from './bookSort';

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
