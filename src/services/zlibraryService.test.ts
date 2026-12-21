import assert from 'node:assert/strict';
import test from 'node:test';
import type { BookRecord, EbookRecord } from '../types';
import {
  buildExternalSourceId,
  dedupeZLibraryResults,
  formatFileSizeLabel,
  normalizeAndValidateHttpsUrl,
  normalizeZLibrarySearchResponse,
  parseCookiePair,
  sanitizeDownloadFileName,
  validateDownloadUrl,
} from './zlibraryService';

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
