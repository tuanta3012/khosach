const LOCAL_EBOOK_BOOK_IDS_KEY = 'local_ebook_book_ids_v1';
const LOCAL_EBOOK_SELECTION_KEY = 'local_ebook_selection_v1';

export interface LocalEbookSelection {
  folderName: string;
  fileNames: string[];
}

export function loadLocalEbookBookIds(): string[] {
  try {
    const saved = localStorage.getItem(LOCAL_EBOOK_BOOK_IDS_KEY);
    if (!saved) return [];
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return [];
    return Array.from(new Set(parsed.filter((id): id is string => typeof id === 'string')));
  } catch (error) {
    console.warn('[Ebook] Không thể đọc danh sách ebook cục bộ:', error);
    return [];
  }
}

export function saveLocalEbookBookIds(bookIds: string[]): void {
  try {
    localStorage.setItem(LOCAL_EBOOK_BOOK_IDS_KEY, JSON.stringify(Array.from(new Set(bookIds))));
  } catch (error) {
    console.warn('[Ebook] Không thể lưu danh sách ebook cục bộ:', error);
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
    return {
      folderName: parsed.folderName,
      fileNames: parsed.fileNames.filter((name): name is string => typeof name === 'string'),
    };
  } catch (error) {
    console.warn('[Ebook] Không thể đọc thư mục ebook đã chọn:', error);
    return { folderName: '', fileNames: [] };
  }
}

export function saveLocalEbookSelection(selection: LocalEbookSelection): void {
  try {
    localStorage.setItem(LOCAL_EBOOK_SELECTION_KEY, JSON.stringify(selection));
  } catch (error) {
    console.warn('[Ebook] Không thể lưu thư mục ebook đã chọn:', error);
    throw error;
  }
}
