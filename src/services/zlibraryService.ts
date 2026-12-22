import { Capacitor, CapacitorHttp, type PluginListenerHandle } from '@capacitor/core';
import { EbookFolderPicker, type DownloadEbookToFolderResult } from '@khosach/ebook-folder-picker';
import type { BookRecord, EbookRecord } from '../types';
import { isTrueDuplicate, normalizeForComparison } from '../utils/fuzzyMatcher';
import { LANGUAGE_DISPLAY_NAMES, normalizeMetadataLanguageCode } from '../utils/languageDetection';
import { log } from '../utils/logger';

export const ZLIBRARY_CONFIG_STORAGE_KEY = 'khosach_zlibrary_config_v1';
export const ZLIBRARY_CONFIG_CHANGED_EVENT = 'khosach:zlib-config-changed';
export const DEFAULT_ZLIBRARY_MIRROR_URL = 'https://z-lib.sk';

export interface SharedZLibraryConfig {
  enabled: boolean;
  mirrorUrl: string;
  remixUserId: string;
  remixUserKey: string;
  email: string;
  preferVietnamese?: boolean;
  updatedAt?: number;
}

export interface ZLibraryConfig extends SharedZLibraryConfig {
  quotaUsed?: number | null;
  quotaLimit?: number | null;
  quotaRemaining?: number | null;
  quotaCheckedAt?: number;
}

export interface ZLibraryQuota {
  used: number | null;
  limit: number | null;
  remaining: number | null;
  checkedAt: number;
}

export type ZLibraryRecommendationCriteria = 'classic_vn' | 'popular' | 'downloaded' | 'trending';

export interface ZLibraryRecommendationCriteriaOption {
  id: ZLibraryRecommendationCriteria;
  label: string;
  description: string;
}

export const ZLIBRARY_RECOMMENDATION_CRITERIA_LIST: readonly ZLibraryRecommendationCriteriaOption[] = [
  {
    id: 'classic_vn',
    label: 'Kinh điển',
    description: 'Tác phẩm văn học kinh điển, loại trừ nội dung tôn giáo và nghi lễ',
  },
  {
    id: 'popular',
    label: 'Phổ biến',
    description: 'Sách được quan tâm rộng rãi',
  },
  {
    id: 'downloaded',
    label: 'Tải nhiều',
    description: 'Sách có thứ hạng phổ biến và được tải nhiều',
  },
  {
    id: 'trending',
    label: 'Xu hướng',
    description: 'Tựa sách đang được tìm kiếm và trao đổi sôi nổi gần đây',
  },
];

export interface ZLibraryBookItem {
  id: string;
  hash: string;
  externalSourceId: string;
  title: string;
  author: string;
  format: 'epub' | 'pdf';
  fileSizeBytes?: number;
  fileSizeLabel?: string;
  year?: string;
  language?: string;
  publisher?: string;
  coverUrl?: string;
  description?: string;
  downloadEndpoint?: string;
  recommendationTopic?: ZLibraryRecommendationCriteria;
  recommendationPool?: 'vi' | 'other';
  recommendationTags?: string[];
  alreadyInLibrary?: boolean;
  matchedLocalBookId?: string;
  matchedLocalKind?: 'ebook' | 'paper';
}

export interface ZLibrarySearchResult {
  items: ZLibraryBookItem[];
  totalCount: number;
  page: number;
  mirrorUrl: string;
}

export interface ZLibraryMixedRecommendationsResult extends ZLibrarySearchResult {
  hasMore: boolean;
  fallbackUsed: boolean;
  viCount: number;
  otherCount: number;
  viRatio: number;
  sessionId: string;
  retryCount: number;
}

const RECOMMENDATION_SESSION_SEED = createRecommendationSessionSeed();
export const ZLIBRARY_RECOMMENDATION_SESSION_ID = RECOMMENDATION_SESSION_SEED.sessionId;
const RECOMMENDATION_SEED = RECOMMENDATION_SESSION_SEED.seed;

export interface ZLibraryDownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface ZLibraryTestResult {
  ok: boolean;
  mirrorUrl: string;
  domains: string[];
  quota: ZLibraryQuota | null;
  warning?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createRecommendationSessionSeed(): { sessionId: string; seed: string } {
  const randomValues = new Uint32Array(2);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(randomValues);
  } else {
    randomValues[0] = Math.floor(Math.random() * 0xffffffff);
    randomValues[1] = Date.now() >>> 0;
  }
  const seed = `${randomValues[0].toString(36)}${randomValues[1].toString(36)}`;
  return { sessionId: `${Date.now().toString(36)}-${seed}`, seed };
}

function isDisallowedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '::' ||
    host === '0.0.0.0'
  ) {
    return true;
  }

  // IPv6 loopback / link-local / unique local
  if (host.includes(':')) {
    const firstSegment = host.split(':')[0] || '';
    if (
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      firstSegment === '0' ||
      host.startsWith('::ffff:')
    ) {
      if (host.startsWith('::ffff:')) {
        const mapped = host.slice('::ffff:'.length);
        return isDisallowedHostname(mapped);
      }
      return true;
    }
    return false;
  }

  // IPv4 literal check
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((part) => Number(part));
    if (octets.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) return true;
    const [b0, b1] = octets;
    if (b0 === 0 || b0 === 10 || b0 === 127) return true;
    if (b0 === 169 && b1 === 254) return true;
    if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
    if (b0 === 192 && b1 === 168) return true;
    if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
    if (b0 >= 224) return true;
  }

  return false;
}

export function normalizeAndValidateHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Vui lòng nhập Mirror URL của Z-Library.');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error('Mirror URL không hợp lệ.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Chỉ chấp nhận Mirror URL dùng giao thức HTTPS an toàn.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Mirror URL không được chứa thông tin đăng nhập.');
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new Error('Không cho phép kết nối tới địa chỉ nội bộ hoặc localhost.');
  }
  return parsed.origin;
}

export function validateDownloadUrl(rawUrl: string, baseMirrorUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Thiếu liên kết tải sách từ Z-Library.');
  }
  const baseOrigin = normalizeAndValidateHttpsUrl(baseMirrorUrl);
  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseOrigin);
  } catch {
    throw new Error('Liên kết tải sách không hợp lệ.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Chỉ chấp nhận liên kết tải sách qua HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Liên kết tải sách không được chứa thông tin xác thực.');
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new Error('Liên kết tải trỏ tới địa chỉ nội bộ không hợp lệ.');
  }
  return parsed.toString();
}

export function parseCookiePair(input: string): { remixUserId: string; remixUserKey: string } {
  const cleaned = input
    .trim()
    .replace(/^cookie\s*:\s*/i, '')
    .replace(/[\r\n]+/g, '; ');
  let remixUserId = '';
  let remixUserKey = '';

  const segments = cleaned.split(';');
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const rawVal = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (!rawVal) continue;
    if (rawKey === 'remix_userid' || rawKey === 'remix-userid' || rawKey === 'userid') {
      remixUserId = rawVal;
    } else if (rawKey === 'remix_userkey' || rawKey === 'remix-userkey' || rawKey === 'userkey') {
      remixUserKey = rawVal;
    }
  }

  return { remixUserId, remixUserKey };
}

export function buildExternalSourceId(id: string | number, hash: string): string {
  return `zlibrary:${String(id).trim()}:${hash.trim()}`;
}

export function sanitizeDownloadFileName(
  title: string,
  author: string | undefined,
  format: 'epub' | 'pdf',
): string {
  const cleanPart = (value: string) =>
    value
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/g, '')
      .trim();

  const safeTitle = cleanPart(title) || 'ebook-download';
  const safeAuthor = author && author !== 'Chưa rõ' ? cleanPart(author) : '';
  const combined = safeAuthor ? `${safeTitle} - ${safeAuthor}` : safeTitle;
  const truncated = combined.length > 130 ? combined.slice(0, 130).trim() : combined;
  return `${truncated}.${format}`;
}

export function formatFileSizeLabel(bytes?: number, fallbackLabel?: string): string | undefined {
  if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) {
    if (bytes >= 1024 * 1024) {
      return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 1 : 2)} MB`;
    }
    if (bytes >= 1024) {
      return `${Math.round(bytes / 1024)} KB`;
    }
    return `${Math.round(bytes)} B`;
  }
  const clean = fallbackLabel?.trim();
  return clean ? clean : undefined;
}

export function createDefaultZLibraryConfig(): ZLibraryConfig {
  return {
    enabled: false,
    mirrorUrl: DEFAULT_ZLIBRARY_MIRROR_URL,
    remixUserId: '',
    remixUserKey: '',
    email: '',
    preferVietnamese: true,
    updatedAt: 0,
    quotaUsed: null,
    quotaLimit: null,
    quotaRemaining: null,
    quotaCheckedAt: undefined,
  };
}

export function normalizeSharedZLibraryConfig(raw: unknown): SharedZLibraryConfig | null {
  if (!isRecord(raw)) return null;
  const hasAnyField =
    'enabled' in raw ||
    'mirrorUrl' in raw ||
    'remixUserId' in raw ||
    'remixUserKey' in raw ||
    'email' in raw ||
    'preferVietnamese' in raw;
  if (!hasAnyField) return null;
  return {
    enabled: raw.enabled === true,
    mirrorUrl: typeof raw.mirrorUrl === 'string' && raw.mirrorUrl.trim()
      ? raw.mirrorUrl.trim()
      : DEFAULT_ZLIBRARY_MIRROR_URL,
    remixUserId: typeof raw.remixUserId === 'string' ? raw.remixUserId.trim() : '',
    remixUserKey: typeof raw.remixUserKey === 'string' ? raw.remixUserKey.trim() : '',
    email: typeof raw.email === 'string' ? raw.email.trim() : '',
    preferVietnamese: raw.preferVietnamese !== false,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : 0,
  };
}

export function toSharedZLibraryConfig(config: SharedZLibraryConfig): SharedZLibraryConfig {
  return {
    enabled: config.enabled === true,
    mirrorUrl: (config.mirrorUrl || DEFAULT_ZLIBRARY_MIRROR_URL).trim(),
    remixUserId: (config.remixUserId || '').trim(),
    remixUserKey: (config.remixUserKey || '').trim(),
    email: (config.email || '').trim(),
    preferVietnamese: config.preferVietnamese !== false,
    updatedAt: typeof config.updatedAt === 'number' && Number.isFinite(config.updatedAt) && config.updatedAt > 0
      ? config.updatedAt
      : 0,
  };
}

function notifyConfigChanged(): void {
  clearZLibraryRecommendationsCache();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(ZLIBRARY_CONFIG_CHANGED_EVENT));
  }
}

export function loadZLibraryConfig(): ZLibraryConfig {
  const defaults = createDefaultZLibraryConfig();
  try {
    if (typeof localStorage === 'undefined') return defaults;
    const raw = localStorage.getItem(ZLIBRARY_CONFIG_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return defaults;
    return {
      enabled: parsed.enabled === true,
      mirrorUrl: typeof parsed.mirrorUrl === 'string' && parsed.mirrorUrl.trim()
        ? parsed.mirrorUrl.trim()
        : DEFAULT_ZLIBRARY_MIRROR_URL,
      remixUserId: typeof parsed.remixUserId === 'string' ? parsed.remixUserId.trim() : '',
      remixUserKey: typeof parsed.remixUserKey === 'string' ? parsed.remixUserKey.trim() : '',
      email: typeof parsed.email === 'string' ? parsed.email.trim() : '',
      preferVietnamese: parsed.preferVietnamese !== false,
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) && parsed.updatedAt > 0
        ? parsed.updatedAt
        : 0,
      quotaUsed: typeof parsed.quotaUsed === 'number' && Number.isFinite(parsed.quotaUsed) ? parsed.quotaUsed : null,
      quotaLimit: typeof parsed.quotaLimit === 'number' && Number.isFinite(parsed.quotaLimit) ? parsed.quotaLimit : null,
      quotaRemaining: typeof parsed.quotaRemaining === 'number' && Number.isFinite(parsed.quotaRemaining) ? parsed.quotaRemaining : null,
      quotaCheckedAt: typeof parsed.quotaCheckedAt === 'number' && Number.isFinite(parsed.quotaCheckedAt) ? parsed.quotaCheckedAt : undefined,
    };
  } catch (error) {
    log.warn('[ZLibrary] Không thể đọc cấu hình cục bộ:', error);
    return defaults;
  }
}

export function saveZLibraryConfig(config: ZLibraryConfig): ZLibraryConfig {
  const safeConfig: ZLibraryConfig = {
    enabled: config.enabled === true,
    mirrorUrl: (config.mirrorUrl || DEFAULT_ZLIBRARY_MIRROR_URL).trim(),
    remixUserId: (config.remixUserId || '').trim(),
    remixUserKey: (config.remixUserKey || '').trim(),
    email: (config.email || '').trim(),
    preferVietnamese: config.preferVietnamese !== false,
    updatedAt: typeof config.updatedAt === 'number' && Number.isFinite(config.updatedAt) && config.updatedAt > 0
      ? config.updatedAt
      : 0,
    quotaUsed: typeof config.quotaUsed === 'number' && Number.isFinite(config.quotaUsed) ? config.quotaUsed : null,
    quotaLimit: typeof config.quotaLimit === 'number' && Number.isFinite(config.quotaLimit) ? config.quotaLimit : null,
    quotaRemaining: typeof config.quotaRemaining === 'number' && Number.isFinite(config.quotaRemaining) ? config.quotaRemaining : null,
    quotaCheckedAt: typeof config.quotaCheckedAt === 'number' && Number.isFinite(config.quotaCheckedAt) ? config.quotaCheckedAt : undefined,
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ZLIBRARY_CONFIG_STORAGE_KEY, JSON.stringify(safeConfig));
    }
  } catch (error) {
    log.warn('[ZLibrary] Không thể lưu cấu hình cục bộ:', error);
  }
  notifyConfigChanged();
  return safeConfig;
}

export function clearZLibrarySession(current?: ZLibraryConfig): ZLibraryConfig {
  const base = current ?? loadZLibraryConfig();
  return saveZLibraryConfig({
    ...base,
    remixUserId: '',
    remixUserKey: '',
    email: '',
    quotaUsed: null,
    quotaLimit: null,
    quotaRemaining: null,
    quotaCheckedAt: undefined,
  });
}

export function hasZLibrarySession(config: Pick<ZLibraryConfig, 'remixUserId' | 'remixUserKey'>): boolean {
  return Boolean(config.remixUserId.trim() && config.remixUserKey.trim());
}

export function isZLibraryConfigured(config: ZLibraryConfig): boolean {
  if (!config.enabled || !hasZLibrarySession(config)) return false;
  try {
    normalizeAndValidateHttpsUrl(config.mirrorUrl);
    return true;
  } catch {
    return false;
  }
}

function buildCookieHeader(config: Pick<ZLibraryConfig, 'remixUserId' | 'remixUserKey'>): string {
  const parts: string[] = [];
  if (config.remixUserId.trim()) parts.push(`remix_userid=${config.remixUserId.trim()}`);
  if (config.remixUserKey.trim()) parts.push(`remix_userkey=${config.remixUserKey.trim()}`);
  return parts.join('; ');
}

function buildEapiHeaders(
  config?: Pick<ZLibraryConfig, 'remixUserId' | 'remixUserKey'>,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0 (Linux; Android 14) KhoSach/1.0',
    source: 'android',
    ...extra,
  };
  if (config && hasZLibrarySession(config)) {
    headers['remix-userid'] = config.remixUserId.trim();
    headers['remix-userkey'] = config.remixUserKey.trim();
    headers.Cookie = buildCookieHeader(config);
  }
  return headers;
}

function encodeFormBody(entries: Array<[string, string]>): string {
  return entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

function parseJsonResponse(rawData: unknown): Record<string, unknown> {
  if (isRecord(rawData)) return rawData;
  if (typeof rawData === 'string') {
    const trimmed = rawData.trim();
    if (!trimmed) {
      throw new Error('Mirror trả về phản hồi rỗng.');
    }
    const lower = trimmed.toLowerCase();
    if (
      lower.includes('captcha') ||
      lower.includes('cloudflare') ||
      lower.includes('just a moment') ||
      lower.includes('cf-browser-verification')
    ) {
      throw new Error('Mirror yêu cầu xác minh CAPTCHA/Cloudflare. Hãy đổi mirror hoặc đăng nhập lại.');
    }
    if (lower.startsWith('<!doctype html') || lower.startsWith('<html')) {
      throw new Error('Mirror trả về trang HTML thay vì dữ liệu EAPI. Kiểm tra lại Mirror URL hoặc phiên đăng nhập.');
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) return parsed;
    } catch {
      throw new Error('Phản hồi từ Z-Library không đúng định dạng JSON.');
    }
  }
  throw new Error('Phản hồi từ Z-Library không hợp lệ.');
}

function extractQuotaFromObject(obj: unknown, checkedAt = Date.now()): ZLibraryQuota | null {
  if (!isRecord(obj)) return null;
  const user = isRecord(obj.user) ? obj.user : obj;
  const usedRaw = user.downloads_today ?? user.downloadsToday;
  const limitRaw = user.downloads_limit ?? user.downloadsLimit;
  const used = typeof usedRaw === 'number' && Number.isFinite(usedRaw)
    ? usedRaw
    : typeof usedRaw === 'string' && usedRaw.trim() !== '' && Number.isFinite(Number(usedRaw))
      ? Number(usedRaw)
      : null;
  const limit = typeof limitRaw === 'number' && Number.isFinite(limitRaw)
    ? limitRaw
    : typeof limitRaw === 'string' && limitRaw.trim() !== '' && Number.isFinite(Number(limitRaw))
      ? Number(limitRaw)
      : null;
  if (used === null && limit === null) return null;
  const remaining = used !== null && limit !== null ? Math.max(0, limit - used) : null;
  return { used, limit, remaining, checkedAt };
}

function normalizeCoverUrl(raw: unknown, mirrorUrl: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:')) return undefined;
  try {
    const resolved = new URL(trimmed, mirrorUrl);
    if (resolved.protocol !== 'https:') return undefined;
    if (isDisallowedHostname(resolved.hostname)) return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

function normalizeRecommendationTags(entry: Record<string, unknown>): string[] {
  const tags: string[] = [];
  const values = [entry.tags, entry.tag, entry.categories, entry.category, entry.subjects, entry.subject, entry.genre, entry.genres];
  for (const value of values) {
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      const label = typeof item === 'string'
        ? item
        : isRecord(item)
          ? [item.name, item.title, item.label].find((part) => typeof part === 'string')
          : undefined;
      if (typeof label === 'string' && label.trim()) tags.push(label.trim());
    }
  }
  return Array.from(new Set(tags)).slice(0, 20);
}

export function normalizeZLibrarySearchResponse(
  rawData: unknown,
  mirrorUrl: string,
  fallbackPage = 1,
): ZLibrarySearchResult {
  const payload = parseJsonResponse(rawData);
  if (payload.success === 0) {
    const message = typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : 'Không thể tìm sách trên Z-Library.';
    throw new Error(message);
  }

  const rawBooks = Array.isArray(payload.books) ? payload.books : [];
  const items: ZLibraryBookItem[] = [];
  const seenKeys = new Set<string>();

  for (const entry of rawBooks) {
    if (!isRecord(entry)) continue;
    const ext = typeof entry.extension === 'string' ? entry.extension.trim().toLowerCase() : '';
    if (ext !== 'epub' && ext !== 'pdf') continue;
    const id = entry.id !== undefined && entry.id !== null ? String(entry.id).trim() : '';
    const hash = typeof entry.hash === 'string' ? entry.hash.trim() : '';
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!id || !hash || !title) continue;

    const externalSourceId = buildExternalSourceId(id, hash);
    if (seenKeys.has(externalSourceId)) continue;
    seenKeys.add(externalSourceId);

    const fileSizeBytes = typeof entry.filesize === 'number' && Number.isFinite(entry.filesize)
      ? entry.filesize
      : typeof entry.filesize === 'string' && Number.isFinite(Number(entry.filesize))
        ? Number(entry.filesize)
        : undefined;
    const fileSizeLabel = formatFileSizeLabel(
      fileSizeBytes,
      typeof entry.filesizeString === 'string' ? entry.filesizeString : undefined,
    );
    const author = typeof entry.author === 'string' && entry.author.trim()
      ? entry.author.trim()
      : 'Chưa rõ';
    const yearValue = entry.year !== undefined && entry.year !== null ? String(entry.year).trim() : '';
    const year = yearValue && yearValue !== '0' ? yearValue : undefined;
    const language = typeof entry.language === 'string' && entry.language.trim()
      ? entry.language.trim()
      : undefined;
    const publisher = typeof entry.publisher === 'string' && entry.publisher.trim()
      ? entry.publisher.trim()
      : undefined;
    const description = typeof entry.description === 'string' && entry.description.trim()
      ? entry.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      : undefined;
    const recommendationTags = normalizeRecommendationTags(entry);

    items.push({
      id,
      hash,
      externalSourceId,
      title,
      author,
      format: ext,
      ...(fileSizeBytes ? { fileSizeBytes } : {}),
      ...(fileSizeLabel ? { fileSizeLabel } : {}),
      ...(year ? { year } : {}),
      ...(language ? { language } : {}),
      ...(publisher ? { publisher } : {}),
      ...(normalizeCoverUrl(entry.cover, mirrorUrl) ? { coverUrl: normalizeCoverUrl(entry.cover, mirrorUrl) } : {}),
      ...(description ? { description } : {}),
      ...(typeof entry.dl === 'string' && entry.dl.trim() ? { downloadEndpoint: entry.dl.trim() } : {}),
      ...(recommendationTags.length > 0 ? { recommendationTags } : {}),
    });
  }

  const pagination = isRecord(payload.pagination) ? payload.pagination : null;
  const totalRaw = pagination?.total_items ?? payload.total_items;
  const totalCount = typeof totalRaw === 'number' && Number.isFinite(totalRaw)
    ? totalRaw
    : typeof totalRaw === 'string' && Number.isFinite(Number(totalRaw))
      ? Number(totalRaw)
      : items.length;
  const pageRaw = pagination?.current;
  const page = typeof pageRaw === 'number' && Number.isFinite(pageRaw) ? pageRaw : fallbackPage;

  return {
    items,
    totalCount,
    page,
    mirrorUrl,
  };
}

const VIETNAMESE_DIACRITIC_REGEX =
  /[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/i;
const UNIQUE_VIETNAMESE_DIACRITIC_REGEX =
  /[ăâđêôơưảãạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏõọồốổỗộờớởỡợủũụừứửữựỷỹỵ]/i;

const CJK_SCRIPT_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u{20000}-\u{2fa1f}]/u;
const RELIGIOUS_CLASSIC_METADATA_REGEX =
  /\b(?:religion|religious|theology|buddh(?:ism|ist)|christian(?:ity)?|islam|quran|koran|bible|scripture|prayer|worship|liturgy|catechism|devotional|hymn|sutra|sutta|tripitaka|hadith|fiqh|commentary|phat\s+giao|dao\s+phat|thien\s+chua|cong\s+giao|kito\s+giao|hoi\s+giao|ton\s+giao|giao\s+ly|cau\s+nguyen|nghi\s+le|phung\s+vu)\b/i;
const RELIGIOUS_CLASSIC_TITLE_REGEX =
  /\b(?:kinh\s+(?:phat|thanh|thien|phap|sach|tang|quran|koran|bible|coran)|thanh\s+kinh|giao\s+ly|cau\s+nguyen|nghi\s+le|phung\s+vu|sutra|sutta|tripitaka|pali\s+canon|bible|biblical|qur.?an|koran|tafsir|hadith|scripture|theology|catechism|prayer|devotional|worship|hymn|psalm|gospel|liturgy|mass|religious\s+(?:text|commentary|commentaries)|chu\s+giai\s+(?:phat\s+giao|kinh|ton\s+giao)|so\s+(?:phat|kinh|ton\s+giao))\b/i;
const RELIGIOUS_CLASSIC_AUTHOR_REGEX =
  /\b(?:dalai\s+lama|pope|bishop|archbishop|cardinal|imam|ayatollah|rabbi|pastor|reverend|bukhari|ibn\s+kathir|thomas\s+aquinas|saint\s+augustine|prophet\s+muhammad|muhammad|jesus(?:\s+christ)?|moses|buddha|bhikkhu\s+bodhi|thich\s+(?:minh\s+chau|tri\s+quang|thien\s+hoa|nhat\s+hanh))\b/i;

export function hasVietnameseDiacritics(value?: string): boolean {
  if (!value) return false;
  return VIETNAMESE_DIACRITIC_REGEX.test(value.normalize('NFC'));
}

export function hasDistinctiveVietnameseDiacritics(value?: string): boolean {
  return Boolean(value && UNIQUE_VIETNAMESE_DIACRITIC_REGEX.test(value.normalize('NFC')));
}

export function getZLibraryRecommendationDropReason(
  item: Pick<ZLibraryBookItem, 'language' | 'title' | 'author' | 'recommendationTags'>,
  pool: 'vi' | 'other',
  criteria: ZLibraryRecommendationCriteria,
): string | undefined {
  const title = item.title || '';
  const author = item.author || '';
  const tags = item.recommendationTags || [];

  if (criteria === 'classic_vn') {
    const normalizedTitleAndTags = normalizeForComparison(`${title} ${tags.join(' ')}`);
    const normalizedAuthor = normalizeForComparison(author);
    if (
      RELIGIOUS_CLASSIC_METADATA_REGEX.test(normalizeForComparison(tags.join(' '))) ||
      RELIGIOUS_CLASSIC_TITLE_REGEX.test(normalizedTitleAndTags) ||
      RELIGIOUS_CLASSIC_AUTHOR_REGEX.test(normalizedAuthor)
    ) {
      return 'religious_classic_excluded';
    }
  }

  if (pool === 'vi') {
    if (CJK_SCRIPT_REGEX.test(`${title} ${author}`)) return 'cjk_script';
    const rawLanguage = item.language?.trim();
    if (rawLanguage && normalizeMetadataLanguageCode(rawLanguage) !== 'vi') return 'lang_mismatch';
    if (!hasDistinctiveVietnameseDiacritics(title)) return 'no_vietnamese_diacritics';
    return undefined;
  }

  const languageCode = normalizeMetadataLanguageCode(item.language);
  const metadataSaysVietnamese = languageCode === 'vi' || /\bvietnam(?:ese)?\b/i.test(item.language || '');
  if (metadataSaysVietnamese || (!item.language && hasDistinctiveVietnameseDiacritics(`${title} ${author}`))) {
    return 'lang_mismatch';
  }
  return undefined;
}

export function isVietnameseBookItem(
  item: Pick<ZLibraryBookItem, 'language' | 'title' | 'author'>,
): boolean {
  const normalizedLang = normalizeMetadataLanguageCode(item.language);
  if (normalizedLang === 'vi') return true;
  if (UNIQUE_VIETNAMESE_DIACRITIC_REGEX.test((item.title || '').normalize('NFC'))) {
    return true;
  }
  if (normalizedLang) return false;
  return hasVietnameseDiacritics(item.title);
}

export function formatZLibraryLanguageLabel(language?: string): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed) return undefined;
  const code = normalizeMetadataLanguageCode(trimmed);
  if (code) {
    return LANGUAGE_DISPLAY_NAMES[code];
  }
  return trimmed;
}

function normalizeAccentedExact(raw: string): string {
  return raw
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function rankZLibraryResults(
  items: readonly ZLibraryBookItem[],
  query: string,
  options: {
    prioritizeVietnamese?: boolean;
    vietnameseSourceIds?: ReadonlySet<string>;
  } = {},
): ZLibraryBookItem[] {
  const prioritizeVietnamese = options.prioritizeVietnamese !== false;
  const viIds = options.vietnameseSourceIds;
  const nfcQuery = query.normalize('NFC').trim();
  const queryHasDiacritics = hasVietnameseDiacritics(nfcQuery);
  const queryExact = normalizeAccentedExact(nfcQuery);
  const queryExactTokens = queryExact ? queryExact.split(/\s+/).filter(Boolean) : [];
  const queryPlain = normalizeForComparison(nfcQuery);
  const queryPlainTokens = queryPlain ? queryPlain.split(/\s+/).filter(Boolean) : [];

  const scored = items.map((item, originalIndex) => {
    const extKey = item.externalSourceId.trim().toLowerCase();
    const fromViPass = Boolean(viIds?.has(extKey));
    const langCode = normalizeMetadataLanguageCode(item.language);
    const isViConfirmed = langCode === 'vi' || fromViPass;
    const isVi = fromViPass || isVietnameseBookItem(item);

    const titleExact = normalizeAccentedExact(item.title || '');
    const authorExact = normalizeAccentedExact(item.author || '');
    const combinedExact = `${titleExact} ${authorExact}`.trim();

    const titlePlain = normalizeForComparison(item.title || '');
    const authorPlain = normalizeForComparison(item.author || '');
    const combinedPlain = `${titlePlain} ${authorPlain}`.trim();

    let accentedMatchTier = 0;
    if (queryHasDiacritics && queryExact) {
      if (titleExact === queryExact) {
        accentedMatchTier = 4;
      } else if (titleExact.includes(queryExact)) {
        accentedMatchTier = 3;
      } else if (
        queryExactTokens.length > 0 &&
        queryExactTokens.every((token) => combinedExact.includes(token))
      ) {
        accentedMatchTier = 2;
      } else if (authorExact.includes(queryExact)) {
        accentedMatchTier = 1;
      }
    }

    let plainMatchTier = 0;
    if (queryPlain) {
      if (titlePlain === queryPlain) {
        plainMatchTier = 4;
      } else if (titlePlain.includes(queryPlain)) {
        plainMatchTier = 3;
      } else if (
        queryPlainTokens.length > 0 &&
        queryPlainTokens.every((token) => combinedPlain.includes(token))
      ) {
        plainMatchTier = 2;
      } else if (authorPlain.includes(queryPlain)) {
        plainMatchTier = 1;
      }
    }

    const titleHasDiacritics = hasVietnameseDiacritics(item.title);

    return {
      item,
      originalIndex,
      isVi,
      isViConfirmed,
      accentedMatchTier,
      plainMatchTier,
      titleHasDiacritics,
    };
  });

  scored.sort((a, b) => {
    if (prioritizeVietnamese && a.isVi !== b.isVi) {
      return a.isVi ? -1 : 1;
    }
    if (queryHasDiacritics && a.accentedMatchTier !== b.accentedMatchTier) {
      return b.accentedMatchTier - a.accentedMatchTier;
    }
    if (a.plainMatchTier !== b.plainMatchTier) {
      return b.plainMatchTier - a.plainMatchTier;
    }
    if (prioritizeVietnamese && a.titleHasDiacritics !== b.titleHasDiacritics) {
      return a.titleHasDiacritics ? -1 : 1;
    }
    if (prioritizeVietnamese && a.isViConfirmed !== b.isViConfirmed) {
      return a.isViConfirmed ? -1 : 1;
    }
    return a.originalIndex - b.originalIndex;
  });

  return scored.map((entry) => entry.item);
}

export function buildZLibrarySearchFormBody(
  query: string,
  options: {
    page: number;
    limit: number;
    language?: string;
    order?: string;
    yearFrom?: number;
    yearTo?: number;
  },
): string {
  const entries: Array<[string, string]> = [
    ['message', query.normalize('NFC').trim()],
    ['order', options.order || 'bestmatch'],
    ['page', String(Math.max(1, options.page))],
    ['limit', String(Math.min(50, Math.max(5, options.limit)))],
    ['extensions[]', 'epub'],
    ['extensions[]', 'pdf'],
  ];
  if (options.language?.trim()) {
    entries.push(['languages[]', options.language.trim().toLowerCase()]);
  }
  if (options.yearFrom && Number.isFinite(options.yearFrom)) {
    entries.push(['yearFrom', String(Math.round(options.yearFrom))]);
  }
  if (options.yearTo && Number.isFinite(options.yearTo)) {
    entries.push(['yearTo', String(Math.round(options.yearTo))]);
  }
  return encodeFormBody(entries);
}

function buildTitleAuthorKey(title: string, author: string): string {
  const normTitle = normalizeForComparison(title || '');
  const normAuthor = normalizeForComparison(author || '');
  if (!normTitle) return '';
  return `${normTitle}||${normAuthor}`;
}

function isUnknownAuthor(author?: string): boolean {
  const norm = normalizeForComparison(author || '');
  return !norm || norm === 'chua ro' || norm === 'khuyet danh' || norm === 'unknown' || norm === 'dang cap nhat';
}

export function dedupeZLibraryResults(
  items: readonly ZLibraryBookItem[],
  localEbooks: readonly EbookRecord[],
  localBooks: readonly BookRecord[] = [],
): ZLibraryBookItem[] {
  const ebookByExternalId = new Map<string, EbookRecord>();
  const ebookByTitleAuthor = new Map<string, EbookRecord>();
  const ebookByTitleOnly = new Map<string, EbookRecord[]>();

  for (const ebook of localEbooks) {
    if (ebook.externalSourceId) {
      ebookByExternalId.set(ebook.externalSourceId.trim().toLowerCase(), ebook);
    }
    const taKey = buildTitleAuthorKey(ebook.title, ebook.author);
    if (taKey && !ebookByTitleAuthor.has(taKey)) {
      ebookByTitleAuthor.set(taKey, ebook);
    }
    const normTitle = normalizeForComparison(ebook.title || '');
    if (normTitle) {
      const bucket = ebookByTitleOnly.get(normTitle) || [];
      bucket.push(ebook);
      ebookByTitleOnly.set(normTitle, bucket);
    }
  }

  const paperByTitleAuthor = new Map<string, BookRecord>();
  for (const book of localBooks) {
    const taKey = buildTitleAuthorKey(book.title, book.author);
    if (taKey && !paperByTitleAuthor.has(taKey)) {
      paperByTitleAuthor.set(taKey, book);
    }
  }

  const seenExternalIds = new Set<string>();
  const results: ZLibraryBookItem[] = [];

  for (const item of items) {
    const extKey = item.externalSourceId.trim().toLowerCase();
    if (seenExternalIds.has(extKey)) continue;
    seenExternalIds.add(extKey);

    const matchedById = ebookByExternalId.get(extKey);
    const taKey = buildTitleAuthorKey(item.title, item.author);
    const matchedEbookExact = matchedById || (taKey ? ebookByTitleAuthor.get(taKey) : undefined);

    if (matchedEbookExact) {
      results.push({
        ...item,
        alreadyInLibrary: true,
        matchedLocalBookId: matchedEbookExact.id,
        matchedLocalKind: 'ebook',
      });
      continue;
    }

    // Fuzzy duplicate check against local ebooks (handles edition notes & inverted author names)
    let matchedEbookFuzzy: EbookRecord | undefined;
    for (const ebook of localEbooks) {
      const dup = isTrueDuplicate(
        { title: item.title, author: item.author },
        { title: ebook.title, author: ebook.author },
      );
      if (dup.isDuplicate && dup.score >= 90) {
        matchedEbookFuzzy = ebook;
        break;
      }
    }

    if (matchedEbookFuzzy) {
      results.push({
        ...item,
        alreadyInLibrary: true,
        matchedLocalBookId: matchedEbookFuzzy.id,
        matchedLocalKind: 'ebook',
      });
      continue;
    }

    // Weak title-only fallback when either side has unknown author and exact title matches
    const normTitle = normalizeForComparison(item.title || '');
    const titleCandidates = normTitle.length >= 6 ? ebookByTitleOnly.get(normTitle) : undefined;
    const weakMatch = titleCandidates?.find(
      (candidate) => isUnknownAuthor(candidate.author) || isUnknownAuthor(item.author),
    );
    if (weakMatch) {
      results.push({
        ...item,
        alreadyInLibrary: true,
        matchedLocalBookId: weakMatch.id,
        matchedLocalKind: 'ebook',
      });
      continue;
    }

    // Match against local paper books so users can keep seeing them and download an ebook edition
    let matchedPaper = taKey ? paperByTitleAuthor.get(taKey) : undefined;
    if (!matchedPaper) {
      for (const book of localBooks) {
        const dup = isTrueDuplicate(
          { title: item.title, author: item.author },
          { title: book.title, author: book.author },
        );
        if (dup.isDuplicate && dup.score >= 90) {
          matchedPaper = book;
          break;
        }
      }
    }
    if (matchedPaper) {
      results.push({
        ...item,
        alreadyInLibrary: false,
        matchedLocalBookId: matchedPaper.id,
        matchedLocalKind: 'paper',
      });
      continue;
    }

    results.push({
      ...item,
      alreadyInLibrary: false,
    });
  }

  return results;
}

export function filterZLibraryResultsNotInEbookLibrary(
  items: readonly ZLibraryBookItem[],
): ZLibraryBookItem[] {
  return items.filter((item) => !item.alreadyInLibrary);
}

export function formatZLibraryError(error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : String(error || '');
  const lower = rawMessage.toLowerCase();

  if (
    !Capacitor.isNativePlatform() &&
    (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('cors'))
  ) {
    return 'Bản xem trước web bị trình duyệt chặn CORS khi gọi Z-Library. Vui lòng dùng trên Android APK.';
  }
  if (lower.includes('abort') || lower.includes('timeout') || lower.includes('timed out')) {
    return 'Kết nối Z-Library quá thời gian chờ. Hãy thử lại hoặc đổi mirror khác.';
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('forbidden')) {
    return 'Phiên đăng nhập Z-Library hết hạn hoặc bị chặn. Vui lòng đăng nhập lại trong Cài đặt.';
  }
  if (lower.includes('429') || lower.includes('quota') || lower.includes('daily limit') || lower.includes('hết lượt tải')) {
    return 'Đã hết lượt tải trong ngày trên tài khoản Z-Library.';
  }
  if (
    /\b(?:301|302|303|307|308)\b/.test(lower) ||
    lower.includes('chuyển hướng') ||
    lower.includes('redirect')
  ) {
    return 'Địa chỉ Z-Library đang chuyển hướng hoặc tạm đổi máy chủ. Hãy thử lại hoặc đổi Mirror URL khác trong Cài đặt.';
  }
  if (
    /\b(?:500|502|503|504)\b/.test(lower) ||
    lower.includes('bad gateway') ||
    lower.includes('service unavailable') ||
    lower.includes('gateway timeout')
  ) {
    return 'Máy chủ Z-Library đang bận hoặc tạm thời gián đoạn. Vui lòng thử lại sau ít phút hoặc đổi Mirror URL khác.';
  }
  if (/\b404\b/.test(lower) || lower.includes('not found')) {
    return 'Không tìm thấy sách hoặc liên kết tải này trên Z-Library.';
  }
  if (lower.includes('captcha') || lower.includes('cloudflare')) {
    return 'Mirror yêu cầu CAPTCHA/Cloudflare. Hãy đổi Mirror URL hoặc thử lại sau.';
  }
  if (lower.includes('unable to resolve host') || lower.includes('enotfound') || lower.includes('unknownhost')) {
    return 'Không phân giải được Mirror URL. Kiểm tra lại tên miền hoặc kết nối mạng.';
  }
  const cleaned = rawMessage
    .replace(/\s*\(HTTP\s*\d{3}\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) {
    return cleaned;
  }
  return 'Không thể kết nối Z-Library. Vui lòng kiểm tra Mirror URL và mạng.';
}

function isRetryableHttpStatus(status: number): boolean {
  return (status >= 300 && status <= 399) || (status >= 500 && status <= 599);
}

function isRetryableZLibraryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /network|failed to fetch|connection|connect|kết nối|timeout|timed out|thời gian chờ|temporar|tạm thời|đang bận|gián đoạn|chuyển hướng|econn|socket|\b(?:307|5\d\d)\b|bad gateway|service unavailable|gateway timeout/i.test(message);
}

function getZLibraryErrorLogMetadata(error: unknown): {
  errorType: string;
  httpStatus?: number;
  retryable: boolean;
} {
  const message = error instanceof Error ? error.message : String(error || '');
  const statusFromMessage = message.match(/\b(?:HTTP\s*)?(307|5\d\d)\b/i)?.[1];
  const statusFromObject = isRecord(error) && typeof error.status === 'number'
    ? error.status
    : undefined;
  const httpStatus = statusFromObject ?? (statusFromMessage ? Number(statusFromMessage) : undefined);
  return {
    errorType: error instanceof Error ? error.name : typeof error,
    ...(httpStatus ? { httpStatus } : {}),
    retryable: isRetryableZLibraryError(error),
  };
}

function hasTemporaryEapiError(rawData: unknown): boolean {
  if (typeof rawData !== 'string') return false;
  try {
    const payload: unknown = JSON.parse(rawData);
    if (!isRecord(payload) || payload.success !== 0 || typeof payload.error !== 'string') return false;
    return /temporar|try again|busy|unavailable|internal error|server error/i.test(payload.error);
  } catch {
    return false;
  }
}

const EAPI_DOMAIN_CACHE_TTL_MS = 5 * 60 * 1000;
const EAPI_DOMAIN_FAILURE_CACHE_TTL_MS = 20 * 1000;
const EAPI_MIRROR_STORAGE_KEY = 'khosach_zlib_mirror_pool_v1';
const EAPI_MIRROR_STORAGE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_EAPI_MIRROR_ORIGINS = 12;
const MIRROR_FAILURE_COOLDOWN_MS = 60 * 1000;
const MIRROR_TRANSIENT_COOLDOWN_MS = 15 * 1000;
const MIRROR_HEALTH_FRESH_MS = 2 * 60 * 1000;
const MIRROR_HEALTH_PROBE_TIMEOUT_MS = 2500;
const MAX_MIRROR_HEALTH_PROBES = 4;

interface EapiMirrorDiscovery {
  origins: string[];
  succeeded: boolean;
}

interface EapiDomainCacheEntry {
  expiresAt: number;
  promise: Promise<EapiMirrorDiscovery>;
  resolved?: EapiMirrorDiscovery;
}

interface PersistedEapiMirror {
  origin: string;
  lastSeenAt: number;
}

interface EapiMirrorHealth {
  consecutiveFailures: number;
  cooldownUntil: number;
  lastSuccessAt: number;
  averageLatencyMs: number;
}

const eapiDomainCache = new Map<string, EapiDomainCacheEntry>();
const persistedEapiMirrorPools = new Map<string, PersistedEapiMirror[]>();
const eapiMirrorHealth = new Map<string, EapiMirrorHealth>();
const eapiMirrorSelectionCursor = new Map<string, number>();
const mirrorProbeInFlight = new Map<string, Promise<boolean>>();
const mirrorPoolProbeInFlight = new Map<string, Promise<void>>();
let eapiRequestSequence = 0;
let mirrorRefreshSequence = 0;

function getValidatedEapiDomains(payload: Record<string, unknown>, origin: string): string[] {
  const domains = new Set<string>([origin]);
  const entries = Array.isArray(payload.domains) ? payload.domains : [];
  for (const entry of entries) {
    const rawDomain = typeof entry === 'string'
      ? entry
      : isRecord(entry) && typeof entry.domain === 'string'
        ? entry.domain
        : '';
    if (!rawDomain.trim()) continue;
    try {
      domains.add(normalizeAndValidateHttpsUrl(rawDomain));
    } catch {
      // Ignore untrusted or invalid fallback domains.
    }
  }
  return Array.from(domains).slice(0, MAX_EAPI_MIRROR_ORIGINS);
}

function getEapiMirrorStorageKey(origin: string): string {
  return `${EAPI_MIRROR_STORAGE_KEY}:${encodeURIComponent(origin)}`;
}

function isRecentPersistedMirror(lastSeenAt: number, now: number): boolean {
  return Number.isFinite(lastSeenAt) &&
    lastSeenAt <= now + 5 * 60 * 1000 &&
    now - lastSeenAt <= EAPI_MIRROR_STORAGE_MAX_AGE_MS;
}

function getPersistedEapiMirrorEntries(origin: string): PersistedEapiMirror[] {
  const now = Date.now();
  const cachedEntries = persistedEapiMirrorPools.get(origin);
  if (cachedEntries) {
    const recentEntries = cachedEntries.filter((entry) =>
      isRecentPersistedMirror(entry.lastSeenAt, now));
    if (recentEntries.length !== cachedEntries.length) {
      persistedEapiMirrorPools.set(origin, recentEntries);
    }
    return recentEntries;
  }

  let entries: PersistedEapiMirror[] = [];
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(getEapiMirrorStorageKey(origin));
      if (stored) {
        const parsed: unknown = JSON.parse(stored);
        if (
          isRecord(parsed) &&
          parsed.version === 1 &&
          Array.isArray(parsed.mirrors)
        ) {
          entries = parsed.mirrors.slice(0, MAX_EAPI_MIRROR_ORIGINS * 2).flatMap((mirror) => {
            if (
              !isRecord(mirror) ||
              typeof mirror.origin !== 'string' ||
              typeof mirror.lastSeenAt !== 'number' ||
              !isRecentPersistedMirror(mirror.lastSeenAt, now)
            ) {
              return [];
            }
            try {
              return [{
                origin: normalizeAndValidateHttpsUrl(mirror.origin),
                lastSeenAt: mirror.lastSeenAt,
              }];
            } catch {
              return [];
            }
          });
        } else {
          log.warn('[ZLibrary] event=mirror_cache_invalid', { mirror: origin });
        }
      }
    }
  } catch (error) {
    log.warn('[ZLibrary] event=mirror_cache_read_failed', {
      mirror: origin,
      error,
    });
  }

  const uniqueEntries = Array.from(
    new Map(entries.map((entry) => [entry.origin, entry])).values(),
  ).slice(0, MAX_EAPI_MIRROR_ORIGINS);
  persistedEapiMirrorPools.set(origin, uniqueEntries);
  return uniqueEntries;
}

function getPersistedEapiMirrorOrigins(origin: string): string[] {
  const entries = getPersistedEapiMirrorEntries(origin);
  return Array.from(new Set([
    origin,
    ...entries
      .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
      .map((entry) => entry.origin),
  ])).slice(0, MAX_EAPI_MIRROR_ORIGINS);
}

function persistEapiMirrorOrigins(origin: string, origins: readonly string[]): string[] {
  const now = Date.now();
  const entries = new Map(
    getPersistedEapiMirrorEntries(origin).map((entry) => [entry.origin, entry]),
  );
  for (const rawOrigin of [origin, ...origins]) {
    try {
      const normalized = normalizeAndValidateHttpsUrl(rawOrigin);
      entries.set(normalized, { origin: normalized, lastSeenAt: now });
    } catch {
      continue;
    }
  }

  const persisted = Array.from(entries.values())
    .filter((entry) => isRecentPersistedMirror(entry.lastSeenAt, now))
    .sort((left, right) => {
      if (left.origin === origin) return -1;
      if (right.origin === origin) return 1;
      return right.lastSeenAt - left.lastSeenAt;
    })
    .slice(0, MAX_EAPI_MIRROR_ORIGINS);
  persistedEapiMirrorPools.set(origin, persisted);

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(getEapiMirrorStorageKey(origin), JSON.stringify({
        version: 1,
        mirrors: persisted,
      }));
    }
  } catch (error) {
    log.warn('[ZLibrary] event=mirror_cache_write_failed', {
      mirror: origin,
      error,
    });
  }
  return Array.from(new Set([origin, ...persisted.map((entry) => entry.origin)]))
    .slice(0, MAX_EAPI_MIRROR_ORIGINS);
}

function getResponseHeader(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function getMirrorHealth(origin: string): EapiMirrorHealth {
  let health = eapiMirrorHealth.get(origin);
  if (!health) {
    health = {
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastSuccessAt: 0,
      averageLatencyMs: 0,
    };
    eapiMirrorHealth.set(origin, health);
  }
  return health;
}

function recordMirrorSuccess(origin: string, durationMs: number, requestId: string): void {
  const health = getMirrorHealth(origin);
  const wasDegraded = health.consecutiveFailures > 0 || health.cooldownUntil > 0;
  health.averageLatencyMs = health.averageLatencyMs > 0
    ? health.averageLatencyMs * 0.7 + durationMs * 0.3
    : durationMs;
  health.consecutiveFailures = 0;
  health.cooldownUntil = 0;
  health.lastSuccessAt = Date.now();
  if (wasDegraded) {
    log.info('[ZLibrary] event=mirror_recovered', {
      requestId,
      mirror: origin,
      durationMs,
    });
  }
}

function recordMirrorFailure(
  origin: string,
  status: number | undefined,
  durationMs: number,
  requestId: string,
  temporaryEapiError = false,
): void {
  const health = getMirrorHealth(origin);
  health.consecutiveFailures += 1;
  const failureThreshold =
    status === undefined || (status >= 300 && status <= 399) || temporaryEapiError ? 1 : 2;
  const shouldOpenCircuit = health.consecutiveFailures >= failureThreshold;
  const circuitWasOpen =
    health.cooldownUntil >= Date.now() + MIRROR_FAILURE_COOLDOWN_MS - 1000;
  const cooldownMs = shouldOpenCircuit
    ? MIRROR_FAILURE_COOLDOWN_MS
    : status !== undefined && status >= 500
      ? MIRROR_TRANSIENT_COOLDOWN_MS
      : 0;
  if (cooldownMs > 0) health.cooldownUntil = Date.now() + cooldownMs;
  log.warn('[ZLibrary] event=mirror_request_failed', {
    requestId,
    mirror: origin,
    status: status ?? null,
    consecutiveFailures: health.consecutiveFailures,
    cooldownMs,
    durationMs,
  });
  if (shouldOpenCircuit && !circuitWasOpen) {
    log.warn('[ZLibrary] event=mirror_circuit_open', {
      requestId,
      mirror: origin,
      status: status ?? null,
      cooldownMs: MIRROR_FAILURE_COOLDOWN_MS,
    });
  }
}

function chooseMirrorOrigin(
  poolKey: string,
  origins: readonly string[],
  excludedOrigins: ReadonlySet<string> = new Set(),
): string | null {
  const uniqueCandidates = Array.from(new Set(origins))
    .filter((origin) => !excludedOrigins.has(origin));
  if (uniqueCandidates.length === 0) return null;

  const now = Date.now();
  const available = uniqueCandidates.filter((origin) => getMirrorHealth(origin).cooldownUntil <= now);
  const candidates = available.length > 0
    ? available
    : uniqueCandidates.sort((left, right) =>
      getMirrorHealth(left).cooldownUntil - getMirrorHealth(right).cooldownUntil);
  const isKnownHealthy = (origin: string) => {
    const health = getMirrorHealth(origin);
    return health.lastSuccessAt > 0 && health.cooldownUntil <= now;
  };

  if (candidates.includes(poolKey) && available.length > 0) {
    const primaryHealth = getMirrorHealth(poolKey);
    const healthyAlternates = candidates.filter((origin) => {
      return origin !== poolKey && isKnownHealthy(origin);
    });
    if (primaryHealth.lastSuccessAt > 0 && healthyAlternates.length > 0) {
      const fastestAlternate = healthyAlternates.reduce((fastest, origin) =>
        getMirrorHealth(origin).averageLatencyMs < getMirrorHealth(fastest).averageLatencyMs
          ? origin
          : fastest);
      if (
        getMirrorHealth(fastestAlternate).averageLatencyMs <
        primaryHealth.averageLatencyMs * 0.75
      ) {
        return fastestAlternate;
      }
    }
    return poolKey;
  }

  const knownHealthy = candidates.filter(isKnownHealthy);
  if (knownHealthy.length > 0) {
    const bestLatency = Math.min(...knownHealthy.map((origin) =>
      getMirrorHealth(origin).averageLatencyMs));
    const fastest = knownHealthy.filter((origin) =>
      getMirrorHealth(origin).averageLatencyMs <= bestLatency * 1.15);
    const cursor = eapiMirrorSelectionCursor.get(poolKey) || 0;
    eapiMirrorSelectionCursor.set(poolKey, cursor + 1);
    return fastest[cursor % fastest.length];
  }

  const cursor = eapiMirrorSelectionCursor.get(poolKey) || 0;
  eapiMirrorSelectionCursor.set(poolKey, cursor + 1);
  return candidates[cursor % candidates.length];
}

function isMirrorHealthFresh(origin: string, now = Date.now()): boolean {
  const health = getMirrorHealth(origin);
  return health.lastSuccessAt > 0 &&
    health.cooldownUntil <= now &&
    now - health.lastSuccessAt < MIRROR_HEALTH_FRESH_MS;
}

async function probeMirror(
  origin: string,
  poolOrigin: string,
  requestId: string,
): Promise<boolean> {
  const existing = mirrorProbeInFlight.get(origin);
  if (existing) return existing;

  const probe = (async () => {
    const endpoint = `${origin}/eapi/info/domains`;
    const startedAt = Date.now();
    try {
      const response = await CapacitorHttp.request({
        url: endpoint,
        method: 'GET',
        headers: { Accept: 'application/json' },
        connectTimeout: MIRROR_HEALTH_PROBE_TIMEOUT_MS,
        readTimeout: MIRROR_HEALTH_PROBE_TIMEOUT_MS,
        responseType: 'text',
      });
      const durationMs = Date.now() - startedAt;
      if (isRetryableHttpStatus(response.status)) {
        recordMirrorFailure(origin, response.status, durationMs, requestId);
        log.warn('[ZLibrary] event=mirror_probe_failed', {
          requestId,
          mirror: origin,
          status: response.status,
          durationMs,
        });
        return false;
      }
      recordMirrorSuccess(origin, durationMs, requestId);
      try {
        const domains = getValidatedEapiDomains(parseJsonResponse(response.data), origin);
        cacheEapiMirrorOrigins(poolOrigin, domains);
        log.info('[ZLibrary] event=mirror_domains_refreshed', {
          requestId,
          sourceMirror: origin,
          mirrorCount: domains.length,
        });
      } catch (error) {
        log.warn('[ZLibrary] event=mirror_domain_refresh_parse_failed', {
          requestId,
          sourceMirror: origin,
          error,
        });
      }
      log.info('[ZLibrary] event=mirror_probe_succeeded', {
        requestId,
        mirror: origin,
        status: response.status,
        durationMs,
      });
      return true;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      recordMirrorFailure(origin, undefined, durationMs, requestId);
      log.warn('[ZLibrary] event=mirror_probe_failed', {
        requestId,
        mirror: origin,
        durationMs,
        error,
      });
      return false;
    }
  })();
  mirrorProbeInFlight.set(origin, probe);
  try {
    return await probe;
  } finally {
    mirrorProbeInFlight.delete(origin);
  }
}

async function probeMirrorPool(
  origins: readonly string[],
  excludedOrigins: ReadonlySet<string>,
  requestId: string,
  poolOrigin: string,
  forceRefresh = false,
): Promise<void> {
  const uniqueOrigins = Array.from(new Set(origins)).sort();
  const unverified = uniqueOrigins.filter(
    (origin) =>
      !excludedOrigins.has(origin) &&
      (forceRefresh || !isMirrorHealthFresh(origin)),
  );
  const toProbe = unverified.slice(0, MAX_MIRROR_HEALTH_PROBES);
  if (toProbe.length === 0) return;

  const probeKey = `${poolOrigin}|${toProbe.join(',')}`;
  const existingProbe = mirrorPoolProbeInFlight.get(probeKey);
  if (existingProbe) {
    await existingProbe;
    return;
  }

  const probe = (async () => {
    const startedAt = Date.now();
    const results = await settleWithConcurrency(
      toProbe.map((origin) => () => probeMirror(origin, poolOrigin, requestId)),
      MAX_MIRROR_HEALTH_PROBES,
    );
    log.info('[ZLibrary] event=mirror_pool_probe_complete', {
      requestId,
      candidateCount: origins.length,
      probedCount: toProbe.length,
      healthyCount: results.filter((result) =>
        result.status === 'fulfilled' && result.value).length,
      durationMs: Date.now() - startedAt,
    });
  })();
  mirrorPoolProbeInFlight.set(probeKey, probe);
  try {
    await probe;
  } finally {
    if (mirrorPoolProbeInFlight.get(probeKey) === probe) {
      mirrorPoolProbeInFlight.delete(probeKey);
    }
  }
}

function getCachedEapiMirrorOrigins(origin: string): string[] {
  const entry = eapiDomainCache.get(origin);
  return Array.from(new Set([
    origin,
    ...(entry?.resolved?.origins ?? []),
    ...getPersistedEapiMirrorOrigins(origin),
  ])).slice(0, MAX_EAPI_MIRROR_ORIGINS);
}

function cacheEapiMirrorOrigins(origin: string, origins: string[]): string[] {
  const result: EapiMirrorDiscovery = {
    origins: persistEapiMirrorOrigins(origin, origins),
    succeeded: true,
  };
  eapiDomainCache.set(origin, {
    expiresAt: Date.now() + EAPI_DOMAIN_CACHE_TTL_MS,
    promise: Promise.resolve(result),
    resolved: result,
  });
  return result.origins;
}

function resolveSafeEapiRedirect(
  response: { status: number; headers?: Record<string, string> },
  requestUrl: string,
  trustedOrigins: ReadonlySet<string> = new Set(),
  logRejection = true,
): string | null {
  if (response.status < 300 || response.status > 399) return null;
  const location = getResponseHeader(response.headers, 'location');
  if (!location?.trim()) return null;

  try {
    const source = new URL(requestUrl);
    const target = new URL(location.trim(), source);
    const targetOrigin = normalizeAndValidateHttpsUrl(target.origin);
    const sourceHost = source.hostname.toLowerCase();
    const targetHost = new URL(targetOrigin).hostname.toLowerCase();
    if (target.port && target.port !== '443') {
      if (logRejection) {
        log.warn('[ZLibrary] event=eapi_redirect_rejected', {
          sourceOrigin: source.origin,
          targetOrigin,
          reason: 'non_standard_port',
        });
      }
      return null;
    }
    const sameOrRelatedHost =
      sourceHost === targetHost ||
      sourceHost.endsWith(`.${targetHost}`) ||
      targetHost.endsWith(`.${sourceHost}`);
    if (!sameOrRelatedHost && !trustedOrigins.has(targetOrigin)) {
      if (logRejection) {
        log.warn('[ZLibrary] event=eapi_redirect_rejected', {
          sourceOrigin: source.origin,
          targetOrigin,
          reason: 'unrelated_host',
        });
      }
      return null;
    }
    target.protocol = 'https:';
    target.host = new URL(targetOrigin).host;
    target.username = '';
    target.password = '';
    return target.toString();
  } catch (error) {
    if (logRejection) {
      log.warn('[ZLibrary] event=eapi_redirect_rejected', {
        sourceOrigin: new URL(requestUrl).origin,
        reason: 'invalid_target',
        error,
      });
    }
    return null;
  }
}

async function discoverEapiMirrorOrigins(
  origin: string,
): Promise<EapiMirrorDiscovery> {
  const cached = eapiDomainCache.get(origin);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.promise;
  }

  let entry: EapiDomainCacheEntry;
  const promise = (async (): Promise<EapiMirrorDiscovery> => {
    const endpoint = `${origin}/eapi/info/domains`;
    const lastKnownOrigins = getPersistedEapiMirrorOrigins(origin);
    const refreshRequestId = `mirror-refresh-${++mirrorRefreshSequence}`;
    const startedAt = Date.now();
    try {
      const response = await CapacitorHttp.request({
        url: endpoint,
        method: 'GET',
        headers: { Accept: 'application/json' },
        connectTimeout: 5000,
        readTimeout: 5000,
        responseType: 'text',
      });
      const redirectUrl = resolveSafeEapiRedirect(response, endpoint);
      if (redirectUrl) {
        const redirectedOrigin = new URL(redirectUrl).origin;
        log.info('[ZLibrary] event=mirror_domain_redirect', {
          sourceMirror: origin,
          targetMirror: redirectedOrigin,
          status: response.status,
          durationMs: Date.now() - startedAt,
        });
        const redirectedOrigins = persistEapiMirrorOrigins(origin, [redirectedOrigin]);
        void probeMirrorPool(
          redirectedOrigins,
          new Set([origin]),
          refreshRequestId,
          origin,
          true,
        );
        return {
          origins: redirectedOrigins,
          succeeded: false,
        };
      }
      if (response.status < 200 || response.status >= 300) {
        recordMirrorFailure(
          origin,
          response.status,
          Date.now() - startedAt,
          refreshRequestId,
        );
        log.warn('[ZLibrary] event=mirror_domain_discovery_failed', {
          mirror: origin,
          status: response.status,
          durationMs: Date.now() - startedAt,
        });
        void probeMirrorPool(
          lastKnownOrigins,
          new Set([origin]),
          refreshRequestId,
          origin,
          true,
        );
        return { origins: lastKnownOrigins, succeeded: false };
      }
      const domains = getValidatedEapiDomains(parseJsonResponse(response.data), origin);
      const mergedDomains = cacheEapiMirrorOrigins(origin, domains);
      log.info('[ZLibrary] event=mirror_pool_updated', {
        configuredMirror: origin,
        mirrorCount: mergedDomains.length,
        durationMs: Date.now() - startedAt,
      });
      void probeMirrorPool(
        mergedDomains,
        new Set([origin]),
        refreshRequestId,
        origin,
      );
      return { origins: mergedDomains, succeeded: true };
    } catch (error) {
      recordMirrorFailure(
        origin,
        undefined,
        Date.now() - startedAt,
        refreshRequestId,
      );
      log.warn('[ZLibrary] event=mirror_domain_discovery_failed', {
        mirror: origin,
        durationMs: Date.now() - startedAt,
        error,
      });
      void probeMirrorPool(
        lastKnownOrigins,
        new Set([origin]),
        refreshRequestId,
        origin,
        true,
      );
      return { origins: lastKnownOrigins, succeeded: false };
    }
  })();
  entry = {
    expiresAt: Date.now() + EAPI_DOMAIN_FAILURE_CACHE_TTL_MS,
    promise: promise.then((result) => {
      if (eapiDomainCache.get(origin) === entry) {
        entry.resolved = result;
        entry.expiresAt = Date.now() + (
          result.succeeded ? EAPI_DOMAIN_CACHE_TTL_MS : EAPI_DOMAIN_FAILURE_CACHE_TTL_MS
        );
      }
      return result;
    }),
  };
  eapiDomainCache.set(origin, entry);
  return entry.promise;
}

function buildMirrorUrl(url: string, mirrorOrigin: string): string {
  const requestUrl = new URL(url);
  const mirror = new URL(mirrorOrigin);
  requestUrl.protocol = mirror.protocol;
  requestUrl.host = mirror.host;
  requestUrl.username = '';
  requestUrl.password = '';
  return requestUrl.toString();
}

async function eapiRequest(options: {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  data?: string;
  connectTimeout?: number;
  readTimeout?: number;
  onRetry?: () => void;
  useMirrorPool?: boolean;
}) {
  const poolOrigin = normalizeAndValidateHttpsUrl(new URL(options.url).origin);
  const requestId = `eapi-${++eapiRequestSequence}`;
  if (options.useMirrorPool !== false) {
    const cachedDiscovery = eapiDomainCache.get(poolOrigin);
    if (!cachedDiscovery || cachedDiscovery.expiresAt <= Date.now()) {
      void discoverEapiMirrorOrigins(poolOrigin);
    }
  }
  const candidateOrigins = options.useMirrorPool === false
    ? [poolOrigin]
    : getCachedEapiMirrorOrigins(poolOrigin);
  const initialOrigin = chooseMirrorOrigin(poolOrigin, candidateOrigins) || poolOrigin;
  let retryUrl = buildMirrorUrl(options.url, initialOrigin);
  if (initialOrigin !== poolOrigin) {
    log.info('[ZLibrary] event=mirror_auto_selected', {
      requestId,
      configuredMirror: poolOrigin,
      selectedMirror: initialOrigin,
      candidateCount: candidateOrigins.length,
    });
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const requestUrl = retryUrl;
    const requestOrigin = new URL(requestUrl).origin;
    const attemptStartedAt = Date.now();
    try {
      const response = await CapacitorHttp.request({
        url: requestUrl,
        method: options.method,
        headers: options.headers,
        ...(options.data !== undefined ? { data: options.data } : {}),
        connectTimeout: options.connectTimeout ?? 15000,
        readTimeout: options.readTimeout ?? 25000,
        responseType: 'text',
      });
      const temporaryEapiError = hasTemporaryEapiError(response.data);
      if (
        attempt === 0 &&
        (isRetryableHttpStatus(response.status) || temporaryEapiError)
      ) {
        recordMirrorFailure(
          requestOrigin,
          response.status,
          Date.now() - attemptStartedAt,
          requestId,
          temporaryEapiError,
        );
        options.onRetry?.();
        let candidatePool = candidateOrigins;
        let redirectUrl = resolveSafeEapiRedirect(
          response,
          requestUrl,
          new Set(candidatePool),
          false,
        );
        if (!redirectUrl) {
          const discovered = await discoverEapiMirrorOrigins(poolOrigin);
          candidatePool = discovered.origins;
          redirectUrl = resolveSafeEapiRedirect(
            response,
            requestUrl,
            new Set(candidatePool),
          );
        }
        const redirectOrigin = redirectUrl ? new URL(redirectUrl).origin : null;
        const canUseRedirect = Boolean(
          redirectUrl &&
          (redirectOrigin === requestOrigin || (
            redirectOrigin &&
            getMirrorHealth(redirectOrigin).cooldownUntil <= Date.now()
          )),
        );
        if (!canUseRedirect) {
          await probeMirrorPool(
            candidatePool,
            new Set([requestOrigin]),
            requestId,
            poolOrigin,
          );
        }
        const retryOrigin = canUseRedirect && redirectOrigin
          ? redirectOrigin
          : chooseMirrorOrigin(poolOrigin, candidatePool, new Set([requestOrigin])) ||
            chooseMirrorOrigin(poolOrigin, candidatePool) ||
            requestOrigin;
        retryUrl = canUseRedirect && redirectUrl
          ? redirectUrl
          : buildMirrorUrl(options.url, retryOrigin);
        log.info('[ZLibrary] EAPI gặp lỗi tạm thời; đang thử lại một lần.', {
          event: 'eapi_retry',
          requestId,
          retryCount: 1,
          status: response.status,
          endpoint: new URL(requestUrl).pathname,
          sourceMirror: requestOrigin,
          retryMirror: new URL(retryUrl).origin,
          durationMs: Date.now() - attemptStartedAt,
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      if (
        response.status < 200 ||
        response.status >= 300 ||
        temporaryEapiError
      ) {
        if (isRetryableHttpStatus(response.status) || temporaryEapiError) {
          recordMirrorFailure(
            requestOrigin,
            response.status,
            Date.now() - attemptStartedAt,
            requestId,
            temporaryEapiError,
          );
        } else {
          recordMirrorSuccess(requestOrigin, Date.now() - attemptStartedAt, requestId);
        }
        log.warn('[ZLibrary] event=eapi_response_failed', {
          requestId,
          attempt: attempt + 1,
          status: response.status,
          endpoint: new URL(requestUrl).pathname,
          mirror: requestOrigin,
          durationMs: Date.now() - attemptStartedAt,
        });
      } else {
        recordMirrorSuccess(requestOrigin, Date.now() - attemptStartedAt, requestId);
      }
      return response;
    } catch (error) {
      if (attempt === 0 && isRetryableZLibraryError(error)) {
        recordMirrorFailure(requestOrigin, undefined, Date.now() - attemptStartedAt, requestId);
        options.onRetry?.();
        const discovered = await discoverEapiMirrorOrigins(poolOrigin);
        await probeMirrorPool(
          discovered.origins,
          new Set([requestOrigin]),
          requestId,
          poolOrigin,
        );
        const retryOrigin =
          chooseMirrorOrigin(poolOrigin, discovered.origins, new Set([requestOrigin])) ||
          chooseMirrorOrigin(poolOrigin, discovered.origins) ||
          requestOrigin;
        retryUrl = buildMirrorUrl(options.url, retryOrigin);
        log.info('[ZLibrary] Lỗi kết nối EAPI; đang thử lại một lần.', {
          event: 'eapi_retry',
          requestId,
          retryCount: 1,
          endpoint: new URL(requestUrl).pathname,
          sourceMirror: requestOrigin,
          retryMirror: new URL(retryUrl).origin,
          durationMs: Date.now() - attemptStartedAt,
          error,
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      if (isRetryableZLibraryError(error)) {
        recordMirrorFailure(requestOrigin, undefined, Date.now() - attemptStartedAt, requestId);
      }
      log.error('[ZLibrary] event=eapi_request_failed', {
        requestId,
        attempt: attempt + 1,
        endpoint: new URL(requestUrl).pathname,
        mirror: requestOrigin,
        durationMs: Date.now() - attemptStartedAt,
        error,
      });
      throw error;
    }
  }
  throw new Error('Không thể hoàn tất yêu cầu EAPI sau một lần thử lại.');
}

function checkHttpStatus(status: number, contextLabel: string): void {
  if (status >= 200 && status < 300) return;
  log.warn(`[ZLibrary] ${contextLabel} trả về mã HTTP ${status}`);
  if (status === 401 || status === 403) {
    throw new Error('Phiên đăng nhập Z-Library hết hạn hoặc bị chặn. Vui lòng đăng nhập lại trong Cài đặt.');
  }
  if (status === 429) {
    throw new Error('Đã hết lượt truy cập hoặc tải sách trong ngày. Vui lòng thử lại sau.');
  }
  if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
    throw new Error('Địa chỉ Z-Library đang chuyển hướng hoặc tạm đổi máy chủ. Hãy thử lại hoặc đổi Mirror URL khác trong Cài đặt.');
  }
  if (status === 404) {
    throw new Error('Không tìm thấy sách hoặc dữ liệu này trên Z-Library.');
  }
  if (status >= 500 && status <= 599) {
    throw new Error('Máy chủ Z-Library đang bận hoặc tạm thời gián đoạn. Vui lòng thử lại sau ít phút hoặc đổi Mirror URL khác.');
  }
  throw new Error(`${contextLabel} không thành công. Vui lòng thử lại sau.`);
}

export async function fetchZLibraryDomains(mirrorUrl: string): Promise<string[]> {
  const origin = normalizeAndValidateHttpsUrl(mirrorUrl);
  const response = await eapiRequest({
    url: `${origin}/eapi/info/domains`,
    method: 'GET',
    headers: buildEapiHeaders(),
    connectTimeout: 12000,
    readTimeout: 15000,
    useMirrorPool: false,
  });
  checkHttpStatus(response.status, 'Kiểm tra mirror');
  const payload = parseJsonResponse(response.data);
  const domains = getValidatedEapiDomains(payload, origin);
  cacheEapiMirrorOrigins(origin, domains);
  return domains;
}

export async function loginZLibrary(
  mirrorUrl: string,
  email: string,
  password: string,
): Promise<{ remixUserId: string; remixUserKey: string; email: string; quota: ZLibraryQuota | null }> {
  const origin = normalizeAndValidateHttpsUrl(mirrorUrl);
  const cleanEmail = email.trim();
  if (!cleanEmail || !password) {
    throw new Error('Vui lòng nhập đầy đủ email và mật khẩu Z-Library.');
  }
  const response = await eapiRequest({
    url: `${origin}/eapi/user/login`,
    method: 'POST',
    headers: buildEapiHeaders(undefined, {
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    data: encodeFormBody([
      ['email', cleanEmail],
      ['password', password],
    ]),
  });
  checkHttpStatus(response.status, 'Đăng nhập Z-Library');
  const payload = parseJsonResponse(response.data);
  if (payload.success === 0) {
    const msg = typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : 'Email hoặc mật khẩu Z-Library không đúng.';
    throw new Error(msg);
  }
  const user = isRecord(payload.user) ? payload.user : {};
  const remixUserId = user.id !== undefined && user.id !== null ? String(user.id).trim() : '';
  const remixUserKey = typeof user.remix_userkey === 'string' ? user.remix_userkey.trim() : '';
  if (!remixUserId || !remixUserKey) {
    throw new Error('Đăng nhập không trả về mã phiên hợp lệ (remix_userid/remix_userkey).');
  }
  const quota = extractQuotaFromObject(payload);
  return {
    remixUserId,
    remixUserKey,
    email: typeof user.email === 'string' && user.email.trim() ? user.email.trim() : cleanEmail,
    quota,
  };
}

export async function fetchZLibraryProfile(config: ZLibraryConfig): Promise<ZLibraryQuota> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa đăng nhập hoặc chưa nhập cookie Z-Library.');
  }
  const response = await eapiRequest({
    url: `${origin}/eapi/user/profile`,
    method: 'GET',
    headers: buildEapiHeaders(config),
  });
  checkHttpStatus(response.status, 'Lấy thông tin tài khoản');
  const payload = parseJsonResponse(response.data);
  if (payload.success === 0) {
    const msg = typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : 'Không thể đọc thông tin hạn mức Z-Library.';
    throw new Error(msg);
  }
  const quota = extractQuotaFromObject(payload);
  if (!quota) {
    throw new Error('Không tìm thấy thông tin hạn mức tải trong phản hồi hồ sơ.');
  }
  return quota;
}

export async function testZLibraryConnection(config: ZLibraryConfig): Promise<ZLibraryTestResult> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  const domains = await fetchZLibraryDomains(origin);
  let quota: ZLibraryQuota | null = null;
  let warning: string | undefined;

  if (hasZLibrarySession(config)) {
    try {
      quota = await fetchZLibraryProfile({ ...config, mirrorUrl: origin });
    } catch (error) {
      warning = formatZLibraryError(error);
    }
  }
  return {
    ok: true,
    mirrorUrl: origin,
    domains,
    quota,
    ...(warning ? { warning } : {}),
  };
}

async function executeZLibrarySearchPass(
  config: ZLibraryConfig,
  origin: string,
  query: string,
  page: number,
  limit: number,
  optionsOrLang?: string | {
    language?: string;
    order?: string;
    yearFrom?: number;
    yearTo?: number;
  },
  onRetry?: () => void,
): Promise<ZLibrarySearchResult> {
  const opts = typeof optionsOrLang === 'string'
    ? { language: optionsOrLang }
    : (optionsOrLang || {});
  const formBody = buildZLibrarySearchFormBody(query, {
    page,
    limit,
    language: opts.language,
    order: opts.order,
    yearFrom: opts.yearFrom,
    yearTo: opts.yearTo,
  });

  const response = await eapiRequest({
    url: `${origin}/eapi/book/search`,
    method: 'POST',
    headers: buildEapiHeaders(config, {
      'Content-Type': 'application/x-www-form-urlencoded',
    }),
    data: formBody,
    onRetry,
  });
  checkHttpStatus(response.status, 'Tìm kiếm Z-Library');
  return normalizeZLibrarySearchResponse(response.data, origin, page);
}

export async function searchZLibraryBooks(
  config: ZLibraryConfig,
  query: string,
  page = 1,
  limit = 20,
): Promise<ZLibrarySearchResult> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  const cleanQuery = query.normalize('NFC').trim();
  if (cleanQuery.length < 2) {
    return { items: [], totalCount: 0, page, mirrorUrl: origin };
  }
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const prioritizeVietnamese = config.preferVietnamese !== false;
  if (!prioritizeVietnamese) {
    const result = await executeZLibrarySearchPass(config, origin, cleanQuery, page, limit);
    return {
      ...result,
      items: rankZLibraryResults(result.items, cleanQuery, { prioritizeVietnamese: false }),
    };
  }

  // Two-pass parallel search: prioritize Vietnamese books first, then supplement with all languages
  const [viSettled, allSettled] = await Promise.allSettled([
    executeZLibrarySearchPass(config, origin, cleanQuery, page, limit, 'vietnamese'),
    executeZLibrarySearchPass(config, origin, cleanQuery, page, limit),
  ]);

  if (viSettled.status === 'rejected' && allSettled.status === 'rejected') {
    throw viSettled.reason ?? allSettled.reason;
  }

  const viResult = viSettled.status === 'fulfilled' ? viSettled.value : null;
  const allResult = allSettled.status === 'fulfilled' ? allSettled.value : null;

  if (viSettled.status === 'rejected') {
    log.warn('[ZLibrary] Truy vấn ưu tiên tiếng Việt thất bại, dùng kết quả tổng hợp:', viSettled.reason);
  }
  if (allSettled.status === 'rejected') {
    log.warn('[ZLibrary] Truy vấn ngôn ngữ khác thất bại, giữ kết quả tiếng Việt:', allSettled.reason);
  }

  const vietnameseSourceIds = new Set<string>();
  const mergedItems: ZLibraryBookItem[] = [];
  const seenKeys = new Set<string>();

  for (const item of viResult?.items ?? []) {
    const key = item.externalSourceId.trim().toLowerCase();
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    vietnameseSourceIds.add(key);
    mergedItems.push(item);
  }

  for (const item of allResult?.items ?? []) {
    const key = item.externalSourceId.trim().toLowerCase();
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    mergedItems.push(item);
  }

  const rankedItems = rankZLibraryResults(mergedItems, cleanQuery, {
    prioritizeVietnamese: true,
    vietnameseSourceIds,
  });
  const totalCount = Math.max(
    viResult?.totalCount ?? 0,
    allResult?.totalCount ?? 0,
    rankedItems.length,
  );

  return {
    items: rankedItems,
    totalCount,
    page,
    mirrorUrl: origin,
  };
}

const RECOMMENDATIONS_CACHE_TTL_MS = 15 * 60 * 1000;
const RECOMMENDATION_CACHE_VERSION = 'v3';
const RECOMMENDATION_VI_RATIO = 0.8;
const recommendationsCache = new Map<string, { timestamp: number; result: ZLibrarySearchResult }>();
const mixedRecommendationsCache = new Map<string, { timestamp: number; result: ZLibraryMixedRecommendationsResult }>();
const mixedRecommendationsInFlight = new Map<string, Promise<ZLibraryMixedRecommendationsResult>>();

interface RecommendationTopicSpec {
  criteria: ZLibraryRecommendationCriteria;
  queries: { vi: string[]; other: string[] };
  order: string;
  yearFrom?: number;
}

interface RecommendationBucket {
  criteria: ZLibraryRecommendationCriteria;
  pool: 'vi' | 'other';
  items: ZLibraryBookItem[];
  seen: Set<string>;
  fetched: number;
  filtered: number;
  dropped: Record<string, number>;
  totalCount: number;
  hasMore: boolean;
}

const RECOMMENDATION_TOPICS: readonly RecommendationTopicSpec[] = [
  {
    criteria: 'classic_vn',
    queries: {
      vi: ['văn học kinh điển', 'tác phẩm văn học'],
      other: ['classic literature', 'literary classics'],
    },
    order: 'popular',
  },
  {
    criteria: 'popular',
    queries: {
      vi: ['sách phổ biến', 'sách hay'],
      other: ['popular books', 'best books'],
    },
    order: 'popular',
  },
  {
    criteria: 'downloaded',
    queries: {
      vi: ['sách bán chạy', 'tiểu thuyết'],
      other: ['bestseller books', 'popular novels'],
    },
    order: 'popular',
  },
  {
    criteria: 'trending',
    queries: {
      vi: ['sách xu hướng', 'tiểu thuyết mới'],
      other: ['trending books', 'new popular books'],
    },
    order: 'date',
    yearFrom: new Date().getFullYear() - 3,
  },
];

function incrementDropReason(bucket: RecommendationBucket, reason: string): void {
  bucket.dropped[reason] = (bucket.dropped[reason] || 0) + 1;
}

function createRecommendationBucket(
  criteria: ZLibraryRecommendationCriteria,
  pool: 'vi' | 'other',
): RecommendationBucket {
  return {
    criteria,
    pool,
    items: [],
    seen: new Set<string>(),
    fetched: 0,
    filtered: 0,
    dropped: {},
    totalCount: 0,
    hasMore: false,
  };
}

async function settleWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(tasks.length, Math.max(1, concurrency));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < tasks.length) {
      const taskIndex = nextIndex;
      nextIndex += 1;
      try {
        results[taskIndex] = { status: 'fulfilled', value: await tasks[taskIndex]() };
      } catch (reason) {
        results[taskIndex] = { status: 'rejected', reason };
      }
    }
  }));
  return results;
}

async function fetchRecommendationBucketQuery(
  config: ZLibraryConfig,
  origin: string,
  bucket: RecommendationBucket,
  topic: RecommendationTopicSpec,
  query: string,
  page: number,
  limit: number,
  onRetry: () => void,
): Promise<void> {
  const result = await executeZLibrarySearchPass(
    config,
    origin,
    query,
    page,
    limit,
    {
      language: bucket.pool === 'vi' ? 'vietnamese' : undefined,
      order: topic.order,
      yearFrom: topic.yearFrom,
    },
    onRetry,
  );
  bucket.fetched += result.items.length;
  bucket.totalCount = Math.max(bucket.totalCount, result.totalCount);
  bucket.hasMore ||= result.totalCount > page * limit || result.items.length >= limit;

  for (const item of result.items) {
    const reason = getZLibraryRecommendationDropReason(item, bucket.pool, bucket.criteria);
    if (reason) {
      incrementDropReason(bucket, reason);
      continue;
    }
    bucket.filtered += 1;
    const key = item.externalSourceId.trim().toLowerCase();
    if (bucket.seen.has(key)) {
      incrementDropReason(bucket, 'dedup');
      continue;
    }
    bucket.seen.add(key);
    bucket.items.push({
      ...item,
      recommendationPool: bucket.pool,
      recommendationTopic: bucket.criteria,
    });
  }
}

function seededRandom(seedText: string): () => number {
  let seed = 2166136261;
  for (let index = 0; index < seedText.length; index += 1) {
    seed ^= seedText.charCodeAt(index);
    seed = Math.imul(seed, 16777619);
  }
  return () => {
    seed += 0x6d2b79f5;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function fingerprintStrings(values: readonly string[]): string {
  let hash = 2166136261;
  for (const value of [...values].sort()) {
    for (let index = 0; index < value.length; index += 1) {
      hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
    }
  }
  return `${values.length}-${(hash >>> 0).toString(36)}`;
}

function seededShuffle<T>(items: readonly T[], seedText: string): T[] {
  const shuffled = [...items];
  const random = seededRandom(seedText);
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

function recommendationTopicOrder(page: number): ZLibraryRecommendationCriteria[] {
  const topics = RECOMMENDATION_TOPICS.map((topic) => topic.criteria);
  const offset = Math.floor(seededRandom(`${RECOMMENDATION_SEED}|topic-order|${page}`)() * topics.length);
  return [...topics.slice(offset), ...topics.slice(0, offset)];
}

function allocateRecommendationItems(
  buckets: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>,
  desiredCount: number,
  topicOrder: readonly ZLibraryRecommendationCriteria[],
): ZLibraryBookItem[] {
  const chosenByTopic = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
  const cursors = new Map<ZLibraryRecommendationCriteria, number>();
  const baseQuota = Math.floor(desiredCount / topicOrder.length);
  const remainder = desiredCount % topicOrder.length;
  let chosenCount = 0;

  topicOrder.forEach((topic, index) => {
    const items = buckets.get(topic) || [];
    const quota = baseQuota + (index < remainder ? 1 : 0);
    const chosen = items.slice(0, quota);
    chosenByTopic.set(topic, chosen);
    cursors.set(topic, chosen.length);
    chosenCount += chosen.length;
  });

  while (chosenCount < desiredCount) {
    let addedThisRound = false;
    for (const topic of topicOrder) {
      if (chosenCount >= desiredCount) break;
      const items = buckets.get(topic) || [];
      const cursor = cursors.get(topic) || 0;
      if (cursor >= items.length) continue;
      chosenByTopic.get(topic)?.push(items[cursor]);
      cursors.set(topic, cursor + 1);
      chosenCount += 1;
      addedThisRound = true;
    }
    if (!addedThisRound) break;
  }

  const result: ZLibraryBookItem[] = [];
  const maxTopicLength = Math.max(0, ...Array.from(chosenByTopic.values(), (items) => items.length));
  for (let index = 0; index < maxTopicLength; index += 1) {
    for (const topic of topicOrder) {
      const item = chosenByTopic.get(topic)?.[index];
      if (item) result.push(item);
    }
  }
  return result;
}

export function mixZLibraryRecommendationPools(
  viBuckets: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>,
  otherBuckets: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>,
  limit: number,
  page: number,
): {
  items: ZLibraryBookItem[];
  fallbackUsed: boolean;
  viCount: number;
  otherCount: number;
} {
  const viTarget = Math.round(limit * RECOMMENDATION_VI_RATIO);
  const topicOrder = recommendationTopicOrder(page);
  const selectedVi = allocateRecommendationItems(viBuckets, viTarget, topicOrder);
  const selectedOther = allocateRecommendationItems(
    otherBuckets,
    Math.round(limit * (1 - RECOMMENDATION_VI_RATIO)) + (viTarget - selectedVi.length),
    topicOrder,
  );
  const items: ZLibraryBookItem[] = [];
  let viIndex = 0;
  let otherIndex = 0;
  while (viIndex < selectedVi.length || otherIndex < selectedOther.length) {
    for (let index = 0; index < 4 && viIndex < selectedVi.length; index += 1) {
      items.push(selectedVi[viIndex++]);
    }
    if (otherIndex < selectedOther.length) items.push(selectedOther[otherIndex++]);
  }

  const viCount = items.filter((item) => item.recommendationPool === 'vi').length;
  return {
    items,
    fallbackUsed: selectedVi.length < viTarget,
    viCount,
    otherCount: items.length - viCount,
  };
}

export async function fetchMixedZLibraryRecommendations(
  config: ZLibraryConfig,
  options: {
    page?: number;
    limit?: number;
    forceRefresh?: boolean;
    excludeIds?: readonly string[];
    localEbooks?: readonly EbookRecord[];
    localBooks?: readonly BookRecord[];
  } = {},
): Promise<ZLibraryMixedRecommendationsResult> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const page = Math.max(1, options.page || 1);
  const limit = Math.min(50, Math.max(5, options.limit || 30));
  const bucketLimit = Math.min(40, Math.max(12, Math.ceil(limit / RECOMMENDATION_TOPICS.length) * 2));
  const excludedIds = new Set((options.excludeIds || []).map((id) => id.trim().toLowerCase()).filter(Boolean));
  const localSignatures = [
    ...(options.localEbooks || []).map((ebook) =>
      `ebook:${ebook.id}:${ebook.externalSourceId || ''}:${buildTitleAuthorKey(ebook.title, ebook.author)}`),
    ...(options.localBooks || []).map((book) =>
      `book:${book.id}:${buildTitleAuthorKey(book.title, book.author)}`),
  ];
  const cacheKey = `${origin}|recommendations|${RECOMMENDATION_CACHE_VERSION}|80-20|${RECOMMENDATION_SEED}|${page}|${limit}|${fingerprintStrings(Array.from(excludedIds))}|${fingerprintStrings(localSignatures)}`;
  if (!options.forceRefresh) {
    const cached = mixedRecommendationsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < RECOMMENDATIONS_CACHE_TTL_MS) return cached.result;
    const inFlight = mixedRecommendationsInFlight.get(cacheKey);
    if (inFlight) return inFlight;
  }

  const request = (async (): Promise<ZLibraryMixedRecommendationsResult> => {
    const startedAt = Date.now();
    let retryCount = 0;
    const onRetry = () => {
      retryCount += 1;
    };
    const buckets = new Map<string, RecommendationBucket>();
    for (const topic of RECOMMENDATION_TOPICS) {
      for (const pool of ['vi', 'other'] as const) {
        buckets.set(`${topic.criteria}:${pool}`, createRecommendationBucket(topic.criteria, pool));
      }
    }

    const initialTasks = RECOMMENDATION_TOPICS.flatMap((topic) =>
      (['vi', 'other'] as const).map((pool) => () => {
        const bucket = buckets.get(`${topic.criteria}:${pool}`)!;
        return fetchRecommendationBucketQuery(
          config,
          origin,
          bucket,
          topic,
          topic.queries[pool][0],
          page,
          bucketLimit,
          onRetry,
        );
      }),
    );
    const initialResults = await settleWithConcurrency(initialTasks, 4);
    const firstFailure = initialResults.find((result) => result.status === 'rejected');
    const fulfilledCount = initialResults.filter((result) => result.status === 'fulfilled').length;
    for (let index = 0; index < initialResults.length; index += 1) {
      const result = initialResults[index];
      if (result.status === 'rejected') {
        log.warn('[ZLibraryRecommendations] Bucket truy vấn bị lỗi sau retry.', {
          bucket: `${RECOMMENDATION_TOPICS[Math.floor(index / 2)].criteria}:${index % 2 === 0 ? 'vi' : 'other'}`,
          error: result.reason,
        });
      }
    }
    if (fulfilledCount === 0 && firstFailure?.status === 'rejected') {
      log.error('[ZLibraryRecommendations] Không tải được bucket nào sau retry.', {
        viCount: 0,
        otherCount: 0,
        viRatio: 0,
        sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
        page,
        retryCount,
      });
      throw firstFailure.reason;
    }

    const viTarget = Math.round(limit * RECOMMENDATION_VI_RATIO);
    const perTopicViTarget = Math.ceil(viTarget / RECOMMENDATION_TOPICS.length);
    const fallbackTasks = RECOMMENDATION_TOPICS.flatMap((topic) => {
      const bucket = buckets.get(`${topic.criteria}:vi`)!;
      if (bucket.items.length >= perTopicViTarget) return [];
      return [{
        topic,
        run: () => fetchRecommendationBucketQuery(
          config,
          origin,
          bucket,
          topic,
          topic.queries.vi[1],
          page,
          bucketLimit,
          onRetry,
        ),
      }];
    });
    const fallbackResults = await settleWithConcurrency(
      fallbackTasks.map((task) => task.run),
      2,
    );
    fallbackResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        log.warn('[ZLibraryRecommendations] Truy vấn dự phòng tiếng Việt thất bại sau retry.', {
          bucket: `${fallbackTasks[index].topic.criteria}:vi`,
          error: result.reason,
        });
      }
    });

    const viBuckets = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    const otherBuckets = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    const globalSeen = new Set(excludedIds);
    for (const pool of ['vi', 'other'] as const) {
      const target = pool === 'vi' ? viBuckets : otherBuckets;
      for (const topic of RECOMMENDATION_TOPICS) {
        const bucket = buckets.get(`${topic.criteria}:${pool}`)!;
        const localCompared = dedupeZLibraryResults(
          bucket.items,
          options.localEbooks || [],
          options.localBooks || [],
        );
        const localFiltered = filterZLibraryResultsNotInEbookLibrary(localCompared);
        if (localFiltered.length < localCompared.length) {
          for (let index = localFiltered.length; index < localCompared.length; index += 1) {
            incrementDropReason(bucket, 'dedup');
          }
        }
        const shuffled = seededShuffle(
          localFiltered,
          `${RECOMMENDATION_SEED}|${topic.criteria}|${pool}|${page}`,
        );
        const unique = shuffled.filter((item) => {
          const key = item.externalSourceId.trim().toLowerCase();
          if (!globalSeen.has(key)) {
            globalSeen.add(key);
            return true;
          }
          incrementDropReason(bucket, 'dedup');
          return false;
        });
        target.set(topic.criteria, unique);
      }
    }

    const mixedResult = mixZLibraryRecommendationPools(viBuckets, otherBuckets, limit, page);
    const mixed = mixedResult.items;
    const fallbackUsed = mixedResult.fallbackUsed;

    const bucketStatistics = RECOMMENDATION_TOPICS.flatMap((topic) =>
      (['vi', 'other'] as const).map((pool) => {
        const bucket = buckets.get(`${topic.criteria}:${pool}`)!;
        return {
          bucket: `${topic.criteria}:${pool}`,
          fetched: bucket.fetched,
          filtered: bucket.filtered,
          dropped: bucket.dropped,
        };
      }),
    );
    log.info('[ZLibraryRecommendations] Bucket statistics', {
      event: 'recommendation_bucket_summary',
      sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
      page,
      buckets: bucketStatistics,
    });

    const { viCount, otherCount } = mixedResult;
    const result: ZLibraryMixedRecommendationsResult = {
      items: mixed,
      totalCount: mixed.length,
      page,
      mirrorUrl: origin,
      hasMore: Array.from(buckets.values()).some((bucket) => bucket.hasMore),
      fallbackUsed,
      viCount,
      otherCount,
      viRatio: mixed.length > 0 ? viCount / mixed.length : 0,
      sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
      retryCount,
    };
    log.info('[ZLibraryRecommendations] Rendered page metrics', {
      event: 'recommendation_page_complete',
      viCount,
      otherCount,
      viRatio: result.viRatio,
      sessionId: result.sessionId,
      page,
      retryCount,
      fallbackUsed,
      hasMore: result.hasMore,
      durationMs: Date.now() - startedAt,
    });
    return result;
  })();

  mixedRecommendationsInFlight.set(cacheKey, request);
  try {
    const result = await request;
    mixedRecommendationsCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  } finally {
    mixedRecommendationsInFlight.delete(cacheKey);
  }
}

export function clearZLibraryRecommendationsCache(): void {
  recommendationsCache.clear();
  mixedRecommendationsCache.clear();
}

export async function fetchZLibraryRecommendations(
  config: ZLibraryConfig,
  criteria: ZLibraryRecommendationCriteria,
  options: {
    page?: number;
    limit?: number;
    forceRefresh?: boolean;
    languageMode?: 'vietnamese' | 'all';
    keyword?: string;
  } = {},
): Promise<ZLibrarySearchResult> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const page = Math.max(1, options.page || 1);
  const limit = Math.min(40, Math.max(10, options.limit || 24));
  const languageMode = options.languageMode || 'vietnamese';
  const rawKeyword = (options.keyword || '').normalize('NFC').trim();
  const cacheKey = `${origin}|${criteria}|${page}|${limit}|${languageMode}|${rawKeyword.toLowerCase()}`;
  if (!options.forceRefresh) {
    const cached = recommendationsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < RECOMMENDATIONS_CACHE_TTL_MS) return cached.result;
  }

  const topic = RECOMMENDATION_TOPICS.find((candidate) => candidate.criteria === criteria)!;
  const language = languageMode === 'vietnamese' ? 'vietnamese' : undefined;
  const query = rawKeyword || topic.queries[language ? 'vi' : 'other'][0];
  const result = await executeZLibrarySearchPass(config, origin, query, page, limit, {
    language,
    order: topic.order,
    yearFrom: topic.yearFrom,
  });
  const finalResult: ZLibrarySearchResult = {
    ...result,
    items: languageMode === 'vietnamese'
      ? result.items.filter((item) => !getZLibraryRecommendationDropReason(item, 'vi', criteria))
      : result.items.filter((item) => !getZLibraryRecommendationDropReason(item, 'other', criteria)),
  };
  recommendationsCache.set(cacheKey, { timestamp: Date.now(), result: finalResult });
  return finalResult;
}

export async function fetchZLibraryBookDetail(
  config: ZLibraryConfig,
  item: Pick<ZLibraryBookItem, 'id' | 'hash'>,
): Promise<{
  description?: string;
  publisher?: string;
  year?: string;
  coverUrl?: string;
  language?: string;
}> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    return {};
  }
  try {
    const endpoint = `${origin}/eapi/book/${encodeURIComponent(item.id)}/${encodeURIComponent(item.hash)}`;
    const response = await eapiRequest({
      url: endpoint,
      method: 'GET',
      headers: buildEapiHeaders(config),
      connectTimeout: 8000,
      readTimeout: 12000,
    });
    if (response.status < 200 || response.status >= 300) {
      return {};
    }
    const payload = parseJsonResponse(response.data);
    const bookObj = isRecord(payload.book) ? payload.book : isRecord(payload) ? payload : null;
    if (!bookObj) return {};

    const rawDesc = typeof bookObj.description === 'string' ? bookObj.description.trim() : '';
    const cleanDesc = rawDesc ? rawDesc.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : undefined;
    const publisher = typeof bookObj.publisher === 'string' && bookObj.publisher.trim() ? bookObj.publisher.trim() : undefined;
    const yearValue = bookObj.year !== undefined && bookObj.year !== null ? String(bookObj.year).trim() : '';
    const year = yearValue && yearValue !== '0' ? yearValue : undefined;
    const coverUrl = normalizeCoverUrl(bookObj.cover, origin);
    const language = typeof bookObj.language === 'string' && bookObj.language.trim() ? bookObj.language.trim() : undefined;

    return {
      ...(cleanDesc ? { description: cleanDesc } : {}),
      ...(publisher ? { publisher } : {}),
      ...(year ? { year } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(language ? { language } : {}),
    };
  } catch (err) {
    log.warn('[ZLibrary] Không thể lấy thông tin chi tiết bổ sung của sách:', err);
    return {};
  }
}

export async function resolveZLibraryDownloadUrl(
  config: ZLibraryConfig,
  item: Pick<ZLibraryBookItem, 'id' | 'hash' | 'format' | 'downloadEndpoint'>,
): Promise<string> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const endpoint = `${origin}/eapi/book/${encodeURIComponent(item.id)}/${encodeURIComponent(item.hash)}/file`;
  const response = await eapiRequest({
    url: endpoint,
    method: 'GET',
    headers: buildEapiHeaders(config),
    connectTimeout: 15000,
    readTimeout: 25000,
  });
  checkHttpStatus(response.status, 'Lấy liên kết tải');
  const payload = parseJsonResponse(response.data);
  if (payload.success === 0) {
    const msg = typeof payload.error === 'string' && payload.error.trim()
      ? payload.error.trim()
      : 'Không thể lấy liên kết tải cho sách này.';
    throw new Error(msg);
  }
  const fileObj = isRecord(payload.file) ? payload.file : payload;
  if (fileObj.allowDownload === false) {
    throw new Error('Tài khoản hiện tại không đủ quyền hoặc đã hết lượt tải sách này.');
  }
  const linkCandidate = typeof fileObj.downloadLink === 'string' && fileObj.downloadLink.trim()
    ? fileObj.downloadLink.trim()
    : typeof fileObj.download_link === 'string' && fileObj.download_link.trim()
      ? fileObj.download_link.trim()
      : '';
  if (linkCandidate) {
    return validateDownloadUrl(linkCandidate, origin);
  }
  if (item.downloadEndpoint) {
    return validateDownloadUrl(item.downloadEndpoint, origin);
  }
  throw new Error('Z-Library không trả về liên kết tải hợp lệ cho cuốn sách này.');
}

export async function downloadZLibraryBookToFolder(options: {
  config: ZLibraryConfig;
  item: ZLibraryBookItem;
  folderUri: string;
  onProgress?: (progress: ZLibraryDownloadProgress) => void;
}): Promise<DownloadEbookToFolderResult> {
  const { config, item, folderUri, onProgress } = options;
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    throw new Error('Tính năng tải trực tiếp vào thư mục ebook chỉ khả dụng trên Android APK.');
  }
  if (!folderUri.trim()) {
    throw new Error('Chưa gắn thư mục ebook trên thiết bị. Hãy chọn thư mục trong Cài đặt.');
  }
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const fileName = sanitizeDownloadFileName(item.title, item.author, item.format);
  const requestId = `zlib_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = Date.now();
  let retryCount = 0;
  let progressListener: PluginListenerHandle | null = null;
  let disposed = false;
  try {
    let downloadUrl = await resolveZLibraryDownloadUrl(config, item);
    log.info('[ZLibrary] event=download_start', {
      requestId,
      externalSourceId: item.externalSourceId,
      format: item.format,
      fileName,
      mirror: new URL(downloadUrl).origin,
    });

    if (onProgress) {
      progressListener = await EbookFolderPicker.addListener('ebookDownloadProgress', (event) => {
        if (disposed || event.requestId !== requestId) return;
        onProgress({
          downloadedBytes: event.downloadedBytes,
          totalBytes: event.totalBytes,
          percent: event.percent,
        });
      });
    }

    let result: DownloadEbookToFolderResult | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        result = await EbookFolderPicker.downloadEbookToFolder({
          uri: folderUri,
          downloadUrl,
          fileName,
          expectedFormat: item.format,
          requestId,
          cookieHeader: buildCookieHeader(config),
          headers: {
            'remix-userid': config.remixUserId.trim(),
            'remix-userkey': config.remixUserKey.trim(),
          },
        });
        break;
      } catch (error) {
        if (attempt !== 0 || !isRetryableZLibraryError(error)) throw error;
        retryCount = 1;
        log.info('[ZLibrary] Lỗi tải file tạm thời; đang thử lại một lần.', {
          event: 'download_retry',
          requestId,
          retryCount,
          mirror: new URL(downloadUrl).origin,
          ...getZLibraryErrorLogMetadata(error),
        });
        try {
          const refreshedUrl = await resolveZLibraryDownloadUrl(config, item);
          if (refreshedUrl !== downloadUrl) {
            downloadUrl = refreshedUrl;
            log.info('[ZLibrary] Đã làm mới liên kết tải trước lần retry cuối.', {
              event: 'download_url_refreshed',
              requestId,
              externalSourceId: item.externalSourceId,
              mirror: new URL(downloadUrl).origin,
            });
          }
        } catch (refreshError) {
          log.warn('[ZLibrary] Không làm mới được liên kết tải; sẽ retry URL hiện tại.', {
            event: 'download_url_refresh_failed',
            requestId,
            ...getZLibraryErrorLogMetadata(refreshError),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (!result) throw new Error('Không thể tải tệp Z-Library sau một lần thử lại.');
    log.info('[ZLibrary] event=download_complete', {
      requestId,
      externalSourceId: item.externalSourceId,
      fileName: result.fileName,
      sizeBytes: result.sizeBytes,
      retryCount,
      durationMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    log.error('[ZLibrary] event=download_failed', {
      requestId,
      externalSourceId: item.externalSourceId,
      format: item.format,
      retryCount,
      durationMs: Date.now() - startedAt,
      ...getZLibraryErrorLogMetadata(error),
    });
    throw error;
  } finally {
    disposed = true;
    if (progressListener) {
      progressListener.remove().catch((err) => {
        log.warn('[ZLibrary] Không thể đóng listener tiến trình tải:', err);
      });
    }
  }
}
