import type { BookRecord, EbookRecord } from '../types';

export function shuffleBookIds(
  ids: readonly string[],
  random: () => number = Math.random,
  previousOrder: readonly string[] = [],
): string[] {
  const shuffled = [...ids];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const randomIndex = Math.min(index, Math.max(0, Math.floor(random() * (index + 1))));
    [shuffled[index], shuffled[randomIndex]] = [shuffled[randomIndex], shuffled[index]];
  }

  if (
    shuffled.length > 1 &&
    shuffled.length === previousOrder.length &&
    shuffled.every((id, index) => id === previousOrder[index])
  ) {
    [shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]];
  }
  return shuffled;
}

function isEbookRecord(book: BookRecord): book is EbookRecord {
  return 'filePath' in book && 'format' in book && (book.format === 'epub' || book.format === 'pdf');
}

function getRecentTimestamp(
  book: BookRecord,
  ebookLastOpenedAt: Readonly<Record<string, number>>,
): number {
  if (isEbookRecord(book)) return ebookLastOpenedAt[book.id] || 0;
  if (typeof book.updated_at === 'number' && book.updated_at > 0) return book.updated_at;
  if (typeof book.created_at === 'number' && book.created_at > 0) return book.created_at;
  return 0;
}

export const PAPER_TAB_ACTIVITY_STORAGE_KEY = 'khosach_paper_last_activity_at_v1';
export const EBOOK_TAB_ACTIVITY_STORAGE_KEY = 'khosach_ebook_last_activity_at_v1';

export type PrimaryLibraryTab = 'paper' | 'ebook';

export function isBookProgressCompleted(
  progress: number,
  current?: number,
  total?: number,
): boolean {
  if (!Number.isFinite(progress)) return false;
  if (progress >= 0.97) return true;
  if (
    typeof current === 'number' &&
    typeof total === 'number' &&
    Number.isFinite(current) &&
    Number.isFinite(total) &&
    total > 0 &&
    current >= total - 1 &&
    progress >= 0.92
  ) {
    return true;
  }
  return false;
}

export function isEbookCompleted(book: BookRecord): boolean {
  if (!isEbookRecord(book)) return false;
  return book.isCompleted === true;
}

export function getLatestLibraryTabTimestamp(
  _books: readonly BookRecord[],
  ebooks: readonly EbookRecord[],
  tab: PrimaryLibraryTab,
  storedInteractionAt = 0,
): number {
  let latest = Number.isFinite(storedInteractionAt) && storedInteractionAt > 0 ? storedInteractionAt : 0;
  if (tab === 'paper') {
    // Only explicit local user actions (tracked in storedInteractionAt) determine paper tab recency;
    // never use book.updated_at or book.created_at since background sync/AI/pairing mutate them.
    return latest;
  }
  // For ebooks, fall back only to genuine user reading/listening timestamps if storedInteractionAt
  // hasn't captured a newer action; ignore ebook.updated_at, ebook.created_at, and completedAt.
  for (const ebook of ebooks) {
    const t = Math.max(
      ebook.lastOpenedAt || 0,
      ebook.lastReaderUpdatedAt || 0,
    );
    if (t > latest) latest = t;
  }
  return latest;
}

export function getOrderedPrimaryLibraryTabs(
  paperActivityAt: number,
  ebookActivityAt: number,
): readonly [PrimaryLibraryTab, PrimaryLibraryTab] {
  return ebookActivityAt > paperActivityAt ? ['ebook', 'paper'] : ['paper', 'ebook'];
}

export function getDefaultPrimaryLibraryCategory(
  orderedTabs: readonly PrimaryLibraryTab[],
  isEbookTabVisible: boolean,
): 'ALL' | 'Ebook' {
  if (isEbookTabVisible && orderedTabs[0] === 'ebook') {
    return 'Ebook';
  }
  return 'ALL';
}

export function recordLibraryTabInteraction(tab: PrimaryLibraryTab, timestamp = Date.now()): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return;
    const key = tab === 'ebook' ? EBOOK_TAB_ACTIVITY_STORAGE_KEY : PAPER_TAB_ACTIVITY_STORAGE_KEY;
    const existing = Number(localStorage.getItem(key) || '0');
    const nextTimestamp = Number.isFinite(existing) && existing > timestamp
      ? existing
      : Math.floor(timestamp);
    localStorage.setItem(key, String(nextTimestamp));
  } catch {
    // Ignore storage quota issues
  }
}

export function readLibraryTabInteraction(tab: PrimaryLibraryTab): number {
  try {
    if (typeof localStorage === 'undefined') return 0;
    const key = tab === 'ebook' ? EBOOK_TAB_ACTIVITY_STORAGE_KEY : PAPER_TAB_ACTIVITY_STORAGE_KEY;
    const parsed = Number(localStorage.getItem(key) || '0');
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function compareBooksByRecent(
  left: BookRecord,
  right: BookRecord,
  ebookLastOpenedAt: Readonly<Record<string, number>>,
  options?: { pushCompletedToBottom?: boolean },
): number {
  if (options?.pushCompletedToBottom) {
    const leftDone = isEbookCompleted(left);
    const rightDone = isEbookCompleted(right);
    if (leftDone !== rightDone) {
      return leftDone ? 1 : -1;
    }
    if (leftDone && rightDone) {
      const leftCompletedAt = (left as EbookRecord).completedAt || getRecentTimestamp(left, ebookLastOpenedAt);
      const rightCompletedAt = (right as EbookRecord).completedAt || getRecentTimestamp(right, ebookLastOpenedAt);
      if (rightCompletedAt !== leftCompletedAt) return rightCompletedAt - leftCompletedAt;
      return (left.title || '').localeCompare(right.title || '', 'vi', { sensitivity: 'base' });
    }
  }
  const timestampDifference =
    getRecentTimestamp(right, ebookLastOpenedAt) -
    getRecentTimestamp(left, ebookLastOpenedAt);
  if (timestampDifference !== 0) return timestampDifference;
  return (left.title || '').localeCompare(right.title || '', 'vi', { sensitivity: 'base' });
}

