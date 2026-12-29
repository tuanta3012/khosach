import { log } from './logger';
import {
  enqueueEbookLibraryOperation,
  loadCurrentDeviceEbookLibrary,
  normalizePath,
  pruneTombstonedEbooks,
  saveEbookLibrary,
} from '../services/ebookLibraryService';

export interface ReaderAudioResumePosition {
  chunkIndex: number;
  timeSec: number;
  durationSec?: number;
  updatedAt: number;
}

export interface ReaderProgress {
  fileKey: string;
  format: string;
  locator: string;
  progress: number;
  updatedAt: number;
  lastOpenedAt?: number;
  tts?: {
    locator: string;
    offset: number;
  };
  audio?: ReaderAudioResumePosition | null;
  isCompleted?: boolean;
  completedAt?: number;
}

export function normalizeProgressRelativePath(path: string, folderHint?: string): string {
  if (!path) return '';
  let normalized = path.replace(/\\/g, '/').trim();
  if (normalized.includes('://')) {
    try {
      normalized = decodeURIComponent(normalized.split(';').pop() || normalized);
    } catch {}
  }
  normalized = normalized.replace(/\\/g, '/');

  if (folderHint) {
    const hint = folderHint.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (hint) {
      const lowerNorm = normalized.toLowerCase();
      const lowerHint = hint.toLowerCase();
      if (lowerNorm.startsWith(lowerHint + '/')) {
        normalized = normalized.slice(hint.length + 1);
      } else if (lowerNorm === lowerHint) {
        normalized = '';
      }
    }
  }

  normalized = normalized.replace(/^\/+|\/+$/g, '').trim().toLowerCase();
  return normalized;
}

export function buildCanonicalReaderProgressKey(relativePath: string, folderHint?: string): string {
  const norm = normalizeProgressRelativePath(relativePath, folderHint);
  return `rel::${norm}`;
}

export interface ReaderProgressBinding {
  relativePath: string;
  bookTitle?: string;
  bookId?: string;
  author?: string;
  folderUri?: string;
}

export interface ReaderProgressCloudSyncEvent {
  fileKey: string;
  progress: ReaderProgress;
  immediate?: boolean;
  relativePath?: string;
  bookTitle?: string;
  bookId?: string;
  folderUri?: string;
}

export type ReaderProgressCloudSyncHook = (event: ReaderProgressCloudSyncEvent) => void;

const registeredBindingsByKey = new Map<string, ReaderProgressBinding>();
let cloudSyncHook: ReaderProgressCloudSyncHook | null = null;

export function registerReaderProgressBinding(fileKey: string, binding: ReaderProgressBinding): void {
  if (fileKey && binding) {
    registeredBindingsByKey.set(fileKey, binding);
  }
}

export function setReaderProgressCloudSyncHook(hook: ReaderProgressCloudSyncHook | null): void {
  cloudSyncHook = hook;
}

interface LibraryJsonProgressPatch {
  lastOpenedAt?: number;
  locator?: string;
  progress?: number;
  tts?: { locator: string; offset: number };
  audio?: ReaderAudioResumePosition | null;
  isCompleted?: boolean;
  completedAt?: number;
  updatedAt?: number;
}

export const LIBRARY_PROGRESS_SYNC_DEBOUNCE_MS = 900;
const pendingLibraryProgressByFolder = new Map<string, Map<string, LibraryJsonProgressPatch>>();
const libraryProgressTimersByFolder = new Map<string, ReturnType<typeof setTimeout>>();
const libraryProgressQueueByFolder = new Map<string, Promise<void>>();

function enqueueFolderLibraryProgressFlush(folderUri: string): Promise<void> {
  const existingQueue = libraryProgressQueueByFolder.get(folderUri) || Promise.resolve();
  const nextTask = existingQueue.then(() =>
    enqueueEbookLibraryOperation(folderUri, async () => {
      const pendingForFolder = pendingLibraryProgressByFolder.get(folderUri);
      if (!pendingForFolder || pendingForFolder.size === 0) return;

      const batch = new Map(pendingForFolder);
      pendingForFolder.clear();
      if (pendingForFolder.size === 0) {
        pendingLibraryProgressByFolder.delete(folderUri);
      }

      const library = await loadCurrentDeviceEbookLibrary(folderUri);
      const prunedLibrary = pruneTombstonedEbooks(library.books, library.deletedBooks);
      const workingBooks = [...prunedLibrary.books];
      let dirty = prunedLibrary.removedPaths.length > 0;
      for (const [filePath, updates] of batch.entries()) {
        const targetNorm = normalizePath(filePath);
        const bookIndex = workingBooks.findIndex((b) => {
          const bookNorm = normalizePath(b.filePath);
          return bookNorm === targetNorm || targetNorm.endsWith(`/${bookNorm}`);
        });
        if (bookIndex < 0) continue;
        const book = workingBooks[bookIndex];
        workingBooks[bookIndex] = {
          ...book,
          ...(updates.lastOpenedAt !== undefined ? { lastOpenedAt: updates.lastOpenedAt } : {}),
          ...(updates.locator !== undefined ? { lastLocator: updates.locator } : {}),
          ...(updates.progress !== undefined ? { lastProgress: updates.progress } : {}),
          ...(updates.tts ? {
            lastTtsLocator: updates.tts.locator,
            lastTtsOffset: updates.tts.offset,
          } : {}),
          ...(updates.audio
            ? {
                lastAudioChunkIndex: updates.audio.chunkIndex,
                lastAudioTimeSec: updates.audio.timeSec,
                ...(updates.audio.durationSec !== undefined
                  ? { lastAudioDurationSec: updates.audio.durationSec }
                  : {}),
              }
            : updates.audio === null
              ? {
                  lastAudioChunkIndex: undefined,
                  lastAudioTimeSec: undefined,
                  lastAudioDurationSec: undefined,
                }
              : {}),
          ...(updates.isCompleted === true
            ? (() => {
                const resolvedCompletedAt =
                  updates.completedAt ?? book.completedAt ?? updates.updatedAt ?? Date.now();
                const shouldScheduleCleanup =
                  book.hasAudioBook === true && !book.audioBookCleanupScheduledAt;
                return {
                  isCompleted: true,
                  completedAt: resolvedCompletedAt,
                  ...(shouldScheduleCleanup
                    ? {
                        audioBookCleanupScheduledAt:
                          resolvedCompletedAt + 7 * 24 * 60 * 60 * 1000,
                        audioBookCleanedAt: undefined,
                      }
                    : {}),
                };
              })()
            : {}),
          ...(updates.updatedAt !== undefined ? { lastReaderUpdatedAt: updates.updatedAt } : {}),
        };
        dirty = true;
      }
      if (dirty) {
        await saveEbookLibrary(
          folderUri,
          workingBooks,
          library.blockedFiles,
          library.ignoredDuplicatePairs,
          library.knownFilePaths,
          library.deletedBooks,
        );
      }
    }),
  ).catch((error) => {
    log.warn('[ReaderProgress] Không thể lưu tiến độ đọc vào device JSON:', error);
  });
  libraryProgressQueueByFolder.set(folderUri, nextTask);
  return nextTask;
}

export async function flushPendingLibraryJsonProgressSync(folderUri?: string): Promise<void> {
  const targets = folderUri
    ? [folderUri]
    : [...new Set([
        ...pendingLibraryProgressByFolder.keys(),
        ...libraryProgressTimersByFolder.keys(),
      ])];
  await Promise.all(targets.map(async (uri) => {
    const timer = libraryProgressTimersByFolder.get(uri);
    if (timer !== undefined) {
      clearTimeout(timer);
      libraryProgressTimersByFolder.delete(uri);
    }
    await enqueueFolderLibraryProgressFlush(uri);
  }));
}

function resolveLibraryJsonTarget(fileKey: string): { folderUri: string; filePath: string } | null {
  const binding = registeredBindingsByKey.get(fileKey);
  if (binding?.folderUri && binding?.relativePath) {
    return { folderUri: binding.folderUri, filePath: binding.relativePath };
  }
  try {
    const parsedKey = JSON.parse(fileKey);
    if (!Array.isArray(parsedKey) || parsedKey.length !== 2) return null;
    const [folderUri, filePath] = parsedKey;
    if (typeof folderUri !== 'string' || typeof filePath !== 'string' || !folderUri || !filePath) {
      return null;
    }
    return { folderUri, filePath };
  } catch {
    return null;
  }
}

function updateLibraryJsonProgress(
  fileKey: string,
  updates: LibraryJsonProgressPatch,
  immediate = false,
): void {
  const target = resolveLibraryJsonTarget(fileKey);
  if (!target) return;
  const { folderUri, filePath } = target;

  let folderMap = pendingLibraryProgressByFolder.get(folderUri);
  if (!folderMap) {
    folderMap = new Map<string, LibraryJsonProgressPatch>();
    pendingLibraryProgressByFolder.set(folderUri, folderMap);
  }
  const prevPatch = folderMap.get(filePath) || {};
  const maxOpenedAt = Math.max(prevPatch.lastOpenedAt || 0, updates.lastOpenedAt || 0) || undefined;
  const maxUpdatedAt = Math.max(prevPatch.updatedAt || 0, updates.updatedAt || 0) || undefined;
  const isNewerOrEqual = (updates.updatedAt || 0) >= (prevPatch.updatedAt || 0);
  folderMap.set(filePath, {
    ...prevPatch,
    ...(isNewerOrEqual
      ? {
          ...(updates.locator !== undefined ? { locator: updates.locator } : {}),
          ...(updates.progress !== undefined ? { progress: updates.progress } : {}),
          ...(updates.tts !== undefined ? { tts: updates.tts } : {}),
          ...(updates.audio !== undefined ? { audio: updates.audio } : {}),
        }
      : {
          ...(prevPatch.locator === undefined && updates.locator !== undefined ? { locator: updates.locator } : {}),
          ...(prevPatch.progress === undefined && updates.progress !== undefined ? { progress: updates.progress } : {}),
          ...(prevPatch.tts === undefined && updates.tts !== undefined ? { tts: updates.tts } : {}),
          ...(prevPatch.audio === undefined && updates.audio !== undefined ? { audio: updates.audio } : {}),
        }),
    ...(maxOpenedAt !== undefined ? { lastOpenedAt: maxOpenedAt } : {}),
    ...(maxUpdatedAt !== undefined ? { updatedAt: maxUpdatedAt } : {}),
    ...(prevPatch.isCompleted || updates.isCompleted
      ? {
          isCompleted: true,
          completedAt: prevPatch.completedAt ?? updates.completedAt,
        }
      : {}),
  });

  const prevTimer = libraryProgressTimersByFolder.get(folderUri);
  if (prevTimer !== undefined) {
    clearTimeout(prevTimer);
    libraryProgressTimersByFolder.delete(folderUri);
  }
  if (immediate) {
    void enqueueFolderLibraryProgressFlush(folderUri);
    return;
  }
  const timer = setTimeout(() => {
    libraryProgressTimersByFolder.delete(folderUri);
    void enqueueFolderLibraryProgressFlush(folderUri);
  }, LIBRARY_PROGRESS_SYNC_DEBOUNCE_MS);
  libraryProgressTimersByFolder.set(folderUri, timer);
}

const DATABASE_NAME = 'khosach-reader';
const DATABASE_VERSION = 2;
const STORE_NAME = 'progress';
const LOCATIONS_STORE_NAME = 'epub_locations';
export const READER_RECENT_UPDATED_EVENT = 'khosach-reader-recent-updated';

export interface EpubLocationsCacheEntry {
  fileKey: string;
  locationsJson: string;
  sizeBytes?: number;
  lastModified?: number;
  updatedAt: number;
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB không khả dụng trên thiết bị này.'));
  }

  const startedAt = Date.now();
  log.debug('[ReaderProgress] database.open event=start');
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      log.info(`[ReaderProgress] database.open event=upgrade version=${DATABASE_VERSION}`);
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'fileKey' });
      }
      if (!database.objectStoreNames.contains(LOCATIONS_STORE_NAME)) {
        database.createObjectStore(LOCATIONS_STORE_NAME, { keyPath: 'fileKey' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      log.debug(`[ReaderProgress] database.open event=success durationMs=${Date.now() - startedAt}`);
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      const error = request.error || new Error('Không thể mở cơ sở dữ liệu vị trí đọc.');
      log.error(`[ReaderProgress] database.open event=failure durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
    request.onblocked = () => {
      databasePromise = null;
      const error = new Error('Cơ sở dữ liệu vị trí đọc đang bị chặn.');
      log.error(`[ReaderProgress] database.open event=blocked durationMs=${Date.now() - startedAt}`);
      reject(error);
    };
  });
  return databasePromise;
}

function isReaderProgress(value: unknown, fileKey: string): value is ReaderProgress {
  if (typeof value !== 'object' || value === null) return false;
  const progress = value as Partial<ReaderProgress>;
  const validTtsPosition = progress.tts === undefined || (
    typeof progress.tts === 'object' &&
    progress.tts !== null &&
    typeof progress.tts.locator === 'string' &&
    typeof progress.tts.offset === 'number' &&
    Number.isFinite(progress.tts.offset) &&
    progress.tts.offset >= 0
  );
  const validAudioPosition =
    progress.audio === undefined ||
    progress.audio === null ||
    (
      typeof progress.audio === 'object' &&
      typeof progress.audio.chunkIndex === 'number' &&
      Number.isFinite(progress.audio.chunkIndex) &&
      progress.audio.chunkIndex >= 0 &&
      typeof progress.audio.timeSec === 'number' &&
      Number.isFinite(progress.audio.timeSec) &&
      progress.audio.timeSec >= 0 &&
      (progress.audio.durationSec === undefined ||
        (typeof progress.audio.durationSec === 'number' &&
          Number.isFinite(progress.audio.durationSec) &&
          progress.audio.durationSec >= 0)) &&
      (progress.audio.updatedAt === undefined ||
        (typeof progress.audio.updatedAt === 'number' && Number.isFinite(progress.audio.updatedAt)))
    );
  return progress.fileKey === fileKey &&
    typeof progress.format === 'string' &&
    typeof progress.locator === 'string' &&
    typeof progress.progress === 'number' &&
    typeof progress.updatedAt === 'number' &&
    (progress.lastOpenedAt === undefined ||
      (typeof progress.lastOpenedAt === 'number' && Number.isFinite(progress.lastOpenedAt))) &&
    (progress.isCompleted === undefined || typeof progress.isCompleted === 'boolean') &&
    (progress.completedAt === undefined ||
      (typeof progress.completedAt === 'number' && Number.isFinite(progress.completedAt))) &&
    validTtsPosition &&
    validAudioPosition;
}

export function notifyReaderRecentUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(READER_RECENT_UPDATED_EVENT));
  }
}

function readProgressRecordFromStore(
  store: IDBObjectStore,
  targetKey: string,
): Promise<{ found: boolean; record: ReaderProgress | null }> {
  return new Promise((resolve, reject) => {
    const request = store.get(targetKey);
    request.onsuccess = () => {
      const value: unknown = request.result;
      if (value === undefined) {
        resolve({ found: false, record: null });
      } else if (isReaderProgress(value, targetKey)) {
        resolve({ found: true, record: value });
      } else {
        log.warn('[Reader] Bỏ qua vị trí đọc đã lưu không hợp lệ.');
        resolve({ found: false, record: null });
      }
    };
    request.onerror = () => {
      reject(request.error || new Error('Không thể đọc vị trí đọc đã lưu.'));
    };
  });
}

export async function loadReaderProgress(fileKey: string, fallbackFileKey?: string): Promise<ReaderProgress | null> {
  const startedAt = Date.now();
  const hasFallback = Boolean(fallbackFileKey && fallbackFileKey !== fileKey);
  const database = await openDatabase();
  try {
    const { primary, fallback } = await new Promise<{
      primary: { found: boolean; record: ReaderProgress | null };
      fallback: { found: boolean; record: ReaderProgress | null };
    }>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readonly');
      const store = transaction.objectStore(STORE_NAME);
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      transaction.onabort = () => {
        fail(transaction.error || new Error('Giao dịch đọc vị trí đã bị hủy.'));
      };
      const primaryPromise = readProgressRecordFromStore(store, fileKey);
      const fallbackPromise = hasFallback
        ? readProgressRecordFromStore(store, fallbackFileKey!)
        : Promise.resolve({ found: false, record: null });
      Promise.all([primaryPromise, fallbackPromise]).then(([pRes, fRes]) => {
        if (settled) return;
        settled = true;
        resolve({ primary: pRes, fallback: fRes });
      }, fail);
    });

    const found = Boolean(primary.record || fallback.record);
    log.debug(
      `[ReaderProgress] load event=success found=${found}${hasFallback ? ` primary=${Boolean(primary.record)} fallback=${Boolean(fallback.record)}` : ''} durationMs=${Date.now() - startedAt}`,
    );

    if (!primary.record && !fallback.record) return null;
    if (primary.record && !fallback.record) return primary.record;
    if (!primary.record && fallback.record) return { ...fallback.record, fileKey };

    const pTime = Math.max(primary.record!.updatedAt || 0, primary.record!.lastOpenedAt || 0);
    const fTime = Math.max(fallback.record!.updatedAt || 0, fallback.record!.lastOpenedAt || 0);
    const chosen = pTime >= fTime ? primary.record! : fallback.record!;
    return { ...chosen, fileKey };
  } catch (error) {
    log.error(`[ReaderProgress] load event=failure durationMs=${Date.now() - startedAt}`, error);
    throw error;
  }
}

export async function loadReaderProgressRecentTimes(
  fileKeys: readonly string[],
): Promise<Map<string, number>> {
  const requestedKeys = new Set(fileKeys);
  if (requestedKeys.size === 0) return new Map();

  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => {
      const recentTimes = new Map<string, number>();
      for (const value of request.result as unknown[]) {
        if (typeof value !== 'object' || value === null || !('fileKey' in value)) continue;
        const fileKey = value.fileKey;
        if (typeof fileKey !== 'string' || !requestedKeys.has(fileKey) || !isReaderProgress(value, fileKey)) {
          continue;
        }
        const recentAt = value.lastOpenedAt || value.updatedAt;
        if (Number.isFinite(recentAt) && recentAt > 0) recentTimes.set(fileKey, recentAt);
      }
      resolve(recentTimes);
    };
    request.onerror = () => {
      reject(request.error || new Error('Không thể đọc thời gian mở sách đã lưu.'));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error('Giao dịch đọc thời gian mở sách đã bị hủy.'));
    };
  });
}

export async function recordReaderOpened(
  fileKey: string,
  format: string,
  openedAt = Date.now(),
): Promise<void> {
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(fileKey);
    request.onsuccess = () => {
      const existing: unknown = request.result;
      const progress = isReaderProgress(existing, fileKey) && existing.format === format
        ? { ...existing, lastOpenedAt: openedAt }
        : {
            fileKey,
            format,
            locator: '',
            progress: 0,
            updatedAt: 0,
            lastOpenedAt: openedAt,
          };
      store.put(progress);
    };
    request.onerror = () => {
      reject(request.error || new Error('Không thể cập nhật thời gian mở sách.'));
    };
    transaction.oncomplete = () => {
      notifyReaderRecentUpdated();
      updateLibraryJsonProgress(fileKey, { lastOpenedAt: openedAt });
      resolve();
    };
    transaction.onerror = () => {
      reject(transaction.error || new Error('Không thể cập nhật thời gian mở sách.'));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error('Giao dịch cập nhật thời gian mở sách đã bị hủy.'));
    };
  });
}

export const READER_PROGRESS_SAVE_COALESCE_MS = 350;

const lastSavedFingerprintByFileKey = new Map<string, string>();
const lastSavedImmediateJsonFingerprintByFileKey = new Map<string, string>();
const inFlightProgressPersistByFileKey = new Map<string, Promise<void>>();
const pendingProgressSavesByFileKey = new Map<string, {
  progress: ReaderProgress;
  fingerprint: string;
  immediateJson?: boolean;
  immediateCloud?: boolean;
  resolvers: Array<() => void>;
  rejectors: Array<(error: unknown) => void>;
}>();
const progressSaveTimersByFileKey = new Map<string, ReturnType<typeof setTimeout>>();

function buildProgressFingerprint(progress: ReaderProgress): string {
  const audioPart = progress.audio === null
    ? 'none'
    : progress.audio
      ? `${progress.audio.chunkIndex}:${Math.round(progress.audio.timeSec)}`
      : 'keep';
  return [
    progress.format,
    progress.locator,
    String(Math.round(progress.progress * 10_000)),
    progress.tts?.locator || '',
    String(progress.tts?.offset ?? -1),
    audioPart,
    progress.isCompleted ? 'done' : '',
  ].join('|');
}

async function persistReaderProgressImmediate(
  progress: ReaderProgress,
  fingerprint: string,
  immediateJson = false,
): Promise<void> {
  const startedAt = Date.now();
  const database = await openDatabase();
  let resolvedAudio: ReaderAudioResumePosition | null | undefined = progress.audio;
  let resolvedCompleted: boolean | undefined = progress.isCompleted;
  let resolvedCompletedAt: number | undefined = progress.completedAt;
  let resolvedLocator = progress.locator;
  let resolvedProgress = progress.progress;
  let resolvedUpdatedAt = progress.updatedAt;
  let resolvedTts = progress.tts;
  let resolvedLastOpenedAt = progress.lastOpenedAt;
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(progress.fileKey);
    request.onsuccess = () => {
      const existing: unknown = request.result;
      const validExisting = isReaderProgress(existing, progress.fileKey) ? existing : null;
      const maxOpenedAt = Math.max(validExisting?.lastOpenedAt || 0, progress.lastOpenedAt || 0) || undefined;
      resolvedLastOpenedAt = maxOpenedAt;
      if (validExisting && validExisting.updatedAt > progress.updatedAt) {
        resolvedLocator = validExisting.locator || progress.locator;
        resolvedProgress = validExisting.locator ? validExisting.progress : progress.progress;
        resolvedUpdatedAt = validExisting.updatedAt;
        resolvedTts = validExisting.tts ?? progress.tts;
        resolvedAudio = validExisting.audio !== undefined ? validExisting.audio : progress.audio;
      } else if (progress.audio === undefined && validExisting?.audio) {
        resolvedAudio = validExisting.audio;
      }
      if (validExisting?.isCompleted) {
        resolvedCompleted = true;
        resolvedCompletedAt = validExisting.completedAt ?? progress.completedAt ?? progress.updatedAt;
      }
      const nextRecord: ReaderProgress = {
        ...progress,
        locator: resolvedLocator,
        progress: resolvedProgress,
        updatedAt: resolvedUpdatedAt,
        ...(resolvedTts ? { tts: resolvedTts } : {}),
        ...(resolvedLastOpenedAt ? { lastOpenedAt: resolvedLastOpenedAt } : {}),
        ...(resolvedAudio ? { audio: resolvedAudio } : {}),
        ...(resolvedCompleted ? { isCompleted: true } : {}),
        ...(resolvedCompletedAt ? { completedAt: resolvedCompletedAt } : {}),
      };
      if (progress.audio === null && (!validExisting || validExisting.updatedAt <= progress.updatedAt)) {
        delete nextRecord.audio;
      }
      store.put(nextRecord);
    };
    request.onerror = () => {
      reject(request.error || new Error('Không thể lưu vị trí đọc.'));
    };
    transaction.oncomplete = () => {
      lastSavedFingerprintByFileKey.set(progress.fileKey, fingerprint);
      if (immediateJson) {
        lastSavedImmediateJsonFingerprintByFileKey.set(progress.fileKey, fingerprint);
      }
      const durationMs = Date.now() - startedAt;
      if (immediateJson || durationMs >= 150) {
        log.debug(`[ReaderProgress] save event=success durationMs=${durationMs}`);
      }
      updateLibraryJsonProgress(progress.fileKey, {
        locator: resolvedLocator,
        progress: resolvedProgress,
        ...(resolvedTts !== undefined ? { tts: resolvedTts } : {}),
        ...(resolvedAudio !== undefined ? { audio: resolvedAudio } : {}),
        ...(resolvedCompleted ? { isCompleted: true, completedAt: resolvedCompletedAt } : {}),
        updatedAt: resolvedUpdatedAt,
        ...(resolvedLastOpenedAt !== undefined ? { lastOpenedAt: resolvedLastOpenedAt } : {}),
      }, immediateJson);
      resolve();
    };
    transaction.onerror = () => {
      const error = transaction.error || new Error('Không thể lưu vị trí đọc.');
      log.error(`[ReaderProgress] save event=failure durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
    transaction.onabort = () => {
      const error = transaction.error || new Error('Giao dịch lưu vị trí đã bị hủy.');
      log.error(`[ReaderProgress] save event=abort durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
  });
}

async function drainPendingReaderProgressSave(key: string): Promise<void> {
  while (true) {
    const pending = pendingProgressSavesByFileKey.get(key);
    if (!pending) return;
    pendingProgressSavesByFileKey.delete(key);

    if (pending.immediateCloud && cloudSyncHook) {
      const binding = registeredBindingsByKey.get(key);
      cloudSyncHook({
        fileKey: key,
        progress: pending.progress,
        immediate: true,
        relativePath: binding?.relativePath,
        bookTitle: binding?.bookTitle,
        bookId: binding?.bookId,
        folderUri: binding?.folderUri,
      });
    }

    const needImmediateJson = Boolean(pending.immediateJson || pending.immediateCloud);
    const sameSavedFingerprint = lastSavedFingerprintByFileKey.get(key) === pending.fingerprint;
    const sameImmediateJson = !needImmediateJson || lastSavedImmediateJsonFingerprintByFileKey.get(key) === pending.fingerprint;
    if (sameSavedFingerprint && sameImmediateJson) {
      for (const resolve of pending.resolvers) resolve();
      continue;
    }

    try {
      await persistReaderProgressImmediate(
        pending.progress,
        pending.fingerprint,
        needImmediateJson,
      );
      for (const resolve of pending.resolvers) resolve();
    } catch (error) {
      for (const reject of pending.rejectors) reject(error);
    }
  }
}

export async function flushPendingReaderProgressSave(
  fileKey?: string,
  options?: { immediateCloud?: boolean },
): Promise<void> {
  const targets = fileKey
    ? [fileKey]
    : [...new Set([
        ...pendingProgressSavesByFileKey.keys(),
        ...progressSaveTimersByFileKey.keys(),
        ...inFlightProgressPersistByFileKey.keys(),
      ])];
  await Promise.all(targets.map(async (key) => {
    const timer = progressSaveTimersByFileKey.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      progressSaveTimersByFileKey.delete(key);
    }
    const pending = pendingProgressSavesByFileKey.get(key);
    if (pending && options?.immediateCloud) {
      pending.immediateCloud = true;
      pending.immediateJson = true;
    }
    const existingInFlight = inFlightProgressPersistByFileKey.get(key);
    if (existingInFlight) {
      await existingInFlight;
      if (!pendingProgressSavesByFileKey.has(key)) return;
    }
    if (!pendingProgressSavesByFileKey.has(key)) return;

    const runPromise = drainPendingReaderProgressSave(key).finally(() => {
      if (inFlightProgressPersistByFileKey.get(key) === runPromise) {
        inFlightProgressPersistByFileKey.delete(key);
      }
    });
    inFlightProgressPersistByFileKey.set(key, runPromise);
    await runPromise;
  }));
}

export async function saveReaderProgress(
  progress: ReaderProgress,
  options?: { immediate?: boolean; skipCloud?: boolean },
): Promise<void> {
  if (!options?.skipCloud && cloudSyncHook) {
    const binding = registeredBindingsByKey.get(progress.fileKey);
    cloudSyncHook({
      fileKey: progress.fileKey,
      progress,
      immediate: options?.immediate === true,
      relativePath: binding?.relativePath,
      bookTitle: binding?.bookTitle,
      bookId: binding?.bookId,
      folderUri: binding?.folderUri,
    });
  }

  const fingerprint = buildProgressFingerprint(progress);
  const hasPending = pendingProgressSavesByFileKey.has(progress.fileKey);
  const sameSavedFingerprint = lastSavedFingerprintByFileKey.get(progress.fileKey) === fingerprint;
  const sameImmediateJson =
    !options?.immediate || lastSavedImmediateJsonFingerprintByFileKey.get(progress.fileKey) === fingerprint;
  if (!hasPending && sameSavedFingerprint && sameImmediateJson) {
    return;
  }

  return new Promise<void>((resolve, reject) => {
    const existing = pendingProgressSavesByFileKey.get(progress.fileKey);
    if (existing) {
      if (progress.updatedAt >= existing.progress.updatedAt) {
        existing.progress = progress;
        existing.fingerprint = fingerprint;
      }
      if (options?.immediate) existing.immediateJson = true;
      existing.resolvers.push(resolve);
      existing.rejectors.push(reject);
    } else {
      pendingProgressSavesByFileKey.set(progress.fileKey, {
        progress,
        fingerprint,
        immediateJson: options?.immediate === true,
        resolvers: [resolve],
        rejectors: [reject],
      });
    }

    if (options?.immediate) {
      void flushPendingReaderProgressSave(progress.fileKey);
      return;
    }

    const prevTimer = progressSaveTimersByFileKey.get(progress.fileKey);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
    }
    const timer = setTimeout(() => {
      progressSaveTimersByFileKey.delete(progress.fileKey);
      void flushPendingReaderProgressSave(progress.fileKey);
    }, READER_PROGRESS_SAVE_COALESCE_MS);
    progressSaveTimersByFileKey.set(progress.fileKey, timer);
  });
}

export function doesLocationsCacheMatchFile(
  entry: EpubLocationsCacheEntry | null,
  sizeBytes?: number,
  lastModified?: number,
): boolean {
  if (!entry || typeof entry.locationsJson !== 'string' || !entry.locationsJson) {
    return false;
  }
  if (
    typeof sizeBytes === 'number' &&
    sizeBytes > 0 &&
    typeof entry.sizeBytes === 'number' &&
    entry.sizeBytes > 0 &&
    entry.sizeBytes !== sizeBytes
  ) {
    return false;
  }
  if (
    typeof lastModified === 'number' &&
    lastModified > 0 &&
    typeof entry.lastModified === 'number' &&
    entry.lastModified > 0 &&
    entry.lastModified !== lastModified
  ) {
    return false;
  }
  return true;
}

async function loadSingleEpubLocationsCache(
  fileKey: string,
): Promise<EpubLocationsCacheEntry | null> {
  try {
    const database = await openDatabase();
    if (!database.objectStoreNames.contains(LOCATIONS_STORE_NAME)) {
      return null;
    }
    return await new Promise((resolve) => {
      const transaction = database.transaction(LOCATIONS_STORE_NAME, 'readonly');
      const request = transaction.objectStore(LOCATIONS_STORE_NAME).get(fileKey);
      request.onsuccess = () => {
        const value = request.result as Partial<EpubLocationsCacheEntry> | undefined;
        if (
          value &&
          value.fileKey === fileKey &&
          typeof value.locationsJson === 'string' &&
          value.locationsJson.length > 0
        ) {
          resolve({
            fileKey,
            locationsJson: value.locationsJson,
            ...(typeof value.sizeBytes === 'number' ? { sizeBytes: value.sizeBytes } : {}),
            ...(typeof value.lastModified === 'number' ? { lastModified: value.lastModified } : {}),
            updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
          });
          return;
        }
        resolve(null);
      };
      request.onerror = () => resolve(null);
      transaction.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function loadEpubLocationsCache(
  fileKey: string,
  fallbackFileKey?: string,
): Promise<EpubLocationsCacheEntry | null> {
  const primary = await loadSingleEpubLocationsCache(fileKey);
  if (primary || !fallbackFileKey || fallbackFileKey === fileKey) {
    return primary;
  }
  const fallback = await loadSingleEpubLocationsCache(fallbackFileKey);
  if (fallback) {
    return { ...fallback, fileKey };
  }
  return null;
}

export async function saveEpubLocationsCache(entry: EpubLocationsCacheEntry): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database.objectStoreNames.contains(LOCATIONS_STORE_NAME)) {
      return;
    }
    await new Promise<void>((resolve) => {
      const transaction = database.transaction(LOCATIONS_STORE_NAME, 'readwrite');
      transaction.objectStore(LOCATIONS_STORE_NAME).put(entry);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    });
  } catch {
    // Bỏ qua lỗi lưu cache phân trang phụ trợ
  }
}
