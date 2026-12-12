import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import { getBooksNeedingCoverSearch } from './bookCoverService';

test('cover-search selection retries NONE sentinels but skips real covers', () => {
  const books: BookRecord[] = [
    { id: 'missing', title: 'No cover', author: 'Author' },
    { id: 'not-found', title: 'Previously not found', author: 'Author', cover_url: ' NONE ' },
    { id: 'covered', title: 'Has cover', author: 'Author', cover_url: 'https://example.test/cover.jpg' },
  ];

  assert.deepEqual(
    getBooksNeedingCoverSearch(books, false, false).map((book) => book.id),
    ['missing', 'not-found'],
  );
});
