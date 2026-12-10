export interface ReaderProgress {
  fileKey: string;
  format: string;
  locator: string;
  progress: number;
  updatedAt: number;
  tts?: {
    locator: string;
    offset: number;
  };
}

const DATABASE_NAME = 'khosach-reader';
const DATABASE_VERSION = 1;
const STORE_NAME = 'progress';

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB không khả dụng trên thiết bị này.'));
  }

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'fileKey' });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error || new Error('Không thể mở cơ sở dữ liệu vị trí đọc.'));
    };
    request.onblocked = () => {
      databasePromise = null;
      reject(new Error('Cơ sở dữ liệu vị trí đọc đang bị chặn.'));
    };
  });
  return databasePromise;
}

function isReaderProgress(value: unknown, fileKey: string): value is ReaderProgress {
  if (typeof value !== 'object' || value === null) return false;
  const progress = value as Partial<ReaderProgress>;
  return progress.fileKey === fileKey &&
    typeof progress.format === 'string' &&
    typeof progress.locator === 'string' &&
    typeof progress.progress === 'number' &&
    typeof progress.updatedAt === 'number';
}

export async function loadReaderProgress(fileKey: string): Promise<ReaderProgress | null> {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(fileKey);
    request.onsuccess = () => {
      const value: unknown = request.result;
      if (value === undefined) {
        resolve(null);
      } else if (isReaderProgress(value, fileKey)) {
        resolve(value);
      } else {
        console.warn('[Reader] Bỏ qua vị trí đọc đã lưu không hợp lệ.');
        resolve(null);
      }
    };
    request.onerror = () => {
      reject(request.error || new Error('Không thể đọc vị trí đọc đã lưu.'));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error('Giao dịch đọc vị trí đã bị hủy.'));
    };
  });
}

export async function saveReaderProgress(progress: ReaderProgress): Promise<void> {
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(progress);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => {
      reject(transaction.error || new Error('Không thể lưu vị trí đọc.'));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error('Giao dịch lưu vị trí đã bị hủy.'));
    };
  });
}
