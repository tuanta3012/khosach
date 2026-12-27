import type { PdfOcrCacheRecord } from './audioBookPdfExtractor';

const DB_NAME = 'khosach_pdf_ocr_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'caches';
const MAX_MEMORY_ENTRIES = 12;

const memoryCache = new Map<string, PdfOcrCacheRecord>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

export function buildPdfOcrCacheKey(folderUri: string | undefined, bookDir: string): string {
  return `${String(folderUri || '__web__').trim()}::${String(bookDir || '').trim()}`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function setMemoryEntry(key: string, value: PdfOcrCacheRecord): void {
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, value);
  while (memoryCache.size > MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
}

export function isPdfOcrCacheRecordCompatible(
  record: PdfOcrCacheRecord | null | undefined,
  totalPages: number,
  fingerprint?: string,
): record is PdfOcrCacheRecord {
  if (!record || record.version !== 1 || !record.pages || typeof record.pages !== 'object') {
    return false;
  }
  if (totalPages > 0 && record.totalPages !== totalPages) {
    return false;
  }
  if (fingerprint && record.fingerprint && record.fingerprint !== fingerprint) {
    return false;
  }
  return true;
}

export async function readLocalPdfOcrCache(
  folderUri: string | undefined,
  bookDir: string | undefined,
  totalPages: number,
  fingerprint?: string,
): Promise<PdfOcrCacheRecord | null> {
  if (!bookDir) return null;
  const key = buildPdfOcrCacheKey(folderUri, bookDir);
  const mem = memoryCache.get(key);
  if (isPdfOcrCacheRecordCompatible(mem, totalPages, fingerprint)) {
    return {
      ...mem,
      pages: { ...mem.pages },
    };
  }

  const db = await openDb();
  if (!db) return null;
  return new Promise<PdfOcrCacheRecord | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const value = req.result as PdfOcrCacheRecord | undefined;
        if (isPdfOcrCacheRecordCompatible(value, totalPages, fingerprint)) {
          setMemoryEntry(key, value);
          resolve({
            ...value,
            pages: { ...value.pages },
          });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeLocalPdfOcrCache(
  folderUri: string | undefined,
  bookDir: string | undefined,
  cache: PdfOcrCacheRecord,
): Promise<void> {
  if (!bookDir) return;
  const key = buildPdfOcrCacheKey(folderUri, bookDir);
  const snapshot: PdfOcrCacheRecord = {
    ...cache,
    pages: { ...cache.pages },
  };
  setMemoryEntry(key, snapshot);

  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(snapshot, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
