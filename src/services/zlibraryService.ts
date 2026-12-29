import { Capacitor, CapacitorHttp, type PluginListenerHandle } from '@capacitor/core';
import { EbookFolderPicker, type DownloadEbookToFolderResult } from '@khosach/ebook-folder-picker';
import type { BookRecord, EbookRecord } from '../types';
import { isTrueDuplicate, normalizeForComparison } from '../utils/fuzzyMatcher';
import { LANGUAGE_DISPLAY_NAMES, normalizeMetadataLanguageCode } from '../utils/languageDetection';
import { log } from '../utils/logger';
import {
  buildZLibraryTasteProfile,
  buildZLibraryTasteSummaryForAi,
  canonicalizeAuthorKey,
  classifyLanguagePoolFromMetadata,
  DEFAULT_ZLIBRARY_LANGUAGE_RATIOS,
  diversifyAndRankRecommendations,
  ZLIBRARY_RECOMMENDATION_MODES,
  recordZLibraryBookClick,
  recordZLibraryDownloadHistory,
  dismissZLibraryBook,
  clearZLibraryDismissedBooks,
  loadZLibraryTasteHistory,
  type ZLibraryAiTasteSummary,
  type ZLibraryLanguagePool,
  type ZLibraryLanguageRatios,
  type ZLibraryRecommendationMode,
  type ZLibrarySeedBook,
  type ZLibraryTasteProfile,
} from './zlibraryTasteProfile';

export {
  ZLIBRARY_RECOMMENDATION_MODES,
  DEFAULT_ZLIBRARY_LANGUAGE_RATIOS,
  recordZLibraryBookClick,
  recordZLibraryDownloadHistory,
  dismissZLibraryBook,
  clearZLibraryDismissedBooks,
  loadZLibraryTasteHistory,
  buildZLibraryTasteProfile,
  buildZLibraryTasteSummaryForAi,
  canonicalizeAuthorKey,
  classifyLanguagePoolFromMetadata,
  type ZLibraryAiTasteSummary,
  type ZLibraryLanguagePool,
  type ZLibraryLanguageRatios,
  type ZLibraryRecommendationMode,
  type ZLibraryTasteProfile,
};

export const ZLIBRARY_CONFIG_STORAGE_KEY = 'khosach_zlibrary_config_v1';
export const ZLIBRARY_CONFIG_CHANGED_EVENT = 'khosach:zlib-config-changed';
export const ZLIBRARY_QUOTA_CHANGED_EVENT = 'khosach:zlib-quota-changed';
export const DEFAULT_ZLIBRARY_MIRROR_URL = 'https://z-lib.sk';

export interface SharedZLibraryAccount {
  id: string;
  remixUserId: string;
  remixUserKey: string;
  email: string;
}

export interface ZLibraryAccount extends SharedZLibraryAccount {
  quotaUsed?: number | null;
  quotaLimit?: number | null;
  quotaRemaining?: number | null;
  quotaCheckedAt?: number;
  quotaExhaustedDate?: string;
}

export interface SharedZLibraryConfig {
  enabled: boolean;
  mirrorUrl: string;
  remixUserId: string;
  remixUserKey: string;
  email: string;
  preferVietnamese?: boolean;
  updatedAt?: number;
  accounts?: SharedZLibraryAccount[];
}

export interface ZLibraryConfig extends Omit<SharedZLibraryConfig, 'accounts'> {
  quotaUsed?: number | null;
  quotaLimit?: number | null;
  quotaRemaining?: number | null;
  quotaCheckedAt?: number;
  accounts?: ZLibraryAccount[];
}

export interface ZLibraryDownloadResult extends DownloadEbookToFolderResult {
  usedAccountId?: string;
  usedAccountEmail?: string;
  switchedAccount?: boolean;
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

export interface ZLibraryFormatOption {
  id: string;
  hash: string;
  externalSourceId: string;
  format: 'epub' | 'pdf';
  fileSizeBytes?: number;
  fileSizeLabel?: string;
  year?: string;
  publisher?: string;
  language?: string;
  downloadEndpoint?: string;
}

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
  formatOptions?: ZLibraryFormatOption[];
  recommendationTopic?: ZLibraryRecommendationCriteria;
  recommendationPool?: ZLibraryLanguagePool | 'other';
  recommendationTags?: string[];
  recommendationSource?: 'history' | 'author' | 'genre' | 'discover' | 'ai';
  recommendationReason?: string;
  recommendationScore?: number;
  recommendationSeedTitle?: string;
  alreadyInLibrary?: boolean;
  matchedLocalBookId?: string;
  matchedLocalKind?: 'ebook' | 'paper';
  matchedPaperBookId?: string;
}

export interface ZLibrarySearchResult {
  items: ZLibraryBookItem[];
  totalCount: number;
  page: number;
  mirrorUrl: string;
  rawCount?: number;
}

export interface ZLibraryMixedRecommendationsResult extends ZLibrarySearchResult {
  hasMore: boolean;
  fallbackUsed: boolean;
  viCount: number;
  otherCount: number;
  enCount?: number;
  otherLangCount?: number;
  viRatio: number;
  languageRatios?: ZLibraryLanguageRatios;
  sessionId: string;
  retryCount: number;
  mode?: ZLibraryRecommendationMode;
  tasteSummary?: string[];
  historyCount?: number;
  usedPersonalization?: boolean;
}

let recommendationSessionState = createRecommendationSessionSeed();
export let ZLIBRARY_RECOMMENDATION_SESSION_ID = recommendationSessionState.sessionId;
let recommendationSeed = recommendationSessionState.seed;

export function rotateZLibraryRecommendationSeed(): string {
  recommendationSessionState = createRecommendationSessionSeed();
  ZLIBRARY_RECOMMENDATION_SESSION_ID = recommendationSessionState.sessionId;
  recommendationSeed = recommendationSessionState.seed;
  clearZLibraryRecommendationsCache();
  return recommendationSeed;
}

export interface ZLibraryDownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  saving?: boolean;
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

function getLocalDateKey(timestamp = Date.now()): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toPositiveNumberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizeSharedAccountsList(
  rawAccounts: unknown,
  fallbackPrimary?: Pick<SharedZLibraryConfig, 'remixUserId' | 'remixUserKey' | 'email'>,
): SharedZLibraryAccount[] {
  const seen = new Set<string>();
  const normalized: SharedZLibraryAccount[] = [];
  const pushAccount = (entry: unknown) => {
    if (!isRecord(entry)) return;
    const remixUserId = typeof entry.remixUserId === 'string' ? entry.remixUserId.trim() : '';
    const remixUserKey = typeof entry.remixUserKey === 'string' ? entry.remixUserKey.trim() : '';
    if (!remixUserId || !remixUserKey || seen.has(remixUserId)) return;
    seen.add(remixUserId);
    normalized.push({
      id: remixUserId,
      remixUserId,
      remixUserKey,
      email: typeof entry.email === 'string' ? entry.email.trim() : '',
    });
  };
  if (Array.isArray(rawAccounts)) {
    for (const item of rawAccounts) pushAccount(item);
  }
  if (fallbackPrimary) {
    pushAccount(fallbackPrimary);
  }
  return normalized;
}

function normalizeAccountsList(
  rawAccounts: unknown,
  fallbackPrimary?: Pick<
    ZLibraryConfig,
    'remixUserId' | 'remixUserKey' | 'email' | 'quotaUsed' | 'quotaLimit' | 'quotaRemaining' | 'quotaCheckedAt'
  >,
): ZLibraryAccount[] {
  const seen = new Set<string>();
  const normalized: ZLibraryAccount[] = [];
  const pushAccount = (entry: unknown) => {
    if (!isRecord(entry)) return;
    const remixUserId = typeof entry.remixUserId === 'string' ? entry.remixUserId.trim() : '';
    const remixUserKey = typeof entry.remixUserKey === 'string' ? entry.remixUserKey.trim() : '';
    if (!remixUserId || !remixUserKey || seen.has(remixUserId)) return;
    seen.add(remixUserId);
    const exhaustedDate = typeof entry.quotaExhaustedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.quotaExhaustedDate.trim())
      ? entry.quotaExhaustedDate.trim()
      : undefined;
    normalized.push({
      id: remixUserId,
      remixUserId,
      remixUserKey,
      email: typeof entry.email === 'string' ? entry.email.trim() : '',
      quotaUsed: toFiniteNumberOrNull(entry.quotaUsed),
      quotaLimit: toFiniteNumberOrNull(entry.quotaLimit),
      quotaRemaining: toFiniteNumberOrNull(entry.quotaRemaining),
      quotaCheckedAt: toPositiveNumberOrUndefined(entry.quotaCheckedAt),
      ...(exhaustedDate ? { quotaExhaustedDate: exhaustedDate } : {}),
    });
  };
  if (Array.isArray(rawAccounts)) {
    for (const item of rawAccounts) pushAccount(item);
  }
  if (fallbackPrimary) {
    pushAccount(fallbackPrimary);
  }
  return normalized;
}

export function isZLibraryAccountExhaustedToday(
  account: Pick<ZLibraryAccount, 'quotaRemaining' | 'quotaExhaustedDate' | 'quotaCheckedAt'>,
  todayKey = getLocalDateKey(),
): boolean {
  if (account.quotaExhaustedDate === todayKey) return true;
  if (
    typeof account.quotaRemaining === 'number' &&
    account.quotaRemaining <= 0 &&
    typeof account.quotaCheckedAt === 'number' &&
    account.quotaCheckedAt > 0 &&
    getLocalDateKey(account.quotaCheckedAt) === todayKey
  ) {
    return true;
  }
  return false;
}

export function getZLibraryAccounts(config: ZLibraryConfig): ZLibraryAccount[] {
  const accounts = normalizeAccountsList(config.accounts, config);
  const activeId = (config.remixUserId || '').trim();
  if (!activeId) return accounts;
  return accounts.map((acc) => {
    if (acc.remixUserId !== activeId) return acc;
    return {
      ...acc,
      remixUserKey: config.remixUserKey.trim() || acc.remixUserKey,
      email: config.email.trim() || acc.email,
      quotaUsed: config.quotaUsed !== undefined ? toFiniteNumberOrNull(config.quotaUsed) : acc.quotaUsed,
      quotaLimit: config.quotaLimit !== undefined ? toFiniteNumberOrNull(config.quotaLimit) : acc.quotaLimit,
      quotaRemaining: config.quotaRemaining !== undefined ? toFiniteNumberOrNull(config.quotaRemaining) : acc.quotaRemaining,
      quotaCheckedAt: config.quotaCheckedAt !== undefined ? toPositiveNumberOrUndefined(config.quotaCheckedAt) : acc.quotaCheckedAt,
    };
  });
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
    'preferVietnamese' in raw ||
    'accounts' in raw;
  if (!hasAnyField) return null;
  const primary = {
    remixUserId: typeof raw.remixUserId === 'string' ? raw.remixUserId.trim() : '',
    remixUserKey: typeof raw.remixUserKey === 'string' ? raw.remixUserKey.trim() : '',
    email: typeof raw.email === 'string' ? raw.email.trim() : '',
  };
  const accounts = normalizeSharedAccountsList(raw.accounts, primary);
  const effectivePrimary =
    primary.remixUserId && primary.remixUserKey
      ? primary
      : accounts[0] || primary;
  return {
    enabled: raw.enabled === true,
    mirrorUrl: typeof raw.mirrorUrl === 'string' && raw.mirrorUrl.trim()
      ? raw.mirrorUrl.trim()
      : DEFAULT_ZLIBRARY_MIRROR_URL,
    remixUserId: effectivePrimary.remixUserId,
    remixUserKey: effectivePrimary.remixUserKey,
    email: effectivePrimary.email,
    preferVietnamese: raw.preferVietnamese !== false,
    updatedAt: toPositiveNumberOrUndefined(raw.updatedAt) ?? 0,
    ...(accounts.length > 1 ? { accounts } : {}),
  };
}

export function toSharedZLibraryConfig(config: SharedZLibraryConfig | ZLibraryConfig): SharedZLibraryConfig {
  const primary = {
    remixUserId: (config.remixUserId || '').trim(),
    remixUserKey: (config.remixUserKey || '').trim(),
    email: (config.email || '').trim(),
  };
  const accounts = normalizeSharedAccountsList(config.accounts, primary);
  const effectivePrimary =
    primary.remixUserId && primary.remixUserKey
      ? primary
      : accounts[0] || primary;
  return {
    enabled: config.enabled === true,
    mirrorUrl: (config.mirrorUrl || DEFAULT_ZLIBRARY_MIRROR_URL).trim(),
    remixUserId: effectivePrimary.remixUserId,
    remixUserKey: effectivePrimary.remixUserKey,
    email: effectivePrimary.email,
    preferVietnamese: config.preferVietnamese !== false,
    updatedAt: toPositiveNumberOrUndefined(config.updatedAt) ?? 0,
    ...(accounts.length > 1 ? { accounts } : {}),
  };
}

function notifyConfigChanged(): void {
  clearZLibraryRecommendationsCache();
  clearZLibraryHistoryCache();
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
    const primary = {
      remixUserId: typeof parsed.remixUserId === 'string' ? parsed.remixUserId.trim() : '',
      remixUserKey: typeof parsed.remixUserKey === 'string' ? parsed.remixUserKey.trim() : '',
      email: typeof parsed.email === 'string' ? parsed.email.trim() : '',
      quotaUsed: toFiniteNumberOrNull(parsed.quotaUsed),
      quotaLimit: toFiniteNumberOrNull(parsed.quotaLimit),
      quotaRemaining: toFiniteNumberOrNull(parsed.quotaRemaining),
      quotaCheckedAt: toPositiveNumberOrUndefined(parsed.quotaCheckedAt),
    };
    const accounts = normalizeAccountsList(parsed.accounts, primary);
    const activeAccount =
      (primary.remixUserId ? accounts.find((acc) => acc.remixUserId === primary.remixUserId) : undefined) ||
      accounts[0];
    return {
      enabled: parsed.enabled === true,
      mirrorUrl: typeof parsed.mirrorUrl === 'string' && parsed.mirrorUrl.trim()
        ? parsed.mirrorUrl.trim()
        : DEFAULT_ZLIBRARY_MIRROR_URL,
      remixUserId: activeAccount?.remixUserId ?? primary.remixUserId,
      remixUserKey: activeAccount?.remixUserKey ?? primary.remixUserKey,
      email: activeAccount?.email ?? primary.email,
      preferVietnamese: parsed.preferVietnamese !== false,
      updatedAt: toPositiveNumberOrUndefined(parsed.updatedAt) ?? 0,
      quotaUsed: activeAccount ? activeAccount.quotaUsed ?? null : primary.quotaUsed,
      quotaLimit: activeAccount ? activeAccount.quotaLimit ?? null : primary.quotaLimit,
      quotaRemaining: activeAccount ? activeAccount.quotaRemaining ?? null : primary.quotaRemaining,
      quotaCheckedAt: activeAccount ? activeAccount.quotaCheckedAt : primary.quotaCheckedAt,
      ...(accounts.length > 0 ? { accounts } : {}),
    };
  } catch (error) {
    log.warn('[ZLibrary] Không thể đọc cấu hình cục bộ:', error);
    return defaults;
  }
}

export function saveZLibraryConfig(
  config: ZLibraryConfig,
  options: { notify?: boolean } = {},
): ZLibraryConfig {
  const primary = {
    remixUserId: (config.remixUserId || '').trim(),
    remixUserKey: (config.remixUserKey || '').trim(),
    email: (config.email || '').trim(),
    quotaUsed: toFiniteNumberOrNull(config.quotaUsed),
    quotaLimit: toFiniteNumberOrNull(config.quotaLimit),
    quotaRemaining: toFiniteNumberOrNull(config.quotaRemaining),
    quotaCheckedAt: toPositiveNumberOrUndefined(config.quotaCheckedAt),
  };
  const accounts = config.accounts !== undefined
    ? normalizeAccountsList(config.accounts, primary).map((acc) => {
        if (primary.remixUserId && acc.remixUserId === primary.remixUserId) {
          return {
            ...acc,
            remixUserKey: primary.remixUserKey || acc.remixUserKey,
            email: primary.email || acc.email,
            quotaUsed: primary.quotaUsed,
            quotaLimit: primary.quotaLimit,
            quotaRemaining: primary.quotaRemaining,
            quotaCheckedAt: primary.quotaCheckedAt,
          };
        }
        return acc;
      })
    : normalizeAccountsList(undefined, primary);
  const activeAccount =
    (primary.remixUserId ? accounts.find((acc) => acc.remixUserId === primary.remixUserId) : undefined) ||
    accounts[0];
  const safeConfig: ZLibraryConfig = {
    enabled: config.enabled === true,
    mirrorUrl: (config.mirrorUrl || DEFAULT_ZLIBRARY_MIRROR_URL).trim(),
    remixUserId: activeAccount?.remixUserId ?? '',
    remixUserKey: activeAccount?.remixUserKey ?? '',
    email: activeAccount?.email ?? '',
    preferVietnamese: config.preferVietnamese !== false,
    updatedAt: toPositiveNumberOrUndefined(config.updatedAt) ?? 0,
    quotaUsed: activeAccount ? activeAccount.quotaUsed ?? null : null,
    quotaLimit: activeAccount ? activeAccount.quotaLimit ?? null : null,
    quotaRemaining: activeAccount ? activeAccount.quotaRemaining ?? null : null,
    quotaCheckedAt: activeAccount ? activeAccount.quotaCheckedAt : undefined,
    ...(accounts.length > 0 ? { accounts } : {}),
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ZLIBRARY_CONFIG_STORAGE_KEY, JSON.stringify(safeConfig));
    }
  } catch (error) {
    log.warn('[ZLibrary] Không thể lưu cấu hình cục bộ:', error);
  }
  if (options.notify !== false) {
    notifyConfigChanged();
  }
  return safeConfig;
}

export function upsertZLibraryAccount(
  config: ZLibraryConfig,
  account: {
    remixUserId: string;
    remixUserKey: string;
    email?: string;
    quota?: ZLibraryQuota | null;
  },
  options: { setActive?: boolean } = {},
): ZLibraryConfig {
  const remixUserId = account.remixUserId.trim();
  const remixUserKey = account.remixUserKey.trim();
  if (!remixUserId || !remixUserKey) return config;
  const existingAccounts = getZLibraryAccounts(config);
  const existing = existingAccounts.find((item) => item.remixUserId === remixUserId);
  const quota = account.quota;
  const todayKey = getLocalDateKey();
  const nextAccount: ZLibraryAccount = {
    id: remixUserId,
    remixUserId,
    remixUserKey,
    email: (account.email ?? existing?.email ?? '').trim(),
    quotaUsed: quota ? quota.used : existing?.quotaUsed ?? null,
    quotaLimit: quota ? quota.limit : existing?.quotaLimit ?? null,
    quotaRemaining: quota ? quota.remaining : existing?.quotaRemaining ?? null,
    quotaCheckedAt: quota ? quota.checkedAt : existing?.quotaCheckedAt,
    ...(quota && typeof quota.remaining === 'number' && quota.remaining <= 0
      ? { quotaExhaustedDate: getLocalDateKey(quota.checkedAt || Date.now()) }
      : quota && typeof quota.remaining === 'number' && quota.remaining > 0
        ? {}
        : existing?.quotaExhaustedDate === todayKey
          ? { quotaExhaustedDate: existing.quotaExhaustedDate }
          : {}),
  };
  const nextAccounts = existing
    ? existingAccounts.map((item) => (item.remixUserId === remixUserId ? nextAccount : item))
    : [...existingAccounts, nextAccount];
  const shouldActivate = options.setActive !== false || !hasZLibrarySession(config);
  const active = shouldActivate
    ? nextAccount
    : nextAccounts.find((item) => item.remixUserId === config.remixUserId) || nextAccount;
  return {
    ...config,
    enabled: true,
    remixUserId: active.remixUserId,
    remixUserKey: active.remixUserKey,
    email: active.email,
    quotaUsed: active.quotaUsed ?? null,
    quotaLimit: active.quotaLimit ?? null,
    quotaRemaining: active.quotaRemaining ?? null,
    quotaCheckedAt: active.quotaCheckedAt,
    accounts: nextAccounts,
  };
}

export function setActiveZLibraryAccount(
  config: ZLibraryConfig,
  accountId: string,
): ZLibraryConfig {
  const targetId = accountId.trim();
  const accounts = getZLibraryAccounts(config);
  const target = accounts.find((item) => item.remixUserId === targetId || item.id === targetId);
  if (!target) return config;
  return {
    ...config,
    remixUserId: target.remixUserId,
    remixUserKey: target.remixUserKey,
    email: target.email,
    quotaUsed: target.quotaUsed ?? null,
    quotaLimit: target.quotaLimit ?? null,
    quotaRemaining: target.quotaRemaining ?? null,
    quotaCheckedAt: target.quotaCheckedAt,
    accounts,
  };
}

export function removeZLibraryAccount(
  config: ZLibraryConfig,
  accountId: string,
): ZLibraryConfig {
  const targetId = accountId.trim();
  const nextAccounts = getZLibraryAccounts(config).filter(
    (item) => item.remixUserId !== targetId && item.id !== targetId,
  );
  if (nextAccounts.length === 0) {
    return {
      ...config,
      remixUserId: '',
      remixUserKey: '',
      email: '',
      quotaUsed: null,
      quotaLimit: null,
      quotaRemaining: null,
      quotaCheckedAt: undefined,
      accounts: [],
    };
  }
  const activeStillExists = nextAccounts.find((item) => item.remixUserId === config.remixUserId);
  const nextActive = activeStillExists || nextAccounts[0];
  return {
    ...config,
    remixUserId: nextActive.remixUserId,
    remixUserKey: nextActive.remixUserKey,
    email: nextActive.email,
    quotaUsed: nextActive.quotaUsed ?? null,
    quotaLimit: nextActive.quotaLimit ?? null,
    quotaRemaining: nextActive.quotaRemaining ?? null,
    quotaCheckedAt: nextActive.quotaCheckedAt,
    accounts: nextAccounts,
  };
}

export function applyQuotaToZLibraryAccount(
  config: ZLibraryConfig,
  accountId: string,
  quota: ZLibraryQuota,
): ZLibraryConfig {
  const targetId = accountId.trim();
  const accounts = getZLibraryAccounts(config);
  const nextExhaustedDate =
    typeof quota.remaining === 'number' && quota.remaining <= 0
      ? getLocalDateKey(quota.checkedAt || Date.now())
      : undefined;
  const nextAccounts = accounts.map((item) => {
    if (item.remixUserId !== targetId && item.id !== targetId) return item;
    const updated: ZLibraryAccount = {
      ...item,
      quotaUsed: quota.used,
      quotaLimit: quota.limit,
      quotaRemaining: quota.remaining,
      quotaCheckedAt: quota.checkedAt,
    };
    if (nextExhaustedDate) {
      updated.quotaExhaustedDate = nextExhaustedDate;
    } else {
      delete updated.quotaExhaustedDate;
    }
    return updated;
  });
  const isActive = !targetId || config.remixUserId === targetId;
  return {
    ...config,
    ...(isActive
      ? {
          quotaUsed: quota.used,
          quotaLimit: quota.limit,
          quotaRemaining: quota.remaining,
          quotaCheckedAt: quota.checkedAt,
        }
      : {}),
    accounts: nextAccounts,
  };
}

export function updateZLibraryAccountQuota(
  accountId: string,
  quota: ZLibraryQuota,
): ZLibraryConfig {
  const latest = loadZLibraryConfig();
  const saved = saveZLibraryConfig(
    applyQuotaToZLibraryAccount(latest, accountId, quota),
    { notify: false },
  );
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(ZLIBRARY_QUOTA_CHANGED_EVENT));
  }
  return saved;
}

export function buildSyncedZLibraryQuotaState(
  config: ZLibraryConfig = loadZLibraryConfig(),
  todayKey = getLocalDateKey(),
): import('../types').SyncedZLibraryQuotaState {
  const accounts = getZLibraryAccounts(config);
  const byAccount: Record<string, import('../types').SyncedZLibraryQuotaEntry> = {};
  let maxUpdatedAt = 0;

  for (const acc of accounts) {
    const accountKey = (acc.remixUserId || acc.id || '').trim();
    if (!accountKey || accountKey.includes('@')) continue;
    const exhaustedToday = isZLibraryAccountExhaustedToday(acc, todayKey);
    const checkedToday =
      typeof acc.quotaCheckedAt === 'number' &&
      acc.quotaCheckedAt > 0 &&
      getLocalDateKey(acc.quotaCheckedAt) === todayKey;
    if (!checkedToday && !exhaustedToday) continue;

    const downloadsLimit =
      typeof acc.quotaLimit === 'number' && Number.isFinite(acc.quotaLimit) && acc.quotaLimit >= 0
        ? Math.round(acc.quotaLimit)
        : 0;
    const downloadsUsed =
      typeof acc.quotaUsed === 'number' && Number.isFinite(acc.quotaUsed) && acc.quotaUsed >= 0
        ? Math.round(acc.quotaUsed)
        : exhaustedToday && downloadsLimit > 0
          ? downloadsLimit
          : 0;
    const updatedAt = Math.max(0, Math.round(acc.quotaCheckedAt || Date.now()));
    byAccount[accountKey] = {
      downloadsUsed,
      downloadsLimit,
      exhausted: exhaustedToday,
      updatedAt,
    };
    if (updatedAt > maxUpdatedAt) maxUpdatedAt = updatedAt;
  }

  return {
    date: todayKey,
    byAccount,
    updatedAt: maxUpdatedAt || 0,
  };
}

export function applySyncedZLibraryQuota(
  quotaState: import('../types').SyncedZLibraryQuotaState,
  todayKey = getLocalDateKey(),
): boolean {
  if (!quotaState || quotaState.date !== todayKey || !quotaState.byAccount) {
    return false;
  }
  const latest = loadZLibraryConfig();
  const accounts = getZLibraryAccounts(latest);
  if (accounts.length === 0) return false;

  let changed = false;
  const nextAccounts = accounts.map((acc) => {
    const remote = quotaState.byAccount[acc.remixUserId] || quotaState.byAccount[acc.id];
    if (!remote) return acc;

    const localCheckedToday =
      typeof acc.quotaCheckedAt === 'number' &&
      acc.quotaCheckedAt > 0 &&
      getLocalDateKey(acc.quotaCheckedAt) === todayKey;
    const localUsed = localCheckedToday && typeof acc.quotaUsed === 'number' ? acc.quotaUsed : 0;
    const localExhausted = isZLibraryAccountExhaustedToday(acc, todayKey);
    const localUpdatedAt = localCheckedToday ? acc.quotaCheckedAt || 0 : 0;

    const shouldApply =
      remote.downloadsUsed > localUsed ||
      (remote.exhausted && !localExhausted) ||
      (remote.updatedAt > localUpdatedAt &&
        (remote.downloadsUsed !== localUsed ||
          remote.downloadsLimit !== (acc.quotaLimit ?? 0) ||
          remote.exhausted !== localExhausted));

    if (!shouldApply) return acc;
    changed = true;

    const nextLimit = remote.downloadsLimit > 0 ? remote.downloadsLimit : (acc.quotaLimit ?? null);
    const nextUsed = Math.max(localUsed, remote.downloadsUsed);
    const nextExhausted = localExhausted || remote.exhausted;
    const nextRemaining =
      nextExhausted
        ? 0
        : nextLimit !== null
          ? Math.max(0, nextLimit - nextUsed)
          : acc.quotaRemaining ?? null;

    const updated: ZLibraryAccount = {
      ...acc,
      quotaUsed: nextUsed,
      quotaLimit: nextLimit,
      quotaRemaining: nextRemaining,
      quotaCheckedAt: Math.max(localUpdatedAt, remote.updatedAt),
    };
    if (nextExhausted) {
      updated.quotaExhaustedDate = todayKey;
    } else {
      delete updated.quotaExhaustedDate;
    }
    return updated;
  });

  if (!changed) return false;

  const active = nextAccounts.find((acc) => acc.remixUserId === latest.remixUserId) || nextAccounts[0];
  saveZLibraryConfig(
    {
      ...latest,
      quotaUsed: active?.quotaUsed ?? null,
      quotaLimit: active?.quotaLimit ?? null,
      quotaRemaining: active?.quotaRemaining ?? null,
      quotaCheckedAt: active?.quotaCheckedAt,
      accounts: nextAccounts,
    },
    { notify: false },
  );
  return true;
}

export function markZLibraryAccountExhausted(
  config: ZLibraryConfig,
  accountId: string,
  now = Date.now(),
): ZLibraryConfig {
  const targetId = accountId.trim();
  const todayKey = getLocalDateKey(now);
  const accounts = getZLibraryAccounts(config).map((item) => {
    if (item.remixUserId !== targetId && item.id !== targetId) return item;
    return {
      ...item,
      quotaRemaining: 0,
      quotaCheckedAt: now,
      quotaExhaustedDate: todayKey,
      ...(typeof item.quotaLimit === 'number' ? { quotaUsed: item.quotaLimit } : {}),
    };
  });
  const isActive = config.remixUserId === targetId;
  return {
    ...config,
    ...(isActive
      ? {
          quotaRemaining: 0,
          quotaCheckedAt: now,
          ...(typeof config.quotaLimit === 'number' ? { quotaUsed: config.quotaLimit } : {}),
        }
      : {}),
    accounts,
  };
}

export function isConfirmedZLibraryAccountQuotaError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error || '');
  const lower = raw.toLowerCase();
  return (
    lower.includes('daily limit') ||
    lower.includes('limit reached') ||
    lower.includes('download limit') ||
    lower.includes('maximum number of downloads') ||
    lower.includes('hết lượt tải') ||
    lower.includes('không đủ quyền hoặc đã hết lượt tải')
  );
}

export function isZLibraryQuotaError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error || '');
  const lower = raw.toLowerCase();
  return (
    isConfirmedZLibraryAccountQuotaError(error) ||
    lower.includes('429') ||
    lower.includes('quota') ||
    lower.includes('hết lượt truy cập')
  );
}

export function getZLibraryDownloadCandidates(
  config: ZLibraryConfig,
  todayKey = getLocalDateKey(),
): ZLibraryAccount[] {
  const accounts = getZLibraryAccounts(config);
  if (accounts.length <= 1) return accounts;
  const activeId = config.remixUserId.trim();
  const ordered = [
    ...accounts.filter((acc) => acc.remixUserId === activeId),
    ...accounts.filter((acc) => acc.remixUserId !== activeId),
  ];
  const available = ordered.filter((acc) => !isZLibraryAccountExhaustedToday(acc, todayKey));
  const exhausted = ordered.filter((acc) => isZLibraryAccountExhaustedToday(acc, todayKey));
  return available.length > 0 ? [...available, ...exhausted] : ordered;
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
  pool: ZLibraryLanguagePool | 'other',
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

  if (pool === 'en') {
    if (CJK_SCRIPT_REGEX.test(`${title} ${author}`)) return 'cjk_script';
    if (languageCode && languageCode !== 'en') return 'lang_mismatch';
    return undefined;
  }

  if (pool === 'other_lang') {
    if (languageCode === 'en') return 'lang_mismatch';
    if (!languageCode) {
      const hasForeignScriptOrAccents =
        CJK_SCRIPT_REGEX.test(`${title} ${author}`) ||
        /[\u0400-\u04FF\u0600-\u06FF\u0E00-\u0E7F]|[^\x00-\x7F]/.test(title);
      if (!hasForeignScriptOrAccents) return 'lang_mismatch';
    }
    return undefined;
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

function normalizeEditionText(raw?: string): string {
  if (!raw) return '';
  const stripped = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .normalize('NFC');
  return normalizeForComparison(stripped);
}

function extractPrimaryAuthorNormalized(author?: string): string {
  if (!author) return '';
  const firstPart = author.split(/[,;&/|•]|(?:\s[-–—]\s)/)[0] || '';
  const cleaned = firstPart
    .replace(/\b(?:dịch giả|dich gia|người dịch|nguoi dich|biên dịch|bien dich|translator|translated by|ed\.?|editor)\b.*$/i, '')
    .trim();
  return normalizeEditionText(cleaned || author);
}

function stripTrailingEditionTags(title?: string): string {
  if (!title) return '';
  return title
    .replace(/\s*[-–—:]\s*(?:tiểu thuyết|tieu thuyet|truyện dài|truyen dai|truyện ngắn|truyen ngan|tản văn|tan van|hồi ký|hoi ky|bút ký|but ky|tự truyện|tu truyen|tiểu luận|tieu luan)\s*$/i, '')
    .replace(/\s*\(\s*(?:tái bản|tai ban|bản dịch|ban dich|in lần|in lan|bìa mềm|bia mem|bìa cứng|bia cung|ebook|prc|epub|pdf|scan|full|mới|moi)[^)]*\)\s*$/i, '')
    .trim();
}

export function buildZLibraryEditionKeys(item: {
  title?: string;
  author?: string;
  format?: string;
  fileSizeBytes?: number;
  year?: string;
}): string[] {
  const normTitle = normalizeEditionText(item.title);
  if (!normTitle) return [];

  const keys = new Set<string>();
  const normAuthor = normalizeEditionText(item.author);
  const primaryAuthor = extractPrimaryAuthorNormalized(item.author);
  const hasKnownFullAuthor = Boolean(normAuthor && !isUnknownAuthor(normAuthor));
  const hasKnownPrimaryAuthor = Boolean(primaryAuthor && !isUnknownAuthor(primaryAuthor));

  if (hasKnownFullAuthor) {
    keys.add(`ta:${normTitle}||${normAuthor}`);
  } else {
    keys.add(`t0:${normTitle}`);
  }

  if (hasKnownPrimaryAuthor && primaryAuthor !== normAuthor) {
    keys.add(`ta:${normTitle}||${primaryAuthor}`);
  }

  const strippedTitle = normalizeEditionText(stripTrailingEditionTags(item.title));
  if (strippedTitle && strippedTitle !== normTitle && hasKnownPrimaryAuthor) {
    keys.add(`ta:${strippedTitle}||${primaryAuthor}`);
  }

  const sizeBytes = Number(item.fileSizeBytes || 0);
  if (Number.isFinite(sizeBytes) && sizeBytes > 0 && normTitle.length >= 6) {
    const fmt = (item.format || '').trim().toLowerCase();
    keys.add(`sf:${normTitle}||${fmt}||${Math.round(sizeBytes)}`);
  }

  return Array.from(keys);
}

function buildTitleAuthorKey(title: string, author: string): string {
  const normTitle = normalizeEditionText(title || '');
  const normAuthor = normalizeEditionText(author || '');
  if (!normTitle) return '';
  return `${normTitle}||${normAuthor}`;
}

function isUnknownAuthor(author?: string): boolean {
  const norm = normalizeForComparison(author || '');
  return !norm || norm === 'chua ro' || norm === 'khuyet danh' || norm === 'unknown' || norm === 'dang cap nhat';
}

function extractIndexKeys(title: string, author: string): string[] {
  const keys = new Set<string>();
  const normTitle = normalizeForComparison(title || '');
  const normAuthor = normalizeForComparison(author || '');

  if (normTitle) {
    if (normTitle.length >= 4) {
      keys.add(`tp:${normTitle.slice(0, 4)}`);
    } else {
      keys.add(`ts:${normTitle}`);
    }
    const titleTokens = normTitle.split(/\s+/);
    for (const token of titleTokens) {
      if (token.length >= 3) {
        keys.add(`tt:${token}`);
      } else if (titleTokens.length === 1 && token.length >= 1) {
        keys.add(`ts:${token}`);
      }
    }
  }

  if (normAuthor && !isUnknownAuthor(author)) {
    const authorTokens = normAuthor.split(/\s+/);
    for (const token of authorTokens) {
      if (token.length >= 4) {
        keys.add(`at:${token}`);
      }
    }
  }

  return Array.from(keys);
}

export interface ZLibraryLibraryIndex {
  ebookByExternalId: Map<string, EbookRecord>;
  ebookByTitleAuthor: Map<string, EbookRecord>;
  ebookByTitleOnly: Map<string, EbookRecord[]>;
  ebookCandidateIndex: Map<string, number[]>;
  localEbooks: readonly EbookRecord[];
  paperByTitleAuthor: Map<string, BookRecord>;
  paperCandidateIndex: Map<string, number[]>;
  localBooks: readonly BookRecord[];
}

function appendToIndexList(map: Map<string, number[]>, key: string, index: number): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(index);
  } else {
    map.set(key, [index]);
  }
}

export function createZLibraryLibraryIndex(
  localEbooks: readonly EbookRecord[],
  localBooks: readonly BookRecord[] = [],
): ZLibraryLibraryIndex {
  const ebookByExternalId = new Map<string, EbookRecord>();
  const ebookByTitleAuthor = new Map<string, EbookRecord>();
  const ebookByTitleOnly = new Map<string, EbookRecord[]>();
  const ebookCandidateIndex = new Map<string, number[]>();

  for (let i = 0; i < localEbooks.length; i += 1) {
    const ebook = localEbooks[i];
    if (ebook.externalSourceId) {
      ebookByExternalId.set(ebook.externalSourceId.trim().toLowerCase(), ebook);
    }
    const taKey = buildTitleAuthorKey(ebook.title, ebook.author);
    if (taKey && !ebookByTitleAuthor.has(taKey)) {
      ebookByTitleAuthor.set(taKey, ebook);
    }
    const normTitle = normalizeForComparison(ebook.title || '');
    if (normTitle) {
      const bucket = ebookByTitleOnly.get(normTitle);
      if (bucket) bucket.push(ebook);
      else ebookByTitleOnly.set(normTitle, [ebook]);
    }
    const keys = extractIndexKeys(ebook.title, ebook.author);
    for (const key of keys) {
      appendToIndexList(ebookCandidateIndex, key, i);
    }
  }

  const paperByTitleAuthor = new Map<string, BookRecord>();
  const paperCandidateIndex = new Map<string, number[]>();
  for (let i = 0; i < localBooks.length; i += 1) {
    const book = localBooks[i];
    const taKey = buildTitleAuthorKey(book.title, book.author);
    if (taKey && !paperByTitleAuthor.has(taKey)) {
      paperByTitleAuthor.set(taKey, book);
    }
    const keys = extractIndexKeys(book.title, book.author);
    for (const key of keys) {
      appendToIndexList(paperCandidateIndex, key, i);
    }
  }

  return {
    ebookByExternalId,
    ebookByTitleAuthor,
    ebookByTitleOnly,
    ebookCandidateIndex,
    localEbooks,
    paperByTitleAuthor,
    paperCandidateIndex,
    localBooks,
  };
}

function collectCandidateIndices(
  indexMap: Map<string, number[]>,
  title: string,
  author: string,
): number[] {
  const keys = extractIndexKeys(title, author);
  if (keys.length === 0) return [];
  const hitCounts = new Map<number, number>();
  for (const key of keys) {
    const bucket = indexMap.get(key);
    if (!bucket) continue;
    for (let i = 0; i < bucket.length; i += 1) {
      const idx = bucket[i];
      hitCounts.set(idx, (hitCounts.get(idx) || 0) + 1);
    }
  }
  if (hitCounts.size === 0) return [];
  // Sort by highest overlap count first so exact/strong duplicates hit on iteration 1
  return Array.from(hitCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 24)
    .map(([idx]) => idx);
}

function findMatchedPaperBook(
  item: ZLibraryBookItem,
  index: ZLibraryLibraryIndex,
  taKey: string,
): BookRecord | undefined {
  let matchedPaper = taKey ? index.paperByTitleAuthor.get(taKey) : undefined;
  if (!matchedPaper) {
    const paperCandidates = collectCandidateIndices(index.paperCandidateIndex, item.title, item.author);
    for (let i = 0; i < paperCandidates.length; i += 1) {
      const book = index.localBooks[paperCandidates[i]];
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
  return matchedPaper;
}

export function matchZLibraryItemAgainstIndex(
  item: ZLibraryBookItem,
  index: ZLibraryLibraryIndex,
): ZLibraryBookItem {
  const extKey = item.externalSourceId.trim().toLowerCase();
  const matchedById = index.ebookByExternalId.get(extKey);
  const taKey = buildTitleAuthorKey(item.title, item.author);
  const matchedPaper = findMatchedPaperBook(item, index, taKey);
  const matchedPaperField = matchedPaper ? { matchedPaperBookId: matchedPaper.id } : {};
  const matchedEbookExact = matchedById || (taKey ? index.ebookByTitleAuthor.get(taKey) : undefined);

  if (matchedEbookExact) {
    return {
      ...item,
      alreadyInLibrary: true,
      matchedLocalBookId: matchedEbookExact.id,
      matchedLocalKind: 'ebook',
      ...matchedPaperField,
    };
  }

  // Indexed fuzzy duplicate check against local ebooks (handles edition notes & inverted author names)
  const ebookCandidates = collectCandidateIndices(index.ebookCandidateIndex, item.title, item.author);
  for (let i = 0; i < ebookCandidates.length; i += 1) {
    const ebook = index.localEbooks[ebookCandidates[i]];
    const dup = isTrueDuplicate(
      { title: item.title, author: item.author },
      { title: ebook.title, author: ebook.author },
    );
    if (dup.isDuplicate && dup.score >= 90) {
      return {
        ...item,
        alreadyInLibrary: true,
        matchedLocalBookId: ebook.id,
        matchedLocalKind: 'ebook',
        ...matchedPaperField,
      };
    }
  }

  // Weak title-only fallback when either side has unknown author and exact title matches
  const normTitle = normalizeForComparison(item.title || '');
  const titleCandidates = normTitle.length >= 6 ? index.ebookByTitleOnly.get(normTitle) : undefined;
  const weakMatch = titleCandidates?.find(
    (candidate) => isUnknownAuthor(candidate.author) || isUnknownAuthor(item.author),
  );
  if (weakMatch) {
    return {
      ...item,
      alreadyInLibrary: true,
      matchedLocalBookId: weakMatch.id,
      matchedLocalKind: 'ebook',
      ...matchedPaperField,
    };
  }

  if (matchedPaper) {
    return {
      ...item,
      alreadyInLibrary: false,
      matchedLocalBookId: matchedPaper.id,
      matchedLocalKind: 'paper',
      matchedPaperBookId: matchedPaper.id,
    };
  }

  return {
    ...item,
    alreadyInLibrary: false,
  };
}

export function dedupeZLibraryResultsWithIndex(
  items: readonly ZLibraryBookItem[],
  index: ZLibraryLibraryIndex,
): ZLibraryBookItem[] {
  const seenExternalIds = new Set<string>();
  const results: ZLibraryBookItem[] = [];

  for (const item of items) {
    const extKey = item.externalSourceId.trim().toLowerCase();
    if (seenExternalIds.has(extKey)) continue;
    seenExternalIds.add(extKey);
    results.push(matchZLibraryItemAgainstIndex(item, index));
  }

  return results;
}

export function dedupeZLibraryResults(
  items: readonly ZLibraryBookItem[],
  localEbooks: readonly EbookRecord[],
  localBooks: readonly BookRecord[] = [],
): ZLibraryBookItem[] {
  return dedupeZLibraryResultsWithIndex(
    items,
    createZLibraryLibraryIndex(localEbooks, localBooks),
  );
}

export function filterZLibraryResultsNotInEbookLibrary(
  items: readonly ZLibraryBookItem[],
): ZLibraryBookItem[] {
  return items.filter((item) => !item.alreadyInLibrary);
}

export function toZLibraryFormatOption(item: ZLibraryBookItem): ZLibraryFormatOption {
  return {
    id: item.id,
    hash: item.hash,
    externalSourceId: item.externalSourceId,
    format: item.format,
    ...(item.fileSizeBytes ? { fileSizeBytes: item.fileSizeBytes } : {}),
    ...(item.fileSizeLabel ? { fileSizeLabel: item.fileSizeLabel } : {}),
    ...(item.year ? { year: item.year } : {}),
    ...(item.publisher ? { publisher: item.publisher } : {}),
    ...(item.language ? { language: item.language } : {}),
    ...(item.downloadEndpoint ? { downloadEndpoint: item.downloadEndpoint } : {}),
  };
}

export function mergeZLibraryFormatOptions(
  ...lists: ReadonlyArray<readonly ZLibraryFormatOption[] | undefined>
): ZLibraryFormatOption[] {
  const bySourceId = new Map<string, ZLibraryFormatOption>();
  const seenFormatSize = new Set<string>();

  for (const list of lists) {
    if (!list) continue;
    for (const option of list) {
      if (!option?.id || !option?.hash) continue;
      const extKey = (option.externalSourceId || buildExternalSourceId(option.id, option.hash)).trim().toLowerCase();
      const existing = bySourceId.get(extKey);
      if (existing) {
        bySourceId.set(extKey, {
          ...existing,
          ...option,
          fileSizeBytes: option.fileSizeBytes ?? existing.fileSizeBytes,
          fileSizeLabel: option.fileSizeLabel ?? existing.fileSizeLabel,
          year: option.year ?? existing.year,
          publisher: option.publisher ?? existing.publisher,
          language: option.language ?? existing.language,
          downloadEndpoint: option.downloadEndpoint ?? existing.downloadEndpoint,
        });
        continue;
      }
      const sizeBytes = option.fileSizeBytes && option.fileSizeBytes > 0 ? Math.round(option.fileSizeBytes) : 0;
      if (sizeBytes > 0) {
        const fsKey = `${option.format}:${sizeBytes}`;
        if (seenFormatSize.has(fsKey)) continue;
        seenFormatSize.add(fsKey);
      }
      bySourceId.set(extKey, {
        ...option,
        externalSourceId: option.externalSourceId || buildExternalSourceId(option.id, option.hash),
      });
    }
  }

  return Array.from(bySourceId.values()).sort((a, b) => {
    if (a.format !== b.format) {
      return a.format === 'epub' ? -1 : 1;
    }
    const sizeA = a.fileSizeBytes || Number.MAX_SAFE_INTEGER;
    const sizeB = b.fileSizeBytes || Number.MAX_SAFE_INTEGER;
    if (sizeA !== sizeB) return sizeA - sizeB;
    return a.externalSourceId.localeCompare(b.externalSourceId);
  });
}

export function getZLibraryItemFormatOptions(item: ZLibraryBookItem): ZLibraryFormatOption[] {
  return mergeZLibraryFormatOptions([toZLibraryFormatOption(item)], item.formatOptions);
}

export function applyZLibraryFormatOption(
  item: ZLibraryBookItem,
  option: ZLibraryFormatOption,
): ZLibraryBookItem {
  const formatOptions = mergeZLibraryFormatOptions(
    [toZLibraryFormatOption(item), option],
    item.formatOptions,
  );
  return {
    ...item,
    id: option.id,
    hash: option.hash,
    externalSourceId: option.externalSourceId || buildExternalSourceId(option.id, option.hash),
    format: option.format,
    fileSizeBytes: option.fileSizeBytes,
    fileSizeLabel: option.fileSizeLabel,
    year: option.year ?? item.year,
    publisher: option.publisher ?? item.publisher,
    language: option.language ?? item.language,
    downloadEndpoint: option.downloadEndpoint,
    formatOptions,
  };
}

function scoreZLibraryItemRichness(item: ZLibraryBookItem): number {
  return (
    (item.coverUrl ? 4 : 0) +
    (item.description ? 3 : 0) +
    (item.recommendationReason ? 2 : 0) +
    (item.publisher ? 1 : 0) +
    (item.year ? 1 : 0) +
    (item.format === 'epub' ? 1 : 0)
  );
}

export function mergeZLibraryBookItems(
  a: ZLibraryBookItem,
  b: ZLibraryBookItem,
): ZLibraryBookItem {
  const primary = scoreZLibraryItemRichness(b) > scoreZLibraryItemRichness(a) ? b : a;
  const secondary = primary === a ? b : a;
  const mergedOptions = mergeZLibraryFormatOptions(
    getZLibraryItemFormatOptions(primary),
    getZLibraryItemFormatOptions(secondary),
  );
  const preferredDefault = mergedOptions.find((opt) => opt.format === 'epub') || mergedOptions[0] || toZLibraryFormatOption(primary);
  const mergedTags = Array.from(
    new Set([...(primary.recommendationTags || []), ...(secondary.recommendationTags || [])]),
  ).slice(0, 20);

  const combined: ZLibraryBookItem = {
    ...secondary,
    ...primary,
    coverUrl: primary.coverUrl || secondary.coverUrl,
    description:
      primary.description && (!secondary.description || primary.description.length >= secondary.description.length)
        ? primary.description
        : secondary.description || primary.description,
    publisher: primary.publisher || secondary.publisher,
    year: primary.year || secondary.year,
    language: primary.language || secondary.language,
    recommendationReason: primary.recommendationReason || secondary.recommendationReason,
    ...(mergedTags.length > 0 ? { recommendationTags: mergedTags } : {}),
    alreadyInLibrary: Boolean(primary.alreadyInLibrary || secondary.alreadyInLibrary),
    matchedLocalBookId: primary.matchedLocalBookId || secondary.matchedLocalBookId,
    matchedLocalKind: primary.matchedLocalKind || secondary.matchedLocalKind,
    matchedPaperBookId: primary.matchedPaperBookId || secondary.matchedPaperBookId,
    formatOptions: mergedOptions,
  };

  return applyZLibraryFormatOption(combined, preferredDefault);
}

export function groupZLibraryResultsByWork(
  items: readonly ZLibraryBookItem[],
): ZLibraryBookItem[] {
  const grouped: ZLibraryBookItem[] = [];
  const indexByEditionKey = new Map<string, number>();

  for (const item of items) {
    const editionKeys = buildZLibraryEditionKeys(item);
    let existingIdx = -1;
    for (const key of editionKeys) {
      const idx = indexByEditionKey.get(key);
      if (idx !== undefined) {
        existingIdx = idx;
        break;
      }
    }
    if (existingIdx >= 0) {
      const merged = mergeZLibraryBookItems(grouped[existingIdx], item);
      grouped[existingIdx] = merged;
      for (const key of [...editionKeys, ...buildZLibraryEditionKeys(merged)]) {
        indexByEditionKey.set(key, existingIdx);
      }
      continue;
    }
    const nextIdx = grouped.length;
    const normalizedItem: ZLibraryBookItem = {
      ...item,
      formatOptions: getZLibraryItemFormatOptions(item),
    };
    grouped.push(normalizedItem);
    for (const key of editionKeys) {
      indexByEditionKey.set(key, nextIdx);
    }
  }

  return grouped;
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
  if (
    lower.includes('quota') ||
    lower.includes('daily limit') ||
    lower.includes('limit reached') ||
    lower.includes('download limit') ||
    lower.includes('maximum number of downloads') ||
    lower.includes('hết lượt tải')
  ) {
    return 'Đã hết lượt tải trong ngày trên tài khoản Z-Library.';
  }
  if (lower.includes('429') || lower.includes('too many requests') || lower.includes('giới hạn tần suất')) {
    return 'Mirror Z-Library đang giới hạn tần suất truy cập (HTTP 429). Vui lòng thử lại sau ít phút hoặc đổi Mirror URL khác.';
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
  return (status >= 300 && status <= 399) || status === 429 || (status >= 500 && status <= 599);
}

function isRetryableZLibraryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /network|failed to fetch|connection|connect|kết nối|timeout|timed out|thời gian chờ|temporar|tạm thời|đang bận|gián đoạn|chuyển hướng|giới hạn tần suất|too many requests|econn|socket|\b(?:307|429|5\d\d)\b|bad gateway|service unavailable|gateway timeout/i.test(message);
}

function getZLibraryErrorLogMetadata(error: unknown): {
  errorType: string;
  httpStatus?: number;
  retryable: boolean;
} {
  const message = error instanceof Error ? error.message : String(error || '');
  const statusFromMessage = message.match(/\b(?:HTTP\s*)?(307|429|5\d\d)\b/i)?.[1];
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
    return /temporar|try again|busy|unavailable|internal error|server error|too many requests|rate limit/i.test(payload.error);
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
const MIRROR_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const MIRROR_TRANSIENT_COOLDOWN_MS = 15 * 1000;
const MIRROR_HEALTH_FRESH_MS = 2 * 60 * 1000;
const MIRROR_HEALTH_PROBE_TIMEOUT_MS = 2500;
const MAX_MIRROR_HEALTH_PROBES = 4;

function isSharedProxyMirror(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return hostname.endsWith('.workers.dev') || hostname.endsWith('.pages.dev');
  } catch {
    return false;
  }
}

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
  const direct = Array.from(domains).filter((item) => item === origin || !isSharedProxyMirror(item));
  const sharedProxies = Array.from(domains).filter((item) => item !== origin && isSharedProxyMirror(item));
  return [...direct, ...sharedProxies].slice(0, MAX_EAPI_MIRROR_ORIGINS);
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
    status === undefined ||
    (status >= 300 && status <= 399) ||
    status === 429 ||
    temporaryEapiError
      ? 1
      : 2;
  const shouldOpenCircuit = health.consecutiveFailures >= failureThreshold;
  const baseCooldownMs = status === 429 ? MIRROR_RATE_LIMIT_COOLDOWN_MS : MIRROR_FAILURE_COOLDOWN_MS;
  const circuitWasOpen =
    health.cooldownUntil >= Date.now() + baseCooldownMs - 1000;
  const cooldownMs = shouldOpenCircuit
    ? baseCooldownMs
    : status !== undefined && status >= 500
      ? MIRROR_TRANSIENT_COOLDOWN_MS
      : 0;
  if (cooldownMs > 0) health.cooldownUntil = Date.now() + cooldownMs;
  if (shouldOpenCircuit) {
    health.lastSuccessAt = 0;
  }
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
      cooldownMs,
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
  const pool = available.length > 0
    ? available
    : uniqueCandidates.sort((left, right) =>
      getMirrorHealth(left).cooldownUntil - getMirrorHealth(right).cooldownUntil);
  const directPool = pool.filter((origin) => origin === poolKey || !isSharedProxyMirror(origin));
  const candidates = directPool.length > 0 ? directPool : pool;

  const isKnownHealthy = (origin: string) => {
    const health = getMirrorHealth(origin);
    return (
      health.lastSuccessAt > 0 &&
      health.consecutiveFailures === 0 &&
      health.cooldownUntil <= now
    );
  };

  if (candidates.includes(poolKey) && available.length > 0) {
    const primaryHealth = getMirrorHealth(poolKey);
    const healthyAlternates = candidates.filter((origin) => {
      return origin !== poolKey && !isSharedProxyMirror(origin) && isKnownHealthy(origin);
    });
    if (
      primaryHealth.lastSuccessAt > 0 &&
      primaryHealth.consecutiveFailures === 0 &&
      healthyAlternates.length > 0
    ) {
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
      if (response.status < 200 || response.status >= 300) {
        recordMirrorFailure(origin, response.status, durationMs, requestId);
        log.warn('[ZLibrary] event=mirror_probe_failed', {
          requestId,
          mirror: origin,
          status: response.status,
          durationMs,
        });
        return false;
      }
      let domains: string[];
      try {
        domains = getValidatedEapiDomains(parseJsonResponse(response.data), origin);
      } catch (error) {
        recordMirrorFailure(origin, undefined, durationMs, requestId);
        log.warn('[ZLibrary] event=mirror_domain_refresh_parse_failed', {
          requestId,
          sourceMirror: origin,
          error,
        });
        return false;
      }
      recordMirrorSuccess(origin, durationMs, requestId);
      cacheEapiMirrorOrigins(poolOrigin, domains);
      log.info('[ZLibrary] event=mirror_domains_refreshed', {
        requestId,
        sourceMirror: origin,
        mirrorCount: domains.length,
      });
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
  const uniqueOrigins = Array.from(new Set(origins)).sort((left, right) => {
    const leftProxy = isSharedProxyMirror(left) ? 1 : 0;
    const rightProxy = isSharedProxyMirror(right) ? 1 : 0;
    if (leftProxy !== rightProxy) return leftProxy - rightProxy;
    return left.localeCompare(right);
  });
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
      recordMirrorSuccess(origin, Date.now() - startedAt, refreshRequestId);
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
  const maxAttempts = options.useMirrorPool === false ? 2 : 3;
  const triedOrigins = new Set<string>();
  const requestDeadline = Date.now() + 45_000;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const requestUrl = retryUrl;
    const requestOrigin = new URL(requestUrl).origin;
    triedOrigins.add(requestOrigin);
    const attemptStartedAt = Date.now();
    const canRetryAgain = attempt < maxAttempts - 1 && Date.now() < requestDeadline;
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
        canRetryAgain &&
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
            triedOrigins,
            requestId,
            poolOrigin,
          );
        }
        const retryOrigin = canUseRedirect && redirectOrigin
          ? redirectOrigin
          : chooseMirrorOrigin(poolOrigin, candidatePool, triedOrigins) ||
            chooseMirrorOrigin(poolOrigin, candidatePool, new Set([requestOrigin])) ||
            chooseMirrorOrigin(poolOrigin, candidatePool) ||
            requestOrigin;
        retryUrl = canUseRedirect && redirectUrl
          ? redirectUrl
          : buildMirrorUrl(options.url, retryOrigin);
        log.info('[ZLibrary] EAPI gặp lỗi tạm thời; đang thử lại mirror khác.', {
          event: 'eapi_retry',
          requestId,
          retryCount: attempt + 1,
          status: response.status,
          endpoint: new URL(requestUrl).pathname,
          sourceMirror: requestOrigin,
          retryMirror: new URL(retryUrl).origin,
          durationMs: Date.now() - attemptStartedAt,
        });
        await new Promise((resolve) => setTimeout(resolve, 400 + attempt * 250));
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
      if (canRetryAgain && isRetryableZLibraryError(error)) {
        recordMirrorFailure(requestOrigin, undefined, Date.now() - attemptStartedAt, requestId);
        options.onRetry?.();
        const discovered = await discoverEapiMirrorOrigins(poolOrigin);
        await probeMirrorPool(
          discovered.origins,
          triedOrigins,
          requestId,
          poolOrigin,
        );
        const retryOrigin =
          chooseMirrorOrigin(poolOrigin, discovered.origins, triedOrigins) ||
          chooseMirrorOrigin(poolOrigin, discovered.origins, new Set([requestOrigin])) ||
          chooseMirrorOrigin(poolOrigin, discovered.origins) ||
          requestOrigin;
        retryUrl = buildMirrorUrl(options.url, retryOrigin);
        log.info('[ZLibrary] Lỗi kết nối EAPI; đang thử lại mirror khác.', {
          event: 'eapi_retry',
          requestId,
          retryCount: attempt + 1,
          endpoint: new URL(requestUrl).pathname,
          sourceMirror: requestOrigin,
          retryMirror: new URL(retryUrl).origin,
          durationMs: Date.now() - attemptStartedAt,
          error,
        });
        await new Promise((resolve) => setTimeout(resolve, 400 + attempt * 250));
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
  throw new Error('Không thể hoàn tất yêu cầu EAPI sau khi đã thử các mirror khả dụng.');
}

function checkHttpStatus(status: number, contextLabel: string): void {
  if (status >= 200 && status < 300) return;
  log.warn(`[ZLibrary] ${contextLabel} trả về mã HTTP ${status}`);
  if (status === 401 || status === 403) {
    throw new Error('Phiên đăng nhập Z-Library hết hạn hoặc bị chặn. Vui lòng đăng nhập lại trong Cài đặt.');
  }
  if (status === 429) {
    throw new Error('Mirror Z-Library đang giới hạn tần suất truy cập (HTTP 429). Vui lòng thử lại sau ít phút hoặc đổi Mirror URL khác.');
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
    const ranked = rankZLibraryResults(result.items, cleanQuery, { prioritizeVietnamese: false });
    const grouped = groupZLibraryResultsByWork(ranked);
    return {
      ...result,
      items: grouped,
      rawCount: ranked.length,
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
  const groupedItems = groupZLibraryResultsByWork(rankedItems);
  const totalCount = Math.max(
    viResult?.totalCount ?? 0,
    allResult?.totalCount ?? 0,
    groupedItems.length,
  );

  return {
    items: groupedItems,
    rawCount: rankedItems.length,
    totalCount,
    page,
    mirrorUrl: origin,
  };
}

const RECOMMENDATIONS_CACHE_TTL_MS = 15 * 60 * 1000;
const REMOTE_HISTORY_CACHE_TTL_MS = 30 * 60 * 1000;
const REMOTE_HISTORY_FAILURE_TTL_MS = 10 * 60 * 1000;
const SIMILAR_BOOKS_CACHE_TTL_MS = 30 * 60 * 1000;
const RECOMMENDATION_CACHE_VERSION = 'v6';
const RECOMMENDATION_VI_RATIO = DEFAULT_ZLIBRARY_LANGUAGE_RATIOS.vi;
const RECOMMENDATION_EN_RATIO = DEFAULT_ZLIBRARY_LANGUAGE_RATIOS.en;
const ROTATING_OTHER_FOREIGN_LANGUAGES = ['french', 'japanese', 'spanish', 'german', 'chinese'] as const;
const recommendationsCache = new Map<string, { timestamp: number; result: ZLibrarySearchResult }>();
const mixedRecommendationsCache = new Map<string, { timestamp: number; result: ZLibraryMixedRecommendationsResult }>();
const mixedRecommendationsInFlight = new Map<string, Promise<ZLibraryMixedRecommendationsResult>>();
const remoteHistoryCache = new Map<string, { expiresAt: number; items: ZLibraryBookItem[] }>();
const similarBooksCache = new Map<string, { expiresAt: number; items: ZLibraryBookItem[] }>();

const REMOTE_HISTORY_PERSIST_KEY = 'khosach_zlib_remote_history_cache_v1';
const SIMILAR_BOOKS_PERSIST_KEY = 'khosach_zlib_similar_books_cache_v1';
const MAX_PERSISTED_SIMILAR_KEYS = 24;
const MAX_PERSISTED_ITEMS_PER_ENTRY = 30;
let historyCacheHydrated = false;

function hydratePersistedHistoryCaches(): void {
  if (historyCacheHydrated) return;
  historyCacheHydrated = true;
  if (typeof localStorage === 'undefined') return;
  const now = Date.now();
  const hydrate = (
    storageKey: string,
    target: Map<string, { expiresAt: number; items: ZLibraryBookItem[] }>,
  ) => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      for (const [k, v] of Object.entries(parsed)) {
        if (!isRecord(v)) continue;
        const expiresAt = typeof v.expiresAt === 'number' ? v.expiresAt : 0;
        const items = Array.isArray(v.items) ? (v.items as ZLibraryBookItem[]) : [];
        if (expiresAt > now && items.length > 0) {
          target.set(k, { expiresAt, items });
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  };
  hydrate(REMOTE_HISTORY_PERSIST_KEY, remoteHistoryCache);
  hydrate(SIMILAR_BOOKS_PERSIST_KEY, similarBooksCache);
}

function persistHistoryCacheMap(
  storageKey: string,
  source: Map<string, { expiresAt: number; items: ZLibraryBookItem[] }>,
  maxKeys: number,
): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const now = Date.now();
    const entries = Array.from(source.entries())
      .filter(([, value]) => value.expiresAt > now && value.items.length > 0)
      .sort((a, b) => b[1].expiresAt - a[1].expiresAt)
      .slice(0, maxKeys);
    const serialized: Record<string, { expiresAt: number; items: ZLibraryBookItem[] }> = {};
    for (const [key, value] of entries) {
      serialized[key] = {
        expiresAt: value.expiresAt,
        items: value.items.slice(0, MAX_PERSISTED_ITEMS_PER_ENTRY),
      };
    }
    localStorage.setItem(storageKey, JSON.stringify(serialized));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearZLibraryHistoryCache(): void {
  remoteHistoryCache.clear();
  similarBooksCache.clear();
  historyCacheHydrated = true;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(REMOTE_HISTORY_PERSIST_KEY);
      localStorage.removeItem(SIMILAR_BOOKS_PERSIST_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export async function fetchZLibraryDownloadedHistory(
  config: ZLibraryConfig,
  options: { limit?: number; forceRefresh?: boolean } = {},
): Promise<ZLibraryBookItem[]> {
  if (!hasZLibrarySession(config)) return [];
  hydratePersistedHistoryCaches();
  let origin: string;
  try {
    origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  } catch {
    return [];
  }
  const cacheKey = `${origin}|${config.remixUserId.trim()}`;
  const cached = remoteHistoryCache.get(cacheKey);
  if (!options.forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.items;
  }

  const limit = Math.min(50, Math.max(10, options.limit ?? 30));
  try {
    const endpoint = `${origin}/eapi/user/book/downloaded?page=1&limit=${limit}&order=date_saved`;
    const response = await eapiRequest({
      url: endpoint,
      method: 'GET',
      headers: buildEapiHeaders(config),
      connectTimeout: 8000,
      readTimeout: 12000,
    });
    if (response.status < 200 || response.status >= 300) {
      remoteHistoryCache.set(cacheKey, {
        expiresAt: Date.now() + REMOTE_HISTORY_FAILURE_TTL_MS,
        items: [],
      });
      return [];
    }
    const result = normalizeZLibrarySearchResponse(response.data, origin, 1);
    remoteHistoryCache.set(cacheKey, {
      expiresAt: Date.now() + REMOTE_HISTORY_CACHE_TTL_MS,
      items: result.items,
    });
    persistHistoryCacheMap(REMOTE_HISTORY_PERSIST_KEY, remoteHistoryCache, 4);
    return result.items;
  } catch (error) {
    log.debug('[ZLibraryRecommendations] Không thể đọc lịch sử tải từ mirror:', error);
    remoteHistoryCache.set(cacheKey, {
      expiresAt: Date.now() + REMOTE_HISTORY_FAILURE_TTL_MS,
      items: [],
    });
    return [];
  }
}

export async function fetchZLibrarySimilarBooks(
  config: ZLibraryConfig,
  seed: Pick<ZLibrarySeedBook, 'id' | 'hash' | 'title'>,
  options: { forceRefresh?: boolean } = {},
): Promise<ZLibraryBookItem[]> {
  if (!hasZLibrarySession(config) || !seed.id || !seed.hash) return [];
  hydratePersistedHistoryCaches();
  let origin: string;
  try {
    origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  } catch {
    return [];
  }
  const cacheKey = `${origin}|${seed.id}:${seed.hash}`;
  const cached = similarBooksCache.get(cacheKey);
  if (!options.forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.items;
  }
  try {
    const endpoint = `${origin}/eapi/book/${encodeURIComponent(seed.id)}/${encodeURIComponent(seed.hash)}/similar`;
    const response = await eapiRequest({
      url: endpoint,
      method: 'GET',
      headers: buildEapiHeaders(config),
      connectTimeout: 8000,
      readTimeout: 12000,
    });
    if (response.status < 200 || response.status >= 300) {
      similarBooksCache.set(cacheKey, {
        expiresAt: Date.now() + REMOTE_HISTORY_FAILURE_TTL_MS,
        items: [],
      });
      return [];
    }
    const result = normalizeZLibrarySearchResponse(response.data, origin, 1);
    similarBooksCache.set(cacheKey, {
      expiresAt: Date.now() + SIMILAR_BOOKS_CACHE_TTL_MS,
      items: result.items,
    });
    persistHistoryCacheMap(SIMILAR_BOOKS_PERSIST_KEY, similarBooksCache, MAX_PERSISTED_SIMILAR_KEYS);
    return result.items;
  } catch (error) {
    log.debug('[ZLibraryRecommendations] Không thể lấy sách tương tự:', {
      seedId: seed.id,
      error,
    });
    similarBooksCache.set(cacheKey, {
      expiresAt: Date.now() + REMOTE_HISTORY_FAILURE_TTL_MS,
      items: [],
    });
    return [];
  }
}

interface RecommendationTopicSpec {
  criteria: ZLibraryRecommendationCriteria;
  queries: { vi: string[]; en: string[]; other_lang: string[]; other: string[] };
  order: string;
  yearFrom?: number;
}

interface RecommendationBucket {
  criteria: ZLibraryRecommendationCriteria;
  pool: ZLibraryLanguagePool | 'other';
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
      vi: ['văn học', 'kinh điển'],
      en: ['classic literature', 'literary fiction'],
      other_lang: ['roman', 'littérature'],
      other: ['classic literature', 'literary classics'],
    },
    order: 'popular',
  },
  {
    criteria: 'popular',
    queries: {
      vi: ['sách hay', 'tâm lý'],
      en: ['popular books', 'psychology'],
      other_lang: ['histoire', 'philosophie'],
      other: ['popular books', 'best books'],
    },
    order: 'popular',
  },
  {
    criteria: 'downloaded',
    queries: {
      vi: ['tiểu thuyết', 'kỹ năng'],
      en: ['bestseller novel', 'self improvement'],
      other_lang: ['novela', 'roman'],
      other: ['bestseller books', 'popular novels'],
    },
    order: 'popular',
  },
  {
    criteria: 'trending',
    queries: {
      vi: ['tiểu thuyết mới', 'sách mới'],
      en: ['modern fiction', 'new popular'],
      other_lang: ['fiction', 'science'],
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
  pool: ZLibraryLanguagePool | 'other',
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

function resolveSearchLanguageForPool(
  pool: ZLibraryLanguagePool | 'other',
  page: number,
  explicitForeignLanguage?: string,
): string | undefined {
  if (pool === 'vi') return 'vietnamese';
  if (pool === 'en') return 'english';
  if (pool === 'other_lang') {
    return explicitForeignLanguage || ROTATING_OTHER_FOREIGN_LANGUAGES[(page - 1) % ROTATING_OTHER_FOREIGN_LANGUAGES.length];
  }
  return undefined;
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
  explicitForeignLanguage?: string,
): Promise<void> {
  const result = await executeZLibrarySearchPass(
    config,
    origin,
    query,
    page,
    limit,
    {
      language: resolveSearchLanguageForPool(bucket.pool, page, explicitForeignLanguage),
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
      recommendationPool: bucket.pool === 'other' ? classifyLanguagePoolFromMetadata(item) : bucket.pool,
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
  const offset = Math.floor(seededRandom(`${recommendationSeed}|topic-order|${page}`)() * topics.length);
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
  otherLangBuckets?: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>,
): {
  items: ZLibraryBookItem[];
  fallbackUsed: boolean;
  viCount: number;
  otherCount: number;
  enCount: number;
  otherLangCount: number;
} {
  const viTarget = Math.round(limit * RECOMMENDATION_VI_RATIO);
  const enTarget = Math.round(limit * RECOMMENDATION_EN_RATIO);
  const otherLangTarget = Math.max(0, limit - viTarget - enTarget);
  const topicOrder = recommendationTopicOrder(page);

  const selectedVi = allocateRecommendationItems(viBuckets, viTarget, topicOrder);

  // Nếu chưa tách riêng otherLangBuckets, phân tách thông minh từ otherBuckets dựa theo ngôn ngữ thực tế của từng sách
  let effectiveEnBuckets: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>;
  let effectiveOtherLangBuckets: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>;

  if (otherLangBuckets) {
    effectiveEnBuckets = otherBuckets;
    effectiveOtherLangBuckets = otherLangBuckets;
  } else {
    const enMap = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    const olMap = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    for (const [topic, list] of otherBuckets.entries()) {
      const enItems: ZLibraryBookItem[] = [];
      const olItems: ZLibraryBookItem[] = [];
      for (const item of list) {
        if (classifyLanguagePoolFromMetadata(item) === 'other_lang') {
          olItems.push({ ...item, recommendationPool: 'other_lang' });
        } else {
          enItems.push({ ...item, recommendationPool: 'en' });
        }
      }
      enMap.set(topic, enItems);
      olMap.set(topic, olItems);
    }
    effectiveEnBuckets = enMap;
    effectiveOtherLangBuckets = olMap;
  }

  const selectedEn = allocateRecommendationItems(
    effectiveEnBuckets,
    enTarget + Math.max(0, viTarget - selectedVi.length),
    topicOrder,
  );
  const remainingAfterEn = Math.max(0, limit - selectedVi.length - selectedEn.length);
  const selectedOtherLang = allocateRecommendationItems(
    effectiveOtherLangBuckets,
    Math.max(otherLangTarget, remainingAfterEn),
    topicOrder,
  );

  // Nếu tổng vẫn chưa đủ `limit`, bù thêm từ rổ VI hoặc EN còn dư
  const chosenIds = new Set(
    [...selectedVi, ...selectedEn, ...selectedOtherLang].map((i) => i.externalSourceId.trim().toLowerCase()),
  );
  const topUpFromBuckets = (
    buckets: ReadonlyMap<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>,
    targetList: ZLibraryBookItem[],
  ) => {
    for (const topic of topicOrder) {
      for (const item of buckets.get(topic) || []) {
        if (selectedVi.length + selectedEn.length + selectedOtherLang.length >= limit) return;
        const k = item.externalSourceId.trim().toLowerCase();
        if (chosenIds.has(k)) continue;
        chosenIds.add(k);
        targetList.push(item);
      }
    }
  };
  if (selectedVi.length + selectedEn.length + selectedOtherLang.length < limit) {
    topUpFromBuckets(effectiveEnBuckets, selectedEn);
    topUpFromBuckets(viBuckets, selectedVi);
    topUpFromBuckets(effectiveOtherLangBuckets, selectedOtherLang);
  }

  const items: ZLibraryBookItem[] = [];
  let viIndex = 0;
  let enIndex = 0;
  let otherLangIndex = 0;
  let cycle = 0;
  while (
    items.length < limit &&
    (viIndex < selectedVi.length || enIndex < selectedEn.length || otherLangIndex < selectedOtherLang.length)
  ) {
    for (let i = 0; i < 2 && viIndex < selectedVi.length && items.length < limit; i += 1) {
      items.push(selectedVi[viIndex++]);
    }
    if (enIndex < selectedEn.length && items.length < limit) {
      items.push(selectedEn[enIndex++]);
    }
    if (
      otherLangIndex < selectedOtherLang.length &&
      items.length < limit &&
      (cycle % 3 === 1 || (viIndex >= selectedVi.length && enIndex >= selectedEn.length))
    ) {
      items.push(selectedOtherLang[otherLangIndex++]);
    }
    cycle += 1;
  }

  const viCount = items.filter((item) => item.recommendationPool === 'vi').length;
  const enCount = items.filter((item) => classifyLanguagePoolFromMetadata(item) === 'en').length;
  const otherLangCount = items.length - viCount - enCount;
  return {
    items,
    fallbackUsed: selectedVi.length < viTarget,
    viCount,
    otherCount: items.length - viCount,
    enCount,
    otherLangCount,
  };
}

function pickRotatedSlice<T>(items: readonly T[], count: number, offset: number): T[] {
  if (items.length === 0 || count <= 0) return [];
  const result: T[] = [];
  const max = Math.min(count, items.length);
  for (let i = 0; i < max; i += 1) {
    result.push(items[(offset + i) % items.length]);
  }
  return result;
}

function classifyRecommendationPool(
  item: Pick<ZLibraryBookItem, 'language' | 'title' | 'author' | 'recommendationTags'>,
  criteria: ZLibraryRecommendationCriteria = 'popular',
): ZLibraryLanguagePool | null {
  const viDrop = getZLibraryRecommendationDropReason(item, 'vi', criteria);
  if (!viDrop) return 'vi';
  if (viDrop === 'religious_classic_excluded') return null;
  const enDrop = getZLibraryRecommendationDropReason(item, 'en', criteria);
  if (!enDrop) return 'en';
  const otherLangDrop = getZLibraryRecommendationDropReason(item, 'other_lang', criteria);
  if (!otherLangDrop) return 'other_lang';
  return 'en';
}

async function fetchPersonalizedZLibraryRecommendations(params: {
  config: ZLibraryConfig;
  origin: string;
  mode: ZLibraryRecommendationMode;
  page: number;
  limit: number;
  activeSeed: string;
  excludedIds: ReadonlySet<string>;
  excludedEditionKeys?: ReadonlySet<string>;
  libraryIndex: ZLibraryLibraryIndex;
  profile: ZLibraryTasteProfile;
  startedAt: number;
  onRetry: () => void;
  getRetryCount: () => number;
}): Promise<ZLibraryMixedRecommendationsResult> {
  const {
    config,
    origin,
    mode,
    page,
    limit,
    activeSeed,
    excludedIds,
    excludedEditionKeys,
    libraryIndex,
    profile,
    startedAt,
    onRetry,
    getRetryCount,
  } = params;

  const preferVi = config.preferVietnamese !== false;
  const searchLimit = Math.min(35, Math.max(16, Math.ceil(limit * 0.75)));
  const candidates: ZLibraryBookItem[] = [];
  const tasks: Array<() => Promise<void>> = [];
  let hasMoreHint = false;

  const pushSimilarTask = (seed: ZLibrarySeedBook) => {
    tasks.push(async () => {
      const similar = await fetchZLibrarySimilarBooks(config, seed);
      for (const item of similar) {
        const pool = classifyRecommendationPool(item, 'popular');
        if (!pool) continue;
        candidates.push({
          ...item,
          recommendationPool: pool,
          recommendationSource: 'history',
          recommendationSeedTitle: seed.title,
        });
      }
    });
  };

  const pushSearchTask = (
    query: string,
    pool: ZLibraryLanguagePool,
    source: 'history' | 'author' | 'genre' | 'discover',
    options: {
      order?: string;
      yearFrom?: number;
      criteria?: ZLibraryRecommendationCriteria;
      reason?: string;
      pageOverride?: number;
      foreignLanguage?: string;
    } = {},
  ) => {
    const targetPage = Math.max(1, options.pageOverride ?? page);
    const criteria = options.criteria ?? 'popular';
    tasks.push(async () => {
      const result = await executeZLibrarySearchPass(
        config,
        origin,
        query,
        targetPage,
        searchLimit,
        {
          language: resolveSearchLanguageForPool(pool, targetPage, options.foreignLanguage),
          order: options.order ?? 'popular',
          yearFrom: options.yearFrom,
        },
        onRetry,
      );
      if (result.totalCount > targetPage * searchLimit || result.items.length >= searchLimit) {
        hasMoreHint = true;
      }
      for (const item of result.items) {
        const dropReason = getZLibraryRecommendationDropReason(item, pool, criteria);
        if (dropReason) continue;
        candidates.push({
          ...item,
          recommendationPool: pool,
          recommendationTopic: criteria,
          recommendationSource: source,
          ...(options.reason ? { recommendationReason: options.reason } : {}),
        });
      }
    });
  };

  const shuffledSeeds = seededShuffle(profile.seedBooks, `${activeSeed}|seeds|${mode}`);
  const shuffledAuthors = seededShuffle(profile.topAuthors, `${activeSeed}|authors|${mode}`);
  const shuffledCategories = seededShuffle(profile.topCategories, `${activeSeed}|categories|${mode}`);
  const shuffledKeywords = seededShuffle(profile.topKeywords, `${activeSeed}|keywords|${mode}`);

  const seedPageOffset = (page - 1) * 3;
  const authorPageOffset = (page - 1) * 2;
  const categoryPageOffset = (page - 1) * 2;
  const discoveryTopic = RECOMMENDATION_TOPICS[
    Math.floor(seededRandom(`${activeSeed}|disc|${page}`)() * RECOMMENDATION_TOPICS.length)
  ];

  if (mode === 'history') {
    const pickedSeeds = pickRotatedSlice(shuffledSeeds, 4, (page - 1) * 4);
    pickedSeeds.forEach(pushSimilarTask);
    const historyAuthors = shuffledAuthors.filter((a) => a.fromHistory);
    const fallbackAuthors = historyAuthors.length > 0 ? historyAuthors : shuffledAuthors;
    const pickedAuthors = pickRotatedSlice(fallbackAuthors, pickedSeeds.length >= 2 ? 2 : 3, authorPageOffset);
    pickedAuthors.forEach((author, idx) => {
      pushSearchTask(
        author.raw,
        preferVi && idx === 0 ? 'vi' : 'en',
        'history',
        { reason: `Từ tác giả đã tải: ${author.raw}`, order: 'popular', pageOverride: 1 + Math.floor((page - 1) / 3) },
      );
    });
    if (pickedSeeds.length === 0 && pickedAuthors.length === 0 && shuffledKeywords.length > 0) {
      pickRotatedSlice(shuffledKeywords, 2, (page - 1) * 2).forEach((kw) => {
        pushSearchTask(kw.raw, preferVi ? 'vi' : 'en', 'history', { order: 'popular' });
      });
    }
    pushSearchTask(
      discoveryTopic.queries.vi[0],
      'vi',
      'discover',
      { criteria: discoveryTopic.criteria, order: discoveryTopic.order, yearFrom: discoveryTopic.yearFrom, reason: 'Có thể bạn sẽ thích' },
    );
    pushSearchTask(
      discoveryTopic.queries.other_lang[0],
      'other_lang',
      'discover',
      { criteria: discoveryTopic.criteria, order: discoveryTopic.order, reason: 'Khám phá ngoại ngữ' },
    );
  } else if (mode === 'authors') {
    const pickedAuthors = pickRotatedSlice(shuffledAuthors, 4, (page - 1) * 3);
    const authorPage = 1 + Math.floor((page - 1) / Math.max(1, Math.ceil(shuffledAuthors.length / 3)));
    pickedAuthors.forEach((author, idx) => {
      const pool: ZLibraryLanguagePool = !preferVi ? 'en' : (idx >= 2 ? 'en' : 'vi');
      pushSearchTask(
        author.raw,
        pool,
        'author',
        {
          order: 'popular',
          reason: `Cùng tác giả ${author.raw}`,
          pageOverride: authorPage,
        },
      );
    });
    if (pickedAuthors.length > 0 && preferVi) {
      pushSearchTask(
        pickedAuthors[0].raw,
        'en',
        'author',
        { order: 'popular', reason: `Cùng tác giả ${pickedAuthors[0].raw}`, pageOverride: authorPage },
      );
      pushSearchTask(
        pickedAuthors[0].raw,
        'other_lang',
        'author',
        { order: 'popular', reason: `Cùng tác giả ${pickedAuthors[0].raw}`, pageOverride: authorPage },
      );
    }
    if (shuffledSeeds.length > 0 && pickedAuthors.length < 3) {
      pickRotatedSlice(shuffledSeeds, 2, seedPageOffset).forEach(pushSimilarTask);
    }
  } else if (mode === 'genres') {
    const pickedCategories = pickRotatedSlice(shuffledCategories, 3, categoryPageOffset);
    const catPage = 1 + Math.floor((page - 1) / Math.max(1, Math.ceil(shuffledCategories.length / 3)));
    pickedCategories.forEach((cat, idx) => {
      const viQ = cat.viQuery || cat.raw;
      const enQ = cat.enQuery || cat.otherQuery || cat.raw;
      pushSearchTask(
        viQ,
        'vi',
        'genre',
        { order: 'popular', reason: `Hợp gu ${cat.raw}`, pageOverride: catPage },
      );
      if (idx < 2 || !preferVi) {
        pushSearchTask(
          enQ,
          'en',
          'genre',
          { order: 'popular', reason: `Hợp gu ${cat.raw}`, pageOverride: catPage },
        );
      }
    });
    pushSearchTask(
      discoveryTopic.queries.other_lang[page % discoveryTopic.queries.other_lang.length],
      'other_lang',
      'discover',
      { criteria: discoveryTopic.criteria, order: discoveryTopic.order, reason: 'Mở rộng ngoại ngữ' },
    );
    if (pickedCategories.length < 2 && shuffledKeywords.length > 0) {
      pickRotatedSlice(shuffledKeywords, 2, (page - 1) * 2).forEach((kw) => {
        pushSearchTask(kw.raw, preferVi ? 'vi' : 'en', 'genre', { order: 'popular', reason: `Chủ đề "${kw.raw}"` });
      });
    }
  } else {
    // 'for_you': cân bằng theo tỷ lệ 60% Tiếng Việt / 30% Tiếng Anh / 10% Ngoại ngữ khác
    const pickedSeeds = pickRotatedSlice(shuffledSeeds, 3, seedPageOffset);
    pickedSeeds.forEach(pushSimilarTask);

    const pickedAuthors = pickRotatedSlice(shuffledAuthors, 2, authorPageOffset);
    const authorPage = 1 + Math.floor((page - 1) / Math.max(1, Math.ceil(shuffledAuthors.length / 2)));
    pickedAuthors.forEach((author, idx) => {
      if (preferVi) {
        pushSearchTask(
          author.raw,
          'vi',
          'author',
          { order: 'popular', reason: `Cùng tác giả ${author.raw}`, pageOverride: authorPage },
        );
      }
      // Tìm thêm ấn bản tiếng Anh cho các tác giả hàng đầu
      if (idx === 0 || !preferVi) {
        pushSearchTask(
          author.raw,
          'en',
          'author',
          { order: 'popular', reason: `Cùng tác giả ${author.raw}`, pageOverride: authorPage },
        );
      }
    });

    const pickedCategories = pickRotatedSlice(shuffledCategories, 2, categoryPageOffset);
    const catPage = 1 + Math.floor((page - 1) / Math.max(1, Math.ceil(shuffledCategories.length / 2)));
    pickedCategories.forEach((cat) => {
      if (preferVi) {
        pushSearchTask(
          cat.viQuery || cat.raw,
          'vi',
          'genre',
          { order: 'popular', reason: `Hợp gu ${cat.raw}`, pageOverride: catPage },
        );
      }
      pushSearchTask(
        cat.enQuery || cat.otherQuery || cat.raw,
        'en',
        'genre',
        { order: 'popular', reason: `Hợp gu ${cat.raw}`, pageOverride: catPage },
      );
    });
    if (pickedCategories.length === 0 && shuffledKeywords.length > 0) {
      pushSearchTask(
        shuffledKeywords[(page - 1) % shuffledKeywords.length].raw,
        preferVi ? 'vi' : 'en',
        'genre',
        { order: 'popular', reason: 'Theo đầu sách bạn đã đọc' },
      );
    }

    // Nhánh khám phá cho Tiếng Việt (60%)
    if (preferVi) {
      pushSearchTask(
        discoveryTopic.queries.vi[page % discoveryTopic.queries.vi.length],
        'vi',
        'discover',
        {
          criteria: discoveryTopic.criteria,
          order: discoveryTopic.order,
          yearFrom: discoveryTopic.yearFrom,
          reason: discoveryTopic.criteria === 'trending'
            ? 'Xu hướng mới'
            : discoveryTopic.criteria === 'classic_vn'
              ? 'Tác phẩm kinh điển'
              : 'Được đọc nhiều',
        },
      );
    }

    // Nhánh khám phá cho Tiếng Anh (30%)
    pushSearchTask(
      discoveryTopic.queries.en[page % discoveryTopic.queries.en.length],
      'en',
      'discover',
      {
        criteria: discoveryTopic.criteria,
        order: discoveryTopic.order,
        yearFrom: discoveryTopic.yearFrom,
        reason: 'Sách tiếng Anh chọn lọc',
      },
    );

    // Nhánh khám phá Ngoại ngữ khác (10%: Pháp, Nhật, Tây Ban Nha, Đức, Trung...)
    pushSearchTask(
      discoveryTopic.queries.other_lang[page % discoveryTopic.queries.other_lang.length],
      'other_lang',
      'discover',
      {
        criteria: discoveryTopic.criteria,
        order: discoveryTopic.order,
        reason: 'Mở rộng ngoại ngữ',
      },
    );
  }

  // Giới hạn tối đa 4 luồng EAPI song song để tránh nghẽn mirror
  const settled = await settleWithConcurrency(tasks, 4);
  const fulfilledCount = settled.filter((r) => r.status === 'fulfilled').length;
  const firstFailure = settled.find((r) => r.status === 'rejected');
  if (fulfilledCount === 0 && firstFailure?.status === 'rejected') {
    throw firstFailure.reason;
  }

  // Loại bỏ sách trong kho cục bộ + toàn bộ ID và khóa phiên bản của sách đã ẩn
  const seenKeys = new Set<string>(excludedIds);
  for (const dismissed of profile.dismissedIds) {
    seenKeys.add(dismissed);
  }
  const dismissedEditionKeys = profile.dismissedEditionKeys || new Set<string>();
  const uniqueAvailable: ZLibraryBookItem[] = [];
  for (const candidate of candidates) {
    const extKey = candidate.externalSourceId.trim().toLowerCase();
    if (seenKeys.has(extKey)) continue;
    const candidateEditionKeys = buildZLibraryEditionKeys(candidate);
    if (candidateEditionKeys.some((ek) => dismissedEditionKeys.has(ek))) continue;
    const matched = matchZLibraryItemAgainstIndex(candidate, libraryIndex);
    if (matched.alreadyInLibrary) continue;
    seenKeys.add(extKey);
    uniqueAvailable.push(matched);
  }

  // Gộp biến thể định dạng (EPUB + PDF) của cùng một cuốn sách
  const priorEditionKeys = new Set<string>(excludedEditionKeys ?? []);
  for (const ek of dismissedEditionKeys) {
    priorEditionKeys.add(ek);
  }
  const selectedEditionIndexByKey = new Map<string, number>();
  const dedupedEditions: ZLibraryBookItem[] = [];
  for (const item of uniqueAvailable) {
    const editionKeys = buildZLibraryEditionKeys(item);
    if (editionKeys.some((key) => priorEditionKeys.has(key))) {
      continue;
    }
    let existingIdx = -1;
    for (const key of editionKeys) {
      const idx = selectedEditionIndexByKey.get(key);
      if (idx !== undefined) {
        existingIdx = idx;
        break;
      }
    }
    if (existingIdx >= 0) {
      const merged = mergeZLibraryBookItems(dedupedEditions[existingIdx], item);
      dedupedEditions[existingIdx] = merged;
      for (const key of [...editionKeys, ...buildZLibraryEditionKeys(merged)]) {
        selectedEditionIndexByKey.set(key, existingIdx);
      }
      continue;
    }
    const nextIdx = dedupedEditions.length;
    dedupedEditions.push({
      ...item,
      formatOptions: getZLibraryItemFormatOptions(item),
    });
    for (const key of editionKeys) {
      selectedEditionIndexByKey.set(key, nextIdx);
    }
  }

  const ranked = diversifyAndRankRecommendations(dedupedEditions, profile, {
    limit,
    maxPerAuthor: mode === 'authors' ? 4 : 2,
    languageRatios: profile.preferredLanguageRatios,
    shuffleSeed: `${activeSeed}|${mode}|${page}`,
  });

  const viCount = ranked.filter((item) => item.recommendationPool === 'vi').length;
  const enCount = ranked.filter((item) => classifyLanguagePoolFromMetadata(item) === 'en').length;
  const otherLangCount = Math.max(0, ranked.length - viCount - enCount);
  const otherCount = ranked.length - viCount;
  const viTarget = Math.round(limit * profile.preferredLanguageRatios.vi);

  const result: ZLibraryMixedRecommendationsResult = {
    items: ranked,
    totalCount: ranked.length,
    page,
    mirrorUrl: origin,
    hasMore: hasMoreHint || (ranked.length > 0 && page < 10),
    fallbackUsed: preferVi && viCount < Math.floor(viTarget * 0.6),
    viCount,
    otherCount,
    enCount,
    otherLangCount,
    viRatio: ranked.length > 0 ? viCount / ranked.length : 0,
    languageRatios: profile.preferredLanguageRatios,
    sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
    retryCount: getRetryCount(),
    mode,
    tasteSummary: profile.summaryHighlights,
    historyCount: profile.historyCount,
    usedPersonalization: true,
  };

  log.info('[ZLibraryRecommendations] Personalized page metrics', {
    event: 'recommendation_personalized_complete',
    mode,
    page,
    seedCount: profile.seedBooks.length,
    authorCount: profile.topAuthors.length,
    categoryCount: profile.topCategories.length,
    historyCount: profile.historyCount,
    rawCandidateCount: candidates.length,
    renderedCount: ranked.length,
    viCount,
    enCount,
    otherLangCount,
    durationMs: Date.now() - startedAt,
  });

  return result;
}

export async function fetchMixedZLibraryRecommendations(
  config: ZLibraryConfig,
  options: {
    page?: number;
    limit?: number;
    forceRefresh?: boolean;
    excludeIds?: readonly string[];
    excludeEditionKeys?: readonly string[];
    localEbooks?: readonly EbookRecord[];
    localBooks?: readonly BookRecord[];
    mode?: ZLibraryRecommendationMode;
    rotationSeed?: string;
  } = {},
): Promise<ZLibraryMixedRecommendationsResult> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const page = Math.max(1, options.page || 1);
  const limit = Math.min(50, Math.max(5, options.limit || 30));
  const mode: ZLibraryRecommendationMode = options.mode || 'for_you';
  const activeSeed = options.rotationSeed || recommendationSeed;
  const bucketLimit = Math.min(40, Math.max(12, Math.ceil(limit / RECOMMENDATION_TOPICS.length) * 2));
  const excludedIds = new Set((options.excludeIds || []).map((id) => id.trim().toLowerCase()).filter(Boolean));
  const excludedEditionKeys = new Set((options.excludeEditionKeys || []).filter(Boolean));
  const localEbooks = options.localEbooks || [];
  const localBooks = options.localBooks || [];
  const localSignatures = [
    ...localEbooks.map((ebook) =>
      `ebook:${ebook.id}:${ebook.externalSourceId || ''}:${buildTitleAuthorKey(ebook.title, ebook.author)}`),
    ...localBooks.map((book) =>
      `book:${book.id}:${buildTitleAuthorKey(book.title, book.author)}`),
  ];
  const editionExclusionFingerprint = excludedEditionKeys.size > 0
    ? `|${fingerprintStrings(Array.from(excludedEditionKeys))}`
    : '';
  const cacheKey = `${origin}|recommendations|${RECOMMENDATION_CACHE_VERSION}|${mode}|${activeSeed}|${page}|${limit}|${fingerprintStrings(Array.from(excludedIds))}${editionExclusionFingerprint}|${fingerprintStrings(localSignatures)}`;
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
    const libraryIndex = createZLibraryLibraryIndex(localEbooks, localBooks);

    // Build personalized feed when mode !== 'discover' and user has history or local library signals
    if (mode !== 'discover') {
      const remoteDownloads = await fetchZLibraryDownloadedHistory(config, {
        limit: 30,
        forceRefresh: Boolean(options.forceRefresh && page === 1),
      });
      const profile = buildZLibraryTasteProfile({
        localEbooks,
        localBooks,
        remoteDownloads,
        preferVietnamese: config.preferVietnamese,
      });
      if (profile.hasPersonalSignals) {
        return fetchPersonalizedZLibraryRecommendations({
          config,
          origin,
          mode,
          page,
          limit,
          activeSeed,
          excludedIds,
          excludedEditionKeys,
          libraryIndex,
          profile,
          startedAt,
          onRetry,
          getRetryCount: () => retryCount,
        });
      }
    }

    const buckets = new Map<string, RecommendationBucket>();
    for (const topic of RECOMMENDATION_TOPICS) {
      for (const pool of ['vi', 'en', 'other_lang'] as const) {
        buckets.set(`${topic.criteria}:${pool}`, createRecommendationBucket(topic.criteria, pool));
      }
    }

    const initialTasks = RECOMMENDATION_TOPICS.flatMap((topic) =>
      (['vi', 'en', 'other_lang'] as const).map((pool) => () => {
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
        const poolName = (['vi', 'en', 'other_lang'] as const)[index % 3];
        log.warn('[ZLibraryRecommendations] Bucket truy vấn bị lỗi sau retry.', {
          bucket: `${RECOMMENDATION_TOPICS[Math.floor(index / 3)].criteria}:${poolName}`,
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

    const tasteHistory = loadZLibraryTasteHistory();
    const dismissedIds = new Set(tasteHistory.dismissedIds);
    const dismissedEditionKeys = new Set<string>();
    for (const entry of tasteHistory.dismissedEntries || []) {
      for (const ek of entry.editionKeys || []) dismissedEditionKeys.add(ek);
    }
    const viBuckets = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    const enBuckets = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    const otherLangBuckets = new Map<ZLibraryRecommendationCriteria, ZLibraryBookItem[]>();
    const globalSeen = new Set([...excludedIds, ...dismissedIds]);
    const priorExcludedEditionKeys = new Set<string>([...excludedEditionKeys, ...dismissedEditionKeys]);
    const acceptedItemByEditionKey = new Map<string, ZLibraryBookItem>();
    for (const pool of ['vi', 'en', 'other_lang'] as const) {
      const target = pool === 'vi' ? viBuckets : pool === 'en' ? enBuckets : otherLangBuckets;
      for (const topic of RECOMMENDATION_TOPICS) {
        const bucket = buckets.get(`${topic.criteria}:${pool}`)!;
        const localCompared = dedupeZLibraryResultsWithIndex(bucket.items, libraryIndex);
        const localFiltered = filterZLibraryResultsNotInEbookLibrary(localCompared);
        if (localFiltered.length < localCompared.length) {
          for (let index = localFiltered.length; index < localCompared.length; index += 1) {
            incrementDropReason(bucket, 'dedup');
          }
        }
        const shuffled = seededShuffle(
          localFiltered,
          `${activeSeed}|${topic.criteria}|${pool}|${page}`,
        );
        const unique: ZLibraryBookItem[] = [];
        for (const item of shuffled) {
          const key = item.externalSourceId.trim().toLowerCase();
          const editionKeys = buildZLibraryEditionKeys(item);
          if (globalSeen.has(key) || editionKeys.some((ek) => priorExcludedEditionKeys.has(ek))) {
            incrementDropReason(bucket, 'dedup');
            continue;
          }
          let existingAccepted: ZLibraryBookItem | undefined;
          for (const ek of editionKeys) {
            const match = acceptedItemByEditionKey.get(ek);
            if (match) {
              existingAccepted = match;
              break;
            }
          }
          if (existingAccepted) {
            globalSeen.add(key);
            const merged = mergeZLibraryBookItems(existingAccepted, item);
            Object.assign(existingAccepted, merged);
            for (const ek of [...editionKeys, ...buildZLibraryEditionKeys(merged)]) {
              acceptedItemByEditionKey.set(ek, existingAccepted);
            }
            incrementDropReason(bucket, 'dedup');
            continue;
          }
          globalSeen.add(key);
          const itemWithFormats: ZLibraryBookItem = {
            ...item,
            formatOptions: getZLibraryItemFormatOptions(item),
          };
          for (const ek of editionKeys) {
            acceptedItemByEditionKey.set(ek, itemWithFormats);
          }
          unique.push(itemWithFormats);
        }
        target.set(topic.criteria, unique);
      }
    }

    const mixedResult = mixZLibraryRecommendationPools(viBuckets, enBuckets, limit, page, otherLangBuckets);
    const mixed = mixedResult.items.map((item) => ({
      ...item,
      recommendationSource: item.recommendationSource || ('discover' as const),
      recommendationReason: item.recommendationReason || (
        item.matchedLocalKind === 'paper'
          ? 'Bạn có bản sách giấy'
          : item.recommendationTopic === 'trending'
            ? 'Xu hướng mới'
            : item.recommendationTopic === 'classic_vn'
              ? 'Tác phẩm kinh điển'
              : 'Được đọc nhiều'
      ),
    }));
    const fallbackUsed = mixedResult.fallbackUsed;

    const bucketStatistics = RECOMMENDATION_TOPICS.flatMap((topic) =>
      (['vi', 'en', 'other_lang'] as const).map((pool) => {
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

    const { viCount, otherCount, enCount, otherLangCount } = mixedResult;
    const result: ZLibraryMixedRecommendationsResult = {
      items: mixed,
      totalCount: mixed.length,
      page,
      mirrorUrl: origin,
      hasMore: Array.from(buckets.values()).some((bucket) => bucket.hasMore),
      fallbackUsed,
      viCount,
      otherCount,
      enCount,
      otherLangCount,
      viRatio: mixed.length > 0 ? viCount / mixed.length : 0,
      languageRatios: DEFAULT_ZLIBRARY_LANGUAGE_RATIOS,
      sessionId: ZLIBRARY_RECOMMENDATION_SESSION_ID,
      retryCount,
      mode,
      usedPersonalization: false,
    };
    log.info('[ZLibraryRecommendations] Rendered page metrics', {
      event: 'recommendation_page_complete',
      viCount,
      enCount,
      otherLangCount,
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

export async function resolveZLibraryBookCandidate(
  config: ZLibraryConfig,
  suggestion: {
    title: string;
    author?: string;
    language?: 'vi' | 'en' | 'other_lang';
    reason?: string;
  },
): Promise<ZLibraryBookItem | null> {
  if (!hasZLibrarySession(config)) return null;
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  const cleanTitle = suggestion.title.normalize('NFC').trim();
  if (cleanTitle.length < 2) return null;
  const cleanAuthor = (suggestion.author || '').normalize('NFC').trim();
  const query = cleanAuthor ? `${cleanTitle} ${cleanAuthor}` : cleanTitle;
  const languageFilter =
    suggestion.language === 'vi'
      ? 'vietnamese'
      : suggestion.language === 'en'
        ? 'english'
        : undefined;

  let result = await executeZLibrarySearchPass(
    config,
    origin,
    query,
    1,
    10,
    {
      language: languageFilter,
      order: 'popular',
    },
  );
  // Thử lại không kèm tác giả hoặc không lọc ngôn ngữ nếu truy vấn đầy đủ quá chặt
  if (result.items.length === 0 && cleanAuthor) {
    result = await executeZLibrarySearchPass(config, origin, cleanTitle, 1, 10, {
      language: languageFilter,
      order: 'popular',
    });
  }
  if (result.items.length === 0 && languageFilter) {
    result = await executeZLibrarySearchPass(config, origin, cleanTitle, 1, 10, {
      order: 'popular',
    });
  }
  if (result.items.length === 0) return null;

  const targetTitleNorm = normalizeForComparison(cleanTitle);
  const targetAuthorCanonical = canonicalizeAuthorKey(cleanAuthor);

  const scored = result.items
    .filter((item) => {
      if (!item.externalSourceId) return false;
      if (suggestion.language === 'vi' && getZLibraryRecommendationDropReason(item, 'vi', 'popular')) {
        return false;
      }
      if (suggestion.language === 'en' && getZLibraryRecommendationDropReason(item, 'en', 'popular')) {
        return false;
      }
      if (suggestion.language === 'other_lang' && getZLibraryRecommendationDropReason(item, 'other_lang', 'popular')) {
        return false;
      }
      return true;
    })
    .map((item) => {
      const itemTitleNorm = normalizeForComparison(item.title);
      const itemAuthorCanonical = canonicalizeAuthorKey(item.author);
      let matchScore = 0;
      if (itemTitleNorm === targetTitleNorm) matchScore += 50;
      else if (itemTitleNorm.includes(targetTitleNorm) || targetTitleNorm.includes(itemTitleNorm)) matchScore += 30;
      else {
        const targetWords = targetTitleNorm.split(/\s+/).filter((w) => w.length >= 3);
        const hits = targetWords.filter((w) => itemTitleNorm.includes(w)).length;
        if (targetWords.length > 0 && hits / targetWords.length < 0.5) {
          matchScore -= 40;
        } else {
          matchScore += hits * 6;
        }
      }
      if (targetAuthorCanonical && itemAuthorCanonical) {
        if (itemAuthorCanonical === targetAuthorCanonical) matchScore += 30;
        else if (
          itemAuthorCanonical.includes(targetAuthorCanonical) ||
          targetAuthorCanonical.includes(itemAuthorCanonical)
        ) {
          matchScore += 18;
        }
      }
      if (item.format === 'epub') matchScore += 8;
      if (item.coverUrl) matchScore += 4;
      return { item, matchScore };
    })
    .filter((entry) => entry.matchScore >= 18)
    .sort((a, b) => b.matchScore - a.matchScore);

  if (scored.length === 0) return null;

  const grouped = groupZLibraryResultsByWork(scored.map((s) => s.item));
  const best = grouped[0] || scored[0].item;
  return {
    ...best,
    recommendationPool: suggestion.language || classifyLanguagePoolFromMetadata(best),
    recommendationSource: 'ai',
    ...(suggestion.reason ? { recommendationReason: suggestion.reason } : {}),
  };
}

export function clearZLibraryRecommendationsCache(): void {
  recommendationsCache.clear();
  mixedRecommendationsCache.clear();
}

export function parseZLibraryBookFormatsResponse(rawData: unknown): ZLibraryFormatOption[] {
  let payload: Record<string, unknown>;
  try {
    payload = parseJsonResponse(rawData);
  } catch {
    return [];
  }
  if (payload.success === 0) return [];
  const rawList = Array.isArray(payload.books)
    ? payload.books
    : Array.isArray(payload.formats)
      ? payload.formats
      : Array.isArray(rawData)
        ? rawData
        : [];

  const parsed: ZLibraryFormatOption[] = [];
  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const rawExt = typeof entry.extension === 'string'
      ? entry.extension
      : typeof entry.format === 'string'
        ? entry.format
        : '';
    const ext = rawExt.trim().toLowerCase();
    if (ext !== 'epub' && ext !== 'pdf') continue;

    let id = entry.id !== undefined && entry.id !== null ? String(entry.id).trim() : '';
    let hash = typeof entry.hash === 'string' ? entry.hash.trim() : '';
    const href = typeof entry.href === 'string' ? entry.href.trim() : '';
    if ((!id || !hash) && href) {
      const hrefMatch = href.match(/\/book\/(\d+)\/([a-z0-9]+)/i);
      if (hrefMatch) {
        if (!id) id = hrefMatch[1];
        if (!hash) hash = hrefMatch[2];
      }
    }
    if (!id || !hash) continue;

    const fileSizeBytes = typeof entry.filesize === 'number' && Number.isFinite(entry.filesize)
      ? entry.filesize
      : typeof entry.filesize === 'string' && Number.isFinite(Number(entry.filesize))
        ? Number(entry.filesize)
        : undefined;
    const fileSizeLabel = formatFileSizeLabel(
      fileSizeBytes,
      typeof entry.filesizeString === 'string' ? entry.filesizeString : undefined,
    );
    const yearValue = entry.year !== undefined && entry.year !== null ? String(entry.year).trim() : '';
    const year = yearValue && yearValue !== '0' ? yearValue : undefined;
    const publisher = typeof entry.publisher === 'string' && entry.publisher.trim()
      ? entry.publisher.trim()
      : undefined;
    const language = typeof entry.language === 'string' && entry.language.trim()
      ? entry.language.trim()
      : undefined;
    const downloadEndpoint = typeof entry.dl === 'string' && entry.dl.trim()
      ? entry.dl.trim()
      : undefined;

    parsed.push({
      id,
      hash,
      externalSourceId: buildExternalSourceId(id, hash),
      format: ext,
      ...(fileSizeBytes ? { fileSizeBytes } : {}),
      ...(fileSizeLabel ? { fileSizeLabel } : {}),
      ...(year ? { year } : {}),
      ...(publisher ? { publisher } : {}),
      ...(language ? { language } : {}),
      ...(downloadEndpoint ? { downloadEndpoint } : {}),
    });
  }

  return mergeZLibraryFormatOptions(parsed);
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
  formats?: ZLibraryFormatOption[];
}> {
  const origin = normalizeAndValidateHttpsUrl(config.mirrorUrl);
  if (!hasZLibrarySession(config)) {
    return {};
  }
  try {
    const detailEndpoint = `${origin}/eapi/book/${encodeURIComponent(item.id)}/${encodeURIComponent(item.hash)}`;
    const formatsEndpoint = `${origin}/eapi/book/${encodeURIComponent(item.id)}/${encodeURIComponent(item.hash)}/formats`;
    const headers = buildEapiHeaders(config);

    const [detailSettled, formatsSettled] = await Promise.allSettled([
      eapiRequest({
        url: detailEndpoint,
        method: 'GET',
        headers,
        connectTimeout: 8000,
        readTimeout: 12000,
      }),
      eapiRequest({
        url: formatsEndpoint,
        method: 'GET',
        headers,
        connectTimeout: 8000,
        readTimeout: 12000,
      }),
    ]);

    const result: {
      description?: string;
      publisher?: string;
      year?: string;
      coverUrl?: string;
      language?: string;
      formats?: ZLibraryFormatOption[];
    } = {};

    if (detailSettled.status === 'fulfilled' && detailSettled.value.status >= 200 && detailSettled.value.status < 300) {
      const payload = parseJsonResponse(detailSettled.value.data);
      const bookObj = isRecord(payload.book) ? payload.book : isRecord(payload) ? payload : null;
      if (bookObj) {
        const rawDesc = typeof bookObj.description === 'string' ? bookObj.description.trim() : '';
        const cleanDesc = rawDesc ? rawDesc.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : undefined;
        const publisher = typeof bookObj.publisher === 'string' && bookObj.publisher.trim() ? bookObj.publisher.trim() : undefined;
        const yearValue = bookObj.year !== undefined && bookObj.year !== null ? String(bookObj.year).trim() : '';
        const year = yearValue && yearValue !== '0' ? yearValue : undefined;
        const coverUrl = normalizeCoverUrl(bookObj.cover, origin);
        const language = typeof bookObj.language === 'string' && bookObj.language.trim() ? bookObj.language.trim() : undefined;
        if (cleanDesc) result.description = cleanDesc;
        if (publisher) result.publisher = publisher;
        if (year) result.year = year;
        if (coverUrl) result.coverUrl = coverUrl;
        if (language) result.language = language;
        const embeddedFormats = Array.isArray(bookObj.formats) ? parseZLibraryBookFormatsResponse({ formats: bookObj.formats }) : [];
        if (embeddedFormats.length > 0) {
          result.formats = embeddedFormats;
        }
      }
    }

    if (formatsSettled.status === 'fulfilled' && formatsSettled.value.status >= 200 && formatsSettled.value.status < 300) {
      const fetchedFormats = parseZLibraryBookFormatsResponse(formatsSettled.value.data);
      if (fetchedFormats.length > 0) {
        result.formats = mergeZLibraryFormatOptions(result.formats, fetchedFormats);
      }
    }

    return result;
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
    connectTimeout: 10000,
    readTimeout: 18000,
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

export const ZLIBRARY_LARGE_PDF_BYTES = 50 * 1024 * 1024;

export function parseZLibraryFileSizeBytes(item: Pick<ZLibraryBookItem, 'fileSizeLabel' | 'fileSizeBytes'>): number {
  if (typeof item.fileSizeBytes === 'number' && Number.isFinite(item.fileSizeBytes) && item.fileSizeBytes > 0) {
    return item.fileSizeBytes;
  }
  const label = (item.fileSizeLabel || '').trim().toUpperCase().replace(',', '.');
  const match = label.match(/(\d+(?:\.\d+)?)\s*(KB|MB|GB|B)\b/);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  switch (match[2]) {
    case 'GB':
      return Math.round(value * 1024 * 1024 * 1024);
    case 'MB':
      return Math.round(value * 1024 * 1024);
    case 'KB':
      return Math.round(value * 1024);
    default:
      return Math.round(value);
  }
}

export function isLargeZLibraryPdf(item: Pick<ZLibraryBookItem, 'format' | 'fileSizeLabel' | 'fileSizeBytes'>): boolean {
  if (item.format !== 'pdf') return false;
  return parseZLibraryFileSizeBytes(item) >= ZLIBRARY_LARGE_PDF_BYTES;
}

export async function cancelZLibraryDownload(requestId: string): Promise<void> {
  const cleanId = requestId.trim();
  if (!cleanId) return;
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
  try {
    await EbookFolderPicker.cancelDownload({ requestId: cleanId });
  } catch (err) {
    log.debug('[ZLibrary] Không thể gửi yêu cầu hủy tải:', err);
  }
}

export async function downloadZLibraryBookToFolder(options: {
  config: ZLibraryConfig;
  item: ZLibraryBookItem;
  folderUri: string;
  requestId?: string;
  signal?: AbortSignal;
  onProgress?: (progress: ZLibraryDownloadProgress) => void;
  onAccountSwitch?: (account: ZLibraryAccount, reason: string) => void;
}): Promise<ZLibraryDownloadResult> {
  const { config, item, folderUri, onProgress, onAccountSwitch, signal } = options;
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    throw new Error('Tính năng tải trực tiếp vào thư mục ebook chỉ khả dụng trên Android APK.');
  }
  if (!folderUri.trim()) {
    throw new Error('Chưa gắn thư mục ebook trên thiết bị. Hãy chọn thư mục trong Cài đặt.');
  }
  const candidates = getZLibraryDownloadCandidates(config);
  if (candidates.length === 0) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }
  if (signal?.aborted) {
    throw new Error('Đã hủy tải sách.');
  }

  const fileName = sanitizeDownloadFileName(item.title, item.author, item.format);
  const requestId = options.requestId?.trim() || `zlib_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = Date.now();
  const originalActiveId = config.remixUserId.trim();
  let workingConfig = config;
  let retryCount = 0;
  let progressListener: PluginListenerHandle | null = null;
  let disposed = false;
  const handleAbort = () => {
    void cancelZLibraryDownload(requestId);
  };
  if (signal) {
    signal.addEventListener('abort', handleAbort, { once: true });
  }

  try {
    if (onProgress) {
      progressListener = await EbookFolderPicker.addListener('ebookDownloadProgress', (event) => {
        if (disposed || event.requestId !== requestId) return;
        onProgress({
          downloadedBytes: event.downloadedBytes,
          totalBytes: event.totalBytes,
          percent: event.percent,
          ...(typeof event.saving === 'boolean' ? { saving: event.saving } : {}),
        });
      });
    }

    let lastQuotaError: unknown = null;

    for (let accountIdx = 0; accountIdx < candidates.length; accountIdx += 1) {
      const candidate = candidates[accountIdx];
      const switchedFromOriginal = candidate.remixUserId !== originalActiveId;
      const candidateConfig: ZLibraryConfig = {
        ...workingConfig,
        remixUserId: candidate.remixUserId,
        remixUserKey: candidate.remixUserKey,
        email: candidate.email,
      };

      if (signal?.aborted) {
        throw new Error('Đã hủy tải sách.');
      }

      if (accountIdx > 0 || (switchedFromOriginal && accountIdx === 0)) {
        log.info('[ZLibrary] event=download_account_switch', {
          requestId,
          externalSourceId: item.externalSourceId,
          accountIndex: accountIdx,
          totalAccounts: candidates.length,
        });
        onAccountSwitch?.(
          candidate,
          accountIdx > 0
            ? 'Tài khoản trước đã hết lượt tải trong ngày'
            : 'Tài khoản hiện tại đã hết lượt tải hôm nay',
        );
      }

      try {
        let downloadUrl = await resolveZLibraryDownloadUrl(candidateConfig, item);
        if (signal?.aborted) {
          throw new Error('Đã hủy tải sách.');
        }
        onProgress?.({
          downloadedBytes: 0,
          totalBytes: 0,
          percent: 5,
          saving: false,
        });
        log.info('[ZLibrary] event=download_start', {
          requestId,
          externalSourceId: item.externalSourceId,
          format: item.format,
          fileName,
          mirror: new URL(downloadUrl).origin,
          accountIndex: accountIdx,
        });

        let result: DownloadEbookToFolderResult | null = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (signal?.aborted) {
            throw new Error('Đã hủy tải sách.');
          }
          try {
            result = await EbookFolderPicker.downloadEbookToFolder({
              uri: folderUri,
              downloadUrl,
              fileName,
              expectedFormat: item.format,
              requestId,
              cookieHeader: buildCookieHeader(candidateConfig),
              headers: {
                'remix-userid': candidate.remixUserId.trim(),
                'remix-userkey': candidate.remixUserKey.trim(),
              },
            });
            break;
          } catch (error) {
            if (signal?.aborted || /đã hủy tải/i.test(String(error))) {
              throw new Error('Đã hủy tải sách.');
            }
            if (isZLibraryQuotaError(error)) {
              throw error;
            }
            if (attempt !== 0 || !isRetryableZLibraryError(error)) throw error;
            retryCount += 1;
            log.info('[ZLibrary] Lỗi tải file tạm thời; đang thử lại một lần.', {
              event: 'download_retry',
              requestId,
              retryCount,
              mirror: new URL(downloadUrl).origin,
              ...getZLibraryErrorLogMetadata(error),
            });
            try {
              const refreshedUrl = await resolveZLibraryDownloadUrl(candidateConfig, item);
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
              if (isZLibraryQuotaError(refreshError)) throw refreshError;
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

        if (switchedFromOriginal) {
          workingConfig = setActiveZLibraryAccount(workingConfig, candidate.remixUserId);
          saveZLibraryConfig(workingConfig, { notify: false });
        }

        recordZLibraryDownloadHistory(item);
        log.info('[ZLibrary] event=download_complete', {
          requestId,
          externalSourceId: item.externalSourceId,
          fileName: result.fileName,
          sizeBytes: result.sizeBytes,
          retryCount,
          switchedAccount: switchedFromOriginal,
          durationMs: Date.now() - startedAt,
        });
        return {
          ...result,
          usedAccountId: candidate.remixUserId,
          usedAccountEmail: candidate.email,
          switchedAccount: switchedFromOriginal,
        };
      } catch (error) {
        if (signal?.aborted || /đã hủy tải/i.test(String(error))) {
          throw new Error('Đã hủy tải sách.');
        }
        if (isConfirmedZLibraryAccountQuotaError(error)) {
          lastQuotaError = error;
          workingConfig = markZLibraryAccountExhausted(workingConfig, candidate.remixUserId);
          saveZLibraryConfig(workingConfig, { notify: false });
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent(ZLIBRARY_QUOTA_CHANGED_EVENT));
          }
          if (accountIdx + 1 < candidates.length) {
            continue;
          }
        } else if (isZLibraryQuotaError(error)) {
          let verifiedExhausted = false;
          try {
            const verifiedQuota = await fetchZLibraryProfile(candidateConfig);
            workingConfig = applyQuotaToZLibraryAccount(
              workingConfig,
              candidate.remixUserId,
              verifiedQuota,
            );
            saveZLibraryConfig(workingConfig, { notify: false });
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
              window.dispatchEvent(new CustomEvent(ZLIBRARY_QUOTA_CHANGED_EVENT));
            }
            if (typeof verifiedQuota.remaining === 'number' && verifiedQuota.remaining <= 0) {
              verifiedExhausted = true;
            }
          } catch {
            // Mirror/proxy 429 on profile cannot verify account quota; never falsely mark account exhausted.
          }
          if (verifiedExhausted) {
            lastQuotaError = error;
            if (accountIdx + 1 < candidates.length) {
              continue;
            }
          }
        }
        throw error;
      }
    }

    throw lastQuotaError ?? new Error('Tất cả tài khoản Z-Library đều đã hết lượt tải trong ngày.');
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
    if (signal) {
      signal.removeEventListener('abort', handleAbort);
    }
    if (progressListener) {
      progressListener.remove().catch((err) => {
        log.warn('[ZLibrary] Không thể đóng listener tiến trình tải:', err);
      });
    }
  }
}
