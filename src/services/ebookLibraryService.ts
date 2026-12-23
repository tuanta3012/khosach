import { log } from '../utils/logger';
import { Capacitor } from '@capacitor/core';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';
import {
  NORMALIZE_FIELD_KEYS,
  type BookRecord,
  type DeletedEbookTombstone,
  type EbookLibraryFile,
  type EbookRecord,
} from '../types';
import type { EpubMetadata } from '@khosach/ebook-folder-picker';
import { areAuthorsCompatible, normalizeForComparison } from '../utils/fuzzyMatcher';
import {
  getEbookFilenameTitleCandidates,
  parseEbookFilenameMetadata,
} from '../utils/ebookMatcher';
import { isMetadataNotFound } from '../utils/metadataSentinel';
import {
  LOCAL_EBOOK_LIBRARY_CACHE_KEY,
  loadLocalEbookSelection,
  type LocalEbookSelection,
} from '../utils/localEbookStorage';
import {
  getOrResolveDeviceIdentity,
  isValidDeviceLibraryFileName,
  type DeviceIdentity,
} from '../utils/deviceIdentity';

export const LEGACY_LIBRARY_FILE_NAME = 'ebook-library.json';
const EBOOK_LIBRARY_STORAGE_KEY = 'ebook_library_web_v1';
const EBOOK_LIBRARY_SCHEMA_VERSION = 7;
const EPUB_METADATA_SIGNATURE_FIELDS = [
  'title',
  'author',
  'publisher',
  'category',
  'cover_url',
  'summary',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SUPPORTED_EBOOK_PATH_REGEX = /\.(?:epub|pdf)$/i;

export function getEbookFormatFromPath(filePath: string): EbookRecord['format'] | null {
  const ext = filePath.trim().split('.').pop()?.toLowerCase();
  if (ext === 'epub' || ext === 'pdf') return ext;
  return null;
}

export function isSupportedEbookPath(filePath: string): boolean {
  return SUPPORTED_EBOOK_PATH_REGEX.test(filePath.trim());
}

function normalizeEbookRecord(value: unknown): EbookRecord | null {
  if (!isRecord(value)) return null;
  const filePath = typeof value.filePath === 'string' ? value.filePath.trim() : '';
  const format = getEbookFormatFromPath(filePath);
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    !filePath ||
    !format ||
    typeof value.title !== 'string'
  ) return null;

  return {
    id: value.id,
    title: value.title,
    author: typeof value.author === 'string' ? value.author : 'Chưa rõ',
    category: typeof value.category === 'string' ? value.category : 'Chung',
    publisher: typeof value.publisher === 'string' ? value.publisher : '',
    ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
    ...(typeof value.cover_url === 'string' ? { cover_url: value.cover_url } : {}),
    ...(typeof value.created_at === 'number' ? { created_at: value.created_at } : {}),
    ...(typeof value.updated_at === 'number' ? { updated_at: value.updated_at } : {}),
    ...(typeof value.is_ai_normalized === 'boolean' ? { is_ai_normalized: value.is_ai_normalized } : {}),
    ...(Array.isArray(value.ai_normalized_fields)
      ? {
          ai_normalized_fields: Array.from(new Set(value.ai_normalized_fields.filter(
            (field): field is (typeof NORMALIZE_FIELD_KEYS)[number] =>
              typeof field === 'string' && NORMALIZE_FIELD_KEYS.includes(field as (typeof NORMALIZE_FIELD_KEYS)[number]),
          ))),
        }
      : {}),
    filePath,
    format,
    ...(typeof value.externalSourceId === 'string' && value.externalSourceId.trim()
      ? { externalSourceId: value.externalSourceId.trim() }
      : {}),
    ...(typeof value.pairedBookId === 'string' && value.pairedBookId
      ? { pairedBookId: value.pairedBookId }
      : {}),
    ...(typeof value.lastOpenedAt === 'number' && Number.isFinite(value.lastOpenedAt)
      ? { lastOpenedAt: value.lastOpenedAt }
      : {}),
    ...(typeof value.lastLocator === 'string' ? { lastLocator: value.lastLocator } : {}),
    ...(typeof value.lastProgress === 'number' && Number.isFinite(value.lastProgress) ? { lastProgress: value.lastProgress } : {}),
    ...(typeof value.lastTtsLocator === 'string' ? { lastTtsLocator: value.lastTtsLocator } : {}),
    ...(typeof value.lastTtsOffset === 'number' && Number.isFinite(value.lastTtsOffset) ? { lastTtsOffset: value.lastTtsOffset } : {}),
    ...(typeof value.lastAudioChunkIndex === 'number' && Number.isFinite(value.lastAudioChunkIndex) && value.lastAudioChunkIndex >= 0
      ? { lastAudioChunkIndex: Math.floor(value.lastAudioChunkIndex) }
      : {}),
    ...(typeof value.lastAudioTimeSec === 'number' && Number.isFinite(value.lastAudioTimeSec) && value.lastAudioTimeSec >= 0
      ? { lastAudioTimeSec: value.lastAudioTimeSec }
      : {}),
    ...(typeof value.lastAudioDurationSec === 'number' && Number.isFinite(value.lastAudioDurationSec) && value.lastAudioDurationSec >= 0
      ? { lastAudioDurationSec: value.lastAudioDurationSec }
      : {}),
    ...(typeof value.lastReaderUpdatedAt === 'number' && Number.isFinite(value.lastReaderUpdatedAt) ? { lastReaderUpdatedAt: value.lastReaderUpdatedAt } : {}),
    ...(typeof value.isCompleted === 'boolean' ? { isCompleted: value.isCompleted } : {}),
    ...(typeof value.completedAt === 'number' && Number.isFinite(value.completedAt) && value.completedAt > 0
      ? { completedAt: value.completedAt }
      : {}),
    ...(typeof value.hasAudioBook === 'boolean' ? { hasAudioBook: value.hasAudioBook } : {}),
    ...(typeof value.audioBookCleanupScheduledAt === 'number' &&
    Number.isFinite(value.audioBookCleanupScheduledAt) &&
    value.audioBookCleanupScheduledAt > 0
      ? { audioBookCleanupScheduledAt: value.audioBookCleanupScheduledAt }
      : {}),
    ...(typeof value.audioBookCleanedAt === 'number' &&
    Number.isFinite(value.audioBookCleanedAt) &&
    value.audioBookCleanedAt > 0
      ? { audioBookCleanedAt: value.audioBookCleanedAt }
      : {}),
    fileAvailable: value.fileAvailable !== false,
    ...(typeof value.fileModifiedAt === 'number' ? { fileModifiedAt: value.fileModifiedAt } : {}),
    ...(['pending', 'synced', 'error'].includes(String(value.metadataWritebackStatus))
      ? { metadataWritebackStatus: value.metadataWritebackStatus as EbookRecord['metadataWritebackStatus'] }
      : {}),
    ...(typeof value.metadataWritebackError === 'string'
      ? { metadataWritebackError: value.metadataWritebackError }
      : {}),
    ...(typeof value.metadataWritebackSignature === 'string'
      ? { metadataWritebackSignature: value.metadataWritebackSignature }
      : {}),
    ...(typeof value.metadataUpdatedAt === 'number' && Number.isFinite(value.metadataUpdatedAt)
      ? { metadataUpdatedAt: value.metadataUpdatedAt }
      : {}),
    ...(typeof value.metadataUpdatedBy === 'string' && value.metadataUpdatedBy.trim()
      ? { metadataUpdatedBy: value.metadataUpdatedBy.trim() }
      : {}),
    ...(typeof value.metadataConflict === 'boolean' ? { metadataConflict: value.metadataConflict } : {}),
    ...(typeof value.audioBookUpdatedAt === 'number' && Number.isFinite(value.audioBookUpdatedAt)
      ? { audioBookUpdatedAt: value.audioBookUpdatedAt }
      : {}),
    ...(typeof value.audioBookUpdatedBy === 'string' && value.audioBookUpdatedBy.trim()
      ? { audioBookUpdatedBy: value.audioBookUpdatedBy.trim() }
      : {}),
    ...(['ready', 'syncing'].includes(String(value.audioBookLocalStatus))
      ? { audioBookLocalStatus: value.audioBookLocalStatus as 'ready' | 'syncing' }
      : {}),
  };
}

function parseLibraryFile(content: string): EbookLibraryFile {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed) || !Array.isArray(parsed.books)) {
    throw new Error('File ebook-library.json sai cấu trúc hoặc không có danh sách sách.');
  }
  const books: EbookRecord[] = [];
  for (const entry of parsed.books) {
    if (
      isRecord(entry) &&
      typeof entry.filePath === 'string' &&
      !isSupportedEbookPath(entry.filePath)
    ) continue;
    const book = normalizeEbookRecord(entry);
    if (!book) throw new Error('File ebook-library.json chứa metadata ebook không hợp lệ.');
    books.push(book);
  }
  const blockedFiles = parsed.blockedFiles === undefined
    ? []
    : Array.isArray(parsed.blockedFiles) &&
      parsed.blockedFiles.every((path): path is string => typeof path === 'string')
      ? Array.from(new Set(
          parsed.blockedFiles
            .filter((path) => isSupportedEbookPath(path))
            .map(normalizePath)
            .filter(Boolean),
        ))
      : null;
  if (!blockedFiles) {
    throw new Error('File ebook-library.json chứa danh sách file ebook bị chặn không hợp lệ.');
  }
  const ignoredDuplicatePairs = parsed.ignoredDuplicatePairs === undefined
    ? []
    : Array.isArray(parsed.ignoredDuplicatePairs) &&
      parsed.ignoredDuplicatePairs.every((pair): pair is string => typeof pair === 'string')
      ? Array.from(new Set(parsed.ignoredDuplicatePairs.map((pair) => pair.trim()).filter(Boolean)))
      : null;
  if (!ignoredDuplicatePairs) {
    throw new Error('File ebook-library.json chứa danh sách cặp ebook loại trừ không hợp lệ.');
  }
  const knownFilePaths = parsed.knownFilePaths === undefined
    ? undefined
    : Array.isArray(parsed.knownFilePaths) &&
      parsed.knownFilePaths.every((path): path is string => typeof path === 'string' && isSupportedEbookPath(path))
      ? Array.from(new Set(parsed.knownFilePaths.map((path) => path.replace(/\\/g, '/'))))
      : null;
  if (knownFilePaths === null) {
    throw new Error('File ebook-library.json chứa danh sách file đã đối chiếu không hợp lệ.');
  }

  const deletedBooks: Record<string, DeletedEbookTombstone> = {};
  if (isRecord(parsed.deletedBooks)) {
    for (const [key, tomb] of Object.entries(parsed.deletedBooks)) {
      if (isRecord(tomb) && typeof tomb.deletedAt === 'number') {
        deletedBooks[key] = {
          filePath: typeof tomb.filePath === 'string' ? tomb.filePath : key,
          deletedAt: tomb.deletedAt,
          ...(typeof tomb.deletedBy === 'string' ? { deletedBy: tomb.deletedBy } : {}),
        };
      }
    }
  }

  return {
    schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    books,
    blockedFiles,
    ignoredDuplicatePairs,
    ...(knownFilePaths !== undefined ? { knownFilePaths } : {}),
    ...(typeof parsed.deviceId === 'string' ? { deviceId: parsed.deviceId } : {}),
    ...(typeof parsed.deviceName === 'string' ? { deviceName: parsed.deviceName } : {}),
    ...(Object.keys(deletedBooks).length > 0 ? { deletedBooks } : {}),
  };
}

export function loadCachedEbookLibrary(selection?: LocalEbookSelection | null): EbookRecord[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const activeSelection = selection ?? loadLocalEbookSelection();
    if (!activeSelection.folderUri && activeSelection.fileNames.length === 0) {
      return [];
    }
    const selectionKey = activeSelection.folderUri || activeSelection.folderName || '';
    const cachedRaw = localStorage.getItem(LOCAL_EBOOK_LIBRARY_CACHE_KEY);
    if (cachedRaw) {
      const parsed: unknown = JSON.parse(cachedRaw);
      if (isRecord(parsed) && Array.isArray(parsed.books)) {
        const cachedKey = typeof parsed.selectionKey === 'string' ? parsed.selectionKey : '';
        if (!selectionKey || !cachedKey || cachedKey === selectionKey) {
          const cachedBooks = parsed.books
            .map(normalizeEbookRecord)
            .filter((book): book is EbookRecord => book !== null);
          if (cachedBooks.length > 0 || cachedKey === selectionKey) {
            return cachedBooks;
          }
        }
      }
    }
    if (!activeSelection.folderUri) {
      const webRaw = localStorage.getItem(EBOOK_LIBRARY_STORAGE_KEY);
      if (webRaw) {
        return parseLibraryFile(webRaw).books;
      }
    }
  } catch (error) {
    log.warn('[EbookLibrary] Không thể đọc cache ebook cục bộ:', error);
  }
  return [];
}

export function saveCachedEbookLibrary(selectionKey: string, books: EbookRecord[]): void {
  try {
    if (typeof localStorage === 'undefined' || !selectionKey) return;
    const validBooks = books.filter((book) => (book.format === 'epub' || book.format === 'pdf') && isSupportedEbookPath(book.filePath));
    localStorage.setItem(
      LOCAL_EBOOK_LIBRARY_CACHE_KEY,
      JSON.stringify({
        selectionKey,
        updatedAt: Date.now(),
        books: validBooks,
      }),
    );
  } catch (error) {
    log.warn('[EbookLibrary] Không thể lưu cache ebook cục bộ:', error);
  }
}

export interface MergedEbookLibraryDetails extends MergedEbookLibraryResult {
  hasLegacyFile: boolean;
  legacyLibrary: EbookLibraryFile | null;
  hasCurrentDeviceFile: boolean;
  deviceIdentity: DeviceIdentity;
}

export async function readLibraryFileByName(
  folderUri: string,
  fileName: string,
): Promise<{ exists: boolean; library: EbookLibraryFile | null }> {
  if (!folderUri || !Capacitor.isNativePlatform()) {
    return { exists: false, library: null };
  }
  const result = await EbookFolderPicker.readLibraryMetadata({
    uri: folderUri,
    fileName,
  });
  if (!result.exists) {
    return { exists: false, library: null };
  }
  if (typeof result.content !== 'string') {
    throw new Error(`Plugin không trả nội dung ${fileName} hợp lệ.`);
  }
  return {
    exists: true,
    library: parseLibraryFile(result.content),
  };
}

export async function loadCurrentDeviceEbookLibrary(
  folderUri: string,
): Promise<EbookLibraryFile> {
  if (!folderUri || !Capacitor.isNativePlatform()) {
    try {
      const saved = localStorage.getItem(EBOOK_LIBRARY_STORAGE_KEY);
      return saved ? parseLibraryFile(saved) : emptyEbookLibrary();
    } catch (error) {
      log.error('[EbookLibrary] Không thể đọc metadata ebook trên thiết bị:', error);
      throw error;
    }
  }

  const deviceIdentity = await getOrResolveDeviceIdentity();
  const currentRes = await readLibraryFileByName(folderUri, deviceIdentity.libraryFileName);
  if (currentRes.exists && currentRes.library) {
    return currentRes.library;
  }
  return loadEbookLibrary(folderUri);
}

export async function loadMergedEbookLibraryDetails(
  folderUri: string,
): Promise<MergedEbookLibraryDetails> {
  const deviceIdentity = await getOrResolveDeviceIdentity();

  if (!folderUri || !Capacitor.isNativePlatform()) {
    try {
      const saved = localStorage.getItem(EBOOK_LIBRARY_STORAGE_KEY);
      const webLib = saved ? parseLibraryFile(saved) : emptyEbookLibrary();
      return {
        library: webLib,
        remoteFilePaths: new Set<string>(),
        hasConflicts: false,
        hasLegacyFile: false,
        legacyLibrary: null,
        hasCurrentDeviceFile: Boolean(saved),
        deviceIdentity,
      };
    } catch (error) {
      log.error('[EbookLibrary] Không thể đọc metadata ebook trên thiết bị:', error);
      throw error;
    }
  }

  let candidateFileNames: string[] = [];
  const pickerWithList = EbookFolderPicker as unknown as {
    listLibraryMetadataFiles?: (options: { uri: string }) => Promise<{ files?: string[] }>;
  };
  if (typeof pickerWithList.listLibraryMetadataFiles === 'function') {
    try {
      const listResult = await pickerWithList.listLibraryMetadataFiles({ uri: folderUri });
      if (Array.isArray(listResult?.files)) {
        candidateFileNames = listResult.files.filter(
          (name) =>
            typeof name === 'string' &&
            (name === LEGACY_LIBRARY_FILE_NAME || isValidDeviceLibraryFileName(name)),
        );
      }
    } catch (error) {
      log.warn('[EbookLibrary] Không liệt kê được danh sách JSON trong Backup; fallback đọc file hiện tại và legacy:', error);
    }
  }

  const uniqueFiles = new Set<string>(candidateFileNames);
  if (uniqueFiles.size === 0) {
    uniqueFiles.add(deviceIdentity.libraryFileName);
    uniqueFiles.add(LEGACY_LIBRARY_FILE_NAME);
  }

  const snapshots: Array<{
    fileName: string;
    library: EbookLibraryFile;
    isLegacy?: boolean;
    isCurrentDevice?: boolean;
  }> = [];
  let hasLegacyFile = false;
  let legacyLibrary: EbookLibraryFile | null = null;
  let hasCurrentDeviceFile = false;

  for (const fileName of uniqueFiles) {
    try {
      const readRes = await readLibraryFileByName(folderUri, fileName);
      if (!readRes.exists || !readRes.library) continue;
      const isLegacy = fileName === LEGACY_LIBRARY_FILE_NAME;
      const isCurrentDevice =
        fileName === deviceIdentity.libraryFileName ||
        (!isLegacy &&
          Boolean(readRes.library.deviceId) &&
          readRes.library.deviceId === deviceIdentity.shortDeviceId);

      if (isLegacy) {
        hasLegacyFile = true;
        legacyLibrary = readRes.library;
      }
      if (isCurrentDevice) {
        hasCurrentDeviceFile = true;
      }
      snapshots.push({
        fileName,
        library: readRes.library,
        isLegacy,
        isCurrentDevice,
      });
    } catch (error) {
      if (fileName === deviceIdentity.libraryFileName || fileName === LEGACY_LIBRARY_FILE_NAME) {
        log.warn(`[EbookLibrary] Không thể đọc file ${fileName}:`, error);
      } else {
        log.warn(`[EbookLibrary] Bỏ qua file JSON thiết bị lỗi ${fileName}:`, error);
      }
    }
  }

  if (snapshots.length === 0) {
    return {
      library: emptyEbookLibrary(),
      remoteFilePaths: new Set<string>(),
      hasConflicts: false,
      hasLegacyFile: false,
      legacyLibrary: null,
      hasCurrentDeviceFile: false,
      deviceIdentity,
    };
  }

  const merged = mergeEbookLibrarySnapshots(snapshots);
  return {
    ...merged,
    hasLegacyFile,
    legacyLibrary,
    hasCurrentDeviceFile,
    deviceIdentity,
  };
}

export async function loadEbookLibrary(folderUri: string): Promise<EbookLibraryFile> {
  if (!folderUri && Capacitor.isNativePlatform()) return emptyEbookLibrary();
  const details = await loadMergedEbookLibraryDetails(folderUri);
  return details.library;
}

export async function verifyAndDeleteLegacyLibraryFile(
  folderUri: string,
  legacyLib: EbookLibraryFile,
  savedDeviceLib: EbookLibraryFile,
  deviceFileName?: string,
): Promise<boolean> {
  if (!folderUri || !Capacitor.isNativePlatform()) return false;
  const targetDeviceFileName =
    deviceFileName || (await getOrResolveDeviceIdentity()).libraryFileName;
  const pickerWithDelete = EbookFolderPicker as unknown as {
    deleteLibraryFile?: (options: { uri: string; fileName: string }) => Promise<{ deleted?: boolean }>;
  };
  if (typeof pickerWithDelete.deleteLibraryFile !== 'function') return false;

  try {
    const readBackRes = await readLibraryFileByName(folderUri, targetDeviceFileName);
    if (!readBackRes.exists || !readBackRes.library) {
      return false;
    }
    if (!canSafelyDeleteLegacyLibraryFile(legacyLib, savedDeviceLib, readBackRes.library)) {
      log.warn('[EbookLibrary] Chưa xóa ebook-library.json cũ vì kiểm tra chéo với file thiết bị chưa đạt.');
      return false;
    }
    const deleteRes = await pickerWithDelete.deleteLibraryFile({
      uri: folderUri,
      fileName: LEGACY_LIBRARY_FILE_NAME,
    });
    if (deleteRes?.deleted) {
      log.info(`[EbookLibrary] Đã xác minh ${targetDeviceFileName} và xóa legacy ${LEGACY_LIBRARY_FILE_NAME}.`);
      return true;
    }
  } catch (error) {
    log.warn('[EbookLibrary] Không thể xác minh/xóa legacy ebook-library.json:', error);
  }
  return false;
}

export async function saveEbookLibrary(
  folderUri: string,
  books: EbookRecord[],
  blockedFiles?: string[],
  ignoredDuplicatePairs?: string[],
  knownFilePaths?: string[],
  deletedBooks?: Record<string, DeletedEbookTombstone>,
  options?: {
    deviceId?: string;
    deviceName?: string;
    fileName?: string;
  },
): Promise<EbookLibraryFile> {
  const needsExistingFields =
    blockedFiles === undefined ||
    ignoredDuplicatePairs === undefined ||
    knownFilePaths === undefined ||
    deletedBooks === undefined;
  const existingLibrary = needsExistingFields
    ? await loadCurrentDeviceEbookLibrary(folderUri)
    : null;
  const deviceIdentity =
    options?.deviceId && options?.deviceName && options?.fileName
      ? {
          deviceName: options.deviceName,
          shortDeviceId: options.deviceId,
          libraryFileName: options.fileName,
        }
      : await getOrResolveDeviceIdentity();
  const targetFileName =
    options?.fileName && isValidDeviceLibraryFileName(options.fileName)
      ? options.fileName
      : deviceIdentity.libraryFileName;
  const resolvedKnownFilePaths = knownFilePaths ?? existingLibrary?.knownFilePaths;
  const resolvedDeletedBooks = deletedBooks ?? existingLibrary?.deletedBooks;
  const library: EbookLibraryFile = {
    schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION,
    updatedAt: Date.now(),
    books: books.filter((book) => (book.format === 'epub' || book.format === 'pdf') && isSupportedEbookPath(book.filePath)),
    blockedFiles: Array.from(new Set(
      (blockedFiles ?? existingLibrary?.blockedFiles ?? []).map(normalizePath).filter(Boolean),
    )),
    ignoredDuplicatePairs: Array.from(new Set(
      (ignoredDuplicatePairs ?? existingLibrary?.ignoredDuplicatePairs ?? [])
        .map((pair) => pair.trim())
        .filter(Boolean),
    )),
    ...(resolvedKnownFilePaths !== undefined
      ? {
          knownFilePaths: Array.from(new Set(
            resolvedKnownFilePaths
              .filter((path) => isSupportedEbookPath(path))
              .map((path) => path.replace(/\\/g, '/')),
          )),
        }
      : {}),
    deviceId: options?.deviceId || deviceIdentity.shortDeviceId,
    deviceName: options?.deviceName || deviceIdentity.deviceName,
    ...(resolvedDeletedBooks && Object.keys(resolvedDeletedBooks).length > 0
      ? { deletedBooks: resolvedDeletedBooks }
      : {}),
  };
  const content = JSON.stringify(library, null, 2);
  if (!folderUri || !Capacitor.isNativePlatform()) {
    try {
      localStorage.setItem(EBOOK_LIBRARY_STORAGE_KEY, content);
    } catch (error) {
      log.error('[EbookLibrary] Không thể lưu metadata ebook trên thiết bị:', error);
      throw error;
    }
  } else {
    await EbookFolderPicker.writeLibraryMetadata({
      uri: folderUri,
      content,
      fileName: targetFileName,
    });
  }
  const cacheSelectionKey = folderUri || loadLocalEbookSelection().folderName || '';
  if (cacheSelectionKey) {
    saveCachedEbookLibrary(cacheSelectionKey, library.books);
  }
  return library;
}

export function emptyEbookLibrary(): EbookLibraryFile {
  return {
    schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION,
    updatedAt: Date.now(),
    books: [],
    blockedFiles: [],
    ignoredDuplicatePairs: [],
  };
}

export function areEbookBookListsEqual(
  left: EbookRecord[],
  right: EbookRecord[],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function mergeScannedEbookFiles(
  existingBooks: EbookRecord[],
  scannedPaths: string[],
  folderName: string,
  blockedFiles: string[] = [],
  sourceMetadataByPath: Record<string, EpubMetadata> = {},
  modifiedAtByPath: Record<string, number> = {},
  options?: {
    pendingRemotePaths?: Set<string>;
    deletedBooks?: Record<string, DeletedEbookTombstone>;
  },
): EbookRecord[] {
  const blockedPathSet = new Set(blockedFiles.map(normalizePath));
  const relativePaths = new Set(
    scannedPaths
      .map((path) => path.replace(/\\/g, '/').replace(new RegExp(`^${escapeRegExp(folderName)}/`), ''))
      .filter((path) => isSupportedEbookPath(path) && !blockedPathSet.has(normalizePath(path))),
  );
  const sourceMetadata = new Map(
    Object.entries(sourceMetadataByPath).map(([path, metadata]) => [normalizePath(path), metadata]),
  );
  const modifiedAt = new Map(
    Object.entries(modifiedAtByPath).map(([path, value]) => [
      normalizePath(path.replace(new RegExp(`^${escapeRegExp(folderName)}/`), '')),
      value,
    ]),
  );
  const existingByPath = new Map(existingBooks.map((book) => [normalizePath(book.filePath), book]));
  const scannedByNormalizedPath = new Map(
    Array.from(relativePaths, (path) => [normalizePath(path), path] as const),
  );
  const next = new Map<string, EbookRecord>();

  for (const book of existingBooks) {
    const bookNormPath = normalizePath(book.filePath);
    const tombstone = options?.deletedBooks?.[bookNormPath] || options?.deletedBooks?.[book.filePath];
    const metaTime = book.metadataUpdatedAt ?? book.updated_at ?? book.created_at ?? 0;
    if (tombstone && metaTime <= tombstone.deletedAt) {
      continue;
    }

    const scannedPath = scannedByNormalizedPath.get(bookNormPath);
    if (scannedPath) {
      const pathKey = normalizePath(scannedPath);
      const sourceChanged = Boolean(
        modifiedAt.get(pathKey) &&
        book.fileModifiedAt &&
        modifiedAt.get(pathKey) !== book.fileModifiedAt,
      );
      const extracted = sourceMetadata.get(pathKey);
      const sourceFields = extracted
        ? metadataToBookFields(extracted, scannedPath, true)
        : {};
      const sourceSignature = extracted
        ? getEpubMetadataSignature({ ...book, ...sourceFields })
        : undefined;
      const baselineSignature = book.metadataWritebackSignature || getEpubMetadataSignature(book);
      const baselineValues = getEpubSignatureValues(baselineSignature);
      const sourceValues = sourceSignature ? getEpubSignatureValues(sourceSignature) : [];
      const changedSourceFields = sourceChanged && extracted
        ? EPUB_METADATA_SIGNATURE_FIELDS.filter((_field, index) =>
            sourceValues[index] !== baselineValues[index],
          )
        : [];
      const importedSourceFields = Object.fromEntries(
        changedSourceFields.map((field) => [field, sourceFields[field]]),
      ) as Partial<EbookRecord>;
      const shouldImportFilenameMetadata = !book.is_ai_normalized && !sourceChanged;
      const sourceMetadataFields = {
        ...(shouldImportFilenameMetadata
          ? metadataToBookFields({
              title: book.title,
              author: book.author,
              category: book.category,
              publisher: book.publisher,
              summary: book.summary,
              coverUrl: book.cover_url,
            }, scannedPath)
          : {}),
        ...importedSourceFields,
      };
      const changedSourceFieldSet = new Set<string>(changedSourceFields);
      const remainingAiFields = (book.ai_normalized_fields || [])
        .filter((field) => !changedSourceFieldSet.has(field));
      const mergedBook: EbookRecord = {
        ...book,
        ...sourceMetadataFields,
        filePath: scannedPath,
        fileAvailable: true,
        ...(modifiedAt.get(pathKey) && (!sourceChanged || extracted)
          ? { fileModifiedAt: modifiedAt.get(pathKey) }
          : {}),
        ...(changedSourceFields.length > 0
          ? {
              updated_at: Date.now(),
              is_ai_normalized: remainingAiFields.length > 0,
              ai_normalized_fields: remainingAiFields,
            }
          : {}),
      };
      if (book.format === 'epub') {
        if (sourceChanged && extracted && sourceSignature) {
          const mergedSignature = getEpubMetadataSignature(mergedBook);
          const metadataMatchesSource = mergedSignature === sourceSignature;
          mergedBook.metadataWritebackStatus = metadataMatchesSource ? 'synced' : 'pending';
          mergedBook.metadataWritebackError = undefined;
          if (metadataMatchesSource) {
            mergedBook.metadataWritebackSignature = mergedSignature;
          }
        } else if (sourceChanged) {
          // FolderSync may touch fileModifiedAt before metadata re-extraction runs;
          // avoid flashing a permanent red error triangle unless an actual writeback fails.
          if (mergedBook.metadataWritebackStatus === 'synced') {
            mergedBook.metadataWritebackStatus = 'pending';
            mergedBook.metadataWritebackError = undefined;
          }
        }
      }
      next.set(book.id, mergedBook);
    } else {
      const isPendingRemote = Boolean(
        options?.pendingRemotePaths?.has(bookNormPath) ||
        options?.pendingRemotePaths?.has(book.filePath),
      );
      if (isPendingRemote) {
        next.set(book.id, {
          ...book,
          fileAvailable: false,
        });
      }
    }
  }

  for (const filePath of relativePaths) {
    const pathKey = normalizePath(filePath);
    const tombstone = options?.deletedBooks?.[pathKey] || options?.deletedBooks?.[filePath];
    if (tombstone) {
      continue;
    }
    if (existingByPath.has(pathKey)) continue;
    const now = Date.now();
    const fileName = filePath.split('/').pop() || filePath;
    const extracted = sourceMetadata.get(pathKey);
    const sourceFields = metadataToBookFields(extracted || {}, filePath);
    const id = createEbookId();
    const fileFormat = getEbookFormatFromPath(filePath) || 'epub';
    const newBook: EbookRecord = {
      id,
      title: sourceFields.title || fileName.replace(SUPPORTED_EBOOK_PATH_REGEX, '').replace(/[._-]+/g, ' ').trim() || fileName,
      author: sourceFields.author || 'Chưa rõ',
      category: 'Chung',
      publisher: '',
      created_at: now,
      updated_at: now,
      filePath,
      format: fileFormat,
      fileAvailable: true,
      ...sourceFields,
      ...(modifiedAt.get(pathKey) ? { fileModifiedAt: modifiedAt.get(pathKey) } : {}),
    };
    if (fileFormat === 'epub' && extracted) {
      newBook.metadataWritebackStatus = 'synced';
      newBook.metadataWritebackSignature = getEpubMetadataSignature(newBook);
    }
    next.set(id, newBook);
  }
  return Array.from(next.values());
}

export function mergeEbookRecords(left: EbookRecord, right: EbookRecord): EbookRecord {
  const leftMetaTime = left.metadataUpdatedAt ?? left.updated_at ?? left.created_at ?? 0;
  const rightMetaTime = right.metadataUpdatedAt ?? right.updated_at ?? right.created_at ?? 0;
  const metaWinner = rightMetaTime > leftMetaTime ? right : left;

  const metaLoser = metaWinner === right ? left : right;
  const bothAi = Boolean(left.is_ai_normalized && right.is_ai_normalized);
  const differentUpdaters = Boolean(
    left.metadataUpdatedBy &&
    right.metadataUpdatedBy &&
    left.metadataUpdatedBy !== right.metadataUpdatedBy,
  );
  const titleDiff = normalizeForComparison(left.title) !== normalizeForComparison(right.title);
  const hasAiConflict = bothAi && differentUpdaters && titleDiff;
  const winnerMetaTime = metaWinner.metadataUpdatedAt ?? metaWinner.updated_at ?? 0;
  const loserMetaTime = metaLoser.metadataUpdatedAt ?? metaLoser.updated_at ?? 0;
  const explicitlyResolvedByWinner =
    metaWinner.metadataConflict === false &&
    winnerMetaTime > loserMetaTime;
  const metadataConflict = explicitlyResolvedByWinner
    ? false
    : Boolean(left.metadataConflict || right.metadataConflict || hasAiConflict);

  const leftReaderTime = left.lastReaderUpdatedAt ?? left.lastOpenedAt ?? 0;
  const rightReaderTime = right.lastReaderUpdatedAt ?? right.lastOpenedAt ?? 0;
  const readerWinner = rightReaderTime > leftReaderTime ? right : left;

  const leftAudioTime = left.audioBookUpdatedAt ?? 0;
  const rightAudioTime = right.audioBookUpdatedAt ?? 0;
  const audioWinner = rightAudioTime > leftAudioTime ? right : left;

  const isCompleted = Boolean(left.isCompleted || right.isCompleted);
  const completedAt = isCompleted
    ? Math.max(left.completedAt || 0, right.completedAt || 0) || undefined
    : undefined;

  return {
    ...metaWinner,
    metadataConflict,
    lastLocator: readerWinner.lastLocator,
    lastProgress: readerWinner.lastProgress,
    lastTtsLocator: readerWinner.lastTtsLocator,
    lastTtsOffset: readerWinner.lastTtsOffset,
    lastReaderUpdatedAt: readerWinner.lastReaderUpdatedAt,
    lastOpenedAt: readerWinner.lastOpenedAt,
    isCompleted,
    completedAt,
    hasAudioBook: audioWinner.hasAudioBook,
    audioBookUpdatedAt: audioWinner.audioBookUpdatedAt,
    audioBookUpdatedBy: audioWinner.audioBookUpdatedBy,
    audioBookCleanupScheduledAt: audioWinner.audioBookCleanupScheduledAt,
    audioBookCleanedAt: audioWinner.audioBookCleanedAt,
    audioBookLocalStatus: audioWinner.audioBookLocalStatus,
    lastAudioChunkIndex: audioWinner.lastAudioChunkIndex,
    lastAudioTimeSec: audioWinner.lastAudioTimeSec,
    lastAudioDurationSec: audioWinner.lastAudioDurationSec,
    fileAvailable: Boolean(left.fileAvailable || right.fileAvailable),
    fileModifiedAt: Math.max(left.fileModifiedAt || 0, right.fileModifiedAt || 0) || undefined,
  };
}

export interface MergedEbookLibraryResult {
  library: EbookLibraryFile;
  remoteFilePaths: Set<string>;
  hasConflicts: boolean;
}

export function mergeEbookLibrarySnapshots(
  snapshots: Array<{
    fileName: string;
    library: EbookLibraryFile;
    isLegacy?: boolean;
    isCurrentDevice?: boolean;
  }>,
): MergedEbookLibraryResult {
  const allTombstones: Record<string, DeletedEbookTombstone> = {};
  const currentDeviceKnown = new Set<string>();
  const remoteFilePaths = new Set<string>();
  let hasConflicts = false;

  for (const snap of snapshots) {
    if (snap.library.deletedBooks) {
      for (const [path, tomb] of Object.entries(snap.library.deletedBooks)) {
        const norm = normalizePath(path);
        const existing = allTombstones[norm];
        if (!existing || tomb.deletedAt > existing.deletedAt) {
          allTombstones[norm] = tomb;
        }
      }
    }
    if (snap.isCurrentDevice) {
      for (const p of snap.library.knownFilePaths || []) {
        currentDeviceKnown.add(normalizePath(p));
      }
      for (const b of snap.library.books || []) {
        currentDeviceKnown.add(normalizePath(b.filePath));
      }
    }
  }

  const booksByPath = new Map<string, EbookRecord>();

  for (const snap of snapshots) {
    for (const book of snap.library.books || []) {
      const norm = normalizePath(book.filePath);
      const tombstone = allTombstones[norm];
      const metaTime = book.metadataUpdatedAt ?? book.updated_at ?? book.created_at ?? 0;
      if (tombstone && metaTime <= tombstone.deletedAt) {
        continue;
      }

      if (!snap.isCurrentDevice && !snap.isLegacy) {
        if (!currentDeviceKnown.has(norm)) {
          remoteFilePaths.add(book.filePath);
        }
      }

      const existing = booksByPath.get(norm);
      if (!existing) {
        booksByPath.set(norm, book);
      } else {
        const merged = mergeEbookRecords(existing, book);
        if (merged.metadataConflict) hasConflicts = true;
        booksByPath.set(norm, merged);
      }
    }
  }

  const blockedSet = new Set<string>();
  const ignoredPairsSet = new Set<string>();

  for (const snap of snapshots) {
    for (const bf of snap.library.blockedFiles || []) {
      blockedSet.add(bf);
    }
    for (const ip of snap.library.ignoredDuplicatePairs || []) {
      ignoredPairsSet.add(ip);
    }
  }

  const latestUpdatedAt = Math.max(
    ...snapshots.map((s) => s.library.updatedAt || 0),
    Date.now(),
  );

  return {
    library: {
      schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION,
      updatedAt: latestUpdatedAt,
      books: Array.from(booksByPath.values()),
      blockedFiles: Array.from(blockedSet),
      ignoredDuplicatePairs: Array.from(ignoredPairsSet),
      deletedBooks: allTombstones,
    },
    remoteFilePaths,
    hasConflicts,
  };
}

export function getTombstonedLocalFilesToDelete(
  deletedBooks: Record<string, DeletedEbookTombstone> | undefined,
  scannedPaths: string[],
  folderName: string,
  afterScanBooks: EbookRecord[] = [],
): string[] {
  if (!deletedBooks || Object.keys(deletedBooks).length === 0) return [];
  const scannedRelative = scannedPaths.map((p) =>
    p.replace(/\\/g, '/').replace(new RegExp(`^${escapeRegExp(folderName)}/`), ''),
  );
  const activeNormalizedPaths = new Set(afterScanBooks.map((b) => normalizePath(b.filePath)));

  const result: string[] = [];
  for (const relPath of scannedRelative) {
    const norm = normalizePath(relPath);
    const tombstone = deletedBooks[norm] || deletedBooks[relPath];
    if (tombstone && !activeNormalizedPaths.has(norm)) {
      result.push(relPath);
    }
  }
  return result;
}

export function canSafelyDeleteLegacyLibraryFile(
  legacyLib: EbookLibraryFile,
  currentDeviceLib: EbookLibraryFile,
  readBackLib: EbookLibraryFile,
): boolean {
  if (!legacyLib || !readBackLib) return false;
  const legacyBooks = legacyLib.books || [];
  const readBackBooks = readBackLib.books || [];
  const readBackByPath = new Map(readBackBooks.map((b) => [normalizePath(b.filePath), b]));
  const tombstones = currentDeviceLib?.deletedBooks || readBackLib?.deletedBooks || {};

  for (const legacyBook of legacyBooks) {
    const norm = normalizePath(legacyBook.filePath);
    const tombstone = tombstones[norm] || tombstones[legacyBook.filePath];
    if (tombstone && (legacyBook.metadataUpdatedAt || legacyBook.updated_at || legacyBook.created_at || 0) <= tombstone.deletedAt) {
      continue;
    }
    const readBackBook = readBackByPath.get(norm);
    if (!readBackBook) return false;
    if (!readBackBook.title?.trim() && legacyBook.title?.trim()) return false;
    if (legacyBook.pairedBookId && !readBackBook.pairedBookId) {
      const readBackMetaTime = readBackBook.metadataUpdatedAt ?? readBackBook.updated_at ?? 0;
      const legacyMetaTime = legacyBook.metadataUpdatedAt ?? legacyBook.updated_at ?? 0;
      if (readBackMetaTime <= legacyMetaTime) return false;
    }
    if (legacyBook.is_ai_normalized && !readBackBook.is_ai_normalized) {
      const readBackMetaTime = readBackBook.metadataUpdatedAt ?? readBackBook.updated_at ?? 0;
      const legacyMetaTime = legacyBook.metadataUpdatedAt ?? legacyBook.updated_at ?? 0;
      if (readBackMetaTime <= legacyMetaTime) return false;
    }
    if (legacyBook.lastLocator && !readBackBook.lastLocator) {
      const readBackReaderTime = readBackBook.lastReaderUpdatedAt ?? 0;
      const legacyReaderTime = legacyBook.lastReaderUpdatedAt ?? 0;
      if (readBackReaderTime <= legacyReaderTime) return false;
    }
  }

  const readBackBlocked = new Set((readBackLib.blockedFiles || []).map(normalizePath));
  for (const blocked of legacyLib.blockedFiles || []) {
    if (!readBackBlocked.has(normalizePath(blocked))) return false;
  }

  const readBackPairs = new Set(readBackLib.ignoredDuplicatePairs || []);
  for (const pair of legacyLib.ignoredDuplicatePairs || []) {
    if (!readBackPairs.has(pair)) return false;
  }

  return true;
}

function metadataToBookFields(
  metadata: EpubMetadata,
  filePath?: string,
  includeEmpty = false,
): Partial<EbookRecord> {
  const filenameMetadata = filePath ? parseEbookFilenameMetadata(filePath) : null;
  const metadataAuthor = metadata.author?.trim() || '';
  const author = includeEmpty
    ? (isUnknownAuthor(metadataAuthor) ? '' : metadataAuthor)
    : metadataAuthor && !isUnknownAuthor(metadataAuthor)
      ? metadataAuthor
      : filenameMetadata?.author || metadataAuthor;
  let title = includeEmpty
    ? metadata.title?.trim() || ''
    : metadata.title?.trim() || filenameMetadata?.title || '';
  title = removeMatchingAuthorSuffix(title, author || filenameMetadata?.author || '');
  if (!title && !includeEmpty) title = filenameMetadata?.title || '';

  if (includeEmpty) {
    return {
      title,
      author,
      publisher: metadata.publisher?.trim() || '',
      category: metadata.category?.trim() || '',
      summary: metadata.summary?.trim() || '',
      cover_url: metadata.coverUrl?.trim() || '',
    };
  }

  return {
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(metadata.publisher?.trim() ? { publisher: metadata.publisher.trim() } : {}),
    ...(metadata.category?.trim() ? { category: metadata.category.trim() } : {}),
    ...(metadata.summary?.trim() ? { summary: metadata.summary.trim() } : {}),
    ...(metadata.coverUrl?.trim() ? { cover_url: metadata.coverUrl.trim() } : {}),
  };
}

function isUnknownAuthor(author: string): boolean {
  return ['chua ro', 'khuyet danh', 'unknown', 'anonymous'].includes(normalizeForComparison(author));
}

function removeMatchingAuthorSuffix(title: string, author: string): string {
  if (!title || !author) return title;
  const titleWords = title.trim().split(/\s+/).filter(Boolean);
  const authorWords = author.trim().split(/\s+/).filter(Boolean);
  if (authorWords.length === 0 || titleWords.length <= authorWords.length) return title;
  const titleSuffix = titleWords.slice(-authorWords.length).join(' ');
  return normalizeForComparison(titleSuffix) === normalizeForComparison(author)
    ? titleWords.slice(0, -authorWords.length).join(' ').replace(/[\s\-–—:]+$/, '').trim()
    : title;
}

export function isEpubMetadataComplete(book: EbookRecord): boolean {
  return Boolean(
    book.title.trim() &&
    book.author.trim() &&
    book.publisher?.trim() &&
    book.category?.trim() &&
    book.category.trim() !== 'Chung' &&
    book.summary?.trim() &&
    book.cover_url?.trim(),
  );
}

export function getEpubMetadataSignature(book: EbookRecord): string {
  const cleanField = (value: string | undefined) =>
    isMetadataNotFound(value) ? '' : value?.trim() || '';
  return JSON.stringify([
    book.title.trim(),
    book.author.trim(),
    cleanField(book.publisher),
    cleanField(book.category),
    cleanField(book.cover_url),
    cleanField(book.summary),
  ]);
}

function getEpubSignatureValues(signature: string): string[] {
  try {
    const parsed: unknown = JSON.parse(signature);
    if (
      Array.isArray(parsed) &&
      parsed.length === EPUB_METADATA_SIGNATURE_FIELDS.length &&
      parsed.every((value) => typeof value === 'string')
    ) return parsed;
  } catch {
    // Older records may contain an invalid signature; treat the current metadata as its baseline.
  }
  return [];
}

export type EpubWritebackErrorKind =
  | 'file_missing'
  | 'permission_denied'
  | 'saf_read_only'
  | 'invalid_archive'
  | 'io_error';

export function classifyEpubWritebackError(error: unknown): {
  kind: EpubWritebackErrorKind;
  userMessage: string;
} {
  const raw = error instanceof Error ? error.message : String(error || '');
  const lower = raw.toLowerCase();
  if (/not found|no such file|enoent|filenotfound|không tìm thấy/.test(lower)) {
    return {
      kind: 'file_missing',
      userMessage: 'Không tìm thấy tệp EPUB gốc trong thư mục đã chọn.',
    };
  }
  if (/permission|securityexception|denied|chưa cấp quyền|cấp quyền/.test(lower)) {
    return {
      kind: 'permission_denied',
      userMessage: 'Thiếu quyền ghi tệp qua SAF; vui lòng cấp lại quyền thư mục ebook.',
    };
  }
  if (/read.?only|write mode|cannot open.*write|unsupported|not writable|chỉ cho phép đọc/.test(lower)) {
    return {
      kind: 'saf_read_only',
      userMessage: 'Thư mục SAF hiện tại chỉ cho phép đọc, không hỗ trợ ghi ngược EPUB.',
    };
  }
  if (/zip|opf|corrupt|invalid epub|container\.xml/.test(lower)) {
    return {
      kind: 'invalid_archive',
      userMessage: 'Cấu trúc tệp EPUB/OPF không hợp lệ để cập nhật metadata.',
    };
  }
  return {
    kind: 'io_error',
    userMessage: raw || 'Lỗi I/O khi ghi metadata vào tệp EPUB qua SAF.',
  };
}

export async function writeEpubMetadataToSource(
  folderUri: string,
  book: EbookRecord,
  options?: { updateCover?: boolean },
): Promise<{ modifiedAt: number; written: boolean }> {
  if (Capacitor.getPlatform() !== 'android' || !folderUri) {
    throw new Error('Ghi metadata ngược vào EPUB chỉ hỗ trợ trên APK Android sau khi cấp quyền folder.');
  }
  if (!isEpubMetadataComplete(book)) {
    throw new Error('Chưa đủ 6 trường metadata để ghi vào EPUB.');
  }
  try {
    const result = await EbookFolderPicker.writeEpubMetadata({
      uri: folderUri,
      relativePath: book.filePath,
      title: book.title,
      author: book.author,
      publisher: isMetadataNotFound(book.publisher) ? '' : book.publisher || '',
      category: isMetadataNotFound(book.category) ? '' : book.category || '',
      summary: isMetadataNotFound(book.summary) ? '' : book.summary || '',
      coverUrl: isMetadataNotFound(book.cover_url) ? '' : book.cover_url || '',
      updateCover: options?.updateCover !== false,
    });
    return result;
  } catch (error) {
    const classified = classifyEpubWritebackError(error);
    const wrapped = new Error(classified.userMessage) as Error & {
      kind?: EpubWritebackErrorKind;
      cause?: unknown;
    };
    wrapped.kind = classified.kind;
    wrapped.cause = error;
    throw wrapped;
  }
}

export function pairEbookWithPaper(
  ebook: EbookRecord,
  paperBook: BookRecord,
  metadataSource?: 'ebook' | 'paper',
): EbookRecord {
  const source = metadataSource === 'ebook'
    ? ebook
    : metadataSource === 'paper'
      ? paperBook
      : paperBook.is_ai_normalized
        ? paperBook
        : ebook.is_ai_normalized ? ebook : paperBook;
  return {
    ...ebook,
    ...copySharedMetadata(source),
    pairedBookId: paperBook.id,
    ...(source.is_ai_normalized
      ? { metadataWritebackStatus: 'pending', metadataWritebackError: undefined }
      : {}),
    updated_at: Date.now(),
  };
}

export function copySharedMetadata(source: BookRecord): Partial<BookRecord> {
  return {
    title: source.title,
    author: source.author,
    category: source.category,
    publisher: source.publisher,
    summary: source.summary,
    cover_url: source.cover_url,
    is_ai_normalized: source.is_ai_normalized,
    ai_normalized_fields: source.ai_normalized_fields,
  };
}

export interface EbookPairReconciliation {
  books: BookRecord[];
  ebooks: EbookRecord[];
  pairedCount: number;
  reusedAiMetadataCount: number;
  conflictCount: number;
}

export function sharedMetadataMatches(left: BookRecord, right: BookRecord): boolean {
  const normalizedFields: Array<keyof BookRecord> = ['title', 'author', 'category', 'publisher'];
  if (normalizedFields.some((field) =>
    normalizeForComparison(String(left[field] || '')) !== normalizeForComparison(String(right[field] || '')),
  )) return false;
  return ['summary', 'cover_url'].every((field) =>
    String(left[field as keyof BookRecord] || '').replace(/\s+/g, ' ').trim() ===
    String(right[field as keyof BookRecord] || '').replace(/\s+/g, ' ').trim(),
  );
}

export function reconcileEbookPairs(
  books: BookRecord[],
  ebooks: EbookRecord[],
): EbookPairReconciliation {
  const nextBooks = new Map(books.map((book) => [book.id, book]));
  const nextEbooks = new Map(ebooks.map((ebook) => [ebook.id, ebook]));
  const reservedPaperIds = new Set(
    ebooks
      .map((ebook) => ebook.pairedBookId)
      .filter((id): id is string => Boolean(id && nextBooks.has(id))),
  );
  let pairedCount = 0;
  let reusedAiMetadataCount = 0;
  let conflictCount = 0;

  const haveSameNormalizedFields = (
    left?: readonly string[],
    right?: readonly string[],
  ): boolean => {
    const leftClean = Array.from(new Set(left || []));
    const rightClean = Array.from(new Set(right || []));
    if (leftClean.length !== rightClean.length) return false;
    const rightSet = new Set(rightClean);
    return leftClean.every((field) => rightSet.has(field));
  };

  const hasSharedMetadataChange = (target: BookRecord, source: BookRecord): boolean => (
    String(target.title || '') !== String(source.title || '') ||
    String(target.author || '') !== String(source.author || '') ||
    String(target.category || '') !== String(source.category || '') ||
    String(target.publisher || '') !== String(source.publisher || '') ||
    String(target.summary || '') !== String(source.summary || '') ||
    String(target.cover_url || '') !== String(source.cover_url || '') ||
    Boolean(target.is_ai_normalized) !== Boolean(source.is_ai_normalized) ||
    !haveSameNormalizedFields(target.ai_normalized_fields, source.ai_normalized_fields)
  );

  const linkPair = (ebook: EbookRecord, paper: BookRecord): void => {
    const bothAi = Boolean(ebook.is_ai_normalized && paper.is_ai_normalized);
    if (bothAi && !sharedMetadataMatches(ebook, paper)) {
      conflictCount++;
      const pairChanged = ebook.pairedBookId !== paper.id;
      if (pairChanged) {
        nextEbooks.set(ebook.id, {
          ...ebook,
          pairedBookId: paper.id,
        });
        pairedCount++;
      }
      reservedPaperIds.add(paper.id);
      return;
    }

    if (bothAi) {
      const ebookFields = new Set(ebook.ai_normalized_fields || []);
      const paperFields = new Set(paper.ai_normalized_fields || []);
      const matchingFields = new Set(
        NORMALIZE_FIELD_KEYS.filter((field) =>
          String(ebook[field] || '').trim() === String(paper[field] || '').trim(),
        ),
      );
      const ebookCompletedFields = Array.from(new Set([
        ...ebookFields,
        ...Array.from(paperFields).filter((field) => matchingFields.has(field)),
      ]));
      const paperCompletedFields = Array.from(new Set([
        ...paperFields,
        ...Array.from(ebookFields).filter((field) => matchingFields.has(field)),
      ]));
      const pairChanged = ebook.pairedBookId !== paper.id;
      const ebookFieldsChanged = !haveSameNormalizedFields(ebook.ai_normalized_fields, ebookCompletedFields);
      const paperFieldsChanged = !haveSameNormalizedFields(paper.ai_normalized_fields, paperCompletedFields);

      if (pairChanged || ebookFieldsChanged) {
        nextEbooks.set(ebook.id, {
          ...ebook,
          ...(ebookFieldsChanged ? { ai_normalized_fields: ebookCompletedFields } : {}),
          pairedBookId: paper.id,
          ...(pairChanged
            ? { metadataWritebackStatus: 'pending', metadataWritebackError: undefined }
            : {}),
        });
      }
      if (paperFieldsChanged) {
        nextBooks.set(paper.id, { ...paper, ai_normalized_fields: paperCompletedFields });
      }
      if (pairChanged) pairedCount++;
      reservedPaperIds.add(paper.id);
      return;
    }

    const aiSource = ebook.is_ai_normalized
      ? ebook
      : paper.is_ai_normalized
        ? paper
        : null;
    const pairChanged = ebook.pairedBookId !== paper.id;
    const ebookMetadataChanged = Boolean(aiSource && aiSource !== ebook && hasSharedMetadataChange(ebook, aiSource));
    const paperMetadataChanged = Boolean(aiSource && aiSource !== paper && hasSharedMetadataChange(paper, aiSource));

    const updatedEbook: EbookRecord = (pairChanged || ebookMetadataChanged)
      ? {
          ...ebook,
          ...(ebookMetadataChanged && aiSource ? copySharedMetadata(aiSource) : {}),
          pairedBookId: paper.id,
          ...(ebookMetadataChanged ? { updated_at: Date.now() } : {}),
          ...(ebookMetadataChanged || pairChanged
            ? { metadataWritebackStatus: 'pending', metadataWritebackError: undefined }
            : {}),
        }
      : ebook;
    const updatedPaper: BookRecord = paperMetadataChanged && aiSource
      ? { ...paper, ...copySharedMetadata(aiSource), updated_at: Date.now() }
      : paper;

    if (pairChanged) pairedCount++;
    if (ebookMetadataChanged || paperMetadataChanged) reusedAiMetadataCount++;
    if (updatedEbook !== ebook) nextEbooks.set(ebook.id, updatedEbook);
    if (updatedPaper !== paper) nextBooks.set(paper.id, updatedPaper);
    reservedPaperIds.add(paper.id);
  };

  for (const ebook of ebooks) {
    if (!ebook.pairedBookId) continue;
    const paper = nextBooks.get(ebook.pairedBookId);
    if (paper) {
      linkPair(ebook, paper);
    } else {
      nextEbooks.set(ebook.id, { ...ebook, pairedBookId: undefined, updated_at: Date.now() });
    }
  }

  const candidatesByPaperId = new Map<string, EbookRecord[]>();
  const paperTitleIndex = new Map<string, BookRecord[]>();
  for (const paper of books) {
    const title = normalizeForComparison(paper.title);
    if (!title) continue;
    const candidates = paperTitleIndex.get(title) || [];
    candidates.push(paper);
    paperTitleIndex.set(title, candidates);
  }

  for (const ebook of ebooks) {
    if (ebook.pairedBookId && nextBooks.has(ebook.pairedBookId)) continue;
    const titleCandidates = new Set([
      normalizeForComparison(ebook.title),
      ...getEbookFilenameTitleCandidates(ebook.filePath),
    ].filter(Boolean));
    const matches = new Map<string, BookRecord>();
    for (const title of titleCandidates) {
      for (const paper of paperTitleIndex.get(title) || []) {
        if (reservedPaperIds.has(paper.id)) continue;
        if (!areAuthorsCompatible(ebook.author, paper.author).compatible) continue;
        matches.set(paper.id, paper);
      }
    }
    if (matches.size !== 1) continue;
    const paper = Array.from(matches.values())[0];
    const paperCandidates = candidatesByPaperId.get(paper.id) || [];
    paperCandidates.push(ebook);
    candidatesByPaperId.set(paper.id, paperCandidates);
  }

  for (const [paperId, candidates] of candidatesByPaperId) {
    if (candidates.length !== 1 || reservedPaperIds.has(paperId)) continue;
    const paper = nextBooks.get(paperId);
    if (paper) linkPair(candidates[0], paper);
  }

  return {
    books: books.map((book) => nextBooks.get(book.id) || book),
    ebooks: ebooks.map((ebook) => nextEbooks.get(ebook.id) || ebook),
    pairedCount,
    reusedAiMetadataCount,
    conflictCount,
  };
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLocaleLowerCase();
}

export function getScannedEbookPaths(scannedPaths: string[], folderName: string): string[] {
  const prefix = `${folderName}/`;
  return Array.from(new Set(
    scannedPaths
      .map((path) => {
        const normalized = path.replace(/\\/g, '/');
        return normalized.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())
          ? normalized.slice(prefix.length)
          : normalized;
      })
      .filter((path) => isSupportedEbookPath(path)),
  ));
}

export function getEbookFilesRemovedFromLibrary(
  library: Pick<EbookLibraryFile, 'books' | 'blockedFiles' | 'knownFilePaths'>,
  scannedPaths: string[],
  folderName: string,
): string[] {
  if (!library.knownFilePaths) return [];
  const knownPaths = new Set(library.knownFilePaths.map(normalizePath));
  const bookPaths = new Set(library.books.map((book) => normalizePath(book.filePath)));
  const blockedPaths = new Set(library.blockedFiles.map(normalizePath));
  return getScannedEbookPaths(scannedPaths, folderName).filter((path) => {
    const normalizedPath = normalizePath(path);
    return knownPaths.has(normalizedPath) &&
      !bookPaths.has(normalizedPath) &&
      !blockedPaths.has(normalizedPath);
  });
}

function createEbookId(): string {
  const randomId = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `ebook_${randomId}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
