import test from 'node:test';
import assert from 'node:assert/strict';
import type { EbookRecord } from '../types';
import type { AudioBookStorageBackend } from './audioBookStorage';
import { reconcileEbookAudioBookStatus } from './audioBookService';

function ebook(overrides: Partial<EbookRecord> = {}): EbookRecord {
  return {
    id: 'ebook-audio-1',
    title: 'Đắc Nhân Tâm',
    author: 'Dale Carnegie',
    category: 'Kỹ năng',
    publisher: 'NXB Tổng Hợp',
    filePath: 'Dac Nhan Tam.epub',
    format: 'epub',
    fileAvailable: true,
    ...overrides,
  };
}

function mockAudioStorage(completeBookIds: Set<string>): AudioBookStorageBackend {
  return {
    scanPackages: async (_folderUri, bookDirs) =>
      bookDirs.map((bookDir) => ({
        bookDir,
        hasManifest: completeBookIds.has(bookDir),
        files: completeBookIds.has(bookDir)
          ? [{ fileName: 'chunks/0000.m4a', sizeBytes: 1024 }]
          : [],
        manifestContent: completeBookIds.has(bookDir)
          ? JSON.stringify({
              version: 1,
              bookId: 'ebook-audio-1',
              bookDir,
              title: 'Đắc Nhân Tâm',
              format: 'epub',
              totalChunks: 1,
              completedChunks: 1,
              chunks: [{ index: 0, status: 'done', filePath: 'chunks/0000.m4a', durationMs: 12000 }],
              createdAt: 1000,
              updatedAt: 2000,
            })
          : undefined,
      })),
    readTextFile: async () => null,
    writeTextFile: async () => {},
    readBinaryFile: async () => null,
    writeBinaryFile: async () => {},
    deleteFile: async () => {},
    deletePackage: async () => {},
  };
}

test('reconcileEbookAudioBookStatus marks AudioBook created by another device as syncing until NAS finishes', async () => {
  const books = [
    ebook({
      id: 'ebook-remote-audio',
      title: 'Dế Mèn',
      hasAudioBook: true,
      audioBookUpdatedAt: 5000,
      audioBookUpdatedBy: 'tablet01',
    }),
    ebook({
      id: 'ebook-cleaned-audio',
      title: 'Sách Đã Dọn',
      hasAudioBook: true,
      audioBookUpdatedAt: 5000,
      audioBookCleanedAt: 6000,
      audioBookUpdatedBy: 'tablet01',
    }),
    ebook({
      id: 'ebook-same-device-missing',
      title: 'Máy Này Tự Xóa Tay',
      hasAudioBook: true,
      audioBookUpdatedAt: 5000,
      audioBookUpdatedBy: 'phone01',
    }),
  ];

  const storage = mockAudioStorage(new Set());
  const result = await reconcileEbookAudioBookStatus(books, 'content://folder', storage, 'phone01');

  assert.equal(result[0].hasAudioBook, true);
  assert.equal(result[0].audioBookLocalStatus, 'syncing');

  assert.equal(result[1].hasAudioBook, false);
  assert.equal(result[1].audioBookLocalStatus, undefined);

  assert.equal(result[2].hasAudioBook, false);
  assert.equal(result[2].audioBookLocalStatus, undefined);
});

test('reconcileEbookAudioBookStatus marks locally complete AudioBook as ready', async () => {
  const book = ebook({
    id: 'ebook-audio-1',
    title: 'Đắc Nhân Tâm',
    hasAudioBook: false,
  });
  const storage: AudioBookStorageBackend = {
    ...mockAudioStorage(new Set()),
    scanAllPackages: async () => [
      {
        bookDir: 'dac_nhan_tam__ebook-audio-1',
        hasManifest: true,
        files: [{ fileName: 'chunks/0000.m4a', sizeBytes: 1024 }],
        manifestContent: JSON.stringify({
          version: 1,
          bookId: 'ebook-audio-1',
          bookDir: 'dac_nhan_tam__ebook-audio-1',
          bookTitle: 'Đắc Nhân Tâm',
          format: 'epub',
          voiceConfig: {
            voiceMode: 'single',
            singleVoice: 'Aoede',
            narratorVoice: 'Aoede',
            character1Voice: 'Charon',
            character2Voice: 'Kore',
            stylePrompt: 'default',
            stylePromptHash: 'hash',
          },
          totalChunks: 1,
          completedChunks: 1,
          chunks: [
            {
              index: 0,
              unitId: 'u0',
              startOffset: 0,
              endOffset: 50,
              charCount: 50,
              textHash: 'h',
              status: 'done',
              filePath: 'chunks/0000.m4a',
              durationMs: 12000,
              byteSize: 1024,
            },
          ],
          createdAt: 1000,
          updatedAt: 2000,
        }),
      },
    ],
  };

  const result = await reconcileEbookAudioBookStatus([book], 'content://folder', storage, 'phone01');
  assert.equal(result[0].hasAudioBook, true);
  assert.equal(result[0].audioBookLocalStatus, 'ready');
});

test('reconcileEbookAudioBookStatus preserves legacy hasAudioBook without audioBookUpdatedBy when not cleaned', async () => {
  const legacyBook = ebook({
    id: 'ebook-legacy-audio',
    title: 'Sách Audio Cũ',
    hasAudioBook: true,
    audioBookUpdatedBy: undefined,
    audioBookCleanedAt: undefined,
  });
  const storage = mockAudioStorage(new Set());
  const result = await reconcileEbookAudioBookStatus([legacyBook], 'content://folder', storage, 'phone01');
  assert.equal(result[0].hasAudioBook, true);
  assert.equal(result[0].audioBookLocalStatus, 'syncing');
});

test('reconcileEbookAudioBookStatus matches NFC/NFD filenames and picks best complete duplicate basename package', async () => {
  const nfdFileName = 'Chu\u031B\u01A1ng_01.m4a';
  const nfcFileName = nfdFileName.normalize('NFC');
  const book = ebook({
    id: 'ebook-new-id',
    title: 'Tiểu Thuyết Hay',
    filePath: 'Tieu Thuyet Hay.epub',
    hasAudioBook: false,
  });
  const buildManifest = (bookId: string, complete: boolean, chunkFile: string) => JSON.stringify({
    version: 1,
    bookId,
    bookDir: `dir_${bookId}`,
    bookTitle: 'Tiểu Thuyết Hay',
    sourceFilePath: 'OtherRoot/Tieu Thuyet Hay.epub',
    format: 'epub',
    totalChunks: 1,
    completedChunks: complete ? 1 : 0,
    chunks: [
      {
        index: 0,
        status: complete ? 'done' : 'pending',
        filePath: chunkFile,
      },
    ],
    updatedAt: complete ? 2000 : 1000,
  });

  const storage: AudioBookStorageBackend = {
    ...mockAudioStorage(new Set()),
    scanAllPackages: async () => [
      {
        bookDir: 'old_incomplete_dir',
        files: [],
        manifestContent: buildManifest('legacy-id-a', false, nfcFileName),
      },
      {
        bookDir: 'old_complete_dir',
        files: [{ fileName: nfdFileName, sizeBytes: 2048 }],
        manifestContent: buildManifest('legacy-id-b', true, nfcFileName),
      },
    ],
  };

  const result = await reconcileEbookAudioBookStatus([book], 'content://folder', storage, 'phone01');
  assert.equal(result[0].hasAudioBook, true);
  assert.equal(result[0].audioBookLocalStatus, 'ready');
});
