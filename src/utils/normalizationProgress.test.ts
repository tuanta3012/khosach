import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import { DEFAULT_NORMALIZE_FIELDS } from '../types';
import { isAiNormalizationComplete } from './normalizationProgress';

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
