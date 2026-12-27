import test from 'node:test';
import assert from 'node:assert/strict';
import type { BookRecord } from '../types';
import {
  createNotFoundCoverUpdate,
  createStreamingCoverQueue,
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

test('createStreamingCoverQueue runs catalog lookup immediately, cascades to grounding og:image, and marks NONE only when all tiers exhaust', async () => {
  const saved = new Map<string, BookRecord>();
  const queue = createStreamingCoverQueue({
    useAiFallback: true,
    skipGrounding: false,
    catalogWorkers: 2,
    groundingWorkers: 1,
    saveChunkSize: 1,
    onChunkSave: async (batch) => {
      batch.forEach((b) => saved.set(b.id, b));
    },
    deps: {
      ensureGeminiAccessAvailable: async () => true,
      getEffectiveGeminiKeys: () => ['test-key-1'],
      findBookCoverCandidates: async (title) => {
        if (title === 'Tắt Đèn') {
          return [{
            coverUrl: 'https://salt.tikicdn.com/tat-den.jpg',
            title: 'Tắt Đèn',
            author: 'Ngô Tất Tố',
            provider: 'Web',
            score: 88,
          }];
        }
        return [];
      },
      pickFirstLoadableCover: async (candidates) => candidates[0] || null,
      resolveBookCoverQueriesBatch: async () => [],
      searchBookCoverWithGeminiGrounding: async (title) => {
        if (title === 'Sách Việt Hiếm') {
          return {
            directImageUrls: [],
            pageUrls: ['https://nxbtre.com.vn/sach-viet-hiem'],
          };
        }
        return { directImageUrls: [], pageUrls: [] };
      },
      fetchOgImageFromBookPage: async (pageUrl) =>
        pageUrl.includes('nxbtre.com.vn')
          ? 'https://nxbtre.com.vn/images/sach-viet-hiem.jpg'
          : '',
    },
  });

  // First push 1 VN book via Tier 1
  queue.enqueue([{ id: 'b1', title: 'Tắt Đèn', author: 'Ngô Tất Tố' }]);
  // Later push a rare VN book (needs Tier 3 grounding og:image) and an unfindable book
  queue.enqueue([
    { id: 'b2', title: 'Sách Việt Hiếm', author: 'Tác giả A' },
    { id: 'b3', title: 'Sách Không Tồn Tại XYZ', author: 'Unknown' },
  ]);
  queue.markInputComplete();

  const summary = await queue.waitForIdle();
  assert.equal(summary.queuedCount, 3);
  assert.equal(summary.foundCount, 2);
  assert.equal(summary.notFoundCount, 1);
  assert.equal(saved.get('b1')?.cover_url, 'https://salt.tikicdn.com/tat-den.jpg');
  assert.equal(saved.get('b2')?.cover_url, 'https://nxbtre.com.vn/images/sach-viet-hiem.jpg');
  assert.equal(saved.get('b3')?.cover_url, 'NONE');
});

test('createStreamingCoverQueue does not write NONE sentinels when stopped early', async () => {
  const stopSignal = { current: false };
  const saved: BookRecord[] = [];
  const queue = createStreamingCoverQueue({
    useAiFallback: false,
    skipGrounding: true,
    stopSignal,
    onChunkSave: async (batch) => {
      saved.push(...batch);
    },
    deps: {
      findBookCoverCandidates: async () => {
        stopSignal.current = true;
        return [];
      },
      pickFirstLoadableCover: async () => null,
    },
  });

  queue.enqueue([{ id: 's1', title: 'Dừng Sớm', author: 'A' }]);
  queue.markInputComplete();
  const res = await queue.waitForIdle();
  assert.equal(res.stopped, true);
  assert.equal(saved.length, 0);
});

test('fetchWithRateLimit releases queue lock before awaiting slow HTTP I/O so concurrent workers proceed in parallel', async () => {
  const originalFetch = globalThis.fetch;
  let activeFetches = 0;
  let maxConcurrentFetches = 0;
  globalThis.fetch = (async () => {
    activeFetches += 1;
    maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
    await new Promise((resolve) => setTimeout(resolve, 450));
    activeFetches -= 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    await Promise.all([
      fetchWithRateLimit('https://example.test/1', 'Wikipedia', { timeoutMs: 2000 }),
      fetchWithRateLimit('https://example.test/2', 'Wikipedia', { timeoutMs: 2000 }),
    ]);
    assert.equal(maxConcurrentFetches, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createStreamingCoverQueue omits redundant summary prompts for pre-summarized books and disables grounding cleanly on quota exhaustion', async () => {
  const includeSummaryFlags: Array<boolean | undefined> = [];
  const usedHintKeys: Array<string | undefined> = [];
  let groundingCalls = 0;
  const saved = new Map<string, BookRecord>();

  const queue = createStreamingCoverQueue({
    useAiFallback: true,
    skipGrounding: false,
    catalogWorkers: 3,
    groundingWorkers: 2,
    saveChunkSize: 1,
    onChunkSave: async (batch) => {
      batch.forEach((b) => saved.set(b.id, b));
    },
    deps: {
      ensureGeminiAccessAvailable: async () => true,
      getEffectiveGeminiKeys: () => ['k1', 'k2', 'k3', 'k4'],
      findBookCoverCandidates: async () => [],
      pickFirstLoadableCover: async () => null,
      resolveBookCoverQueriesBatch: async (_books, _stop, preferredKey, opts) => {
        usedHintKeys.push(preferredKey);
        includeSummaryFlags.push(opts?.includeSummary);
        return [];
      },
      searchBookCoverWithGeminiGrounding: async () => {
        groundingCalls += 1;
        return {
          pageUrls: [],
          directImageUrls: [],
          quotaLimited: true,
          quotaKind: 'RPD',
        };
      },
    },
  });

  queue.enqueue([
    { id: 'c1', title: 'Sách 1', author: 'TG 1', summary: 'Đã có tóm tắt.' },
    { id: 'c2', title: 'Sách 2', author: 'TG 2', summary: 'Đã có tóm tắt.' },
    { id: 'c3', title: 'Sách 3', author: 'TG 3', summary: 'Đã có tóm tắt.' },
  ]);
  queue.markInputComplete();

  const summary = await queue.waitForIdle();
  assert.equal(summary.queuedCount, 3);
  assert.equal(summary.notFoundCount, 3);
  assert.equal(includeSummaryFlags[0], false);
  assert.equal(usedHintKeys[0], 'k1');
  // RPD disables remaining grounding calls cleanly so it does not hammer all 3 books
  assert.equal(groundingCalls, 1);
  assert.equal(saved.get('c1')?.cover_url, 'NONE');
  assert.equal(saved.get('c2')?.cover_url, 'NONE');
  assert.equal(saved.get('c3')?.cover_url, 'NONE');
});

