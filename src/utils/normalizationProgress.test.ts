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
  isForeignSummary,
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

test('isForeignSummary flags non-Vietnamese summaries while preserving Vietnamese summaries with foreign names', () => {
  const chroniclesEnglish =
    'An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam. The book bursts with characters, poetry, philosophy, romance, violence, and struggle.';
  assert.equal(isForeignSummary(chroniclesEnglish), true);

  const englishWithVietnameseNames =
    'Written by Nguyễn Thanh Hiện and set in Đà Lạt and Hà Nội, the novel tells a haunting story of love, memory, and transformation across generations.';
  assert.equal(isForeignSummary(englishWithVietnameseNames), true);

  const frenchSummary =
    "Un roman poétique qui entrelace les légendes, les tragédies et l'histoire d'un village ancien au cœur des montagnes.";
  assert.equal(isForeignSummary(frenchSummary), true);

  const cjkSummary = '這是一本關於村莊傳說、悲劇與歷史的詩意小說，描繪了人物之間的情感與命運。';
  assert.equal(isForeignSummary(cjkSummary), true);

  const shortEnglish = 'A classic novel about love and war.';
  assert.equal(isForeignSummary(shortEnglish), true);

  const mixedEnglishDominant =
    'Giới thiệu: An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam with unforgettable characters and deep humanity.';
  assert.equal(isForeignSummary(mixedEnglishDominant), true);

  const vietnameseWithForeignTitle =
    "Cuốn sách 'Chronicles of a Village' của Nguyễn Thanh Hiện kể về những truyền thuyết, bi kịch và lịch sử của một ngôi làng Việt Nam qua góc nhìn đầy chất thơ và nhân văn.";
  assert.equal(isForeignSummary(vietnameseWithForeignTitle), false);

  const vietnameseWithForeignBrand =
    'Tiểu sử về Steve Jobs và hành trình sáng lập Apple từ gara nhỏ đến tập đoàn công nghệ hàng đầu thế giới.';
  assert.equal(isForeignSummary(vietnameseWithForeignBrand), false);

  assert.equal(isForeignSummary('NONE'), false);
  assert.equal(isForeignSummary(''), false);
  assert.equal(isForeignSummary('Short note.'), false);
});

test('previously normalized books with foreign summaries are re-queued only for summary while Vietnamese books stay complete', () => {
  const englishBook: BookRecord = {
    ...completeBook,
    id: 'chronicles',
    title: 'Chronicles of a village',
    author: 'Nguyen Thanh Hien',
    category: 'Văn học Việt Nam',
    publisher: 'Yale University Press',
    summary:
      'An incantatory poetic novel that interweaves the legends, tragedies, and histories of a village in Vietnam.',
    is_ai_normalized: true,
    ai_normalized_fields: [...DEFAULT_NORMALIZE_FIELDS],
  };

  const vietnameseBook: BookRecord = {
    ...completeBook,
    id: 'viet-ok',
    title: 'Sapiens',
    author: 'Yuval Noah Harari',
    category: 'Lịch sử',
    publisher: 'NXB Tri Thức',
    summary:
      'Cuốn sách Sapiens đưa người đọc ngược dòng lịch sử loài người từ thời tiền sử đến kỷ nguyên hiện đại với nhiều góc nhìn sâu sắc.',
    is_ai_normalized: true,
    ai_normalized_fields: [...DEFAULT_NORMALIZE_FIELDS],
  };

  assert.deepEqual(getMissingAiFields(englishBook, DEFAULT_NORMALIZE_FIELDS), ['summary']);
  assert.equal(isAiNormalizationComplete(englishBook, DEFAULT_NORMALIZE_FIELDS), false);
  assert.deepEqual(getMissingAiFields(vietnameseBook, DEFAULT_NORMALIZE_FIELDS), []);
  assert.equal(isAiNormalizationComplete(vietnameseBook, DEFAULT_NORMALIZE_FIELDS), true);
});

