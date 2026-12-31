import type {
  BackgroundReaderPlaybackState,
  OfflineAudioPositionEntry,
  OfflineAudioQueueItem,
  PersistedOfflineAudioPosition,
} from '@khosach/ebook-folder-picker';
import type { EbookRecord } from '../types';
import type { ReaderAudioResumePosition } from '../utils/readerProgressStorage';
import { sanitizeAudioBookFolderName } from './audioBookStorage';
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

export function estimateAudioBookProgressFromChunk(
  manifest: Pick<AudioBookManifest, 'chunks' | 'totalChunks'> | null | undefined,
  chunkIndex: number,
  timeSec: number,
  durationSec?: number,
  completed?: boolean,
): number | null {
  if (completed) {
    return 1;
  }
  if (!manifest || !Array.isArray(manifest.chunks) || manifest.chunks.length === 0) {
    return null;
  }
  const safeIdx = Math.max(0, Math.min(manifest.chunks.length - 1, Math.floor(chunkIndex)));
  const weights = manifest.chunks.map((chunk) => {
    const charLen =
      Number.isFinite(chunk.charEnd) && Number.isFinite(chunk.charStart)
        ? Math.max(0, chunk.charEnd - chunk.charStart)
        : 0;
    if (charLen > 0) return charLen;
    if (Number.isFinite(chunk.durationMs) && chunk.durationMs > 0) return chunk.durationMs;
    return 1;
  });
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (totalWeight <= 0) {
    const safeTotal = Math.max(1, manifest.totalChunks || manifest.chunks.length);
    return Math.min(1, Math.max(0, safeIdx / safeTotal));
  }
  let completedWeight = 0;
  for (let i = 0; i < safeIdx; i += 1) {
    completedWeight += weights[i] ?? 0;
  }
  const currentChunk = manifest.chunks[safeIdx];
  const { fraction } = computeChunkSyncPosition(currentChunk, timeSec, durationSec);
  completedWeight += (weights[safeIdx] ?? 0) * fraction;
  const ratio = Math.min(1, Math.max(0, completedWeight / totalWeight));
  return Number(ratio.toFixed(4));
}

export interface StartupOfflinePositionInput {
  chunkIndex: number;
  timeSec: number;
  durationSec?: number;
  completed?: boolean;
  updatedAt: number;
}

export interface StartupReconciledBookProgressPatch {
  lastProgress?: number;
  lastReaderUpdatedAt: number;
  lastAudioPosition?: ReaderAudioResumePosition;
  isCompleted?: boolean;
  completedAt?: number;
}

export function selectStartupReconciledOfflinePosition(params: {
  nativePosition: StartupOfflinePositionInput;
  existingReaderUpdatedAt?: number;
  existingAudioUpdatedAt?: number;
  existingProgress?: number;
  existingCompletedAt?: number;
  isExistingCompleted?: boolean;
  manifest?: Pick<AudioBookManifest, 'chunks' | 'totalChunks'> | null;
}): StartupReconciledBookProgressPatch | null {
  const {
    nativePosition,
    existingReaderUpdatedAt = 0,
    existingAudioUpdatedAt = 0,
    existingProgress = 0,
    existingCompletedAt = 0,
    isExistingCompleted = false,
    manifest,
  } = params;

  const nativeUpdatedAt =
    Number.isFinite(nativePosition.updatedAt) && nativePosition.updatedAt > 0
      ? Math.floor(nativePosition.updatedAt)
      : 0;
  if (nativeUpdatedAt <= 0) {
    return null;
  }

  const completed = Boolean(nativePosition.completed);
  if (
    !completed &&
    (!Number.isFinite(nativePosition.chunkIndex) ||
      nativePosition.chunkIndex < 0 ||
      !Number.isFinite(nativePosition.timeSec) ||
      nativePosition.timeSec < 0 ||
      (nativePosition.chunkIndex === 0 && nativePosition.timeSec <= 0.5))
  ) {
    return null;
  }

  if (isExistingCompleted && existingCompletedAt >= nativeUpdatedAt) {
    return null;
  }

  // Keep reconciled lastReaderUpdatedAt strictly < nativeUpdatedAt for in-progress books
  // so ReaderView still recognizes nativePosition as unresolved for exact CFI navigation on next open.
  const targetUpdatedAt = completed ? nativeUpdatedAt : Math.max(1, nativeUpdatedAt - 1);
  if (targetUpdatedAt <= existingReaderUpdatedAt && targetUpdatedAt <= existingAudioUpdatedAt) {
    return null;
  }

  const estimatedProgress = estimateAudioBookProgressFromChunk(
    manifest,
    nativePosition.chunkIndex,
    nativePosition.timeSec,
    nativePosition.durationSec,
    completed,
  );

  if (completed) {
    return {
      lastProgress: 1,
      lastReaderUpdatedAt: nativeUpdatedAt,
      isCompleted: true,
      completedAt: nativeUpdatedAt,
    };
  }

  const safeChunkIndex = Math.max(0, Math.floor(nativePosition.chunkIndex));
  const safeTimeSec = Math.max(0, nativePosition.timeSec);
  const lastAudioPosition: ReaderAudioResumePosition = {
    chunkIndex: safeChunkIndex,
    timeSec: safeTimeSec,
    ...(typeof nativePosition.durationSec === 'number' &&
    Number.isFinite(nativePosition.durationSec) &&
    nativePosition.durationSec > 0
      ? { durationSec: nativePosition.durationSec }
      : {}),
    updatedAt: targetUpdatedAt,
  };

  return {
    ...(estimatedProgress !== null
      ? { lastProgress: estimatedProgress }
      : Number.isFinite(existingProgress)
        ? { lastProgress: existingProgress }
        : {}),
    lastReaderUpdatedAt: targetUpdatedAt,
    lastAudioPosition,
  };
}

export interface ReconcileLibraryOfflinePositionsParams {
  books: EbookRecord[];
  folderUri?: string;
  positions: OfflineAudioPositionEntry[];
  readCachedManifest?: (folderUri: string | undefined, bookDir: string) => AudioBookManifest | null;
  readAlias?: (folderUri: string | undefined, expectedBookDir: string) => string | null;
  currentReaderBookId?: string | null;
}

export interface ReconciledLibraryResult {
  patches: Map<string, Partial<EbookRecord>>;
  progressUpdates: Array<{
    book: EbookRecord;
    patch: StartupReconciledBookProgressPatch;
  }>;
}

export function reconcileLibraryOfflinePositions(
  params: ReconcileLibraryOfflinePositionsParams,
): ReconciledLibraryResult {
  const {
    books,
    folderUri,
    positions,
    readCachedManifest,
    readAlias,
    currentReaderBookId,
  } = params;

  const patches = new Map<string, Partial<EbookRecord>>();
  const progressUpdates: Array<{
    book: EbookRecord;
    patch: StartupReconciledBookProgressPatch;
  }> = [];

  if (!positions || positions.length === 0 || !books || books.length === 0) {
    return { patches, progressUpdates };
  }

  const positionsByDir = new Map<string, OfflineAudioPositionEntry>();
  for (const pos of positions) {
    if (!pos || !pos.bookDir) continue;
    if (folderUri && pos.folderUri && pos.folderUri !== folderUri) {
      continue;
    }
    const key = pos.bookDir.toLowerCase().trim();
    const existing = positionsByDir.get(key);
    if (!existing || (pos.updatedAt || 0) > (existing.updatedAt || 0)) {
      positionsByDir.set(key, pos);
    }
  }

  if (positionsByDir.size === 0) {
    return { patches, progressUpdates };
  }

  for (const book of books) {
    if (currentReaderBookId && (book.id === currentReaderBookId || book.filePath === currentReaderBookId)) {
      continue;
    }
    const defaultBookDir = sanitizeAudioBookFolderName(book.title, book.id);
    const fallbackPathBookDir = sanitizeAudioBookFolderName(book.title, book.filePath);
    const aliasedDir = readAlias ? readAlias(folderUri, defaultBookDir) : null;

    const candidateKeys = [
      defaultBookDir.toLowerCase().trim(),
      fallbackPathBookDir.toLowerCase().trim(),
      ...(aliasedDir ? [aliasedDir.toLowerCase().trim()] : []),
    ];

    let matchedPos: OfflineAudioPositionEntry | null = null;
    let matchedManifest: AudioBookManifest | null = null;

    for (const key of candidateKeys) {
      const found = positionsByDir.get(key);
      if (found) {
        if (!matchedPos || (found.updatedAt || 0) > (matchedPos.updatedAt || 0)) {
          matchedPos = found;
        }
      }
    }

    if (!matchedPos && readCachedManifest) {
      for (const pos of positionsByDir.values()) {
        const cached = readCachedManifest(pos.folderUri || folderUri, pos.bookDir);
        if (
          cached &&
          (cached.bookId === book.id ||
            (cached.sourceFilePath &&
              cached.sourceFilePath.toLowerCase() === book.filePath.toLowerCase()))
        ) {
          if (!matchedPos || (pos.updatedAt || 0) > (matchedPos.updatedAt || 0)) {
            matchedPos = pos;
            matchedManifest = cached;
          }
        }
      }
    }

    if (!matchedPos) continue;

    const manifest = matchedManifest || (readCachedManifest ? readCachedManifest(folderUri, matchedPos.bookDir) : null);
    const patch = selectStartupReconciledOfflinePosition({
      nativePosition: matchedPos,
      existingReaderUpdatedAt: book.lastReaderUpdatedAt,
      existingAudioUpdatedAt: book.lastAudioTimeSec !== undefined ? book.lastReaderUpdatedAt : undefined,
      existingProgress: book.lastProgress,
      existingCompletedAt: book.completedAt,
      isExistingCompleted: book.isCompleted,
      manifest,
    });

    if (!patch) continue;

    const ebookPatch: Partial<EbookRecord> = {
      ...(patch.lastProgress !== undefined ? { lastProgress: patch.lastProgress } : {}),
      lastReaderUpdatedAt: patch.lastReaderUpdatedAt,
      ...(patch.lastAudioPosition ? {
        lastAudioChunkIndex: patch.lastAudioPosition.chunkIndex,
        lastAudioTimeSec: patch.lastAudioPosition.timeSec,
        ...(patch.lastAudioPosition.durationSec !== undefined
          ? { lastAudioDurationSec: patch.lastAudioPosition.durationSec }
          : {}),
      } : {}),
      ...(patch.isCompleted ? {
        isCompleted: true,
        completedAt: patch.completedAt,
      } : {}),
    };

    patches.set(book.id, ebookPatch);
    progressUpdates.push({ book, patch });
  }

  return { patches, progressUpdates };
}


