import assert from 'node:assert/strict';
import test from 'node:test';
import type { BookRecord, EbookRecord } from '../types';
import {
  applyZLibraryFormatOption,
  buildExternalSourceId,
  buildZLibraryEditionKeys,
  buildZLibrarySearchFormBody,
  dedupeZLibraryResults,
  fetchZLibraryBookDetail,
  filterZLibraryResultsNotInEbookLibrary,
  formatFileSizeLabel,
  formatZLibraryError,
  formatZLibraryLanguageLabel,
  getZLibraryItemFormatOptions,
  groupZLibraryResultsByWork,
  hasVietnameseDiacritics,
  isVietnameseBookItem,
  normalizeAndValidateHttpsUrl,
  fetchZLibraryDomains,
  createDefaultZLibraryConfig,
  getZLibraryAccounts,
  getZLibraryDownloadCandidates,
  isConfirmedZLibraryAccountQuotaError,
  isZLibraryConfigured,
  isZLibraryQuotaError,
  markZLibraryAccountExhausted,
  normalizeSharedZLibraryConfig,
  normalizeZLibrarySearchResponse,
  parseCookiePair,
  parseZLibraryBookFormatsResponse,
  rankZLibraryResults,
  removeZLibraryAccount,
  searchZLibraryBooks,
  sanitizeDownloadFileName,
  setActiveZLibraryAccount,
  toSharedZLibraryConfig,
  upsertZLibraryAccount,
  validateDownloadUrl,
  clearZLibraryRecommendationsCache,
  clearZLibraryHistoryCache,
  createZLibraryLibraryIndex,
  dedupeZLibraryResultsWithIndex,
  fetchMixedZLibraryRecommendations,
  getZLibraryRecommendationDropReason,
  mixZLibraryRecommendationPools,
  rotateZLibraryRecommendationSeed,
  buildZLibraryTasteProfile,
  recordZLibraryDownloadHistory,
  recordZLibraryBookClick,
  dismissZLibraryBook,
  clearZLibraryDismissedBooks,
  loadZLibraryTasteHistory,
  ZLIBRARY_RECOMMENDATION_CRITERIA_LIST,
  ZLIBRARY_RECOMMENDATION_MODES,
  type ZLibraryBookItem,
  type ZLibraryRecommendationCriteria,
} from './zlibraryService';
import {
  diversifyAndRankRecommendations,
  scoreZLibraryRecommendationItem,
  splitAuthors,
  ZLIBRARY_TASTE_HISTORY_STORAGE_KEY,
} from './zlibraryTasteProfile';
import {
  blendAiRecommendationsIntoFeed,
  clearZLibraryAiRecommendationsCache,
  fetchZLibraryAiRecommendations,
  getCachedZLibraryAiRecommendations,
} from './zlibraryAiRecommender';

test('isZLibraryConfigured requires the service to be enabled and credentials to exist', () => {
  assert.equal(
    isZLibraryConfigured({
      enabled: true,
      mirrorUrl: 'https://z-lib.sk',
      remixUserId: '123',
      remixUserKey: 'key',
      email: '',
    }),
    true,
  );
  assert.equal(
    isZLibraryConfigured({
      enabled: false,
      mirrorUrl: 'https://z-lib.sk',
      remixUserId: '123',
      remixUserKey: 'key',
      email: '',
    }),
    false,
  );
});

test('EAPI retries a temporary mirror failure once against a validated advertised mirror', async () => {
  const originalFetch = globalThis.fetch;
  const primaryOrigin = 'https://eapi-retry-primary.example';
  const alternateOrigin = 'https://eapi-retry-alternate.example';
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (urls.length === 1) return new Response('', { status: 503 });
    return new Response(
      JSON.stringify({
        domains: [
          alternateOrigin,
          'http://insecure.example',
          'https://localhost',
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const domains = await fetchZLibraryDomains(primaryOrigin);
    assert.deepEqual(domains, [primaryOrigin, alternateOrigin]);
    assert.equal(urls.length, 4);
    assert.equal(urls[0], `${primaryOrigin}/eapi/info/domains`);
    assert.equal(urls[1], `${primaryOrigin}/eapi/info/domains`);
    assert.equal(urls[2], `${alternateOrigin}/eapi/info/domains`);
    assert.equal(urls[3], `${alternateOrigin}/eapi/info/domains`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('EAPI persists only validated mirror origins for reuse', async () => {
  const originalFetch = globalThis.fetch;
  const primaryOrigin = 'https://mirror-persistence-primary.example';
  const alternateOrigin = 'https://mirror-persistence-alternate.example';
  const storageKey = `khosach_zlib_mirror_pool_v1:${encodeURIComponent(primaryOrigin)}`;
  localStorage.removeItem(storageKey);
  globalThis.fetch = async () => new Response(JSON.stringify({
    domains: [
      alternateOrigin,
      'http://insecure.example',
      'https://localhost',
    ],
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

  try {
    await fetchZLibraryDomains(primaryOrigin);
    const persisted = JSON.parse(localStorage.getItem(storageKey) || 'null') as {
      version: number;
      mirrors: Array<{ origin: string; lastSeenAt: number }>;
    };
    assert.equal(persisted.version, 1);
    assert.deepEqual(
      persisted.mirrors.map((mirror) => mirror.origin),
      [primaryOrigin, alternateOrigin],
    );
    assert.ok(persisted.mirrors.every((mirror) => Number.isFinite(mirror.lastSeenAt)));
  } finally {
    globalThis.fetch = originalFetch;
    localStorage.removeItem(storageKey);
  }
});

test('EAPI uses the persisted last-known-good mirror pool after a cold start', async () => {
  const originalFetch = globalThis.fetch;
  const primaryOrigin = 'https://cold-start-primary.example';
  const alternateOrigin = 'https://cold-start-alternate.example';
  const storageKey = `khosach_zlib_mirror_pool_v1:${encodeURIComponent(primaryOrigin)}`;
  const now = Date.now();
  const searchOrigins: string[] = [];
  localStorage.setItem(storageKey, JSON.stringify({
    version: 1,
    mirrors: [
      { origin: primaryOrigin, lastSeenAt: now },
      { origin: alternateOrigin, lastSeenAt: now },
    ],
  }));
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${primaryOrigin}/eapi/info/domains`) {
      return new Response('', { status: 503 });
    }
    if (url.endsWith('/eapi/info/domains')) {
      return new Response(JSON.stringify({ domains: [alternateOrigin] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const requestOrigin = new URL(url).origin;
    searchOrigins.push(requestOrigin);
    if (requestOrigin === primaryOrigin) return new Response('', { status: 503 });
    return new Response(JSON.stringify({
      success: 1,
      pagination: { current: 1, total_items: 0 },
      books: [],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const freshModuleUrl = new URL('./zlibraryService.ts', import.meta.url);
    freshModuleUrl.searchParams.set('coldStartTest', String(now));
    const freshService = await import(freshModuleUrl.href);
    await freshService.searchZLibraryBooks({
      enabled: true,
      mirrorUrl: primaryOrigin,
      remixUserId: '12345',
      remixUserKey: 'test-session-key',
      email: '',
    }, 'cold start');
    assert.equal(searchOrigins[0], primaryOrigin);
    assert.ok(searchOrigins.includes(alternateOrigin));
  } finally {
    globalThis.fetch = originalFetch;
    localStorage.removeItem(storageKey);
  }
});

test('EAPI follows a validated related-host 307 redirect on its single retry', async () => {
  const originalFetch = globalThis.fetch;
  const primaryOrigin = 'https://redirect-primary.example';
  const alternateOrigin = 'https://www.redirect-primary.example';
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (urls.length === 1) {
      return new Response('', {
        status: 307,
        headers: { Location: `${alternateOrigin}/eapi/info/domains` },
      });
    }
    return new Response(JSON.stringify({ domains: [alternateOrigin] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const domains = await fetchZLibraryDomains(primaryOrigin);
    assert.deepEqual(domains, [primaryOrigin, alternateOrigin]);
    assert.equal(urls.length, 2);
    assert.equal(urls[1], `${alternateOrigin}/eapi/info/domains`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('EAPI rejects an unrelated 307 target and retries only a discovered mirror', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (urls.length === 1) {
      return new Response('', {
        status: 307,
        headers: { Location: 'https://attacker.example/eapi/info/domains' },
      });
    }
    return new Response(JSON.stringify({ domains: ['https://mirror-alt.example'] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const domains = await fetchZLibraryDomains('https://unrelated-redirect-test.example');
    assert.deepEqual(domains, ['https://unrelated-redirect-test.example', 'https://mirror-alt.example']);
    assert.equal(urls.length, 4);
    assert.equal(urls[1], 'https://unrelated-redirect-test.example/eapi/info/domains');
    assert.equal(urls[2], 'https://mirror-alt.example/eapi/info/domains');
    assert.equal(urls[3], 'https://mirror-alt.example/eapi/info/domains');
    assert.equal(urls.some((url) => url.includes('attacker.example')), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('EAPI avoids a failed mirror while its alternate remains healthy', async () => {
  const originalFetch = globalThis.fetch;
  const primaryOrigin = 'https://mirror-health-primary.example';
  const alternateOrigin = 'https://mirror-health-alternate.example';
  const searchOrigins: string[] = [];
  let primaryFailures = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${primaryOrigin}/eapi/info/domains`) {
      return new Response(JSON.stringify({ domains: [alternateOrigin] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === `${alternateOrigin}/eapi/info/domains`) {
      return new Response(JSON.stringify({ domains: [alternateOrigin] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/eapi/book/search')) {
      const origin = new URL(url).origin;
      searchOrigins.push(origin);
      if (origin === primaryOrigin) {
        primaryFailures += 1;
        return new Response('', { status: 503 });
      }
      return new Response(JSON.stringify({
        success: 1,
        pagination: { current: 1, total_items: 0 },
        books: [],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected EAPI request: ${new URL(url).pathname}`);
  };

  try {
    const config = {
      enabled: true,
      mirrorUrl: primaryOrigin,
      remixUserId: '12345',
      remixUserKey: 'test-session-key',
      email: '',
      preferVietnamese: false,
    };
    await searchZLibraryBooks(config, 'test query');
    await searchZLibraryBooks(config, 'test query');
    await searchZLibraryBooks(config, 'test query');

    assert.equal(primaryFailures, 1);
    assert.deepEqual(searchOrigins, [
      primaryOrigin,
      alternateOrigin,
      alternateOrigin,
      alternateOrigin,
    ]);
    const persisted = JSON.parse(
      localStorage.getItem(
        `khosach_zlib_mirror_pool_v1:${encodeURIComponent(primaryOrigin)}`,
      ) || 'null',
    ) as { mirrors: Array<{ origin: string }> };
    assert.ok(persisted.mirrors.some((mirror) => mirror.origin === alternateOrigin));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizeAndValidateHttpsUrl accepts public HTTPS origins and rejects unsafe URLs', () => {
  assert.equal(normalizeAndValidateHttpsUrl('z-lib.sk'), 'https://z-lib.sk');
  assert.equal(normalizeAndValidateHttpsUrl('https://z-lib.sk/eapi/book/search'), 'https://z-lib.sk');

  assert.throws(() => normalizeAndValidateHttpsUrl(''), /Vui lòng nhập/);
  assert.throws(() => normalizeAndValidateHttpsUrl('http://z-lib.sk'), /HTTPS/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://user:pass@z-lib.sk'), /đăng nhập/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://localhost'), /nội bộ/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://127.0.0.1'), /nội bộ/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://192.168.1.5'), /nội bộ/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://10.0.0.8'), /nội bộ/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://172.16.4.2'), /nội bộ/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://100.64.0.1'), /nội bộ/);
  assert.throws(() => normalizeAndValidateHttpsUrl('https://[::1]'), /nội bộ/);
});

test('validateDownloadUrl resolves relative paths and enforces HTTPS safety', () => {
  assert.equal(
    validateDownloadUrl('/dl/12345/abcdef', 'https://z-lib.sk'),
    'https://z-lib.sk/dl/12345/abcdef',
  );
  assert.equal(
    validateDownloadUrl('https://dln1.example.org/file?token=xyz', 'https://z-lib.sk'),
    'https://dln1.example.org/file?token=xyz',
  );
  assert.throws(() => validateDownloadUrl('http://dln1.example.org/file', 'https://z-lib.sk'), /HTTPS/);
  assert.throws(() => validateDownloadUrl('https://127.0.0.1/secret', 'https://z-lib.sk'), /nội bộ/);
});

test('parseCookiePair extracts remix_userid and remix_userkey from raw Cookie headers', () => {
  assert.deepEqual(
    parseCookiePair('Cookie: remix_userid=123456; other=abc; remix_userkey=secretKey99'),
    { remixUserId: '123456', remixUserKey: 'secretKey99' },
  );
  assert.deepEqual(
    parseCookiePair('remix-userid="42"\nremix-userkey="xyz123"'),
    { remixUserId: '42', remixUserKey: 'xyz123' },
  );
});

test('sanitizeDownloadFileName strips illegal characters and preserves extension', () => {
  assert.equal(
    sanitizeDownloadFileName('Đắc Nhân Tâm: Bí quyết?', 'Dale Carnegie', 'epub'),
    'Đắc Nhân Tâm Bí quyết - Dale Carnegie.epub',
  );
  assert.equal(
    sanitizeDownloadFileName('   ', 'Chưa rõ', 'pdf'),
    'ebook-download.pdf',
  );
});

test('formatFileSizeLabel formats bytes cleanly and falls back when bytes are absent', () => {
  assert.equal(formatFileSizeLabel(1572864), '1.50 MB');
  assert.equal(formatFileSizeLabel(12 * 1024 * 1024), '12.0 MB');
  assert.equal(formatFileSizeLabel(2048), '2 KB');
  assert.equal(formatFileSizeLabel(undefined, '3.4 MB'), '3.4 MB');
  assert.equal(formatFileSizeLabel(undefined, ''), undefined);
});

test('normalizeZLibrarySearchResponse keeps only EPUB/PDF items and rejects HTML', () => {
  const result = normalizeZLibrarySearchResponse(
    {
      success: 1,
      pagination: { current: 1, total_items: 4 },
      books: [
        {
          id: 101,
          hash: 'aaa111',
          title: 'Nhà Giả Kim',
          author: 'Paulo Coelho',
          extension: 'epub',
          filesize: 1048576,
          year: '2020',
          language: 'Vietnamese',
          cover: 'https://covers.example.org/101.jpg',
        },
        {
          id: 102,
          hash: 'bbb222',
          title: 'Clean Code',
          author: 'Robert Martin',
          extension: 'pdf',
          filesizeString: '5.2 MB',
        },
        {
          id: 103,
          hash: 'ccc333',
          title: 'Unsupported Mobi',
          author: 'Someone',
          extension: 'mobi',
        },
        {
          id: 101,
          hash: 'aaa111',
          title: 'Nhà Giả Kim Duplicate',
          author: 'Paulo Coelho',
          extension: 'epub',
        },
      ],
    },
    'https://z-lib.sk',
  );

  assert.equal(result.items.length, 2);
  assert.equal(result.totalCount, 4);
  assert.equal(result.items[0].externalSourceId, buildExternalSourceId(101, 'aaa111'));
  assert.equal(result.items[0].format, 'epub');
  assert.equal(result.items[0].fileSizeLabel, '1.00 MB');
  assert.equal(result.items[1].format, 'pdf');
  assert.equal(result.items[1].fileSizeLabel, '5.2 MB');

  assert.throws(
    () => normalizeZLibrarySearchResponse('<!DOCTYPE html><html><body>Just a moment...</body></html>', 'https://z-lib.sk'),
    /CAPTCHA|Cloudflare|HTML/,
  );
});

test('dedupeZLibraryResults matches local ebooks by externalSourceId and title+author', () => {
  const localEbooks: EbookRecord[] = [
    {
      id: 'eb-1',
      title: 'Tên khác trong kho',
      author: 'Tác giả khác',
      filePath: 'book1.epub',
      format: 'epub',
      fileAvailable: true,
      externalSourceId: 'zlibrary:101:aaa111',
    },
    {
      id: 'eb-2',
      title: 'Sapiens',
      author: 'Yuval Noah Harari',
      filePath: 'sapiens.pdf',
      format: 'pdf',
      fileAvailable: true,
    },
  ];
  const localBooks: BookRecord[] = [
    {
      id: 'paper-1',
      title: 'Clean Code',
      author: 'Robert Martin',
    },
  ];

  const deduped = dedupeZLibraryResults(
    [
      {
        id: '101',
        hash: 'aaa111',
        externalSourceId: 'zlibrary:101:aaa111',
        title: 'Bản gốc Z-Lib',
        author: 'Unknown',
        format: 'epub',
      },
      {
        id: '202',
        hash: 'bbb222',
        externalSourceId: 'zlibrary:202:bbb222',
        title: 'sapiens',
        author: 'Yuval Noah Harari',
        format: 'pdf',
      },
      {
        id: '303',
        hash: 'ccc333',
        externalSourceId: 'zlibrary:303:ccc333',
        title: 'Clean Code',
        author: 'Robert Martin',
        format: 'pdf',
      },
      {
        id: '404',
        hash: 'ddd444',
        externalSourceId: 'zlibrary:404:ddd444',
        title: 'Dune',
        author: 'Frank Herbert',
        format: 'epub',
      },
    ],
    localEbooks,
    localBooks,
  );

  assert.equal(deduped[0].alreadyInLibrary, true);
  assert.equal(deduped[0].matchedLocalBookId, 'eb-1');
  assert.equal(deduped[1].alreadyInLibrary, true);
  assert.equal(deduped[1].matchedLocalBookId, 'eb-2');
  assert.equal(deduped[2].alreadyInLibrary, false);
  assert.equal(deduped[2].matchedLocalKind, 'paper');
  assert.equal(deduped[3].alreadyInLibrary, false);
  assert.equal(deduped[3].matchedLocalBookId, undefined);
});

test('buildZLibrarySearchFormBody normalizes Vietnamese NFC query and sets priority params', () => {
  const nfdQuery = 'Đắc Nhân Tâm'.normalize('NFD');
  const body = buildZLibrarySearchFormBody(nfdQuery, {
    page: 1,
    limit: 20,
    language: 'vietnamese',
  });
  const params = new URLSearchParams(body);
  assert.equal(params.get('message'), 'Đắc Nhân Tâm'.normalize('NFC'));
  assert.equal(params.get('order'), 'bestmatch');
  assert.deepEqual(params.getAll('extensions[]'), ['epub', 'pdf']);
  assert.deepEqual(params.getAll('languages[]'), ['vietnamese']);
});

test('language helpers identify Vietnamese books accurately', () => {
  assert.equal(hasVietnameseDiacritics('Đắc Nhân Tâm'), true);
  assert.equal(hasVietnameseDiacritics('Clean Code'), false);
  assert.equal(isVietnameseBookItem({ title: 'Sapiens', author: 'Harari', language: 'vietnamese' }), true);
  assert.equal(isVietnameseBookItem({ title: 'Nhà Giả Kim', author: 'Paulo Coelho', language: 'English' }), true);
  assert.equal(isVietnameseBookItem({ title: 'The Alchemist', author: 'Paulo Coelho', language: 'English' }), false);
  assert.equal(formatZLibraryLanguageLabel('vietnamese'), 'Tiếng Việt');
  assert.equal(formatZLibraryLanguageLabel('English'), 'Tiếng Anh');
});

test('rankZLibraryResults prioritizes Vietnamese books and exact accented keywords first', () => {
  const ranked = rankZLibraryResults(
    [
      {
        id: '1',
        hash: 'h1',
        externalSourceId: 'zlibrary:1:h1',
        title: 'Su ky Tu Ma Thien',
        author: 'Tư Mã Thiên',
        format: 'pdf',
        language: 'English',
      },
      {
        id: '2',
        hash: 'h2',
        externalSourceId: 'zlibrary:2:h2',
        title: 'Sư Ký Đời Người',
        author: 'Nguyễn A',
        format: 'epub',
        language: 'Vietnamese',
      },
      {
        id: '3',
        hash: 'h3',
        externalSourceId: 'zlibrary:3:h3',
        title: 'Sử Ký Tư Mã Thiên (Tái bản)',
        author: 'Tư Mã Thiên',
        format: 'epub',
        language: 'Vietnamese',
      },
      {
        id: '4',
        hash: 'h4',
        externalSourceId: 'zlibrary:4:h4',
        title: 'Sử Ký',
        author: 'Tư Mã Thiên',
        format: 'epub',
        language: 'Vietnamese',
      },
      {
        id: '5',
        hash: 'h5',
        externalSourceId: 'zlibrary:5:h5',
        title: 'Shiji: Records of the Grand Historian',
        author: 'Sima Qian',
        format: 'epub',
        language: 'English',
      },
    ],
    'Sử Ký',
    { prioritizeVietnamese: true },
  );

  assert.deepEqual(
    ranked.map((item) => item.id),
    ['4', '3', '2', '1', '5'],
  );
});

test('filterZLibraryResultsNotInEbookLibrary hides ebooks but preserves paper books', () => {
  const localEbooks: EbookRecord[] = [
    {
      id: 'eb-1',
      title: 'Đắc Nhân Tâm',
      author: 'Dale Carnegie',
      filePath: 'dac-nhan-tam.epub',
      format: 'epub',
      fileAvailable: true,
    },
  ];
  const localBooks: BookRecord[] = [
    {
      id: 'paper-1',
      title: 'Nhà Giả Kim',
      author: 'Paulo Coelho',
    },
  ];

  const deduped = dedupeZLibraryResults(
    [
      {
        id: '10',
        hash: 'aa',
        externalSourceId: 'zlibrary:10:aa',
        title: 'Đắc Nhân Tâm (Tái bản 2023)',
        author: 'Dale Carnegie',
        format: 'epub',
      },
      {
        id: '11',
        hash: 'bb',
        externalSourceId: 'zlibrary:11:bb',
        title: 'Nhà Giả Kim (Tái bản 2020)',
        author: 'Paulo Coelho',
        format: 'pdf',
      },
      {
        id: '12',
        hash: 'cc',
        externalSourceId: 'zlibrary:12:cc',
        title: 'Tuổi Trẻ Đáng Giá Bao Nhiêu',
        author: 'Rosie Nguyễn',
        format: 'epub',
      },
    ],
    localEbooks,
    localBooks,
  );

  const visible = filterZLibraryResultsNotInEbookLibrary(deduped);
  assert.deepEqual(visible.map((item) => item.id), ['11', '12']);
  assert.equal(visible[0].matchedLocalKind, 'paper');
  assert.equal(visible[0].alreadyInLibrary, false);
  assert.equal(visible[1].matchedLocalKind, undefined);
});

test('normalizeSharedZLibraryConfig and toSharedZLibraryConfig preserve shared fields and omit quota data', () => {
  assert.equal(normalizeSharedZLibraryConfig(null), null);
  assert.equal(normalizeSharedZLibraryConfig({}), null);

  const normalized = normalizeSharedZLibraryConfig({
    enabled: true,
    mirrorUrl: ' https://z-lib.sk ',
    remixUserId: ' 12345 ',
    remixUserKey: ' abcdef ',
    email: ' family@example.com ',
    preferVietnamese: false,
    updatedAt: 1700000000000,
    quotaUsed: 3,
    quotaLimit: 10,
  });

  assert.deepEqual(normalized, {
    enabled: true,
    mirrorUrl: 'https://z-lib.sk',
    remixUserId: '12345',
    remixUserKey: 'abcdef',
    email: 'family@example.com',
    preferVietnamese: false,
    updatedAt: 1700000000000,
  });

  const payload = toSharedZLibraryConfig({
    enabled: true,
    mirrorUrl: 'https://z-lib.sk',
    remixUserId: '12345',
    remixUserKey: 'abcdef',
    email: 'family@example.com',
    preferVietnamese: true,
    updatedAt: 1700000005000,
    quotaUsed: 5,
    quotaLimit: 10,
  } as Parameters<typeof toSharedZLibraryConfig>[0]);

  assert.equal('quotaUsed' in payload, false);
  assert.equal('quotaLimit' in payload, false);
  assert.equal(payload.updatedAt, 1700000005000);
});

test('formatZLibraryError replaces HTTP 307, 502, and 404 codes with friendly Vietnamese messages', () => {
  const err307 = formatZLibraryError(new Error('Tải tệp thất bại (HTTP 307).'));
  assert.equal(err307.includes('307'), false);
  assert.match(err307, /chuyển hướng|Mirror URL/i);

  const err502 = formatZLibraryError(new Error('Tìm kiếm thất bại (HTTP 502).'));
  assert.equal(err502.includes('502'), false);
  assert.match(err502, /đang bận|gián đoạn/i);

  const err404 = formatZLibraryError(new Error('HTTP 404 Not Found'));
  assert.equal(err404.includes('404'), false);
  assert.match(err404, /Không tìm thấy/i);
});

test('ZLIBRARY_RECOMMENDATION_CRITERIA_LIST contains all 4 required criteria', () => {
  const ids = ZLIBRARY_RECOMMENDATION_CRITERIA_LIST.map((c) => c.id);
  assert.deepEqual(ids, ['classic_vn', 'popular', 'downloaded', 'trending']);
  assert.equal(typeof clearZLibraryRecommendationsCache, 'function');
  clearZLibraryRecommendationsCache();
});

test('recommendation Vietnamese pool strictly rejects mismatched, CJK, and unaccented metadata', () => {
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Đắc Nhân Tâm', author: 'Dale Carnegie', language: 'English' },
      'vi',
      'popular',
    ),
    'lang_mismatch',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: '三体', author: '刘慈欣', language: 'Vietnamese' },
      'vi',
      'popular',
    ),
    'cjk_script',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Clean Code', author: 'Robert Martin', language: 'Vietnamese' },
      'vi',
      'popular',
    ),
    'no_vietnamese_diacritics',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Clean Code', author: 'Nguyễn Văn A', language: 'Vietnamese' },
      'vi',
      'popular',
    ),
    'no_vietnamese_diacritics',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Đắc Nhân Tâm', author: 'Dale Carnegie', language: 'Vietnamese' },
      'vi',
      'popular',
    ),
    undefined,
  );
});

test('classic recommendations exclude religious books by title, author, and metadata tags', () => {
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Kinh Thánh', author: 'Unknown' },
      'vi',
      'classic_vn',
    ),
    'religious_classic_excluded',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Collected works', author: 'Thomas Aquinas' },
      'other',
      'classic_vn',
    ),
    'religious_classic_excluded',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'A classic novel', author: 'A. Author', recommendationTags: ['Religion'] },
      'other',
      'classic_vn',
    ),
    'religious_classic_excluded',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Tuyển tập', author: 'Unknown', recommendationTags: ['Phật giáo'] },
      'vi',
      'classic_vn',
    ),
    'religious_classic_excluded',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Kinh sách và nghi lễ', author: 'Unknown' },
      'vi',
      'classic_vn',
    ),
    'religious_classic_excluded',
  );
  assert.equal(
    getZLibraryRecommendationDropReason(
      { title: 'Tắt đèn', author: 'Ngô Tất Tố' },
      'vi',
      'classic_vn',
    ),
    undefined,
  );
});

test('recommendation mixer keeps the 60/30/10 language ratio and balances all four topics', () => {
  const topics: ZLibraryRecommendationCriteria[] = ['classic_vn', 'popular', 'downloaded', 'trending'];
  const makeBucket = (topic: ZLibraryRecommendationCriteria, pool: 'vi' | 'en' | 'other_lang', count: number) =>
    Array.from({ length: count }, (_, index): ZLibraryBookItem => ({
      id: `${topic}-${pool}-${index}`,
      hash: `${topic}-${pool}-${index}`,
      externalSourceId: `${topic}-${pool}-${index}`,
      title: `Book ${index}`,
      author: 'Author',
      format: 'epub',
      language: pool === 'vi' ? 'Vietnamese' : pool === 'en' ? 'English' : 'French',
      recommendationPool: pool,
      recommendationTopic: topic,
    }));
  const viBuckets = new Map(topics.map((topic) => [topic, makeBucket(topic, 'vi', 10)]));
  const enBuckets = new Map(topics.map((topic) => [topic, makeBucket(topic, 'en', 10)]));
  const otherLangBuckets = new Map(topics.map((topic) => [topic, makeBucket(topic, 'other_lang', 10)]));

  const result = mixZLibraryRecommendationPools(viBuckets, enBuckets, 30, 1, otherLangBuckets);
  assert.equal(result.items.length, 30);
  assert.equal(result.viCount, 18);
  assert.equal(result.enCount, 9);
  assert.equal(result.otherLangCount, 3);
  assert.equal(result.otherCount, 12);
  assert.equal(result.fallbackUsed, false);
  assert.deepEqual(
    new Set(result.items.map((item) => item.recommendationTopic)),
    new Set(topics),
  );
});

test('recommendation mixer backfills gracefully when Vietnamese bucket is smaller than target', () => {
  const topics: ZLibraryRecommendationCriteria[] = ['classic_vn', 'popular', 'downloaded', 'trending'];
  const makeBucket = (topic: ZLibraryRecommendationCriteria, pool: 'vi' | 'en' | 'other_lang', count: number) =>
    Array.from({ length: count }, (_, index): ZLibraryBookItem => ({
      id: `${topic}-${pool}-${index}`,
      hash: `${topic}-${pool}-${index}`,
      externalSourceId: `${topic}-${pool}-${index}`,
      title: `Book ${index}`,
      author: 'Author',
      format: 'epub',
      language: pool === 'vi' ? 'Vietnamese' : pool === 'en' ? 'English' : 'Japanese',
      recommendationPool: pool,
      recommendationTopic: topic,
    }));
  const viBuckets = new Map(topics.map((topic) => [topic, makeBucket(topic, 'vi', 3)]));
  const enBuckets = new Map(topics.map((topic) => [topic, makeBucket(topic, 'en', 5)]));
  const otherLangBuckets = new Map(topics.map((topic) => [topic, makeBucket(topic, 'other_lang', 2)]));

  const result = mixZLibraryRecommendationPools(viBuckets, enBuckets, 30, 1, otherLangBuckets);
  assert.equal(result.viCount, 12);
  assert.equal(result.otherCount, 18);
  assert.equal(result.items.length, 30);
  assert.equal(result.fallbackUsed, true);
});

test('recommendation fetch bounds concurrent EAPI searches', async () => {
  const originalFetch = globalThis.fetch;
  let activeRequests = 0;
  let maximumConcurrentRequests = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/eapi/info/domains')) {
      return new Response(JSON.stringify({ domains: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    activeRequests += 1;
    maximumConcurrentRequests = Math.max(maximumConcurrentRequests, activeRequests);
    await new Promise((resolve) => setTimeout(resolve, 20));
    activeRequests -= 1;
    return new Response(JSON.stringify({
      success: 1,
      pagination: { current: 1, total_items: 0 },
      books: [],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    await fetchMixedZLibraryRecommendations({
      enabled: true,
      mirrorUrl: 'https://recommendation-concurrency.example',
      remixUserId: '12345',
      remixUserKey: 'test-session-key',
      email: '',
    }, { page: 31, limit: 30, forceRefresh: true });
    assert.equal(maximumConcurrentRequests, 4);
  } finally {
    globalThis.fetch = originalFetch;
    clearZLibraryRecommendationsCache();
  }
});

test('buildZLibrarySearchFormBody encodes custom order and year filters', () => {
  const body = buildZLibrarySearchFormBody('Tuổi thơ dữ dội', {
    page: 2,
    limit: 25,
    language: 'vietnamese',
    order: 'popular',
    yearFrom: 2020,
    yearTo: 2026,
  });
  const decoded = decodeURIComponent(body);
  assert.match(decoded, /message=Tuổi thơ dữ dội/);
  assert.match(decoded, /order=popular/);
  assert.match(decoded, /page=2/);
  assert.match(decoded, /limit=25/);
  assert.match(decoded, /languages\[\]=vietnamese/);
  assert.match(decoded, /yearFrom=2020/);
  assert.match(decoded, /yearTo=2026/);
});

test('ZLIBRARY_RECOMMENDATION_MODES defines all 5 personalized discovery modes', () => {
  assert.deepEqual(
    ZLIBRARY_RECOMMENDATION_MODES.map((m) => m.id),
    ['for_you', 'history', 'authors', 'genres', 'discover'],
  );
});

test('buildZLibraryTasteProfile extracts download seeds, favorite authors, and categories with recency weighting', () => {
  const now = Date.now();
  const localEbooks: EbookRecord[] = [
    {
      id: 'eb-1',
      title: 'Rừng Na Uy',
      author: 'Haruki Murakami',
      category: 'Văn học',
      filePath: 'rung-na-uy.epub',
      format: 'epub',
      fileAvailable: true,
      externalSourceId: 'zlibrary:5001:hash5001',
      lastOpenedAt: now - 2 * 24 * 60 * 60 * 1000,
      lastProgress: 0.45,
    },
    {
      id: 'eb-2',
      title: 'Kafka Bên Bờ Biển',
      author: 'Haruki Murakami',
      category: 'Văn học',
      filePath: 'kafka.epub',
      format: 'epub',
      fileAvailable: true,
      isCompleted: true,
      completedAt: now - 10 * 24 * 60 * 60 * 1000,
    },
    {
      id: 'eb-3',
      title: 'Sách chưa rõ tác giả',
      author: 'Chưa rõ',
      category: 'NONE',
      filePath: 'unknown.pdf',
      format: 'pdf',
      fileAvailable: true,
    },
  ];
  const localBooks: BookRecord[] = [
    {
      id: 'b-1',
      title: 'Tâm Lý Học Về Tiền',
      author: 'Morgan Housel',
      category: 'Tâm lý',
    },
  ];
  const remoteDownloads: ZLibraryBookItem[] = [
    {
      id: '9001',
      hash: 'rem9001',
      externalSourceId: 'zlibrary:9001:rem9001',
      title: 'Tư Duy Nhanh Và Chậm',
      author: 'Daniel Kahneman',
      format: 'epub',
      language: 'Vietnamese',
      recommendationTags: ['Psychology'],
    },
  ];

  const profile = buildZLibraryTasteProfile({
    localEbooks,
    localBooks,
    remoteDownloads,
    history: { downloads: [], clicks: [], dismissedIds: [] },
    preferVietnamese: true,
    now,
  });

  assert.equal(profile.hasPersonalSignals, true);
  assert.equal(profile.historyCount, 2);
  assert.ok(profile.seedBooks.some((s) => s.id === '5001' && s.hash === 'hash5001'));
  assert.ok(profile.seedBooks.some((s) => s.id === '9001' && s.hash === 'rem9001'));
  assert.equal(profile.topAuthors[0].raw, 'Haruki Murakami');
  assert.equal(
    profile.topAuthors.some((a) => a.normalized === 'chua ro'),
    false,
  );
  assert.ok(profile.topCategories.some((c) => c.viQuery === 'tâm lý học'));
  assert.ok(profile.summaryHighlights.length >= 2);
});

test('diversifyAndRankRecommendations prioritizes history/author matches and limits author repetition', () => {
  const profile = buildZLibraryTasteProfile({
    localEbooks: [
      {
        id: 'eb-1',
        title: 'Rừng Na Uy',
        author: 'Haruki Murakami',
        category: 'Văn học',
        filePath: 'rung-na-uy.epub',
        format: 'epub',
        fileAvailable: true,
        externalSourceId: 'zlibrary:10:aa',
      },
    ],
    localBooks: [
      {
        id: 'paper-1',
        title: 'Dune',
        author: 'Frank Herbert',
      },
    ],
    history: { downloads: [], clicks: [], dismissedIds: [] },
    preferVietnamese: true,
  });

  const candidates: ZLibraryBookItem[] = [
    {
      id: '1',
      hash: 'h1',
      externalSourceId: 'zlibrary:1:h1',
      title: 'Sách phổ thông A',
      author: 'Author A',
      format: 'pdf',
      language: 'Vietnamese',
      recommendationPool: 'vi',
      recommendationSource: 'discover',
    },
    {
      id: '2',
      hash: 'h2',
      externalSourceId: 'zlibrary:2:h2',
      title: '1Q84 Tập 1',
      author: 'Haruki Murakami',
      format: 'epub',
      language: 'Vietnamese',
      recommendationPool: 'vi',
      recommendationSource: 'author',
      coverUrl: 'https://covers.example.org/2.jpg',
    },
    {
      id: '3',
      hash: 'h3',
      externalSourceId: 'zlibrary:3:h3',
      title: '1Q84 Tập 2',
      author: 'Haruki Murakami',
      format: 'epub',
      language: 'Vietnamese',
      recommendationPool: 'vi',
      recommendationSource: 'author',
    },
    {
      id: '4',
      hash: 'h4',
      externalSourceId: 'zlibrary:4:h4',
      title: '1Q84 Tập 3',
      author: 'Haruki Murakami',
      format: 'epub',
      language: 'Vietnamese',
      recommendationPool: 'vi',
      recommendationSource: 'author',
    },
    {
      id: '5',
      hash: 'h5',
      externalSourceId: 'zlibrary:5:h5',
      title: 'Bản tương tự đã tải',
      author: 'Banana Yoshimoto',
      format: 'epub',
      language: 'Vietnamese',
      recommendationPool: 'vi',
      recommendationSource: 'history',
      recommendationSeedTitle: 'Rừng Na Uy',
      coverUrl: 'https://covers.example.org/5.jpg',
    },
  ];

  const ranked = diversifyAndRankRecommendations(candidates, profile, {
    limit: 3,
    maxPerAuthor: 2,
    preferredViRatio: 1,
  });

  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].id, '5');
  assert.match(ranked[0].recommendationReason || '', /Rừng Na Uy/);
  assert.equal(ranked[1].id, '2');
  assert.match(ranked[1].recommendationReason || '', /Haruki Murakami/);
  assert.ok(ranked.filter((item) => item.author === 'Haruki Murakami').length <= 2);
});

test('local taste history records downloads, clicks, and dismissed IDs cleanly', () => {
  localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  try {
    recordZLibraryDownloadHistory({
      externalSourceId: 'zlibrary:777:abc',
      title: 'Nhà Giả Kim',
      author: 'Paulo Coelho',
      language: 'Vietnamese',
    });
    recordZLibraryBookClick({
      externalSourceId: 'zlibrary:888:def',
      title: 'Hoàng Tử Bé',
      author: 'Saint-Exupéry',
    });
    dismissZLibraryBook('zlibrary:999:ghi');
    dismissZLibraryBook('zlibrary:777:abc');
    // Re-downloading removes item from dismissedIds
    recordZLibraryDownloadHistory({
      externalSourceId: 'zlibrary:777:abc',
      title: 'Nhà Giả Kim',
      author: 'Paulo Coelho',
    });

    const history = loadZLibraryTasteHistory();
    assert.equal(history.downloads.length, 1);
    assert.equal(history.downloads[0].id, '777');
    assert.equal(history.clicks.length, 1);
    assert.deepEqual(history.dismissedIds, ['zlibrary:999:ghi']);
    clearZLibraryDismissedBooks();
    assert.deepEqual(loadZLibraryTasteHistory().dismissedIds, []);
  } finally {
    localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  }
});

test('fetchMixedZLibraryRecommendations uses remote history and similar-book endpoints when available', async () => {
  localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  clearZLibraryRecommendationsCache();
  clearZLibraryHistoryCache();
  const originalFetch = globalThis.fetch;
  const requestedPaths: string[] = [];

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requestedPaths.push(url.pathname);
    if (url.pathname === '/eapi/info/domains') {
      return new Response(JSON.stringify({ domains: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/eapi/user/book/downloaded') {
      return new Response(JSON.stringify({
        success: 1,
        books: [{
          id: 321,
          hash: 'dl321',
          title: 'Biên Niên Ký Chim Vặn Dây Cót',
          author: 'Haruki Murakami',
          extension: 'epub',
          language: 'Vietnamese',
        }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/eapi/book/321/dl321/similar') {
      return new Response(JSON.stringify({
        success: 1,
        books: [{
          id: 654,
          hash: 'sim654',
          title: 'Phía Nam Biên Giới Phía Tây Mặt Trời',
          author: 'Haruki Murakami',
          extension: 'epub',
          language: 'Vietnamese',
        }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      success: 1,
      pagination: { current: 1, total_items: 1 },
      books: [{
        id: 789,
        hash: 'srch789',
        title: 'Người Đua Diều',
        author: 'Khaled Hosseini',
        extension: 'epub',
        language: 'Vietnamese',
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const result = await fetchMixedZLibraryRecommendations({
      enabled: true,
      mirrorUrl: 'https://personalized-test.example',
      remixUserId: '999',
      remixUserKey: 'secret',
      email: '',
    }, {
      mode: 'history',
      limit: 10,
      page: 1,
      forceRefresh: true,
    });

    assert.ok(requestedPaths.includes('/eapi/user/book/downloaded'));
    assert.ok(requestedPaths.includes('/eapi/book/321/dl321/similar'));
    assert.equal(result.usedPersonalization, true);
    assert.equal(result.historyCount, 1);
    assert.ok(result.items.some((item) => item.id === '654'));
    assert.ok(result.items.find((item) => item.id === '654')?.recommendationReason);

    const nextSeed = rotateZLibraryRecommendationSeed();
    assert.ok(nextSeed.length > 0);
  } finally {
    globalThis.fetch = originalFetch;
    clearZLibraryRecommendationsCache();
    clearZLibraryHistoryCache();
    localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  }
});

test('indexed deduplication matches large local library accurately', () => {
  const localEbooks: EbookRecord[] = Array.from({ length: 500 }, (_, i) => ({
    id: `eb-${i}`,
    title: `Sách Kho Mẫu Số ${i}`,
    author: `Tác Giả ${i}`,
    filePath: `book-${i}.epub`,
    format: 'epub',
    fileAvailable: true,
  }));
  localEbooks.push({
    id: 'eb-special',
    title: 'Đắc Nhân Tâm',
    author: 'Dale Carnegie',
    filePath: 'dnt.epub',
    format: 'epub',
    fileAvailable: true,
  });

  const index = createZLibraryLibraryIndex(localEbooks, [
    { id: 'paper-special', title: 'Sapiens Lược Sử Loài Người', author: 'Yuval Noah Harari' },
  ]);

  const deduped = dedupeZLibraryResultsWithIndex([
    {
      id: '1',
      hash: 'a',
      externalSourceId: 'zlibrary:1:a',
      title: 'Đắc Nhân Tâm (Tái bản 2024)',
      author: 'Carnegie, Dale',
      format: 'epub',
    },
    {
      id: '2',
      hash: 'b',
      externalSourceId: 'zlibrary:2:b',
      title: 'Sapiens Lược Sử Loài Người',
      author: 'Yuval Noah Harari',
      format: 'pdf',
    },
    {
      id: '3',
      hash: 'c',
      externalSourceId: 'zlibrary:3:c',
      title: 'Cuốn Sách Hoàn Toàn Mới',
      author: 'Nguyễn Nhật Ánh',
      format: 'epub',
    },
  ], index);

  assert.equal(deduped[0].alreadyInLibrary, true);
  assert.equal(deduped[0].matchedLocalBookId, 'eb-special');
  assert.equal(deduped[1].alreadyInLibrary, false);
  assert.equal(deduped[1].matchedLocalKind, 'paper');
  assert.equal(deduped[2].alreadyInLibrary, false);
});

test('diversifyAndRankRecommendations with shuffleSeed blends sources randomly into one list', () => {
  const profile = buildZLibraryTasteProfile({
    localEbooks: [
      {
        id: 'eb-1',
        title: 'Rừng Na Uy',
        author: 'Haruki Murakami',
        category: 'Văn học',
        filePath: 'rung-na-uy.epub',
        format: 'epub',
        fileAvailable: true,
        externalSourceId: 'zlibrary:10:aa',
      },
    ],
    history: { downloads: [], clicks: [], dismissedIds: [] },
    preferVietnamese: true,
  });

  const makeItem = (
    id: string,
    source: 'history' | 'author' | 'genre' | 'discover',
    author: string,
  ): ZLibraryBookItem => ({
    id,
    hash: `h${id}`,
    externalSourceId: `zlibrary:${id}:h${id}`,
    title: `Sách Tiếng Việt ${id}`,
    author,
    format: 'epub',
    language: 'Vietnamese',
    recommendationPool: 'vi',
    recommendationSource: source,
  });

  const candidates = [
    makeItem('1', 'history', 'Tác giả A'),
    makeItem('2', 'history', 'Tác giả B'),
    makeItem('3', 'author', 'Haruki Murakami'),
    makeItem('4', 'author', 'Tác giả C'),
    makeItem('5', 'genre', 'Tác giả D'),
    makeItem('6', 'genre', 'Tác giả E'),
    makeItem('7', 'discover', 'Tác giả F'),
    makeItem('8', 'discover', 'Tác giả G'),
  ];

  const runA = diversifyAndRankRecommendations(candidates, profile, {
    limit: 8,
    preferredViRatio: 1,
    shuffleSeed: 'seed-alpha',
  });
  const runB = diversifyAndRankRecommendations(candidates, profile, {
    limit: 8,
    preferredViRatio: 1,
    shuffleSeed: 'seed-beta',
  });

  assert.equal(runA.length, 8);
  assert.equal(runB.length, 8);
  // First 4 items should span all 4 sources in round 1
  const firstRoundSources = new Set(runA.slice(0, 4).map((item) => item.recommendationSource));
  assert.equal(firstRoundSources.size, 4);
  // Different seeds produce different blended orders
  assert.notDeepEqual(
    runA.map((item) => item.id),
    runB.map((item) => item.id),
  );
});

test('personalized recommendations strictly exclude local ebooks while keeping local paper books', async () => {
  localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  clearZLibraryRecommendationsCache();
  clearZLibraryHistoryCache();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/eapi/info/domains') {
      return new Response(JSON.stringify({ domains: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/eapi/user/book/downloaded') {
      return new Response(JSON.stringify({ success: 1, books: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      success: 1,
      pagination: { current: 1, total_items: 3 },
      books: [
        {
          id: 1001,
          hash: 'eb1001',
          title: 'Rừng Na Uy',
          author: 'Haruki Murakami',
          extension: 'epub',
          language: 'Vietnamese',
        },
        {
          id: 1002,
          hash: 'pp1002',
          title: 'Phía Nam Biên Giới',
          author: 'Haruki Murakami',
          extension: 'epub',
          language: 'Vietnamese',
        },
        {
          id: 1003,
          hash: 'nw1003',
          title: 'Biên Niên Ký Chim Vặn Dây Cót',
          author: 'Haruki Murakami',
          extension: 'epub',
          language: 'Vietnamese',
        },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const result = await fetchMixedZLibraryRecommendations({
      enabled: true,
      mirrorUrl: 'https://ebook-filter-test.example',
      remixUserId: '888',
      remixUserKey: 'secret',
      email: '',
    }, {
      mode: 'for_you',
      limit: 10,
      page: 1,
      forceRefresh: true,
      localEbooks: [{
        id: 'eb-owned',
        title: 'Rừng Na Uy',
        author: 'Haruki Murakami',
        category: 'Văn học',
        filePath: 'rung-na-uy.epub',
        format: 'epub',
        fileAvailable: true,
      }],
      localBooks: [{
        id: 'paper-owned',
        title: 'Phía Nam Biên Giới',
        author: 'Haruki Murakami',
        category: 'Văn học',
      }],
    });

    assert.equal(result.items.some((item) => item.id === '1001'), false);
    const paperMatch = result.items.find((item) => item.id === '1002');
    assert.ok(paperMatch);
    assert.equal(paperMatch.alreadyInLibrary, false);
    assert.equal(paperMatch.matchedLocalKind, 'paper');
    assert.ok(result.items.some((item) => item.id === '1003'));
  } finally {
    globalThis.fetch = originalFetch;
    clearZLibraryRecommendationsCache();
    clearZLibraryHistoryCache();
    localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  }
});

test('buildZLibraryEditionKeys deduplicates NFD/NFC, translator suffixes, genre tags, and identical files while keeping distinct volumes', () => {
  const keysA = new Set(buildZLibraryEditionKeys({
    title: 'Người Bí Ẩn Khoác Áo Hồng Y'.normalize('NFD'),
    author: 'Alexandre Dumas',
    format: 'epub',
    fileSizeBytes: 943104,
  }));
  const keysB = buildZLibraryEditionKeys({
    title: 'Người bí ẩn khoác áo hồng y'.normalize('NFC'),
    author: 'Alexandre Dumas, Nguyễn Đăng Thuần',
    format: 'epub',
    fileSizeBytes: 943104,
  });
  assert.equal(keysB.some((k) => keysA.has(k)), true);

  const genreA = new Set(buildZLibraryEditionKeys({
    title: 'Nam tước trên cây – Tiểu thuyết',
    author: 'Italo Calvino',
    format: 'epub',
  }));
  const genreB = buildZLibraryEditionKeys({
    title: 'Nam tước trên cây',
    author: 'Italo Calvino',
    format: 'epub',
  });
  assert.equal(genreB.some((k) => genreA.has(k)), true);

  const sameFileA = new Set(buildZLibraryEditionKeys({
    title: 'Người Bí Ẩn Khoác Áo Hồng Y',
    author: 'Alexandre Dumas',
    format: 'epub',
    fileSizeBytes: 943104,
  }));
  const sameFileB = buildZLibraryEditionKeys({
    title: 'Người bí ẩn khoác áo hồng y',
    author: 'Dumas Alexandre',
    format: 'epub',
    fileSizeBytes: 943104,
  });
  assert.equal(sameFileB.some((k) => sameFileA.has(k)), true);

  const vol1 = new Set(buildZLibraryEditionKeys({
    title: 'Tiệm sách cũ Biblia – Tập 1',
    author: 'Mikami En',
    format: 'epub',
    fileSizeBytes: 500000,
  }));
  const vol2 = buildZLibraryEditionKeys({
    title: 'Tiệm sách cũ Biblia – Tập 2',
    author: 'Mikami En',
    format: 'epub',
    fileSizeBytes: 520000,
  });
  assert.equal(vol2.some((k) => vol1.has(k)), false);
});

test('multi-account Z-Library helpers upsert, switch, exhaust, prioritize failover, and serialize shared accounts', () => {
  let config = createDefaultZLibraryConfig();
  config = upsertZLibraryAccount(config, {
    remixUserId: '101',
    remixUserKey: 'key-101',
    email: 'acc1@example.com',
    quota: { used: 3, limit: 10, remaining: 7, checkedAt: 1700000000000 },
  });
  config = upsertZLibraryAccount(config, {
    remixUserId: '202',
    remixUserKey: 'key-202',
    email: 'acc2@example.com',
    quota: { used: 1, limit: 10, remaining: 9, checkedAt: 1700000000000 },
  });

  assert.equal(getZLibraryAccounts(config).length, 2);
  assert.equal(config.remixUserId, '202');

  config = setActiveZLibraryAccount(config, '101');
  assert.equal(config.remixUserId, '101');
  assert.equal(config.email, 'acc1@example.com');

  const today = '2026-12-23';
  const exhausted = markZLibraryAccountExhausted(config, '101', new Date('2026-12-23T10:00:00').getTime());
  const candidates = getZLibraryDownloadCandidates(exhausted, today);
  assert.deepEqual(
    candidates.map((acc) => acc.remixUserId),
    ['202', '101'],
  );

  // Shared config keeps accounts list only when > 1 account and omits quota fields
  const shared = toSharedZLibraryConfig(exhausted);
  assert.equal(shared.accounts?.length, 2);
  assert.equal('quotaRemaining' in (shared.accounts?.[0] || {}), false);
  const roundTripped = normalizeSharedZLibraryConfig(shared);
  assert.equal(roundTripped?.accounts?.length, 2);

  // Removing active account promotes remaining account cleanly
  const afterRemove = removeZLibraryAccount(exhausted, '101');
  assert.equal(getZLibraryAccounts(afterRemove).length, 1);
  assert.equal(afterRemove.remixUserId, '202');
  assert.equal(toSharedZLibraryConfig(afterRemove).accounts, undefined);

  // Quota error detection catches EAPI and HTTP limit variants
  assert.equal(isZLibraryQuotaError(new Error('HTTP 429 Too Many Requests')), true);
  assert.equal(isZLibraryQuotaError(new Error('Daily limit reached')), true);
  assert.equal(isZLibraryQuotaError(new Error('Tài khoản hiện tại không đủ quyền hoặc đã hết lượt tải sách này.')), true);
  assert.equal(isZLibraryQuotaError(new Error('HTTP 404 Not Found')), false);
});

test('groupZLibraryResultsByWork merges multiple formats of the same book and preserves selection switching', () => {
  const pdfItemA: ZLibraryBookItem = {
    id: '1001',
    hash: 'aaa111',
    externalSourceId: buildExternalSourceId('1001', 'aaa111'),
    title: 'Zhe li shi Beijing',
    author: 'Guo liu yi er; Zhang chi',
    format: 'pdf',
    fileSizeBytes: 27_640_000,
    fileSizeLabel: '26.4 MB',
    year: '2019',
    language: 'chinese',
  };
  const pdfItemB: ZLibraryBookItem = {
    id: '1002',
    hash: 'bbb222',
    externalSourceId: buildExternalSourceId('1002', 'bbb222'),
    title: 'Zhe li shi Beijing',
    author: 'Guo liu yi er; Zhang chi',
    format: 'pdf',
    fileSizeBytes: 36_840_000,
    fileSizeLabel: '35.1 MB',
    coverUrl: 'https://covers.example/beijing.jpg',
    description: 'Illustrated guide to Beijing',
    year: '2019',
    language: 'chinese',
  };
  const epubItem: ZLibraryBookItem = {
    id: '1003',
    hash: 'ccc333',
    externalSourceId: buildExternalSourceId('1003', 'ccc333'),
    title: 'Zhe li shi Beijing',
    author: 'Guo liu yi er; Zhang chi',
    format: 'epub',
    fileSizeBytes: 2_100_000,
    fileSizeLabel: '2.0 MB',
    year: '2020',
    language: 'chinese',
  };
  const unrelatedBook: ZLibraryBookItem = {
    id: '2001',
    hash: 'ddd444',
    externalSourceId: buildExternalSourceId('2001', 'ddd444'),
    title: 'Nhà Giả Kim',
    author: 'Paulo Coelho',
    format: 'epub',
    fileSizeBytes: 850_000,
    fileSizeLabel: '830 KB',
    language: 'vietnamese',
  };

  const grouped = groupZLibraryResultsByWork([pdfItemA, pdfItemB, epubItem, unrelatedBook]);
  assert.equal(grouped.length, 2);

  const beijing = grouped[0];
  assert.equal(beijing.format, 'epub');
  assert.equal(beijing.id, '1003');
  assert.equal(beijing.coverUrl, 'https://covers.example/beijing.jpg');
  assert.equal(beijing.description, 'Illustrated guide to Beijing');
  assert.equal(beijing.formatOptions?.length, 3);
  assert.deepEqual(
    getZLibraryItemFormatOptions(beijing).map((opt) => `${opt.format}:${opt.id}`),
    ['epub:1003', 'pdf:1001', 'pdf:1002'],
  );

  const switchedToLargePdf = applyZLibraryFormatOption(beijing, beijing.formatOptions![2]);
  assert.equal(switchedToLargePdf.id, '1002');
  assert.equal(switchedToLargePdf.hash, 'bbb222');
  assert.equal(switchedToLargePdf.externalSourceId, buildExternalSourceId('1002', 'bbb222'));
  assert.equal(switchedToLargePdf.format, 'pdf');
  assert.equal(switchedToLargePdf.fileSizeLabel, '35.1 MB');
  assert.equal(switchedToLargePdf.formatOptions?.length, 3);
});

test('parseZLibraryBookFormatsResponse parses formats, extracts href id/hash, and filters unsupported extensions', () => {
  const parsed = parseZLibraryBookFormatsResponse({
    success: 1,
    books: [
      {
        id: 5002,
        hash: 'pdfhash',
        extension: 'PDF',
        filesize: 12_500_000,
        filesizeString: '11.9 MB',
        year: 2021,
      },
      {
        href: '/book/5001/epubhash',
        extension: 'EPUB',
        filesize: 1_200_000,
        filesizeString: '1.1 MB',
        dl: '/eapi/book/5001/epubhash/file',
      },
      {
        id: 5003,
        hash: 'mobihash',
        extension: 'MOBI',
        filesize: 900_000,
      },
      {
        id: 5004,
        hash: 'duppdf',
        extension: 'pdf',
        filesize: 12_500_000,
      },
    ],
  });

  assert.deepEqual(
    parsed.map((opt) => ({
      id: opt.id,
      hash: opt.hash,
      format: opt.format,
      fileSizeLabel: opt.fileSizeLabel,
      downloadEndpoint: opt.downloadEndpoint,
    })),
    [
      {
        id: '5001',
        hash: 'epubhash',
        format: 'epub',
        fileSizeLabel: '1.14 MB',
        downloadEndpoint: '/eapi/book/5001/epubhash/file',
      },
      {
        id: '5002',
        hash: 'pdfhash',
        format: 'pdf',
        fileSizeLabel: '11.9 MB',
        downloadEndpoint: undefined,
      },
    ],
  );
});

test('fetchZLibraryBookDetail fetches /formats in parallel and tolerates /formats failure', async () => {
  const originalFetch = globalThis.fetch;
  let formatsShouldFail = false;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/formats')) {
      if (formatsShouldFail) return new Response('', { status: 404 });
      return new Response(
        JSON.stringify({
          success: 1,
          books: [
            { id: '9001', hash: 'h1', extension: 'epub', filesize: 1_500_000, filesizeString: '1.4 MB' },
            { id: '9002', hash: 'h2', extension: 'pdf', filesize: 9_500_000, filesizeString: '9.1 MB' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        success: 1,
        book: {
          description: 'Detailed synopsis',
          publisher: 'NXB Tre',
          year: '2022',
          language: 'vietnamese',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  try {
    const config = {
      enabled: true,
      mirrorUrl: 'https://zlib-detail-test.example',
      remixUserId: '123',
      remixUserKey: 'key',
      email: '',
    };

    const withFormats = await fetchZLibraryBookDetail(config, { id: '9001', hash: 'h1' });
    assert.equal(withFormats.description, 'Detailed synopsis');
    assert.equal(withFormats.publisher, 'NXB Tre');
    assert.equal(withFormats.formats?.length, 2);
    assert.deepEqual(withFormats.formats?.map((f) => f.format), ['epub', 'pdf']);

    formatsShouldFail = true;
    const withoutFormats = await fetchZLibraryBookDetail(config, { id: '9001', hash: 'h1' });
    assert.equal(withoutFormats.description, 'Detailed synopsis');
    assert.equal(withoutFormats.formats, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchMixedZLibraryRecommendations merges multiple formats of the same book into formatOptions instead of dropping', async () => {
  const originalFetch = globalThis.fetch;
  clearZLibraryRecommendationsCache();

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        success: 1,
        books: [
          {
            id: 7101,
            hash: 'hpdf',
            title: 'Lược Sử Loài Người',
            author: 'Yuval Noah Harari',
            extension: 'pdf',
            filesize: 15_000_000,
            filesizeString: '14.3 MB',
            language: 'vietnamese',
            year: 2020,
          },
          {
            id: 7102,
            hash: 'hepub',
            title: 'Lược Sử Loài Người',
            author: 'Yuval Noah Harari',
            extension: 'epub',
            filesize: 1_800_000,
            filesizeString: '1.7 MB',
            language: 'vietnamese',
            year: 2020,
          },
          {
            id: 7103,
            hash: 'hother',
            title: 'Suối Nguồn',
            author: 'Ayn Rand',
            extension: 'epub',
            filesize: 2_100_000,
            language: 'vietnamese',
            year: 2019,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  try {
    const config = {
      enabled: true,
      mirrorUrl: 'https://zlib-rec-merge.example',
      remixUserId: '123',
      remixUserKey: 'key',
      email: '',
      preferVietnamese: true,
    };

    const res = await fetchMixedZLibraryRecommendations(config, {
      page: 1,
      limit: 10,
      forceRefresh: true,
      localEbooks: [],
      localBooks: [],
    });

    const sapiens = res.items.find((it) => it.title.includes('Lược Sử Loài Người'));
    assert.ok(sapiens);
    assert.equal(sapiens.format, 'epub');
    assert.equal(sapiens.formatOptions?.length, 2);
    assert.deepEqual(
      sapiens.formatOptions?.map((opt) => opt.format),
      ['epub', 'pdf'],
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearZLibraryRecommendationsCache();
  }
});

test('EAPI ignores 429 shared proxy mirrors during pool probe and fails over on 429 responses', async () => {
  const originalFetch = globalThis.fetch;
  const primaryOrigin = 'https://articles-429-test.example';
  const healthyAlt = 'https://zlibrary-429-test.example';
  const proxyOrigin = 'https://proxy.zlibraryproxies.workers.dev';
  const storageKey = `khosach_zlib_mirror_pool_v1:${encodeURIComponent(primaryOrigin)}`;
  localStorage.removeItem(storageKey);

  const searchOrigins: string[] = [];
  let failPrimarySearchOnce = false;

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/eapi/info/domains') {
      if (url.origin === proxyOrigin) {
        return new Response('Too Many Requests', { status: 429 });
      }
      return new Response(
        JSON.stringify({ domains: [proxyOrigin, healthyAlt] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.pathname === '/eapi/book/search') {
      searchOrigins.push(url.origin);
      if (url.origin === primaryOrigin && failPrimarySearchOnce) {
        failPrimarySearchOnce = false;
        return new Response('Too Many Requests', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          success: 1,
          pagination: { current: 1, total_items: 0 },
          books: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected EAPI request: ${url.toString()}`);
  };

  try {
    const freshModuleUrl = new URL('./zlibraryService.ts', import.meta.url);
    freshModuleUrl.searchParams.set('rateLimit429Test', String(Date.now()));
    const freshService = await import(freshModuleUrl.href);
    const config = {
      enabled: true,
      mirrorUrl: primaryOrigin,
      remixUserId: '12345',
      remixUserKey: 'test-session-key',
      email: '',
      preferVietnamese: false,
    };

    // First search populates mirror pool (including 429 workers.dev proxy); probe should reject 429 proxy.
    await freshService.searchZLibraryBooks(config, 'first query');
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Second search never switches to the 429 workers.dev proxy.
    await freshService.searchZLibraryBooks(config, 'second query');
    assert.equal(searchOrigins.includes(proxyOrigin), false);

    // If primary starts returning 429 mid-session, EAPI retries transparently against healthyAlt.
    failPrimarySearchOnce = true;
    await freshService.searchZLibraryBooks(config, 'third query');
    await freshService.searchZLibraryBooks(config, 'fourth query');
    assert.equal(searchOrigins.includes(proxyOrigin), false);
    assert.ok(searchOrigins.includes(healthyAlt));
    assert.equal(searchOrigins[searchOrigins.length - 1], healthyAlt);
  } finally {
    globalThis.fetch = originalFetch;
    localStorage.removeItem(storageKey);
  }
});

test('isConfirmedZLibraryAccountQuotaError and formatZLibraryError separate HTTP 429 from daily quota exhaustion', () => {
  const rateLimitErr = new Error('Mirror Z-Library đang giới hạn tần suất truy cập (HTTP 429).');
  assert.equal(isZLibraryQuotaError(rateLimitErr), true);
  assert.equal(isConfirmedZLibraryAccountQuotaError(rateLimitErr), false);
  assert.match(formatZLibraryError(rateLimitErr), /HTTP 429|giới hạn tần suất/i);
  assert.doesNotMatch(formatZLibraryError(rateLimitErr), /hết lượt tải trong ngày trên tài khoản/i);

  const accountQuotaErr = new Error('Tài khoản hiện tại không đủ quyền hoặc đã hết lượt tải sách này.');
  assert.equal(isConfirmedZLibraryAccountQuotaError(accountQuotaErr), true);
  assert.match(formatZLibraryError(accountQuotaErr), /hết lượt tải trong ngày trên tài khoản/i);

  const dailyLimitErr = new Error('Daily limit reached');
  assert.equal(isConfirmedZLibraryAccountQuotaError(dailyLimitErr), true);
  assert.match(formatZLibraryError(dailyLimitErr), /hết lượt tải trong ngày trên tài khoản/i);
});

test('splitAuthors preserves inverted "Last, First" names and canonicalizes token order', () => {
  assert.deepEqual(splitAuthors('Carnegie, Dale'), ['Dale Carnegie']);
  assert.deepEqual(splitAuthors('Harari, Yuval Noah; Kahneman, Daniel'), ['Yuval Noah Harari', 'Daniel Kahneman']);

  const profile = buildZLibraryTasteProfile({
    localEbooks: [
      {
        id: 'eb-order',
        title: 'Rừng Na Uy',
        author: 'Murakami, Haruki',
        category: 'Văn học',
        filePath: 'rung-na-uy.epub',
        format: 'epub',
        fileAvailable: true,
        lastProgress: 0.85,
      },
    ],
    history: { downloads: [], clicks: [], dismissedIds: [] },
    preferVietnamese: true,
  });

  const scored = scoreZLibraryRecommendationItem(
    {
      id: '2001',
      hash: 'h2001',
      externalSourceId: 'zlibrary:2001:h2001',
      title: 'Biên Niên Ký Chim Vặn Dây Cót',
      author: 'Murakami Haruki',
      format: 'epub',
      language: 'Vietnamese',
    },
    profile,
  );
  assert.equal(scored.source, 'author');
  assert.ok(scored.score >= 55);
});

test('taste profile rewards deep reading and penalizes dismissed authors, tags, and editions', () => {
  localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  try {
    const deepBook: EbookRecord = {
      id: 'eb-deep',
      title: 'Hoàng Tử Bé',
      author: 'Tac Gia Doc Sau',
      category: 'Văn học',
      filePath: 'deep.epub',
      format: 'epub',
      fileAvailable: true,
      lastProgress: 0.9,
      isCompleted: true,
    };
    const skimBook: EbookRecord = {
      id: 'eb-skim',
      title: 'Sách Mở Nhầm',
      author: 'Tac Gia Luot',
      category: 'Kinh doanh',
      filePath: 'skim.epub',
      format: 'epub',
      fileAvailable: true,
      lastProgress: 0.02,
    };

    dismissZLibraryBook({
      externalSourceId: 'zlibrary:301:d301',
      title: 'Chủ Đề Không Hợp Gu',
      author: 'Tac Gia An',
      recommendationTags: ['Kinh dị'],
      editionKeys: ['ta:chu de khong hop gu||tac gia an'],
    });

    const profile = buildZLibraryTasteProfile({
      localEbooks: [deepBook, skimBook],
      preferVietnamese: true,
    });

    const deepAuthorWeight = profile.authorWeights.get('tac gia doc sau')?.weight || 0;
    const skimAuthorWeight = profile.authorWeights.get('tac gia luot')?.weight || 0;
    assert.ok(deepAuthorWeight > skimAuthorWeight * 1.8);
    assert.ok(profile.dismissedEditionKeys.has('ta:chu de khong hop gu||tac gia an'));

    const penalized = scoreZLibraryRecommendationItem(
      {
        id: '302',
        hash: 'd302',
        externalSourceId: 'zlibrary:302:d302',
        title: 'Cuốn Khác Cùng Tác Giả Bị Ẩn',
        author: 'Tac Gia An',
        format: 'epub',
        language: 'Vietnamese',
        recommendationTags: ['Kinh dị'],
      },
      profile,
    );
    assert.ok(penalized.score < 0);
  } finally {
    localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  }
});

test('diversifyAndRankRecommendations respects 60% VI / 30% EN / 10% Other distribution', () => {
  const profile = buildZLibraryTasteProfile({
    localEbooks: [],
    localBooks: [],
    history: { downloads: [], clicks: [], dismissedIds: [] },
    preferVietnamese: true,
  });

  const makeCandidates = (prefix: string, lang: string, pool: 'vi' | 'en' | 'other_lang', count: number): ZLibraryBookItem[] =>
    Array.from({ length: count }, (_, idx) => ({
      id: `${prefix}-${idx}`,
      hash: `h${prefix}${idx}`,
      externalSourceId: `zlibrary:${prefix}-${idx}:h${prefix}${idx}`,
      title: lang === 'Vietnamese' ? `Sách Việt Số ${idx}` : `${lang} Title ${idx}`,
      author: `Author ${prefix} ${idx}`,
      format: 'epub',
      language: lang,
      recommendationPool: pool,
      recommendationSource: 'discover',
    }));

  const allCandidates = [
    ...makeCandidates('v', 'Vietnamese', 'vi', 25),
    ...makeCandidates('e', 'English', 'en', 15),
    ...makeCandidates('f', 'French', 'other_lang', 8),
  ];

  const ranked = diversifyAndRankRecommendations(allCandidates, profile, {
    limit: 30,
    shuffleSeed: 'ratio-60-30-10',
  });

  assert.equal(ranked.length, 30);
  const viCount = ranked.filter((item) => item.recommendationPool === 'vi').length;
  const enCount = ranked.filter((item) => item.recommendationPool === 'en').length;
  const otherLangCount = ranked.filter((item) => item.recommendationPool === 'other_lang').length;
  assert.equal(viCount, 18);
  assert.equal(enCount, 9);
  assert.equal(otherLangCount, 3);
});

test('fetchZLibraryAiRecommendations verifies Gemini picks on Z-Library and excludes library/dismissed items', async () => {
  localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  clearZLibraryAiRecommendationsCache();
  clearZLibraryHistoryCache();
  const originalFetch = globalThis.fetch;

  dismissZLibraryBook({
    externalSourceId: 'zlibrary:950:skip950',
    title: 'Excluded By Dismiss',
    author: 'Ignored Author',
    editionKeys: ['ta:excluded by dismiss||ignored author'],
  });

  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/eapi/info/domains') {
      return new Response(JSON.stringify({ domains: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/eapi/user/book/downloaded') {
      return new Response(JSON.stringify({ success: 1, books: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/eapi/book/search') {
      const bodyText = String(init?.body || '');
      const params = new URLSearchParams(bodyText);
      const q = (params.get('message') || '').toLowerCase();

      if (q.includes('siddhartha')) {
        return new Response(JSON.stringify({
          success: 1,
          books: [{
            id: 951,
            hash: 'ai951',
            title: 'Siddhartha - Câu Chuyện Dòng Sông',
            author: 'Hermann Hesse',
            extension: 'epub',
            language: 'Vietnamese',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (q.includes('atomic habits')) {
        return new Response(JSON.stringify({
          success: 1,
          books: [{
            id: 952,
            hash: 'ai952',
            title: 'Atomic Habits',
            author: 'James Clear',
            extension: 'epub',
            language: 'English',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (q.includes('excluded by dismiss')) {
        return new Response(JSON.stringify({
          success: 1,
          books: [{
            id: 953,
            hash: 'ai953',
            title: 'Excluded By Dismiss',
            author: 'Ignored Author',
            extension: 'pdf',
            language: 'English',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (q.includes('le petit prince')) {
        return new Response(JSON.stringify({
          success: 1,
          books: [{
            id: 954,
            hash: 'ai954',
            title: 'Le Petit Prince',
            author: 'Antoine de Saint-Exupéry',
            extension: 'epub',
            language: 'French',
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ success: 1, books: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };

  try {
    const res = await fetchZLibraryAiRecommendations(
      {
        enabled: true,
        mirrorUrl: 'https://ai-rec-test.example',
        remixUserId: '777',
        remixUserKey: 'secret',
        email: '',
      },
      {
        forceRefresh: true,
        localEbooks: [{
          id: 'eb-owned-habits',
          title: 'Atomic Habits',
          author: 'James Clear',
          filePath: 'atomic.epub',
          format: 'epub',
          fileAvailable: true,
        }],
        suggestionGenerator: async () => [
          { title: 'Siddhartha', author: 'Hermann Hesse', language: 'vi', reason: 'Hợp gu triết lý nhẹ nhàng' },
          { title: 'Atomic Habits', author: 'James Clear', language: 'en', reason: 'Đã có trong kho cần bị loại' },
          { title: 'Excluded By Dismiss', author: 'Ignored Author', language: 'en', reason: 'Đã ẩn trước đó cần bị loại' },
          { title: 'Le Petit Prince', author: 'Antoine de Saint-Exupéry', language: 'other_lang', reason: 'Kinh điển tiếng Pháp' },
        ],
      },
    );

    assert.equal(res.modelUsed, 'gemini-3.5-flash-lite');
    assert.equal(res.items.length, 2);
    assert.ok(res.items.some((b) => b.id === '951' && b.recommendationSource === 'ai'));
    assert.ok(res.items.some((b) => b.id === '954' && b.recommendationPool === 'other_lang'));
    assert.equal(res.items.some((b) => b.title.includes('Atomic Habits')), false);
    assert.equal(res.items.some((b) => b.title.includes('Excluded By Dismiss')), false);
  } finally {
    globalThis.fetch = originalFetch;
    clearZLibraryAiRecommendationsCache();
    clearZLibraryHistoryCache();
    localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  }
});

test('blendAiRecommendationsIntoFeed preserves 60/30/10 pool balance and deduplicates editions', () => {
  const makeBook = (
    id: string,
    title: string,
    author: string,
    language: string,
    pool: 'vi' | 'en' | 'other_lang',
    source: 'discover' | 'ai' = 'discover',
  ): ZLibraryBookItem => ({
    id,
    hash: `h${id}`,
    externalSourceId: `zlibrary:${id}:h${id}`,
    title,
    author,
    format: 'epub',
    language,
    recommendationPool: pool,
    recommendationSource: source,
  });

  const baseItems: ZLibraryBookItem[] = [
    ...Array.from({ length: 18 }, (_, i) => makeBook(`bv-${i}`, `Sách Việt ${i}`, `Tác Giả Việt ${i}`, 'Vietnamese', 'vi')),
    ...Array.from({ length: 9 }, (_, i) => makeBook(`be-${i}`, `English Book ${i}`, `English Author ${i}`, 'English', 'en')),
    ...Array.from({ length: 3 }, (_, i) => makeBook(`bo-${i}`, `Livre ${i}`, `Auteur ${i}`, 'French', 'other_lang')),
  ];

  const aiItems: ZLibraryBookItem[] = [
    // Duplicate of bv-0 by title+author (different externalSourceId) -> should be deduplicated
    makeBook('dup-v0', 'Sách Việt 0', 'Tác Giả Việt 0', 'Vietnamese', 'vi', 'ai'),
    makeBook('av-1', 'Sách AI Việt 1', 'Nguyễn Nhật Ánh', 'Vietnamese', 'vi', 'ai'),
    makeBook('av-2', 'Sách AI Việt 2', 'Nam Cao', 'Vietnamese', 'vi', 'ai'),
    makeBook('ae-1', 'Thinking Fast and Slow', 'Daniel Kahneman', 'English', 'en', 'ai'),
    makeBook('ao-1', 'Kafuka on the Shore', 'Haruki Murakami', 'Japanese', 'other_lang', 'ai'),
  ];

  const blended = blendAiRecommendationsIntoFeed(baseItems, aiItems, 30);
  assert.equal(blended.length, 30);

  // Deduplication prevents 'dup-v0' from entering feed alongside 'bv-0'
  assert.equal(blended.some((b) => b.id === 'dup-v0'), false);
  assert.ok(blended.some((b) => b.id === 'av-1'));
  assert.ok(blended.some((b) => b.id === 'av-2'));
  assert.ok(blended.some((b) => b.id === 'ae-1'));
  assert.ok(blended.some((b) => b.id === 'ao-1'));

  const viCount = blended.filter((b) => b.recommendationPool === 'vi').length;
  const enCount = blended.filter((b) => b.recommendationPool === 'en').length;
  const otherCount = blended.filter((b) => b.recommendationPool === 'other_lang').length;
  assert.equal(viCount, 18);
  assert.equal(enCount, 9);
  assert.equal(otherCount, 3);
});

test('getCachedZLibraryAiRecommendations restores persisted AI suggestions from localStorage', async () => {
  localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  clearZLibraryAiRecommendationsCache();
  clearZLibraryHistoryCache();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/eapi/info/domains') {
      return new Response(JSON.stringify({ domains: [] }), { status: 200 });
    }
    if (url.pathname === '/eapi/user/book/downloaded') {
      return new Response(JSON.stringify({ success: 1, books: [] }), { status: 200 });
    }
    if (url.pathname === '/eapi/book/search') {
      return new Response(JSON.stringify({
        success: 1,
        books: [{
          id: 991,
          hash: 'ai991',
          title: 'Nhà Giả Kim',
          author: 'Paulo Coelho',
          extension: 'epub',
          language: 'Vietnamese',
        }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };

  const config = {
    enabled: true,
    mirrorUrl: 'https://ai-persist-test.example',
    remixUserId: '888',
    remixUserKey: 'secret',
    email: '',
  };

  try {
    const fetched = await fetchZLibraryAiRecommendations(config, {
      suggestionGenerator: async () => [
        { title: 'Nhà Giả Kim', author: 'Paulo Coelho', language: 'vi', reason: 'Hợp gu triết lý nhẹ' },
      ],
    });
    assert.equal(fetched.items.length, 1);

    const persistedRaw = localStorage.getItem('khosach_zlib_ai_recs_cache_v1');
    assert.ok(persistedRaw && persistedRaw.includes('Nhà Giả Kim'));

    const cached = getCachedZLibraryAiRecommendations(config);
    assert.equal(cached.length, 1);
    assert.equal(cached[0].id, '991');
  } finally {
    globalThis.fetch = originalFetch;
    clearZLibraryAiRecommendationsCache();
    clearZLibraryHistoryCache();
    localStorage.removeItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
  }
});






