import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import { DEFAULT_NORMALIZE_FIELDS } from '../types';
import { isAiNormalizationComplete, isAiNormalizationCompleteForPair } from './normalizationProgress';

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

test('a normalized book is complete when unavailable fields carry NONE sentinels', () => {
  assert.equal(isAiNormalizationComplete(completeBook, DEFAULT_NORMALIZE_FIELDS), true);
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

test('paired records sharing AI metadata are complete even if the source normalized a smaller field set', () => {
  const partialAiBook: BookRecord = {
    id: 'partial-ai-book',
    title: 'Title',
    author: 'Author',
    is_ai_normalized: true,
  };
  const pairedAiBook = { is_ai_normalized: true };

  assert.equal(
    isAiNormalizationCompleteForPair(partialAiBook, pairedAiBook, DEFAULT_NORMALIZE_FIELDS),
    true,
  );
  assert.equal(
    isAiNormalizationCompleteForPair(partialAiBook, { is_ai_normalized: false }, DEFAULT_NORMALIZE_FIELDS),
    false,
  );
});
