export type AmbientMusicSource = 'synth' | 'local_folder';

export const SUPPORTED_LOCAL_AUDIO_EXTENSIONS = [
  'mp3',
  'm4a',
  'wav',
  'aac',
  'flac',
  'ogg',
  'opus',
  'wma',
  'webm',
  'm4b',
  '3gp',
  'amr',
] as const;

const SUPPORTED_AUDIO_EXTENSION_SET = new Set<string>(SUPPORTED_LOCAL_AUDIO_EXTENSIONS);

export const LOCAL_AUDIO_ACCEPT_ATTR =
  'audio/*,.mp3,.m4a,.wav,.aac,.flac,.ogg,.opus,.wma,.webm,.m4b,.3gp,.amr';

export function getAudioFileExtension(fileName: string): string {
  const clean = (fileName || '').trim().toLowerCase();
  const lastDot = clean.lastIndexOf('.');
  if (lastDot < 0 || lastDot >= clean.length - 1) return '';
  return clean.slice(lastDot + 1);
}

export function isSupportedLocalAudioFileName(fileName: string, mimeType?: string): boolean {
  const base = (fileName || '').trim();
  if (!base || base.startsWith('.')) return false;
  const ext = getAudioFileExtension(base);
  if (ext && SUPPORTED_AUDIO_EXTENSION_SET.has(ext)) {
    return true;
  }
  const normalizedMime = (mimeType || '').trim().toLowerCase();
  if (normalizedMime.startsWith('audio/')) {
    return true;
  }
  return false;
}

export function filterSupportedLocalAudioFiles<T extends { name: string; type?: string }>(
  files: readonly T[],
): T[] {
  return files.filter((file) => isSupportedLocalAudioFileName(file.name, file.type));
}

export function extractFolderNameFromWebFiles(
  files: readonly { webkitRelativePath?: string }[],
  fallback = 'Thư mục nhạc',
): string {
  for (const file of files) {
    const rel = (file.webkitRelativePath || '').trim().replace(/\\/g, '/');
    if (!rel) continue;
    const slashIdx = rel.indexOf('/');
    if (slashIdx > 0) {
      const top = rel.slice(0, slashIdx).trim();
      if (top) return top;
    }
  }
  return fallback;
}

export function formatLocalMusicFolderLabel(folderName?: string, trackCount?: number): string {
  const cleanName = (folderName || '').trim();
  if (!cleanName) return 'Chưa chọn thư mục nhạc';
  if (typeof trackCount === 'number' && Number.isFinite(trackCount) && trackCount >= 0) {
    return `${cleanName} (${Math.floor(trackCount)} bài)`;
  }
  return cleanName;
}

export function normalizeAmbientMusicSource(raw: unknown): AmbientMusicSource {
  return raw === 'local_folder' ? 'local_folder' : 'synth';
}

export function createShuffledIndices(
  length: number,
  rng: () => number = Math.random,
  avoidFirstIndex?: number,
): number[] {
  const count = Math.max(0, Math.floor(length));
  if (count === 0) return [];
  const indices = Array.from({ length: count }, (_, idx) => idx);
  for (let i = count - 1; i > 0; i -= 1) {
    const rand = Math.min(0.999999, Math.max(0, rng()));
    const j = Math.floor(rand * (i + 1));
    const tmp = indices[i];
    indices[i] = indices[j];
    indices[j] = tmp;
  }
  if (
    count >= 2 &&
    typeof avoidFirstIndex === 'number' &&
    indices[0] === avoidFirstIndex
  ) {
    const swapIdx = 1 + Math.floor(Math.min(0.999999, Math.max(0, rng())) * (count - 1));
    const tmp = indices[0];
    indices[0] = indices[swapIdx];
    indices[swapIdx] = tmp;
  }
  return indices;
}

export interface LocalTrackQueue {
  readonly length: number;
  currentIndex: () => number;
  next: () => number;
  reset: (count: number) => number;
}

export function createLocalTrackQueue(
  initialCount: number,
  rng: () => number = Math.random,
): LocalTrackQueue {
  let order = createShuffledIndices(initialCount, rng);
  let pos = 0;

  return {
    get length() {
      return order.length;
    },
    currentIndex() {
      if (order.length === 0) return -1;
      return order[pos] ?? 0;
    },
    next() {
      if (order.length === 0) return -1;
      const previous = order[pos];
      if (pos + 1 < order.length) {
        pos += 1;
        return order[pos] ?? 0;
      }
      order = createShuffledIndices(order.length, rng, previous);
      pos = 0;
      return order[0] ?? 0;
    },
    reset(count: number) {
      order = createShuffledIndices(count, rng);
      pos = 0;
      return order.length === 0 ? -1 : (order[0] ?? 0);
    },
  };
}

export function resolveEffectiveAmbientMusicSource(params: {
  source?: AmbientMusicSource;
  isNative: boolean;
  localFolderUri?: string;
  localFileCount?: number;
}): AmbientMusicSource {
  if (params.source !== 'local_folder') {
    return 'synth';
  }
  if (params.isNative) {
    return (params.localFolderUri || '').trim().length > 0 ? 'local_folder' : 'synth';
  }
  return (params.localFileCount || 0) > 0 ? 'local_folder' : 'synth';
}

export const DEFAULT_AMBIENT_VOLUME_PERCENT = 100;
export const MIN_AMBIENT_VOLUME_PERCENT = 10;
export const MAX_AMBIENT_VOLUME_PERCENT = 250;

export function normalizeAmbientVolumePercent(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_AMBIENT_VOLUME_PERCENT;
  }
  const rounded = Math.round(raw);
  return Math.min(MAX_AMBIENT_VOLUME_PERCENT, Math.max(MIN_AMBIENT_VOLUME_PERCENT, rounded));
}

export function stepAmbientVolume(
  current: number,
  target: number,
  maxDelta: number,
): number {
  const safeCurrent = Number.isFinite(current) ? Math.min(1, Math.max(0, current)) : 0;
  const safeTarget = Number.isFinite(target) ? Math.min(1, Math.max(0, target)) : 0;
  const safeDelta = Math.max(0.0001, Math.abs(maxDelta));
  const diff = safeTarget - safeCurrent;
  if (Math.abs(diff) <= safeDelta) {
    return safeTarget;
  }
  return safeCurrent + (diff > 0 ? safeDelta : -safeDelta);
}
