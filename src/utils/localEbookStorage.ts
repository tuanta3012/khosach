import { log } from './logger';
import { isSupportedEbookFileName } from './ebookMatcher';

const LOCAL_EBOOK_BOOK_IDS_KEY = 'local_ebook_book_ids_v1';
const LOCAL_EBOOK_SELECTION_KEY = 'local_ebook_selection_v1';
const LOCAL_EBOOK_FILE_PATHS_KEY = 'local_ebook_file_paths_v1';
const LOCAL_EBOOK_LAST_SCAN_AT_KEY = 'local_ebook_last_scan_at_v1';
export const LOCAL_EBOOK_LIBRARY_CACHE_KEY = 'ebook_library_cache_v1';

export interface LocalEbookSelection {
  folderName: string;
  fileNames: string[];
  folderUri?: string;
}

export type LocalEbookFilePaths = Record<string, string[]>;

export function hasAttachedEbookLibrary(selection?: LocalEbookSelection | null): boolean {
  const target = selection ?? loadLocalEbookSelection();
  return Boolean(target.folderUri || target.fileNames.length > 0);
}

export function loadLocalEbookBookIds(): string[] {
  try {
    const saved = localStorage.getItem(LOCAL_EBOOK_BOOK_IDS_KEY);
    if (!saved) return [];
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return [];
    const savedIds = Array.from(new Set(parsed.filter((id): id is string => typeof id === 'string')));
    const supportedPaths = loadLocalEbookFilePaths();
    const hasSupportedSelection = loadLocalEbookSelection().fileNames.length > 0;
    return savedIds.filter((id) => Boolean(supportedPaths[id]?.length) || hasSupportedSelection);
  } catch (error) {
    log.warn('[Ebook] Không thể đọc danh sách ebook cục bộ:', error);
    return [];
  }
}

export function saveLocalEbookBookIds(bookIds: string[]): void {
  try {
    localStorage.setItem(LOCAL_EBOOK_BOOK_IDS_KEY, JSON.stringify(Array.from(new Set(bookIds))));
  } catch (error) {
    log.warn('[Ebook] Không thể lưu danh sách ebook cục bộ:', error);
    throw error;
  }
}

export function loadLocalEbookSelection(): LocalEbookSelection {
  try {
    const saved = localStorage.getItem(LOCAL_EBOOK_SELECTION_KEY);
    if (!saved) return { folderName: '', fileNames: [] };
    const parsed: unknown = JSON.parse(saved);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('folderName' in parsed) ||
      !('fileNames' in parsed) ||
      typeof parsed.folderName !== 'string' ||
      !Array.isArray(parsed.fileNames)
    ) {
      return { folderName: '', fileNames: [] };
    }
    const selection: LocalEbookSelection = {
      folderName: parsed.folderName,
      fileNames: parsed.fileNames.filter(
        (name): name is string => typeof name === 'string' && isSupportedEbookFileName(name),
      ),
    };
    if ('folderUri' in parsed && typeof parsed.folderUri === 'string') {
      selection.folderUri = parsed.folderUri;
    }
    return selection;
  } catch (error) {
    log.warn('[Ebook] Không thể đọc thư mục ebook đã chọn:', error);
    return { folderName: '', fileNames: [] };
  }
}

export function saveLocalEbookSelection(selection: LocalEbookSelection): void {
  try {
    localStorage.setItem(LOCAL_EBOOK_SELECTION_KEY, JSON.stringify(selection));
  } catch (error) {
    log.warn('[Ebook] Không thể lưu thư mục ebook đã chọn:', error);
    throw error;
  }
}

export function disconnectLocalEbookLibrary(): void {
  localStorage.setItem(LOCAL_EBOOK_SELECTION_KEY, JSON.stringify({ folderName: '', fileNames: [] }));
  localStorage.setItem(LOCAL_EBOOK_BOOK_IDS_KEY, JSON.stringify([]));
  localStorage.setItem(LOCAL_EBOOK_FILE_PATHS_KEY, JSON.stringify({}));
  localStorage.removeItem(LOCAL_EBOOK_LAST_SCAN_AT_KEY);
  try {
    localStorage.removeItem(LOCAL_EBOOK_LIBRARY_CACHE_KEY);
  } catch {}
}

export function loadLocalEbookLastScanAt(): number {
  try {
    const saved = localStorage.getItem(LOCAL_EBOOK_LAST_SCAN_AT_KEY);
    if (!saved) return 0;
    const timestamp = Number(saved);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
  } catch (error) {
    log.warn('[Ebook] Không thể đọc thời điểm đối chiếu gần nhất:', error);
    return 0;
  }
}

export function saveLocalEbookLastScanAt(timestamp = Date.now()): void {
  try {
    localStorage.setItem(LOCAL_EBOOK_LAST_SCAN_AT_KEY, String(timestamp));
  } catch (error) {
    log.warn('[Ebook] Không thể lưu thời điểm đối chiếu gần nhất:', error);
    throw error;
  }
}

export function loadLocalEbookFilePaths(): LocalEbookFilePaths {
  try {
    const saved = localStorage.getItem(LOCAL_EBOOK_FILE_PATHS_KEY);
    if (!saved) return {};
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

    const filePaths: LocalEbookFilePaths = {};
    for (const [bookId, paths] of Object.entries(parsed)) {
      if (Array.isArray(paths)) {
        filePaths[bookId] = Array.from(new Set(paths.filter(
          (path): path is string => typeof path === 'string' && isSupportedEbookFileName(path),
        )));
        if (filePaths[bookId].length === 0) delete filePaths[bookId];
      }
    }
    return filePaths;
  } catch (error) {
    log.warn('[Ebook] Không thể đọc đường dẫn ebook cục bộ:', error);
    return {};
  }
}

export function saveLocalEbookFilePaths(filePaths: LocalEbookFilePaths): void {
  try {
    localStorage.setItem(LOCAL_EBOOK_FILE_PATHS_KEY, JSON.stringify(filePaths));
  } catch (error) {
    log.warn('[Ebook] Không thể lưu đường dẫn ebook cục bộ:', error);
    throw error;
  }
}
