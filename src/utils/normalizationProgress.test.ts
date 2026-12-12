import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import { DEFAULT_NORMALIZE_FIELDS } from '../types';
import {
  countAiProcessedBooks,
  getMissingAiFields,
  groupBooksByMissingAiFields,
  isAiNormalizationComplete,
  isAiNormalizationCompleteForPair,
  markAiFieldsComplete,
} from './normalizationProgress';

const completeBook: BookRecord = {
  id: 'book-1',
  title: 'Title',
  author: 'Author',
  category: 'NONE',
  publisher: 'NONE',
  summary: 'NONE',
  cover_url: 'NONE',
  is_ai_normalized: true,
  ai_normalized_fields: [...DEFAULT_NORMALIZE_FIELDS],
};

test('AI processing progress requires complete fields and resolved title-author reviews', () => {
  const incompleteNormalizedBook = {
    id: 'ebook-1',
    is_ai_normalized: true,
    title: 'Title',
    author: 'Author',
  };
  const notYetReflectedBook = {
    id: 'ebook-2',
    is_ai_normalized: false,
    title: 'Title',
    author: 'Author',
    category: 'NONE',
    publisher: 'NONE',
    summary: 'NONE',
    cover_url: 'NONE',
    ai_normalized_fields: [],
  };

  assert.equal(
    countAiProcessedBooks(
      [incompleteNormalizedBook, notYetReflectedBook],
      DEFAULT_NORMALIZE_FIELDS,
      new Set(['ebook-2']),
    ),
    0,
  );
  assert.equal(
    countAiProcessedBooks([completeBook], DEFAULT_NORMALIZE_FIELDS, new Set(['book-1'])),
    0,
  );
  assert.equal(countAiProcessedBooks([completeBook], DEFAULT_NORMALIZE_FIELDS), 1);
});

test('missing required metadata is incomplete even when paired records are marked AI-normalized', () => {
  const partialAiBook: BookRecord = {
    id: 'partial-ai-book',
    title: 'Title',
    author: 'Author',
    is_ai_normalized: true,
  };

  assert.equal(
    isAiNormalizationCompleteForPair(
      partialAiBook,
      { is_ai_normalized: true },
      DEFAULT_NORMALIZE_FIELDS,
    ),
    false,
  );
});

test('a normalized book is complete when unavailable fields carry NONE sentinels', () => {
  assert.equal(isAiNormalizationComplete(completeBook, DEFAULT_NORMALIZE_FIELDS), true);
  assert.equal(
    isAiNormalizationComplete(
      { ...completeBook, is_ai_normalized: false, author: 'NONE' },
      DEFAULT_NORMALIZE_FIELDS,
    ),
    true,
  );
  assert.equal(
    isAiNormalizationComplete(
      { ...completeBook, title: 'NONE' },
      DEFAULT_NORMALIZE_FIELDS,
    ),
    false,
  );
});

test('a not-found cover marked AI-complete is not queued again', () => {
  const completedBook = markAiFieldsComplete(
    {
      id: 'cover-not-found',
      title: 'Book',
      author: 'Author',
      cover_url: 'NONE',
      ai_normalized_fields: [],
    },
    ['cover_url'],
  );

  assert.deepEqual(getMissingAiFields(completedBook, ['cover_url']), []);
});

test('only individually marked fields count as complete; legacy global flags are unverified', () => {
  const partialBook: BookRecord = {
    ...completeBook,
    ai_normalized_fields: ['title', 'author'],
  };
  assert.equal(isAiNormalizationComplete(partialBook, ['title', 'author']), true);
  assert.equal(isAiNormalizationComplete(partialBook, ['title', 'publisher']), false);
  assert.equal(
    isAiNormalizationComplete({ ...completeBook, ai_normalized_fields: undefined }, ['title']),
    false,
  );
});

test('normalization only queues missing fields and groups books with matching work', () => {
  const partialBook: BookRecord = {
    ...completeBook,
    id: 'partial',
    ai_normalized_fields: ['title', 'author'],
  };
  const unprocessedBook: BookRecord = {
    ...completeBook,
    id: 'unprocessed',
    ai_normalized_fields: [],
  };

  assert.deepEqual(getMissingAiFields(partialBook, ['title', 'author', 'summary']), ['summary']);
  assert.deepEqual(
    groupBooksByMissingAiFields([partialBook, unprocessedBook], ['title', 'author', 'summary']).map(
      (group) => ({ fields: group.fields, ids: group.books.map((book) => book.id) }),
    ),
    [
      { fields: ['summary'], ids: ['partial'] },
      { fields: ['title', 'author', 'summary'], ids: ['unprocessed'] },
    ],
  );
});

test('a normalized book remains incomplete while a required field is unresolved', () => {
  assert.equal(
    isAiNormalizationComplete({ ...completeBook, cover_url: '' }, DEFAULT_NORMALIZE_FIELDS),
    false,
  );
  assert.equal(
    isAiNormalizationComplete({ ...completeBook, category: 'Chung' }, DEFAULT_NORMALIZE_FIELDS),
    false,
  );
});
