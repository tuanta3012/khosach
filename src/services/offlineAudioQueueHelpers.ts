import type {
  BackgroundReaderPlaybackState,
  OfflineAudioQueueItem,
  PersistedOfflineAudioPosition,
} from '@khosach/ebook-folder-picker';
import type { ReaderAudioResumePosition } from '../utils/readerProgressStorage';
import type { AudioBookChunkEntry, AudioBookManifest } from './audioBookService';
import {
  CHAPTER_TRANSITION_PAUSE_MS,
  COPYRIGHT_SPLIT_PAUSE_MS,
  INTER_CHUNK_PAUSE_MS,
  resolveInterChunkPauseMsForAmbient,
} from './readerTextChunker';

export function formatOfflineChunkLabel(
  chunk: Pick<AudioBookChunkEntry, 'index' | 'chapterTitle'>,
  totalChunks: number,
): string {
  const safeTotal = Math.max(1, totalChunks);
  return `Đoạn ${chunk.index + 1}/${safeTotal}${chunk.chapterTitle ? ` · ${chunk.chapterTitle}` : ''}`;
}

export function resolveOfflineChunkPauseMs(
  chunk: AudioBookChunkEntry,
  nextChunk: AudioBookChunkEntry | null | undefined,
  options?: { ambientBedEnabled?: boolean },
): number {
  if (!nextChunk) return 0;
  let basePauseMs = INTER_CHUNK_PAUSE_MS;
  const isSiblingSplit =
    ((chunk.splitDepth ?? 0) > 0 || (nextChunk.splitDepth ?? 0) > 0) &&
    typeof chunk.parentChunkIndex === 'number' &&
    chunk.parentChunkIndex === nextChunk.parentChunkIndex;
  if (isSiblingSplit) {
    basePauseMs = COPYRIGHT_SPLIT_PAUSE_MS;
  } else if (chunk.isChapterEnd) {
    basePauseMs = CHAPTER_TRANSITION_PAUSE_MS;
  } else {
    const prevLastSpan = chunk.sourceSpans?.[chunk.sourceSpans.length - 1];
    const nextFirstSpan = nextChunk.sourceSpans?.[0];
    if (prevLastSpan && nextFirstSpan) {
      basePauseMs =
        prevLastSpan.chapterIndex !== nextFirstSpan.chapterIndex
          ? CHAPTER_TRANSITION_PAUSE_MS
          : INTER_CHUNK_PAUSE_MS;
    } else if (
      chunk.chapterIndex !== nextChunk.chapterIndex ||
      chunk.spineIndex !== nextChunk.spineIndex
    ) {
      basePauseMs = CHAPTER_TRANSITION_PAUSE_MS;
    }
  }
  return resolveInterChunkPauseMsForAmbient(basePauseMs, options?.ambientBedEnabled);
}

export function buildOfflineQueueItems(
  manifest: AudioBookManifest,
  options?: { ambientBedEnabled?: boolean },
): OfflineAudioQueueItem[] {
  return manifest.chunks.map((chunk, idx) => ({
    index: chunk.index,
    filePath: chunk.status === 'done' && chunk.filePath ? chunk.filePath : '',
    subtitle: formatOfflineChunkLabel(chunk, manifest.totalChunks),
    durationMs: chunk.durationMs > 0 ? chunk.durationMs : 0,
    pauseAfterMs: resolveOfflineChunkPauseMs(chunk, manifest.chunks[idx + 1], options),
  }));
}

export function computeChunkSyncPosition(
  chunk: Pick<AudioBookChunkEntry, 'charStart' | 'charEnd' | 'durationMs'>,
  currentTimeSec: number,
  durationSec?: number,
): { fraction: number; charOffset: number; effectiveDurationSec: number } {
  const fallbackDurSec = chunk.durationMs > 0 ? chunk.durationMs / 1000 : 0;
  const effectiveDurationSec =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : fallbackDurSec;
  const safeTime = Number.isFinite(currentTimeSec) && currentTimeSec > 0 ? currentTimeSec : 0;
  const fraction =
    effectiveDurationSec > 0
      ? Math.min(0.98, Math.max(0, safeTime / effectiveDurationSec))
      : 0;
  const charOffset = Math.round(chunk.charStart + (chunk.charEnd - chunk.charStart) * fraction);
  return { fraction, charOffset, effectiveDurationSec };
}

export type OfflineQueueResumeResolution =
  | { type: 'ignore' }
  | { type: 'finished' }
  | { type: 'stopped' }
  | { type: 'need-chunk'; chunkIndex: number }
  | {
      type: 'sync';
      chunkIndex: number;
      playbackId: string;
      status: 'playing' | 'paused';
      currentTime: number;
      duration: number;
      subtitle: string;
      fraction: number;
      charOffset: number;
    };

export function resolveOfflineQueueResumeState(
  snapshot: BackgroundReaderPlaybackState | null | undefined,
  activeQueueSessionId: string | null | undefined,
  manifest: AudioBookManifest | null | undefined,
): OfflineQueueResumeResolution {
  if (!snapshot || !activeQueueSessionId) {
    return { type: 'ignore' };
  }

  const sameSession = snapshot.queueSessionId === activeQueueSessionId;
  const clearedIdleSession = snapshot.state === 'idle' && snapshot.queueSessionId === '';

  if (snapshot.queueFinished && (sameSession || clearedIdleSession)) {
    return { type: 'finished' };
  }

  if (snapshot.stoppedByUser && (sameSession || clearedIdleSession)) {
    return { type: 'stopped' };
  }

  if (!sameSession || !manifest) {
    return { type: 'ignore' };
  }

  const chunkIndex = snapshot.chunkIndex;
  const chunk = chunkIndex >= 0 ? manifest.chunks[chunkIndex] : undefined;
  if (!chunk) {
    return { type: 'ignore' };
  }

  if (snapshot.state === 'loading' && (chunk.status !== 'done' || !chunk.filePath)) {
    return { type: 'need-chunk', chunkIndex };
  }

  if (snapshot.state !== 'playing' && snapshot.state !== 'paused' && snapshot.state !== 'loading') {
    return { type: 'ignore' };
  }

  const { fraction, charOffset, effectiveDurationSec } = computeChunkSyncPosition(
    chunk,
    snapshot.currentTime,
    snapshot.duration,
  );

  return {
    type: 'sync',
    chunkIndex,
    playbackId: snapshot.playbackId,
    status: snapshot.state === 'paused' ? 'paused' : 'playing',
    currentTime: effectiveDurationSec > 0
      ? Math.min(effectiveDurationSec, Math.max(0, snapshot.currentTime))
      : Math.max(0, snapshot.currentTime),
    duration: effectiveDurationSec,
    subtitle: formatOfflineChunkLabel(chunk, manifest.totalChunks),
    fraction,
    charOffset,
  };
}

function isValidResumeCandidate(
  candidate: ReaderAudioResumePosition | null | undefined,
): candidate is ReaderAudioResumePosition {
  return Boolean(
    candidate &&
    Number.isFinite(candidate.chunkIndex) &&
    candidate.chunkIndex >= 0 &&
    Number.isFinite(candidate.timeSec) &&
    candidate.timeSec >= 0 &&
    (candidate.timeSec > 0.5 || candidate.chunkIndex > 0),
  );
}

export function selectLatestAudioResumePosition(params: {
  indexedDbAudio?: ReaderAudioResumePosition | null;
  nativePosition?: PersistedOfflineAudioPosition | null;
  isCompleted?: boolean;
  completedAt?: number;
}): {
  resume: ReaderAudioResumePosition | null;
  source: 'native' | 'indexeddb' | 'none';
} {
  const { indexedDbAudio, nativePosition, isCompleted, completedAt } = params;

  const idbValid = isValidResumeCandidate(indexedDbAudio) ? indexedDbAudio : null;
  const idbUpdatedAt =
    idbValid && Number.isFinite(idbValid.updatedAt) ? Math.max(0, idbValid.updatedAt) : 0;

  const nativeCompleted = Boolean(nativePosition?.exists && nativePosition.completed);
  const nativeUpdatedAt =
    nativePosition?.exists && typeof nativePosition.updatedAt === 'number' && Number.isFinite(nativePosition.updatedAt)
      ? Math.max(0, nativePosition.updatedAt)
      : 0;

  const nativeCandidate: ReaderAudioResumePosition | null =
    nativePosition?.exists &&
    !nativeCompleted &&
    typeof nativePosition.chunkIndex === 'number' &&
    typeof nativePosition.timeSec === 'number'
      ? {
          chunkIndex: Math.floor(nativePosition.chunkIndex),
          timeSec: nativePosition.timeSec,
          ...(typeof nativePosition.durationSec === 'number' &&
          Number.isFinite(nativePosition.durationSec) &&
          nativePosition.durationSec > 0
            ? { durationSec: nativePosition.durationSec }
            : {}),
          updatedAt: nativeUpdatedAt,
        }
      : null;
  const nativeValid = isValidResumeCandidate(nativeCandidate) ? nativeCandidate : null;

  const completionBoundary = Math.max(
    isCompleted && typeof completedAt === 'number' && Number.isFinite(completedAt) ? completedAt : 0,
    nativeCompleted ? nativeUpdatedAt : 0,
  );

  const usableNative =
    nativeValid && (completionBoundary === 0 || nativeUpdatedAt > completionBoundary)
      ? nativeValid
      : null;
  const usableIdb =
    idbValid && (completionBoundary === 0 || idbUpdatedAt > completionBoundary)
      ? idbValid
      : null;

  if (usableNative && (!usableIdb || nativeUpdatedAt > idbUpdatedAt)) {
    return { resume: usableNative, source: 'native' };
  }
  if (usableIdb) {
    return { resume: usableIdb, source: 'indexeddb' };
  }
  return { resume: null, source: 'none' };
}
