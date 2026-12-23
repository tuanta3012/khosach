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

export interface ZLibraryTasteHistory {
  downloads: ZLibraryHistoryEntry[];
  clicks: ZLibraryHistoryEntry[];
  dismissedIds: string[];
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
  weight: number;
  count: number;
  fromHistory: boolean;
  viQuery?: string;
  otherQuery?: string;
}

export interface ZLibraryTasteProfile {
  seedBooks: ZLibrarySeedBook[];
  topAuthors: ZLibraryWeightedTerm[];
  topCategories: ZLibraryWeightedTerm[];
  topKeywords: ZLibraryWeightedTerm[];
  authorWeights: Map<string, ZLibraryWeightedTerm>;
  categoryWeights: Map<string, ZLibraryWeightedTerm>;
  keywordWeights: Map<string, ZLibraryWeightedTerm>;
  paperTitleAuthorKeys: Set<string>;
  dismissedIds: Set<string>;
  preferredViRatio: number;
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
  recommendationPool?: 'vi' | 'other';
  recommendationSource?: 'history' | 'author' | 'genre' | 'discover';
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
  'hai', 'ba', 'nay', 'kia', 'khi', 'neu', 'nhu', 'nhung', 'nhung', 'ma', 'va', 'hoac',
  'la', 'co', 'khong', 'duoc', 'bi', 'boi', 'tu', 'den', 've', 'theo', 'cung', 'se',
  'da', 'dang', 'rat', 'qua', 'lam', 'the', 'nao', 'sao', 'gi', 'ai', 'dau', 'day',
  'do', 'di', 'ra', 'vao', 'len', 'xuong', 'lai', 'chi', 'ca', 'moi', 'tat', 'hon',
  'nhat', 'tap', 'quyen', 'phan', 'chuong', 'so', 'ban', 'tai', 'moi', 'nxb', 'in',
  'lan', 'ebook', 'pdf', 'epub', 'full', 'dich', 'gia', 'sach', 'cuon', 'bo', 'truyen',
  'nha', 'xuat', 'phien', 'tac', 'pham', 'tuyen', 'chinh', 'hoc', 'nam', 'ngay', 'doi',
  'cuoc', 'song', 'the', 'gioi', 'tuoi', 'nho', 'lon', 'hay', 'dep', 'yeu', 'su',
  'cach', 'de', 'tai', 'sao', 'bi', 'mat', 'cau', 'chuyen', 'hanh', 'trinh', 'con',
  'duong', 'nguon', 'goc', 'co', 'ban', 'nang', 'cao', 'nhap', 'mon', 'cam', 'nang',
  'huong', 'dan', 'ly', 'thuyet', 'thuc', 'hanh', 'bai', 'tap', 'giai', 'thich',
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

const CATEGORY_QUERY_MAPPINGS: readonly CategoryQueryMapping[] = [
  {
    match: ['tam ly', 'psychology', 'tinh than', 'cam xuc', 'hanh vi'],
    viQuery: 'tâm lý học',
    otherQuery: 'psychology books',
  },
  {
    match: ['ky nang', 'phat trien ban than', 'self help', 'self-help', 'tu duy', 'thoi quen'],
    viQuery: 'kỹ năng sống phát triển bản thân',
    otherQuery: 'self improvement habits',
  },
  {
    match: ['kinh te', 'tai chinh', 'dau tu', 'economics', 'finance', 'investing'],
    viQuery: 'kinh tế tài chính đầu tư',
    otherQuery: 'economics finance investing',
  },
  {
    match: ['kinh doanh', 'quan tri', 'khoi nghiep', 'business', 'management', 'leadership', 'marketing'],
    viQuery: 'quản trị kinh doanh',
    otherQuery: 'business strategy leadership',
  },
  {
    match: ['lich su', 'history', 'van minh', 'dia ly'],
    viQuery: 'lịch sử thế giới',
    otherQuery: 'world history',
  },
  {
    match: ['triet hoc', 'philosophy', 'chinh tri', 'xa hoi'],
    viQuery: 'triết học',
    otherQuery: 'philosophy',
  },
  {
    match: ['trinh tham', 'bi an', 'mystery', 'thriller', 'crime', 'detective', 'kinh di', 'horror'],
    viQuery: 'tiểu thuyết trinh thám',
    otherQuery: 'mystery thriller novel',
  },
  {
    match: ['khoa hoc vien tuong', 'gia tuong', 'sci fi', 'scifi', 'science fiction', 'fantasy'],
    viQuery: 'khoa học viễn tưởng',
    otherQuery: 'science fiction fantasy novel',
  },
  {
    match: ['khoa hoc', 'vat ly', 'sinh hoc', 'vu tru', 'science', 'physics', 'biology'],
    viQuery: 'khoa học phổ thông',
    otherQuery: 'popular science',
  },
  {
    match: ['van hoc', 'tieu thuyet', 'literature', 'fiction', 'truyen ngan', 'tan van'],
    viQuery: 'tiểu thuyết văn học',
    otherQuery: 'literary fiction novel',
  },
  {
    match: ['cong nghe', 'lap trinh', 'cntt', 'software', 'programming', 'computer', 'ai', 'du lieu'],
    viQuery: 'công nghệ lập trình',
    otherQuery: 'software engineering',
  },
  {
    match: ['y hoc', 'suc khoe', 'dinh duong', 'medical', 'health', 'medicine', 'wellness'],
    viQuery: 'sức khỏe y học',
    otherQuery: 'health medicine nutrition',
  },
  {
    match: ['hoi ky', 'tu truyen', 'tieu su', 'memoir', 'biography', 'autobiography'],
    viQuery: 'hồi ký tiểu sử',
    otherQuery: 'biography memoir',
  },
  {
    match: ['nghe thuat', 'thiet ke', 'kien truc', 'am nhac', 'dien anh', 'art', 'design'],
    viQuery: 'nghệ thuật thiết kế',
    otherQuery: 'art design',
  },
  {
    match: ['giao duc', 'nuoi day con', 'gia dinh', 'parenting', 'education'],
    viQuery: 'giáo dục nuôi dạy con',
    otherQuery: 'education parenting',
  },
  {
    match: ['lang man', 'tinh cam', 'romance'],
    viQuery: 'tiểu thuyết tình cảm',
    otherQuery: 'contemporary romance novel',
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

export function loadZLibraryTasteHistory(): ZLibraryTasteHistory {
  const empty: ZLibraryTasteHistory = { downloads: [], clicks: [], dismissedIds: [] };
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
    return {
      downloads: cleanEntries(record.downloads, MAX_LOCAL_DOWNLOADS),
      clicks: cleanEntries(record.clicks, MAX_LOCAL_CLICKS),
      dismissedIds,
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
    const payload: ZLibraryTasteHistory = {
      downloads: history.downloads.slice(0, MAX_LOCAL_DOWNLOADS),
      clicks: history.clicks.slice(0, MAX_LOCAL_CLICKS),
      dismissedIds: Array.from(new Set(history.dismissedIds.map((id) => id.trim().toLowerCase()).filter(Boolean)))
        .slice(0, MAX_DISMISSED_IDS),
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

export function dismissZLibraryBook(externalSourceId: string): void {
  const key = externalSourceId.trim().toLowerCase();
  if (!key) return;
  const history = loadZLibraryTasteHistory();
  history.dismissedIds = [key, ...history.dismissedIds.filter((id) => id !== key)].slice(0, MAX_DISMISSED_IDS);
  saveZLibraryTasteHistory(history);
}

export function clearZLibraryDismissedBooks(): void {
  const history = loadZLibraryTasteHistory();
  history.dismissedIds = [];
  saveZLibraryTasteHistory(history);
}

function splitAuthors(rawAuthor?: string): string[] {
  const clean = getMetadataDisplayValue(rawAuthor);
  if (!clean) return [];
  const parts = clean
    .split(/\s*(?:,|;|\/|&|\||\bvà\b|\band\b|\bwith\b)\s*/i)
    .map((part) => part.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim())
    .filter((part) => part.length >= 3 && part.length <= 60);

  const valid: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const norm = normalizeForComparison(part);
    if (!norm || norm.length < 3 || UNKNOWN_AUTHOR_TERMS.has(norm)) continue;
    if (/^\d+$/.test(norm)) continue;
    if (seen.has(norm)) continue;
    seen.add(norm);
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
  if (code) return false;
  return false;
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
  queries?: { viQuery?: string; otherQuery?: string },
): void {
  if (!normalized || weight <= 0) return;
  const existing = map.get(normalized);
  if (existing) {
    existing.weight += weight;
    existing.count += 1;
    existing.fromHistory = existing.fromHistory || fromHistory;
    if (!existing.viQuery && queries?.viQuery) existing.viQuery = queries.viQuery;
    if (!existing.otherQuery && queries?.otherQuery) existing.otherQuery = queries.otherQuery;
    return;
  }
  map.set(normalized, {
    raw: raw.trim(),
    normalized,
    weight,
    count: 1,
    fromHistory,
    ...(queries?.viQuery ? { viQuery: queries.viQuery } : {}),
    ...(queries?.otherQuery ? { otherQuery: queries.otherQuery } : {}),
  });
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
  const categoryWeights = new Map<string, ZLibraryWeightedTerm>();
  const keywordWeights = new Map<string, ZLibraryWeightedTerm>();
  const seedByKey = new Map<string, ZLibrarySeedBook>();
  const paperTitleAuthorKeys = new Set<string>();
  const seenHistoryIds = new Set<string>();

  let viWeight = 0;
  let otherWeight = 0;
  let historyCount = 0;

  const trackLang = (weight: number, title?: string, language?: string) => {
    if (isLikelyVietnameseText(title, language)) {
      viWeight += weight;
    } else if (language || title) {
      otherWeight += weight;
    }
  };

  const upsertSeed = (seed: ZLibrarySeedBook) => {
    const key = seed.externalSourceId.trim().toLowerCase();
    const existing = seedByKey.get(key);
    if (!existing || seed.weight > existing.weight) {
      seedByKey.set(key, existing ? { ...existing, weight: Math.max(existing.weight, seed.weight) + Math.min(existing.weight, seed.weight) * 0.25 } : seed);
    }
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

  // 1. Remote Z-Library account download history (highest direct signal!)
  remoteDownloads.forEach((item, index) => {
    const recencyBoost = Math.max(0.7, 1.5 - index * 0.04);
    const weight = 3.8 * recencyBoost;
    const extKey = item.externalSourceId.trim().toLowerCase();
    if (!seenHistoryIds.has(extKey)) {
      seenHistoryIds.add(extKey);
      historyCount += 1;
    }
    trackLang(weight, item.title, item.language);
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
      addWeightedTerm(authorWeights, author, normalizeForComparison(author), weight, true);
    }
    ingestTags(item.recommendationTags, weight, true);
    for (const keyword of extractTitleKeywords(item.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.4, true);
    }
  });

  // 2. Local Z-Library download history persisted in localStorage
  history.downloads.forEach((entry) => {
    const weight = 3.6 * recencyMultiplier(entry.timestamp, now);
    const extKey = entry.externalSourceId.trim().toLowerCase();
    if (!seenHistoryIds.has(extKey)) {
      seenHistoryIds.add(extKey);
      historyCount += 1;
    }
    trackLang(weight, entry.title, entry.language);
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
      addWeightedTerm(authorWeights, author, normalizeForComparison(author), weight, true);
    }
    ingestTags(entry.tags, weight, true);
    for (const keyword of extractTitleKeywords(entry.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.4, true);
    }
  });

  // 3. Recent clicks/views inside Z-Library recommendations
  history.clicks.forEach((entry) => {
    const weight = 1.4 * recencyMultiplier(entry.timestamp, now);
    trackLang(weight * 0.5, entry.title, entry.language);
    for (const author of splitAuthors(entry.author)) {
      addWeightedTerm(authorWeights, author, normalizeForComparison(author), weight, true);
    }
    ingestTags(entry.tags, weight * 0.9, true);
  });

  // 4. Local ebooks (extra weight for Z-Library downloads, currently reading & completed!)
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
    const isCurrentlyReading = Boolean(
      !ebook.isCompleted && ((ebook.lastProgress ?? 0) > 0.03 || (ebook.lastOpenedAt ?? 0) > 0),
    );
    let baseWeight = isFromZLib ? 3.2 : 1.8;
    if (isCurrentlyReading) baseWeight += 1.8;
    if (ebook.isCompleted) baseWeight += 1.2;
    const weight = baseWeight * recencyMultiplier(lastActive, now);

    trackLang(weight, ebook.title);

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
          weight: weight + (isCurrentlyReading ? 0.9 : 0.3),
        });
      }
    }

    for (const author of splitAuthors(ebook.author)) {
      addWeightedTerm(authorWeights, author, normalizeForComparison(author), weight, isFromZLib);
    }

    const category = getMetadataDisplayValue(ebook.category);
    if (category) {
      const mapped = mapCategoryToQueries(category);
      if (mapped) {
        const norm = normalizeForComparison(mapped.viQuery);
        addWeightedTerm(categoryWeights, category, norm, weight * 1.1, isFromZLib, mapped);
      }
    }

    for (const keyword of extractTitleKeywords(ebook.title)) {
      addWeightedTerm(keywordWeights, keyword, keyword, weight * 0.25, isFromZLib);
    }
  });

  // 5. Local paper books
  localBooks.forEach((book) => {
    const taKey = buildTitleAuthorKeySimple(book.title, book.author);
    if (taKey) paperTitleAuthorKeys.add(taKey);
    const weight = 1.25 * recencyMultiplier(book.updated_at || book.created_at, now);
    trackLang(weight, book.title);
    for (const author of splitAuthors(book.author)) {
      addWeightedTerm(authorWeights, author, normalizeForComparison(author), weight, false);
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

  const totalLangWeight = viWeight + otherWeight;
  let preferredViRatio = 0.8;
  if (params.preferVietnamese === false) {
    preferredViRatio = 0.3;
  } else if (totalLangWeight > 0) {
    const observedVi = viWeight / totalLangWeight;
    preferredViRatio = Math.min(0.85, Math.max(0.55, observedVi * 0.75 + 0.8 * 0.25));
  }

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
    categoryWeights,
    keywordWeights,
    paperTitleAuthorKeys,
    dismissedIds: new Set(history.dismissedIds),
    preferredViRatio,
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
  source: 'history' | 'author' | 'genre' | 'discover';
} {
  let score = 0;
  let source: 'history' | 'author' | 'genre' | 'discover' = item.recommendationSource || 'discover';
  let reason = item.recommendationReason;

  // 1. Direct similarity from Z-Library download history
  if (item.recommendationSource === 'history') {
    score += 62;
    if (!reason) {
      reason = item.recommendationSeedTitle
        ? `Gợi ý từ "${truncateLabel(item.recommendationSeedTitle, 20)}"`
        : 'Tương tự sách bạn đã tải';
    }
  }

  // 2. Favorite author match
  const itemAuthors = splitAuthors(item.author);
  let matchedAuthor: ZLibraryWeightedTerm | undefined;
  for (const author of itemAuthors) {
    const entry = profile.authorWeights.get(normalizeForComparison(author));
    if (entry && (!matchedAuthor || entry.weight > matchedAuthor.weight)) {
      matchedAuthor = entry;
    }
  }
  if (matchedAuthor) {
    score += 48 + Math.min(25, matchedAuthor.weight * 2.5);
    if (source !== 'history') {
      source = 'author';
      reason = `Cùng tác giả ${truncateLabel(matchedAuthor.raw, 20)}`;
    }
  }

  // 3. Paper book user already owns (great ebook companion!)
  const taKey = buildTitleAuthorKeySimple(item.title, item.author);
  if (item.matchedLocalKind === 'paper' || (taKey && profile.paperTitleAuthorKeys.has(taKey))) {
    score += 22;
    if (source === 'discover') {
      source = 'history';
      reason = 'Bạn có bản sách giấy';
    }
  }

  // 4. Category / tag match
  let matchedCategory: ZLibraryWeightedTerm | undefined;
  const itemTags = item.recommendationTags || [];
  for (const tag of itemTags) {
    const mapped = mapCategoryToQueries(tag);
    if (!mapped) continue;
    const entry = profile.categoryWeights.get(normalizeForComparison(mapped.viQuery));
    if (entry && (!matchedCategory || entry.weight > matchedCategory.weight)) {
      matchedCategory = entry;
    }
  }
  if (matchedCategory) {
    score += 28 + Math.min(18, matchedCategory.weight * 1.5);
    if (!reason) {
      source = 'genre';
      reason = `Hợp gu ${truncateLabel(matchedCategory.raw, 18)}`;
    }
  } else if (item.recommendationSource === 'genre' && !reason) {
    score += 22;
    reason = 'Hợp gu tủ sách';
  }

  // 5. Title keyword overlap
  const titleKeywords = extractTitleKeywords(item.title);
  let keywordBonus = 0;
  for (const keyword of titleKeywords) {
    const entry = profile.keywordWeights.get(keyword);
    if (entry) keywordBonus += Math.min(12, entry.weight * 2);
  }
  score += Math.min(22, keywordBonus);

  // 6. Visual appeal & quality signals (helps attractive books surface first!)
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
  const sourceKeys: Array<'history' | 'author' | 'genre' | 'discover'> = [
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
  // Shuffle within each source bucket so refreshes reorder books freshly while keeping high-match candidates selected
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
    shuffleSeed?: string;
  },
): T[] {
  const maxPerAuthor = options.maxPerAuthor ?? 2;
  const viRatio = options.preferredViRatio ?? profile.preferredViRatio;

  const scored = items.map((item) => {
    const evalResult = scoreZLibraryRecommendationItem(item, profile);
    return {
      ...item,
      recommendationScore: evalResult.score,
      recommendationReason: evalResult.reason,
      recommendationSource: evalResult.source,
    };
  });

  scored.sort((a, b) => (b.recommendationScore ?? 0) - (a.recommendationScore ?? 0));

  const pickWithDiversity = (candidates: T[], target: number): T[] => {
    const picked: T[] = [];
    const deferred: T[] = [];
    const authorCounts = new Map<string, number>();

    for (const item of candidates) {
      if (picked.length >= target) break;
      const authorKey = normalizeForComparison(item.author || '');
      const isKnownAuthor = Boolean(authorKey && !UNKNOWN_AUTHOR_TERMS.has(authorKey));
      const count = isKnownAuthor ? (authorCounts.get(authorKey) || 0) : 0;
      if (isKnownAuthor && count >= maxPerAuthor) {
        deferred.push(item);
        continue;
      }
      if (isKnownAuthor) authorCounts.set(authorKey, count + 1);
      picked.push(item);
    }

    for (const item of deferred) {
      if (picked.length >= target) break;
      picked.push(item);
    }
    return picked;
  };

  const viCandidates = scored.filter((item) => item.recommendationPool === 'vi');
  const otherCandidates = scored.filter((item) => item.recommendationPool !== 'vi');

  const viTarget = Math.min(options.limit, Math.round(options.limit * viRatio));
  const selectedVi = pickWithDiversity(viCandidates, viTarget);
  const selectedOther = pickWithDiversity(
    otherCandidates,
    options.limit - selectedVi.length,
  );
  // If other pool is smaller than expected, top up from remaining Vietnamese items
  if (selectedVi.length + selectedOther.length < options.limit && viCandidates.length > selectedVi.length) {
    const usedIds = new Set(selectedVi.map((item) => item.externalSourceId.trim().toLowerCase()));
    const extraVi = pickWithDiversity(
      viCandidates.filter((item) => !usedIds.has(item.externalSourceId.trim().toLowerCase())),
      options.limit - selectedVi.length - selectedOther.length,
    );
    selectedVi.push(...extraVi);
  }

  const orderedVi = options.shuffleSeed
    ? interleaveBySourceSeeded(selectedVi, `${options.shuffleSeed}|vi`)
    : selectedVi;
  const orderedOther = options.shuffleSeed
    ? interleaveBySourceSeeded(selectedOther, `${options.shuffleSeed}|other`)
    : selectedOther;

  // Smoothly interleave VI & other items
  const interleaved: T[] = [];
  let viIdx = 0;
  let otherIdx = 0;
  const viBurst = viRatio >= 0.7 ? 4 : viRatio >= 0.5 ? 2 : 1;
  while (interleaved.length < options.limit && (viIdx < orderedVi.length || otherIdx < orderedOther.length)) {
    for (let i = 0; i < viBurst && viIdx < orderedVi.length && interleaved.length < options.limit; i += 1) {
      interleaved.push(orderedVi[viIdx++]);
    }
    if (otherIdx < orderedOther.length && interleaved.length < options.limit) {
      interleaved.push(orderedOther[otherIdx++]);
    }
  }

  return interleaved;
}
