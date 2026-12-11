import { Capacitor } from '@capacitor/core';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';
import type { BookRecord, EbookLibraryFile, EbookRecord } from '../types';

const EBOOK_LIBRARY_STORAGE_KEY = 'ebook_library_web_v1';
const EBOOK_LIBRARY_SCHEMA_VERSION = 2;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeEbookRecord(value: unknown): EbookRecord | null {
  if (!isRecord(value)) return null;
  const filePath = typeof value.filePath === 'string' ? value.filePath.trim() : '';
  const extension = filePath.split('.').pop()?.toLowerCase();
  if (
    typeof value.id !== 'string' ||
    !value.id ||
    !filePath ||
    (extension !== 'epub' && extension !== 'pdf') ||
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
    filePath,
    format: extension,
    ...(typeof value.pairedBookId === 'string' && value.pairedBookId
      ? { pairedBookId: value.pairedBookId }
      : {}),
    fileAvailable: value.fileAvailable !== false,
  };
}

function parseLibraryFile(content: string): EbookLibraryFile {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed) || !Array.isArray(parsed.books)) {
    throw new Error('File ebook-library.json sai cấu trúc hoặc không có danh sách sách.');
  }
  const books = parsed.books.flatMap((entry) => {
    const book = normalizeEbookRecord(entry);
    return book ? [book] : [];
  });
  if (books.length !== parsed.books.length) {
    throw new Error('File ebook-library.json chứa metadata ebook không hợp lệ.');
  }
  const blockedFiles = parsed.blockedFiles === undefined
    ? []
    : Array.isArray(parsed.blockedFiles) &&
      parsed.blockedFiles.every((path): path is string => typeof path === 'string')
      ? Array.from(new Set(parsed.blockedFiles.map(normalizePath).filter(Boolean)))
      : null;
  if (!blockedFiles) {
    throw new Error('File ebook-library.json chứa danh sách file ebook bị chặn không hợp lệ.');
  }
  return {
    schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    books,
    blockedFiles,
  };
}

export async function loadEbookLibrary(folderUri: string): Promise<EbookLibraryFile> {
  if (!folderUri && Capacitor.isNativePlatform()) return emptyEbookLibrary();
  if (!Capacitor.isNativePlatform()) {
    try {
      const saved = localStorage.getItem(EBOOK_LIBRARY_STORAGE_KEY);
      return saved ? parseLibraryFile(saved) : emptyEbookLibrary();
    } catch (error) {
      console.error('[EbookLibrary] Không thể đọc metadata ebook trên thiết bị:', error);
      throw error;
    }
  }

  const result = await EbookFolderPicker.readLibraryMetadata({ uri: folderUri });
  if (!result.exists) return emptyEbookLibrary();
  if (typeof result.content !== 'string') {
    throw new Error('Plugin không trả nội dung ebook-library.json hợp lệ.');
  }
  return parseLibraryFile(result.content);
}

export async function saveEbookLibrary(
  folderUri: string,
  books: EbookRecord[],
  blockedFiles?: string[],
): Promise<EbookLibraryFile> {
  const existingLibrary = blockedFiles === undefined
    ? await loadEbookLibrary(folderUri)
    : null;
  const library: EbookLibraryFile = {
    schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION,
    updatedAt: Date.now(),
    books,
    blockedFiles: Array.from(new Set(
      (blockedFiles ?? existingLibrary?.blockedFiles ?? []).map(normalizePath).filter(Boolean),
    )),
  };
  const content = JSON.stringify(library, null, 2);
  if (!folderUri || !Capacitor.isNativePlatform()) {
    try {
      localStorage.setItem(EBOOK_LIBRARY_STORAGE_KEY, content);
    } catch (error) {
      console.error('[EbookLibrary] Không thể lưu metadata ebook trên thiết bị:', error);
      throw error;
    }
  } else {
    await EbookFolderPicker.writeLibraryMetadata({ uri: folderUri, content });
  }
  return library;
}

export function emptyEbookLibrary(): EbookLibraryFile {
  return { schemaVersion: EBOOK_LIBRARY_SCHEMA_VERSION, updatedAt: Date.now(), books: [], blockedFiles: [] };
}

export function mergeScannedEbookFiles(
  existingBooks: EbookRecord[],
  scannedPaths: string[],
  folderName: string,
  blockedFiles: string[] = [],
): EbookRecord[] {
  const blockedPathSet = new Set(blockedFiles.map(normalizePath));
  const relativePaths = new Set(
    scannedPaths
      .map((path) => path.replace(/\\/g, '/').replace(new RegExp(`^${escapeRegExp(folderName)}/`), ''))
      .filter((path) => /\.(epub|pdf)$/i.test(path) && !blockedPathSet.has(normalizePath(path))),
  );
  const existingByPath = new Map(existingBooks.map((book) => [normalizePath(book.filePath), book]));
  const scannedByNormalizedPath = new Map(
    Array.from(relativePaths, (path) => [normalizePath(path), path] as const),
  );
  const next = new Map<string, EbookRecord>();

  for (const book of existingBooks) {
    const scannedPath = scannedByNormalizedPath.get(normalizePath(book.filePath));
    if (scannedPath) {
      next.set(book.id, {
        ...book,
        filePath: scannedPath,
        fileAvailable: true,
      });
    }
  }

  for (const filePath of relativePaths) {
    if (existingByPath.has(normalizePath(filePath))) continue;
    const now = Date.now();
    const fileName = filePath.split('/').pop() || filePath;
    const extension = fileName.split('.').pop()?.toLowerCase();
    const title = fileName.replace(/\.(epub|pdf)$/i, '').replace(/[._-]+/g, ' ').trim() || fileName;
    const id = createEbookId();
    next.set(id, {
      id,
      title,
      author: 'Chưa rõ',
      category: 'Chung',
      publisher: '',
      created_at: now,
      updated_at: now,
      filePath,
      format: extension === 'pdf' ? 'pdf' : 'epub',
      fileAvailable: true,
    });
  }
  return Array.from(next.values());
}

export function pairEbookWithPaper(
  ebook: EbookRecord,
  paperBook: BookRecord,
): EbookRecord {
  const metadataSource = paperBook.is_ai_normalized
    ? paperBook
    : ebook.is_ai_normalized ? ebook : paperBook;
  return {
    ...ebook,
    ...copySharedMetadata(metadataSource),
    pairedBookId: paperBook.id,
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
  };
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLocaleLowerCase();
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
