import type { BookRecord, EbookRecord } from '../types';

export const BOOK_RANDOM_ORDER_STORAGE_KEY = 'khosach_random_book_order_v1';

function normalizeUniqueBookIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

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

export function readPersistedRandomBookOrder(): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(BOOK_RANDOM_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeUniqueBookIds(parsed);
  } catch {
    return [];
  }
}

export function persistRandomBookOrder(order: readonly string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(BOOK_RANDOM_ORDER_STORAGE_KEY, JSON.stringify(normalizeUniqueBookIds(order)));
  } catch {
    // Ignore storage quota issues
  }
}

export function reconcilePersistedRandomOrder(
  storedOrder: readonly string[],
  currentIds: readonly string[],
  random: () => number = Math.random,
): { order: string[]; changed: boolean } {
  const normalizedStored = normalizeUniqueBookIds(storedOrder);
  const normalizedCurrent = normalizeUniqueBookIds(currentIds);

  if (normalizedStored.length === 0) {
    if (normalizedCurrent.length === 0) {
      return { order: [], changed: false };
    }
    return {
      order: shuffleBookIds(normalizedCurrent, random),
      changed: true,
    };
  }

  const storedSet = new Set(normalizedStored);
  const missingIds = normalizedCurrent.filter((id) => !storedSet.has(id));
  if (missingIds.length === 0) {
    return { order: normalizedStored, changed: false };
  }

  return {
    order: [...normalizedStored, ...missingIds],
    changed: true,
  };
}

export function createNextRandomBookOrder(
  currentIds: readonly string[],
  previousOrder: readonly string[] = [],
  random: () => number = Math.random,
): string[] {
  const normalizedCurrent = normalizeUniqueBookIds(currentIds);
  if (normalizedCurrent.length === 0) return [];
  const currentSet = new Set(normalizedCurrent);
  const comparablePrevious = normalizeUniqueBookIds(previousOrder).filter((id) => currentSet.has(id));
  return shuffleBookIds(normalizedCurrent, random, comparablePrevious);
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

const TRAILING_APPENDIX_FILE_REGEX =
  /(?:^|[\s\-_/])(?:phu[-_]?luc|appendix|appendices|afterword|postscript|bibliography|references|glossary|index|chi[-_]?muc|chu[-_]?muc|chu[-_]?thich|chu[-_]?giai|ghi[-_]?chu|endnotes?|footnotes?|rearnotes?|notes?|tai[-_]?lieu[-_]?tham[-_]?khao|thu[-_]?muc|thuat[-_]?ngu|acknowledg(?:e)?ments?|loi[-_]?cam[-_]?on|cam[-_]?on|loi[-_]?bat|about[-_]?(?:the[-_]?)?author|ve[-_]?tac[-_]?gia|other[-_]?books|also[-_]?by|sach[-_]?cung[-_]?tac[-_]?gia|tac[-_]?pham[-_]?khac|quang[-_]?cao|promo(?:tion)?|colophon|copyright|imprint|back[-_]?cover|backmatter|errata)(?:[-_]?\d*)?$/i;

const TRAILING_APPENDIX_TITLE_REGEX =
  /^(?:phụ\s*lục|appendix|appendices|lời\s*bạt|afterword|postscript|tài\s*liệu\s*tham\s*khảo|thư\s*mục(?:\s*tham\s*khảo)?|thuật\s*ngữ|bảng\s*thuật\s*ngữ|bảng\s*tra\s*cứu|chỉ\s*mục|chú\s*mục|chú\s*thích(?:\s*cuối\s*sách)?|chú\s*giải|ghi\s*chú|notes?|endnotes?|footnotes?|bibliography|references|glossary|index|lời\s*cảm\s*ơn|lời\s*tri\s*ân|cảm\s*ơn|acknowledg(?:e)?ments?|về\s*tác\s*giả|tiểu\s*sử\s*tác\s*giả|thông\s*tin\s*tác\s*giả|about\s+(?:the\s+)?author|sách\s*cùng\s*tác\s*giả|tác\s*phẩm\s*(?:cùng\s*tác\s*giả|khác)|giới\s*thiệu\s*sách\s*khác|other\s*books(?:\s+by)?|also\s*by|quảng\s*cáo(?:\s*ebook)?|thông\s*tin\s*(?:bản\s*quyền|xuất\s*bản)|bản\s*quyền|colophon|copyright|imprint|bìa\s*sau|back\s*cover|đính\s*chính|errata)(?:$|\s|[:.\-–—\d])/i;

const TRAILING_APPENDIX_SEMANTIC_TOKENS = new Set([
  'appendix',
  'doc-appendix',
  'backmatter',
  'doc-backmatter',
  'afterword',
  'doc-afterword',
  'postscript',
  'endnotes',
  'doc-endnotes',
  'footnotes',
  'rearnotes',
  'bibliography',
  'doc-bibliography',
  'glossary',
  'doc-glossary',
  'index',
  'doc-index',
  'acknowledgments',
  'acknowledgements',
  'doc-acknowledgments',
  'colophon',
  'doc-colophon',
  'copyright-page',
  'other-credits',
  'errata',
  'doc-errata',
]);

export function isTrailingAppendixSection(input: {
  href?: string;
  title?: string;
  semanticTokens?: readonly string[];
}): boolean {
  if (input.semanticTokens?.some((token) => TRAILING_APPENDIX_SEMANTIC_TOKENS.has(token.toLowerCase()))) {
    return true;
  }
  const cleanTitle = (input.title || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  if (cleanTitle && TRAILING_APPENDIX_TITLE_REGEX.test(cleanTitle)) {
    return true;
  }
  const rawHref = (input.href || '').split(/[?#]/, 1)[0];
  if (rawHref) {
    const fileStem = rawHref.split('/').pop()?.replace(/\.[^.]+$/, '') || '';
    if (fileStem && TRAILING_APPENDIX_FILE_REGEX.test(fileStem)) {
      return true;
    }
  }
  return false;
}

export function isBookProgressCompleted(
  progress: number,
  current?: number,
  total?: number,
  options?: { isLastContentPage?: boolean },
): boolean {
  if (typeof options?.isLastContentPage === 'boolean') {
    return options.isLastContentPage;
  }
  if (!Number.isFinite(progress)) return false;
  if (
    typeof current === 'number' &&
    typeof total === 'number' &&
    Number.isFinite(current) &&
    Number.isFinite(total) &&
    total > 0
  ) {
    return current >= total;
  }
  return progress >= 0.995;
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

