import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  DeletedEbookTombstone,
  EbookBookmark,
  SyncedLibraryCurationState,
  SyncedReaderPrefs,
  SyncedRecentEbooksState,
  SyncedTtsPrefs,
  SyncedZLibraryQuotaState,
  SyncedZLibraryTasteState,
} from '../types';
import { getCachedDeviceIdSync, getOrResolveDeviceIdentity } from '../utils/deviceIdentity';
import { normalizeAmbientVolumePercent } from './localAmbientPlaylist';
import { log } from '../utils/logger';
import { getStorageItem, setStorageItem } from '../utils/safeStorage';
import { normalizeProgressRelativePath } from '../utils/readerProgressStorage';
import { loadAudioBookCompressionMode, normalizeAudioBookCompressionMode } from './audioPackager';
import {
  areSyncedRecentEbooksEqual,
  mergeDeletedBookTombstones,
  mergeEbookBookmarks,
  mergeSyncedRecentEbooks,
  normalizeBookmarksList,
  normalizePath,
  normalizeSyncedReaderPrefs,
  normalizeSyncedRecentEbooks,
  normalizeSyncedTtsPrefs,
  normalizeSyncedZLibraryQuota,
  normalizeSyncedZLibraryTaste,
} from './ebookLibraryService';
import {
  computeExponentialBackoffMs,
  createResilientFirestoreSubscription,
  getSharedFirestore,
  isDeviceOffline,
  isTransientFirestoreTransportError,
} from './firebaseDb';
import {
  computeProgressBookKey,
  handleFirestoreError,
  OperationType,
} from './firestoreProgressService';
import { ensureFirebaseAuthUser } from './googleAuthService';
import { loadReaderTtsSettings } from './readerTtsService';
import {
  loadZLibraryTasteHistory,
  type ZLibraryTasteHistory,
} from './zlibraryTasteProfile';

export const READER_PREFS_STORAGE_KEY = 'khosach_reader_prefs_v1';
const PENDING_FIRESTORE_STATE_QUEUE_KEY = 'khosach_pending_firestore_state_v1';
const FIRESTORE_STATE_DEBOUNCE_MS = 2_500;
const USER_ID_MAX_LEN = 128;
const DEVICE_ID_MAX_LEN = 64;
const MAX_BOOKMARKS_PER_BOOK = 100;
const MAX_DELETED_TOMBSTONES = 1000;
const MAX_BLOCKED_FILES = 300;
const MAX_IGNORED_PAIRS = 300;
const BOOKMARKS_WINDOW_LIMIT = 100;

export interface RemoteUserSyncStateDoc {
  userId: string;
  readerPrefs?: SyncedReaderPrefs;
  ttsPrefs?: SyncedTtsPrefs;
  zlibraryQuota?: SyncedZLibraryQuotaState;
  zlibraryTaste?: SyncedZLibraryTasteState;
  libraryCuration?: SyncedLibraryCurationState;
  recentEbooks?: SyncedRecentEbooksState;
  deviceId?: string;
}

export interface RemoteEbookBookmarksDoc {
  userId: string;
  bookKey: string;
  normalizedPath: string;
  items: EbookBookmark[];
  updatedAtMs: number;
  deviceId?: string;
}

interface PendingStatePatch {
  readerPrefs?: SyncedReaderPrefs;
  ttsPrefs?: SyncedTtsPrefs;
  zlibraryQuota?: SyncedZLibraryQuotaState;
  zlibraryTaste?: SyncedZLibraryTasteState;
  libraryCuration?: SyncedLibraryCurationState;
  clearDeletedPaths?: string[];
  recentEbooks?: SyncedRecentEbooksState;
}

interface PendingBookmarksEntry {
  normalizedPath: string;
  bookKey: string;
  items: EbookBookmark[];
  updatedAtMs: number;
}

interface PersistedPendingStateQueue {
  statePatch?: PendingStatePatch;
  bookmarksByKey?: Record<string, PendingBookmarksEntry>;
}

let pendingStatePatch: PendingStatePatch = {};
const pendingBookmarksByKey = new Map<string, PendingBookmarksEntry>();
const knownRemoteBookmarksByKey = new Map<string, RemoteEbookBookmarksDoc>();
let knownRemoteSyncState: RemoteUserSyncStateDoc | null = null;
let syncStateDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let flushStateRetryTimer: ReturnType<typeof setTimeout> | null = null;
let flushStateRetryAttempt = 0;
let flushStateInFlightPromise: Promise<void> | null = null;

function sanitizeDeviceId(raw?: string): string | undefined {
  const cleaned = (raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, DEVICE_ID_MAX_LEN);
  return cleaned || undefined;
}

function isNetworkOrOfflineError(error: unknown): boolean {
  return isTransientFirestoreTransportError(error);
}

function isPermissionDeniedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : '';
  return code === 'permission-denied' || /permission[_-\s]denied/i.test(message);
}

export function loadLocalReaderPrefs(): SyncedReaderPrefs {
  const defaults: SyncedReaderPrefs = {
    theme: 'light',
    fontSize: 18,
    pdfZoom: 1,
    updatedAt: 0,
  };
  const raw = getStorageItem(READER_PREFS_STORAGE_KEY);
  if (!raw) return defaults;
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizeSyncedReaderPrefs(parsed) || defaults;
  } catch (err) {
    log.debug('[FirestoreState] Invalid reader prefs cache, using defaults:', err);
    return defaults;
  }
}

export function saveLocalReaderPrefs(prefs: Partial<SyncedReaderPrefs> & { updatedAt?: number }): SyncedReaderPrefs {
  const current = loadLocalReaderPrefs();
  const next: SyncedReaderPrefs = {
    theme:
      prefs.theme === 'sepia' || prefs.theme === 'dark' || prefs.theme === 'light'
        ? prefs.theme
        : current.theme,
    fontSize:
      typeof prefs.fontSize === 'number' && Number.isFinite(prefs.fontSize)
        ? Math.min(32, Math.max(12, Math.round(prefs.fontSize)))
        : current.fontSize,
    pdfZoom:
      typeof prefs.pdfZoom === 'number' && Number.isFinite(prefs.pdfZoom)
        ? Math.min(3, Math.max(1, Number(prefs.pdfZoom.toFixed(2))))
        : current.pdfZoom,
    updatedAt:
      typeof prefs.updatedAt === 'number' && Number.isFinite(prefs.updatedAt) && prefs.updatedAt > 0
        ? Math.round(prefs.updatedAt)
        : Date.now(),
  };
  setStorageItem(READER_PREFS_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function buildSyncedTtsPrefsFromLocal(updatedAt = Date.now()): SyncedTtsPrefs {
  const settings = loadReaderTtsSettings();
  const compressionMode = loadAudioBookCompressionMode();
  return {
    mode: settings.mode === 'dialogue' ? 'dialogue' : 'single',
    onlineEngine: settings.onlineEngine ?? 'auto',
    audioBookEngine: settings.audioBookEngine ?? 'auto',
    singleVoice: settings.singleVoice,
    narratorVoice: settings.narratorVoice,
    character1Voice: settings.character1Voice,
    character2Voice: settings.character2Voice,
    edgeSingleVoice: settings.edgeSingleVoice,
    edgeNarratorVoice: settings.edgeNarratorVoice,
    edgeCharacter1Voice: settings.edgeCharacter1Voice,
    stylePreset: settings.stylePreset,
    presetId: settings.presetId,
    presetManuallySelected: settings.presetManuallySelected === true,
    stylePrompt: (settings.stylePrompt || '').slice(0, 600),
    languageOverride:
      settings.languageOverride === 'vi' || settings.languageOverride === 'foreign'
        ? settings.languageOverride
        : 'auto',
    foreignGender: settings.foreignGender === 'male' ? 'male' : 'female',
    compressionMode: normalizeAudioBookCompressionMode(compressionMode),
    autoLightsOut: settings.autoLightsOut !== false,
    ambientBedEnabled: settings.ambientBedEnabled !== false,
    ambientMusicSource: settings.ambientMusicSource === 'local_folder' ? 'local_folder' : 'synth',
    ambientVolumePercent: normalizeAmbientVolumePercent(settings.ambientVolumePercent),
    updatedAt: Math.max(1, Math.round(updatedAt)),
  };
}

export function buildSyncedZLibraryTasteFromLocal(
  history: ZLibraryTasteHistory = loadZLibraryTasteHistory(),
  updatedAt?: number,
): SyncedZLibraryTasteState {
  const downloads = history.downloads.slice(0, 30).map((entry) => ({
    externalSourceId: entry.externalSourceId,
    ...(entry.id ? { id: entry.id } : {}),
    ...(entry.hash ? { hash: entry.hash } : {}),
    title: entry.title.slice(0, 200),
    author: (entry.author || '').slice(0, 120),
    ...(entry.language ? { language: entry.language.slice(0, 24) } : {}),
    ...(entry.tags && entry.tags.length > 0 ? { recommendationTags: entry.tags.slice(0, 6) } : {}),
    timestamp: Math.max(0, Math.round(entry.timestamp || 0)),
  }));
  const clicks = history.clicks.slice(0, 30).map((entry) => ({
    externalSourceId: entry.externalSourceId,
    ...(entry.id ? { id: entry.id } : {}),
    ...(entry.hash ? { hash: entry.hash } : {}),
    title: entry.title.slice(0, 200),
    author: (entry.author || '').slice(0, 120),
    ...(entry.language ? { language: entry.language.slice(0, 24) } : {}),
    ...(entry.tags && entry.tags.length > 0 ? { recommendationTags: entry.tags.slice(0, 6) } : {}),
    timestamp: Math.max(0, Math.round(entry.timestamp || 0)),
  }));
  const dismissedIds = Array.from(
    new Set(history.dismissedIds.map((id) => id.trim().toLowerCase()).filter(Boolean)),
  ).slice(0, 50);

  const maxEntryTs = Math.max(
    0,
    ...downloads.map((d) => d.timestamp),
    ...clicks.map((c) => c.timestamp),
  );
  return {
    downloads,
    clicks,
    dismissedIds,
    updatedAt: Math.max(updatedAt || 0, maxEntryTs),
  };
}

export function normalizeSyncedLibraryCuration(raw: unknown): SyncedLibraryCurationState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const deletedBooks: Record<string, DeletedEbookTombstone> = {};
  if (record.deletedBooks && typeof record.deletedBooks === 'object' && !Array.isArray(record.deletedBooks)) {
    const mergedByNorm = new Map<string, DeletedEbookTombstone>();
    for (const [id, val] of Object.entries(record.deletedBooks as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const item = val as Record<string, unknown>;
      if (typeof item.filePath !== 'string' || !item.filePath.trim()) continue;
      const deletedAt = typeof item.deletedAt === 'number' && Number.isFinite(item.deletedAt) ? item.deletedAt : 0;
      if (deletedAt <= 0) continue;
      const filePath = item.filePath.trim().slice(0, 512);
      const normKey = (normalizePath(filePath) || normalizePath(id) || id.trim()).slice(0, 512);
      if (!normKey) continue;
      const prev = mergedByNorm.get(normKey);
      if (!prev || deletedAt > prev.deletedAt) {
        mergedByNorm.set(normKey, {
          filePath,
          deletedAt,
          ...(typeof item.deletedBy === 'string' && item.deletedBy.trim()
            ? { deletedBy: item.deletedBy.trim().slice(0, 64) }
            : {}),
        });
      }
    }
    const entries = Array.from(mergedByNorm.entries())
      .sort((a, b) => b[1].deletedAt - a[1].deletedAt)
      .slice(0, MAX_DELETED_TOMBSTONES);
    for (const [id, tombstone] of entries) {
      deletedBooks[id] = tombstone;
    }
  }
  const blockedFiles = Array.isArray(record.blockedFiles)
    ? Array.from(
        new Set(
          record.blockedFiles
            .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
            .map((item) => normalizePath(item) || item.trim().slice(0, 512)),
        ),
      ).slice(0, MAX_BLOCKED_FILES)
    : [];
  const ignoredDuplicatePairs = Array.isArray(record.ignoredDuplicatePairs)
    ? Array.from(
        new Set(
          record.ignoredDuplicatePairs
            .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
            .map((item) => item.trim().slice(0, 256)),
        ),
      ).slice(0, MAX_IGNORED_PAIRS)
    : [];
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
    ? Math.max(0, record.updatedAt)
    : 0;
  return { deletedBooks, blockedFiles, ignoredDuplicatePairs, updatedAt };
}

export function mergeSyncedLibraryCuration(
  base?: SyncedLibraryCurationState,
  incoming?: SyncedLibraryCurationState,
  options?: { clearDeletedPaths?: readonly string[] },
): SyncedLibraryCurationState | undefined {
  if (!base && !incoming && (!options?.clearDeletedPaths || options.clearDeletedPaths.length === 0)) {
    return undefined;
  }
  const mergedDeleted = mergeDeletedBookTombstones(base?.deletedBooks, incoming?.deletedBooks);
  const clearSet = new Set(
    (options?.clearDeletedPaths || []).map(normalizePath).filter(Boolean),
  );
  if (clearSet.size > 0) {
    for (const path of clearSet) {
      delete mergedDeleted[path];
    }
  }
  const deletedEntries = Object.entries(mergedDeleted)
    .sort((a, b) => b[1].deletedAt - a[1].deletedAt)
    .slice(0, MAX_DELETED_TOMBSTONES);
  const boundedDeleted: Record<string, DeletedEbookTombstone> = {};
  for (const [key, tomb] of deletedEntries) {
    boundedDeleted[key] = tomb;
  }
  const mergedBlocked = Array.from(
    new Set([
      ...(base?.blockedFiles || []),
      ...(incoming?.blockedFiles || []),
    ].map(normalizePath).filter((p) => Boolean(p) && !boundedDeleted[p])),
  ).slice(0, MAX_BLOCKED_FILES);
  const mergedIgnored = Array.from(
    new Set([
      ...(base?.ignoredDuplicatePairs || []),
      ...(incoming?.ignoredDuplicatePairs || []),
    ].map((pair) => pair.trim()).filter(Boolean)),
  ).slice(0, MAX_IGNORED_PAIRS);
  return {
    deletedBooks: boundedDeleted,
    blockedFiles: mergedBlocked,
    ignoredDuplicatePairs: mergedIgnored,
    updatedAt: Math.max(base?.updatedAt || 0, incoming?.updatedAt || 0),
  };
}

export function areSyncedLibraryCurationsEqual(
  left?: SyncedLibraryCurationState,
  right?: SyncedLibraryCurationState,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  const lDeleted = Object.entries(left.deletedBooks || {}).sort((a, b) => a[0].localeCompare(b[0]));
  const rDeleted = Object.entries(right.deletedBooks || {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (lDeleted.length !== rDeleted.length) return false;
  for (let i = 0; i < lDeleted.length; i += 1) {
    if (
      lDeleted[i][0] !== rDeleted[i][0] ||
      lDeleted[i][1].deletedAt !== rDeleted[i][1].deletedAt ||
      lDeleted[i][1].filePath !== rDeleted[i][1].filePath
    ) {
      return false;
    }
  }
  if (left.blockedFiles.length !== right.blockedFiles.length) return false;
  const rBlocked = new Set(right.blockedFiles);
  if (left.blockedFiles.some((p) => !rBlocked.has(p))) return false;
  if (left.ignoredDuplicatePairs.length !== right.ignoredDuplicatePairs.length) return false;
  const rIgnored = new Set(right.ignoredDuplicatePairs);
  if (left.ignoredDuplicatePairs.some((p) => !rIgnored.has(p))) return false;
  return true;
}

export function buildSyncedLibraryCuration(params: {
  deletedBooks?: Record<string, DeletedEbookTombstone>;
  blockedFiles?: string[];
  ignoredDuplicatePairs?: string[];
  updatedAt?: number;
}): SyncedLibraryCurationState {
  return (
    normalizeSyncedLibraryCuration({
      deletedBooks: params.deletedBooks || {},
      blockedFiles: params.blockedFiles || [],
      ignoredDuplicatePairs: params.ignoredDuplicatePairs || [],
      updatedAt: params.updatedAt ?? Date.now(),
    }) || {
      deletedBooks: {},
      blockedFiles: [],
      ignoredDuplicatePairs: [],
      updatedAt: params.updatedAt ?? Date.now(),
    }
  );
}

function loadPersistedQueue(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(PENDING_FIRESTORE_STATE_QUEUE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as PersistedPendingStateQueue;
    if (parsed.statePatch && typeof parsed.statePatch === 'object') {
      pendingStatePatch = {
        ...(parsed.statePatch.readerPrefs ? { readerPrefs: normalizeSyncedReaderPrefs(parsed.statePatch.readerPrefs) } : {}),
        ...(parsed.statePatch.ttsPrefs ? { ttsPrefs: normalizeSyncedTtsPrefs(parsed.statePatch.ttsPrefs) } : {}),
        ...(parsed.statePatch.zlibraryQuota ? { zlibraryQuota: normalizeSyncedZLibraryQuota(parsed.statePatch.zlibraryQuota) } : {}),
        ...(parsed.statePatch.zlibraryTaste ? { zlibraryTaste: normalizeSyncedZLibraryTaste(parsed.statePatch.zlibraryTaste) } : {}),
        ...(parsed.statePatch.libraryCuration
          ? { libraryCuration: normalizeSyncedLibraryCuration(parsed.statePatch.libraryCuration) }
          : {}),
        ...(Array.isArray(parsed.statePatch.clearDeletedPaths)
          ? {
              clearDeletedPaths: Array.from(
                new Set(parsed.statePatch.clearDeletedPaths.map(normalizePath).filter(Boolean)),
              ),
            }
          : {}),
        ...(parsed.statePatch.recentEbooks
          ? { recentEbooks: normalizeSyncedRecentEbooks(parsed.statePatch.recentEbooks) }
          : {}),
      };
    }
    if (parsed.bookmarksByKey && typeof parsed.bookmarksByKey === 'object') {
      for (const [bookKey, entry] of Object.entries(parsed.bookmarksByKey)) {
        if (!entry || typeof entry.normalizedPath !== 'string' || !Array.isArray(entry.items)) continue;
        pendingBookmarksByKey.set(bookKey, {
          bookKey,
          normalizedPath: entry.normalizedPath,
          items: normalizeBookmarksList(entry.items).slice(0, MAX_BOOKMARKS_PER_BOOK),
          updatedAtMs: typeof entry.updatedAtMs === 'number' ? entry.updatedAtMs : 0,
        });
      }
    }
  } catch {
    // ignore malformed retry cache
  }
}

function savePersistedQueue(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const hasState = Object.keys(pendingStatePatch).length > 0;
    const hasBookmarks = pendingBookmarksByKey.size > 0;
    if (!hasState && !hasBookmarks) {
      localStorage.removeItem(PENDING_FIRESTORE_STATE_QUEUE_KEY);
      return;
    }
    const payload: PersistedPendingStateQueue = {
      ...(hasState ? { statePatch: pendingStatePatch } : {}),
      ...(hasBookmarks ? { bookmarksByKey: Object.fromEntries(pendingBookmarksByKey.entries()) } : {}),
    };
    localStorage.setItem(PENDING_FIRESTORE_STATE_QUEUE_KEY, JSON.stringify(payload));
  } catch {}
}

loadPersistedQueue();

function parseRemoteSyncStateDoc(raw: unknown): RemoteUserSyncStateDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.userId !== 'string' || !item.userId.trim()) return null;
  return {
    userId: item.userId,
    ...(item.readerPrefs ? { readerPrefs: normalizeSyncedReaderPrefs(item.readerPrefs) } : {}),
    ...(item.ttsPrefs ? { ttsPrefs: normalizeSyncedTtsPrefs(item.ttsPrefs) } : {}),
    ...(item.zlibraryQuota ? { zlibraryQuota: normalizeSyncedZLibraryQuota(item.zlibraryQuota) } : {}),
    ...(item.zlibraryTaste ? { zlibraryTaste: normalizeSyncedZLibraryTaste(item.zlibraryTaste) } : {}),
    ...(item.libraryCuration ? { libraryCuration: normalizeSyncedLibraryCuration(item.libraryCuration) } : {}),
    ...(item.recentEbooks ? { recentEbooks: normalizeSyncedRecentEbooks(item.recentEbooks) } : {}),
    ...(typeof item.deviceId === 'string' ? { deviceId: item.deviceId } : {}),
  };
}

function parseRemoteBookmarksDoc(raw: unknown): RemoteEbookBookmarksDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.userId !== 'string' ||
    typeof item.bookKey !== 'string' ||
    typeof item.normalizedPath !== 'string' ||
    !Array.isArray(item.items) ||
    typeof item.updatedAtMs !== 'number'
  ) {
    return null;
  }
  return {
    userId: item.userId,
    bookKey: item.bookKey,
    normalizedPath: item.normalizedPath,
    items: normalizeBookmarksList(item.items).slice(0, MAX_BOOKMARKS_PER_BOOK),
    updatedAtMs: item.updatedAtMs,
    ...(typeof item.deviceId === 'string' ? { deviceId: item.deviceId } : {}),
  };
}

export function getKnownRemoteSyncState(): RemoteUserSyncStateDoc | null {
  return knownRemoteSyncState;
}

export function subscribeUserSyncState(
  userId: string,
  onState: (state: RemoteUserSyncStateDoc | null) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  const cleanUid = (userId || '').trim();
  if (!cleanUid || cleanUid.length > USER_ID_MAX_LEN) {
    return () => {};
  }
  const path = `users/${cleanUid}/preferences/sync_state`;
  const docRef = doc(getSharedFirestore(), 'users', cleanUid, 'preferences', 'sync_state');
  return createResilientFirestoreSubscription(
    ({ onHealthy, onTransientError }) =>
      onSnapshot(
        docRef,
        (snapshot) => {
          onHealthy();
          if (!snapshot.exists()) {
            knownRemoteSyncState = null;
            onState(null);
            return;
          }
          const parsed = parseRemoteSyncStateDoc(snapshot.data());
          knownRemoteSyncState = parsed;
          onState(parsed);
        },
        (error) => {
          if (isPermissionDeniedError(error)) {
            void handleFirestoreError(error, OperationType.GET, path).catch((wrappedErr) => {
              onError?.(wrappedErr);
            });
            return;
          }
          if (onTransientError(error)) {
            return;
          }
          log.warn('[FirestoreState] Lỗi lắng nghe sync_state:', error);
          onError?.(error);
        },
      ),
    { label: 'sync_state' },
  );
}

export function subscribeEbookBookmarksWindow(
  userId: string,
  onDocs: (docs: RemoteEbookBookmarksDoc[]) => void,
  onError?: (error: unknown) => void,
  windowLimit = BOOKMARKS_WINDOW_LIMIT,
): Unsubscribe {
  const cleanUid = (userId || '').trim();
  if (!cleanUid || cleanUid.length > USER_ID_MAX_LEN) {
    return () => {};
  }
  const path = `users/${cleanUid}/ebook_bookmarks`;
  const q = query(
    collection(getSharedFirestore(), 'users', cleanUid, 'ebook_bookmarks'),
    orderBy('updatedAtMs', 'desc'),
    limit(windowLimit),
  );
  return createResilientFirestoreSubscription(
    ({ onHealthy, onTransientError }) =>
      onSnapshot(
        q,
        (snapshot) => {
          onHealthy();
          const docs: RemoteEbookBookmarksDoc[] = [];
          snapshot.forEach((docSnap) => {
            const parsed = parseRemoteBookmarksDoc(docSnap.data());
            if (parsed) {
              knownRemoteBookmarksByKey.set(parsed.bookKey, parsed);
              docs.push(parsed);
            }
          });
          onDocs(docs);
        },
        (error) => {
          if (isPermissionDeniedError(error)) {
            void handleFirestoreError(error, OperationType.LIST, path).catch((wrappedErr) => {
              onError?.(wrappedErr);
            });
            return;
          }
          if (onTransientError(error)) {
            return;
          }
          log.warn('[FirestoreState] Lỗi lắng nghe ebook_bookmarks:', error);
          onError?.(error);
        },
      ),
    { label: 'ebook_bookmarks' },
  );
}

export async function fetchEbookBookmarksWindow(
  windowLimit = BOOKMARKS_WINDOW_LIMIT,
): Promise<RemoteEbookBookmarksDoc[]> {
  if (isDeviceOffline()) return Array.from(knownRemoteBookmarksByKey.values());
  const user = await ensureFirebaseAuthUser();
  if (!user?.uid) return Array.from(knownRemoteBookmarksByKey.values());
  const path = `users/${user.uid}/ebook_bookmarks`;
  try {
    const q = query(
      collection(getSharedFirestore(), 'users', user.uid, 'ebook_bookmarks'),
      orderBy('updatedAtMs', 'desc'),
      limit(windowLimit),
    );
    const snapshot = await getDocs(q);
    const docs: RemoteEbookBookmarksDoc[] = [];
    snapshot.forEach((docSnap) => {
      const parsed = parseRemoteBookmarksDoc(docSnap.data());
      if (parsed) {
        knownRemoteBookmarksByKey.set(parsed.bookKey, parsed);
        docs.push(parsed);
      }
    });
    return docs;
  } catch (error) {
    if (isNetworkOrOfflineError(error)) {
      return Array.from(knownRemoteBookmarksByKey.values());
    }
    return await handleFirestoreError(error, OperationType.LIST, path);
  }
}

async function flushPendingSyncStateDoc(userId: string, deviceId?: string): Promise<void> {
  const patchSnapshot: PendingStatePatch = { ...pendingStatePatch };
  if (Object.keys(patchSnapshot).length === 0) return;

  const docPath = `users/${userId}/preferences/sync_state`;
  const docRef = doc(getSharedFirestore(), 'users', userId, 'preferences', 'sync_state');
  let existing = knownRemoteSyncState;
  if (!existing) {
    try {
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        existing = parseRemoteSyncStateDoc(snap.data());
        knownRemoteSyncState = existing;
      }
    } catch (error) {
      if (isPermissionDeniedError(error)) {
        await handleFirestoreError(error, OperationType.GET, docPath);
      }
      if (isNetworkOrOfflineError(error)) return;
    }
  }

  const cleanDeviceId = sanitizeDeviceId(deviceId);
  const fieldsToWrite: Record<string, unknown> = {};
  if (patchSnapshot.readerPrefs) {
    const normalized = normalizeSyncedReaderPrefs(patchSnapshot.readerPrefs);
    if (normalized && (!existing?.readerPrefs || normalized.updatedAt >= existing.readerPrefs.updatedAt)) {
      fieldsToWrite.readerPrefs = normalized;
    }
  }
  if (patchSnapshot.ttsPrefs) {
    const normalized = normalizeSyncedTtsPrefs(patchSnapshot.ttsPrefs);
    if (normalized && (!existing?.ttsPrefs || normalized.updatedAt >= existing.ttsPrefs.updatedAt)) {
      fieldsToWrite.ttsPrefs = normalized;
    }
  }
  if (patchSnapshot.zlibraryQuota) {
    const normalized = normalizeSyncedZLibraryQuota(patchSnapshot.zlibraryQuota);
    if (normalized && Object.keys(normalized.byAccount).length > 0) {
      fieldsToWrite.zlibraryQuota = normalized;
    }
  }
  if (patchSnapshot.zlibraryTaste) {
    const normalized = normalizeSyncedZLibraryTaste(patchSnapshot.zlibraryTaste);
    if (normalized) {
      fieldsToWrite.zlibraryTaste = normalized;
    }
  }
  let mergedCurationForFlush: SyncedLibraryCurationState | undefined = existing?.libraryCuration;
  if (patchSnapshot.libraryCuration || (patchSnapshot.clearDeletedPaths && patchSnapshot.clearDeletedPaths.length > 0)) {
    const normalized = patchSnapshot.libraryCuration
      ? normalizeSyncedLibraryCuration(patchSnapshot.libraryCuration)
      : undefined;
    const clearPaths = patchSnapshot.clearDeletedPaths;
    const mergedCuration = mergeSyncedLibraryCuration(existing?.libraryCuration, normalized, {
      clearDeletedPaths: clearPaths,
    });
    if (mergedCuration && (!existing?.libraryCuration || !areSyncedLibraryCurationsEqual(mergedCuration, existing.libraryCuration))) {
      mergedCuration.updatedAt = Math.max(
        mergedCuration.updatedAt || 0,
        existing?.libraryCuration?.updatedAt || 0,
        normalized?.updatedAt || 0,
        Date.now(),
      );
      fieldsToWrite.libraryCuration = mergedCuration;
      mergedCurationForFlush = mergedCuration;
    }
  }
  if (patchSnapshot.recentEbooks) {
    const effectiveDeletedBooks: Record<string, DeletedEbookTombstone> = {
      ...(mergedCurationForFlush?.deletedBooks || {}),
    };
    const normalizedPatch = normalizeSyncedRecentEbooks(patchSnapshot.recentEbooks, {
      deletedBooks: effectiveDeletedBooks,
    });
    const mergedRecent = mergeSyncedRecentEbooks(
      existing?.recentEbooks,
      normalizedPatch,
      { deletedBooks: effectiveDeletedBooks },
    );
    if (mergedRecent && !areSyncedRecentEbooksEqual(mergedRecent, existing?.recentEbooks)) {
      fieldsToWrite.recentEbooks = mergedRecent;
    }
  }

  if (Object.keys(fieldsToWrite).length === 0) {
    // Clear keys that are already superseded by remote
    (Object.keys(patchSnapshot) as Array<keyof PendingStatePatch>).forEach((key) => {
      if (pendingStatePatch[key] === patchSnapshot[key]) {
        delete pendingStatePatch[key];
      }
    });
    return;
  }

  try {
    if (!existing) {
      await setDoc(docRef, {
        userId,
        ...fieldsToWrite,
        ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      knownRemoteSyncState = {
        userId,
        ...(fieldsToWrite as Partial<RemoteUserSyncStateDoc>),
        ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      };
    } else {
      await updateDoc(docRef, {
        ...fieldsToWrite,
        ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
        updatedAt: serverTimestamp(),
      } as { [x: string]: any });
      knownRemoteSyncState = {
        ...existing,
        ...(fieldsToWrite as Partial<RemoteUserSyncStateDoc>),
        ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      };
    }

    // Clear only keys that were not updated concurrently during flush
    (Object.keys(patchSnapshot) as Array<keyof PendingStatePatch>).forEach((key) => {
      if (pendingStatePatch[key] === patchSnapshot[key]) {
        delete pendingStatePatch[key];
      }
    });
  } catch (error) {
    if (isNetworkOrOfflineError(error)) return;
    if (isPermissionDeniedError(error)) {
      await handleFirestoreError(error, existing ? OperationType.UPDATE : OperationType.CREATE, docPath);
    }
    log.warn('[FirestoreState] Không thể lưu sync_state lên Firestore:', error);
  }
}

async function flushPendingBookmarks(userId: string, deviceId?: string): Promise<void> {
  if (pendingBookmarksByKey.size === 0) return;
  const cleanDeviceId = sanitizeDeviceId(deviceId);
  const db = getSharedFirestore();

  for (const [bookKey, entry] of Array.from(pendingBookmarksByKey.entries())) {
    if (!/^[a-f0-9]{64}$/.test(bookKey)) {
      pendingBookmarksByKey.delete(bookKey);
      continue;
    }
    const docPath = `users/${userId}/ebook_bookmarks/${bookKey}`;
    const docRef = doc(db, 'users', userId, 'ebook_bookmarks', bookKey);
    let existing = knownRemoteBookmarksByKey.get(bookKey) || null;
    if (!existing) {
      try {
        const snap = await getDoc(docRef);
        if (snap.exists()) {
          existing = parseRemoteBookmarksDoc(snap.data());
          if (existing) knownRemoteBookmarksByKey.set(bookKey, existing);
        }
      } catch (error) {
        if (isPermissionDeniedError(error)) {
          await handleFirestoreError(error, OperationType.GET, docPath);
        }
        if (isNetworkOrOfflineError(error)) continue;
      }
    }

    const mergedItems = mergeEbookBookmarks(existing?.items, entry.items).slice(0, MAX_BOOKMARKS_PER_BOOK);
    const mergedUpdatedAt = Math.max(existing?.updatedAtMs || 0, entry.updatedAtMs || Date.now());
    const cleanPath = entry.normalizedPath.slice(0, 512);

    try {
      if (!existing) {
        await setDoc(docRef, {
          userId,
          bookKey,
          normalizedPath: cleanPath,
          items: mergedItems,
          updatedAtMs: mergedUpdatedAt,
          ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(docRef, {
          normalizedPath: cleanPath,
          items: mergedItems,
          updatedAtMs: mergedUpdatedAt,
          ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
          updatedAt: serverTimestamp(),
        } as { [x: string]: any });
      }
      knownRemoteBookmarksByKey.set(bookKey, {
        userId,
        bookKey,
        normalizedPath: cleanPath,
        items: mergedItems,
        updatedAtMs: mergedUpdatedAt,
        ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}),
      });
      const currentQueued = pendingBookmarksByKey.get(bookKey);
      if (currentQueued && currentQueued.updatedAtMs <= entry.updatedAtMs) {
        pendingBookmarksByKey.delete(bookKey);
      }
    } catch (error) {
      if (isNetworkOrOfflineError(error)) continue;
      if (isPermissionDeniedError(error)) {
        await handleFirestoreError(error, existing ? OperationType.UPDATE : OperationType.CREATE, docPath);
      }
      log.warn('[FirestoreState] Không thể lưu bookmark lên Firestore:', error);
    }
  }
}

function scheduleFlushStateRetry(): void {
  const hasPending =
    Object.keys(pendingStatePatch).length > 0 || pendingBookmarksByKey.size > 0;
  if (flushStateRetryTimer !== null || !hasPending) return;
  const delayMs = computeExponentialBackoffMs(flushStateRetryAttempt, {
    baseMs: 3_000,
    maxMs: 60_000,
  });
  flushStateRetryAttempt += 1;
  flushStateRetryTimer = setTimeout(() => {
    flushStateRetryTimer = null;
    const stillPending =
      Object.keys(pendingStatePatch).length > 0 || pendingBookmarksByKey.size > 0;
    if (stillPending && !isDeviceOffline()) {
      void flushPendingFirestoreStateSync();
    }
  }, delayMs);
}

function clearFlushStateRetryTimer(): void {
  if (flushStateRetryTimer !== null) {
    clearTimeout(flushStateRetryTimer);
    flushStateRetryTimer = null;
  }
  flushStateRetryAttempt = 0;
}

export async function flushPendingFirestoreStateSync(): Promise<void> {
  if (syncStateDebounceTimer !== null) {
    clearTimeout(syncStateDebounceTimer);
    syncStateDebounceTimer = null;
  }
  if (Object.keys(pendingStatePatch).length === 0 && pendingBookmarksByKey.size === 0) {
    clearFlushStateRetryTimer();
    return;
  }
  if (isDeviceOffline()) return;

  if (flushStateInFlightPromise) {
    await flushStateInFlightPromise;
    if (Object.keys(pendingStatePatch).length === 0 && pendingBookmarksByKey.size === 0) {
      clearFlushStateRetryTimer();
      return;
    }
  }

  const run = (async () => {
    const user = await ensureFirebaseAuthUser();
    if (!user?.uid || !user.email) return;
    const identity = await getOrResolveDeviceIdentity().catch(() => null);
    const deviceId = identity?.shortDeviceId || getCachedDeviceIdSync() || undefined;
    await flushPendingSyncStateDoc(user.uid, deviceId);
    await flushPendingBookmarks(user.uid, deviceId);
    savePersistedQueue();
    if (Object.keys(pendingStatePatch).length === 0 && pendingBookmarksByKey.size === 0) {
      clearFlushStateRetryTimer();
    } else {
      scheduleFlushStateRetry();
    }
  })().finally(() => {
    if (flushStateInFlightPromise === run) {
      flushStateInFlightPromise = null;
    }
  });

  flushStateInFlightPromise = run;
  return run;
}

function scheduleFlush(immediate?: boolean): void {
  if (immediate) {
    void flushPendingFirestoreStateSync();
    return;
  }
  if (syncStateDebounceTimer !== null) return;
  syncStateDebounceTimer = setTimeout(() => {
    syncStateDebounceTimer = null;
    void flushPendingFirestoreStateSync();
  }, FIRESTORE_STATE_DEBOUNCE_MS);
}

export function queueUserSyncStatePatch(
  patch: PendingStatePatch,
  options?: { immediate?: boolean },
): void {
  let changed = false;
  if (patch.readerPrefs) {
    const normalized = normalizeSyncedReaderPrefs(patch.readerPrefs);
    if (normalized) {
      pendingStatePatch = { ...pendingStatePatch, readerPrefs: normalized };
      changed = true;
    }
  }
  if (patch.ttsPrefs) {
    const normalized = normalizeSyncedTtsPrefs(patch.ttsPrefs);
    if (normalized) {
      pendingStatePatch = { ...pendingStatePatch, ttsPrefs: normalized };
      changed = true;
    }
  }
  if (patch.zlibraryQuota) {
    const normalized = normalizeSyncedZLibraryQuota(patch.zlibraryQuota);
    if (normalized && Object.keys(normalized.byAccount).length > 0) {
      pendingStatePatch = { ...pendingStatePatch, zlibraryQuota: normalized };
      changed = true;
    }
  }
  if (patch.zlibraryTaste) {
    const normalized = normalizeSyncedZLibraryTaste(patch.zlibraryTaste);
    if (normalized) {
      pendingStatePatch = { ...pendingStatePatch, zlibraryTaste: normalized };
      changed = true;
    }
  }
  const incomingClearPaths = Array.isArray(patch.clearDeletedPaths)
    ? patch.clearDeletedPaths.map(normalizePath).filter(Boolean)
    : [];
  const normalizedIncomingCuration = patch.libraryCuration
    ? normalizeSyncedLibraryCuration(patch.libraryCuration)
    : undefined;
  if (normalizedIncomingCuration || incomingClearPaths.length > 0) {
    const incomingDeletedSet = new Set(Object.keys(normalizedIncomingCuration?.deletedBooks || {}));
    const nextClearPaths = Array.from(
      new Set([
        ...(pendingStatePatch.clearDeletedPaths || []).filter((p) => !incomingDeletedSet.has(p)),
        ...incomingClearPaths,
      ]),
    );
    const mergedPendingCuration = mergeSyncedLibraryCuration(
      pendingStatePatch.libraryCuration,
      normalizedIncomingCuration,
      { clearDeletedPaths: incomingClearPaths },
    );
    if (mergedPendingCuration) {
      pendingStatePatch = {
        ...pendingStatePatch,
        libraryCuration: mergedPendingCuration,
        ...(nextClearPaths.length > 0 ? { clearDeletedPaths: nextClearPaths } : {}),
      };
      if (nextClearPaths.length === 0) {
        delete pendingStatePatch.clearDeletedPaths;
      }
      changed = true;
    } else if (nextClearPaths.length > 0) {
      pendingStatePatch = { ...pendingStatePatch, clearDeletedPaths: nextClearPaths };
      changed = true;
    }
  }
  if (patch.recentEbooks) {
    const effectiveDeletedBooks: Record<string, DeletedEbookTombstone> = {
      ...(knownRemoteSyncState?.libraryCuration?.deletedBooks || {}),
      ...(pendingStatePatch.libraryCuration?.deletedBooks || {}),
    };
    for (const cleared of pendingStatePatch.clearDeletedPaths || []) {
      delete effectiveDeletedBooks[cleared];
    }
    const normalized = normalizeSyncedRecentEbooks(patch.recentEbooks, {
      deletedBooks: effectiveDeletedBooks,
    });
    if (normalized) {
      const merged = mergeSyncedRecentEbooks(
        pendingStatePatch.recentEbooks,
        normalized,
        { deletedBooks: effectiveDeletedBooks },
      );
      const baseline = pendingStatePatch.recentEbooks ?? knownRemoteSyncState?.recentEbooks;
      if (merged && (!areSyncedRecentEbooksEqual(merged, baseline) || !pendingStatePatch.recentEbooks && !knownRemoteSyncState?.recentEbooks)) {
        pendingStatePatch = { ...pendingStatePatch, recentEbooks: merged };
        changed = true;
      }
    }
  }
  if (!changed) return;
  savePersistedQueue();
  scheduleFlush(options?.immediate);
}

export function queueEbookBookmarksCloudSync(params: {
  relativePath: string;
  items: EbookBookmark[];
  updatedAtMs: number;
  immediate?: boolean;
}): void {
  void (async () => {
    const normalizedPath = normalizePath(params.relativePath) || normalizeProgressRelativePath(params.relativePath);
    if (!normalizedPath) return;
    const bookKey = await computeProgressBookKey(normalizedPath);
    if (!bookKey) return;
    const existingQueued = pendingBookmarksByKey.get(bookKey);
    const merged = mergeEbookBookmarks(existingQueued?.items, params.items).slice(0, MAX_BOOKMARKS_PER_BOOK);
    pendingBookmarksByKey.set(bookKey, {
      bookKey,
      normalizedPath,
      items: merged,
      updatedAtMs: Math.max(existingQueued?.updatedAtMs || 0, params.updatedAtMs || Date.now()),
    });
    savePersistedQueue();
    scheduleFlush(params.immediate);
  })();
}

export function resetFirestoreStateSyncMemoryForTest(): void {
  if (syncStateDebounceTimer !== null) {
    clearTimeout(syncStateDebounceTimer);
    syncStateDebounceTimer = null;
  }
  clearFlushStateRetryTimer();
  pendingStatePatch = {};
  pendingBookmarksByKey.clear();
  knownRemoteBookmarksByKey.clear();
  knownRemoteSyncState = null;
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(PENDING_FIRESTORE_STATE_QUEUE_KEY);
    localStorage.removeItem(READER_PREFS_STORAGE_KEY);
  }
}
