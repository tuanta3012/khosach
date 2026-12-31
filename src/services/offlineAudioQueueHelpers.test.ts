import assert from 'node:assert/strict';
import test from 'node:test';
import type { AudioBookManifest } from './audioBookService';
import {
  buildOfflineQueueItems,
  computeChunkSyncPosition,
  estimateAudioBookProgressFromChunk,
  formatOfflineChunkLabel,
  reconcileLibraryOfflinePositions,
  resolveOfflineChunkPauseMs,
  resolveOfflineQueueResumeState,
  selectLatestAudioResumePosition,
  selectStartupReconciledOfflinePosition,
} from './offlineAudioQueueHelpers';

function makeManifest(): AudioBookManifest {
  return {
    version: 1,
    bookId: 'book-1',
    bookTitle: 'Sách thử nghiệm',
    bookDir: 'sach-thu-nghiem-book-1',
    sourceFilePath: 'sach.epub',
    createdAt: 1000,
    updatedAt: 2000,
    avgChunkDurationMs: 12500,
    audioFormat: {
      container: 'm4a',
      codec: 'aac',
      sampleRate: 24000,
      channels: 1,
      bitrateKbps: 40,
      mimeType: 'audio/mp4',
    },
    voiceConfig: {
      mode: 'single',
      presetId: 'literature',
      stylePreset: 'literature',
      stylePrompt: 'Đọc truyền cảm',
      singleVoice: 'Aoede',
      narratorVoice: 'Aoede',
      characterVoice: 'Fenrir',
      character1Voice: 'Fenrir',
      character2Voice: 'Charon',
    },
    totalChunks: 3,
    completedChunks: 2,
    chunks: [
      {
        index: 0,
        chapterIndex: 0,
        spineIndex: 0,
        chapterTitle: 'Chương 1',
        cfiOrAnchor: '',
        charStart: 0,
        charEnd: 1000,
        chapterTextLength: 3000,
        filePath: 'chunk_0000.m4a',
        durationMs: 10000,
        status: 'done',
      },
      {
        index: 1,
        chapterIndex: 0,
        spineIndex: 0,
        chapterTitle: 'Chương 1',
        cfiOrAnchor: '',
        charStart: 1000,
        charEnd: 2000,
        chapterTextLength: 3000,
        filePath: '',
        durationMs: 0,
        status: 'pending',
      },
      {
        index: 2,
        chapterIndex: 1,
        spineIndex: 1,
        chapterTitle: 'Chương 2',
        cfiOrAnchor: '',
        charStart: 0,
        charEnd: 1500,
        chapterTextLength: 1500,
        filePath: 'chunk_0002.m4a',
        durationMs: 15000,
        status: 'done',
      },
    ],
  };
}

test('buildOfflineQueueItems includes empty filePath, pauseAfterMs, and preserves duration/subtitle', () => {
  const manifest = makeManifest();
  const items = buildOfflineQueueItems(manifest);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    index: 0,
    filePath: 'chunk_0000.m4a',
    subtitle: 'Đoạn 1/3 · Chương 1',
    durationMs: 10000,
    pauseAfterMs: 500,
  });
  assert.deepEqual(items[1], {
    index: 1,
    filePath: '',
    subtitle: 'Đoạn 2/3 · Chương 1',
    durationMs: 0,
    pauseAfterMs: 900,
  });
  assert.equal(items[2]?.pauseAfterMs, 0);
  assert.equal(formatOfflineChunkLabel(manifest.chunks[2], 3), 'Đoạn 3/3 · Chương 2');
});

test('resolveOfflineChunkPauseMs distinguishes normal, chapter, copyright-split, and final transitions', () => {
  const manifest = makeManifest();
  const c0 = manifest.chunks[0];
  const c1 = manifest.chunks[1];
  const c2 = manifest.chunks[2];

  assert.equal(resolveOfflineChunkPauseMs(c0, c1), 500);
  assert.equal(resolveOfflineChunkPauseMs(c1, c2), 900);
  assert.equal(resolveOfflineChunkPauseMs(c2, null), 0);

  const splitLeft = { ...c0, parentChunkIndex: 10, splitDepth: 1, subIndex: 0 };
  const splitRight = { ...c0, index: 1, parentChunkIndex: 10, splitDepth: 1, subIndex: 1 };
  assert.equal(resolveOfflineChunkPauseMs(splitLeft, splitRight), 300);

  const markedChapterEnd = { ...c0, isChapterEnd: true };
  assert.equal(resolveOfflineChunkPauseMs(markedChapterEnd, c1), 900);

  assert.equal(resolveOfflineChunkPauseMs(c0, c1, { ambientBedEnabled: true }), 3000);
  assert.equal(resolveOfflineChunkPauseMs(c1, c2, { ambientBedEnabled: true }), 5000);
  assert.equal(resolveOfflineChunkPauseMs(splitLeft, splitRight, { ambientBedEnabled: true }), 900);
  assert.equal(resolveOfflineChunkPauseMs(c2, null, { ambientBedEnabled: true }), 0);

  const ambientItems = buildOfflineQueueItems(manifest, { ambientBedEnabled: true });
  assert.equal(ambientItems[0]?.pauseAfterMs, 3000);
  assert.equal(ambientItems[1]?.pauseAfterMs, 5000);
  assert.equal(ambientItems[2]?.pauseAfterMs, 0);

  // Split chunk that ends a chapter: left -> right uses split pause (900ms), right -> next chapter uses chapter pause (5000ms)
  const splitChapterLeft = { ...c1, parentChunkIndex: 1, splitDepth: 1, subIndex: 0, isChapterEnd: false };
  const splitChapterRight = { ...c1, index: 2, parentChunkIndex: 1, splitDepth: 1, subIndex: 1, isChapterEnd: true };
  assert.equal(resolveOfflineChunkPauseMs(splitChapterLeft, splitChapterRight, { ambientBedEnabled: true }), 900);
  assert.equal(resolveOfflineChunkPauseMs(splitChapterRight, c2, { ambientBedEnabled: true }), 5000);
  assert.equal(resolveOfflineChunkPauseMs(splitChapterRight, c2, { ambientBedEnabled: false }), 900);

  // Legacy manifest without sourceSpans/isChapterEnd still detects chapter boundaries via chapterIndex/spineIndex
  const legacyCh0A = { ...c0, sourceSpans: undefined, isChapterEnd: undefined };
  const legacyCh0B = { ...c1, sourceSpans: undefined, isChapterEnd: undefined };
  const legacyCh1 = { ...c2, sourceSpans: undefined, isChapterEnd: undefined };
  assert.equal(resolveOfflineChunkPauseMs(legacyCh0A, legacyCh0B, { ambientBedEnabled: true }), 3000);
  assert.equal(resolveOfflineChunkPauseMs(legacyCh0B, legacyCh1, { ambientBedEnabled: true }), 5000);
});

test('computeChunkSyncPosition calculates bounded fraction and character offset', () => {
  const pos = computeChunkSyncPosition(
    { charStart: 1000, charEnd: 2000, durationMs: 20000 },
    10,
    0,
  );
  assert.equal(pos.effectiveDurationSec, 20);
  assert.equal(pos.fraction, 0.5);
  assert.equal(pos.charOffset, 1500);
});

test('resolveOfflineQueueResumeState reconciles active queue chunk advance while screen was off', () => {
  const manifest = makeManifest();
  const resolution = resolveOfflineQueueResumeState(
    {
      state: 'playing',
      playbackId: 'pb-3',
      queueSessionId: 'sess-1',
      chunkIndex: 2,
      currentTime: 7.5,
      duration: 15,
      queueFinished: false,
      stoppedByUser: false,
    },
    'sess-1',
    manifest,
  );
  assert.equal(resolution.type, 'sync');
  if (resolution.type === 'sync') {
    assert.equal(resolution.chunkIndex, 2);
    assert.equal(resolution.playbackId, 'pb-3');
    assert.equal(resolution.status, 'playing');
    assert.equal(resolution.charOffset, 750);
    assert.equal(resolution.subtitle, 'Đoạn 3/3 · Chương 2');
  }
});

test('resolveOfflineQueueResumeState detects missed queueFinished, stoppedByUser, and pending chunk while locked', () => {
  const manifest = makeManifest();

  assert.deepEqual(
    resolveOfflineQueueResumeState(
      {
        state: 'idle',
        playbackId: '',
        queueSessionId: '',
        chunkIndex: -1,
        currentTime: 0,
        duration: 0,
        queueFinished: true,
        stoppedByUser: false,
      },
      'sess-1',
      manifest,
    ),
    { type: 'finished' },
  );

  assert.deepEqual(
    resolveOfflineQueueResumeState(
      {
        state: 'idle',
        playbackId: '',
        queueSessionId: '',
        chunkIndex: -1,
        currentTime: 0,
        duration: 0,
        queueFinished: false,
        stoppedByUser: true,
      },
      'sess-1',
      manifest,
    ),
    { type: 'stopped' },
  );

  assert.deepEqual(
    resolveOfflineQueueResumeState(
      {
        state: 'loading',
        playbackId: 'pb-2',
        queueSessionId: 'sess-1',
        chunkIndex: 1,
        currentTime: 0,
        duration: 0,
        queueFinished: false,
        stoppedByUser: false,
      },
      'sess-1',
      manifest,
    ),
    { type: 'need-chunk', chunkIndex: 1 },
  );
});

test('selectLatestAudioResumePosition prefers newer native position saved while screen was off', () => {
  const chosen = selectLatestAudioResumePosition({
    indexedDbAudio: {
      chunkIndex: 12,
      timeSec: 52,
      durationSec: 60,
      updatedAt: 1000,
    },
    nativePosition: {
      exists: true,
      chunkIndex: 13,
      timeSec: 27.4,
      durationSec: 58,
      completed: false,
      updatedAt: 2000,
    },
  });

  assert.equal(chosen.source, 'native');
  assert.deepEqual(chosen.resume, {
    chunkIndex: 13,
    timeSec: 27.4,
    durationSec: 58,
    updatedAt: 2000,
  });
});

test('selectLatestAudioResumePosition keeps newer IndexedDB scrub/skip over older native position and respects completion', () => {
  const manualScrub = selectLatestAudioResumePosition({
    indexedDbAudio: {
      chunkIndex: 4,
      timeSec: 12,
      durationSec: 45,
      updatedAt: 3000,
    },
    nativePosition: {
      exists: true,
      chunkIndex: 13,
      timeSec: 27.4,
      durationSec: 58,
      completed: false,
      updatedAt: 2000,
    },
  });
  assert.equal(manualScrub.source, 'indexeddb');
  assert.equal(manualScrub.resume?.chunkIndex, 4);

  const finished = selectLatestAudioResumePosition({
    indexedDbAudio: {
      chunkIndex: 12,
      timeSec: 52,
      durationSec: 60,
      updatedAt: 1000,
    },
    nativePosition: {
      exists: true,
      chunkIndex: 15,
      timeSec: 0,
      completed: true,
      updatedAt: 2500,
    },
  });
  assert.equal(finished.source, 'none');
  assert.equal(finished.resume, null);
});

test('estimateAudioBookProgressFromChunk and selectStartupReconciledOfflinePosition reconcile paused progress while preserving native CFI resolution', () => {
  const manifest = makeManifest();
  // Chunks weights: 1000, 1000, 1500 => total 3500. Chunk 2 at 7.5s/15s => 2000 + 750 = 2750 / 3500 = 0.7857
  const progress = estimateAudioBookProgressFromChunk(manifest, 2, 7.5, 15);
  assert.equal(progress, 0.7857);

  const patch = selectStartupReconciledOfflinePosition({
    nativePosition: {
      chunkIndex: 2,
      timeSec: 7.5,
      durationSec: 15,
      completed: false,
      updatedAt: 5000,
    },
    existingReaderUpdatedAt: 1000,
    existingAudioUpdatedAt: 1000,
    existingProgress: 0.25,
    manifest,
  });
  assert.ok(patch);
  assert.equal(patch.lastProgress, 0.7857);
  assert.equal(patch.lastReaderUpdatedAt, 4999);
  assert.deepEqual(patch.lastAudioPosition, {
    chunkIndex: 2,
    timeSec: 7.5,
    durationSec: 15,
    updatedAt: 4999,
  });

  // Verify ReaderView still treats native (updatedAt=5000) as newer than reconciled IDB (updatedAt=4999)
  const readerChoice = selectLatestAudioResumePosition({
    indexedDbAudio: patch.lastAudioPosition,
    nativePosition: {
      exists: true,
      chunkIndex: 2,
      timeSec: 7.5,
      durationSec: 15,
      completed: false,
      updatedAt: 5000,
    },
  });
  assert.equal(readerChoice.source, 'native');

  // Re-running startup reconciliation before opening the book skips redundant write
  const secondRun = selectStartupReconciledOfflinePosition({
    nativePosition: {
      chunkIndex: 2,
      timeSec: 7.5,
      durationSec: 15,
      completed: false,
      updatedAt: 5000,
    },
    existingReaderUpdatedAt: patch.lastReaderUpdatedAt,
    existingAudioUpdatedAt: patch.lastAudioPosition?.updatedAt,
    existingProgress: patch.lastProgress,
    manifest,
  });
  assert.equal(secondRun, null);

  // Completed audiobook updates to 100%
  const completedPatch = selectStartupReconciledOfflinePosition({
    nativePosition: {
      chunkIndex: 2,
      timeSec: 0,
      completed: true,
      updatedAt: 8000,
    },
    existingReaderUpdatedAt: 4999,
    existingProgress: 0.7857,
    manifest,
  });
  assert.deepEqual(completedPatch, {
    lastProgress: 1,
    lastReaderUpdatedAt: 8000,
    isCompleted: true,
    completedAt: 8000,
  });
});

test('reconcileLibraryOfflinePositions identifies books with newer native positions and creates progress patches', () => {
  const manifest = makeManifest();
  const testBooks = [
    {
      id: 'book-1',
      title: 'Sách thử nghiệm',
      author: 'Tác giả',
      filePath: 'sach.epub',
      format: 'epub' as const,
      fileAvailable: true,
      lastProgress: 0.1,
      lastReaderUpdatedAt: 1000,
    },
    {
      id: 'book-2',
      title: 'Sách thứ hai',
      author: 'Tác giả 2',
      filePath: 'sach2.epub',
      format: 'epub' as const,
      fileAvailable: true,
      lastProgress: 0.5,
      lastReaderUpdatedAt: 9000,
    },
  ];

  const positions = [
    {
      folderUri: 'content://tree/primary:Books',
      bookDir: 'sach-thu-nghiem-book-1',
      chunkIndex: 2,
      timeSec: 7.5,
      durationSec: 15,
      completed: false,
      updatedAt: 5000,
    },
  ];

  // If book-1 is currently being read, it should be skipped
  const readerActiveResult = reconcileLibraryOfflinePositions({
    books: testBooks,
    folderUri: 'content://tree/primary:Books',
    positions,
    currentReaderBookId: 'book-1',
    readCachedManifest: () => manifest,
  });
  assert.equal(readerActiveResult.patches.size, 0);

  // When not in reader, book-1 should be reconciled with newer native position
  const result = reconcileLibraryOfflinePositions({
    books: testBooks,
    folderUri: 'content://tree/primary:Books',
    positions,
    readCachedManifest: () => manifest,
  });

  assert.equal(result.patches.size, 1);
  assert.ok(result.patches.has('book-1'));
  const patch1 = result.patches.get('book-1')!;
  assert.equal(patch1.lastProgress, 0.7857);
  assert.equal(patch1.lastReaderUpdatedAt, 4999);
  assert.equal(patch1.lastAudioChunkIndex, 2);
  assert.equal(patch1.lastAudioTimeSec, 7.5);
  assert.equal(patch1.lastAudioDurationSec, 15);

  assert.equal(result.progressUpdates.length, 1);
  assert.equal(result.progressUpdates[0].book.id, 'book-1');
});


