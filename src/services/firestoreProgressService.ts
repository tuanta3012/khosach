import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type FieldValue,
  type Unsubscribe,
} from 'firebase/firestore';
import type { EbookRecord } from '../types';
import { getCachedDeviceIdSync, getOrResolveDeviceIdentity } from '../utils/deviceIdentity';
import { log } from '../utils/logger';
import { getStorageItem, removeStorageItem, setStorageItem } from '../utils/safeStorage';
import type { ReaderAudioResumePosition, ReaderProgress } from '../utils/readerProgressStorage';
import { normalizeProgressRelativePath } from '../utils/readerProgressStorage';
import { normalizePath } from './ebookLibraryService';
import {
  computeExponentialBackoffMs,
  createResilientFirestoreSubscription,
  getSharedFirestore,
  isDeviceOffline,
  isTransientFirestoreTransportError,
} from './firebaseDb';
import { ensureFirebaseAuthUser } from './googleAuthService';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string;
    email?: string | null;
    emailVerified?: boolean;
    isAnonymous?: boolean;
    tenantId?: string | null;
    providerInfo: Array<{
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }>;
  };
}

export async function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): Promise<never> {
  const currentUser = await ensureFirebaseAuthUser().catch(() => null);
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData.map((provider: { providerId: string; displayName: string | null; email: string | null; photoURL: string | null }) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  log.error('[FirestoreProgress] Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export const ACTIVE_PROGRESS_WINDOW_LIMIT = 300;
export const COMPLETED_DOC_PRUNE_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const FIRESTORE_PROGRESS_DEBOUNCE_MS = 4_000;

const PENDING_FIRESTORE_PROGRESS_QUEUE_KEY = 'khosach_pending_firestore_progress_v1';

// Schema limits mirrored from firebase-blueprint.json (EbookReadingProgress)
const USER_ID_MAX_LEN = 128;
const NORMALIZED_PATH_MAX_LEN = 512;
const TITLE_MAX_LEN = 300;
const LOCATOR_MAX_LEN = 1024;
const DEVICE_ID_MAX_LEN = 64;
const MAX_AUDIO_CHUNK_INDEX = 100_000;
const MAX_AUDIO_TIME_SEC = 86_400;

export interface RemoteEbookProgressDoc {
  userId: string;
  bookKey: string;
  normalizedPath: string;
  format: 'epub' | 'pdf';
  title?: string;
  lastOpenedAt?: number;
  lastLocator?: string;
  lastProgress?: number;
  lastTtsLocator?: string;
  lastTtsOffset?: number;
  lastAudioChunkIndex?: number;
  lastAudioTimeSec?: number;
  lastAudioDurationSec?: number;
  lastReaderUpdatedAt: number;
  isCompleted?: boolean;
  completedAt?: number;
  hasAudioBook?: boolean;
  audioBookUpdatedAt?: number;
  audioBookUpdatedBy?: string;
  audioBookCleanupScheduledAt?: number;
  audioBookCleanedAt?: number;
  deviceId?: string;
}

export interface EbookProgressCloudSyncPayload {
  fileKey: string;
  relativePath?: string;
  bookTitle?: string;
  progress: ReaderProgress;
  immediate?: boolean;
}

export interface AudioBookStatusCloudSyncPayload {
  relativePath: string;
  format: 'epub' | 'pdf';
  bookTitle?: string;
  hasAudioBook: boolean;
  audioBookUpdatedAt: number;
  audioBookUpdatedBy?: string;
  audioBookCleanupScheduledAt?: number | null;
  audioBookCleanedAt?: number | null;
  isCompleted?: boolean;
  completedAt?: number;
  lastLocator?: string;
  lastProgress?: number;
  lastReaderUpdatedAt?: number;
  immediate?: boolean;
}

interface PendingCloudProgressEntry {
  normalizedPath: string;
  bookKey: string;
  format: 'epub' | 'pdf';
  title?: string;
  lastOpenedAt?: number;
  lastLocator?: string;
  lastProgress?: number;
  lastTtsLocator?: string;
  lastTtsOffset?: number;
  audio?: ReaderAudioResumePosition | null;
  lastReaderUpdatedAt: number;
  isCompleted?: boolean;
  completedAt?: number;
  hasAudioBook?: boolean;
  audioBookUpdatedAt?: number;
  audioBookUpdatedBy?: string;
  audioBookCleanupScheduledAt?: number | null;
  audioBookCleanedAt?: number | null;
}

const knownRemoteDocsByBookKey = new Map<string, RemoteEbookProgressDoc>();
const pendingQueueByBookKey = new Map<string, PendingCloudProgressEntry>();
const lastUploadedSignatureByBookKey = new Map<string, string>();
let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let flushRetryTimer: ReturnType<typeof setTimeout> | null = null;
let flushRetryAttempt = 0;
let flushInFlightPromise: Promise<void> | null = null;
let connectionTestedThisSession = false;

function sha256HexFallback(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return Array.from(H, (word) => word.toString(16).padStart(8, '0')).join('');
}

export async function computeProgressBookKey(rawPath: string): Promise<string> {
  const normalized = normalizePath(rawPath) || normalizeProgressRelativePath(rawPath);
  if (!normalized) return '';
  try {
    if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
      const encoded = new TextEncoder().encode(normalized);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch (err) {
    log.debug('[FirestoreProgress] crypto.subtle SHA-256 unavailable, using JS fallback:', err);
  }
  return sha256HexFallback(normalized);
}

function clampProgress(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

function clampNonNegativeNumber(value: unknown, max?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  if (max !== undefined) return Math.min(max, value);
  return value;
}

function clampString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function sanitizeDeviceId(raw: string): string | undefined {
  const cleaned = (raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, DEVICE_ID_MAX_LEN);
  return cleaned || undefined;
}

function resolveBookRelativePath(payload: { relativePath?: string; fileKey: string }): string {
  const raw = payload.relativePath?.trim()
    ? payload.relativePath
    : payload.fileKey.startsWith('rel::')
      ? payload.fileKey.slice(5)
      : '';
  return normalizePath(raw) || normalizeProgressRelativePath(raw);
}

export function hasMeaningfulReadingProgress(entry: {
  lastProgress?: number;
  lastLocator?: string;
  lastTtsLocator?: string;
  audio?: ReaderAudioResumePosition | null;
  lastAudioChunkIndex?: number;
  isCompleted?: boolean;
  hasAudioBook?: boolean;
  audioBookUpdatedAt?: number;
  audioBookCleanedAt?: number | null;
}): boolean {
  if (entry.isCompleted === true) return true;
  if (typeof entry.lastProgress === 'number' && entry.lastProgress > 0) return true;
  if (typeof entry.lastLocator === 'string' && entry.lastLocator.trim().length > 0) return true;
  if (typeof entry.lastTtsLocator === 'string' && entry.lastTtsLocator.trim().length > 0) return true;
  if (entry.audio !== undefined && entry.audio !== null) return true;
  if (typeof entry.lastAudioChunkIndex === 'number' && entry.lastAudioChunkIndex >= 0) return true;
  if (entry.hasAudioBook === true) return true;
  if (typeof entry.audioBookCleanedAt === 'number' && entry.audioBookCleanedAt > 0) return true;
  if (typeof entry.audioBookUpdatedAt === 'number' && entry.audioBookUpdatedAt > 0) return true;
  return false;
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

function loadPersistedPendingQueue(): void {
  const raw = getStorageItem(PENDING_FIRESTORE_PROGRESS_QUEUE_KEY);
  if (!raw) return;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [bookKey, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Partial<PendingCloudProgressEntry>;
      if (
        typeof item.normalizedPath !== 'string' ||
        !item.normalizedPath ||
        (item.format !== 'epub' && item.format !== 'pdf') ||
        typeof item.lastReaderUpdatedAt !== 'number'
      ) {
        continue;
      }
      const existing = pendingQueueByBookKey.get(bookKey);
      if (!existing || item.lastReaderUpdatedAt > existing.lastReaderUpdatedAt) {
        pendingQueueByBookKey.set(bookKey, {
          ...(item as PendingCloudProgressEntry),
          bookKey,
        });
      }
    }
  } catch (err) {
    log.debug('[FirestoreProgress] Ignoring malformed retry cache:', err);
  }
}

function savePersistedPendingQueue(): void {
  if (pendingQueueByBookKey.size === 0) {
    removeStorageItem(PENDING_FIRESTORE_PROGRESS_QUEUE_KEY);
    return;
  }
  try {
    const serialized = Object.fromEntries(pendingQueueByBookKey.entries());
    setStorageItem(PENDING_FIRESTORE_PROGRESS_QUEUE_KEY, JSON.stringify(serialized));
  } catch (err) {
    log.debug('[FirestoreProgress] Failed to persist pending queue:', err);
  }
}

loadPersistedPendingQueue();

function parseRemoteDoc(raw: unknown): RemoteEbookProgressDoc | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.userId !== 'string' ||
    typeof item.bookKey !== 'string' ||
    typeof item.normalizedPath !== 'string' ||
    (item.format !== 'epub' && item.format !== 'pdf') ||
    typeof item.lastReaderUpdatedAt !== 'number'
  ) {
    return null;
  }
  return {
    userId: item.userId,
    bookKey: item.bookKey,
    normalizedPath: item.normalizedPath,
    format: item.format,
    ...(typeof item.title === 'string' ? { title: item.title } : {}),
    ...(typeof item.lastOpenedAt === 'number' ? { lastOpenedAt: item.lastOpenedAt } : {}),
    ...(typeof item.lastLocator === 'string' ? { lastLocator: item.lastLocator } : {}),
    ...(typeof item.lastProgress === 'number' ? { lastProgress: item.lastProgress } : {}),
    ...(typeof item.lastTtsLocator === 'string' ? { lastTtsLocator: item.lastTtsLocator } : {}),
    ...(typeof item.lastTtsOffset === 'number' ? { lastTtsOffset: item.lastTtsOffset } : {}),
    ...(typeof item.lastAudioChunkIndex === 'number' ? { lastAudioChunkIndex: item.lastAudioChunkIndex } : {}),
    ...(typeof item.lastAudioTimeSec === 'number' ? { lastAudioTimeSec: item.lastAudioTimeSec } : {}),
    ...(typeof item.lastAudioDurationSec === 'number' ? { lastAudioDurationSec: item.lastAudioDurationSec } : {}),
    lastReaderUpdatedAt: item.lastReaderUpdatedAt,
    ...(typeof item.isCompleted === 'boolean' ? { isCompleted: item.isCompleted } : {}),
    ...(typeof item.completedAt === 'number' ? { completedAt: item.completedAt } : {}),
    ...(typeof item.hasAudioBook === 'boolean' ? { hasAudioBook: item.hasAudioBook } : {}),
    ...(typeof item.audioBookUpdatedAt === 'number' ? { audioBookUpdatedAt: item.audioBookUpdatedAt } : {}),
    ...(typeof item.audioBookUpdatedBy === 'string' ? { audioBookUpdatedBy: item.audioBookUpdatedBy } : {}),
    ...(typeof item.audioBookCleanupScheduledAt === 'number' ? { audioBookCleanupScheduledAt: item.audioBookCleanupScheduledAt } : {}),
    ...(typeof item.audioBookCleanedAt === 'number' ? { audioBookCleanedAt: item.audioBookCleanedAt } : {}),
    ...(typeof item.deviceId === 'string' ? { deviceId: item.deviceId } : {}),
  };
}

function buildEntrySignature(entry: PendingCloudProgressEntry): string {
  const audioPart = entry.audio === null
    ? 'none'
    : entry.audio
      ? `${entry.audio.chunkIndex}:${Math.round(entry.audio.timeSec)}`
      : 'keep';
  const audioBookPart = entry.hasAudioBook !== undefined
    ? `${entry.hasAudioBook ? 'ab1' : 'ab0'}:${entry.audioBookUpdatedAt || 0}:${entry.audioBookCleanupScheduledAt ?? ''}:${entry.audioBookCleanedAt ?? ''}`
    : '';
  return [
    entry.format,
    entry.lastLocator || '',
    String(Math.round((entry.lastProgress || 0) * 10_000)),
    entry.lastTtsLocator || '',
    String(entry.lastTtsOffset ?? -1),
    audioPart,
    entry.isCompleted ? 'done' : '',
    audioBookPart,
  ].join('|');
}

export async function testFirestoreConnection(): Promise<boolean> {
  if (connectionTestedThisSession) return true;
  if (isDeviceOffline()) return false;
  try {
    const db = getSharedFirestore();
    await getDocFromServer(doc(db, 'test', 'connection'));
    connectionTestedThisSession = true;
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      log.error('Please check your Firebase configuration.');
    }
    return false;
  }
}

export async function fetchEbookProgressWindow(
  windowLimit = ACTIVE_PROGRESS_WINDOW_LIMIT,
): Promise<RemoteEbookProgressDoc[]> {
  if (isDeviceOffline()) return Array.from(knownRemoteDocsByBookKey.values());
  const user = await ensureFirebaseAuthUser();
  if (!user?.uid) return Array.from(knownRemoteDocsByBookKey.values());

  const path = `users/${user.uid}/ebook_progress`;
  try {
    const q = query(
      collection(getSharedFirestore(), 'users', user.uid, 'ebook_progress'),
      orderBy('lastReaderUpdatedAt', 'desc'),
      limit(windowLimit),
    );
    const snapshot = await getDocs(q);
    const docs: RemoteEbookProgressDoc[] = [];
    snapshot.forEach((docSnap) => {
      const parsed = parseRemoteDoc(docSnap.data());
      if (parsed) {
        knownRemoteDocsByBookKey.set(parsed.bookKey, parsed);
        docs.push(parsed);
      }
    });
    return docs;
  } catch (error) {
    if (isNetworkOrOfflineError(error)) {
      return Array.from(knownRemoteDocsByBookKey.values());
    }
    return await handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchSingleEbookProgress(
  rawRelativePath: string,
): Promise<RemoteEbookProgressDoc | null> {
  const normalized = normalizePath(rawRelativePath) || normalizeProgressRelativePath(rawRelativePath);
  if (!normalized) return null;
  const bookKey = await computeProgressBookKey(normalized);
  if (!bookKey) return null;
  const cached = knownRemoteDocsByBookKey.get(bookKey) || null;
  if (isDeviceOffline()) return cached;

  const user = await ensureFirebaseAuthUser();
  if (!user?.uid) return cached;

  const path = `users/${user.uid}/ebook_progress/${bookKey}`;
  try {
    const docRef = doc(getSharedFirestore(), 'users', user.uid, 'ebook_progress', bookKey);
    const snap = await getDoc(docRef);
    if (!snap.exists()) {
      knownRemoteDocsByBookKey.delete(bookKey);
      return null;
    }
    const parsed = parseRemoteDoc(snap.data());
    if (parsed) {
      knownRemoteDocsByBookKey.set(parsed.bookKey, parsed);
    }
    return parsed;
  } catch (error) {
    if (isNetworkOrOfflineError(error)) {
      return cached;
    }
    if (isPermissionDeniedError(error)) {
      return await handleFirestoreError(error, OperationType.GET, path);
    }
    log.warn('[FirestoreProgress] Không thể đọc tiến độ sách đơn lẻ:', error);
    return cached;
  }
}

export function subscribeEbookProgressWindow(
  userId: string,
  onDocs: (docs: RemoteEbookProgressDoc[]) => void,
  onError?: (error: unknown) => void,
  windowLimit = ACTIVE_PROGRESS_WINDOW_LIMIT,
): Unsubscribe {
  const cleanUid = (userId || '').trim();
  if (!cleanUid || cleanUid.length > USER_ID_MAX_LEN) {
    return () => {};
  }
  const path = `users/${cleanUid}/ebook_progress`;
  const q = query(
    collection(getSharedFirestore(), 'users', cleanUid, 'ebook_progress'),
    orderBy('lastReaderUpdatedAt', 'desc'),
    limit(windowLimit),
  );
  return createResilientFirestoreSubscription(
    ({ onHealthy, onTransientError }) =>
      onSnapshot(
        q,
        (snapshot) => {
          onHealthy();
          const docs: RemoteEbookProgressDoc[] = [];
          snapshot.forEach((docSnap) => {
            const parsed = parseRemoteDoc(docSnap.data());
            if (parsed) {
              knownRemoteDocsByBookKey.set(parsed.bookKey, parsed);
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
          log.warn('[FirestoreProgress] Lỗi lắng nghe tiến độ đọc Firestore:', error);
          onError?.(error);
        },
      ),
    { label: 'ebook_progress' },
  );
}

/**
 * Subscribe to a single book progress doc directly so books older than the active realtime window
 * can still receive live cross-device updates when opened.
 */
export function subscribeSingleEbookProgress(
  userId: string,
  bookKey: string,
  onDoc: (docData: RemoteEbookProgressDoc | null) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  const cleanUid = (userId || '').trim();
  const cleanKey = (bookKey || '').trim().toLowerCase();
  if (!cleanUid || cleanUid.length > USER_ID_MAX_LEN || !/^[a-f0-9]{64}$/.test(cleanKey)) {
    return () => {};
  }
  const path = `users/${cleanUid}/ebook_progress/${cleanKey}`;
  const docRef = doc(getSharedFirestore(), 'users', cleanUid, 'ebook_progress', cleanKey);
  return createResilientFirestoreSubscription(
    ({ onHealthy, onTransientError }) =>
      onSnapshot(
        docRef,
        (snap) => {
          onHealthy();
          if (!snap.exists()) {
            knownRemoteDocsByBookKey.delete(cleanKey);
            onDoc(null);
            return;
          }
          const parsed = parseRemoteDoc(snap.data());
          if (parsed) {
            knownRemoteDocsByBookKey.set(parsed.bookKey, parsed);
          }
          onDoc(parsed);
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
          log.warn('[FirestoreProgress] Lỗi lắng nghe tiến độ sách đơn lẻ:', error);
          onError?.(error);
        },
      ),
    { label: `ebook_progress:${cleanKey.slice(0, 8)}` },
  );
}

async function writePendingProgressEntry(
  userId: string,
  entry: PendingCloudProgressEntry,
  deviceId: string | undefined,
): Promise<boolean> {
  if (!userId || userId.length > USER_ID_MAX_LEN || !/^[a-zA-Z0-9_-]+$/.test(userId)) {
    return false;
  }
  if (!entry.bookKey || !/^[a-f0-9]{64}$/.test(entry.bookKey)) {
    return false;
  }
  const cleanPath = clampString(entry.normalizedPath, NORMALIZED_PATH_MAX_LEN);
  if (!cleanPath) return false;

  const docPath = `users/${userId}/ebook_progress/${entry.bookKey}`;
  const docRef = doc(getSharedFirestore(), 'users', userId, 'ebook_progress', entry.bookKey);

  let existingRemote = knownRemoteDocsByBookKey.get(entry.bookKey) || null;
  if (!existingRemote) {
    try {
      const existingSnap = await getDoc(docRef);
      if (existingSnap.exists()) {
        existingRemote = parseRemoteDoc(existingSnap.data());
        if (existingRemote) {
          knownRemoteDocsByBookKey.set(entry.bookKey, existingRemote);
        }
      }
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        return await handleFirestoreError(err, OperationType.GET, docPath);
      }
      if (isNetworkOrOfflineError(err)) {
        return false;
      }
    }
  }

  // Never create a brand-new Firestore document for an unread 0% book
  if (!existingRemote && !hasMeaningfulReadingProgress(entry)) {
    return true;
  }

  const cleanTitle = clampString(entry.title, TITLE_MAX_LEN);
  const cleanLocator = clampString(entry.lastLocator, LOCATOR_MAX_LEN);
  const cleanProgress = clampProgress(entry.lastProgress);
  const cleanTtsLocator = clampString(entry.lastTtsLocator, LOCATOR_MAX_LEN);
  const cleanTtsOffset = clampNonNegativeNumber(entry.lastTtsOffset);
  const cleanOpenedAt = clampNonNegativeNumber(entry.lastOpenedAt);
  const cleanUpdatedAt = clampNonNegativeNumber(entry.lastReaderUpdatedAt) ?? Date.now();
  const cleanDeviceId = deviceId ? sanitizeDeviceId(deviceId) : undefined;

  const resolvedIsCompleted = Boolean(existingRemote?.isCompleted || entry.isCompleted);
  const resolvedCompletedAt =
    existingRemote?.completedAt !== undefined
      ? existingRemote.completedAt
      : resolvedIsCompleted
        ? clampNonNegativeNumber(entry.completedAt) ?? cleanUpdatedAt
        : undefined;

  const cleanAudioChunk =
    entry.audio && typeof entry.audio.chunkIndex === 'number'
      ? Math.min(MAX_AUDIO_CHUNK_INDEX, Math.max(0, Math.floor(entry.audio.chunkIndex)))
      : undefined;
  const cleanAudioTime =
    entry.audio
      ? clampNonNegativeNumber(entry.audio.timeSec, MAX_AUDIO_TIME_SEC)
      : undefined;
  const cleanAudioDuration =
    entry.audio?.durationSec !== undefined
      ? clampNonNegativeNumber(entry.audio.durationSec, MAX_AUDIO_TIME_SEC)
      : undefined;

  const requiredTitle = cleanTitle ?? clampString(cleanPath.split('/').pop(), TITLE_MAX_LEN) ?? 'Ebook';
  const requiredLocator = cleanLocator ?? '';
  const requiredProgress = cleanProgress ?? 0;
  const cleanHasAudioBook = typeof entry.hasAudioBook === 'boolean' ? entry.hasAudioBook : undefined;
  const cleanAudioBookUpdatedAt = clampNonNegativeNumber(entry.audioBookUpdatedAt);
  const cleanAudioBookUpdatedBy = entry.audioBookUpdatedBy ? sanitizeDeviceId(entry.audioBookUpdatedBy) : undefined;
  const cleanAudioBookCleanupScheduledAt =
    entry.audioBookCleanupScheduledAt === null
      ? null
      : clampNonNegativeNumber(entry.audioBookCleanupScheduledAt);
  const cleanAudioBookCleanedAt =
    entry.audioBookCleanedAt === null
      ? null
      : clampNonNegativeNumber(entry.audioBookCleanedAt);

  if (!existingRemote) {
    const createPayload: Record<string, unknown> = {
      userId,
      bookKey: entry.bookKey,
      normalizedPath: cleanPath,
      title: requiredTitle,
      format: entry.format,
      lastLocator: requiredLocator,
      lastProgress: requiredProgress,
      ...(cleanOpenedAt !== undefined ? { lastOpenedAt: cleanOpenedAt } : {}),
      ...(cleanTtsLocator !== undefined ? { lastTtsLocator: cleanTtsLocator } : {}),
      ...(cleanTtsOffset !== undefined ? { lastTtsOffset: cleanTtsOffset } : {}),
      ...(cleanAudioChunk !== undefined ? { lastAudioChunkIndex: cleanAudioChunk } : {}),
      ...(cleanAudioTime !== undefined ? { lastAudioTimeSec: cleanAudioTime } : {}),
      ...(cleanAudioDuration !== undefined ? { lastAudioDurationSec: cleanAudioDuration } : {}),
      lastReaderUpdatedAt: Math.max(cleanUpdatedAt, 1),
      ...(resolvedIsCompleted ? { isCompleted: true } : {}),
      ...(resolvedCompletedAt !== undefined ? { completedAt: resolvedCompletedAt } : {}),
      ...(cleanHasAudioBook !== undefined ? { hasAudioBook: cleanHasAudioBook } : {}),
      ...(cleanAudioBookUpdatedAt !== undefined ? { audioBookUpdatedAt: cleanAudioBookUpdatedAt } : {}),
      ...(cleanAudioBookUpdatedBy !== undefined ? { audioBookUpdatedBy: cleanAudioBookUpdatedBy } : {}),
      ...(typeof cleanAudioBookCleanupScheduledAt === 'number'
        ? { audioBookCleanupScheduledAt: cleanAudioBookCleanupScheduledAt }
        : {}),
      ...(typeof cleanAudioBookCleanedAt === 'number'
        ? { audioBookCleanedAt: cleanAudioBookCleanedAt }
        : {}),
      ...(cleanDeviceId !== undefined ? { deviceId: cleanDeviceId } : {}),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(docRef, createPayload);
      knownRemoteDocsByBookKey.set(entry.bookKey, {
        userId,
        bookKey: entry.bookKey,
        normalizedPath: cleanPath,
        title: requiredTitle,
        format: entry.format,
        lastLocator: requiredLocator,
        lastProgress: requiredProgress,
        ...(cleanOpenedAt !== undefined ? { lastOpenedAt: cleanOpenedAt } : {}),
        ...(cleanTtsLocator !== undefined ? { lastTtsLocator: cleanTtsLocator } : {}),
        ...(cleanTtsOffset !== undefined ? { lastTtsOffset: cleanTtsOffset } : {}),
        ...(cleanAudioChunk !== undefined ? { lastAudioChunkIndex: cleanAudioChunk } : {}),
        ...(cleanAudioTime !== undefined ? { lastAudioTimeSec: cleanAudioTime } : {}),
        ...(cleanAudioDuration !== undefined ? { lastAudioDurationSec: cleanAudioDuration } : {}),
        lastReaderUpdatedAt: Math.max(cleanUpdatedAt, 1),
        ...(resolvedIsCompleted ? { isCompleted: true } : {}),
        ...(resolvedCompletedAt !== undefined ? { completedAt: resolvedCompletedAt } : {}),
        ...(cleanHasAudioBook !== undefined ? { hasAudioBook: cleanHasAudioBook } : {}),
        ...(cleanAudioBookUpdatedAt !== undefined ? { audioBookUpdatedAt: cleanAudioBookUpdatedAt } : {}),
        ...(cleanAudioBookUpdatedBy !== undefined ? { audioBookUpdatedBy: cleanAudioBookUpdatedBy } : {}),
        ...(typeof cleanAudioBookCleanupScheduledAt === 'number'
          ? { audioBookCleanupScheduledAt: cleanAudioBookCleanupScheduledAt }
          : {}),
        ...(typeof cleanAudioBookCleanedAt === 'number'
          ? { audioBookCleanedAt: cleanAudioBookCleanedAt }
          : {}),
        ...(cleanDeviceId !== undefined ? { deviceId: cleanDeviceId } : {}),
      });
      return true;
    } catch (error) {
      if (isNetworkOrOfflineError(error)) return false;
      if (isPermissionDeniedError(error)) {
        return await handleFirestoreError(error, OperationType.CREATE, docPath);
      }
      log.warn('[FirestoreProgress] Không thể tạo tài liệu tiến độ mới:', error);
      return false;
    }
  }

  const hasNewerProgress = cleanUpdatedAt >= existingRemote.lastReaderUpdatedAt;
  const hasNewerAudioBookStatus =
    cleanHasAudioBook !== undefined &&
    (cleanAudioBookUpdatedAt ?? 0) > (existingRemote.audioBookUpdatedAt ?? 0);
  const newlyCompleted = resolvedIsCompleted && !existingRemote.isCompleted;
  const audioBookCleanupChanged =
    (typeof cleanAudioBookCleanupScheduledAt === 'number' &&
      cleanAudioBookCleanupScheduledAt !== existingRemote.audioBookCleanupScheduledAt) ||
    (cleanAudioBookCleanupScheduledAt === null &&
      existingRemote.audioBookCleanupScheduledAt !== undefined) ||
    (typeof cleanAudioBookCleanedAt === 'number' &&
      cleanAudioBookCleanedAt !== existingRemote.audioBookCleanedAt) ||
    (cleanAudioBookCleanedAt === null &&
      existingRemote.audioBookCleanedAt !== undefined);

  // Skip no-op remote update if remote timestamp is already >= local entry and no AudioBook/completion update is newer
  if (
    existingRemote.lastReaderUpdatedAt > cleanUpdatedAt &&
    !newlyCompleted &&
    !hasNewerAudioBookStatus &&
    !audioBookCleanupChanged
  ) {
    return true;
  }

  const resolvedUpdatedAt = Math.max(existingRemote.lastReaderUpdatedAt, cleanUpdatedAt);

  const updatePayload: Record<string, unknown | FieldValue> = {
    ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
    ...(cleanOpenedAt !== undefined ? { lastOpenedAt: Math.max(existingRemote.lastOpenedAt || 0, cleanOpenedAt) } : {}),
    ...(hasNewerProgress && cleanLocator !== undefined ? { lastLocator: cleanLocator } : {}),
    ...(hasNewerProgress && cleanProgress !== undefined ? { lastProgress: cleanProgress } : {}),
    ...(hasNewerProgress && cleanTtsLocator !== undefined ? { lastTtsLocator: cleanTtsLocator } : {}),
    ...(hasNewerProgress && cleanTtsOffset !== undefined ? { lastTtsOffset: cleanTtsOffset } : {}),
    ...(entry.audio === null
      ? {
          lastAudioChunkIndex: deleteField(),
          lastAudioTimeSec: deleteField(),
          lastAudioDurationSec: deleteField(),
        }
      : hasNewerProgress
        ? {
            ...(cleanAudioChunk !== undefined ? { lastAudioChunkIndex: cleanAudioChunk } : {}),
            ...(cleanAudioTime !== undefined ? { lastAudioTimeSec: cleanAudioTime } : {}),
            ...(cleanAudioDuration !== undefined ? { lastAudioDurationSec: cleanAudioDuration } : {}),
          }
        : {}),
    lastReaderUpdatedAt: resolvedUpdatedAt,
    ...(newlyCompleted ? { isCompleted: true } : {}),
    ...(resolvedCompletedAt !== undefined && existingRemote.completedAt === undefined
      ? { completedAt: resolvedCompletedAt }
      : {}),
    ...(hasNewerAudioBookStatus || (cleanHasAudioBook !== undefined && existingRemote.hasAudioBook === undefined)
      ? {
          hasAudioBook: cleanHasAudioBook,
          ...(cleanAudioBookUpdatedAt !== undefined ? { audioBookUpdatedAt: cleanAudioBookUpdatedAt } : {}),
          ...(cleanAudioBookUpdatedBy !== undefined ? { audioBookUpdatedBy: cleanAudioBookUpdatedBy } : {}),
        }
      : {}),
    ...(cleanAudioBookCleanupScheduledAt === null
      ? { audioBookCleanupScheduledAt: deleteField() }
      : typeof cleanAudioBookCleanupScheduledAt === 'number'
        ? { audioBookCleanupScheduledAt: cleanAudioBookCleanupScheduledAt }
        : {}),
    ...(cleanAudioBookCleanedAt === null
      ? { audioBookCleanedAt: deleteField() }
      : typeof cleanAudioBookCleanedAt === 'number'
        ? { audioBookCleanedAt: cleanAudioBookCleanedAt }
        : {}),
    ...(cleanDeviceId !== undefined ? { deviceId: cleanDeviceId } : {}),
    updatedAt: serverTimestamp(),
  };

  try {
    await updateDoc(docRef, updatePayload as { [x: string]: any });
    knownRemoteDocsByBookKey.set(entry.bookKey, {
      ...existingRemote,
      ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
      ...(cleanOpenedAt !== undefined ? { lastOpenedAt: Math.max(existingRemote.lastOpenedAt || 0, cleanOpenedAt) } : {}),
      ...(hasNewerProgress && cleanLocator !== undefined ? { lastLocator: cleanLocator } : {}),
      ...(hasNewerProgress && cleanProgress !== undefined ? { lastProgress: cleanProgress } : {}),
      ...(hasNewerProgress && cleanTtsLocator !== undefined ? { lastTtsLocator: cleanTtsLocator } : {}),
      ...(hasNewerProgress && cleanTtsOffset !== undefined ? { lastTtsOffset: cleanTtsOffset } : {}),
      ...(entry.audio === null
        ? {
            lastAudioChunkIndex: undefined,
            lastAudioTimeSec: undefined,
            lastAudioDurationSec: undefined,
          }
        : hasNewerProgress
          ? {
              ...(cleanAudioChunk !== undefined ? { lastAudioChunkIndex: cleanAudioChunk } : {}),
              ...(cleanAudioTime !== undefined ? { lastAudioTimeSec: cleanAudioTime } : {}),
              ...(cleanAudioDuration !== undefined ? { lastAudioDurationSec: cleanAudioDuration } : {}),
            }
          : {}),
      lastReaderUpdatedAt: resolvedUpdatedAt,
      ...(resolvedIsCompleted ? { isCompleted: true } : {}),
      ...(resolvedCompletedAt !== undefined ? { completedAt: resolvedCompletedAt } : {}),
      ...(hasNewerAudioBookStatus || (cleanHasAudioBook !== undefined && existingRemote.hasAudioBook === undefined)
        ? {
            hasAudioBook: cleanHasAudioBook,
            ...(cleanAudioBookUpdatedAt !== undefined ? { audioBookUpdatedAt: cleanAudioBookUpdatedAt } : {}),
            ...(cleanAudioBookUpdatedBy !== undefined ? { audioBookUpdatedBy: cleanAudioBookUpdatedBy } : {}),
          }
        : {}),
      ...(cleanAudioBookCleanupScheduledAt === null
        ? { audioBookCleanupScheduledAt: undefined }
        : typeof cleanAudioBookCleanupScheduledAt === 'number'
          ? { audioBookCleanupScheduledAt: cleanAudioBookCleanupScheduledAt }
          : {}),
      ...(cleanAudioBookCleanedAt === null
        ? { audioBookCleanedAt: undefined }
        : typeof cleanAudioBookCleanedAt === 'number'
          ? { audioBookCleanedAt: cleanAudioBookCleanedAt }
          : {}),
      ...(cleanDeviceId !== undefined ? { deviceId: cleanDeviceId } : {}),
    });
    return true;
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
    if (code === 'not-found') {
      knownRemoteDocsByBookKey.delete(entry.bookKey);
      return writePendingProgressEntry(userId, entry, deviceId);
    }
    if (isNetworkOrOfflineError(error)) return false;
    if (isPermissionDeniedError(error)) {
      return await handleFirestoreError(error, OperationType.UPDATE, docPath);
    }
    log.warn('[FirestoreProgress] Không thể cập nhật tiến độ đọc lên Firestore:', error);
    return false;
  }
}

export async function pruneOldCompletedProgressDocs(
  userId: string,
  docs?: RemoteEbookProgressDoc[],
  now = Date.now(),
): Promise<number> {
  if (isDeviceOffline()) return 0;
  const sourceDocs = docs || Array.from(knownRemoteDocsByBookKey.values());
  if (sourceDocs.length < ACTIVE_PROGRESS_WINDOW_LIMIT) return 0;

  const pruneCandidates = sourceDocs
    .filter((item) => {
      if (item.isCompleted !== true) return false;
      const latestActivity = Math.max(item.completedAt || 0, item.lastReaderUpdatedAt || 0);
      return latestActivity > 0 && now - latestActivity > COMPLETED_DOC_PRUNE_AGE_MS;
    })
    .sort((left, right) => left.lastReaderUpdatedAt - right.lastReaderUpdatedAt);

  if (pruneCandidates.length === 0) return 0;
  let deleted = 0;
  const db = getSharedFirestore();
  for (const candidate of pruneCandidates.slice(0, 20)) {
    const docPath = `users/${userId}/ebook_progress/${candidate.bookKey}`;
    try {
      await deleteDoc(doc(db, 'users', userId, 'ebook_progress', candidate.bookKey));
      knownRemoteDocsByBookKey.delete(candidate.bookKey);
      deleted += 1;
    } catch (error) {
      if (isPermissionDeniedError(error)) {
        await handleFirestoreError(error, OperationType.DELETE, docPath);
      }
      break;
    }
  }
  return deleted;
}

function scheduleFlushRetry(): void {
  if (flushRetryTimer !== null || pendingQueueByBookKey.size === 0) return;
  const delayMs = computeExponentialBackoffMs(flushRetryAttempt, {
    baseMs: 3_000,
    maxMs: 60_000,
  });
  flushRetryAttempt += 1;
  flushRetryTimer = setTimeout(() => {
    flushRetryTimer = null;
    if (pendingQueueByBookKey.size > 0 && !isDeviceOffline()) {
      void flushPendingFirestoreProgressSync();
    }
  }, delayMs);
}

function clearFlushRetryTimer(): void {
  if (flushRetryTimer !== null) {
    clearTimeout(flushRetryTimer);
    flushRetryTimer = null;
  }
  flushRetryAttempt = 0;
}

export async function flushPendingFirestoreProgressSync(): Promise<void> {
  if (syncDebounceTimer !== null) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }
  if (pendingQueueByBookKey.size === 0) {
    clearFlushRetryTimer();
    return;
  }
  if (isDeviceOffline()) return;

  if (flushInFlightPromise) {
    await flushInFlightPromise;
    if (pendingQueueByBookKey.size === 0) {
      clearFlushRetryTimer();
      return;
    }
  }

  const run = (async () => {
    const user = await ensureFirebaseAuthUser();
    if (!user?.uid || !user.email) {
      return;
    }
    const deviceIdentity = await getOrResolveDeviceIdentity().catch(() => null);
    const deviceId = deviceIdentity?.shortDeviceId || getCachedDeviceIdSync() || undefined;

    let anyFailed = false;
    const batchEntries = Array.from(pendingQueueByBookKey.entries());
    for (const [bookKey, entry] of batchEntries) {
      const ok = await writePendingProgressEntry(user.uid, entry, deviceId);
      if (ok) {
        const currentQueued = pendingQueueByBookKey.get(bookKey);
        if (currentQueued && currentQueued.lastReaderUpdatedAt <= entry.lastReaderUpdatedAt) {
          pendingQueueByBookKey.delete(bookKey);
          lastUploadedSignatureByBookKey.set(bookKey, buildEntrySignature(entry));
        }
      } else {
        anyFailed = true;
      }
    }
    savePersistedPendingQueue();

    if (pendingQueueByBookKey.size === 0) {
      clearFlushRetryTimer();
    } else if (anyFailed) {
      scheduleFlushRetry();
    }

    if (knownRemoteDocsByBookKey.size >= ACTIVE_PROGRESS_WINDOW_LIMIT) {
      void pruneOldCompletedProgressDocs(user.uid).catch(() => undefined);
    }
  })().finally(() => {
    if (flushInFlightPromise === run) {
      flushInFlightPromise = null;
    }
  });

  flushInFlightPromise = run;
  return run;
}

export function queueEbookProgressCloudSync(event: EbookProgressCloudSyncPayload): void {
  void (async () => {
    const format = event.progress.format === 'pdf' ? 'pdf' : event.progress.format === 'epub' ? 'epub' : null;
    if (!format) return;
    const normalizedPath = resolveBookRelativePath(event);
    if (!normalizedPath) return;
    const bookKey = await computeProgressBookKey(normalizedPath);
    if (!bookKey) return;

    const entry: PendingCloudProgressEntry = {
      normalizedPath,
      bookKey,
      format,
      ...(event.bookTitle ? { title: event.bookTitle } : {}),
      ...(event.progress.lastOpenedAt !== undefined ? { lastOpenedAt: event.progress.lastOpenedAt } : {}),
      ...(event.progress.locator ? { lastLocator: event.progress.locator } : {}),
      ...(Number.isFinite(event.progress.progress) ? { lastProgress: event.progress.progress } : {}),
      ...(event.progress.tts?.locator ? { lastTtsLocator: event.progress.tts.locator } : {}),
      ...(event.progress.tts?.offset !== undefined ? { lastTtsOffset: event.progress.tts.offset } : {}),
      ...(event.progress.audio !== undefined ? { audio: event.progress.audio } : {}),
      lastReaderUpdatedAt: event.progress.updatedAt || Date.now(),
      ...(event.progress.isCompleted !== undefined ? { isCompleted: event.progress.isCompleted } : {}),
      ...(event.progress.completedAt !== undefined ? { completedAt: event.progress.completedAt } : {}),
    };

    const existingRemote = knownRemoteDocsByBookKey.get(bookKey);
    if (!existingRemote && !hasMeaningfulReadingProgress(entry)) {
      return;
    }

    const signature = buildEntrySignature(entry);
    if (!event.immediate && !pendingQueueByBookKey.has(bookKey) && lastUploadedSignatureByBookKey.get(bookKey) === signature) {
      return;
    }

    pendingQueueByBookKey.set(bookKey, {
      ...pendingQueueByBookKey.get(bookKey),
      ...entry,
    });
    savePersistedPendingQueue();

    if (event.immediate) {
      await flushPendingFirestoreProgressSync();
      return;
    }

    if (syncDebounceTimer !== null) return;
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      void flushPendingFirestoreProgressSync();
    }, FIRESTORE_PROGRESS_DEBOUNCE_MS);
  })();
}

export function queueAudioBookStatusCloudSync(event: AudioBookStatusCloudSyncPayload): void {
  void (async () => {
    const normalizedPath = normalizePath(event.relativePath) || normalizeProgressRelativePath(event.relativePath);
    if (!normalizedPath) return;
    const bookKey = await computeProgressBookKey(normalizedPath);
    if (!bookKey) return;

    const existingQueued = pendingQueueByBookKey.get(bookKey);
    const entry: PendingCloudProgressEntry = {
      ...existingQueued,
      normalizedPath,
      bookKey,
      format: event.format,
      ...(event.bookTitle ? { title: event.bookTitle } : {}),
      ...(event.lastLocator !== undefined && !existingQueued?.lastLocator ? { lastLocator: event.lastLocator } : {}),
      ...(event.lastProgress !== undefined && existingQueued?.lastProgress === undefined
        ? { lastProgress: event.lastProgress }
        : {}),
      lastReaderUpdatedAt: Math.max(
        existingQueued?.lastReaderUpdatedAt || 0,
        event.lastReaderUpdatedAt || 0,
        event.audioBookUpdatedAt || 0,
        1,
      ),
      ...(event.isCompleted ? { isCompleted: true } : {}),
      ...(event.completedAt !== undefined ? { completedAt: event.completedAt } : {}),
      hasAudioBook: event.hasAudioBook,
      audioBookUpdatedAt: event.audioBookUpdatedAt,
      ...(event.audioBookUpdatedBy ? { audioBookUpdatedBy: event.audioBookUpdatedBy } : {}),
      ...(event.audioBookCleanupScheduledAt !== undefined
        ? { audioBookCleanupScheduledAt: event.audioBookCleanupScheduledAt }
        : {}),
      ...(event.audioBookCleanedAt !== undefined
        ? { audioBookCleanedAt: event.audioBookCleanedAt }
        : {}),
    };

    pendingQueueByBookKey.set(bookKey, entry);
    savePersistedPendingQueue();

    if (event.immediate !== false) {
      await flushPendingFirestoreProgressSync();
      return;
    }

    if (syncDebounceTimer !== null) return;
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      void flushPendingFirestoreProgressSync();
    }, FIRESTORE_PROGRESS_DEBOUNCE_MS);
  })();
}

export async function deleteEbookProgressFromFirestore(rawRelativePath: string): Promise<void> {
  const normalized = normalizePath(rawRelativePath) || normalizeProgressRelativePath(rawRelativePath);
  if (!normalized) return;
  const bookKey = await computeProgressBookKey(normalized);
  if (!bookKey) return;

  pendingQueueByBookKey.delete(bookKey);
  knownRemoteDocsByBookKey.delete(bookKey);
  lastUploadedSignatureByBookKey.delete(bookKey);
  savePersistedPendingQueue();

  if (isDeviceOffline()) return;
  const user = await ensureFirebaseAuthUser();
  if (!user?.uid || !user.email) return;

  const docPath = `users/${user.uid}/ebook_progress/${bookKey}`;
  try {
    await deleteDoc(doc(getSharedFirestore(), 'users', user.uid, 'ebook_progress', bookKey));
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      await handleFirestoreError(error, OperationType.DELETE, docPath);
    }
    if (!isNetworkOrOfflineError(error)) {
      log.warn('[FirestoreProgress] Không thể xóa tiến độ đọc trên Firestore:', error);
    }
  }
}

export interface ProgressResolutionCandidate {
  source: 'indexeddb' | 'library' | 'firestore';
  locator: string;
  progress: number;
  updatedAt: number;
  lastOpenedAt?: number;
  tts?: { locator: string; offset: number };
  audio?: ReaderAudioResumePosition | null;
  isCompleted?: boolean;
  completedAt?: number;
}

export function pickLatestReaderProgress(params: {
  format: 'epub' | 'pdf';
  indexedDb?: ReaderProgress | null;
  libraryBook?: EbookRecord | null;
  firestoreDoc?: RemoteEbookProgressDoc | null;
}): ProgressResolutionCandidate | null {
  const candidates: ProgressResolutionCandidate[] = [];

  if (params.indexedDb && params.indexedDb.format === params.format) {
    candidates.push({
      source: 'indexeddb',
      locator: params.indexedDb.locator || '',
      progress: params.indexedDb.progress || 0,
      updatedAt: Math.max(0, params.indexedDb.updatedAt || 0),
      ...(params.indexedDb.lastOpenedAt ? { lastOpenedAt: params.indexedDb.lastOpenedAt } : {}),
      ...(params.indexedDb.tts ? { tts: params.indexedDb.tts } : {}),
      ...(params.indexedDb.audio !== undefined ? { audio: params.indexedDb.audio } : {}),
      ...(params.indexedDb.isCompleted ? { isCompleted: true } : {}),
      ...(params.indexedDb.completedAt ? { completedAt: params.indexedDb.completedAt } : {}),
    });
  }

  if (params.libraryBook && params.libraryBook.format === params.format) {
    const audio: ReaderAudioResumePosition | null | undefined =
      typeof params.libraryBook.lastAudioChunkIndex === 'number' &&
      typeof params.libraryBook.lastAudioTimeSec === 'number'
        ? {
            chunkIndex: params.libraryBook.lastAudioChunkIndex,
            timeSec: params.libraryBook.lastAudioTimeSec,
            ...(params.libraryBook.lastAudioDurationSec !== undefined
              ? { durationSec: params.libraryBook.lastAudioDurationSec }
              : {}),
            updatedAt: params.libraryBook.lastReaderUpdatedAt || params.libraryBook.lastOpenedAt || 0,
          }
        : undefined;
    const tts = params.libraryBook.lastTtsLocator
      ? { locator: params.libraryBook.lastTtsLocator, offset: params.libraryBook.lastTtsOffset || 0 }
      : undefined;
    const updatedAt = Math.max(0, params.libraryBook.lastReaderUpdatedAt || 0);
    if (
      updatedAt > 0 ||
      params.libraryBook.lastLocator ||
      tts ||
      audio ||
      params.libraryBook.isCompleted
    ) {
      candidates.push({
        source: 'library',
        locator: params.libraryBook.lastLocator || '',
        progress: params.libraryBook.lastProgress || 0,
        updatedAt,
        ...(params.libraryBook.lastOpenedAt ? { lastOpenedAt: params.libraryBook.lastOpenedAt } : {}),
        ...(tts ? { tts } : {}),
        ...(audio ? { audio } : {}),
        ...(params.libraryBook.isCompleted ? { isCompleted: true } : {}),
        ...(params.libraryBook.completedAt ? { completedAt: params.libraryBook.completedAt } : {}),
      });
    }
  }

  if (params.firestoreDoc && params.firestoreDoc.format === params.format) {
    const audio: ReaderAudioResumePosition | null | undefined =
      typeof params.firestoreDoc.lastAudioChunkIndex === 'number' &&
      typeof params.firestoreDoc.lastAudioTimeSec === 'number'
        ? {
            chunkIndex: params.firestoreDoc.lastAudioChunkIndex,
            timeSec: params.firestoreDoc.lastAudioTimeSec,
            ...(params.firestoreDoc.lastAudioDurationSec !== undefined
              ? { durationSec: params.firestoreDoc.lastAudioDurationSec }
              : {}),
            updatedAt: params.firestoreDoc.lastReaderUpdatedAt || 0,
          }
        : undefined;
    const tts = params.firestoreDoc.lastTtsLocator
      ? { locator: params.firestoreDoc.lastTtsLocator, offset: params.firestoreDoc.lastTtsOffset || 0 }
      : undefined;
    candidates.push({
      source: 'firestore',
      locator: params.firestoreDoc.lastLocator || '',
      progress: params.firestoreDoc.lastProgress || 0,
      updatedAt: Math.max(0, params.firestoreDoc.lastReaderUpdatedAt || 0),
      ...(params.firestoreDoc.lastOpenedAt ? { lastOpenedAt: params.firestoreDoc.lastOpenedAt } : {}),
      ...(tts ? { tts } : {}),
      ...(audio ? { audio } : {}),
      ...(params.firestoreDoc.isCompleted ? { isCompleted: true } : {}),
      ...(params.firestoreDoc.completedAt ? { completedAt: params.firestoreDoc.completedAt } : {}),
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    const rank = { firestore: 3, library: 2, indexeddb: 1 } as const;
    return rank[right.source] - rank[left.source];
  });

  const winner = candidates[0];
  const anyCompleted = candidates.some((c) => c.isCompleted === true);
  const completedCandidates = candidates
    .map((c) => c.completedAt)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  const maxOpenedAt = Math.max(0, ...candidates.map((c) => c.lastOpenedAt || 0));

  let resolvedLocator = winner.locator;
  let resolvedProgress = winner.progress;
  if (!resolvedLocator) {
    const fallbackWithLocator = candidates.find((c) => Boolean(c.locator));
    if (fallbackWithLocator) {
      resolvedLocator = fallbackWithLocator.locator;
      if (!resolvedProgress && fallbackWithLocator.progress > 0) {
        resolvedProgress = fallbackWithLocator.progress;
      }
    }
  }

  const resolvedTts =
    winner.tts ??
    candidates.find((c) => c.tts && (!resolvedLocator || c.tts.locator === resolvedLocator))?.tts;

  // Respect explicit audio === null (manual reset/clear) on the winning record;
  // otherwise keep the newest non-null audio resume position from any source.
  const resolvedAudio =
    winner.audio !== undefined
      ? winner.audio
      : candidates.find((c) => c.audio !== undefined && c.audio !== null)?.audio;

  return {
    ...winner,
    locator: resolvedLocator,
    progress: resolvedProgress,
    ...(resolvedTts ? { tts: resolvedTts } : {}),
    ...(resolvedAudio !== undefined ? { audio: resolvedAudio } : {}),
    ...(maxOpenedAt > 0 ? { lastOpenedAt: maxOpenedAt } : {}),
    ...(anyCompleted ? { isCompleted: true } : {}),
    ...(anyCompleted && completedCandidates.length > 0 ? { completedAt: Math.min(...completedCandidates) } : {}),
  };
}

export async function seedRecentEbookProgressToFirestore(
  books: EbookRecord[],
  now = Date.now(),
): Promise<number> {
  if (isDeviceOffline() || books.length === 0) return 0;
  const user = await ensureFirebaseAuthUser();
  if (!user?.uid || !user.email) return 0;

  const cutoff = now - COMPLETED_DOC_PRUNE_AGE_MS;
  const candidates = books
    .filter((book) => {
      if (!hasMeaningfulReadingProgress(book)) return false;
      const activityAt = Math.max(book.lastReaderUpdatedAt || 0, book.lastOpenedAt || 0, book.completedAt || 0);
      return activityAt >= cutoff;
    })
    .sort((left, right) => {
      const rTime = Math.max(right.lastReaderUpdatedAt || 0, right.lastOpenedAt || 0);
      const lTime = Math.max(left.lastReaderUpdatedAt || 0, left.lastOpenedAt || 0);
      return rTime - lTime;
    })
    .slice(0, ACTIVE_PROGRESS_WINDOW_LIMIT);

  if (candidates.length === 0) return 0;

  let queued = 0;
  for (const book of candidates) {
    const normalizedPath = normalizePath(book.filePath) || normalizeProgressRelativePath(book.filePath);
    if (!normalizedPath) continue;
    const bookKey = await computeProgressBookKey(normalizedPath);
    if (!bookKey) continue;

    const existingRemote = knownRemoteDocsByBookKey.get(bookKey);
    const localUpdatedAt = Math.max(book.lastReaderUpdatedAt || 0, book.lastOpenedAt || 0, 1);
    const localAudioBookUpdatedAt = Math.max(book.audioBookUpdatedAt || 0, book.audioBookCleanedAt || 0);
    const remoteAudioBookUpdatedAt = Math.max(
      existingRemote?.audioBookUpdatedAt || 0,
      existingRemote?.audioBookCleanedAt || 0,
    );
    const needsAudioBookSync =
      book.hasAudioBook !== undefined &&
      (existingRemote?.hasAudioBook === undefined || localAudioBookUpdatedAt > remoteAudioBookUpdatedAt);
    if (existingRemote && existingRemote.lastReaderUpdatedAt >= localUpdatedAt && !needsAudioBookSync) {
      continue;
    }

    const audio: ReaderAudioResumePosition | undefined =
      typeof book.lastAudioChunkIndex === 'number' && typeof book.lastAudioTimeSec === 'number'
        ? {
            chunkIndex: book.lastAudioChunkIndex,
            timeSec: book.lastAudioTimeSec,
            ...(book.lastAudioDurationSec !== undefined
              ? { durationSec: book.lastAudioDurationSec }
              : {}),
            updatedAt: localUpdatedAt,
          }
        : undefined;

    pendingQueueByBookKey.set(bookKey, {
      normalizedPath,
      bookKey,
      format: book.format,
      title: book.title,
      ...(book.lastOpenedAt ? { lastOpenedAt: book.lastOpenedAt } : {}),
      ...(book.lastLocator ? { lastLocator: book.lastLocator } : {}),
      ...(book.lastProgress !== undefined ? { lastProgress: book.lastProgress } : {}),
      ...(book.lastTtsLocator ? { lastTtsLocator: book.lastTtsLocator } : {}),
      ...(book.lastTtsOffset !== undefined ? { lastTtsOffset: book.lastTtsOffset } : {}),
      ...(audio ? { audio } : {}),
      lastReaderUpdatedAt: localUpdatedAt,
      ...(book.isCompleted ? { isCompleted: true } : {}),
      ...(book.completedAt ? { completedAt: book.completedAt } : {}),
      ...(book.hasAudioBook !== undefined ? { hasAudioBook: book.hasAudioBook } : {}),
      ...(book.audioBookUpdatedAt !== undefined ? { audioBookUpdatedAt: book.audioBookUpdatedAt } : {}),
      ...(book.audioBookUpdatedBy ? { audioBookUpdatedBy: book.audioBookUpdatedBy } : {}),
      ...(book.audioBookCleanupScheduledAt !== undefined
        ? { audioBookCleanupScheduledAt: book.audioBookCleanupScheduledAt }
        : {}),
      ...(book.audioBookCleanedAt !== undefined ? { audioBookCleanedAt: book.audioBookCleanedAt } : {}),
    });
    queued += 1;
  }

  if (queued > 0) {
    savePersistedPendingQueue();
    await flushPendingFirestoreProgressSync();
  }
  return queued;
}

export function resetFirestoreProgressMemoryForTest(): void {
  if (syncDebounceTimer !== null) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = null;
  }
  clearFlushRetryTimer();
  pendingQueueByBookKey.clear();
  knownRemoteDocsByBookKey.clear();
  lastUploadedSignatureByBookKey.clear();
  connectionTestedThisSession = false;
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(PENDING_FIRESTORE_PROGRESS_QUEUE_KEY);
  }
}

