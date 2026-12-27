import { log } from '../utils/logger';
import { BookRecord, ConsensusRule, NormalizeFieldKey, RuleSignal, RuleType } from '../types';
import { extractBookMetadata, removeVietnameseTones } from '../utils/fuzzyMatcher';
import { saveMasterSyncStateToGoogleSheet, readMasterSyncStateFromGoogleSheet } from './driveSyncService';
import { CURRENT_APP_VERSION } from '../version';
import { createSafeRegex } from '../utils/safeRegex';
import { isMetadataNotFound } from '../utils/metadataSentinel';
import { getMissingAiFields, markAiFieldsComplete } from '../utils/normalizationProgress';

export const LEARNED_RULES_STORAGE_KEY = 'library_learned_rules_v1';
export const PENDING_RULE_UPDATES_STORAGE_KEY = 'library_pending_rule_updates_v1';
export const DISABLED_LOCAL_RULES_STORAGE_KEY = 'library_disabled_local_rules_v1';
export const CLOUD_COMMUNITY_DOC_PATH = 'community_knowledge/consensus_rules_v1';
export const CURATION_RULES_UPDATED_EVENT = 'khosach:curation-rules-updated';
export const SEMANTIC_AI_GUIDELINE_PATTERN = 'SEMANTIC_AI_GUIDELINE';

const MAX_CLOUD_RULES = 500;
const MAX_PATTERN_LENGTH = 240;
const MAX_EXAMPLE_LENGTH = 120;

const SOURCE_TAG_PATTERN = '\\s*[\\(\\[]\\s*(z-lib|z-library|zlib|pdfdrive|libgen|ebook|epub|pdf|mobi|azw3|full)\\s*[\\)\\]]\\s*$';
const ENGLISH_PAREN_PATTERN = '\\s*\\([^)]*[A-Za-z]{3,}[^)]*\\)$';
const AUTHOR_PREFIX_PATTERN = '^(BS\\.|ThS\\.|TS\\.|GS\\.|PGS\\.|PGS\\.TS\\.|TS\\.BS\\.|Bác sĩ|Thạc sĩ|Tiến sĩ|Giáo sư|Phó giáo sư)\\s+';
const AUTHOR_EDITORIAL_PATTERN = '\\s*\\((chủ biên|biên dịch|dịch giả|tuyển chọn|biên soạn|hiệu đính|cb)\\)$';
const EDITION_YEAR_PATTERN = '(tái bản|ấn bản|lần thứ|edition|revised|19\\d{2}|20\\d{2})';
const SUBTITLE_PATTERN = ':\\s*.+';

const DANGEROUS_PATTERNS = new Set(['.*', '.+', '^.*$', '^.+$', '\\s*', '^\\s*$', '.', '\\w+', '\\d+']);

async function loadCommunityFirestoreDependencies() {
  const [firestore, database] = await Promise.all([
    import('firebase/firestore'),
    import('./firebaseDb'),
  ]);
  return { ...firestore, ...database };
}

let hasCheckedCloudRulesThisSession = false;

/**
 * Bộ quy tắc cốt lõi mặc định đã kiểm định cho sách tiếng Việt (Baseline Rules).
 * Áp dụng ngay không cần vote xác nhận; có thể bật/tắt bằng cập nhật updatedAt mới hơn.
 */
export const DEFAULT_BASELINE_RULES: ConsensusRule[] = [
  {
    id: 'rule_author_prefix_strip',
    type: 'AUTHOR_PREFIX_STRIP',
    title: 'Xóa danh xưng học hàm trước tên tác giả',
    description: 'Tự động lược bỏ các tiền tố học hàm như BS., ThS., TS., GS., PGS., Bác sĩ, Thạc sĩ trước tên tác giả',
    targetField: 'author',
    pattern: AUTHOR_PREFIX_PATTERN,
    action: 'STRIP',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.98,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'TS. Nguyễn Văn A → Nguyễn Văn A',
  },
  {
    id: 'rule_author_editorial_strip',
    type: 'AUTHOR_EDITORIAL_STRIP',
    title: 'Xóa vai trò phụ chú biên soạn sau tên tác giả',
    description: 'Xóa phần phụ chú trong ngoặc đơn như (Chủ biên), (Biên dịch), (Dịch giả), (Biên soạn) ở cuối tên tác giả',
    targetField: 'author',
    pattern: AUTHOR_EDITORIAL_PATTERN,
    action: 'STRIP',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.95,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'Trần B (Chủ biên) → Trần B',
  },
  {
    id: 'rule_volume_disambiguation',
    type: 'VOLUME_DISAMBIGUATION',
    title: 'Phân biệt các tập độc lập của cùng bộ sách',
    description: 'Hai cuốn sách có cùng tựa đề gốc nhưng khác số tập (Tập 1, Tập 2, Vol 1, Vol 2) là tác phẩm riêng biệt, không gộp trùng',
    targetField: 'pair',
    pattern: 'SAME_TITLE_DIFFERENT_VOLUME',
    action: 'MARK_DISTINCT',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.99,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'Dế Mèn Tập 1 ≠ Dế Mèn Tập 2',
  },
  {
    id: 'rule_subtitle_preserve',
    type: 'SUBTITLE_PRESERVE',
    title: 'Bảo toàn phụ đề sau dấu hai chấm',
    description: 'Giữ nguyên phần phụ đề sau dấu hai chấm (:) khi chuẩn hóa tiêu đề sách',
    targetField: 'title',
    pattern: SUBTITLE_PATTERN,
    action: 'PRESERVE',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.92,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'Sapiens: Lược sử loài người',
  },
  {
    id: 'rule_strip_source_tags',
    type: 'TITLE_TAG_STRIP',
    title: 'Xóa nhãn nguồn tải / định dạng cuối tên sách',
    description: 'Tự động xóa các nhãn thừa ở cuối tên sách như (Z-Library), [EPUB], [PDF], (PDFDrive), (Libgen)',
    targetField: 'title',
    pattern: SOURCE_TAG_PATTERN,
    action: 'STRIP',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.99,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'Nhà Giả Kim (Z-Library) → Nhà Giả Kim',
  },
  {
    id: 'rule_title_punctuation_clean',
    type: 'TITLE_PUNCTUATION_CLEAN',
    title: 'Làm sạch dấu câu và khoảng trắng thừa ở tên sách',
    description: 'Chuẩn hóa dấu gạch dưới thành khoảng trắng, gộp khoảng trắng kép và bỏ dấu chấm/gạch nối thừa ở cuối tên sách',
    targetField: 'title',
    pattern: 'COLLAPSE_PUNCTUATION',
    action: 'COLLAPSE_PUNCTUATION',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.97,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'Đắc_Nhân_Tâm... → Đắc Nhân Tâm',
  },
  {
    id: 'rule_cat_keyword_kinhte',
    type: 'CATEGORY_KEYWORD_MAP',
    title: 'Nhận diện sách Kinh tế qua từ khóa tiêu đề',
    description: 'Gán thể loại Kinh Tế khi tiêu đề chứa từ khóa kinh tế, đầu tư, chứng khoán, tài chính, doanh nghiệp',
    targetField: 'category',
    pattern: '(kinh tế|đầu tư|chứng khoán|tài chính|doanh nghiệp|marketing)',
    action: 'SET_CATEGORY',
    value: 'Kinh Tế',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.91,
    updatedAt: 1740000000000,
    enabled: true,
  },
  {
    id: 'rule_cat_keyword_trinhtham',
    type: 'CATEGORY_KEYWORD_MAP',
    title: 'Nhận diện sách Trinh thám qua từ khóa tiêu đề',
    description: 'Gán thể loại Trinh thám khi tiêu đề chứa từ khóa trinh thám, vụ án, phá án, conan, holmes, sát nhân',
    targetField: 'category',
    pattern: '(trinh thám|vụ án|phá án|conan|holmes|sát nhân|kẻ sát nhân|thám tử)',
    action: 'SET_CATEGORY',
    value: 'Văn học - Trinh thám',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.93,
    updatedAt: 1740000000000,
    enabled: true,
  },
  {
    id: 'rule_strip_english_parenthetical_titles',
    type: 'TITLE_CLEAN_ENGLISH',
    title: 'Loại bỏ tên tiếng Anh trong ngoặc đơn ở sách tiếng Việt',
    description: 'Tự động lược bỏ phần dịch tên tiếng Anh đặt trong ngoặc đơn sau tên sách tiếng Việt (ví dụ: Phải sống (To live) → Phải sống)',
    targetField: 'title',
    pattern: ENGLISH_PAREN_PATTERN,
    action: 'STRIP',
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.98,
    updatedAt: 1740000000000,
    enabled: true,
    example: 'Phải sống (To Live) → Phải sống',
  },
];

function notifyRulesUpdated(): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(CURATION_RULES_UPDATED_EVENT));
    }
  } catch {
    // ignore in non-browser tests
  }
}

export function isSafeLearnedRule(rule: unknown): rule is ConsensusRule {
  if (!rule || typeof rule !== 'object') return false;
  const r = rule as Partial<ConsensusRule>;
  if (typeof r.id !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(r.id)) return false;
  if (typeof r.type !== 'string' || r.type.length === 0 || r.type.length > 64) return false;
  if (typeof r.title !== 'string' || r.title.trim().length === 0 || r.title.length > 160) return false;
  if (typeof r.description !== 'string' || r.description.length > 400) return false;
  if (!['title', 'author', 'category', 'publisher', 'pair'].includes(String(r.targetField))) return false;
  if (typeof r.pattern !== 'string' || r.pattern.trim().length === 0 || r.pattern.length > MAX_PATTERN_LENGTH) {
    return false;
  }
  const trimmedPattern = r.pattern.trim();
  if (DANGEROUS_PATTERNS.has(trimmedPattern)) return false;
  if (r.action === 'AI_GUIDELINE') {
    if (r.description.trim().length === 0) return false;
  } else if (
    r.action === 'STRIP' ||
    r.action === 'REPLACE' ||
    r.action === 'SET_CATEGORY' ||
    r.action === 'PRESERVE'
  ) {
    if (
      trimmedPattern !== 'SAME_TITLE_DIFFERENT_VOLUME' &&
      trimmedPattern !== 'SAME_TITLE_DIFFERENT_EDITION' &&
      trimmedPattern !== 'COLLAPSE_PUNCTUATION' &&
      trimmedPattern !== 'AUTHOR_COMMA_INVERT' &&
      trimmedPattern !== 'TITLE_CASE_CONVERT' &&
      trimmedPattern !== SEMANTIC_AI_GUIDELINE_PATTERN
    ) {
      const re = createSafeRegex(trimmedPattern);
      if (!re) return false;
      // Tuyệt đối chặn regex khớp chuỗi rỗng
      try {
        if (re.test('')) return false;
      } catch {
        return false;
      }
    }
    if (r.action === 'SET_CATEGORY' && (typeof r.value !== 'string' || r.value.trim().length === 0)) {
      return false;
    }
  }
  if (r.example !== undefined && (typeof r.example !== 'string' || r.example.length > MAX_EXAMPLE_LENGTH)) {
    return false;
  }
  if (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt) || r.updatedAt <= 0) return false;
  return true;
}

function sanitizeRule(rule: ConsensusRule): ConsensusRule {
  return {
    id: rule.id,
    type: rule.type,
    title: rule.title.trim().slice(0, 160),
    description: rule.description.trim().slice(0, 400),
    targetField: rule.targetField,
    pattern: rule.pattern.trim().slice(0, MAX_PATTERN_LENGTH),
    action: rule.action,
    ...(rule.value !== undefined ? { value: String(rule.value).slice(0, 120) } : {}),
    source: rule.source === 'COMMUNITY' ? 'COMMUNITY' : 'USER_LOCAL',
    voteCount: Number.isFinite(rule.voteCount) ? Math.max(1, Math.floor(rule.voteCount)) : 1,
    confidenceRate: Number.isFinite(rule.confidenceRate) ? Math.min(1, Math.max(0, rule.confidenceRate)) : 0.95,
    updatedAt: Math.floor(rule.updatedAt),
    enabled: rule.enabled !== false,
    ...(rule.lastSignal ? { lastSignal: rule.lastSignal } : {}),
    ...(rule.example ? { example: rule.example.slice(0, MAX_EXAMPLE_LENGTH) } : {}),
  };
}

function mergeRulesByLatestUpdatedAt(...lists: ConsensusRule[][]): ConsensusRule[] {
  const map = new Map<string, ConsensusRule>();
  for (const list of lists) {
    for (const raw of list) {
      if (!isSafeLearnedRule(raw)) continue;
      const rule = sanitizeRule(raw);
      const existing = map.get(rule.id);
      if (!existing || rule.updatedAt > existing.updatedAt) {
        map.set(rule.id, rule);
      } else if (rule.updatedAt === existing.updatedAt && rule.source === 'COMMUNITY' && existing.source !== 'COMMUNITY') {
        map.set(rule.id, rule);
      }
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CLOUD_RULES);
}

function readStoredRules(): ConsensusRule[] {
  try {
    const raw = localStorage.getItem(LEARNED_RULES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isSafeLearnedRule) : [];
  } catch {
    return [];
  }
}

export function getDisabledLocalRuleIds(): string[] {
  try {
    const raw = localStorage.getItem(DISABLED_LOCAL_RULES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  } catch {
    return [];
  }
}

export function setLocalRuleDisabled(ruleId: string, disabled: boolean): string[] {
  const current = new Set(getDisabledLocalRuleIds());
  if (disabled) current.add(ruleId);
  else current.delete(ruleId);
  const next = Array.from(current);
  try {
    localStorage.setItem(DISABLED_LOCAL_RULES_STORAGE_KEY, JSON.stringify(next));
  } catch (err) {
    log.warn('[CurationLearning] Không thể lưu trạng thái bật/tắt quy tắc cục bộ:', err);
  }
  notifyRulesUpdated();
  return next;
}

function readPendingRuleUpdates(): Map<string, ConsensusRule> {
  const map = new Map<string, ConsensusRule>();
  try {
    const raw = localStorage.getItem(PENDING_RULE_UPDATES_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const r of parsed) {
        if (isSafeLearnedRule(r)) {
          const clean = sanitizeRule(r);
          const existing = map.get(clean.id);
          if (!existing || clean.updatedAt >= existing.updatedAt) {
            map.set(clean.id, clean);
          }
        }
      }
    }
  } catch {
    // ignore corrupt queue
  }
  return map;
}

function writePendingRuleUpdates(map: Map<string, ConsensusRule>): void {
  try {
    const items = Array.from(map.values()).slice(0, MAX_CLOUD_RULES);
    if (items.length === 0) {
      localStorage.removeItem(PENDING_RULE_UPDATES_STORAGE_KEY);
    } else {
      localStorage.setItem(PENDING_RULE_UPDATES_STORAGE_KEY, JSON.stringify(items));
    }
  } catch (err) {
    log.warn('[CurationLearning] Lỗi lưu hàng đợi quy tắc chờ đồng bộ:', err);
  }
}

function enqueuePendingRuleUpdates(rules: ConsensusRule[]): void {
  if (rules.length === 0) return;
  const pending = readPendingRuleUpdates();
  for (const r of rules) {
    if (!isSafeLearnedRule(r)) continue;
    const clean = sanitizeRule(r);
    const existing = pending.get(clean.id);
    if (!existing || clean.updatedAt >= existing.updatedAt) {
      pending.set(clean.id, clean);
    }
  }
  writePendingRuleUpdates(pending);
}

/**
 * Đọc toàn bộ quy tắc đã biết (kể cả quy tắc đã tắt) để hiển thị trong bảng Cài đặt.
 */
export function getAllKnownRules(): ConsensusRule[] {
  return mergeRulesByLatestUpdatedAt(DEFAULT_BASELINE_RULES, readStoredRules());
}

/**
 * Đọc danh sách quy tắc đang có hiệu lực (KHÔNG cần vote xác nhận — mọi quy tắc enabled !== false đều áp dụng ngay).
 * Tự động loại các quy tắc đã bị tắt bởi cập nhật mới nhất hoặc bị người dùng tạm tắt cục bộ.
 */
export function getActiveLearnedRules(options?: { includeDisabled?: boolean }): ConsensusRule[] {
  const all = getAllKnownRules();
  if (options?.includeDisabled) return all;
  const disabledLocal = new Set(getDisabledLocalRuleIds());
  return all.filter((rule) => rule.enabled !== false && !disabledLocal.has(rule.id));
}

export function saveLearnedRulesLocally(rules: ConsensusRule[]): void {
  try {
    const clean = mergeRulesByLatestUpdatedAt(rules);
    localStorage.setItem(LEARNED_RULES_STORAGE_KEY, JSON.stringify(clean));
    notifyRulesUpdated();
  } catch (err) {
    log.warn('[CurationLearning] Lỗi lưu rules vào localStorage:', err);
  }
}

export async function syncLearnedRulesToSheetConfig(
  accessToken: string,
  spreadsheetId: string,
  rules: ConsensusRule[],
): Promise<boolean> {
  try {
    if (!accessToken || !spreadsheetId) return false;
    const syncState = await readMasterSyncStateFromGoogleSheet(accessToken, spreadsheetId);
    if (!syncState) return false;

    const existingMeta = syncState.metadata;
    const customSettings = {
      ...(existingMeta.customSettings || {}),
      learnedRules: rules,
      learnedRulesUpdatedAt: Date.now(),
    };

    const ok = await saveMasterSyncStateToGoogleSheet(accessToken, spreadsheetId, {
      ...existingMeta,
      customSettings,
      members: syncState.members || [],
      updatedAt: new Date().toISOString(),
    });

    if (ok) {
      log.info(`[CurationLearning] Đã lưu ${rules.length} quy tắc vào tab __CONFIG__ của Google Sheet.`);
    }
    return ok;
  } catch (err) {
    log.warn('[CurationLearning] syncLearnedRulesToSheetConfig lỗi:', err);
    return false;
  }
}

export interface ProposalInputItem {
  originalTitle: string;
  proposedTitle: string;
  initialAiTitle?: string;
  titleChanged?: boolean;
  originalAuthor: string;
  proposedAuthor: string;
  initialAiAuthor?: string;
  authorChanged?: boolean;
  category?: string;
  publisher?: string;
  selected: boolean;
}

function isLikelyTitleCase(value: string): boolean {
  const words = value.split(/\s+/).filter((w) => /[A-Za-zÀ-ỹ]/.test(w));
  if (words.length < 2) return false;
  const capitalized = words.filter((w) => w[0] === w[0].toLocaleUpperCase('vi-VN'));
  return capitalized.length >= Math.ceil(words.length * 0.7);
}

function isAllUpperOrLower(value: string): boolean {
  const letters = value.replace(/[^A-Za-zÀ-ỹ]/g, '');
  if (letters.length < 4) return false;
  return letters === letters.toLocaleUpperCase('vi-VN') || letters === letters.toLocaleLowerCase('vi-VN');
}

function isInvertedAuthorSwap(original: string, target: string): boolean {
  const parts = original.split(',');
  if (parts.length !== 2) return false;
  const left = parts[0].trim();
  const right = parts[1].trim();
  if (!left || !right) return false;
  if (left.split(/\s+/).length > 3 || right.split(/\s+/).length > 3) return false;
  return normalizePlain(target) === normalizePlain(`${right} ${left}`);
}

function normalizePlain(text: string): string {
  return removeVietnameseTones(text).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function hasTrailingSourceTag(text: string): boolean {
  const re = createSafeRegex(SOURCE_TAG_PATTERN);
  return Boolean(re && re.test(text));
}

function hasTrailingEnglishParen(text: string): boolean {
  const re = createSafeRegex(ENGLISH_PAREN_PATTERN);
  return Boolean(re && re.test(text));
}

function hasAuthorPrefix(text: string): boolean {
  const re = createSafeRegex(AUTHOR_PREFIX_PATTERN);
  return Boolean(re && re.test(text));
}

function hasAuthorEditorial(text: string): boolean {
  const re = createSafeRegex(AUTHOR_EDITORIAL_PATTERN);
  return Boolean(re && re.test(text));
}

function hasPunctuationDirt(text: string): boolean {
  return /_|\s{2,}|(?:\.{2,}|[-–—,;:.]+)$/.test(text);
}

function buildRule(
  base: Omit<ConsensusRule, 'source' | 'voteCount' | 'confidenceRate' | 'updatedAt'>,
  now: number,
  enabled: boolean,
  lastSignal: RuleSignal,
  example?: string,
): ConsensusRule {
  return sanitizeRule({
    ...base,
    source: 'USER_LOCAL',
    voteCount: 1,
    confidenceRate: enabled ? 0.96 : 0.5,
    updatedAt: now,
    enabled,
    lastSignal,
    ...(example ? { example: example.slice(0, MAX_EXAMPLE_LENGTH) } : {}),
  });
}

function inferGeneralRulesFromChange(
  origTitle: string,
  targetTitle: string,
  origAuthor: string,
  targetAuthor: string,
  signal: RuleSignal,
  now: number,
  category?: string,
): ConsensusRule[] {
  const rules: ConsensusRule[] = [];
  const titleChanged = origTitle !== targetTitle && targetTitle.length > 0;
  const authorChanged = origAuthor !== targetAuthor && targetAuthor.length > 0;

  // 1. Tiền tố học hàm tác giả
  if (authorChanged && hasAuthorPrefix(origAuthor) && !hasAuthorPrefix(targetAuthor)) {
    rules.push(buildRule({
      id: 'rule_author_prefix_strip',
      type: 'AUTHOR_PREFIX_STRIP',
      title: 'Xóa danh xưng học hàm trước tên tác giả',
      description: 'Tự động lược bỏ các tiền tố học hàm như BS., ThS., TS., GS., PGS., Bác sĩ, Thạc sĩ trước tên tác giả',
      targetField: 'author',
      pattern: AUTHOR_PREFIX_PATTERN,
      action: 'STRIP',
    }, now, true, signal, `${origAuthor} → ${targetAuthor}`));
  }

  // 2. Vai trò biên soạn/dịch giả trong ngoặc ở tác giả
  if (authorChanged && hasAuthorEditorial(origAuthor) && !hasAuthorEditorial(targetAuthor)) {
    rules.push(buildRule({
      id: 'rule_author_editorial_strip',
      type: 'AUTHOR_EDITORIAL_STRIP',
      title: 'Xóa vai trò phụ chú biên soạn sau tên tác giả',
      description: 'Xóa phần phụ chú trong ngoặc đơn như (Chủ biên), (Biên dịch), (Dịch giả), (Biên soạn) ở cuối tên tác giả',
      targetField: 'author',
      pattern: AUTHOR_EDITORIAL_PATTERN,
      action: 'STRIP',
    }, now, true, signal, `${origAuthor} → ${targetAuthor}`));
  }

  // 3. Đảo thứ tự "Họ, Tên" -> "Tên Họ"
  if (authorChanged && isInvertedAuthorSwap(origAuthor, targetAuthor)) {
    rules.push(buildRule({
      id: 'rule_author_order_normalize',
      type: 'AUTHOR_ORDER_NORMALIZE',
      title: 'Đảo thứ tự tên tác giả dạng "Họ, Tên"',
      description: 'Chuẩn hóa tên tác giả đơn viết ngược dạng "Họ, Tên" thành "Tên Họ"',
      targetField: 'author',
      pattern: 'AUTHOR_COMMA_INVERT',
      action: 'NORMALIZE_AUTHOR_ORDER',
    }, now, true, signal, `${origAuthor} → ${targetAuthor}`));
  }

  // 4. Làm sạch dấu câu / khoảng trắng thừa ở tác giả
  if (authorChanged && hasPunctuationDirt(origAuthor) && !hasPunctuationDirt(targetAuthor)) {
    rules.push(buildRule({
      id: 'rule_author_punctuation_clean',
      type: 'TITLE_PUNCTUATION_CLEAN',
      title: 'Làm sạch dấu câu và khoảng trắng thừa ở tác giả',
      description: 'Gộp khoảng trắng kép và bỏ dấu chấm/gạch nối thừa ở cuối tên tác giả',
      targetField: 'author',
      pattern: 'COLLAPSE_PUNCTUATION',
      action: 'COLLAPSE_PUNCTUATION',
    }, now, true, signal, `${origAuthor} → ${targetAuthor}`));
  }

  // 5. Loại bỏ nhãn nguồn tải / định dạng cuối tên sách (Z-Library, EPUB, PDF...)
  if (titleChanged && hasTrailingSourceTag(origTitle) && !hasTrailingSourceTag(targetTitle)) {
    rules.push(buildRule({
      id: 'rule_strip_source_tags',
      type: 'TITLE_TAG_STRIP',
      title: 'Xóa nhãn nguồn tải / định dạng cuối tên sách',
      description: 'Tự động xóa các nhãn thừa ở cuối tên sách như (Z-Library), [EPUB], [PDF], (PDFDrive), (Libgen)',
      targetField: 'title',
      pattern: SOURCE_TAG_PATTERN,
      action: 'STRIP',
    }, now, true, signal, `${origTitle} → ${targetTitle}`));
  }

  // 6. Loại bỏ tên tiếng Anh trong ngoặc đơn (đã sửa lỗi điều kiện ngược!)
  if (titleChanged && hasTrailingEnglishParen(origTitle) && !hasTrailingEnglishParen(targetTitle)) {
    rules.push(buildRule({
      id: 'rule_strip_english_parenthetical_titles',
      type: 'TITLE_CLEAN_ENGLISH',
      title: 'Loại bỏ tên tiếng Anh trong ngoặc đơn ở sách tiếng Việt',
      description: 'Tự động lược bỏ phần dịch tên tiếng Anh đặt trong ngoặc đơn sau tên sách tiếng Việt',
      targetField: 'title',
      pattern: ENGLISH_PAREN_PATTERN,
      action: 'STRIP',
    }, now, true, signal, `${origTitle} → ${targetTitle}`));
  }

  // 7. Bảo toàn phụ đề sau dấu hai chấm
  if (origTitle.includes(':') && targetTitle.includes(':')) {
    rules.push(buildRule({
      id: 'rule_subtitle_preserve',
      type: 'SUBTITLE_PRESERVE',
      title: 'Bảo toàn phụ đề sau dấu hai chấm',
      description: 'Giữ nguyên phần phụ đề sau dấu hai chấm (:) khi chuẩn hóa tiêu đề sách',
      targetField: 'title',
      pattern: SUBTITLE_PATTERN,
      action: 'PRESERVE',
    }, now, true, signal, targetTitle));
  }

  // 8. Làm sạch dấu câu / gạch dưới thừa ở tên sách
  if (titleChanged && hasPunctuationDirt(origTitle) && !hasPunctuationDirt(targetTitle)) {
    rules.push(buildRule({
      id: 'rule_title_punctuation_clean',
      type: 'TITLE_PUNCTUATION_CLEAN',
      title: 'Làm sạch dấu câu và khoảng trắng thừa ở tên sách',
      description: 'Chuẩn hóa dấu gạch dưới thành khoảng trắng, gộp khoảng trắng kép và bỏ dấu chấm/gạch nối thừa ở cuối tên sách',
      targetField: 'title',
      pattern: 'COLLAPSE_PUNCTUATION',
      action: 'COLLAPSE_PUNCTUATION',
    }, now, true, signal, `${origTitle} → ${targetTitle}`));
  }

  // 9. Chuẩn hóa viết hoa kiểu Title Case khi gốc toàn chữ HOA hoặc toàn chữ thường
  if (
    titleChanged &&
    isAllUpperOrLower(origTitle) &&
    isLikelyTitleCase(targetTitle) &&
    normalizePlain(origTitle) === normalizePlain(targetTitle)
  ) {
    rules.push(buildRule({
      id: 'rule_title_case_normalize',
      type: 'TITLE_NORMALIZATION',
      title: 'Chuẩn hóa tên sách từ IN HOA / thường sang chữ hoa đầu từ',
      description: 'Chuyển tên sách bị viết toàn bộ chữ IN HOA hoặc chữ thường sang định dạng dễ đọc hơn',
      targetField: 'title',
      pattern: 'TITLE_CASE_CONVERT',
      action: 'TITLE_CASE',
    }, now, true, signal, `${origTitle} → ${targetTitle}`));
  }

  // 10. Gán thể loại theo từ khóa tiêu đề phổ biến
  if (category && category !== 'Chung') {
    const cleanTitleNoTones = removeVietnameseTones(targetTitle || origTitle).toLowerCase();
    const cleanCatNoTones = removeVietnameseTones(category).toLowerCase();
    if (
      cleanCatNoTones.includes('kinh te') &&
      /(kinh te|dau tu|tai chinh|chung khoan|doanh nghiep)/.test(cleanTitleNoTones)
    ) {
      rules.push(buildRule({
        id: 'rule_cat_keyword_kinhte',
        type: 'CATEGORY_KEYWORD_MAP',
        title: 'Nhận diện sách Kinh tế qua từ khóa tiêu đề',
        description: 'Gán thể loại Kinh Tế khi tiêu đề chứa từ khóa kinh tế, đầu tư, chứng khoán, tài chính, doanh nghiệp',
        targetField: 'category',
        pattern: '(kinh tế|đầu tư|chứng khoán|tài chính|doanh nghiệp|marketing)',
        action: 'SET_CATEGORY',
        value: category,
      }, now, true, signal));
    } else if (
      cleanCatNoTones.includes('trinh tham') &&
      /(trinh tham|vu an|pha an|conan|holmes|sat nhan|tham tu)/.test(cleanTitleNoTones)
    ) {
      rules.push(buildRule({
        id: 'rule_cat_keyword_trinhtham',
        type: 'CATEGORY_KEYWORD_MAP',
        title: 'Nhận diện sách Trinh thám qua từ khóa tiêu đề',
        description: 'Gán thể loại Trinh thám khi tiêu đề chứa từ khóa trinh thám, vụ án, phá án, conan, holmes, sát nhân',
        targetField: 'category',
        pattern: '(trinh thám|vụ án|phá án|conan|holmes|sát nhân|kẻ sát nhân|thám tử)',
        action: 'SET_CATEGORY',
        value: category,
      }, now, true, signal));
    } else if (
      (cleanCatNoTones.includes('ky nang') || cleanCatNoTones.includes('tam ly')) &&
      /(ky nang|thoi quen|giao tiep|tu duy|tam ly|hanh phuc)/.test(cleanTitleNoTones)
    ) {
      rules.push(buildRule({
        id: 'rule_cat_keyword_kynang',
        type: 'CATEGORY_KEYWORD_MAP',
        title: 'Nhận diện sách Kỹ năng / Tâm lý qua từ khóa tiêu đề',
        description: 'Gán thể loại Kỹ năng/Tâm lý khi tiêu đề chứa từ khóa kỹ năng, thói quen, giao tiếp, tư duy, tâm lý',
        targetField: 'category',
        pattern: '(kỹ năng|thói quen|giao tiếp|tư duy|tâm lý|hạnh phúc)',
        action: 'SET_CATEGORY',
        value: category,
      }, now, true, signal));
    }
  }

  return rules;
}

/**
 * Thuật toán suy diễn quy tắc tổng quát từ cả 3 tín hiệu thực tế:
 * 1) Bỏ qua (REJECT): tắt các quy tắc đã tạo ra thay đổi bị từ chối và bật quy tắc PRESERVE tương ứng.
 * 2) Duyệt đề xuất AI (APPROVE): rút quy tắc từ chênh lệch gốc -> AI.
 * 3) User tự sửa thành phương án mới (OVERRIDE): rút quy tắc ưu tiên (timestamp mới hơn) từ gốc -> phương án user sửa,
 *    đồng thời tắt quy tắc gây đề xuất AI sai nếu AI đã bỏ sót/xóa sai.
 */
export function synthesizeRulesFromProposals(proposals: ProposalInputItem[]): ConsensusRule[] {
  const resultMap = new Map<string, ConsensusRule>();
  let seq = 0;
  const nextNow = () => Date.now() + seq++;

  const put = (rule: ConsensusRule) => {
    const prev = resultMap.get(rule.id);
    if (!prev || rule.updatedAt >= prev.updatedAt) {
      resultMap.set(rule.id, rule);
    }
  };

  for (const item of proposals) {
    const origTitle = (item.originalTitle || '').trim();
    const propTitle = (item.proposedTitle || '').trim();
    const aiTitle = (item.initialAiTitle ?? item.proposedTitle ?? '').trim();
    const origAuth = (item.originalAuthor || '').trim();
    const propAuth = (item.proposedAuthor || '').trim();
    const aiAuth = (item.initialAiAuthor ?? item.proposedAuthor ?? '').trim();

    if (!item.selected) {
      // Tín hiệu BỎ QUA: giữ nguyên bản gốc -> tắt quy tắc gây ra thay đổi bị từ chối
      const now = nextNow();
      if (hasTrailingEnglishParen(origTitle) && !hasTrailingEnglishParen(aiTitle)) {
        put(buildRule({
          id: 'rule_strip_english_parenthetical_titles',
          type: 'TITLE_CLEAN_ENGLISH',
          title: 'Loại bỏ tên tiếng Anh trong ngoặc đơn ở sách tiếng Việt',
          description: 'Đã tạm tắt do người dùng giữ nguyên phần tên tiếng Anh trong ngoặc đơn',
          targetField: 'title',
          pattern: ENGLISH_PAREN_PATTERN,
          action: 'STRIP',
        }, now, false, 'REJECT', origTitle));
      }
      if (hasAuthorPrefix(origAuth) && !hasAuthorPrefix(aiAuth)) {
        put(buildRule({
          id: 'rule_author_prefix_strip',
          type: 'AUTHOR_PREFIX_STRIP',
          title: 'Xóa danh xưng học hàm trước tên tác giả',
          description: 'Đã tạm tắt do người dùng giữ nguyên danh xưng học hàm trước tên tác giả',
          targetField: 'author',
          pattern: AUTHOR_PREFIX_PATTERN,
          action: 'STRIP',
        }, now, false, 'REJECT', origAuth));
      }
      if (hasAuthorEditorial(origAuth) && !hasAuthorEditorial(aiAuth)) {
        put(buildRule({
          id: 'rule_author_editorial_strip',
          type: 'AUTHOR_EDITORIAL_STRIP',
          title: 'Xóa vai trò phụ chú biên soạn sau tên tác giả',
          description: 'Đã tạm tắt do người dùng giữ nguyên vai trò phụ chú biên soạn ở tác giả',
          targetField: 'author',
          pattern: AUTHOR_EDITORIAL_PATTERN,
          action: 'STRIP',
        }, now, false, 'REJECT', origAuth));
      }
      if (origTitle.includes(':') && !aiTitle.includes(':')) {
        put(buildRule({
          id: 'rule_subtitle_preserve',
          type: 'SUBTITLE_PRESERVE',
          title: 'Bảo toàn phụ đề sau dấu hai chấm',
          description: 'Giữ nguyên phần phụ đề sau dấu hai chấm (:) khi chuẩn hóa tiêu đề sách',
          targetField: 'title',
          pattern: SUBTITLE_PATTERN,
          action: 'PRESERVE',
        }, now, true, 'REJECT', origTitle));
      }
      if (isInvertedAuthorSwap(origAuth, aiAuth)) {
        put(buildRule({
          id: 'rule_author_order_normalize',
          type: 'AUTHOR_ORDER_NORMALIZE',
          title: 'Đảo thứ tự tên tác giả dạng "Họ, Tên"',
          description: 'Đã tạm tắt do người dùng giữ nguyên định dạng tên tác giả có dấu phẩy',
          targetField: 'author',
          pattern: 'AUTHOR_COMMA_INVERT',
          action: 'NORMALIZE_AUTHOR_ORDER',
        }, now, false, 'REJECT', origAuth));
      }
      continue;
    }

    const titleWasOverridden =
      item.initialAiTitle !== undefined && propTitle !== aiTitle && propTitle !== origTitle;
    const authorWasOverridden =
      item.initialAiAuthor !== undefined && propAuth !== aiAuth && propAuth !== origAuth;
    const signal: RuleSignal = titleWasOverridden || authorWasOverridden ? 'OVERRIDE' : 'APPROVE';
    const now = nextNow();

    // Nếu user tự sửa để GIỮ LẠI phần AI đã xóa (ví dụ ngoặc tiếng Anh hoặc phụ đề), đảo chiều quy tắc
    if (titleWasOverridden) {
      if (hasTrailingEnglishParen(origTitle) && !hasTrailingEnglishParen(aiTitle) && hasTrailingEnglishParen(propTitle)) {
        put(buildRule({
          id: 'rule_strip_english_parenthetical_titles',
          type: 'TITLE_CLEAN_ENGLISH',
          title: 'Loại bỏ tên tiếng Anh trong ngoặc đơn ở sách tiếng Việt',
          description: 'Đã tạm tắt do người dùng tự sửa giữ lại phần tiếng Anh trong ngoặc đơn',
          targetField: 'title',
          pattern: ENGLISH_PAREN_PATTERN,
          action: 'STRIP',
        }, now, false, 'OVERRIDE', propTitle));
      }
      if (origTitle.includes(':') && !aiTitle.includes(':') && propTitle.includes(':')) {
        put(buildRule({
          id: 'rule_subtitle_preserve',
          type: 'SUBTITLE_PRESERVE',
          title: 'Bảo toàn phụ đề sau dấu hai chấm',
          description: 'Giữ nguyên phần phụ đề sau dấu hai chấm (:) khi chuẩn hóa tiêu đề sách',
          targetField: 'title',
          pattern: SUBTITLE_PATTERN,
          action: 'PRESERVE',
        }, now, true, 'OVERRIDE', propTitle));
      }
    }

    if (authorWasOverridden) {
      if (hasAuthorPrefix(origAuth) && !hasAuthorPrefix(aiAuth) && hasAuthorPrefix(propAuth)) {
        put(buildRule({
          id: 'rule_author_prefix_strip',
          type: 'AUTHOR_PREFIX_STRIP',
          title: 'Xóa danh xưng học hàm trước tên tác giả',
          description: 'Đã tạm tắt do người dùng tự sửa giữ lại danh xưng học hàm',
          targetField: 'author',
          pattern: AUTHOR_PREFIX_PATTERN,
          action: 'STRIP',
        }, now, false, 'OVERRIDE', propAuth));
      }
      if (hasAuthorEditorial(origAuth) && !hasAuthorEditorial(aiAuth) && hasAuthorEditorial(propAuth)) {
        put(buildRule({
          id: 'rule_author_editorial_strip',
          type: 'AUTHOR_EDITORIAL_STRIP',
          title: 'Xóa vai trò phụ chú biên soạn sau tên tác giả',
          description: 'Đã tạm tắt do người dùng tự sửa giữ lại vai trò biên soạn',
          targetField: 'author',
          pattern: AUTHOR_EDITORIAL_PATTERN,
          action: 'STRIP',
        }, now, false, 'OVERRIDE', propAuth));
      }
    }

    const inferred = inferGeneralRulesFromChange(
      origTitle,
      propTitle,
      origAuth,
      propAuth,
      signal,
      now,
      item.category,
    );
    inferred.forEach(put);
  }

  return Array.from(resultMap.values());
}

/**
 * Trích xuất quy tắc phân biệt (MARK_DISTINCT) khi user chọn giữ nhiều cuốn không trùng.
 */
export function synthesizeRulesFromDuplicateReview(keptBooks: BookRecord[]): ConsensusRule[] {
  const newRules: ConsensusRule[] = [];
  if (keptBooks.length < 2) return newRules;
  const editionRe = createSafeRegex(EDITION_YEAR_PATTERN);
  const now = Date.now();

  let addedVolume = false;
  let addedEdition = false;

  for (let i = 0; i < keptBooks.length; i++) {
    for (let j = i + 1; j < keptBooks.length; j++) {
      const b1 = keptBooks[i];
      const b2 = keptBooks[j];
      const vol1 = extractBookMetadata(b1.title).volume || '';
      const vol2 = extractBookMetadata(b2.title).volume || '';

      if (!addedVolume && vol1 && vol2 && vol1 !== vol2) {
        addedVolume = true;
        newRules.push(buildRule({
          id: 'rule_volume_disambiguation',
          type: 'VOLUME_DISAMBIGUATION',
          title: 'Phân biệt các tập độc lập của cùng bộ sách',
          description: 'Hai cuốn sách có cùng tựa đề gốc nhưng khác số tập là tác phẩm riêng biệt, không gộp trùng',
          targetField: 'pair',
          pattern: 'SAME_TITLE_DIFFERENT_VOLUME',
          action: 'MARK_DISTINCT',
        }, now, true, 'DUPLICATE_KEEP', `${b1.title} ≠ ${b2.title}`));
      }

      if (!addedEdition && editionRe) {
        const m1 = b1.title.match(editionRe)?.[0]?.toLowerCase() || '';
        const m2 = b2.title.match(editionRe)?.[0]?.toLowerCase() || '';
        if (m1 && m2 && m1 !== m2) {
          addedEdition = true;
          newRules.push(buildRule({
            id: 'rule_edition_disambiguation',
            type: 'DUPLICATE_EQUIVALENT_CLEAN',
            title: 'Phân biệt các ấn bản / năm tái bản khác nhau',
            description: 'Giữ riêng biệt khi hai cuốn sách ghi rõ ấn bản hoặc năm xuất bản khác nhau trong tựa đề',
            targetField: 'pair',
            pattern: 'SAME_TITLE_DIFFERENT_EDITION',
            action: 'MARK_DISTINCT',
          }, now + 1, true, 'DUPLICATE_KEEP', `${b1.title} ≠ ${b2.title}`));
        }
      }
    }
  }

  return newRules;
}

/**
 * Trích xuất quy tắc làm sạch / tương đương từ hành động gộp trùng (bản giữ vs các bản bị loại).
 */
export function synthesizeRulesFromDuplicateMerge(
  keptBook: BookRecord,
  removedBooks: BookRecord[],
): ConsensusRule[] {
  const resultMap = new Map<string, ConsensusRule>();
  let seq = 0;
  for (const removed of removedBooks) {
    const inferred = inferGeneralRulesFromChange(
      (removed.title || '').trim(),
      (keptBook.title || '').trim(),
      (removed.author || '').trim(),
      (keptBook.author || '').trim(),
      'DUPLICATE_MERGE',
      Date.now() + seq++,
    );
    for (const rule of inferred) {
      resultMap.set(rule.id, rule);
    }
  }
  return Array.from(resultMap.values());
}

function commitRulesLocallyAndQueue(
  synthesized: ConsensusRule[],
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): { rules: ConsensusRule[]; learnedCount: number } {
  if (synthesized.length === 0) {
    return { rules: getActiveLearnedRules(), learnedCount: 0 };
  }
  const mergedAll = mergeRulesByLatestUpdatedAt(getAllKnownRules(), synthesized);
  saveLearnedRulesLocally(mergedAll);
  enqueuePendingRuleUpdates(synthesized);

  if (sheetContext?.accessToken && sheetContext?.spreadsheetId) {
    syncLearnedRulesToSheetConfig(sheetContext.accessToken, sheetContext.spreadsheetId, mergedAll).catch((e) => {
      log.warn('[CurationLearning] Lưu rules ngầm lên Sheet Config có cảnh báo:', e);
    });
  }

  log.info(`[CurationLearning] Đã cập nhật và nạp nóng ${synthesized.length} quy tắc cộng đồng.`);
  return { rules: getActiveLearnedRules(), learnedCount: synthesized.length };
}

/**
 * Ghi nhận đầy đủ 3 tín hiệu (duyệt AI, bỏ qua, tự sửa), nạp nóng cục bộ và đưa vào hàng đợi đồng bộ Cloud.
 */
export function recordApprovedProposalsAndHotReload(
  proposals: ProposalInputItem[],
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): ConsensusRule[] {
  const synthesized = synthesizeRulesFromProposals(proposals);
  return commitRulesLocallyAndQueue(synthesized, sheetContext).rules;
}

export function recordApprovedProposalsWithCount(
  proposals: ProposalInputItem[],
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): { rules: ConsensusRule[]; learnedCount: number } {
  const synthesized = synthesizeRulesFromProposals(proposals);
  return commitRulesLocallyAndQueue(synthesized, sheetContext);
}

export function recordKeptDuplicatesAndHotReload(
  keptBooks: BookRecord[],
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): ConsensusRule[] {
  const synthesized = synthesizeRulesFromDuplicateReview(keptBooks);
  return commitRulesLocallyAndQueue(synthesized, sheetContext).rules;
}

export function recordMergedDuplicatesAndHotReload(
  keptBook: BookRecord,
  removedBooks: BookRecord[],
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): { rules: ConsensusRule[]; learnedCount: number } {
  const synthesized = synthesizeRulesFromDuplicateMerge(keptBook, removedBooks);
  return commitRulesLocallyAndQueue(synthesized, sheetContext);
}

export function recordMergedDuplicateGroupsAndHotReload(
  merges: Array<{ keptBook: BookRecord; removedBooks: BookRecord[] }>,
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): { rules: ConsensusRule[]; learnedCount: number } {
  if (merges.length === 0) {
    return { rules: getActiveLearnedRules(), learnedCount: 0 };
  }
  const resultMap = new Map<string, ConsensusRule>();
  for (const { keptBook, removedBooks } of merges) {
    if (removedBooks.length === 0) continue;
    const synthesized = synthesizeRulesFromDuplicateMerge(keptBook, removedBooks);
    for (const rule of synthesized) {
      const prev = resultMap.get(rule.id);
      if (!prev || rule.updatedAt >= prev.updatedAt) {
        resultMap.set(rule.id, rule);
      }
    }
  }
  return commitRulesLocallyAndQueue(Array.from(resultMap.values()), sheetContext);
}

export function recordKeptDuplicateGroupsAndHotReload(
  keptGroups: BookRecord[][],
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): ConsensusRule[] {
  if (keptGroups.length === 0) return getActiveLearnedRules();
  const resultMap = new Map<string, ConsensusRule>();
  for (const keptBooks of keptGroups) {
    if (keptBooks.length < 2) continue;
    const synthesized = synthesizeRulesFromDuplicateReview(keptBooks);
    for (const rule of synthesized) {
      const prev = resultMap.get(rule.id);
      if (!prev || rule.updatedAt >= prev.updatedAt) {
        resultMap.set(rule.id, rule);
      }
    }
  }
  return commitRulesLocallyAndQueue(Array.from(resultMap.values()), sheetContext).rules;
}

export interface CustomConsensusRuleDraft {
  id: string;
  type: RuleType;
  title: string;
  description: string;
  targetField: ConsensusRule['targetField'];
  pattern: string;
  action: ConsensusRule['action'];
  value?: string;
  example?: string;
  executionMode: 'hybrid' | 'ai_only';
}

function hashCustomRuleSeed(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

const VALID_CUSTOM_ACTIONS = new Set<ConsensusRule['action']>([
  'STRIP',
  'REPLACE',
  'MARK_DISTINCT',
  'SET_CATEGORY',
  'TITLE_CASE',
  'PRESERVE',
  'NORMALIZE_AUTHOR_ORDER',
  'COLLAPSE_PUNCTUATION',
  'MERGE_EQUIVALENT',
  'AI_GUIDELINE',
]);

const VALID_TARGET_FIELDS = new Set<ConsensusRule['targetField']>([
  'title',
  'author',
  'category',
  'publisher',
  'pair',
]);

/**
 * Chuẩn hóa & kiểm định an toàn bản nháp quy tắc do AI phân tích từ mô tả tiếng Việt tự nhiên.
 * Nếu mẫu regex không hợp lệ, quá rộng hoặc khớp chuỗi rỗng, tự động hạ cấp an toàn sang chế độ AI_GUIDELINE.
 */
export function buildSafeCustomConsensusRuleDraft(raw: {
  id?: string;
  title?: string;
  description?: string;
  targetField?: string;
  action?: string;
  pattern?: string;
  value?: string;
  example?: string;
  fallbackPrompt?: string;
}): CustomConsensusRuleDraft {
  const cleanDescription = (raw.description || raw.fallbackPrompt || '').trim().slice(0, 400);
  const cleanTitle = (raw.title || cleanDescription.split(/[.!?\n]/)[0] || 'Quy tắc hiệu chỉnh tùy chỉnh')
    .trim()
    .slice(0, 160);
  const targetField: ConsensusRule['targetField'] = VALID_TARGET_FIELDS.has(
    raw.targetField as ConsensusRule['targetField'],
  )
    ? (raw.targetField as ConsensusRule['targetField'])
    : 'title';

  let action: ConsensusRule['action'] = VALID_CUSTOM_ACTIONS.has(
    raw.action as ConsensusRule['action'],
  )
    ? (raw.action as ConsensusRule['action'])
    : 'AI_GUIDELINE';
  let pattern = (raw.pattern || '').trim().slice(0, MAX_PATTERN_LENGTH);
  let value = raw.value !== undefined && raw.value !== null ? String(raw.value).trim().slice(0, 120) : undefined;
  const example = raw.example ? String(raw.example).trim().slice(0, MAX_EXAMPLE_LENGTH) : undefined;

  if (action === 'TITLE_CASE') {
    pattern = 'TITLE_CASE_CONVERT';
  } else if (action === 'COLLAPSE_PUNCTUATION') {
    pattern = 'COLLAPSE_PUNCTUATION';
  } else if (action === 'NORMALIZE_AUTHOR_ORDER') {
    pattern = 'AUTHOR_COMMA_INVERT';
  } else if (action === 'MARK_DISTINCT') {
    if (pattern !== 'SAME_TITLE_DIFFERENT_VOLUME' && pattern !== 'SAME_TITLE_DIFFERENT_EDITION') {
      action = 'AI_GUIDELINE';
      pattern = SEMANTIC_AI_GUIDELINE_PATTERN;
    }
  } else if (action === 'SET_CATEGORY') {
    const safeRegex =
      pattern && !DANGEROUS_PATTERNS.has(pattern) ? createSafeRegex(pattern) : null;
    let matchesEmpty = false;
    try {
      matchesEmpty = Boolean(safeRegex && safeRegex.test(''));
    } catch {
      matchesEmpty = true;
    }
    if (!value || !safeRegex || matchesEmpty) {
      action = 'AI_GUIDELINE';
      pattern = SEMANTIC_AI_GUIDELINE_PATTERN;
    }
  } else if (action === 'STRIP' || action === 'REPLACE' || action === 'PRESERVE') {
    const safeRegex =
      pattern && !DANGEROUS_PATTERNS.has(pattern) ? createSafeRegex(pattern) : null;
    let matchesEmpty = false;
    try {
      matchesEmpty = Boolean(safeRegex && safeRegex.test(''));
    } catch {
      matchesEmpty = true;
    }
    if (!safeRegex || matchesEmpty) {
      action = 'AI_GUIDELINE';
      pattern = SEMANTIC_AI_GUIDELINE_PATTERN;
      if (action === 'AI_GUIDELINE') value = undefined;
    } else if (action === 'REPLACE' && value === undefined) {
      value = '';
    }
  } else {
    action = 'AI_GUIDELINE';
    pattern = SEMANTIC_AI_GUIDELINE_PATTERN;
  }

  const normalizedId =
    raw.id && /^rule_custom_[a-zA-Z0-9_-]{3,110}$/.test(raw.id)
      ? raw.id
      : `rule_custom_${hashCustomRuleSeed(`${targetField}|${cleanTitle}|${cleanDescription}|${Date.now()}`)}`;

  const executionMode: 'hybrid' | 'ai_only' =
    action === 'AI_GUIDELINE' || pattern === SEMANTIC_AI_GUIDELINE_PATTERN
      ? 'ai_only'
      : 'hybrid';

  return {
    id: normalizedId,
    type: 'CUSTOM_AI_RULE',
    title: cleanTitle,
    description: cleanDescription || cleanTitle,
    targetField,
    pattern: pattern || SEMANTIC_AI_GUIDELINE_PATTERN,
    action,
    ...(value !== undefined ? { value } : {}),
    ...(example ? { example } : {}),
    executionMode,
  };
}

export type SaveCustomRuleSyncStatus =
  | 'synced'
  | 'queued_offline'
  | 'queued_unauthenticated'
  | 'queued_error';

/**
 * Lưu quy tắc cộng đồng tự định nghĩa vào máy, phát sự kiện nạp nóng ngay lập tức,
 * đẩy hàng đợi lên Cloud Firestore và tùy chọn đồng bộ lên Google Sheet Config.
 */
export async function saveCustomCommunityRuleAndSync(
  draft: CustomConsensusRuleDraft,
  sheetContext?: { accessToken?: string; spreadsheetId?: string },
): Promise<{
  rule: ConsensusRule;
  syncStatus: SaveCustomRuleSyncStatus;
  activeCount: number;
}> {
  const safeDraft = buildSafeCustomConsensusRuleDraft(draft);
  const rule: ConsensusRule = sanitizeRule({
    id: safeDraft.id,
    type: 'CUSTOM_AI_RULE',
    title: safeDraft.title,
    description: safeDraft.description,
    targetField: safeDraft.targetField,
    pattern: safeDraft.pattern,
    action: safeDraft.action,
    ...(safeDraft.value !== undefined ? { value: safeDraft.value } : {}),
    source: 'COMMUNITY',
    voteCount: 1,
    confidenceRate: 0.96,
    updatedAt: Date.now(),
    enabled: true,
    ...(safeDraft.example ? { example: safeDraft.example } : {}),
  });

  if (!isSafeLearnedRule(rule)) {
    throw new Error('Quy tắc không hợp lệ hoặc chứa mẫu ký tự không an toàn.');
  }

  const commitResult = commitRulesLocallyAndQueue([rule], sheetContext);

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      rule,
      syncStatus: 'queued_offline',
      activeCount: commitResult.rules.length,
    };
  }

  let hasFirebaseUser = false;
  try {
    const [{ getAuth }, { getFirebaseAppInstance }] = await Promise.all([
      import('firebase/auth'),
      import('./firebaseDb'),
    ]);
    const auth = getAuth(getFirebaseAppInstance());
    hasFirebaseUser = Boolean(auth.currentUser && auth.currentUser.email);
  } catch {
    hasFirebaseUser = false;
  }

  if (!hasFirebaseUser) {
    return {
      rule,
      syncStatus: 'queued_unauthenticated',
      activeCount: commitResult.rules.length,
    };
  }

  const synced = await flushSessionContributionsToCloud();
  return {
    rule,
    syncStatus: synced ? 'synced' : 'queued_error',
    activeCount: commitResult.rules.length,
  };
}

/**
 * Đẩy các quy tắc đang chờ lên Cloud Firestore bằng runTransaction nguyên tử (hợp nhất theo updatedAt mới nhất).
 * Giữ hàng đợi bền vững trong localStorage nếu offline hoặc lỗi mạng.
 */
export async function flushSessionContributionsToCloud(): Promise<boolean> {
  const pending = readPendingRuleUpdates();
  if (pending.size === 0) return true;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;

  try {
    const { doc, runTransaction, getSharedFirestore, isDeviceOffline } =
      await loadCommunityFirestoreDependencies();
    if (isDeviceOffline()) return false;

    const db = getSharedFirestore();
    const docRef = doc(db, CLOUD_COMMUNITY_DOC_PATH);
    const pendingList = Array.from(pending.values());

    let syncedRules: ConsensusRule[] = [];
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      const existingCloudRules: ConsensusRule[] = [];
      let prevUpdatedAt = 0;

      if (snap.exists()) {
        const data = snap.data();
        if (typeof data.updatedAt === 'number') prevUpdatedAt = data.updatedAt;
        if (Array.isArray(data.rules)) {
          for (const r of data.rules) {
            if (isSafeLearnedRule(r)) existingCloudRules.push(sanitizeRule(r));
          }
        }
      } else {
        existingCloudRules.push(...DEFAULT_BASELINE_RULES.map(sanitizeRule));
      }

      const merged = mergeRulesByLatestUpdatedAt(existingCloudRules, pendingList).map((rule) => ({
        ...rule,
        source: 'COMMUNITY' as const,
      }));
      const nextUpdatedAt = Math.max(Date.now(), prevUpdatedAt + 1);
      syncedRules = merged;

      tx.set(docRef, {
        rules: merged,
        totalRules: merged.length,
        updatedAt: nextUpdatedAt,
        version: CURRENT_APP_VERSION,
      });
    });

    // Chỉ xóa các mục đã gửi đúng phiên bản updatedAt
    const latestPending = readPendingRuleUpdates();
    for (const [id, sentRule] of pending.entries()) {
      const current = latestPending.get(id);
      if (current && current.updatedAt <= sentRule.updatedAt) {
        latestPending.delete(id);
      }
    }
    writePendingRuleUpdates(latestPending);

    if (syncedRules.length > 0) {
      saveLearnedRulesLocally(mergeRulesByLatestUpdatedAt(getAllKnownRules(), syncedRules));
    }

    log.info(`[CurationLearning] Đã đồng bộ transaction ${pendingList.length} quy tắc lên community_knowledge.`);
    return true;
  } catch (err) {
    log.warn('[CurationLearning] flushSessionContributionsToCloud lỗi (đã giữ hàng đợi offline):', err);
    return false;
  }
}

/**
 * Tải quy tắc cộng đồng mới nhất từ Cloud Firestore (1 getDoc duy nhất, tiết kiệm quota).
 */
export async function refreshCloudRulesNow(): Promise<{
  updated: boolean;
  count: number;
  error?: string;
}> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { updated: false, count: getActiveLearnedRules().length, error: 'Đang ngoại tuyến.' };
  }
  try {
    // Đẩy các quy tắc đang chờ trước nếu có
    if (readPendingRuleUpdates().size > 0) {
      await flushSessionContributionsToCloud().catch(() => false);
    }
    const { doc, getDoc, getSharedFirestore, isDeviceOffline } =
      await loadCommunityFirestoreDependencies();
    if (isDeviceOffline()) {
      return { updated: false, count: getActiveLearnedRules().length, error: 'Thiết bị ngoại tuyến.' };
    }
    const docRef = doc(getSharedFirestore(), CLOUD_COMMUNITY_DOC_PATH);
    const snap = await getDoc(docRef);

    if (snap.exists()) {
      const data = snap.data();
      if (Array.isArray(data.rules) && data.rules.length > 0) {
        const cloudRules = data.rules.filter(isSafeLearnedRule).map((r) => ({
          ...sanitizeRule(r),
          source: 'COMMUNITY' as const,
        }));
        const merged = mergeRulesByLatestUpdatedAt(DEFAULT_BASELINE_RULES, getAllKnownRules(), cloudRules);
        saveLearnedRulesLocally(merged);
        log.info(`[CurationLearning] Đã tải ${cloudRules.length} quy tắc cộng đồng từ Cloud Firestore.`);
        return { updated: true, count: getActiveLearnedRules().length };
      }
    }
    return { updated: false, count: getActiveLearnedRules().length };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn('[CurationLearning] refreshCloudRulesNow cảnh báo:', err);
    return { updated: false, count: getActiveLearnedRules().length, error: message };
  }
}

/**
 * Kiểm tra & tải quy tắc cộng đồng tối đa 1 lần mỗi phiên (khi khởi động online hoặc trước khi hiệu chỉnh / dọn trùng).
 */
export async function syncStartupCloudRulesOnce(onDemand = false): Promise<void> {
  if (!onDemand && hasCheckedCloudRulesThisSession) return;
  if (hasCheckedCloudRulesThisSession) {
    // Nếu còn delta tồn khi người dùng gọi onDemand thì vẫn thử flush
    if (readPendingRuleUpdates().size > 0) {
      await flushSessionContributionsToCloud().catch(() => false);
    }
    return;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  hasCheckedCloudRulesThisSession = true;
  await refreshCloudRulesNow();
}

function collapsePunctuation(value: string): string {
  return value
    .replace(/_/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*([:;,.!?])/g, '$1')
    .replace(/([:;,.!?])([^\s\d:;,.!?)\]])/g, '$1 $2')
    .replace(/(\.{2,}|[-–—,;:.]+)\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function toVietnameseTitleCase(value: string): string {
  const minor = new Set(['và', 'của', 'cho', 'trong', 'với', 'từ', 'về', 'hay', 'hoặc', 'là', 'ở', 'trên', 'dưới']);
  return value
    .toLocaleLowerCase('vi-VN')
    .split(/\s+/)
    .map((word, idx) => {
      if (!word) return '';
      if (idx > 0 && minor.has(word)) return word;
      return word[0].toLocaleUpperCase('vi-VN') + word.slice(1);
    })
    .join(' ')
    .trim();
}

function invertAuthorComma(author: string): string {
  const parts = author.split(',');
  if (parts.length !== 2) return author;
  const left = parts[0].trim();
  const right = parts[1].trim();
  if (!left || !right) return author;
  if (left.split(/\s+/).length > 3 || right.split(/\s+/).length > 3) return author;
  return `${right} ${left}`;
}

/**
 * Áp dụng các quy tắc tổng quát đang bật lên một cuốn sách (chỉ dùng trong Hiệu chỉnh & Dọn trùng lặp).
 */
interface CompiledRuleEntry {
  rule: ConsensusRule;
  regex: RegExp | null;
}

export function createBookRuleNormalizer(activeRules: ConsensusRule[]) {
  const enabledRules = activeRules.filter((r) => r.enabled !== false && r.action !== 'AI_GUIDELINE');
  const preserveSubtitle = enabledRules.some((r) => r.id === 'rule_subtitle_preserve' && r.action === 'PRESERVE');
  const compiled: CompiledRuleEntry[] = enabledRules.map((rule) => ({
    rule,
    regex:
      rule.targetField === 'author' &&
      (rule.type === 'AUTHOR_PREFIX_STRIP' ||
        rule.type === 'AUTHOR_EDITORIAL_STRIP' ||
        rule.action === 'STRIP' ||
        rule.action === 'REPLACE')
        ? createSafeRegex(rule.pattern)
        : (rule.targetField === 'title' || rule.targetField === 'publisher') &&
            (rule.type === 'TITLE_TAG_STRIP' ||
              rule.type === 'TITLE_CLEAN_ENGLISH' ||
              rule.action === 'STRIP' ||
              rule.action === 'REPLACE')
          ? createSafeRegex(rule.pattern)
          : rule.targetField === 'category' &&
              (rule.type === 'CATEGORY_KEYWORD_MAP' || rule.action === 'SET_CATEGORY') &&
              rule.value
            ? createSafeRegex(rule.pattern)
            : null,
  }));

  return <T extends BookRecord>(book: T): T => {
    const origTitle = (book.title || '').trim();
    const origAuthor = (book.author || '').trim();
    const origPublisher = (book.publisher || '').trim();
    const origCategory = book.category || 'Chung';
    let title = origTitle;
    let author = origAuthor;
    let publisher = origPublisher;
    let category = origCategory;

    for (let idx = 0; idx < compiled.length; idx += 1) {
      const { rule, regex } = compiled[idx];
      if (rule.targetField === 'author') {
        if (rule.type === 'AUTHOR_PREFIX_STRIP' || rule.type === 'AUTHOR_EDITORIAL_STRIP') {
          if (regex) author = author.replace(regex, '').trim();
        } else if (rule.action === 'NORMALIZE_AUTHOR_ORDER') {
          author = invertAuthorComma(author);
        } else if (rule.action === 'COLLAPSE_PUNCTUATION') {
          author = collapsePunctuation(author);
        } else if (rule.action === 'STRIP') {
          if (regex) author = author.replace(regex, '').trim();
        } else if (rule.action === 'REPLACE') {
          if (regex) author = author.replace(regex, rule.value ?? '').replace(/\s{2,}/g, ' ').trim();
        }
      } else if (rule.targetField === 'title') {
        if (rule.type === 'TITLE_TAG_STRIP' || rule.type === 'TITLE_CLEAN_ENGLISH' || rule.action === 'STRIP') {
          if (regex) {
            let next = title;
            const passes = rule.type === 'TITLE_TAG_STRIP' ? 3 : 1;
            for (let i = 0; i < passes; i += 1) {
              const stripped = next.replace(regex, '').trim();
              if (stripped === next || !stripped) break;
              next = stripped;
            }
            // Nếu có quy tắc bảo toàn phụ đề và phép xóa làm mất dấu ":", giữ nguyên gốc
            if (next && !(preserveSubtitle && title.includes(':') && !next.includes(':'))) {
              title = next;
            }
          }
        } else if (rule.action === 'REPLACE') {
          if (regex) {
            const next = title.replace(regex, rule.value ?? '').replace(/\s{2,}/g, ' ').trim();
            if (next && !(preserveSubtitle && title.includes(':') && !next.includes(':'))) {
              title = next;
            }
          }
        } else if (rule.action === 'COLLAPSE_PUNCTUATION') {
          title = collapsePunctuation(title);
        } else if (rule.action === 'TITLE_CASE' && isAllUpperOrLower(title)) {
          title = toVietnameseTitleCase(title);
        }
      } else if (rule.targetField === 'publisher') {
        if (rule.action === 'STRIP') {
          if (regex) publisher = publisher.replace(regex, '').replace(/\s{2,}/g, ' ').trim();
        } else if (rule.action === 'REPLACE') {
          if (regex) publisher = publisher.replace(regex, rule.value ?? '').replace(/\s{2,}/g, ' ').trim();
        } else if (rule.action === 'COLLAPSE_PUNCTUATION') {
          publisher = collapsePunctuation(publisher);
        }
      } else if (
        rule.targetField === 'category' &&
        (rule.type === 'CATEGORY_KEYWORD_MAP' || rule.action === 'SET_CATEGORY') &&
        rule.value
      ) {
        if (!category || category === 'Chung') {
          if (regex && regex.test(title)) {
            category = rule.value;
          }
        }
      }
    }

    const nextTitle = title || book.title;
    const nextAuthor = author || book.author;
    const nextPublisher = publisher || book.publisher || '';
    if (
      nextTitle === book.title &&
      nextAuthor === book.author &&
      category === book.category &&
      nextPublisher === book.publisher
    ) {
      return book;
    }

    return {
      ...book,
      title: nextTitle,
      author: nextAuthor,
      category,
      publisher: nextPublisher,
    };
  };
}

/**
 * Áp dụng các quy tắc tổng quát đang bật lên một cuốn sách (chỉ dùng trong Hiệu chỉnh & Dọn trùng lặp).
 */
export function applyActiveRulesToBookRecord<T extends BookRecord>(
  book: T,
  activeRules: ConsensusRule[],
): T {
  return createBookRuleNormalizer(activeRules)(book);
}

/**
 * Bảo vệ kết quả đề xuất AI khỏi đi ngược quy tắc bảo toàn hoặc quy tắc bị tắt (ví dụ giữ lại phụ đề / ngoặc tiếng Anh).
 */
export function guardAiProposalWithRules(
  original: { title: string; author: string },
  proposed: { title: string; author: string },
  allRules: ConsensusRule[],
): { title: string; author: string } {
  const byId = new Map(allRules.map((r) => [r.id, r]));
  let title = proposed.title;
  let author = proposed.author;

  const preserveSubtitle = byId.get('rule_subtitle_preserve');
  if ((!preserveSubtitle || preserveSubtitle.enabled !== false) && original.title.includes(':') && !title.includes(':')) {
    title = original.title;
  }

  const engRule = byId.get('rule_strip_english_parenthetical_titles');
  if (engRule && engRule.enabled === false && hasTrailingEnglishParen(original.title) && !hasTrailingEnglishParen(title)) {
    title = original.title;
  }

  const prefixRule = byId.get('rule_author_prefix_strip');
  if (prefixRule && prefixRule.enabled === false && hasAuthorPrefix(original.author) && !hasAuthorPrefix(author)) {
    author = original.author;
  }

  const editorialRule = byId.get('rule_author_editorial_strip');
  if (editorialRule && editorialRule.enabled === false && hasAuthorEditorial(original.author) && !hasAuthorEditorial(author)) {
    author = original.author;
  }

  // Bảo vệ thêm theo các quy tắc PRESERVE tùy chỉnh đang bật
  for (const rule of allRules) {
    if (
      rule.enabled === false ||
      rule.action !== 'PRESERVE' ||
      rule.id === 'rule_subtitle_preserve' ||
      rule.pattern === SEMANTIC_AI_GUIDELINE_PATTERN
    ) {
      continue;
    }
    const re = createSafeRegex(rule.pattern);
    if (!re) continue;
    if (rule.targetField === 'title' && re.test(original.title) && !re.test(title)) {
      title = original.title;
    } else if (rule.targetField === 'author' && re.test(original.author) && !re.test(author)) {
      author = original.author;
    }
  }

  return { title, author };
}

export function createDistinctPairChecker(activeRules: ConsensusRule[]) {
  const enabledRules = activeRules.filter((r) => r.enabled !== false && r.action === 'MARK_DISTINCT');
  const checkVolume = enabledRules.some((r) => r.pattern === 'SAME_TITLE_DIFFERENT_VOLUME');
  const checkEdition = enabledRules.some((r) => r.pattern === 'SAME_TITLE_DIFFERENT_EDITION');
  const editionRe = checkEdition ? createSafeRegex(EDITION_YEAR_PATTERN) : null;
  const cache = new WeakMap<object, { title: string; vol: string; edition: string }>();

  const getMeta = (book: Pick<BookRecord, 'title' | 'author'>) => {
    const rawTitle = book.title || '';
    const cached = cache.get(book);
    if (cached && cached.title === rawTitle) return cached;
    const entry = {
      title: rawTitle,
      vol: checkVolume ? (extractBookMetadata(rawTitle).volume || '') : '',
      edition: checkEdition && editionRe ? (rawTitle.match(editionRe)?.[0]?.toLowerCase() || '') : '',
    };
    cache.set(book, entry);
    return entry;
  };

  return (
    bookA: Pick<BookRecord, 'title' | 'author'>,
    bookB: Pick<BookRecord, 'title' | 'author'>,
  ): boolean => {
    if (!checkVolume && !checkEdition) return false;
    const metaA = getMeta(bookA);
    const metaB = getMeta(bookB);
    if (checkVolume && metaA.vol && metaB.vol && metaA.vol !== metaB.vol) return true;
    if (checkEdition && metaA.edition && metaB.edition && metaA.edition !== metaB.edition) return true;
    return false;
  };
}

/**
 * Kiểm tra xem một cặp sách có được quy tắc MARK_DISTINCT cộng đồng bảo vệ không gộp trùng hay không.
 */
export function shouldRulesMarkPairDistinct(
  bookA: Pick<BookRecord, 'title' | 'author'>,
  bookB: Pick<BookRecord, 'title' | 'author'>,
  activeRules: ConsensusRule[],
): boolean {
  return createDistinctPairChecker(activeRules)(bookA, bookB);
}

/**
 * Định dạng danh sách quy tắc thành đoạn chỉ dẫn súc tích nạp vào System Instruction của Gemini.
 * Ưu tiên các quy tắc tùy chỉnh / chỉ dẫn ngữ nghĩa mới nhất để không bị cắt mất khi danh sách dài.
 */
export function formatRulesForGeminiPrompt(activeRules: ConsensusRule[]): string {
  const enabled = [...activeRules]
    .filter((r) => r.enabled !== false)
    .sort((a, b) => {
      const aCustom = a.type === 'CUSTOM_AI_RULE' || a.action === 'AI_GUIDELINE' ? 1 : 0;
      const bCustom = b.type === 'CUSTOM_AI_RULE' || b.action === 'AI_GUIDELINE' ? 1 : 0;
      if (aCustom !== bCustom) return bCustom - aCustom;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  const disabled = activeRules.filter((r) => r.enabled === false);
  const lines: string[] = [];

  for (const r of enabled.slice(0, 20)) {
    const isCustom = r.type === 'CUSTOM_AI_RULE' || r.action === 'AI_GUIDELINE';
    const exampleHint =
      isCustom && r.example && !r.description.includes(r.example)
        ? ` (Ví dụ: ${r.example})`
        : '';
    lines.push(`- ${r.description}${exampleHint}`);
  }
  for (const r of disabled.slice(0, 6)) {
    if (r.type === 'TITLE_CLEAN_ENGLISH') {
      lines.push('- KHÔNG xóa phần tên tiếng Anh trong ngoặc đơn của tên sách.');
    } else if (r.type === 'AUTHOR_PREFIX_STRIP') {
      lines.push('- KHÔNG xóa danh xưng học hàm trước tên tác giả.');
    } else if (r.type === 'AUTHOR_EDITORIAL_STRIP') {
      lines.push('- KHÔNG xóa vai trò phụ chú biên soạn trong ngoặc đơn ở tác giả.');
    } else if (r.type === 'AUTHOR_ORDER_NORMALIZE') {
      lines.push('- GIỮ NGUYÊN thứ tự tên tác giả có dấu phẩy.');
    }
  }

  if (lines.length === 0) return '';
  return `\nQUY TẮC CHUNG CỘNG ĐỒNG BẮT BUỘC TUÂN THỦ:\n${lines.join('\n')}\n`;
}

const VIETNAMESE_DIACRITIC_RE =
  /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;
const EBOOK_EXT_RE = /\.(epub|pdf|mobi|azw3|txt|prc|fb2|djvu|cbz|cbr)$/i;
const UNACCENTED_VN_TITLE_HINT_RE =
  /\b(nha|nguoi|ngay|cuoc|phieu|luu|truyen|chuyen|sach|tap|viet|nam|khong|trong|cua|duong|tinh|yeu|doi|song|gio|mua|xuan|ha|thu|dong|than|ky|hanh|trinh|gia|kim|dac|nhan|tam|hoang|tu|mat|biec|so|do)\b/i;

const UNKNOWN_AUTHOR_PLACEHOLDERS = new Set([
  'chua ro',
  'khuyet danh',
  'nhieu tac gia',
  'unknown',
  'anonymous',
  'dang cap nhat',
  'chua cap nhat',
  'n/a',
  'na',
  'various',
  'none',
]);

const UNKNOWN_PUBLISHER_PLACEHOLDERS = new Set([
  'chua ro',
  'khong ro',
  'unknown',
  'n/a',
  'na',
  'dang cap nhat',
  'none',
]);

function looksLikeUnaccentedVietnameseTitle(title: string): boolean {
  if (!title || VIETNAMESE_DIACRITIC_RE.test(title)) return false;
  const words = title.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  let hits = 0;
  for (const word of words) {
    if (UNACCENTED_VN_TITLE_HINT_RE.test(word)) hits += 1;
  }
  return hits >= 2 || (words.length === 2 && hits >= 1 && words.every((w) => w.length <= 6));
}

function isCommaAuthor(value: string): boolean {
  const parts = value.split(',');
  if (parts.length !== 2) return false;
  const left = parts[0].trim();
  const right = parts[1].trim();
  return Boolean(left && right && left.split(/\s+/).length <= 3 && right.split(/\s+/).length <= 3);
}

export interface CommunityRulePrepassBookResult<T extends BookRecord> {
  book: T;
  changed: boolean;
  rulesModifiedMetadata: boolean;
  resolvedFields: NormalizeFieldKey[];
  remainingMissingFields: NormalizeFieldKey[];
}

export interface CommunityRulePrepassOptions {
  activeRules: ConsensusRule[];
  targetFields: readonly NormalizeFieldKey[];
  categoriesList?: readonly string[];
}

/**
 * Tầng tiền xử lý 0 tốn AI:
 * Chạy toàn bộ quy tắc cộng đồng cục bộ trước khi gọi Gemini, đồng thời đánh dấu hoàn tất
 * các trường đã sạch hoặc đã được quy tắc xử lý trọn vẹn để chỉ gửi phần còn thiếu sang AI.
 */
export function createCommunityRulePrepass(options: CommunityRulePrepassOptions) {
  const { activeRules, targetFields, categoriesList } = options;
  const enabledRules = activeRules.filter((r) => r.enabled !== false);
  const applyRules = createBookRuleNormalizer(enabledRules);

  const hasAiGuideline = {
    title: enabledRules.some((r) => r.action === 'AI_GUIDELINE' && r.targetField === 'title'),
    author: enabledRules.some((r) => r.action === 'AI_GUIDELINE' && r.targetField === 'author'),
    category: enabledRules.some((r) => r.action === 'AI_GUIDELINE' && r.targetField === 'category'),
    publisher: enabledRules.some((r) => r.action === 'AI_GUIDELINE' && r.targetField === 'publisher'),
  };

  const hasActiveRuleId = (id: string) => enabledRules.some((r) => r.id === id);
  const stripEnglishParenOn = hasActiveRuleId('rule_strip_english_parenthetical_titles');
  const stripSourceTagsOn = hasActiveRuleId('rule_strip_source_tags');
  const stripAuthorPrefixOn = hasActiveRuleId('rule_author_prefix_strip');
  const stripAuthorEditorialOn = hasActiveRuleId('rule_author_editorial_strip');

  const categoryCanonicalMap = new Map<string, string>();
  if (categoriesList && categoriesList.length > 0) {
    for (const cat of categoriesList) {
      const clean = String(cat || '').trim();
      if (!clean || clean.toLocaleLowerCase() === 'chung') continue;
      categoryCanonicalMap.set(clean.toLocaleLowerCase(), clean);
      categoryCanonicalMap.set(normalizePlain(clean), clean);
    }
  }

  return <T extends BookRecord>(book: T): CommunityRulePrepassBookResult<T> => {
    const missingBefore = getMissingAiFields(book, targetFields);
    if (missingBefore.length === 0) {
      return {
        book,
        changed: false,
        rulesModifiedMetadata: false,
        resolvedFields: [],
        remainingMissingFields: [],
      };
    }

    const ruleNormalized = applyRules(book);
    const titleChangedByRule = ruleNormalized.title !== book.title;
    const authorChangedByRule = ruleNormalized.author !== book.author;
    const publisherChangedByRule = (ruleNormalized.publisher || '') !== (book.publisher || '');
    const categoryChangedByRule = (ruleNormalized.category || 'Chung') !== (book.category || 'Chung');

    let nextTitle = targetFields.includes('title') ? (ruleNormalized.title || '').trim() : book.title;
    let nextAuthor = targetFields.includes('author') ? (ruleNormalized.author || '').trim() : book.author;
    let nextPublisher = targetFields.includes('publisher') ? (ruleNormalized.publisher || '').trim() : (book.publisher || '');
    let nextCategory = targetFields.includes('category') ? (ruleNormalized.category || 'Chung').trim() : (book.category || 'Chung');

    if (targetFields.includes('category') && nextCategory && !isMetadataNotFound(nextCategory)) {
      const matchedCanonical =
        categoryCanonicalMap.get(nextCategory.toLocaleLowerCase()) ||
        categoryCanonicalMap.get(normalizePlain(nextCategory));
      if (matchedCanonical) {
        nextCategory = matchedCanonical;
      }
    }

    const resolvedFields: NormalizeFieldKey[] = [];

    // 1. cover_url: chỉ coi như hoàn tất cục bộ nếu đã có URL/ảnh bìa thật hợp lệ
    if (missingBefore.includes('cover_url')) {
      const cover = (book.cover_url || '').trim();
      if (cover && !isMetadataNotFound(cover)) {
        resolvedFields.push('cover_url');
      }
    }

    // 2. title: hoàn tất không tốn AI nếu sạch sau quy tắc cộng đồng & không bị AI_GUIDELINE chi phối
    if (missingBefore.includes('title') && !hasAiGuideline.title && nextTitle && !isMetadataNotFound(nextTitle)) {
      const titleStillDirty =
        EBOOK_EXT_RE.test(nextTitle) ||
        isAllUpperOrLower(nextTitle) ||
        hasPunctuationDirt(nextTitle) ||
        (stripSourceTagsOn && hasTrailingSourceTag(nextTitle)) ||
        (stripEnglishParenOn && hasTrailingEnglishParen(nextTitle)) ||
        looksLikeUnaccentedVietnameseTitle(nextTitle);

      if (!titleStillDirty && (titleChangedByRule || VIETNAMESE_DIACRITIC_RE.test(nextTitle) || nextTitle.split(/\s+/).length >= 2)) {
        resolvedFields.push('title');
      }
    }

    // 3. author: hoàn tất không tốn AI nếu tên tác giả rõ ràng, không placeholder, không đảo họ-tên & không bị AI_GUIDELINE chi phối
    if (missingBefore.includes('author') && !hasAiGuideline.author && nextAuthor && !isMetadataNotFound(nextAuthor)) {
      const normAuthorPlain = normalizePlain(nextAuthor);
      const isPlaceholder = !normAuthorPlain || UNKNOWN_AUTHOR_PLACEHOLDERS.has(normAuthorPlain);
      const authorStillDirty =
        isPlaceholder ||
        isAllUpperOrLower(nextAuthor) ||
        isCommaAuthor(nextAuthor) ||
        (!authorChangedByRule && hasPunctuationDirt(nextAuthor)) ||
        (stripAuthorPrefixOn && hasAuthorPrefix(nextAuthor)) ||
        (stripAuthorEditorialOn && hasAuthorEditorial(nextAuthor));
      if (!authorStillDirty) {
        resolvedFields.push('author');
      }
    }

    // 4. category: hoàn tất không tốn AI nếu quy tắc SET_CATEGORY gán hoặc sách đã có thể loại chuẩn xác
    if (missingBefore.includes('category') && !hasAiGuideline.category && nextCategory && !isMetadataNotFound(nextCategory)) {
      const isChung = nextCategory.toLocaleLowerCase() === 'chung';
      const inKnownCategories =
        categoryCanonicalMap.size === 0 ||
        categoryCanonicalMap.has(nextCategory.toLocaleLowerCase()) ||
        categoryCanonicalMap.has(normalizePlain(nextCategory));
      if (!isChung && (categoryChangedByRule || inKnownCategories)) {
        resolvedFields.push('category');
      }
    }

    // 5. publisher: hoàn tất không tốn AI nếu đã có tên NXB hợp lệ hoặc vừa được quy tắc làm sạch
    if (missingBefore.includes('publisher') && !hasAiGuideline.publisher && nextPublisher && !isMetadataNotFound(nextPublisher)) {
      const normPub = normalizePlain(nextPublisher);
      if (normPub && !UNKNOWN_PUBLISHER_PLACEHOLDERS.has(normPub) && (publisherChangedByRule || !hasPunctuationDirt(nextPublisher))) {
        resolvedFields.push('publisher');
      }
    }

    // 6. summary: hoàn tất không tốn AI nếu đã có đoạn tóm tắt tiếng Việt đủ nội dung
    if (missingBefore.includes('summary')) {
      const existingSummary = (book.summary || '').trim();
      if (
        existingSummary &&
        !isMetadataNotFound(existingSummary) &&
        existingSummary.length >= 40 &&
        VIETNAMESE_DIACRITIC_RE.test(existingSummary)
      ) {
        resolvedFields.push('summary');
      }
    }

    const rulesModifiedMetadata =
      (targetFields.includes('title') && nextTitle !== book.title) ||
      (targetFields.includes('author') && nextAuthor !== book.author) ||
      (targetFields.includes('publisher') && nextPublisher !== (book.publisher || '')) ||
      (targetFields.includes('category') && nextCategory !== (book.category || 'Chung'));

    if (!rulesModifiedMetadata && resolvedFields.length === 0) {
      return {
        book,
        changed: false,
        rulesModifiedMetadata: false,
        resolvedFields: [],
        remainingMissingFields: missingBefore,
      };
    }

    const patchedBook: T = {
      ...book,
      ...(targetFields.includes('title') && nextTitle ? { title: nextTitle } : {}),
      ...(targetFields.includes('author') && nextAuthor ? { author: nextAuthor } : {}),
      ...(targetFields.includes('publisher') ? { publisher: nextPublisher } : {}),
      ...(targetFields.includes('category') ? { category: nextCategory } : {}),
      updated_at: Date.now(),
    };

    const finalBook = resolvedFields.length > 0
      ? markAiFieldsComplete(patchedBook, resolvedFields)
      : patchedBook;
    const remainingMissingFields = getMissingAiFields(finalBook, targetFields);

    return {
      book: finalBook,
      changed: true,
      rulesModifiedMetadata,
      resolvedFields,
      remainingMissingFields,
    };
  };
}
