import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import {
  createNotFoundCoverUpdate,
  getBooksNeedingCoverSearch,
  pickFirstLoadableCover,
} from './bookCoverService';
import {
  collectBookCoverCandidatesWithinTimeLimit,
  fetchWithRateLimit,
  type BookCoverCandidate,
} from './bookLookupService';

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

test('a failed search records NONE without replacing an existing valid cover', () => {
  assert.equal(
    createNotFoundCoverUpdate({ id: 'missing', title: 'Book', author: 'Author' }).cover_url,
    'NONE',
  );
  assert.equal(
    createNotFoundCoverUpdate({
      id: 'existing',
      title: 'Book',
      author: 'Author',
      cover_url: 'https://example.test/cover.jpg',
    }).cover_url,
    'https://example.test/cover.jpg',
  );
});

test('candidate collection does not wait for a stalled source', async () => {
  const fastCandidate: BookCoverCandidate = {
    coverUrl: 'https://example.test/cover.jpg',
    title: 'Book',
    author: 'Author',
    provider: 'Google Books',
    score: 90,
  };
  const candidates = await collectBookCoverCandidatesWithinTimeLimit(
    [
      Promise.resolve([fastCandidate]),
      new Promise<BookCoverCandidate[]>(() => {}),
    ],
    20,
  );

  assert.deepEqual(candidates, [fastCandidate]);
});

test('parallel probe mode returns the highest-ranked usable cover', async () => {
  const candidates: BookCoverCandidate[] = [
    {
      coverUrl: 'https://example.test/first.jpg',
      title: 'Book',
      author: 'Author',
      provider: 'Google Books',
      score: 95,
    },
    {
      coverUrl: 'https://example.test/second.jpg',
      title: 'Book',
      author: 'Author',
      provider: 'Open Library',
      score: 90,
    },
  ];

  assert.equal(await pickFirstLoadableCover(candidates, 2, 20, true), candidates[0]);
});

test('fetchWithRateLimit short-circuits expired deadlines without enqueueing or fetching', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called');
  }) as typeof fetch;

  try {
    const resp = await fetchWithRateLimit('https://example.test/api', 'Open Library', {
      deadlineAt: Date.now() - 10,
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.status, 408);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
