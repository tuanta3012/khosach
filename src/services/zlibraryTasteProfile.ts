import type { BookRecord, EbookRecord } from '../types';
import { normalizeForComparison } from '../utils/fuzzyMatcher';
import { normalizeMetadataLanguageCode } from '../utils/languageDetection';
import { getMetadataDisplayValue } from '../utils/metadataSentinel';
import { log } from '../utils/logger';

export type ZLibraryRecommendationMode =
  | 'for_you'
  | 'history'
  | 'authors'
  | 'genres'
  | 'discover';

export type ZLibraryLanguagePool = 'vi' | 'en' | 'other_lang';

export interface ZLibraryLanguageRatios {
  vi: number;
  en: number;
  other_lang: number;
}

// Mục tiêu phân bổ ngôn ngữ mặc định: 60% Tiếng Việt, 30% Tiếng Anh, 10% Ngoại ngữ khác
export const DEFAULT_ZLIBRARY_LANGUAGE_RATIOS: ZLibraryLanguageRatios = {
  vi: 0.6,
  en: 0.3,
  other_lang: 0.1,
};

export interface ZLibraryRecommendationModeOption {
  id: ZLibraryRecommendationMode;
  label: string;
  description: string;
}

export const ZLIBRARY_RECOMMENDATION_MODES: readonly ZLibraryRecommendationModeOption[] = [
  {
    id: 'for_you',
    label: 'Dành cho bạn',
    description: 'Phối hợp lịch sử tải Z-Library, tác giả yêu thích, thể loại trong kho và khám phá mới',
  },
  {
    id: 'history',
    label: 'Từ lịch sử tải',
    description: 'Sách tương tự những đầu sách bạn đã tải từ Z-Library và đang đọc gần đây',
  },
  {
    id: 'authors',
    label: 'Cùng tác giả',
    description: 'Tác phẩm khác chưa có trong kho của các tác giả bạn yêu thích',
  },
  {
    id: 'genres',
    label: 'Chủ đề của tôi',
    description: 'Tuyển chọn theo thể loại và chủ đề chiếm ưu thế trong tủ sách của bạn',
  },
  {
    id: 'discover',
    label: 'Khám phá',
    description: 'Sách phổ biến, kinh điển và xu hướng mới để mở rộng góc nhìn',
  },
];

export const ZLIBRARY_TASTE_HISTORY_STORAGE_KEY = 'khosach_zlib_taste_history_v1';
export const ZLIBRARY_TASTE_CHANGED_EVENT = 'khosach:zlib-taste-changed';

const MAX_LOCAL_DOWNLOADS = 80;
const MAX_LOCAL_CLICKS = 60;
const MAX_DISMISSED_IDS = 200;
const MAX_DISMISSED_ENTRIES = 120;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ZLibraryHistoryEntry {
  externalSourceId: string;
  id?: string;
  hash?: string;
  title: string;
  author: string;
  language?: string;
  tags?: string[];
  timestamp: number;
}

export interface ZLibraryDismissedEntry {
  externalSourceId: string;
  title: string;
  author: string;
  language?: string;
  tags?: string[];
  editionKeys?: string[];
  timestamp: number;
}

export interface ZLibraryTasteHistory {
  downloads: ZLibraryHistoryEntry[];
  clicks: ZLibraryHistoryEntry[];
  dismissedIds: string[];
  dismissedEntries?: ZLibraryDismissedEntry[];
}

export interface ZLibrarySeedBook {
  id: string;
  hash: string;
  externalSourceId: string;
  title: string;
  author: string;
  language?: string;
  source: 'remote_download' | 'local_download' | 'local_ebook';
  weight: number;
}

export interface ZLibraryWeightedTerm {
  raw: string;
  normalized: string;
  canonicalKey?: string;
  weight: number;
  count: number;
  fromHistory: boolean;
  viQuery?: string;
  otherQuery?: string;
  enQuery?: string;
}

export interface ZLibraryTasteProfile {
  seedBooks: ZLibrarySeedBook[];
  topAuthors: ZLibraryWeightedTerm[];
  topCategories: ZLibraryWeightedTerm[];
  topKeywords: ZLibraryWeightedTerm[];
  authorWeights: Map<string, ZLibraryWeightedTerm>;
  authorCanonicalWeights: Map<string, ZLibraryWeightedTerm>;
  categoryWeights: Map<string, ZLibraryWeightedTerm>;
  keywordWeights: Map<string, ZLibraryWeightedTerm>;
  negativeAuthorPenalties: Map<string, number>;
  negativeCategoryPenalties: Map<string, number>;
  negativeKeywordPenalties: Map<string, number>;
  paperTitleAuthorKeys: Set<string>;
  dismissedIds: Set<string>;
  dismissedEditionKeys: Set<string>;
  dismissedEntries: ZLibraryDismissedEntry[];
  preferredViRatio: number;
  preferredLanguageRatios: ZLibraryLanguageRatios;
  hasPersonalSignals: boolean;
  historyCount: number;
  libraryCount: number;
  summaryHighlights: string[];
}

export interface ZLibraryScorableItem {
  id: string;
  hash: string;
  externalSourceId: string;
  title: string;
  author: string;
  format: 'epub' | 'pdf';
  year?: string;
  language?: string;
  coverUrl?: string;
  description?: string;
  recommendationTags?: string[];
  recommendationPool?: ZLibraryLanguagePool | 'other';
  recommendationSource?: 'history' | 'author' | 'genre' | 'discover' | 'ai';
  recommendationReason?: string;
  recommendationScore?: number;
  recommendationSeedTitle?: string;
  matchedLocalKind?: 'ebook' | 'paper';
}

const UNKNOWN_AUTHOR_TERMS = new Set([
  'chua ro',
  'khuyet danh',
  'unknown',
  'dang cap nhat',
  'nhieu tac gia',
  'anonymous',
  'n a',
  'na',
  'none',
  'khac',
  'various',
  'various authors',
  'editor',
  'ban bien tap',
  'nha xuat ban',
  'tong hop',
  'khong ro',
]);

const IGNORED_CATEGORY_TERMS = new Set([
  'none',
  'chua phan loai',
  'khac',
  'tong hop',
  'general',
  'other',
  'uncategorized',
  'unknown',
  'chua ro',
  'dang cap nhat',
  'sach khac',
  'sach hay',
  'sach noi',
  'ebook',
]);

const TITLE_STOP_WORDS = new Set([
  // Vietnamese common function words & edition noise
  'cua', 'cho', 'voi', 'trong', 'ngoai', 'tren', 'duoi', 'nguoi', 'nhung', 'cac', 'mot',
  'hai', 'ba', 'nay', 'kia', 'khi', 'neu', 'nhu', 'ma', 'va', 'hoac',
  'la', 'co', 'khong', 'duoc', 'bi', 'boi', 'tu', 'den', 've', 'theo', 'cung', 'se',
  'da', 'dang', 'rat', 'qua', 'lam', 'the', 'nao', 'sao', 'gi', 'ai', 'dau', 'day',
  'do', 'di', 'ra', 'vao', 'len', 'xuong', 'lai', 'chi', 'ca', 'moi', 'tat', 'hon',
  'nhat', 'tap', 'quyen', 'phan', 'chuong', 'so', 'ban', 'tai', 'nxb', 'in',
  'lan', 'ebook', 'pdf', 'epub', 'full', 'dich', 'gia', 'sach', 'cuon', 'bo', 'truyen',
  'nha', 'xuat', 'phien', 'tac', 'pham', 'tuyen', 'chinh', 'hoc', 'nam', 'ngay', 'doi',
  'cuoc', 'song', 'gioi', 'tuoi', 'nho', 'lon', 'hay', 'dep', 'yeu', 'su',
  'cach', 'de', 'mat', 'cau', 'chuyen', 'hanh', 'trinh', 'con',
  'duong', 'nguon', 'goc', 'nang', 'cao', 'nhap', 'mon', 'cam',
  'huong', 'dan', 'ly', 'thuyet', 'thuc', 'bai', 'giai', 'thich',
  // English common stop words & edition noise
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'about', 'after',
  'before', 'between', 'under', 'over', 'again', 'then', 'once', 'here', 'there', 'when',
  'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'only', 'own', 'same', 'than', 'too', 'very', 'can', 'will', 'just',
  'book', 'books', 'edition', 'revised', 'updated', 'guide', 'complete', 'handbook',
  'introduction', 'principles', 'theory', 'practice', 'volume', 'vol', 'part', 'series',
  'novel', 'story', 'stories', 'life', 'world', 'history', 'modern', 'classic', 'new',
  'art', 'science', 'little', 'great', 'best', 'one', 'two', 'three', 'first', 'second',
]);

interface CategoryQueryMapping {
  match: string[];
  viQuery: string;
  otherQuery: string;
}

// Dùng cụm từ tìm kiếm gọn 1–2 từ khóa cốt lõi để EAPI trả về tập ứng viên rộng hơn, sau đó lọc & xếp hạng chính xác ở client
const CATEGORY_QUERY_MAPPINGS: readonly CategoryQueryMapping[] = [
  {
    match: ['tam ly', 'psychology', 'tinh than', 'cam xuc', 'hanh vi'],
    viQuery: 'tâm lý học',
    otherQuery: 'psychology',
  },
  {
    match: ['ky nang', 'phat trien ban than', 'self help', 'self-help', 'tu duy', 'thoi quen'],
    viQuery: 'kỹ năng sống',
    otherQuery: 'self improvement',
  },
  {
    match: ['kinh te', 'tai chinh', 'dau tu', 'economics', 'finance', 'investing'],
    viQuery: 'tài chính đầu tư',
    otherQuery: 'finance investing',
  },
  {
    match: ['kinh doanh', 'quan tri', 'khoi nghiep', 'business', 'management', 'leadership', 'marketing'],
    viQuery: 'kinh doanh',
    otherQuery: 'business strategy',
  },
  {
    match: ['lich su', 'history', 'van minh', 'dia ly'],
    viQuery: 'lịch sử',
    otherQuery: 'world history',
  },
  {
    match: ['triet hoc', 'philosophy', 'chinh tri', 'xa hoi'],
    viQuery: 'triết học',
    otherQuery: 'philosophy',
  },
  {
    match: ['trinh tham', 'bi an', 'mystery', 'thriller', 'crime', 'detective', 'kinh di', 'horror'],
    viQuery: 'trinh thám',
    otherQuery: 'mystery thriller',
  },
  {
    match: ['khoa hoc vien tuong', 'gia tuong', 'sci fi', 'scifi', 'science fiction', 'fantasy'],
    viQuery: 'viễn tưởng',
    otherQuery: 'science fiction',
  },
  {
    match: ['khoa hoc', 'vat ly', 'sinh hoc', 'vu tru', 'science', 'physics', 'biology'],
    viQuery: 'khoa học',
    otherQuery: 'popular science',
  },
  {
    match: ['van hoc', 'tieu thuyet', 'literature', 'fiction', 'truyen ngan', 'tan van'],
    viQuery: 'tiểu thuyết',
    otherQuery: 'literary fiction',
  },
  {
    match: ['cong nghe', 'lap trinh', 'cntt', 'software', 'programming', 'computer', 'ai', 'du lieu'],
    viQuery: 'lập trình',
    otherQuery: 'software engineering',
  },
  {
    match: ['y hoc', 'suc khoe', 'dinh duong', 'medical', 'health', 'medicine', 'wellness'],
    viQuery: 'sức khỏe',
    otherQuery: 'health nutrition',
  },
  {
    match: ['hoi ky', 'tu truyen', 'tieu su', 'memoir', 'biography', 'autobiography'],
    viQuery: 'hồi ký',
    otherQuery: 'biography memoir',
  },
  {
    match: ['nghe thuat', 'thiet ke', 'kien truc', 'am nhac', 'dien anh', 'art', 'design'],
    viQuery: 'nghệ thuật',
    otherQuery: 'art design',
  },
  {
    match: ['giao duc', 'nuoi day con', 'gia dinh', 'parenting', 'education'],
    viQuery: 'nuôi dạy con',
    otherQuery: 'parenting education',
  },
  {
    match: ['lang man', 'tinh cam', 'romance'],
    viQuery: 'tình cảm',
    otherQuery: 'romance novel',
  },
];

const UNIQUE_VIETNAMESE_DIACRITIC_REGEX =
  /[ăâđêôơưảãạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏõọồốổỗộờớởỡợủũụừứửữựỷỹỵ]/i;

export function parseZLibraryExternalSourceId(
  externalSourceId?: string,
): { id: string; hash: string } | null {
  if (!externalSourceId) return null;
  const match = externalSourceId.trim().match(/^zlibrary:([^:\s]+):([^:\s]+)$/i);
  if (!match) return null;
  return { id: match[1], hash: match[2] };
}

function isLocalStorageAvailable(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage !== null;
  } catch {
    return false;
  }
}

function buildFallbackDismissedEditionKey(title?: string, author?: string): string {
  const normTitle = normalizeForComparison(title || '');
  if (!normTitle) return '';
  const normAuthor = canonicalizeAuthorKey(author || '') || normalizeForComparison(author || '');
  return normAuthor ? `ta:${normTitle}||${normAuthor}` : `t0:${normTitle}`;
}

export function loadZLibraryTasteHistory(): ZLibraryTasteHistory {
  const empty: ZLibraryTasteHistory = {
    downloads: [],
    clicks: [],
    dismissedIds: [],
    dismissedEntries: [],
  };
  if (!isLocalStorageAvailable()) return empty;
  try {
    const raw = localStorage.getItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY);
    if (!raw) return empty;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    const record = parsed as Record<string, unknown>;
    const cleanEntries = (arr: unknown, limit: number): ZLibraryHistoryEntry[] => {
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((item): item is ZLibraryHistoryEntry => Boolean(
          item &&
          typeof item === 'object' &&
          typeof (item as ZLibraryHistoryEntry).externalSourceId === 'string' &&
          typeof (item as ZLibraryHistoryEntry).title === 'string' &&
          typeof (item as ZLibraryHistoryEntry).timestamp === 'number',
        ))
        .slice(0, limit);
    };
    const dismissedIds = Array.isArray(record.dismissedIds)
      ? record.dismissedIds
        .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
        .map((id) => id.trim().toLowerCase())
        .slice(0, MAX_DISMISSED_IDS)
      : [];
    const dismissedEntries: ZLibraryDismissedEntry[] = Array.isArray(record.dismissedEntries)
      ? record.dismissedEntries
        .filter((entry): entry is ZLibraryDismissedEntry => Boolean(
          entry &&
          typeof entry === 'object' &&
          typeof (entry as ZLibraryDismissedEntry).externalSourceId === 'string' &&
          typeof (entry as ZLibraryDismissedEntry).timestamp === 'number',
        ))
        .map((entry) => ({
          externalSourceId: entry.externalSourceId.trim().toLowerCase(),
          title: typeof entry.title === 'string' ? entry.title.trim() : '',
          author: typeof entry.author === 'string' ? entry.author.trim() : '',
          ...(typeof entry.language === 'string' && entry.language.trim()
            ? { language: entry.language.trim() }
            : {}),
          ...(Array.isArray(entry.tags) && entry.tags.length > 0
            ? { tags: entry.tags.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).slice(0, 8) }
            : {}),
          ...(Array.isArray(entry.editionKeys) && entry.editionKeys.length > 0
            ? { editionKeys: entry.editionKeys.filter((k): k is string => typeof k === 'string' && Boolean(k.trim())).slice(0, 8) }
            : {}),
          timestamp: entry.timestamp,
        }))
        .slice(0, MAX_DISMISSED_ENTRIES)
      : [];
    return {
      downloads: cleanEntries(record.downloads, MAX_LOCAL_DOWNLOADS),
      clicks: cleanEntries(record.clicks, MAX_LOCAL_CLICKS),
      dismissedIds,
      dismissedEntries,
    };
  } catch (error) {
    log.warn('[ZLibraryTaste] Không thể đọc lịch sử sở thích:', error);
    return empty;
  }
}

export function saveZLibraryTasteHistory(
  history: ZLibraryTasteHistory,
  options?: { notify?: boolean },
): void {
  if (!isLocalStorageAvailable()) return;
  try {
    const cleanDismissedEntries = (history.dismissedEntries || [])
      .filter((entry) => entry && typeof entry.externalSourceId === 'string' && entry.externalSourceId.trim())
      .slice(0, MAX_DISMISSED_ENTRIES);
    const payload: ZLibraryTasteHistory = {
      downloads: history.downloads.slice(0, MAX_LOCAL_DOWNLOADS),
      clicks: history.clicks.slice(0, MAX_LOCAL_CLICKS),
      dismissedIds: Array.from(new Set(history.dismissedIds.map((id) => id.trim().toLowerCase()).filter(Boolean)))
        .slice(0, MAX_DISMISSED_IDS),
      ...(cleanDismissedEntries.length > 0 ? { dismissedEntries: cleanDismissedEntries } : {}),
    };
    localStorage.setItem(ZLIBRARY_TASTE_HISTORY_STORAGE_KEY, JSON.stringify(payload));
    if (options?.notify !== false && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(ZLIBRARY_TASTE_CHANGED_EVENT));
    }
  } catch (error) {
    log.warn('[ZLibraryTaste] Không thể lưu lịch sử sở thích:', error);
  }
}

function upsertHistoryEntry(
  entries: ZLibraryHistoryEntry[],
  item: {
    externalSourceId: string;
    id?: string;
    hash?: string;
    title: string;
    author: string;
    language?: string;
    recommendationTags?: string[];
  },
  maxSize: number,
  now = Date.now(),
): ZLibraryHistoryEntry[] {
  const key = item.externalSourceId.trim().toLowerCase();
  if (!key || !item.title.trim()) return entries;
  const parsed = parseZLibraryExternalSourceId(item.externalSourceId);
  const nextEntry: ZLibraryHistoryEntry = {
    externalSourceId: item.externalSourceId.trim(),
    id: item.id || parsed?.id,
    hash: item.hash || parsed?.hash,
    title: item.title.trim(),
    author: (item.author || '').trim(),
    ...(item.language ? { language: item.language } : {}),
    ...(item.recommendationTags && item.recommendationTags.length > 0
      ? { tags: item.recommendationTags.slice(0, 8) }
      : {}),
    timestamp: now,
  };
  return [
    nextEntry,
    ...entries.filter((entry) => entry.externalSourceId.trim().toLowerCase() !== key),
  ].slice(0, maxSize);
}

export function recordZLibraryDownloadHistory(item: {
  externalSourceId: string;
  id?: string;
  hash?: string;
  title: string;
  author: string;
  language?: string;
  recommendationTags?: string[];
}): void {
  const history = loadZLibraryTasteHistory();
  history.downloads = upsertHistoryEntry(history.downloads, item, MAX_LOCAL_DOWNLOADS);
  const key = item.externalSourceId.trim().toLowerCase();
  history.dismissedIds = history.dismissedIds.filter((id) => id !== key);
  if (history.dismissedEntries?.length) {
    history.dismissedEntries = history.dismissedEntries.filter(
      (entry) => entry.externalSourceId.trim().toLowerCase() !== key,
    );
  }
  saveZLibraryTasteHistory(history);
}

export function recordZLibraryBookClick(item: {
  externalSourceId: string;
  id?: string;
  hash?: string;
  title: string;
  author: string;
  language?: string;
  recommendationTags?: string[];
}): void {
  const history = loadZLibraryTasteHistory();
  history.clicks = upsertHistoryEntry(history.clicks, item, MAX_LOCAL_CLICKS);
  saveZLibraryTasteHistory(history);
}

export function dismissZLibraryBook(
  target:
    | string
    | {
        externalSourceId: string;
        title?: string;
        author?: string;
        language?: string;
        recommendationTags?: string[];
        editionKeys?: string[];
      },
): void {
  const payload = typeof target === 'string'
    ? { externalSourceId: target }
    : target;
  const key = (payload.externalSourceId || '').trim().toLowerCase();
  if (!key) return;

  const history = loadZLibraryTasteHistory();
  history.dismissedIds = [key, ...history.dismissedIds.filter((id) => id !== key)].slice(0, MAX_DISMISSED_IDS);

  if (payload.title || payload.author || payload.recommendationTags?.length || payload.editionKeys?.length) {
    const fallbackEditionKey = buildFallbackDismissedEditionKey(payload.title, payload.author);
    const editionKeys = Array.from(new Set([
      ...(payload.editionKeys || []),
      ...(fallbackEditionKey ? [fallbackEditionKey] : []),
    ].map((ek) => ek.trim()).filter(Boolean))).slice(0, 8);
    const nextEntry: ZLibraryDismissedEntry = {
      externalSourceId: key,
      title: (payload.title || '').trim(),
      author: (payload.author || '').trim(),
      ...(payload.language ? { language: payload.language.trim() } : {}),
      ...(payload.recommendationTags && payload.recommendationTags.length > 0
        ? { tags: payload.recommendationTags.slice(0, 8) }
        : {}),
      ...(editionKeys.length > 0 ? { editionKeys } : {}),
      timestamp: Date.now(),
    };
    const existingEntries = history.dismissedEntries || [];
    history.dismissedEntries = [
      nextEntry,
      ...existingEntries.filter((entry) => entry.externalSourceId.trim().toLowerCase() !== key),
    ].slice(0, MAX_DISMISSED_ENTRIES);
  }

  saveZLibraryTasteHistory(history);
}

export function clearZLibraryDismissedBooks(): void {
  const history = loadZLibraryTasteHistory();
  history.dismissedIds = [];
  history.dismissedEntries = [];
  saveZLibraryTasteHistory(history);
}

/**
 * Chuẩn hóa tên tác giả dạng đảo ("Carnegie, Dale" -> "Dale Carnegie")
 * trước khi tách nhiều đồng tác giả, tránh cắt đôi họ và tên.
 */
function normalizeAuthorCommaSegment(segment: string): string[] {
  const cleaned = segment.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  if (!cleaned.includes(',')) return [cleaned];

  const commaParts = cleaned
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (commaParts.length === 2) {
    const leftWords = commaParts[0].split(/\s+/).filter(Boolean);
    const rightWords = commaParts[1].split(/\s+/).filter(Boolean);
    // Dạng chuẩn thư mục "Họ, Tên [Đệm]" thường có vế trái 1–2 từ, vế phải 1–3 từ (vd: "Carnegie, Dale", "García Márquez, Gabriel")
    if (
      leftWords.length >= 1 &&
      leftWords.length <= 2 &&
      rightWords.length >= 1 &&
      rightWords.length <= 3
    ) {
      return [`${commaParts[1]} ${commaParts[0]}`.replace(/\s+/g, ' ').trim()];
    }
  }

  return commaParts;
}

export function canonicalizeAuthorKey(rawAuthor?: string): string {
  const norm = normalizeForComparison(rawAuthor || '');
  if (!norm) return '';
  const tokens = norm.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length >= 2 && tokens.length <= 4) {
    return [...tokens].sort().join(' ');
  }
  return norm;
}

export function splitAuthors(rawAuthor?: string): string[] {
  const clean = getMetadataDisplayValue(rawAuthor);
  if (!clean) return [];

  const majorChunks = clean.split(/\s*(?:;|\/|&|\||\bvà\b|\band\b|\bwith\b)\s*/i);
  const parts = majorChunks
    .flatMap((chunk) => normalizeAuthorCommaSegment(chunk))
    .map((part) => part.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim())
    .filter((part) => part.length >= 3 && part.length <= 60);

  const valid: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const norm = normalizeForComparison(part);
    const canonical = canonicalizeAuthorKey(part);
    if (!norm || norm.length < 3 || UNKNOWN_AUTHOR_TERMS.has(norm)) continue;
    if (/^\d+$/.test(norm)) continue;
    if (seen.has(norm) || (canonical && seen.has(canonical))) continue;
    seen.add(norm);
    if (canonical) seen.add(canonical);
    valid.push(part);
  }
  return valid.slice(0, 3);
}

function mapCategoryToQueries(rawCategory: string): { viQuery: string; otherQuery: string } | null {
  const norm = normalizeForComparison(rawCategory);
  if (!norm || norm.length < 2 || IGNORED_CATEGORY_TERMS.has(norm)) return null;
  for (const mapping of CATEGORY_QUERY_MAPPINGS) {
    if (mapping.match.some((token) => norm.includes(token))) {
      return { viQuery: mapping.viQuery, otherQuery: mapping.otherQuery };
    }
  }
  return { viQuery: rawCategory.trim(), otherQuery: rawCategory.trim() };
}

function extractTitleKeywords(title?: string): string[] {
  if (!title) return [];
  const stripped = title
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[-–—:|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const norm = normalizeForComparison(stripped);
  if (!norm) return [];
  const tokens = norm.split(/\s+/).filter((token) =>
    token.length >= 3 &&
    !/^\d+$/.test(token) &&
    !TITLE_STOP_WORDS.has(token),
  );
  const results: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const bigram = `${tokens[i]} ${tokens[i + 1]}`;
    if (bigram.length >= 7 && !seen.has(bigram)) {
      seen.add(bigram);
      results.push(bigram);
    }
  }
  for (const token of tokens) {
    if (token.length >= 5 && !seen.has(token)) {
      seen.add(token);
      results.push(token);
    }
  }
  return results.slice(0, 4);
}

function isLikelyVietnameseText(title?: string, language?: string): boolean {
  const code = normalizeMetadataLanguageCode(language);
  if (code === 'vi') return true;
  if (title && UNIQUE_VIETNAMESE_DIACRITIC_REGEX.test(title.normalize('NFC'))) return true;
  return false;
}

export function classifyLanguagePoolFromMetadata(
  item: Pick<ZLibraryScorableItem, 'language' | 'title' | 'recommendationPool'>,
): ZLibraryLanguagePool {
  if (
    item.recommendationPool === 'vi' ||
    item.recommendationPool === 'en' ||
    item.recommendationPool === 'other_lang'
  ) {
    return item.recommendationPool;
  }
  if (isLikelyVietnameseText(item.title, item.language)) {
    return 'vi';
  }
  const code = normalizeMetadataLanguageCode(item.language);
  if (code === 'en') return 'en';
  if (code && code !== 'vi') return 'other_lang';
  // Không có metadata ngôn ngữ và không phải tiếng Việt -> mặc định xếp vào Tiếng Anh nếu tiêu đề Latinh thuần
  return 'en';
}

function recencyMultiplier(timestamp?: number, now = Date.now()): number {
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return 1;
  const ageDays = Math.max(0, (now - timestamp) / DAY_MS);
  if (ageDays <= 7) return 1.8;
  if (ageDays <= 30) return 1.45;
  if (ageDays <= 90) return 1.2;
  if (ageDays <= 180) return 1.05;
  return 0.85;
}

function buildTitleAuthorKeySimple(title?: string, author?: string): string {
  const normTitle = normalizeForComparison(title || '');
  const normAuthor = normalizeForComparison(author || '');
  return normTitle ? `${normTitle}||${normAuthor}` : '';
}

function addWeightedTerm(
  map: Map<string, ZLibraryWeightedTerm>,
  raw: string,
  normalized: string,
  weight: number,
  fromHistory: boolean,
  queries?: { viQuery?: string; otherQuery?: string; canonicalKey?: string },
  canonicalMap?: Map<string, ZLibraryWeightedTerm>,
): void {
  if (!normalized || weight <= 0) return;
  const canonicalKey = queries?.canonicalKey;
  const existing =
    map.get(normalized) ||
    (canonicalKey && canonicalMap ? canonicalMap.get(canonicalKey) : undefined);

  if (existing) {
    existing.weight += weight;
    existing.count += 1;
    existing.fromHistory = existing.fromHistory || fromHistory;
    if (!existing.viQuery && queries?.viQuery) existing.viQuery = queries.viQuery;
    if (!existing.otherQuery && queries?.otherQuery) {
      existing.otherQuery = queries.otherQuery;
      existing.enQuery = queries.otherQuery;
    }
    return;
  }

  const term: ZLibraryWeightedTerm = {
    raw: raw.trim(),
    normalized,
    ...(canonicalKey ? { canonicalKey } : {}),
    weight,
    count: 1,
    fromHistory,
    ...(queries?.viQuery ? { viQuery: queries.viQuery } : {}),
    ...(queries?.otherQuery ? { otherQuery: queries.otherQuery, enQuery: queries.otherQuery } : {}),
  };
  map.set(normalized, term);
  if (canonicalKey && canonicalMap) {
    canonicalMap.set(canonicalKey, term);
  }
}

function computeEbookReadingDepthBonus(ebook: EbookRecord): number {
  const progress = typeof ebook.lastProgress === 'number' && Number.isFinite(ebook.lastProgress)
    ? Math.max(0, Math.min(1, ebook.lastProgress))
    : 0;
  let bonus = 0;

  if (ebook.isCompleted || progress >= 0.75) {
    bonus += 2.8;
  } else if (progress >= 0.35) {
    bonus += 2.2;
  } else if (progress >= 0.08) {
    bonus += 1.1;
  } else if (progress > 0 || (ebook.lastOpenedAt ?? 0) > 0) {
    bonus += 0.3;
  }

  if (ebook.hasAudioBook) {
    bonus += 0.6;
  }
  if (Array.isArray(ebook.bookmarks) && ebook.bookmarks.some((b) => !b.deleted)) {
    bonus += 0.7;
  }

  return bonus;
}

export function buildZLibraryTasteProfile(params: {
  localEbooks?: readonly EbookRecord[];
  localBooks?: readonly BookRecord[];
  remoteDownloads?: readonly ZLibraryScorableItem[];
  history?: ZLibraryTasteHistory;
  preferVietnamese?: boolean;
  now?: number;
}): ZLibraryTasteProfile {
  const now = params.now ?? Date.now();
  const localEbooks = params.localEbooks ?? [];
  const localBooks = params.localBooks ?? [];
  const remoteDownloads = params.remoteDownloads ?? [];
  const history = params.history ?? loadZLibraryTasteHistory();

  const authorWeights = new Map<string, ZLibraryWeightedTerm>();
  const authorCanonicalWeights = new Map<string, ZLibraryWeightedTerm>();
  const categoryWeights = new Map<string, ZLibraryWeightedTerm>();
  const keywordWeights = new Map<string, ZLibraryWeightedTerm>();
  const seedByKey = new Map<string, ZLibrarySeedBook>();
  const paperTitleAuthorKeys = new Set<string>();
  const seenHistoryIds = new Set<string>();

  let historyCount = 0;

  const upsertSeed = (seed: ZLibrarySeedBook) => {
    const key = seed.externalSourceId.trim().toLowerCase();
    const existing = seedByKey.get(key);
    if (!existing || seed.weight > existing.weight) {
      seedByKey.set(
        key,
        existing
          ? {
              ...existing,
              weight: Math.max(existing.weight, seed.weight) + Math.min(existing.weight, seed.weight) * 0.25,
            }
          : seed,
      );
    }
  };

  const addAuthor = (authorRaw: string, weight: number, fromHistory: boolean) => {
    const norm = normalizeForComparison(authorRaw);
    const canonicalKey = canonicalizeAuthorKey(authorRaw);
    addWeightedTerm(
      authorWeights,
      authorRaw,
      norm,
      weight,
      fromHistory,
      { canonicalKey },
      authorCanonicalWeights,
    );
  };

  const ingestTags = (tags: readonly string[] | undefined, weight: number, fromHistory: boolean) => {
    if (!tags) return;
    for (const tag of tags.slice(0, 6)) {
      const clean = tag.trim();
      if (!clean) continue;
      const mapped = mapCategoryToQueries(clean);
      if (!mapped) continue;
      const norm = normalizeForComparison(mapped.viQuery);
      addWeightedTerm(categoryWeights, clean, norm, weight * 0.8, fromHistory, mapped);
    }
  };

  // 1. Lịch sử tải từ tài khoản Z-Library (tín hiệu trực tiếp mạnh nhất)
  remoteDownloads.forEach((item, index) => {
    const recencyBoost = Math.max(0.7, 1.5 - index * 0.04);
    const weight = 3.8 * recencyBoost;
    const extKey = item.externalSourceId.trim().toLowerCase();
    if (!seenHistoryIds.has(extKey)) {
      seenHistoryIds.add(extKey);
      historyCount += 1;
    }
    upsertSeed({
      id: item.id,
      hash: item.hash,
      externalSourceId: item.externalSourceId,
      title: item.title,
      author: item.author,
      language: item.language,
      source: 'remote_download',
      weight: weight + 1.0,
    });
    for (const author of splitAuthors(item.author)) {
      addAuthor(author, weight, true);
    }
    ingestTags(item.recommendationTags, weight, true);
    for (const keyword of extractTitleKeywords(item.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.4, true);
    }
  });

  // 2. Lịch sử tải Z-Library lưu cục bộ
  history.downloads.forEach((entry) => {
    const weight = 3.6 * recencyMultiplier(entry.timestamp, now);
    const extKey = entry.externalSourceId.trim().toLowerCase();
    if (!seenHistoryIds.has(extKey)) {
      seenHistoryIds.add(extKey);
      historyCount += 1;
    }
    const parsed = entry.id && entry.hash
      ? { id: entry.id, hash: entry.hash }
      : parseZLibraryExternalSourceId(entry.externalSourceId);
    if (parsed) {
      upsertSeed({
        id: parsed.id,
        hash: parsed.hash,
        externalSourceId: entry.externalSourceId,
        title: entry.title,
        author: entry.author,
        language: entry.language,
        source: 'local_download',
        weight: weight + 0.8,
      });
    }
    for (const author of splitAuthors(entry.author)) {
      addAuthor(author, weight, true);
    }
    ingestTags(entry.tags, weight, true);
    for (const keyword of extractTitleKeywords(entry.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.4, true);
    }
  });

  // 3. Lịch sử bấm xem chi tiết trong đề xuất
  history.clicks.forEach((entry) => {
    const weight = 1.4 * recencyMultiplier(entry.timestamp, now);
    for (const author of splitAuthors(entry.author)) {
      addAuthor(author, weight, true);
    }
    ingestTags(entry.tags, weight * 0.9, true);
  });

  // 4. Tủ sách Ebook cục bộ (ưu tiên cao theo độ sâu đọc thực tế, hoàn thành, bookmark & sách nói)
  localEbooks.forEach((ebook) => {
    const isFromZLib = Boolean(ebook.externalSourceId && /^zlibrary:/i.test(ebook.externalSourceId));
    if (isFromZLib && ebook.externalSourceId) {
      const extKey = ebook.externalSourceId.trim().toLowerCase();
      if (!seenHistoryIds.has(extKey)) {
        seenHistoryIds.add(extKey);
        historyCount += 1;
      }
    }
    const lastActive = Math.max(
      ebook.lastOpenedAt || 0,
      ebook.lastReaderUpdatedAt || 0,
      ebook.completedAt || 0,
      ebook.fileModifiedAt || 0,
      ebook.created_at || 0,
    );
    const depthBonus = computeEbookReadingDepthBonus(ebook);
    const baseWeight = (isFromZLib ? 3.0 : 1.7) + depthBonus;
    const weight = baseWeight * recencyMultiplier(lastActive, now);

    if (isFromZLib && ebook.externalSourceId) {
      const parsed = parseZLibraryExternalSourceId(ebook.externalSourceId);
      if (parsed) {
        upsertSeed({
          id: parsed.id,
          hash: parsed.hash,
          externalSourceId: ebook.externalSourceId,
          title: ebook.title,
          author: ebook.author,
          source: 'local_ebook',
          weight: weight + (depthBonus >= 2.0 ? 1.1 : 0.2),
        });
      }
    }

    for (const author of splitAuthors(ebook.author)) {
      addAuthor(author, weight, isFromZLib);
    }

    const category = getMetadataDisplayValue(ebook.category);
    if (category) {
      const mapped = mapCategoryToQueries(category);
      if (mapped) {
        const norm = normalizeForComparison(mapped.viQuery);
        addWeightedTerm(categoryWeights, category, norm, weight * 1.15, isFromZLib, mapped);
      }
    }

    for (const keyword of extractTitleKeywords(ebook.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.28, isFromZLib);
    }
  });

  // 5. Tủ sách giấy cục bộ
  localBooks.forEach((book) => {
    const taKey = buildTitleAuthorKeySimple(book.title, book.author);
    if (taKey) paperTitleAuthorKeys.add(taKey);
    const weight = 1.25 * recencyMultiplier(book.updated_at || book.created_at, now);
    for (const author of splitAuthors(book.author)) {
      addAuthor(author, weight, false);
    }
    const category = getMetadataDisplayValue(book.category);
    if (category) {
      const mapped = mapCategoryToQueries(category);
      if (mapped) {
        const norm = normalizeForComparison(mapped.viQuery);
        addWeightedTerm(categoryWeights, category, norm, weight * 1.05, false, mapped);
      }
    }
    for (const keyword of extractTitleKeywords(book.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.2, false);
    }
  });

  // 6. Học tín hiệu tiêu cực từ sách đã ẩn (Negative Feedback)
  const negativeAuthorPenalties = new Map<string, number>();
  const negativeCategoryPenalties = new Map<string, number>();
  const negativeKeywordPenalties = new Map<string, number>();
  const dismissedEditionKeys = new Set<string>();
  const dismissedEntries = history.dismissedEntries || [];

  for (const entry of dismissedEntries) {
    for (const ek of entry.editionKeys || []) {
      if (ek) dismissedEditionKeys.add(ek);
    }
    const fallbackEk = buildFallbackDismissedEditionKey(entry.title, entry.author);
    if (fallbackEk) dismissedEditionKeys.add(fallbackEk);

    const decay = recencyMultiplier(entry.timestamp, now);
    for (const author of splitAuthors(entry.author)) {
      const canonical = canonicalizeAuthorKey(author) || normalizeForComparison(author);
      if (!canonical) continue;
      // Giảm mức phạt nếu người dùng vẫn có nhiều tín hiệu tích cực cho tác giả đó
      const positive = authorCanonicalWeights.get(canonical) || authorWeights.get(normalizeForComparison(author));
      const mitigation = positive && positive.count >= 2 ? 0.3 : 1;
      const nextPenalty = (negativeAuthorPenalties.get(canonical) || 0) + 18 * decay * mitigation;
      negativeAuthorPenalties.set(canonical, Math.min(40, nextPenalty));
    }
    for (const tag of entry.tags || []) {
      const mapped = mapCategoryToQueries(tag);
      if (!mapped) continue;
      const norm = normalizeForComparison(mapped.viQuery);
      const positive = categoryWeights.get(norm);
      const mitigation = positive && positive.count >= 3 ? 0.35 : 1;
      const nextPenalty = (negativeCategoryPenalties.get(norm) || 0) + 12 * decay * mitigation;
      negativeCategoryPenalties.set(norm, Math.min(28, nextPenalty));
    }
    for (const kw of extractTitleKeywords(entry.title)) {
      const nextPenalty = (negativeKeywordPenalties.get(kw) || 0) + 7 * decay;
      negativeKeywordPenalties.set(kw, Math.min(18, nextPenalty));
    }
  }

  const sortTerms = (map: Map<string, ZLibraryWeightedTerm>) =>
    Array.from(map.values()).sort((a, b) => {
      if (b.weight !== a.weight) return b.weight - a.weight;
      return b.count - a.count;
    });

  const topAuthors = sortTerms(authorWeights).slice(0, 20);
  const topCategories = sortTerms(categoryWeights).slice(0, 12);
  const topKeywords = sortTerms(keywordWeights).slice(0, 16);
  const seedBooks = Array.from(seedByKey.values())
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 16);

  // Tỷ lệ mặc định theo yêu cầu: 60% Tiếng Việt / 30% Tiếng Anh / 10% Ngoại ngữ khác
  const preferredLanguageRatios: ZLibraryLanguageRatios = params.preferVietnamese === false
    ? { vi: 0.25, en: 0.55, other_lang: 0.2 }
    : { ...DEFAULT_ZLIBRARY_LANGUAGE_RATIOS };
  const preferredViRatio = preferredLanguageRatios.vi;

  const summaryHighlights: string[] = [];
  if (topAuthors[0]) summaryHighlights.push(topAuthors[0].raw);
  if (topCategories[0]) summaryHighlights.push(topCategories[0].raw);
  if (topAuthors[1]) summaryHighlights.push(topAuthors[1].raw);
  else if (topCategories[1]) summaryHighlights.push(topCategories[1].raw);

  const hasPersonalSignals =
    seedBooks.length > 0 || topAuthors.length > 0 || topCategories.length > 0;

  return {
    seedBooks,
    topAuthors,
    topCategories,
    topKeywords,
    authorWeights,
    authorCanonicalWeights,
    categoryWeights,
    keywordWeights,
    negativeAuthorPenalties,
    negativeCategoryPenalties,
    negativeKeywordPenalties,
    paperTitleAuthorKeys,
    dismissedIds: new Set(history.dismissedIds),
    dismissedEditionKeys,
    dismissedEntries,
    preferredViRatio,
    preferredLanguageRatios,
    hasPersonalSignals,
    historyCount,
    libraryCount: localEbooks.length + localBooks.length,
    summaryHighlights: summaryHighlights.slice(0, 3),
  };
}

function truncateLabel(text: string, maxLen = 22): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trim()}…`;
}

export function scoreZLibraryRecommendationItem(
  item: ZLibraryScorableItem,
  profile: ZLibraryTasteProfile,
): {
  score: number;
  reason?: string;
  source: 'history' | 'author' | 'genre' | 'discover' | 'ai';
} {
  let score = 0;
  let source: 'history' | 'author' | 'genre' | 'discover' | 'ai' = item.recommendationSource || 'discover';
  let reason = item.recommendationReason;

  // 1. Sách tương tự từ lịch sử tải hoặc chọn lọc bởi Gemini AI
  if (item.recommendationSource === 'ai') {
    score += 68;
    if (!reason) reason = 'Gợi ý từ AI theo gu đọc';
  } else if (item.recommendationSource === 'history') {
    score += 62;
    if (!reason) {
      reason = item.recommendationSeedTitle
        ? `Gợi ý từ "${truncateLabel(item.recommendationSeedTitle, 20)}"`
        : 'Tương tự sách bạn đã tải';
    }
  }

  // 2. Khớp tác giả yêu thích (hỗ trợ khớp đảo thứ tự họ/tên)
  const itemAuthors = splitAuthors(item.author);
  let matchedAuthor: ZLibraryWeightedTerm | undefined;
  let authorPenalty = 0;
  for (const author of itemAuthors) {
    const norm = normalizeForComparison(author);
    const canonical = canonicalizeAuthorKey(author);
    const entry =
      profile.authorWeights.get(norm) ||
      (canonical ? profile.authorCanonicalWeights?.get(canonical) : undefined);
    if (entry && (!matchedAuthor || entry.weight > matchedAuthor.weight)) {
      matchedAuthor = entry;
    }
    const neg = profile.negativeAuthorPenalties?.get(canonical || norm) || 0;
    if (neg > authorPenalty) authorPenalty = neg;
  }
  if (matchedAuthor) {
    score += 48 + Math.min(28, matchedAuthor.weight * 2.5);
    if (source !== 'history' && source !== 'ai') {
      source = 'author';
      reason = `Cùng tác giả ${truncateLabel(matchedAuthor.raw, 20)}`;
    }
  }

  // 3. Bạn đang có bản sách giấy tương ứng
  const taKey = buildTitleAuthorKeySimple(item.title, item.author);
  if (item.matchedLocalKind === 'paper' || (taKey && profile.paperTitleAuthorKeys.has(taKey))) {
    score += 22;
    if (source === 'discover') {
      source = 'history';
      reason = 'Bạn có bản sách giấy';
    }
  }

  // 4. Khớp thể loại / chủ đề yêu thích
  let matchedCategory: ZLibraryWeightedTerm | undefined;
  let categoryPenalty = 0;
  const itemTags = item.recommendationTags || [];
  for (const tag of itemTags) {
    const mapped = mapCategoryToQueries(tag);
    if (!mapped) continue;
    const norm = normalizeForComparison(mapped.viQuery);
    const entry = profile.categoryWeights.get(norm);
    if (entry && (!matchedCategory || entry.weight > matchedCategory.weight)) {
      matchedCategory = entry;
    }
    const neg = profile.negativeCategoryPenalties?.get(norm) || 0;
    if (neg > categoryPenalty) categoryPenalty = neg;
  }
  if (matchedCategory) {
    score += 28 + Math.min(20, matchedCategory.weight * 1.5);
    if (!reason) {
      source = 'genre';
      reason = `Hợp gu ${truncateLabel(matchedCategory.raw, 18)}`;
    }
  } else if (item.recommendationSource === 'genre' && !reason) {
    score += 22;
    reason = 'Hợp gu tủ sách';
  }

  // 5. Khớp từ khóa tiêu đề + trừ điểm từ khóa từng ẩn
  const titleKeywords = extractTitleKeywords(item.title);
  let keywordBonus = 0;
  let keywordPenalty = 0;
  for (const keyword of titleKeywords) {
    const entry = profile.keywordWeights.get(keyword);
    if (entry) keywordBonus += Math.min(12, entry.weight * 2);
    const neg = profile.negativeKeywordPenalties?.get(keyword) || 0;
    keywordPenalty += neg;
  }
  score += Math.min(22, keywordBonus);

  // Áp dụng trừ điểm tiêu cực từ sách đã ẩn
  score -= authorPenalty + categoryPenalty + Math.min(18, keywordPenalty);

  // 6. Tín hiệu chất lượng hiển thị
  if (item.coverUrl) score += 10;
  if (item.description && item.description.length > 40) score += 5;
  if (item.format === 'epub') score += 4;
  const yearNum = item.year ? Number(item.year) : 0;
  if (yearNum >= new Date().getFullYear() - 5) score += 5;
  else if (yearNum >= new Date().getFullYear() - 12) score += 3;

  return {
    score: Math.round(score * 10) / 10,
    ...(reason ? { reason } : {}),
    source,
  };
}

function seededShuffleArray<T>(items: readonly T[], seedText: string): T[] {
  let seed = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    seed ^= seedText.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  const random = () => {
    seed += 0x6d2b79f5;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function interleaveBySourceSeeded<T extends ZLibraryScorableItem>(
  items: T[],
  seedText: string,
): T[] {
  const buckets = new Map<string, T[]>();
  const sourceKeys: Array<'ai' | 'history' | 'author' | 'genre' | 'discover'> = [
    'ai',
    'history',
    'author',
    'genre',
    'discover',
  ];
  for (const key of sourceKeys) {
    buckets.set(key, []);
  }
  for (const item of items) {
    const src = item.recommendationSource || 'discover';
    const list = buckets.get(src) || [];
    list.push(item);
    buckets.set(src, list);
  }
  for (const key of sourceKeys) {
    const list = buckets.get(key) || [];
    if (list.length > 1) {
      buckets.set(key, seededShuffleArray(list, `${seedText}|${key}`));
    }
  }
  const result: T[] = [];
  let round = 0;
  while (result.length < items.length) {
    const order = seededShuffleArray(sourceKeys, `${seedText}|round|${round}`);
    let added = false;
    for (const key of order) {
      const list = buckets.get(key);
      if (list && list.length > 0) {
        result.push(list.shift()!);
        added = true;
      }
    }
    if (!added) break;
    round += 1;
  }
  return result;
}

export function diversifyAndRankRecommendations<T extends ZLibraryScorableItem>(
  items: readonly T[],
  profile: ZLibraryTasteProfile,
  options: {
    limit: number;
    maxPerAuthor?: number;
    preferredViRatio?: number;
    languageRatios?: ZLibraryLanguageRatios;
    shuffleSeed?: string;
  },
): T[] {
  const maxPerAuthor = options.maxPerAuthor ?? 2;

  let ratios: ZLibraryLanguageRatios;
  if (options.languageRatios) {
    ratios = options.languageRatios;
  } else if (typeof options.preferredViRatio === 'number') {
    const vi = Math.max(0, Math.min(1, options.preferredViRatio));
    const remain = Math.max(0, 1 - vi);
    ratios = {
      vi,
      en: remain * 0.75,
      other_lang: remain * 0.25,
    };
  } else {
    ratios = profile.preferredLanguageRatios || DEFAULT_ZLIBRARY_LANGUAGE_RATIOS;
  }

  const scored = items.map((item) => {
    const evalResult = scoreZLibraryRecommendationItem(item, profile);
    const pool = classifyLanguagePoolFromMetadata(item);
    return {
      ...item,
      recommendationPool: pool,
      recommendationScore: evalResult.score,
      recommendationReason: evalResult.reason,
      recommendationSource: evalResult.source,
    };
  });

  scored.sort((a, b) => (b.recommendationScore ?? 0) - (a.recommendationScore ?? 0));

  const usedGlobalIds = new Set<string>();
  const pickWithDiversity = (candidates: T[], target: number): T[] => {
    if (target <= 0) return [];
    const picked: T[] = [];
    const deferred: T[] = [];
    const authorCounts = new Map<string, number>();

    for (const item of candidates) {
      if (picked.length >= target) break;
      const extKey = item.externalSourceId.trim().toLowerCase();
      if (usedGlobalIds.has(extKey)) continue;
      const authorKey = canonicalizeAuthorKey(item.author || '') || normalizeForComparison(item.author || '');
      const isKnownAuthor = Boolean(authorKey && !UNKNOWN_AUTHOR_TERMS.has(authorKey));
      const count = isKnownAuthor ? (authorCounts.get(authorKey) || 0) : 0;
      if (isKnownAuthor && count >= maxPerAuthor) {
        deferred.push(item);
        continue;
      }
      if (isKnownAuthor) authorCounts.set(authorKey, count + 1);
      usedGlobalIds.add(extKey);
      picked.push(item);
    }

    for (const item of deferred) {
      if (picked.length >= target) break;
      const extKey = item.externalSourceId.trim().toLowerCase();
      if (usedGlobalIds.has(extKey)) continue;
      usedGlobalIds.add(extKey);
      picked.push(item);
    }
    return picked;
  };

  const viCandidates = scored.filter((item) => item.recommendationPool === 'vi');
  const enCandidates = scored.filter((item) => item.recommendationPool === 'en');
  const otherLangCandidates = scored.filter((item) => item.recommendationPool === 'other_lang');

  const ratioSum = Math.max(0.0001, ratios.vi + ratios.en + ratios.other_lang);
  const viTarget = Math.min(options.limit, Math.round(options.limit * (ratios.vi / ratioSum)));
  const enTarget = Math.min(
    Math.max(0, options.limit - viTarget),
    Math.round(options.limit * (ratios.en / ratioSum)),
  );
  const otherLangTarget = Math.max(0, options.limit - viTarget - enTarget);

  const selectedVi = pickWithDiversity(viCandidates, viTarget);
  const selectedEn = pickWithDiversity(enCandidates, enTarget);
  const selectedOtherLang = pickWithDiversity(otherLangCandidates, otherLangTarget);

  // Bù chéo thông minh khi một rổ không đủ số lượng ứng viên (ví dụ thiếu sách ngoại ngữ khác hoặc thiếu sách Việt)
  const remainingNeed = () => options.limit - (selectedVi.length + selectedEn.length + selectedOtherLang.length);
  if (remainingNeed() > 0) {
    selectedEn.push(...pickWithDiversity(enCandidates, remainingNeed()));
  }
  if (remainingNeed() > 0) {
    selectedVi.push(...pickWithDiversity(viCandidates, remainingNeed()));
  }
  if (remainingNeed() > 0) {
    selectedOtherLang.push(...pickWithDiversity(otherLangCandidates, remainingNeed()));
  }

  const orderedVi = options.shuffleSeed
    ? interleaveBySourceSeeded(selectedVi, `${options.shuffleSeed}|vi`)
    : selectedVi;
  const orderedEn = options.shuffleSeed
    ? interleaveBySourceSeeded(selectedEn, `${options.shuffleSeed}|en`)
    : selectedEn;
  const orderedOtherLang = options.shuffleSeed
    ? interleaveBySourceSeeded(selectedOtherLang, `${options.shuffleSeed}|other_lang`)
    : selectedOtherLang;

  // Trộn xen kẽ mượt mà theo nhịp 60% Việt -> 30% Anh -> 10% Ngoại ngữ khác (chu kỳ ~2 VI, 1 EN, xen 1 OTHER_LANG)
  const interleaved: T[] = [];
  let viIdx = 0;
  let enIdx = 0;
  let otherIdx = 0;
  let cycle = 0;
  const viBurst = ratios.vi >= 0.7 ? 3 : ratios.vi >= 0.5 ? 2 : 1;

  while (
    interleaved.length < options.limit &&
    (viIdx < orderedVi.length || enIdx < orderedEn.length || otherIdx < orderedOtherLang.length)
  ) {
    for (let i = 0; i < viBurst && viIdx < orderedVi.length && interleaved.length < options.limit; i += 1) {
      interleaved.push(orderedVi[viIdx++]);
    }
    if (enIdx < orderedEn.length && interleaved.length < options.limit) {
      interleaved.push(orderedEn[enIdx++]);
    }
    // Cứ mỗi ~3 nhịp (hoặc khi hết VI/EN) chèn 1 cuốn ngoại ngữ khác để phân bổ đều (~10%)
    if (
      otherIdx < orderedOtherLang.length &&
      interleaved.length < options.limit &&
      (cycle % 3 === 1 || (viIdx >= orderedVi.length && enIdx >= orderedEn.length))
    ) {
      interleaved.push(orderedOtherLang[otherIdx++]);
    }
    cycle += 1;
  }

  return interleaved;
}

export interface ZLibraryAiTasteSummary {
  topAuthors: string[];
  topCategories: string[];
  recentAndDeepBooks: Array<{ title: string; author: string; category?: string }>;
  dislikedHints: string[];
  ownedTitlesSample: string[];
}

export function buildZLibraryTasteSummaryForAi(
  profile: ZLibraryTasteProfile,
  localEbooks: readonly EbookRecord[] = [],
  localBooks: readonly BookRecord[] = [],
): ZLibraryAiTasteSummary {
  const topAuthors = profile.topAuthors.slice(0, 8).map((a) => a.raw);
  const topCategories = profile.topCategories.slice(0, 6).map((c) => c.raw);

  const prioritizedEbooks = [...localEbooks]
    .sort((a, b) => {
      const scoreA = computeEbookReadingDepthBonus(a) + ((a.lastOpenedAt || 0) > 0 ? 1 : 0);
      const scoreB = computeEbookReadingDepthBonus(b) + ((b.lastOpenedAt || 0) > 0 ? 1 : 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return (b.lastOpenedAt || b.created_at || 0) - (a.lastOpenedAt || a.created_at || 0);
    })
    .slice(0, 8);

  const recentAndDeepBooks = [
    ...prioritizedEbooks.map((eb) => ({
      title: eb.title,
      author: eb.author,
      ...(getMetadataDisplayValue(eb.category) ? { category: getMetadataDisplayValue(eb.category) } : {}),
    })),
    ...profile.seedBooks
      .filter((s) => !prioritizedEbooks.some((eb) => normalizeForComparison(eb.title) === normalizeForComparison(s.title)))
      .slice(0, 4)
      .map((s) => ({ title: s.title, author: s.author })),
  ].slice(0, 10);

  const dislikedHints = profile.dismissedEntries
    .slice(0, 8)
    .map((entry) => [entry.title, entry.author].filter(Boolean).join(' - '))
    .filter(Boolean);

  const ownedTitlesSample = Array.from(new Set([
    ...localEbooks.map((eb) => eb.title.trim()),
    ...localBooks.map((b) => b.title.trim()),
    ...profile.seedBooks.map((s) => s.title.trim()),
  ].filter(Boolean))).slice(0, 45);

  return {
    topAuthors,
    topCategories,
    recentAndDeepBooks,
    dislikedHints,
    ownedTitlesSample,
  };
}
