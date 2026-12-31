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

export function secureRandomFloat(): number {
  const cryptoObj = typeof globalThis !== 'undefined'
    ? (globalThis as { crypto?: { getRandomValues?: (arr: Uint32Array) => Uint32Array } }).crypto
    : undefined;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    cryptoObj.getRandomValues(buf);
    return buf[0] / 4294967296;
  }
  return Math.random();
}

export function fisherYatesShuffleInPlace<T>(
  items: T[],
  rng: () => number = secureRandomFloat,
): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const raw = rng();
    const clamped = Number.isFinite(raw) ? Math.min(0.999999999, Math.max(0, raw)) : 0;
    const j = Math.floor(clamped * (i + 1));
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
  return items;
}

export function computeRecentAvoidCount(totalTracks: number): number {
  const count = Math.max(0, Math.floor(totalTracks));
  if (count <= 1) return 0;
  if (count === 2) return 1;
  return Math.min(Math.max(1, Math.floor(count / 3)), 25);
}

export function buildDeepShuffleOrder(
  trackKeys: readonly string[],
  recentKeys: readonly string[] = [],
  rng: () => number = secureRandomFloat,
): string[] {
  const uniqueKeys: string[] = [];
  const validSet = new Set<string>();
  for (const rawKey of trackKeys) {
    const key = typeof rawKey === 'string' ? rawKey : '';
    if (!key || validSet.has(key)) continue;
    validSet.add(key);
    uniqueKeys.push(key);
  }

  const count = uniqueKeys.length;
  if (count === 0) return [];
  if (count === 1) return [...uniqueKeys];

  const cleanRecent: string[] = [];
  for (const rawKey of recentKeys) {
    if (typeof rawKey === 'string' && validSet.has(rawKey)) {
      cleanRecent.push(rawKey);
    }
  }
  const lastPlayedKey = cleanRecent.length > 0 ? cleanRecent[cleanRecent.length - 1] : undefined;

  if (count === 2) {
    if (lastPlayedKey) {
      return uniqueKeys[0] === lastPlayedKey
        ? [uniqueKeys[1], uniqueKeys[0]]
        : [uniqueKeys[0], uniqueKeys[1]];
    }
    return fisherYatesShuffleInPlace([...uniqueKeys], rng);
  }

  const avoidLimit = computeRecentAvoidCount(count);
  const avoidSet = new Set<string>();
  for (let i = cleanRecent.length - 1; i >= 0 && avoidSet.size < avoidLimit; i -= 1) {
    avoidSet.add(cleanRecent[i]);
  }

  const freshKeys: string[] = [];
  const cooldownKeys: string[] = [];
  for (const key of uniqueKeys) {
    if (avoidSet.has(key)) {
      cooldownKeys.push(key);
    } else {
      freshKeys.push(key);
    }
  }

  if (freshKeys.length === 0) {
    const fallback = fisherYatesShuffleInPlace([...uniqueKeys], rng);
    if (lastPlayedKey && fallback[0] === lastPlayedKey) {
      const swapIdx = 1 + Math.floor(Math.min(0.999999999, Math.max(0, rng())) * (count - 1));
      const tmp = fallback[0];
      fallback[0] = fallback[swapIdx];
      fallback[swapIdx] = tmp;
    }
    return fallback;
  }

  fisherYatesShuffleInPlace(freshKeys, rng);
  const frontSafeCount = Math.min(freshKeys.length, Math.max(avoidLimit, Math.ceil(count * 0.5)));
  const front = freshKeys.slice(0, frontSafeCount);
  const backPool = [...freshKeys.slice(frontSafeCount), ...cooldownKeys];
  fisherYatesShuffleInPlace(backPool, rng);

  const result = [...front, ...backPool];
  if (lastPlayedKey && result[0] === lastPlayedKey && result.length >= 2) {
    const swapIdx = 1 + Math.floor(Math.min(0.999999999, Math.max(0, rng())) * (result.length - 1));
    const tmp = result[0];
    result[0] = result[swapIdx];
    result[swapIdx] = tmp;
  }
  return result;
}

export function createShuffledIndices(
  length: number,
  rng: () => number = secureRandomFloat,
  avoidFirstIndex?: number,
): number[] {
  const count = Math.max(0, Math.floor(length));
  if (count === 0) return [];
  const indices = Array.from({ length: count }, (_, idx) => idx);
  fisherYatesShuffleInPlace(indices, rng);
  if (
    count >= 2 &&
    typeof avoidFirstIndex === 'number' &&
    indices[0] === avoidFirstIndex
  ) {
    const swapIdx = 1 + Math.floor(Math.min(0.999999999, Math.max(0, rng())) * (count - 1));
    const tmp = indices[0];
    indices[0] = indices[swapIdx];
    indices[swapIdx] = tmp;
  }
  return indices;
}

export interface PersistentShuffleState {
  remainingKeys: string[];
  recentKeys: string[];
  lastPlayedKey?: string;
  updatedAt?: number;
}

const MAX_RECENT_HISTORY_PERSISTED = 100;
const MAX_PERSISTED_FOLDERS = 6;
const LOCAL_AMBIENT_SHUFFLE_STORAGE_KEY = 'khosach_local_ambient_shuffle_v1';

export function appendRecentTrackHistory(
  recentKeys: readonly string[],
  playedKey: string,
  maxLength = MAX_RECENT_HISTORY_PERSISTED,
): string[] {
  if (!playedKey) return [...recentKeys];
  const filtered = recentKeys.filter((k) => k && k !== playedKey);
  filtered.push(playedKey);
  if (filtered.length > maxLength) {
    return filtered.slice(filtered.length - maxLength);
  }
  return filtered;
}

export function reconcilePersistentShuffleState(params: {
  trackKeys: readonly string[];
  savedState?: Partial<PersistentShuffleState> | null;
  rng?: () => number;
}): PersistentShuffleState {
  const rng = params.rng || secureRandomFloat;
  const uniqueTracks: string[] = [];
  const validSet = new Set<string>();
  for (const key of params.trackKeys) {
    if (key && !validSet.has(key)) {
      validSet.add(key);
      uniqueTracks.push(key);
    }
  }
  if (uniqueTracks.length === 0) {
    return { remainingKeys: [], recentKeys: [] };
  }

  const saved = params.savedState || {};
  const recentKeys: string[] = [];
  const recentSeen = new Set<string>();
  for (const rawKey of Array.isArray(saved.recentKeys) ? saved.recentKeys : []) {
    if (typeof rawKey === 'string' && validSet.has(rawKey) && !recentSeen.has(rawKey)) {
      recentSeen.add(rawKey);
      recentKeys.push(rawKey);
    }
  }
  if (recentKeys.length > MAX_RECENT_HISTORY_PERSISTED) {
    recentKeys.splice(0, recentKeys.length - MAX_RECENT_HISTORY_PERSISTED);
  }

  const lastPlayedKey =
    typeof saved.lastPlayedKey === 'string' && validSet.has(saved.lastPlayedKey)
      ? saved.lastPlayedKey
      : recentKeys[recentKeys.length - 1];
  if (lastPlayedKey && recentKeys[recentKeys.length - 1] !== lastPlayedKey) {
    const updated = appendRecentTrackHistory(recentKeys, lastPlayedKey);
    recentKeys.splice(0, recentKeys.length, ...updated);
  }

  const remainingKeys: string[] = [];
  const remainingSet = new Set<string>();
  for (const rawKey of Array.isArray(saved.remainingKeys) ? saved.remainingKeys : []) {
    if (typeof rawKey === 'string' && validSet.has(rawKey) && !remainingSet.has(rawKey)) {
      remainingSet.add(rawKey);
      remainingKeys.push(rawKey);
    }
  }

  if (remainingKeys.length > 0) {
    // Mix newly added files into random slots of the remaining queue
    const newTracks = uniqueTracks.filter((key) => !remainingSet.has(key) && !recentSeen.has(key));
    fisherYatesShuffleInPlace(newTracks, rng);
    for (const newKey of newTracks) {
      const insertAt = Math.floor(
        Math.min(0.999999999, Math.max(0, rng())) * (remainingKeys.length + 1),
      );
      remainingKeys.splice(insertAt, 0, newKey);
    }

    if (lastPlayedKey && remainingKeys.length >= 2 && remainingKeys[0] === lastPlayedKey) {
      const swapIdx =
        1 + Math.floor(Math.min(0.999999999, Math.max(0, rng())) * (remainingKeys.length - 1));
      const tmp = remainingKeys[0];
      remainingKeys[0] = remainingKeys[swapIdx];
      remainingKeys[swapIdx] = tmp;
    }

    return {
      remainingKeys,
      recentKeys,
      ...(lastPlayedKey ? { lastPlayedKey } : {}),
    };
  }

  const nextDeck = buildDeepShuffleOrder(uniqueTracks, recentKeys, rng);
  return {
    remainingKeys: nextDeck,
    recentKeys,
    ...(lastPlayedKey ? { lastPlayedKey } : {}),
  };
}

export function buildWebLocalFileKey(file: {
  name: string;
  size: number;
  lastModified: number;
  webkitRelativePath?: string;
}): string {
  const rel = (file.webkitRelativePath || '').trim() || file.name;
  return `${rel}|${file.size}|${file.lastModified}`;
}

export function computeWebFolderSignature(trackKeys: readonly string[]): string {
  const sorted = [...trackKeys].sort();
  let h = 2166136261;
  const joined = `${sorted.length}:${sorted.slice(0, 60).join('|')}`;
  for (let i = 0; i < joined.length; i += 1) {
    h ^= joined.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `web_${sorted.length}_${(h >>> 0).toString(16)}`;
}

export interface LocalTrackQueueStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function getDefaultTrackQueueStorage(): LocalTrackQueueStorage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {}
  return null;
}

function readPersistedFolderState(
  folderSignature: string,
  storage: LocalTrackQueueStorage | null,
): PersistentShuffleState | null {
  if (!storage || !folderSignature) return null;
  try {
    const raw = storage.getItem(LOCAL_AMBIENT_SHUFFLE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, PersistentShuffleState>;
    const entry = parsed?.[folderSignature];
    if (!entry || typeof entry !== 'object') return null;
    return entry;
  } catch {
    return null;
  }
}

function writePersistedFolderState(
  folderSignature: string,
  state: PersistentShuffleState,
  storage: LocalTrackQueueStorage | null,
): void {
  if (!storage || !folderSignature) return;
  try {
    const raw = storage.getItem(LOCAL_AMBIENT_SHUFFLE_STORAGE_KEY);
    const map: Record<string, PersistentShuffleState> =
      raw ? (JSON.parse(raw) as Record<string, PersistentShuffleState>) : {};
    const safeMap: Record<string, PersistentShuffleState> =
      map && typeof map === 'object' ? { ...map } : {};
    safeMap[folderSignature] = {
      remainingKeys: state.remainingKeys,
      recentKeys: state.recentKeys,
      ...(state.lastPlayedKey ? { lastPlayedKey: state.lastPlayedKey } : {}),
      updatedAt: Date.now(),
    };
    const keys = Object.keys(safeMap);
    if (keys.length > MAX_PERSISTED_FOLDERS) {
      keys.sort((a, b) => (safeMap[a]?.updatedAt || 0) - (safeMap[b]?.updatedAt || 0));
      for (let i = 0; i < keys.length - MAX_PERSISTED_FOLDERS; i += 1) {
        delete safeMap[keys[i]];
      }
    }
    storage.setItem(LOCAL_AMBIENT_SHUFFLE_STORAGE_KEY, JSON.stringify(safeMap));
  } catch {}
}

export interface LocalTrackQueue {
  readonly length: number;
  currentIndex: () => number;
  peekHeadIndex: () => number;
  markCurrentPlayed: () => void;
  advanceAfterError: () => number;
  next: () => number;
  reset: (count: number) => number;
}

export function createPersistentLocalTrackQueue(params: {
  trackKeys: readonly string[];
  folderSignature?: string;
  storage?: LocalTrackQueueStorage | null;
  rng?: () => number;
}): LocalTrackQueue {
  const rng = params.rng || secureRandomFloat;
  const storage = params.storage === undefined ? getDefaultTrackQueueStorage() : params.storage;
  const trackKeys = [...params.trackKeys];
  const indexByKey = new Map<string, number>();
  trackKeys.forEach((key, idx) => {
    if (key && !indexByKey.has(key)) {
      indexByKey.set(key, idx);
    }
  });
  const folderSignature = params.folderSignature || computeWebFolderSignature(trackKeys);

  const initial = reconcilePersistentShuffleState({
    trackKeys,
    savedState: readPersistedFolderState(folderSignature, storage),
    rng,
  });

  let remainingKeys = [...initial.remainingKeys];
  let recentKeys = [...initial.recentKeys];
  let lastPlayedKey = initial.lastPlayedKey;
  let activeKey: string | undefined = remainingKeys[0];
  let activeCommitted = false;

  const persist = () => {
    writePersistedFolderState(
      folderSignature,
      {
        remainingKeys,
        recentKeys,
        ...(lastPlayedKey ? { lastPlayedKey } : {}),
      },
      storage,
    );
  };

  const ensureQueuePopulated = () => {
    if (remainingKeys.length > 0 || trackKeys.length === 0) return;
    remainingKeys = buildDeepShuffleOrder(trackKeys, recentKeys, rng);
  };

  const commitHead = (recordRecent: boolean) => {
    if (trackKeys.length === 0) return;
    const headKey = activeKey || remainingKeys[0];
    if (remainingKeys[0] && (!activeKey || remainingKeys[0] === activeKey)) {
      remainingKeys.shift();
    } else if (headKey) {
      const idx = remainingKeys.indexOf(headKey);
      if (idx >= 0) remainingKeys.splice(idx, 1);
    }
    if (recordRecent && headKey) {
      recentKeys = appendRecentTrackHistory(recentKeys, headKey);
      lastPlayedKey = headKey;
    }
    activeCommitted = true;
    ensureQueuePopulated();
    persist();
  };

  persist();

  return {
    get length() {
      return trackKeys.length;
    },
    peekHeadIndex() {
      ensureQueuePopulated();
      const headKey = remainingKeys[0];
      if (!headKey) return -1;
      activeKey = headKey;
      activeCommitted = false;
      return indexByKey.get(headKey) ?? 0;
    },
    currentIndex() {
      if (trackKeys.length === 0) return -1;
      if (activeKey && indexByKey.has(activeKey)) {
        return indexByKey.get(activeKey) ?? 0;
      }
      ensureQueuePopulated();
      const headKey = remainingKeys[0];
      if (!headKey) return -1;
      activeKey = headKey;
      return indexByKey.get(headKey) ?? 0;
    },
    markCurrentPlayed() {
      if (activeCommitted || trackKeys.length === 0) return;
      commitHead(true);
    },
    advanceAfterError() {
      if (trackKeys.length === 0) return -1;
      if (!activeCommitted) {
        commitHead(false);
      }
      ensureQueuePopulated();
      activeKey = remainingKeys[0];
      activeCommitted = false;
      return activeKey ? (indexByKey.get(activeKey) ?? 0) : -1;
    },
    next() {
      if (trackKeys.length === 0) return -1;
      if (!activeCommitted) {
        commitHead(true);
      }
      ensureQueuePopulated();
      activeKey = remainingKeys[0];
      activeCommitted = false;
      return activeKey ? (indexByKey.get(activeKey) ?? 0) : -1;
    },
    reset(count: number) {
      const safeCount = Math.max(0, Math.floor(count));
      if (safeCount === 0) {
        remainingKeys = [];
        activeKey = undefined;
        activeCommitted = false;
        persist();
        return -1;
      }
      const subset = trackKeys.slice(0, safeCount);
      remainingKeys = buildDeepShuffleOrder(subset, recentKeys, rng);
      activeKey = remainingKeys[0];
      activeCommitted = false;
      persist();
      return activeKey ? (indexByKey.get(activeKey) ?? 0) : 0;
    },
  };
}

export function createLocalTrackQueue(
  initialCount: number,
  rng: () => number = secureRandomFloat,
): LocalTrackQueue {
  const keys = Array.from({ length: Math.max(0, Math.floor(initialCount)) }, (_, idx) => String(idx));
  return createPersistentLocalTrackQueue({
    trackKeys: keys,
    storage: null,
    rng,
  });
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
