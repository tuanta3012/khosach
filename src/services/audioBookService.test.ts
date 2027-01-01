import test from 'node:test';
import assert from 'node:assert/strict';
import type { EbookRecord } from '../types';
import type { AudioBookStorageBackend } from './audioBookStorage';
import {
  getAudioBookRangeSummary,
  mapAudioBookChunkFractionToSource,
  reconcileEbookAudioBookStatus,
  resolveAudioBookWorkerLimits,
  type AudioBookChunkEntry,
  type AudioBookManifest,
} from './audioBookService';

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

function makeManifest(
  totalChunks: number,
  doneIndices: number[],
  extra: Partial<AudioBookManifest> = {},
): AudioBookManifest {
  const doneSet = new Set(doneIndices);
  return {
    version: 1,
    bookId: 'eb-range',
    bookTitle: 'Range Book',
    sourceFilePath: 'Range.epub',
    bookDir: 'range_dir',
    voiceConfig: {
      mode: 'single',
      singleVoice: 'Kore',
      narratorVoice: 'Kore',
      characterVoice: 'Puck',
      stylePreset: 'storytelling',
    },
    totalChunks,
    completedChunks: doneIndices.length,
    avgChunkDurationMs: 1000,
    audioFormat: { container: 'ogg', codec: 'opus', bitrateKbps: 32, mimeType: 'audio/ogg', channels: 1, sampleRate: 24000 },
    createdAt: 1000,
    updatedAt: 2000,
    chunks: Array.from({ length: totalChunks }, (_, index) => ({
      index,
      spineIndex: 0,
      chapterIndex: 0,
      chapterTitle: 'Ch 1',
      cfiOrAnchor: `epubcfi(/6/2!/4/${index})`,
      charStart: index * 100,
      charEnd: (index + 1) * 100,
      chapterTextLength: totalChunks * 100,
      status: doneSet.has(index) ? 'done' : 'pending',
      filePath: doneSet.has(index) ? `chunk_${index}.ogg` : '',
      durationMs: doneSet.has(index) ? 1000 : 0,
    })),
    ...extra,
  };
}

test('getAudioBookRangeSummary tracks explicit partial range progress and completion', () => {
  const inProgress = makeManifest(10, [4, 5, 6], {
    onlyFromCurrentPosition: true,
    downloadStartChunkIndex: 4,
  });
  const s1 = getAudioBookRangeSummary(inProgress);
  assert.equal(s1.isPartialFromPosition, true);
  assert.equal(s1.startIndex, 4);
  assert.equal(s1.rangeTotal, 6);
  assert.equal(s1.rangeCompleted, 3);
  assert.equal(s1.remainingInRange, 3);
  assert.equal(s1.rangePercent, 50);
  assert.equal(s1.startPercent, 40);
  assert.equal(s1.completedPercent, 30);
  assert.equal(s1.isRangeComplete, false);
  assert.equal(s1.isEffectiveComplete, false);

  const completedTail = makeManifest(10, [4, 5, 6, 7, 8, 9], {
    onlyFromCurrentPosition: true,
    downloadStartChunkIndex: 4,
  });
  const s2 = getAudioBookRangeSummary(completedTail);
  assert.equal(s2.isPartialFromPosition, true);
  assert.equal(s2.rangeCompleted, 6);
  assert.equal(s2.rangeTotal, 6);
  assert.equal(s2.remainingInRange, 0);
  assert.equal(s2.rangePercent, 100);
  assert.equal(s2.startPercent, 40);
  assert.equal(s2.completedPercent, 60);
  assert.equal(s2.isRangeComplete, true);
  assert.equal(s2.isFullComplete, false);
  assert.equal(s2.isEffectiveComplete, true);
});

test('getAudioBookRangeSummary infers mid-book start for legacy manifests without metadata', () => {
  const legacyPartial = makeManifest(10, [5, 6, 7, 8, 9]);
  const summary = getAudioBookRangeSummary(legacyPartial);
  assert.equal(summary.isPartialFromPosition, true);
  assert.equal(summary.startIndex, 5);
  assert.equal(summary.rangeTotal, 5);
  assert.equal(summary.rangeCompleted, 5);
  assert.equal(summary.rangePercent, 100);
  assert.equal(summary.isRangeComplete, true);
});

test('getAudioBookRangeSummary reports full completion when all chunks are done', () => {
  const full = makeManifest(4, [0, 1, 2, 3]);
  const summary = getAudioBookRangeSummary(full);
  assert.equal(summary.isPartialFromPosition, false);
  assert.equal(summary.isFullComplete, true);
  assert.equal(summary.isRangeComplete, false);
  assert.equal(summary.isEffectiveComplete, true);
  assert.equal(summary.rangePercent, 100);
});

test('mapAudioBookChunkFractionToSource stays proportional when short dialogue mixes with long prose', () => {
  const shortDialogue = 'Yes. No. Why? Oh! Hi. ';
  const longProse =
    'Then she stood by the quiet harbor wall for a very long time watching the lantern light flicker across the dark ripples of the incoming tide as distant bells marked the turn of the evening watch across the old stone town. ';
  const scriptText = shortDialogue + longProse;
  const chunk: AudioBookChunkEntry = {
    index: 0,
    chapterIndex: 0,
    spineIndex: 2,
    charStart: 100,
    charEnd: 100 + scriptText.length,
    chapterTextLength: 2000,
    cfiOrAnchor: '',
    durationMs: 30000,
    status: 'done',
    filePath: 'chunks/0000.m4a',
  };

  // At 10% playback fraction, old unweighted sentence-index math jumped to ~83% of the chunk!
  const at10 = mapAudioBookChunkFractionToSource(chunk, 0.1, scriptText.length, scriptText);
  const expected10 = Math.round(100 + scriptText.length * 0.1);
  assert.ok(Math.abs(at10.charOffset - expected10) <= 2, `expected ~${expected10}, got ${at10.charOffset}`);

  const at50 = mapAudioBookChunkFractionToSource(chunk, 0.5, scriptText.length, scriptText);
  const expected50 = Math.round(100 + scriptText.length * 0.5);
  assert.ok(Math.abs(at50.charOffset - expected50) <= 2, `expected ~${expected50}, got ${at50.charOffset}`);
});

test('resolveAudioBookWorkerLimits scales workers with device RAM and network without starving 9-key pools', () => {
  assert.deepEqual(
    resolveAudioBookWorkerLimits({
      defaultModelWorkers: 8,
      isAndroidNative: true,
      deviceMemoryGb: 8,
      effectiveNetworkType: '4g',
    }),
    { effectiveWorkerCeiling: 8, maxInFlightPostProcess: 6 },
  );

  assert.deepEqual(
    resolveAudioBookWorkerLimits({
      defaultModelWorkers: 8,
      isAndroidNative: true,
      deviceMemoryGb: 4,
      effectiveNetworkType: '4g',
    }),
    { effectiveWorkerCeiling: 5, maxInFlightPostProcess: 4 },
  );

  assert.deepEqual(
    resolveAudioBookWorkerLimits({
      defaultModelWorkers: 8,
      isAndroidNative: true,
      deviceMemoryGb: 8,
      effectiveNetworkType: '3g',
    }),
    { effectiveWorkerCeiling: 4, maxInFlightPostProcess: 6 },
  );

  assert.deepEqual(
    resolveAudioBookWorkerLimits({
      defaultModelWorkers: 8,
      isAndroidNative: true,
      deviceMemoryGb: 8,
      effectiveNetworkType: '2g',
    }),
    { effectiveWorkerCeiling: 2, maxInFlightPostProcess: 6 },
  );
});

