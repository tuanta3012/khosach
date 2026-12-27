import { getApps, getApp, initializeApp } from 'firebase/app';
import {
  disableNetwork,
  enableNetwork,
  Firestore,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { log } from '../utils/logger';

export const FIRESTORE_DATABASE_ID =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-khosach-0ef0f956-9e92-4b96-aab6-0adefe2a1acc';

const RECONNECT_COOLDOWN_MS = 10_000;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

let cachedDb: Firestore | null = null;
let lastReconnectAt = 0;
let reconnectInFlight: Promise<void> | null = null;

export function getFirebaseAppInstance() {
  return getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
}

/**
 * Khởi tạo lười (lazy) và dùng chung 1 Firestore instance duy nhất với:
 * - persistentLocalCache để chịu mất mạng & chuyển Foreground/Background trên Capacitor Android WebView
 * - experimentalForceLongPolling để tránh lỗi bắt tay WebChannel RPC (`code=unavailable`) trên iframe/proxy/WebView
 */
export function getSharedFirestore(): Firestore {
  if (cachedDb) return cachedDb;
  const app = getFirebaseAppInstance();
  const canUsePersistentCache =
    typeof window !== 'undefined' && typeof indexedDB !== 'undefined';

  if (canUsePersistentCache) {
    try {
      cachedDb = initializeFirestore(
        app,
        {
          localCache: persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
          }),
          experimentalForceLongPolling: true,
          ignoreUndefinedProperties: true,
        },
        FIRESTORE_DATABASE_ID,
      );
      return cachedDb;
    } catch (persistErr) {
      log.warn(
        '[Firestore] Không bật được persistentLocalCache, chuyển sang cấu hình bộ nhớ tạm:',
        persistErr,
      );
    }
  }

  try {
    cachedDb = initializeFirestore(
      app,
      {
        localCache: memoryLocalCache(),
        experimentalForceLongPolling: true,
        ignoreUndefinedProperties: true,
      },
      FIRESTORE_DATABASE_ID,
    );
  } catch {
    cachedDb = getFirestore(app, FIRESTORE_DATABASE_ID);
  }
  return cachedDb;
}

export function isDeviceOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/**
 * Phân loại lỗi mạng / RPC WebChannel tạm thời (Write / Listen stream transport errored)
 * để tự động retry ngầm với Exponential Backoff mà không ngắt đồng bộ.
 */
export function isTransientFirestoreTransportError(error: unknown): boolean {
  if (isDeviceOffline()) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '').toLowerCase()
      : '';
  if (code === 'permission-denied' || code === 'unauthenticated' || code === 'invalid-argument') {
    return false;
  }
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'resource-exhausted' ||
    code === 'aborted' ||
    code === 'internal' ||
    code === 'failed-precondition' ||
    /webchannel|transport\s+errored|stream\s+transport|offline|unavailable|network|failed\s+to\s+fetch|timed?\s*out|client\s+is\s+offline|connection\s+(lost|reset|closed|aborted)|deadline/i.test(
      message,
    )
  );
}

/**
 * Tính thời gian chờ Exponential Backoff (ms), có jitter nhẹ để tránh dồn request khi mạng phục hồi.
 */
export function computeExponentialBackoffMs(
  attempt: number,
  options?: { baseMs?: number; maxMs?: number; jitterRatio?: number; random?: () => number },
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const baseMs = options?.baseMs ?? BASE_BACKOFF_MS;
  const maxMs = options?.maxMs ?? MAX_BACKOFF_MS;
  const jitterRatio = options?.jitterRatio ?? 0.2;
  const randomFn = options?.random ?? Math.random;
  const raw = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  if (jitterRatio <= 0) return Math.round(raw);
  const offset = (randomFn() * 2 - 1) * jitterRatio * raw;
  return Math.max(250, Math.round(Math.min(maxMs, raw + offset)));
}

export async function setFirestoreNetworkEnabled(enabled: boolean): Promise<void> {
  if (!cachedDb) return;
  try {
    if (enabled) {
      await enableNetwork(cachedDb);
    } else {
      await disableNetwork(cachedDb);
    }
  } catch (error) {
    if (!isTransientFirestoreTransportError(error)) {
      log.warn('[Firestore] Không thể chuyển trạng thái mạng Firestore:', error);
    }
  }
}

/**
 * Làm mới kết nối Firestore một cách an toàn khi thiết bị quay lại Foreground hoặc có mạng lại.
 * Có cooldown để tránh lặp disable/enable quá dày.
 */
export async function reconnectFirestoreNetwork(force = false): Promise<void> {
  if (!cachedDb || isDeviceOffline()) return;
  const now = Date.now();
  if (!force && now - lastReconnectAt < RECONNECT_COOLDOWN_MS) return;
  if (reconnectInFlight) return reconnectInFlight;
  lastReconnectAt = now;

  const task = (async () => {
    try {
      await enableNetwork(cachedDb!);
    } catch (error) {
      if (!isTransientFirestoreTransportError(error)) {
        log.warn('[Firestore] Làm mới kết nối Firestore gặp lỗi:', error);
      }
    }
  })().finally(() => {
    if (reconnectInFlight === task) reconnectInFlight = null;
  });

  reconnectInFlight = task;
  return task;
}

/**
 * Bọc đăng ký listener Firestore (`onSnapshot`) với cơ chế tự động đăng ký lại (auto-resubscribe)
 * theo Exponential Backoff khi gặp lỗi WebChannelConnection RPC hoặc mất mạng tạm thời.
 */
export function createResilientFirestoreSubscription(
  attach: (controls: {
    onHealthy: () => void;
    onTransientError: (error: unknown) => boolean;
  }) => Unsubscribe,
  options?: {
    label?: string;
    baseMs?: number;
    maxMs?: number;
  },
): Unsubscribe {
  let disposed = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeUnsub: Unsubscribe | null = null;
  let onlineHandler: (() => void) | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const clearOnlineListener = () => {
    if (onlineHandler && typeof window !== 'undefined') {
      window.removeEventListener('online', onlineHandler);
      onlineHandler = null;
    }
  };

  const cleanupCurrent = () => {
    if (activeUnsub) {
      try {
        activeUnsub();
      } catch {
        // ignore unsubscribe errors on already-broken streams
      }
      activeUnsub = null;
    }
  };

  const start = () => {
    if (disposed) return;
    clearRetryTimer();
    clearOnlineListener();
    cleanupCurrent();

    activeUnsub = attach({
      onHealthy: () => {
        attempt = 0;
      },
      onTransientError: (error: unknown) => {
        if (disposed || !isTransientFirestoreTransportError(error)) {
          return false;
        }
        cleanupCurrent();
        if (isDeviceOffline() && typeof window !== 'undefined') {
          clearRetryTimer();
          clearOnlineListener();
          onlineHandler = () => {
            clearOnlineListener();
            if (!disposed) {
              attempt = 0;
              void reconnectFirestoreNetwork(true).finally(() => {
                if (!disposed) start();
              });
            }
          };
          window.addEventListener('online', onlineHandler, { once: true });
          log.debug(
            `[Firestore] ${options?.label || 'listener'} đang ngoại tuyến, sẽ tự kết nối lại khi có mạng.`,
          );
          return true;
        }
        const delayMs = computeExponentialBackoffMs(attempt, {
          baseMs: options?.baseMs ?? BASE_BACKOFF_MS,
          maxMs: options?.maxMs ?? MAX_BACKOFF_MS,
        });
        attempt += 1;
        log.debug(
          `[Firestore] ${options?.label || 'listener'} gặp lỗi kết nối tạm thời, thử lại sau ${delayMs}ms (lần ${attempt}).`,
        );
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (!disposed) {
            void reconnectFirestoreNetwork().finally(() => {
              if (!disposed) start();
            });
          }
        }, delayMs);
        return true;
      },
    });
  };

  start();

  return () => {
    disposed = true;
    clearRetryTimer();
    clearOnlineListener();
    cleanupCurrent();
  };
}

