import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_LIGHTS_OUT_IDLE_MS,
  buildOnlinePrefetchAudioKey,
  capturePdfPageViewportAlignment,
  CHUNK_NAV_DEBOUNCE_MS,
  classifyReaderTapSegment,
  computeEpubScrolledPageTurn,
  createChunkNavigationCoordinator,
  doesOfflineManifestMatchActiveLanguage,
  estimateOnlinePlaybackDurationSec,
  estimateOnlinePlaybackFraction,
  evaluateOnlineLookaheadStep,
  findNextNonEmptyPreparedUnit,
  formatAudioBookErrorMessage,
  formatAudioTime,
  getNativePlaybackSnapshotOutcome,
  getReaderErrorMessage,
  hasExceededDragThreshold,
  isCopyrightFallbackAbort,
  isForeignTranslatedVietnamesePlayback,
  isInteractiveReaderTarget,
  isOfflineManifestTranslatedForeignToVi,
  isStreamingDurationFinal,
  isTransientOnlineTtsPlaybackError,
  isUnresolvedChapterStartFallback,
  ONLINE_PREFETCH_RETRY_DELAYS_MS,
  READER_SCROLL_DRAG_THRESHOLD_PX,
  READER_TAP_JITTER_THRESHOLD_PX,
  extractSentenceCheckpoints,
  getBaseMsPerCharacterForLanguage,
  mapPlaybackTimeToSentenceOffset,
  resolveAdaptiveOnlineAudioLeadSec,
  resolveEffectiveOnlineTextLengthRatio,
  resolveMonotonicOnlinePlaybackState,
  resolveNativeActivePlaybackSnapshot,
  resolveOnlinePaceProfileKey,
  resolveOnlineSyncAction,
  resolvePdfPageScrollPosition,
  shouldAcceptReaderTap,
  shouldArmAutoLightsOutTimer,
  shouldPreservePrefetchedAudioOnPause,
  shouldReanchorOnlineInSameChunk,
  shouldRetryOnlinePrefetch,
  shouldSwitchOnlineTtsFallbackModel,
  shouldSyncOfflineAudioOnManualNavigation,
  formatRemoteAudioBookSyncNotice,
  isRemoteAudioBookSyncing,
  sliceOnlineChunkForContinuation,
  updateOnlinePlaybackMsPerCharacter,
} from './readerViewHelpers';
import { doesLocationsCacheMatchFile } from './readerProgressStorage';
import { CopyrightRetryFailedError } from '../services/readerTtsService';

test('hasExceededDragThreshold ignores small tap jitter under threshold', () => {
  const start = { x: 180, y: 360 };
  assert.equal(hasExceededDragThreshold(null, start), false);
  assert.equal(hasExceededDragThreshold(start, { x: 180, y: 360 }), false);
  assert.equal(hasExceededDragThreshold(start, { x: 183, y: 364 }), false);
  assert.equal(
    hasExceededDragThreshold(start, { x: 180, y: 360 + READER_SCROLL_DRAG_THRESHOLD_PX - 1 }),
    false,
  );
});

test('hasExceededDragThreshold detects vertical or diagonal scroll swipes', () => {
  const start = { x: 180, y: 360 };
  assert.equal(
    hasExceededDragThreshold(start, { x: 180, y: 360 + READER_SCROLL_DRAG_THRESHOLD_PX }),
    true,
  );
  assert.equal(hasExceededDragThreshold(start, { x: 186, y: 354 }), true);
});

test('formatAudioTime formats non-negative finite durations cleanly', () => {
  assert.equal(formatAudioTime(0), '0:00');
  assert.equal(formatAudioTime(65), '1:05');
  assert.equal(formatAudioTime(-5), '0:00');
  assert.equal(formatAudioTime(Number.NaN), '0:00');
});

test('online streaming progress uses a stable estimated duration and learns from completed audio', () => {
  const estimate = estimateOnlinePlaybackDurationSec(1_000);
  assert.equal(estimate, 75);
  assert.equal(estimateOnlinePlaybackFraction(15, estimate), 15 / 75);
  assert.equal(estimateOnlinePlaybackFraction(15, estimate), 15 / 75);
  assert.equal(estimateOnlinePlaybackFraction(Number.NaN, estimate), 0);
  assert.equal(
    updateOnlinePlaybackMsPerCharacter(75, 60, 1_000),
    70.5,
  );
});

test('pre-queued playback treats loading as pending, not already finished', () => {
  assert.equal(getNativePlaybackSnapshotOutcome('idle'), 'ended');
  assert.equal(getNativePlaybackSnapshotOutcome('loading'), 'waiting');
  assert.equal(getNativePlaybackSnapshotOutcome('playing'), 'active');
  assert.equal(getNativePlaybackSnapshotOutcome('paused'), 'active');
});

test('createChunkNavigationCoordinator coalesces rapid taps within debounce window and preserves wasPlaying', () => {
  let scheduledFn: (() => void) | null = null;
  let scheduledDelay = -1;
  let cancelCount = 0;
  let fakeTimerId = 1;
  const committed: Array<{ intentId: number; netDelta: number; wasPlaying: boolean }> = [];

  const coordinator = createChunkNavigationCoordinator({
    debounceMs: CHUNK_NAV_DEBOUNCE_MS,
    schedule: (fn, ms) => {
      scheduledFn = fn;
      scheduledDelay = ms;
      return (fakeTimerId++) as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: () => {
      cancelCount += 1;
      scheduledFn = null;
    },
  });

  // First tap while playing (+1), then rapid follow-ups (+1, -1, +1) while UI shows paused/loading
  const intent1 = coordinator.requestMove(1, true, (intent) => {
    committed.push(intent);
  });
  const intent2 = coordinator.requestMove(1, false, (intent) => {
    committed.push(intent);
  });
  const intent3 = coordinator.requestMove(-1, false, (intent) => {
    committed.push(intent);
  });
  const intent4 = coordinator.requestMove(1, false, (intent) => {
    committed.push(intent);
  });

  assert.equal(scheduledDelay, CHUNK_NAV_DEBOUNCE_MS);
  assert.equal(cancelCount, 3);
  assert.equal(committed.length, 0);
  assert.equal(coordinator.isLatest(intent1), false);
  assert.equal(coordinator.isLatest(intent2), false);
  assert.equal(coordinator.isLatest(intent3), false);
  assert.equal(coordinator.isLatest(intent4), true);

  // Fire debounced commit
  const scheduledCommit = scheduledFn as unknown as (() => void) | null;
  assert.equal(typeof scheduledCommit, 'function');
  (scheduledCommit as () => void)();
  assert.deepEqual(committed, [{ intentId: intent4, netDelta: 2, wasPlaying: true }]);

  // Invalidate mid-flight async step marks intent4 stale
  coordinator.invalidate();
  assert.equal(coordinator.isLatest(intent4), false);
});

test('isCopyrightFallbackAbort detects CopyrightRetryFailedError and HTTP 400 recitation errors', () => {
  assert.equal(
    isCopyrightFallbackAbort(
      new CopyrightRetryFailedError('Blocked', 'post_rewrite_tts_copyright_blocked', 'gemini-3.8-flash-lite-tts'),
    ),
    true,
  );
  assert.equal(
    isCopyrightFallbackAbort(Object.assign(new Error('RECITATION'), { status: 400 })),
    true,
  );
  assert.equal(
    isCopyrightFallbackAbort(Object.assign(new Error('Invalid speechConfig'), { status: 400 })),
    false,
  );
  assert.equal(
    isCopyrightFallbackAbort(Object.assign(new Error('Service unavailable copyright'), { status: 503 })),
    false,
  );
});

test('isTransientOnlineTtsPlaybackError retries transient network/5xx/rate errors and skips aborts, auth, RPD, and copyright', () => {
  assert.equal(isTransientOnlineTtsPlaybackError(new TypeError('Failed to fetch')), true);
  assert.equal(isTransientOnlineTtsPlaybackError(new Error('Socket closed due to timeout')), true);
  assert.equal(isTransientOnlineTtsPlaybackError(Object.assign(new Error('Overloaded'), { status: 503 })), true);
  assert.equal(isTransientOnlineTtsPlaybackError(Object.assign(new Error('Rate limit'), { status: 429, quotaKind: 'RPM' })), true);

  assert.equal(isTransientOnlineTtsPlaybackError(Object.assign(new Error('Aborted'), { name: 'AbortError' })), false);
  assert.equal(isTransientOnlineTtsPlaybackError(Object.assign(new Error('Invalid key'), { status: 401, quotaKind: 'AUTH' })), false);
  assert.equal(isTransientOnlineTtsPlaybackError(Object.assign(new Error('Daily quota'), { status: 429, quotaKind: 'RPD' })), false);
  assert.equal(
    isTransientOnlineTtsPlaybackError(
      new CopyrightRetryFailedError('Blocked', 'post_rewrite_tts_copyright_blocked', 'gemini-3.8-flash-lite-tts'),
    ),
    false,
  );
});

test('getReaderErrorMessage distinguishes SAF permission, missing file, and timeout errors', () => {
  assert.match(
    getReaderErrorMessage(new Error('Không thể mở thư mục ebook đã chọn.'), 'epub'),
    /quyền truy cập thư mục ebook/i,
  );
  assert.match(
    getReaderErrorMessage(new Error('Không tìm thấy tệp ebook trong thư mục đã chọn.'), 'epub'),
    /Không tìm thấy tệp ebook/i,
  );
  assert.match(
    getReaderErrorMessage(new Error('Quá thời gian đọc tệp từ thư mục.'), 'epub'),
    /quá thời gian chờ/i,
  );
  assert.match(
    getReaderErrorMessage(new Error('Corrupt zip archive'), 'epub'),
    /bị hỏng hoặc được bảo vệ/i,
  );
});

test('doesLocationsCacheMatchFile validates file size and lastModified fingerprint', () => {
  const cached = {
    fileKey: 'book-1',
    locationsJson: '["epubcfi(/6/2!/4)"]',
    sizeBytes: 102400,
    lastModified: 1700000000000,
    updatedAt: 1700000001000,
  };
  assert.equal(doesLocationsCacheMatchFile(null, 102400, 1700000000000), false);
  assert.equal(doesLocationsCacheMatchFile(cached, 102400, 1700000000000), true);
  assert.equal(doesLocationsCacheMatchFile(cached, 102400, 0), true);
  assert.equal(doesLocationsCacheMatchFile(cached, 204800, 1700000000000), false);
  assert.equal(doesLocationsCacheMatchFile(cached, 102400, 1700000099999), false);
});

test('formatAudioBookErrorMessage translates API, network, quota, and codec errors cleanly into Vietnamese', () => {
  assert.match(
    formatAudioBookErrorMessage(Object.assign(new Error('This model is currently experiencing high demand.'), { status: 503 })),
    /quá tải tạm thời \(503\)/i,
  );
  assert.match(
    formatAudioBookErrorMessage(Object.assign(new Error('Quota exceeded'), { status: 429, quotaKind: 'RPM', retryAfterMs: 18_000 })),
    /giới hạn tốc độ \(429\).*18 giây/i,
  );
  assert.match(
    formatAudioBookErrorMessage(Object.assign(new Error('Daily quota exhausted'), { status: 429, quotaKind: 'RPD' })),
    /hết hạn mức ngày \(RPD\)/i,
  );
  assert.match(
    formatAudioBookErrorMessage(Object.assign(new Error('API key not valid'), { status: 403 })),
    /API Key không hợp lệ/i,
  );
  assert.match(
    formatAudioBookErrorMessage(new Error('Socket is closed due to timeout')),
    /Kết nối mạng bị gián đoạn/i,
  );
  assert.match(
    formatAudioBookErrorMessage(
      Object.assign(new Error('Lỗi mạng: Quá thời gian phản hồi (timeout).'), { failureKind: 'TRANSIENT' }),
    ),
    /quá thời gian chờ/i,
  );
  assert.match(
    formatAudioBookErrorMessage(new Error('opus-encoder-timeout')),
    /bộ nén âm thanh/i,
  );
  assert.match(
    formatAudioBookErrorMessage(Object.assign(new Error('RECITATION'), { status: 400 })),
    /bản quyền\/trích dẫn.*\(400\)/i,
  );
  assert.match(
    formatAudioBookErrorMessage(new TypeError("Cannot read properties of null (reading 'body')")),
    /chưa có nội dung đọc được/i,
  );
});

test('READER_TAP_JITTER_THRESHOLD_PX allows suppressing accidental 10-17px finger wobble during fullscreen toggle', () => {
  const start = { x: 200, y: 400 };
  assert.equal(hasExceededDragThreshold(start, { x: 200, y: 414 }, READER_TAP_JITTER_THRESHOLD_PX), false);
  assert.equal(hasExceededDragThreshold(start, { x: 200, y: 400 + READER_TAP_JITTER_THRESHOLD_PX }, READER_TAP_JITTER_THRESHOLD_PX), true);
});

test('resolveOnlineSyncAction keeps current playlist for same chunk/gap and jumps cleanly without reset for other chunks', () => {
  const unit = {
    source: { id: 'epub:1', text: 'full' },
    chunks: [
      {
        unitId: 'epub:1',
        startOffset: 0,
        endOffset: 500,
        sourceSpans: [{ unitId: 'epub:1', spineIndex: 1, startOffset: 0, endOffset: 500 }],
      },
      {
        unitId: 'epub:1',
        startOffset: 500,
        endOffset: 1200,
        sourceSpans: [{ unitId: 'epub:1', spineIndex: 1, startOffset: 500, endOffset: 1200 }],
      },
      {
        unitId: 'epub:2',
        startOffset: 1200,
        endOffset: 2000,
        sourceSpans: [{ unitId: 'epub:2', spineIndex: 2, startOffset: 0, endOffset: 800 }],
      },
    ],
  };

  // Light swipe within the currently playing chunk -> keep playback untouched
  assert.deepEqual(
    resolveOnlineSyncAction({
      units: [unit],
      cursor: { unitIndex: 0, chunkIndex: 1 },
      anchor: { spineIndex: 1, charOffset: 650 },
    }),
    { action: 'keep', reason: 'within-active-chunk' },
  );

  // Page flip to chunk 2 inside the same combined prepared unit -> jump-chunk in-place, NO reprepare/reset
  assert.deepEqual(
    resolveOnlineSyncAction({
      units: [unit],
      cursor: { unitIndex: 0, chunkIndex: 0 },
      anchor: { spineIndex: 2, charOffset: 200 },
    }),
    { action: 'jump-chunk', cursor: { unitIndex: 0, chunkIndex: 2 } },
  );

  // Navigating to an outside spine -> reprepare
  assert.deepEqual(
    resolveOnlineSyncAction({
      units: [unit],
      cursor: { unitIndex: 0, chunkIndex: 0 },
      anchor: { spineIndex: 99, charOffset: 100 },
    }),
    { action: 'reprepare' },
  );

  // Reflow / fullscreen shift up to 420 chars keeps current chunk instead of aborting
  assert.deepEqual(
    resolveOnlineSyncAction({
      units: [unit],
      cursor: { unitIndex: 0, chunkIndex: 0 },
      anchor: { spineIndex: 1, charOffset: 860 },
      toleranceChars: 420,
    }),
    { action: 'keep', reason: 'within-active-chunk' },
  );
});

test('resolveNativeActivePlaybackSnapshot ignores stale snapshots while dispatching new chunk audio', () => {
  // Before native playAudio takes over from a finished chunk, state can still read idle or loading
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'idle', playbackId: '' },
      { activePlaybackId: 'chunk-3', sawPlaying: false, isDispatching: true },
    ),
    'ignore',
  );
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'loading', playbackId: 'chunk-2' },
      { activePlaybackId: 'chunk-3', sawPlaying: false, isDispatching: true },
    ),
    'ignore',
  );
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'loading', playbackId: 'chunk-3' },
      { activePlaybackId: 'chunk-3', sawPlaying: false, isDispatching: true },
    ),
    'ignore',
  );
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'playing', playbackId: 'pre-3' },
      {
        activePlaybackId: 'fallback-3',
        sawPlaying: false,
        isDispatching: true,
        fallbackFromPlaybackId: 'pre-3',
      },
    ),
    'ignore',
  );

  // Once dispatch finishes, normal end/transition rules apply
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'playing', playbackId: 'chunk-3' },
      { activePlaybackId: 'chunk-3', sawPlaying: false, isDispatching: true },
    ),
    'sync',
  );
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'idle', playbackId: 'chunk-3', endedPlaybackId: 'chunk-3' },
      { activePlaybackId: 'chunk-3', sawPlaying: true, isDispatching: false },
    ),
    'ended',
  );
  assert.equal(
    resolveNativeActivePlaybackSnapshot(
      { state: 'loading', playbackId: 'chunk-3' },
      {
        activePlaybackId: 'chunk-3',
        sawPlaying: true,
        isDispatching: false,
        treatLoadingAfterPlayingAsEnded: true,
      },
    ),
    'ended',
  );
});

test('findNextNonEmptyPreparedUnit skips punctuation-only adjacent units instead of stopping at end-of-book', async () => {
  const sources: Record<string, { id: string; text: string }> = {
    'epub:9': { id: 'epub:10', text: '***' },
    'epub:10': { id: 'epub:11', text: '---' },
    'epub:11': { id: 'epub:12', text: 'Chương tiếp theo bắt đầu từ đây.' },
  };
  const skippedIds: string[] = [];

  const result = await findNextNonEmptyPreparedUnit({
    initialCursorSourceId: 'epub:9',
    direction: 1,
    getAdjacentSource: async (sourceId) => sources[sourceId] ?? null,
    prepareUnit: async (source) => ({
      source,
      lastSourceId: source.id,
      chunks: source.id === 'epub:12' ? [{ text: source.text }] : [],
    }),
    onEmptyUnit: (source) => {
      skippedIds.push(source.id);
    },
  });

  assert.deepEqual(skippedIds, ['epub:10', 'epub:11']);
  assert.equal(result?.source.id, 'epub:12');
  assert.equal(result?.chunks.length, 1);

  const exhausted = await findNextNonEmptyPreparedUnit({
    initialCursorSourceId: 'epub:99',
    direction: 1,
    getAdjacentSource: async () => null,
    prepareUnit: async (source) => ({ source, chunks: [] }),
  });
  assert.equal(exhausted, null);
});

test('resolveMonotonicOnlinePlaybackState prevents backward jumps within active chunk and resets on next chunk', () => {
  const first = resolveMonotonicOnlinePlaybackState({
    previousLock: null,
    positionKey: 'epub:1:100:1100',
    currentTimeSec: 12,
    durationSec: 30,
    estimatedDurationSec: 30,
    chunkStartOffset: 100,
    chunkEndOffset: 1100,
  });
  assert.equal(first.currentTimeSec, 12);
  assert.equal(first.durationSec, 30);
  assert.equal(first.fraction, 0.4);
  assert.equal(first.spokenOffset, 500);

  // Backward stale poll or split-half currentTime reset must NOT jump position backward
  const staleBackward = resolveMonotonicOnlinePlaybackState({
    previousLock: first.nextLock,
    positionKey: 'epub:1:100:1100',
    currentTimeSec: 2,
    durationSec: 10,
    estimatedDurationSec: 30,
    chunkStartOffset: 100,
    chunkEndOffset: 1100,
  });
  assert.equal(staleBackward.currentTimeSec, 12);
  assert.equal(staleBackward.durationSec, 30);
  assert.equal(staleBackward.fraction, 0.4);
  assert.equal(staleBackward.spokenOffset, 500);

  // Actual duration exceeding estimate expands duration smoothly without exceeding 0.98 before completion
  const overrun = resolveMonotonicOnlinePlaybackState({
    previousLock: staleBackward.nextLock,
    positionKey: 'epub:1:100:1100',
    currentTimeSec: 35,
    durationSec: 35,
    estimatedDurationSec: 30,
    chunkStartOffset: 100,
    chunkEndOffset: 1100,
  });
  assert.equal(overrun.currentTimeSec, 35);
  assert.equal(overrun.durationSec, 35);
  assert.equal(overrun.fraction, 0.98);
  assert.equal(overrun.spokenOffset, 1080);

  // Completion snaps cleanly to endOffset
  const completed = resolveMonotonicOnlinePlaybackState({
    previousLock: overrun.nextLock,
    positionKey: 'epub:1:100:1100',
    currentTimeSec: 35,
    durationSec: 35,
    estimatedDurationSec: 30,
    chunkStartOffset: 100,
    chunkEndOffset: 1100,
    streamCompleted: true,
  });
  assert.equal(completed.fraction, 1);
  assert.equal(completed.spokenOffset, 1100);

  // Moving to next chunk resets progress cleanly
  const nextChunk = resolveMonotonicOnlinePlaybackState({
    previousLock: completed.nextLock,
    positionKey: 'epub:1:1100:2100',
    currentTimeSec: 1,
    durationSec: 20,
    estimatedDurationSec: 25,
    chunkStartOffset: 1100,
    chunkEndOffset: 2100,
  });
  assert.equal(nextChunk.currentTimeSec, 1);
  assert.equal(nextChunk.durationSec, 25);
  assert.equal(nextChunk.spokenOffset, 1140);
});

test('PDF viewport alignment preserves exact zoomed X/Y crop coordinates across same-size and varied-size pages', () => {
  // User zoomed page 2 and aligned top/left margins to fit screen cleanly
  const alignment = capturePdfPageViewportAlignment({
    scrollLeft: 64,
    scrollTop: 1250,
    slotLeft: 16,
    pageTop: 1200,
    slotWidth: 1040,
    slotHeight: 1450,
    pagePaddingPx: 16,
  });
  assert.equal(alignment.offsetX, 48);
  assert.equal(alignment.offsetY, 50);

  // Turning to page 3 with same dimensions keeps exact pixel coordinates
  const nextSameSize = resolvePdfPageScrollPosition({
    alignment,
    targetSlotLeft: 16,
    targetPageTop: 2666,
    targetWidth: 1040,
    targetHeight: 1450,
    maxScrollLeft: 120,
    pagePaddingPx: 16,
  });
  assert.deepEqual(nextSameSize, { left: 64, top: 2716 });

  // Turning to a differently sized page scales crop offsets proportionally without snapping to left=0
  const nextScaled = resolvePdfPageScrollPosition({
    alignment,
    targetSlotLeft: 40,
    targetPageTop: 4132,
    targetWidth: 520,
    targetHeight: 725,
    maxScrollLeft: 120,
    pagePaddingPx: 16,
  });
  assert.deepEqual(nextScaled, { left: 64, top: 4157 });

  // Default unzoomed page top preserves PAGE_PADDING_PX gap and left=0
  const unzoomed = capturePdfPageViewportAlignment({
    scrollLeft: 0,
    scrollTop: 0,
    slotLeft: 16,
    pageTop: 16,
    slotWidth: 768,
    slotHeight: 1080,
    pagePaddingPx: 16,
  });
  const nextUnzoomed = resolvePdfPageScrollPosition({
    alignment: unzoomed,
    targetSlotLeft: 16,
    targetPageTop: 1112,
    targetWidth: 768,
    targetHeight: 1080,
    maxScrollLeft: 0,
    pagePaddingPx: 16,
  });
  assert.deepEqual(nextUnzoomed, { left: 0, top: 1096 });
});

test('shouldArmAutoLightsOutTimer activates only for active non-preview listening with 15s idle threshold', () => {
  assert.equal(AUTO_LIGHTS_OUT_IDLE_MS, 15_000);

  // Armed for both active playback and loading transitions (online streaming or offline audiobook)
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'playing',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: false,
    }),
    true,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'loading',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: false,
    }),
    true,
  );

  // Disabled when paused, idle, finished, error, voice previewing, modal open, or already dimmed
  for (const ttsPlayerStatus of ['idle', 'paused', 'finished', 'error'] as const) {
    assert.equal(
      shouldArmAutoLightsOutTimer({
        readerStatus: 'ready',
        ttsPlayerStatus,
        isVoicePreviewActive: false,
        screenDimmed: false,
        isOverlayOpen: false,
      }),
      false,
    );
  }

  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'playing',
      isVoicePreviewActive: true,
      screenDimmed: false,
      isOverlayOpen: false,
    }),
    false,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'playing',
      isVoicePreviewActive: false,
      screenDimmed: true,
      isOverlayOpen: false,
    }),
    false,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'playing',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: true,
    }),
    false,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'loading',
      ttsPlayerStatus: 'playing',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: false,
    }),
    false,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'playing',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: false,
      disableAutoLightsOut: true,
    }),
    false,
  );

  // Armed during offline audiobook download even when TTS playback is idle
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'idle',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: false,
      isAudioBookDownloading: true,
    }),
    true,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'idle',
      isVoicePreviewActive: false,
      screenDimmed: true,
      isOverlayOpen: false,
      isAudioBookDownloading: true,
    }),
    false,
  );
  assert.equal(
    shouldArmAutoLightsOutTimer({
      readerStatus: 'ready',
      ttsPlayerStatus: 'idle',
      isVoicePreviewActive: false,
      screenDimmed: false,
      isOverlayOpen: false,
      disableAutoLightsOut: true,
      isAudioBookDownloading: true,
    }),
    false,
  );
});

test('doesOfflineManifestMatchActiveLanguage and isForeignTranslatedVietnamesePlayback handle VI translation and auto switching', () => {
  const translatedManifest = {
    sourceLanguage: 'en' as const,
    voiceConfig: { languageCode: 'vi' as const },
    chunks: [{ translatedFromSource: true }],
  };
  const nativeForeignManifest = {
    sourceLanguage: 'en' as const,
    voiceConfig: { languageCode: 'en' as const },
    chunks: [{ translatedFromSource: false }],
  };
  const vietnameseBookManifest = {
    sourceLanguage: 'vi' as const,
    voiceConfig: { languageCode: 'vi' as const },
    chunks: [{ translatedFromSource: false }],
  };

  // Switching back to auto for an English book should NOT match an offline Vietnamese translated manifest
  assert.equal(doesOfflineManifestMatchActiveLanguage(translatedManifest, 'en', 'auto'), false);
  assert.equal(doesOfflineManifestMatchActiveLanguage(translatedManifest, 'en', 'vi'), true);
  assert.equal(doesOfflineManifestMatchActiveLanguage(nativeForeignManifest, 'en', 'auto'), true);
  assert.equal(doesOfflineManifestMatchActiveLanguage(nativeForeignManifest, 'en', 'vi'), false);

  assert.equal(isOfflineManifestTranslatedForeignToVi(translatedManifest, 'en'), true);
  assert.equal(isOfflineManifestTranslatedForeignToVi(nativeForeignManifest, 'en'), false);
  assert.equal(isOfflineManifestTranslatedForeignToVi(vietnameseBookManifest, 'vi'), false);

  // Auto lights-out should be disabled during foreign->VI translated playback (online or offline)
  assert.equal(
    isForeignTranslatedVietnamesePlayback({
      playbackMode: 'online',
      detectedBookLanguage: 'zh',
      languageOverride: 'vi',
      manifest: null,
    }),
    true,
  );
  assert.equal(
    isForeignTranslatedVietnamesePlayback({
      playbackMode: 'offline',
      detectedBookLanguage: 'en',
      languageOverride: 'vi',
      manifest: translatedManifest,
    }),
    true,
  );

  // Auto lights-out stays active when user switches back to auto (online foreign reading) or reads a Vietnamese book
  assert.equal(
    isForeignTranslatedVietnamesePlayback({
      playbackMode: 'online',
      detectedBookLanguage: 'en',
      languageOverride: 'auto',
      manifest: translatedManifest,
    }),
    false,
  );
  assert.equal(
    isForeignTranslatedVietnamesePlayback({
      playbackMode: 'offline',
      detectedBookLanguage: 'en',
      languageOverride: 'auto',
      manifest: nativeForeignManifest,
    }),
    false,
  );
  assert.equal(
    isForeignTranslatedVietnamesePlayback({
      playbackMode: 'online',
      detectedBookLanguage: 'vi',
      languageOverride: 'vi',
      manifest: null,
    }),
    false,
  );
});

test('resolveEffectiveOnlineTextLengthRatio and updateOnlinePlaybackMsPerCharacter accommodate CJK-to-VI expansion', () => {
  // 250 Chinese characters translated to ~1000 Vietnamese characters -> ratio 4.0
  const combinedRatio = resolveEffectiveOnlineTextLengthRatio(4.0, 1.0);
  assert.equal(combinedRatio, 4.0);
  assert.equal(estimateOnlinePlaybackDurationSec(250 * combinedRatio, 75), 75);

  // Updating msPerChar when duration matches expanded Vietnamese text keeps pacing steady
  const updatedMsPerChar = updateOnlinePlaybackMsPerCharacter(75, 75, 250, combinedRatio);
  assert.equal(updatedMsPerChar, 75);
});

test('evaluateOnlineLookaheadStep separates early translation lookahead from late audio queue prefetch', () => {
  // Disabled or prefetch not allowed -> neither starts
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: false,
      allowPrefetch: true,
      currentTimeSec: 50,
      durationSec: 60,
      translationStarted: false,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: false,
      currentTimeSec: 50,
      durationSec: 60,
      translationStarted: false,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );

  // Immediately after playback starts (<1.5s) -> wait before spending requests
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 0.8,
      durationSec: 100,
      translationStarted: false,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );

  // Past 1.5s in a 100s chunk -> start translation/OCR prefetch, hold TTS audio prefetch until near end
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 2,
      durationSec: 100,
      translationStarted: false,
      audioStarted: false,
    }),
    { shouldStartTranslation: true, shouldStartAudio: false },
  );

  // Mid-chunk (50/100s) -> already translating, still too early for TTS RPM budget
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 50,
      durationSec: 100,
      translationStarted: true,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );

  // Last 18 seconds (82/100s) -> trigger late audio queue prefetch
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 83,
      durationSec: 100,
      translationStarted: true,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: true },
  );

  // Copyright-split first half still playing -> wait until second half is active before chaining afterPlaybackId
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 83,
      durationSec: 100,
      translationStarted: true,
      audioStarted: false,
      hasPendingSecondHalf: true,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );

  // Short chunk (8s) requires min elapsed 2.5s and >=30% played before starting audio prefetch
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 2.0,
      durationSec: 8,
      translationStarted: true,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 3.0,
      durationSec: 8,
      translationStarted: true,
      audioStarted: false,
    }),
    { shouldStartTranslation: false, shouldStartAudio: true },
  );
});

test('getBaseMsPerCharacterForLanguage and estimateOnlinePlaybackDurationSec adapt to language phonetic speed', () => {
  assert.equal(getBaseMsPerCharacterForLanguage('vi'), 75);
  assert.equal(getBaseMsPerCharacterForLanguage('en'), 72);
  assert.equal(getBaseMsPerCharacterForLanguage('fr'), 72);
  assert.equal(getBaseMsPerCharacterForLanguage('zh'), 160);
  assert.equal(getBaseMsPerCharacterForLanguage('ja'), 160);
  assert.equal(getBaseMsPerCharacterForLanguage('ru'), 68);

  // 1000 chars Vietnamese speech takes ~75s (verified against Gemini TTS log), while 1000 chars CJK takes ~160s
  const viEst = estimateOnlinePlaybackDurationSec(1000, undefined, 'vi');
  const enEst = estimateOnlinePlaybackDurationSec(1000, undefined, 'en');
  const cjkEst = estimateOnlinePlaybackDurationSec(1000, undefined, 'zh');
  assert.equal(viEst, 75);
  assert.equal(enEst, 72);
  assert.equal(cjkEst, 160);
});

test('extractSentenceCheckpoints extracts sentence boundaries for Latin and CJK texts', () => {
  const frenchText = 'Il faisait un temps magnifique! Les oiseaux chantaient dans les arbres. Était-ce un rêve? Peut-être bien...';
  const frSpans = extractSentenceCheckpoints(frenchText);
  assert.equal(frSpans.length, 4);
  assert.ok(frSpans[0].text.startsWith('Il faisait'));
  assert.ok(frSpans[1].text.startsWith('Les oiseaux'));
  assert.ok(frSpans[2].text.startsWith('Était-ce'));
  assert.ok(frSpans[3].text.startsWith('Peut-être'));

  const cjkText = '这是一本好书。作者写得很深刻！你觉得呢？';
  const cjkSpans = extractSentenceCheckpoints(cjkText);
  assert.equal(cjkSpans.length, 3);
  assert.equal(cjkSpans[0].text, '这是一本好书。');
  assert.equal(cjkSpans[1].text, '作者写得很深刻！');
  assert.equal(cjkSpans[2].text, '你觉得呢？');
});

test('mapPlaybackTimeToSentenceOffset maps audio playback time accurately to matching sentence', () => {
  const sourceText = 'Sentence one is short. Sentence two is somewhat longer and contains more details. Sentence three concludes the chapter.';
  const sourceSpans = extractSentenceCheckpoints(sourceText, 0);
  assert.equal(sourceSpans.length, 3);

  // At 0s, points to beginning of sentence 1
  const atStart = mapPlaybackTimeToSentenceOffset({
    currentTimeSec: 0,
    durationSec: 30,
    sourceSpans,
    fallbackStartOffset: 0,
    fallbackEndOffset: sourceText.length,
  });
  assert.equal(atStart, sourceSpans[0].startOffset);

  // At 50% of time, points inside sentence 2 (which is in the middle)
  const atMid = mapPlaybackTimeToSentenceOffset({
    currentTimeSec: 15,
    durationSec: 30,
    sourceSpans,
    fallbackStartOffset: 0,
    fallbackEndOffset: sourceText.length,
  });
  assert.ok(atMid >= sourceSpans[1].startOffset && atMid <= sourceSpans[1].endOffset);

  // At end of audio duration, points to end of sentence 3
  const atEnd = mapPlaybackTimeToSentenceOffset({
    currentTimeSec: 30,
    durationSec: 30,
    sourceSpans,
    fallbackStartOffset: 0,
    fallbackEndOffset: sourceText.length,
  });
  assert.equal(atEnd, sourceSpans[2].endOffset);

  // Dual-text translation mapping: English source with Vietnamese translation
  const vnText = 'Câu thứ nhất ngắn. Câu thứ hai dài hơn một chút và chứa nhiều thông tin chi tiết hơn. Câu thứ ba kết thúc chương.';
  const vnSpans = extractSentenceCheckpoints(vnText);
  assert.equal(vnSpans.length, 3);

  const translatedMid = mapPlaybackTimeToSentenceOffset({
    currentTimeSec: 15,
    durationSec: 30,
    sourceSpans,
    spokenSpans: vnSpans,
    fallbackStartOffset: 0,
    fallbackEndOffset: sourceText.length,
  });
  assert.ok(translatedMid >= sourceSpans[1].startOffset && translatedMid <= sourceSpans[1].endOffset);
});

test('resolveMonotonicOnlinePlaybackState smoothly converges to confirmed true audio duration', () => {
  // Start with estimate of 60s
  const first = resolveMonotonicOnlinePlaybackState({
    previousLock: null,
    positionKey: 'unit:0:1000',
    currentTimeSec: 5,
    durationSec: 60, // streaming not finished yet
    estimatedDurationSec: 60,
    chunkStartOffset: 0,
    chunkEndOffset: 1000,
  });
  assert.equal(first.durationSec, 60);

  // Player finishes streaming and reports true audio duration of 38s
  const confirmed = resolveMonotonicOnlinePlaybackState({
    previousLock: first.nextLock,
    positionKey: 'unit:0:1000',
    currentTimeSec: 12,
    durationSec: 38,
    estimatedDurationSec: 60,
    chunkStartOffset: 0,
    chunkEndOffset: 1000,
    isDurationConfirmed: true,
  });
  assert.equal(confirmed.durationSec, 38);
  assert.ok(confirmed.fraction > first.fraction);
  assert.ok(confirmed.spokenOffset > first.spokenOffset);

  // Position never jumps backwards
  assert.ok(confirmed.currentTimeSec >= first.currentTimeSec);
  assert.ok(confirmed.fraction >= first.fraction);
});

test('isStreamingDurationFinal rejects partial buffered streaming duration and pending split halves', () => {
  assert.equal(
    isStreamingDurationFinal({ durationSec: 3.5, durationFinal: false }),
    false,
  );
  assert.equal(
    isStreamingDurationFinal({ durationSec: 3.5, durationFinal: undefined }),
    false,
  );
  assert.equal(
    isStreamingDurationFinal({ durationSec: 20, durationFinal: true, hasPendingSecondHalf: true }),
    false,
  );
  assert.equal(
    isStreamingDurationFinal({ durationSec: 38, durationFinal: true, hasPendingSecondHalf: false }),
    true,
  );
});

test('resolveMonotonicOnlinePlaybackState keeps estimated duration during progressive buffering', () => {
  const bufferedState = resolveMonotonicOnlinePlaybackState({
    previousLock: null,
    positionKey: 'pdf:17-19:0:5000',
    currentTimeSec: 2,
    durationSec: 3, // only 3s buffered so far!
    estimatedDurationSec: 380,
    chunkStartOffset: 0,
    chunkEndOffset: 5000,
    isDurationConfirmed: isStreamingDurationFinal({
      durationSec: 3,
      durationFinal: false,
    }),
  });
  assert.equal(bufferedState.durationSec, 380);
  assert.ok(bufferedState.fraction < 0.02, `expected fraction < 0.02, got ${bufferedState.fraction}`);
  assert.ok(bufferedState.spokenOffset < 100, `expected spokenOffset < 100, got ${bufferedState.spokenOffset}`);
});

test('isUnresolvedChapterStartFallback permits intra-page scrolling on numeric PDF locators', () => {
  assert.equal(
    isUnresolvedChapterStartFallback({
      spokenOffset: 500,
      chunkStartOffset: 0,
      resolvedLocator: '16',
      unitStartLocator: '16',
    }),
    false,
  );
  assert.equal(
    isUnresolvedChapterStartFallback({
      spokenOffset: 500,
      chunkStartOffset: 0,
      resolvedLocator: 'epubcfi(/6/4!/4/2)',
      unitStartLocator: 'epubcfi(/6/4!/4/2)',
    }),
    true,
  );
  assert.equal(
    isUnresolvedChapterStartFallback({
      spokenOffset: 500,
      chunkStartOffset: 0,
      resolvedLocator: 'epubcfi(/6/4!/4/18)',
      unitStartLocator: 'epubcfi(/6/4!/4/2)',
    }),
    false,
  );
});

test('mapPlaybackTimeToSentenceOffset avoids jumping ahead when translated sentences split or have unequal lengths', () => {
  const longFirst = 'This very long opening narrative paragraph describes the storm sweeping across the harbor in vivid detail while everyone waits inside for news about the ships returning before midnight. ';
  const tail = 'Yes. No. Wait. Stop.';
  const sourceText = longFirst + tail;
  const sourceSpans = extractSentenceCheckpoints(sourceText, 0);

  // Translator splits the long opening sentence into 2 sentences
  const vnText =
    'Đoạn mở đầu rất dài này miêu tả cơn bão quét qua bến cảng rất sống động. ' +
    'Trong lúc đó mọi người đều chờ tin tức về những con tàu trở về trước nửa đêm. ' +
    'Vâng. Không. Khoan đã. Dừng lại.';
  const spokenSpans = extractSentenceCheckpoints(vnText, 0);

  // At 60% elapsed time, reading position must still be well inside the long opening paragraph (~60% of source length)
  const offsetAt60 = mapPlaybackTimeToSentenceOffset({
    currentTimeSec: 60,
    durationSec: 100,
    sourceSpans,
    spokenSpans,
    fallbackStartOffset: 0,
    fallbackEndOffset: sourceText.length,
  });
  const ratio = offsetAt60 / sourceText.length;
  assert.ok(ratio >= 0.45 && ratio <= 0.72, `expected ratio near 0.60, got ${ratio.toFixed(3)}`);
});

test('resolveOnlinePaceProfileKey isolates language, voice mode, and model tier', () => {
  assert.equal(resolveOnlinePaceProfileKey('vi', 'single', 'gemini-3.8-flash-tts'), 'vi:single:flash');
  assert.equal(resolveOnlinePaceProfileKey('vi', 'dialogue', 'gemini-3.8-flash-tts'), 'vi:dialogue:flash');
  assert.equal(resolveOnlinePaceProfileKey('en-US', 'single', 'gemini-3.8-flash-lite-tts'), 'en:single:lite');
  assert.equal(resolveOnlinePaceProfileKey('zh', 'single', ''), 'zh:single:default');
});

test('resolveAdaptiveOnlineAudioLeadSec scales lead time for single, dialogue, translated, and high-latency streams with 60s cap', () => {
  // Single floor is 24s even with low latency
  assert.equal(
    resolveAdaptiveOnlineAudioLeadSec({ isDialogueMode: false, isTranslated: false, firstAudioLatencyMs: 2_000 }),
    24,
  );
  // Complex (dialogue or translated) floor is 38s
  assert.equal(
    resolveAdaptiveOnlineAudioLeadSec({ isDialogueMode: true, isTranslated: false, firstAudioLatencyMs: 4_000 }),
    38,
  );
  assert.equal(
    resolveAdaptiveOnlineAudioLeadSec({ isDialogueMode: false, isTranslated: true, firstAudioLatencyMs: 4_000 }),
    38,
  );
  // Scales up from latency: single = ceil(latencySec * 1.8), complex = ceil(latencySec * 2.0)
  assert.equal(
    resolveAdaptiveOnlineAudioLeadSec({ isDialogueMode: false, isTranslated: false, firstAudioLatencyMs: 20_000 }),
    36,
  );
  assert.equal(
    resolveAdaptiveOnlineAudioLeadSec({ isDialogueMode: true, isTranslated: false, firstAudioLatencyMs: 25_000 }),
    50,
  );
  // Caps cleanly at 60s
  assert.equal(
    resolveAdaptiveOnlineAudioLeadSec({ isDialogueMode: true, isTranslated: true, firstAudioLatencyMs: 45_000 }),
    60,
  );
});

test('evaluateOnlineLookaheadStep uses adaptive lead time for dialogue/translated chunks and respects 30% min fraction', () => {
  // 100s single Vietnamese chunk (floor 24s): at 70s (30s left) still waits; at 77s (23s left) starts
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 70,
      durationSec: 100,
      translationStarted: true,
      audioStarted: false,
      isDialogueMode: false,
      isTranslated: false,
      firstAudioLatencyMs: 3_000,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 77,
      durationSec: 100,
      translationStarted: true,
      audioStarted: false,
      isDialogueMode: false,
      isTranslated: false,
      firstAudioLatencyMs: 3_000,
    }),
    { shouldStartTranslation: false, shouldStartAudio: true },
  );

  // 100s dialogue chunk (floor 38s): starts earlier at 63s (37s left)
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 63,
      durationSec: 100,
      translationStarted: true,
      audioStarted: false,
      isDialogueMode: true,
      isTranslated: false,
      firstAudioLatencyMs: 6_000,
    }),
    { shouldStartTranslation: false, shouldStartAudio: true },
  );

  // 40s dialogue chunk (lead 38s) must still respect >=30% min fraction (12s)
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 10,
      durationSec: 40,
      translationStarted: true,
      audioStarted: false,
      isDialogueMode: true,
      isTranslated: false,
      firstAudioLatencyMs: 6_000,
    }),
    { shouldStartTranslation: false, shouldStartAudio: false },
  );
  assert.deepEqual(
    evaluateOnlineLookaheadStep({
      enabled: true,
      allowPrefetch: true,
      currentTimeSec: 13,
      durationSec: 40,
      translationStarted: true,
      audioStarted: false,
      isDialogueMode: true,
      isTranslated: false,
      firstAudioLatencyMs: 6_000,
    }),
    { shouldStartTranslation: false, shouldStartAudio: true },
  );
});

test('buildOnlinePrefetchAudioKey ignores translation profile revision changes and isolates content/mode/voice', () => {
  const base = buildOnlinePrefetchAudioKey({
    unitId: 'pdf:1-3',
    startOffset: 0,
    sourceTextHash: 'abc123',
    isTranslated: false,
    voiceSignature: 'vi:single:Charon',
  });
  // Changing translation revision does not alter the key (field is intentionally excluded)
  const sameContent = buildOnlinePrefetchAudioKey({
    unitId: 'pdf:1-3',
    startOffset: 0,
    sourceTextHash: 'abc123',
    isTranslated: false,
    voiceSignature: 'vi:single:Charon',
  });
  assert.equal(base, sameContent);
  assert.notEqual(
    base,
    buildOnlinePrefetchAudioKey({
      unitId: 'pdf:1-3',
      startOffset: 0,
      sourceTextHash: 'abc123',
      isTranslated: true,
      voiceSignature: 'vi:single:Charon',
    }),
  );
  assert.notEqual(
    base,
    buildOnlinePrefetchAudioKey({
      unitId: 'pdf:1-3',
      startOffset: 0,
      sourceTextHash: 'xyz789',
      isTranslated: false,
      voiceSignature: 'vi:single:Charon',
    }),
  );
  assert.notEqual(
    base,
    buildOnlinePrefetchAudioKey({
      unitId: 'pdf:1-3',
      startOffset: 0,
      sourceTextHash: 'abc123',
      isTranslated: false,
      voiceSignature: 'vi:dialogue:Enceladus',
    }),
  );
});

test('shouldRetryOnlinePrefetch retries transient errors twice with 3s/8s backoff and skips permanent/aborted/late failures', () => {
  assert.deepEqual(ONLINE_PREFETCH_RETRY_DELAYS_MS, [3_000, 8_000]);
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: new TypeError('Failed to fetch'),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: false,
      isPlaying: true,
    }),
    { retry: true, delayMs: 3_000 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: Object.assign(new Error('Overloaded'), { status: 503 }),
      attemptsSoFar: 1,
      remainingSec: 12,
      aborted: false,
      isPlaying: true,
    }),
    { retry: true, delayMs: 8_000 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: Object.assign(new Error('Rate limit'), { status: 429, quotaKind: 'RPM' }),
      attemptsSoFar: 2,
      remainingSec: 30,
      aborted: false,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: new TypeError('Failed to fetch'),
      attemptsSoFar: 0,
      remainingSec: 9.5,
      aborted: false,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: new TypeError('Failed to fetch'),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: true,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: new TypeError('Failed to fetch'),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: false,
      isPlaying: false,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: false,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: Object.assign(new Error('Invalid key'), { status: 401, quotaKind: 'AUTH' }),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: false,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: Object.assign(new Error('Daily quota'), { status: 429, quotaKind: 'RPD' }),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: false,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
  assert.deepEqual(
    shouldRetryOnlinePrefetch({
      error: new CopyrightRetryFailedError('Blocked', 'post_rewrite_tts_copyright_blocked', 'gemini-3.8-flash-lite-tts'),
      attemptsSoFar: 0,
      remainingSec: 25,
      aborted: false,
      isPlaying: true,
    }),
    { retry: false, delayMs: 0 },
  );
});

test('shouldPreservePrefetchedAudioOnPause keeps ready pre-queued chunks across in-place pause/resume', () => {
  assert.equal(shouldPreservePrefetchedAudioOnPause(null), false);
  assert.equal(shouldPreservePrefetchedAudioOnPause(undefined), false);
  assert.equal(shouldPreservePrefetchedAudioOnPause({ resolved: false, failed: false }), false);
  assert.equal(shouldPreservePrefetchedAudioOnPause({ resolved: true, failed: true }), false);
  assert.equal(shouldPreservePrefetchedAudioOnPause({ resolved: true, failed: false }), true);
});

test('shouldSwitchOnlineTtsFallbackModel detects model overload/high-demand transient errors cleanly', () => {
  assert.equal(
    shouldSwitchOnlineTtsFallbackModel(
      new Error('gemini-3.8-flash-tts is currently experiencing high demand. Spikes in demand are usually temporary.'),
    ),
    true,
  );
  assert.equal(
    shouldSwitchOnlineTtsFallbackModel(Object.assign(new Error('Service Unavailable'), { status: 503 })),
    true,
  );
  assert.equal(
    shouldSwitchOnlineTtsFallbackModel(Object.assign(new Error('Copyright'), { status: 400, quotaKind: 'NON_RETRYABLE' })),
    false,
  );
  assert.equal(
    shouldSwitchOnlineTtsFallbackModel(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
    false,
  );
});

test('sliceOnlineChunkForContinuation advances to a sentence boundary near elapsed playback and skips tiny slices', () => {
  const chunk = {
    unitId: 'pdf:201',
    startOffset: 1000,
    endOffset: 1320,
    resumeOffset: 1000,
    text:
      'Câu đầu tiên mở đầu đoạn văn khá dài để người nghe nắm được bối cảnh ban đầu. ' +
      'Câu thứ hai tiếp tục diễn giải chi tiết cốt truyện quan trọng trong chương này. ' +
      'Câu thứ ba mô tả cao trào cảm xúc và những diễn biến mới mẻ của nhân vật chính. ' +
      'Câu thứ tư khép lại phần phân tích trước khi sang ý mới.',
    sourceSpans: [{ unitId: 'pdf:201', spineIndex: 200, startOffset: 1000, endOffset: 1320 }],
  };

  // Near start (< 3s) -> full replay from start
  assert.equal(sliceOnlineChunkForContinuation(chunk, 1.8, 30).continued, false);

  // Mid-chunk interruption (~50% of 30s) -> resumes at a sentence boundary with updated offsets
  const sliced = sliceOnlineChunkForContinuation(chunk, 15, 30);
  assert.equal(sliced.continued, true);
  assert.ok(sliced.sliceOffset > 50);
  assert.equal(sliced.chunk.startOffset, 1000 + sliced.sliceOffset);
  assert.equal(sliced.chunk.resumeOffset, 1000 + sliced.sliceOffset);
  assert.ok(sliced.chunk.text.startsWith('Câu thứ '));
  assert.equal(sliced.chunk.sourceSpans?.[0]?.startOffset, 1000 + sliced.sliceOffset);
});

test('isRemoteAudioBookSyncing detects unsynced remote AudioBook and clears when local audio exists or cleaned', () => {
  // Chờ đồng bộ từ máy khác (chưa có tệp cục bộ)
  assert.equal(
    isRemoteAudioBookSyncing(
      { hasAudioBook: true, audioBookLocalStatus: 'syncing', audioBookUpdatedBy: 'tablet1' },
      { hasLocalPlayableAudio: false, localDeviceId: 'phone1' },
    ),
    true,
  );
  // Thiếu audioBookLocalStatus nhưng updatedBy là máy khác
  assert.equal(
    isRemoteAudioBookSyncing(
      { hasAudioBook: true, audioBookUpdatedBy: 'tablet1' },
      { hasLocalPlayableAudio: false, localDeviceId: 'phone1' },
    ),
    true,
  );
  // Bản ghi cũ không có updatedBy và chưa ready
  assert.equal(
    isRemoteAudioBookSyncing(
      { hasAudioBook: true },
      { hasLocalPlayableAudio: false, localDeviceId: 'phone1' },
    ),
    true,
  );
  // Đã có tệp cục bộ (một phần hoặc đủ) -> không còn chờ đồng bộ
  assert.equal(
    isRemoteAudioBookSyncing(
      { hasAudioBook: true, audioBookLocalStatus: 'syncing', audioBookUpdatedBy: 'tablet1' },
      { hasLocalPlayableAudio: true, localDeviceId: 'phone1' },
    ),
    false,
  );
  // Đã bị dọn dẹp
  assert.equal(
    isRemoteAudioBookSyncing(
      {
        hasAudioBook: true,
        audioBookLocalStatus: 'syncing',
        audioBookUpdatedBy: 'tablet1',
        audioBookCleanedAt: Date.now(),
      },
      { hasLocalPlayableAudio: false, localDeviceId: 'phone1' },
    ),
    false,
  );
  // Tạo trên chính máy này và đang ready (ví dụ tự xóa thư mục thủ công)
  assert.equal(
    isRemoteAudioBookSyncing(
      { hasAudioBook: true, audioBookLocalStatus: 'ready', audioBookUpdatedBy: 'phone1' },
      { hasLocalPlayableAudio: false, localDeviceId: 'phone1' },
    ),
    false,
  );
  // Chưa từng có AudioBook
  assert.equal(
    isRemoteAudioBookSyncing(
      { hasAudioBook: false },
      { hasLocalPlayableAudio: false, localDeviceId: 'phone1' },
    ),
    false,
  );
});

test('formatRemoteAudioBookSyncNotice produces concise Vietnamese messages', () => {
  assert.equal(
    formatRemoteAudioBookSyncNotice('tablet1'),
    'Đã tạo trên tablet1. Chờ đồng bộ tệp.',
  );
  assert.equal(
    formatRemoteAudioBookSyncNotice(''),
    'Đã tạo trên máy khác. Chờ đồng bộ tệp trước khi tải lại.',
  );
  assert.equal(
    formatRemoteAudioBookSyncNotice(undefined),
    'Đã tạo trên máy khác. Chờ đồng bộ tệp trước khi tải lại.',
  );
});

test('classifyReaderTapSegment divides container into left previous, center toggle, and right next thirds', () => {
  assert.equal(classifyReaderTapSegment(40, 0, 360), 'previous');
  assert.equal(classifyReaderTapSegment(119, 0, 360), 'previous');
  assert.equal(classifyReaderTapSegment(180, 0, 360), 'toggle-controls');
  assert.equal(classifyReaderTapSegment(250, 0, 360), 'next');
  assert.equal(classifyReaderTapSegment(359, 0, 360), 'next');
  // Respects non-zero container left offset
  assert.equal(classifyReaderTapSegment(130, 100, 300), 'previous');
  assert.equal(classifyReaderTapSegment(250, 100, 300), 'toggle-controls');
  assert.equal(classifyReaderTapSegment(380, 100, 300), 'next');
});

test('shouldAcceptReaderTap supports rapid consecutive edge taps while suppressing delayed synthetic clicks', () => {
  // Accept clean touch tap
  assert.equal(
    shouldAcceptReaderTap({
      now: 1000,
      suppressUntil: 0,
      lastTapAt: 0,
      lastTouchTapAt: 0,
      isSyntheticClick: false,
    }),
    true,
  );
  // Suppress synthetic click that fires 350ms after touchend
  assert.equal(
    shouldAcceptReaderTap({
      now: 1350,
      suppressUntil: 0,
      lastTapAt: 1000,
      lastTouchTapAt: 1000,
      isSyntheticClick: true,
    }),
    false,
  );
  // Accept rapid intentional second touch tap 150ms later
  assert.equal(
    shouldAcceptReaderTap({
      now: 1150,
      suppressUntil: 0,
      lastTapAt: 1000,
      lastTouchTapAt: 1000,
      isSyntheticClick: false,
    }),
    true,
  );
  // Suppress bounce within 65ms
  assert.equal(
    shouldAcceptReaderTap({
      now: 1030,
      suppressUntil: 0,
      lastTapAt: 1000,
      lastTouchTapAt: 1000,
      isSyntheticClick: false,
    }),
    false,
  );
  // Respect pinch zoom suppression window
  assert.equal(
    shouldAcceptReaderTap({
      now: 1400,
      suppressUntil: 1500,
      lastTapAt: 0,
      lastTouchTapAt: 0,
      isSyntheticClick: false,
    }),
    false,
  );
});

test('computeEpubScrolledPageTurn steps smoothly and signals boundaryReached at chapter ends', () => {
  const stepForward = computeEpubScrolledPageTurn({
    direction: 'next',
    scrollTop: 200,
    clientHeight: 800,
    scrollHeight: 3000,
  });
  assert.deepEqual(stepForward, { moved: true, targetTop: 920, boundaryReached: false });

  const atBottom = computeEpubScrolledPageTurn({
    direction: 'next',
    scrollTop: 2198,
    clientHeight: 800,
    scrollHeight: 3000,
  });
  assert.deepEqual(atBottom, { moved: false, targetTop: 2200, boundaryReached: true });

  const stepBack = computeEpubScrolledPageTurn({
    direction: 'previous',
    scrollTop: 920,
    clientHeight: 800,
    scrollHeight: 3000,
  });
  assert.deepEqual(stepBack, { moved: true, targetTop: 200, boundaryReached: false });

  const atTop = computeEpubScrolledPageTurn({
    direction: 'previous',
    scrollTop: 2,
    clientHeight: 800,
    scrollHeight: 3000,
  });
  assert.deepEqual(atTop, { moved: false, targetTop: 0, boundaryReached: true });
});

test('shouldSyncOfflineAudioOnManualNavigation syncs manual page turns even inside same offline chunk', () => {
  assert.equal(
    shouldSyncOfflineAudioOnManualNavigation({
      explicitManualNav: true,
      targetChunkIndex: 3,
      currentChunkIndex: 3,
      targetStartSec: 12.5,
      activePlaySec: 11.2,
      chunkDurationSec: 45,
      anchorCharOffset: 420,
      lastSyncedOffset: 300,
    }),
    true,
  );
  assert.equal(
    shouldSyncOfflineAudioOnManualNavigation({
      explicitManualNav: true,
      targetChunkIndex: 3,
      currentChunkIndex: 3,
      targetStartSec: 11.4,
      activePlaySec: 11.2,
      chunkDurationSec: 45,
      anchorCharOffset: 320,
      lastSyncedOffset: 300,
    }),
    false,
  );
  assert.equal(
    shouldSyncOfflineAudioOnManualNavigation({
      explicitManualNav: false,
      targetChunkIndex: 4,
      currentChunkIndex: 3,
      targetStartSec: 0,
      activePlaySec: 44,
      chunkDurationSec: 45,
      anchorCharOffset: 0,
      lastSyncedOffset: 1200,
    }),
    true,
  );
});

test('shouldReanchorOnlineInSameChunk detects material manual jumps inside a long active chunk', () => {
  // User tapped Right to turn one phone screen (~450 chars forward inside a 3000-char chunk)
  assert.equal(
    shouldReanchorOnlineInSameChunk({
      explicitManualNav: true,
      anchorSpineIndex: 5,
      lastSyncedSpineIndex: 5,
      anchorCharOffset: 650,
      lastSyncedOffset: 200,
      activeChunkStartOffset: 0,
    }),
    true,
  );
  // Multi-page PDF unit where user turned from page 1 to page 2
  assert.equal(
    shouldReanchorOnlineInSameChunk({
      explicitManualNav: true,
      anchorSpineIndex: 2,
      lastSyncedSpineIndex: 1,
      anchorCharOffset: 0,
      lastSyncedOffset: 0,
      activeChunkStartOffset: 0,
    }),
    true,
  );
  // Tiny movement stays uninterrupted
  assert.equal(
    shouldReanchorOnlineInSameChunk({
      explicitManualNav: true,
      anchorSpineIndex: 5,
      lastSyncedSpineIndex: 5,
      anchorCharOffset: 230,
      lastSyncedOffset: 200,
      activeChunkStartOffset: 0,
    }),
    false,
  );
});

test('isInteractiveReaderTarget treats Text nodes in paragraphs as non-interactive while preserving links and buttons', () => {
  class MockNode {
    parentElement: MockElement | null = null;
  }
  class MockElement extends MockNode {
    constructor(private readonly tag: string) {
      super();
    }
    closest(selector: string): MockElement | null {
      const tokens = selector.split(',').map((s) => s.trim().toLowerCase());
      let curr: MockElement | null = this;
      while (curr) {
        if (tokens.includes(curr.tag)) return curr;
        curr = curr.parentElement;
      }
      return null;
    }
  }
  const mockWin = { Element: MockElement, Node: MockNode } as unknown as Window;

  const paragraph = new MockElement('p');
  const paragraphText = new MockNode();
  paragraphText.parentElement = paragraph;

  const link = new MockElement('a');
  const linkText = new MockNode();
  linkText.parentElement = link;

  const button = new MockElement('button');

  assert.equal(isInteractiveReaderTarget(paragraphText as unknown as EventTarget, mockWin), false);
  assert.equal(isInteractiveReaderTarget(paragraph as unknown as EventTarget, mockWin), false);
  assert.equal(isInteractiveReaderTarget(linkText as unknown as EventTarget, mockWin), true);
  assert.equal(isInteractiveReaderTarget(button as unknown as EventTarget, mockWin), true);
  assert.equal(isInteractiveReaderTarget(null, mockWin), false);
});

