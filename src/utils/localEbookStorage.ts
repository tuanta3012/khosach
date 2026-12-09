const LOCAL_EBOOK_BOOK_IDS_KEY = 'local_ebook_book_ids_v1';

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
