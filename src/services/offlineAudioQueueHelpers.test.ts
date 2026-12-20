import assert from 'node:assert/strict';
import test from 'node:test';
import type { AudioBookManifest } from './audioBookService';
import {
  buildOfflineQueueItems,
  computeChunkSyncPosition,
  formatOfflineChunkLabel,
  resolveOfflineQueueResumeState,
  selectLatestAudioResumePosition,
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

test('buildOfflineQueueItems includes empty filePath for pending chunks and preserves duration/subtitle', () => {
  const manifest = makeManifest();
  const items = buildOfflineQueueItems(manifest);
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    index: 0,
    filePath: 'chunk_0000.m4a',
    subtitle: 'Đoạn 1/3 · Chương 1',
    durationMs: 10000,
  });
  assert.deepEqual(items[1], {
    index: 1,
    filePath: '',
    subtitle: 'Đoạn 2/3 · Chương 1',
    durationMs: 0,
  });
  assert.equal(formatOfflineChunkLabel(manifest.chunks[2], 3), 'Đoạn 3/3 · Chương 2');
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
