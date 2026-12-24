import { Capacitor } from '@capacitor/core';
import {
  EbookFolderPicker,
  type AudioBookPackageScan,
} from '@khosach/ebook-folder-picker';
import { base64ToUint8Array, uint8ArrayToBase64 } from './audioPackager';

const IDB_NAME = 'khosach-audiobook-packages';
const IDB_VERSION = 1;
const IDB_STORE = 'files';

let idbPromise: Promise<IDBDatabase> | null = null;

function openAudioBookDb(): Promise<IDBDatabase> {
  if (idbPromise) return idbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB không khả dụng trên thiết bị này.'));
  }
  idbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        const store = db.createObjectStore(IDB_STORE, { keyPath: 'storageKey' });
        store.createIndex('byBookDir', 'bookDir', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        idbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      idbPromise = null;
      reject(req.error || new Error('Không thể mở kho lưu trữ AudioBook cục bộ.'));
    };
  });
  return idbPromise;
}

interface StoredIdbRecord {
  storageKey: string;
  bookDir: string;
  fileName: string;
  encoding: 'utf8' | 'base64';
  mimeType: string;
  content: string;
  updatedAt: number;
}

function makeIdbKey(folderUri: string | undefined, bookDir: string, fileName: string): string {
  return `${folderUri || 'local'}::${bookDir}::${fileName}`;
}

function fnv1aHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Tạo tên thư mục an toàn cho AudioBook/<Tên_Sách_An_Toàn>/ trên hệ thống tệp & SAF Android.
 */
export function sanitizeAudioBookFolderName(bookTitle: string, bookIdentity?: string): string {
  const raw = (bookTitle || '').trim();
  const stripped = raw
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^[._]+|[._]+$/g, '');

  const baseName = (stripped || 'AudioBook').slice(0, 56).replace(/[._]+$/g, '') || 'AudioBook';
  const suffixSource = (bookIdentity || raw || 'book').trim();
  const shortHash = fnv1aHash(suffixSource).padStart(5, '0').slice(0, 6);
  return `${baseName}_${shortHash}`;
}

function shouldUseAndroidSaf(folderUri?: string): folderUri is string {
  return Boolean(
    folderUri &&
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === 'android',
  );
}

let safWriteQueue: Promise<unknown> = Promise.resolve();

/**
 * Tuần tự hóa các tác vụ ghi/xóa trên Android Storage Access Framework (SAF).
 * Tránh xung đột khóa tệp / luồng trong ContentResolver của Android khi nhiều worker ghi đồng thời.
 */
export function enqueueSafWrite<T>(task: () => Promise<T>): Promise<T> {
  const current = safWriteQueue;
  const promise = current.catch(() => {}).then(task);
  safWriteQueue = promise.catch(() => {});
  return promise;
}

export interface AudioBookBatchWriteEntry {
  fileName: string;
  content: string;
  encoding: 'utf8' | 'base64';
  mimeType: string;
}

export interface AudioBookStorageBackend {
  readTextFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<string | null>;
  writeTextFile(folderUri: string | undefined, bookDir: string, fileName: string, text: string): Promise<void>;
  readBinaryFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<{ blob: Blob; base64?: string; mimeType: string } | null>;
  writeBinaryFile(folderUri: string | undefined, bookDir: string, fileName: string, base64: string, mimeType: string): Promise<void>;
  writeFilesBatch?(folderUri: string | undefined, bookDir: string, files: AudioBookBatchWriteEntry[]): Promise<void>;
  scanPackages(folderUri: string | undefined, bookDirs: string[]): Promise<AudioBookPackageScan[]>;
  scanAllPackages?(folderUri: string | undefined): Promise<AudioBookPackageScan[]>;
  deleteFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<void>;
  deletePackage(folderUri: string | undefined, bookDir: string): Promise<void>;
}

export class HybridAudioBookStorage implements AudioBookStorageBackend {
  async readTextFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<string | null> {
    if (shouldUseAndroidSaf(folderUri)) {
      const res = await EbookFolderPicker.readAudioBookFile({
        uri: folderUri,
        bookDir,
        fileName,
        encoding: 'utf8',
      });
      return res.exists ? (res.content ?? '') : null;
    }

    const db = await openAudioBookDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(makeIdbKey(folderUri, bookDir, fileName));
      req.onsuccess = () => {
        const rec = req.result as StoredIdbRecord | undefined;
        resolve(rec ? rec.content : null);
      };
      req.onerror = () => reject(req.error || new Error('Không đọc được tệp AudioBook.'));
    });
  }

  async writeTextFile(folderUri: string | undefined, bookDir: string, fileName: string, text: string): Promise<void> {
    if (shouldUseAndroidSaf(folderUri)) {
      await enqueueSafWrite(() =>
        EbookFolderPicker.writeAudioBookFile({
          uri: folderUri,
          bookDir,
          fileName,
          content: text,
          encoding: 'utf8',
          mimeType: 'application/json',
        }),
      );
      return;
    }

    const db = await openAudioBookDb();
    const record: StoredIdbRecord = {
      storageKey: makeIdbKey(folderUri, bookDir, fileName),
      bookDir: `${folderUri || 'local'}::${bookDir}`,
      fileName,
      encoding: 'utf8',
      mimeType: 'application/json',
      content: text,
      updatedAt: Date.now(),
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Không thể lưu tệp AudioBook.'));
    });
  }

  async readBinaryFile(
    folderUri: string | undefined,
    bookDir: string,
    fileName: string,
  ): Promise<{ blob: Blob; base64?: string; mimeType: string } | null> {
    const inferredMime = fileName.endsWith('.ogg')
      ? 'audio/ogg'
      : fileName.endsWith('.m4a')
        ? 'audio/mp4'
        : fileName.endsWith('.mp3')
          ? 'audio/mpeg'
          : 'audio/wav';

    if (shouldUseAndroidSaf(folderUri)) {
      const res = await EbookFolderPicker.readAudioBookFile({
        uri: folderUri,
        bookDir,
        fileName,
        encoding: 'base64',
      });
      if (!res.exists || !res.content) return null;
      const mimeType = res.mimeType || inferredMime;
      const bytes = base64ToUint8Array(res.content);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      return {
        blob: new Blob([buffer], { type: mimeType }),
        base64: res.content,
        mimeType,
      };
    }

    const db = await openAudioBookDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(makeIdbKey(folderUri, bookDir, fileName));
      req.onsuccess = () => {
        const rec = req.result as StoredIdbRecord | undefined;
        if (!rec || !rec.content) {
          resolve(null);
          return;
        }
        const mimeType = rec.mimeType || inferredMime;
        const bytes = rec.encoding === 'base64'
          ? base64ToUint8Array(rec.content)
          : new TextEncoder().encode(rec.content);
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        resolve({
          blob: new Blob([buffer], { type: mimeType }),
          mimeType,
        });
      };
      req.onerror = () => reject(req.error || new Error('Không đọc được chunk audio cục bộ.'));
    });
  }

  async writeBinaryFile(
    folderUri: string | undefined,
    bookDir: string,
    fileName: string,
    base64: string,
    mimeType: string,
  ): Promise<void> {
    if (shouldUseAndroidSaf(folderUri)) {
      await enqueueSafWrite(() =>
        EbookFolderPicker.writeAudioBookFile({
          uri: folderUri,
          bookDir,
          fileName,
          content: base64,
          encoding: 'base64',
          mimeType,
        }),
      );
      return;
    }

    const db = await openAudioBookDb();
    const record: StoredIdbRecord = {
      storageKey: makeIdbKey(folderUri, bookDir, fileName),
      bookDir: `${folderUri || 'local'}::${bookDir}`,
      fileName,
      encoding: 'base64',
      mimeType,
      content: base64,
      updatedAt: Date.now(),
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Không thể lưu chunk audio cục bộ.'));
    });
  }

  async writeFilesBatch(
    folderUri: string | undefined,
    bookDir: string,
    files: AudioBookBatchWriteEntry[],
  ): Promise<void> {
    if (files.length === 0) return;
    if (files.length === 1) {
      const only = files[0];
      if (only.encoding === 'base64') {
        await this.writeBinaryFile(folderUri, bookDir, only.fileName, only.content, only.mimeType);
      } else {
        await this.writeTextFile(folderUri, bookDir, only.fileName, only.content);
      }
      return;
    }

    if (shouldUseAndroidSaf(folderUri)) {
      if (typeof EbookFolderPicker.writeAudioBookFiles === 'function') {
        await enqueueSafWrite(() =>
          EbookFolderPicker.writeAudioBookFiles({
            uri: folderUri,
            bookDir,
            files,
          }),
        );
        return;
      }
      for (const file of files) {
        if (file.encoding === 'base64') {
          await this.writeBinaryFile(folderUri, bookDir, file.fileName, file.content, file.mimeType);
        } else {
          await this.writeTextFile(folderUri, bookDir, file.fileName, file.content);
        }
      }
      return;
    }

    const db = await openAudioBookDb();
    const now = Date.now();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      for (const file of files) {
        store.put({
          storageKey: makeIdbKey(folderUri, bookDir, file.fileName),
          bookDir: `${folderUri || 'local'}::${bookDir}`,
          fileName: file.fileName,
          encoding: file.encoding,
          mimeType: file.mimeType,
          content: file.content,
          updatedAt: now,
        } satisfies StoredIdbRecord);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Không thể lưu lô tệp AudioBook cục bộ.'));
    });
  }

  async scanPackages(
    folderUri: string | undefined,
    bookDirs: string[],
  ): Promise<AudioBookPackageScan[]> {
    const uniqueBookDirs = Array.from(new Set(bookDirs));
    if (uniqueBookDirs.length === 0) return [];

    if (shouldUseAndroidSaf(folderUri)) {
      const result = await EbookFolderPicker.scanAudioBookPackages({
        uri: folderUri,
        bookDirs: uniqueBookDirs,
      });
      return result.packages;
    }

    const db = await openAudioBookDb();
    return new Promise((resolve, reject) => {
      const packages = new Map<string, AudioBookPackageScan>(
        uniqueBookDirs.map((bookDir) => [bookDir, { bookDir, files: [] }]),
      );
      const tx = db.transaction(IDB_STORE, 'readonly');
      const index = tx.objectStore(IDB_STORE).index('byBookDir');
      for (const bookDir of uniqueBookDirs) {
        const request = index.openCursor(
          IDBKeyRange.only(`${folderUri || 'local'}::${bookDir}`),
        );
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const record = cursor.value as StoredIdbRecord;
          const packageScan = packages.get(bookDir);
          if (packageScan) {
            const paddingBytes = record.content.endsWith('==') ? 2 : record.content.endsWith('=') ? 1 : 0;
            const sizeBytes = record.encoding === 'base64'
              ? Math.max(0, Math.floor(record.content.length * 3 / 4) - paddingBytes)
              : new TextEncoder().encode(record.content).byteLength;
            packageScan.files.push({ fileName: record.fileName, sizeBytes });
            if (record.fileName === 'manifest.json' && record.encoding === 'utf8') {
              packageScan.manifestContent = record.content;
            }
          }
          cursor.continue();
        };
        request.onerror = () => {
          tx.abort();
        };
      }
      tx.oncomplete = () => resolve(Array.from(packages.values()));
      tx.onerror = () => reject(tx.error || new Error('Không thể quét các gói AudioBook cục bộ.'));
      tx.onabort = () => reject(tx.error || new Error('Đã hủy quét các gói AudioBook cục bộ.'));
    });
  }

  async scanAllPackages(folderUri: string | undefined): Promise<AudioBookPackageScan[]> {
    if (shouldUseAndroidSaf(folderUri)) {
      const result = await EbookFolderPicker.scanAudioBookPackages({
        uri: folderUri,
        bookDirs: [],
        scanAll: true,
      });
      return result.packages;
    }

    const prefix = `${folderUri || 'local'}::`;
    const db = await openAudioBookDb();
    return new Promise((resolve, reject) => {
      const packages = new Map<string, AudioBookPackageScan>();
      const tx = db.transaction(IDB_STORE, 'readonly');
      const request = tx.objectStore(IDB_STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value as StoredIdbRecord;
        if (typeof record.bookDir === 'string' && record.bookDir.startsWith(prefix)) {
          const bookDir = record.bookDir.slice(prefix.length);
          let packageScan = packages.get(bookDir);
          if (!packageScan) {
            packageScan = { bookDir, files: [] };
            packages.set(bookDir, packageScan);
          }
          const paddingBytes = record.content.endsWith('==') ? 2 : record.content.endsWith('=') ? 1 : 0;
          const sizeBytes = record.encoding === 'base64'
            ? Math.max(0, Math.floor(record.content.length * 3 / 4) - paddingBytes)
            : new TextEncoder().encode(record.content).byteLength;
          packageScan.files.push({ fileName: record.fileName, sizeBytes });
          if (record.fileName === 'manifest.json' && record.encoding === 'utf8') {
            packageScan.manifestContent = record.content;
          }
        }
        cursor.continue();
      };
      request.onerror = () => {
        tx.abort();
      };
      tx.oncomplete = () => resolve(Array.from(packages.values()).filter((pkg) => Boolean(pkg.manifestContent)));
      tx.onerror = () => reject(tx.error || new Error('Không thể quét toàn bộ gói AudioBook cục bộ.'));
      tx.onabort = () => reject(tx.error || new Error('Đã hủy quét toàn bộ gói AudioBook cục bộ.'));
    });
  }

  async deleteFile(folderUri: string | undefined, bookDir: string, fileName: string): Promise<void> {
    if (shouldUseAndroidSaf(folderUri)) {
      await enqueueSafWrite(() =>
        EbookFolderPicker.deleteAudioBookFile({ uri: folderUri, bookDir, fileName }),
      );
      return;
    }

    const db = await openAudioBookDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(makeIdbKey(folderUri, bookDir, fileName));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Không thể xóa tệp AudioBook cục bộ.'));
    });
  }

  async deletePackage(folderUri: string | undefined, bookDir: string): Promise<void> {
    if (shouldUseAndroidSaf(folderUri)) {
      await enqueueSafWrite(() =>
        EbookFolderPicker.deleteAudioBookPackage({
          uri: folderUri,
          bookDir,
        }),
      );
      return;
    }

    const db = await openAudioBookDb();
    const prefixKey = `${folderUri || 'local'}::${bookDir}`;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const index = store.index('byBookDir');
      const req = index.getAllKeys(prefixKey);
      req.onsuccess = () => {
        for (const key of req.result) {
          store.delete(key);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Không thể xóa gói AudioBook cục bộ.'));
    });
  }
}

export async function blobToRawBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return uint8ArrayToBase64(new Uint8Array(buffer));
}

export const defaultAudioBookStorage = new HybridAudioBookStorage();
