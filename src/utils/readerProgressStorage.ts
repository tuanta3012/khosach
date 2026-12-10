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

  const startedAt = Date.now();
  console.info('[ReaderProgress] database.open event=start');
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      console.info(`[ReaderProgress] database.open event=upgrade version=${DATABASE_VERSION}`);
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
      console.info(`[ReaderProgress] database.open event=success durationMs=${Date.now() - startedAt}`);
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      const error = request.error || new Error('Không thể mở cơ sở dữ liệu vị trí đọc.');
      console.error(`[ReaderProgress] database.open event=failure durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
    request.onblocked = () => {
      databasePromise = null;
      const error = new Error('Cơ sở dữ liệu vị trí đọc đang bị chặn.');
      console.error(`[ReaderProgress] database.open event=blocked durationMs=${Date.now() - startedAt}`);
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
  return progress.fileKey === fileKey &&
    typeof progress.format === 'string' &&
    typeof progress.locator === 'string' &&
    typeof progress.progress === 'number' &&
    typeof progress.updatedAt === 'number' &&
    validTtsPosition;
}

export async function loadReaderProgress(fileKey: string): Promise<ReaderProgress | null> {
  const startedAt = Date.now();
  console.info('[ReaderProgress] load event=start');
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).get(fileKey);
    request.onsuccess = () => {
      const value: unknown = request.result;
      if (value === undefined) {
        console.info(`[ReaderProgress] load event=success found=false durationMs=${Date.now() - startedAt}`);
        resolve(null);
      } else if (isReaderProgress(value, fileKey)) {
        console.info(`[ReaderProgress] load event=success found=true durationMs=${Date.now() - startedAt}`);
        resolve(value);
      } else {
        console.warn('[Reader] Bỏ qua vị trí đọc đã lưu không hợp lệ.');
        console.warn(`[ReaderProgress] load event=invalid durationMs=${Date.now() - startedAt}`);
        resolve(null);
      }
    };
    request.onerror = () => {
      const error = request.error || new Error('Không thể đọc vị trí đọc đã lưu.');
      console.error(`[ReaderProgress] load event=request-failure durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
    transaction.onabort = () => {
      const error = transaction.error || new Error('Giao dịch đọc vị trí đã bị hủy.');
      console.error(`[ReaderProgress] load event=abort durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
  });
}

export async function saveReaderProgress(progress: ReaderProgress): Promise<void> {
  const startedAt = Date.now();
  console.info('[ReaderProgress] save event=start');
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(progress);
    transaction.oncomplete = () => {
      console.info(`[ReaderProgress] save event=success durationMs=${Date.now() - startedAt}`);
      resolve();
    };
    transaction.onerror = () => {
      const error = transaction.error || new Error('Không thể lưu vị trí đọc.');
      console.error(`[ReaderProgress] save event=failure durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
    transaction.onabort = () => {
      const error = transaction.error || new Error('Giao dịch lưu vị trí đã bị hủy.');
      console.error(`[ReaderProgress] save event=abort durationMs=${Date.now() - startedAt}`, error);
      reject(error);
    };
  });
}
