import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import { DEFAULT_NORMALIZE_FIELDS } from '../types';
import {
  countAiProcessedBooks,
  isAiNormalizationComplete,
  isAiNormalizationCompleteForPair,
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
  };

  assert.equal(
    countAiProcessedBooks(
      [incompleteNormalizedBook, notYetReflectedBook],
      DEFAULT_NORMALIZE_FIELDS,
      new Set(['ebook-2']),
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
      { ...completeBook, author: 'NONE' },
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
