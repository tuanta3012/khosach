import type {
  BackgroundReaderPlaybackState,
  OfflineAudioQueueItem,
} from '@khosach/ebook-folder-picker';
import type { AudioBookChunkEntry, AudioBookManifest } from './audioBookService';

export function formatOfflineChunkLabel(
  chunk: Pick<AudioBookChunkEntry, 'index' | 'chapterTitle'>,
  totalChunks: number,
): string {
  const safeTotal = Math.max(1, totalChunks);
  return `Đoạn ${chunk.index + 1}/${safeTotal}${chunk.chapterTitle ? ` · ${chunk.chapterTitle}` : ''}`;
}

export function buildOfflineQueueItems(manifest: AudioBookManifest): OfflineAudioQueueItem[] {
  return manifest.chunks.map((chunk) => ({
    index: chunk.index,
    filePath: chunk.status === 'done' && chunk.filePath ? chunk.filePath : '',
    subtitle: formatOfflineChunkLabel(chunk, manifest.totalChunks),
    durationMs: chunk.durationMs > 0 ? chunk.durationMs : 0,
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
