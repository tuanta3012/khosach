import { log } from './logger';

function getStorage(): Storage | null {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
      return null;
    }
    return globalThis.localStorage ?? null;
  } catch (err) {
    log.debug('[SafeStorage] localStorage unavailable:', err);
    return null;
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014
  );
}

export function getStorageItem(key: string): string | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch (err) {
    log.debug(`[SafeStorage] Failed to read "${key}":`, err);
    return null;
  }
}

export function setStorageItem(key: string, value: string): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch (err) {
    if (isQuotaExceededError(err)) {
      log.warn(`[SafeStorage] Quota exceeded while writing "${key}" (${value.length} chars).`);
    } else {
      log.debug(`[SafeStorage] Failed to write "${key}":`, err);
    }
    return false;
  }
}

export function removeStorageItem(key: string): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch (err) {
    log.debug(`[SafeStorage] Failed to remove "${key}":`, err);
    return false;
  }
}

export function readStorageJson<T>(
  key: string,
  fallback: T,
  validator?: (value: unknown) => value is T,
): T {
  const raw = getStorageItem(key);
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (validator && !validator(parsed)) {
      log.debug(`[SafeStorage] Invalid JSON schema for "${key}", using fallback.`);
      return fallback;
    }
    return parsed as T;
  } catch (err) {
    log.debug(`[SafeStorage] Failed to parse JSON for "${key}":`, err);
    return fallback;
  }
}

export function writeStorageJson<T>(key: string, value: T): boolean {
  try {
    return setStorageItem(key, JSON.stringify(value));
  } catch (err) {
    log.debug(`[SafeStorage] Failed to serialize JSON for "${key}":`, err);
    return false;
  }
}
