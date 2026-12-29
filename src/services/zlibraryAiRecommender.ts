import type { BookRecord, EbookRecord } from '../types';
import { log } from '../utils/logger';
import { ensureGeminiAccessAvailable, executeWithFailover } from './geminiService';
import {
  buildZLibraryEditionKeys,
  buildZLibraryTasteProfile,
  buildZLibraryTasteSummaryForAi,
  classifyLanguagePoolFromMetadata,
  createZLibraryLibraryIndex,
  DEFAULT_ZLIBRARY_LANGUAGE_RATIOS,
  fetchZLibraryDownloadedHistory,
  getZLibraryItemFormatOptions,
  hasZLibrarySession,
  matchZLibraryItemAgainstIndex,
  mergeZLibraryBookItems,
  resolveZLibraryBookCandidate,
  type ZLibraryBookItem,
  type ZLibraryConfig,
  type ZLibraryLanguagePool,
} from './zlibraryService';
import {
  diversifyAndRankRecommendations,
  loadZLibraryTasteHistory,
} from './zlibraryTasteProfile';

export interface GeminiBookSuggestionSeed {
  title: string;
  author: string;
  language: ZLibraryLanguagePool;
  reason?: string;
}

export interface ZLibraryAiRecommendationsResult {
  items: ZLibraryBookItem[];
  requestedCount: number;
  verifiedCount: number;
  viCount: number;
  enCount: number;
  otherLangCount: number;
  modelUsed: string;
  generatedAt: number;
  fromCache: boolean;
}

const GEMINI_RECOMMENDATION_MODEL = 'gemini-3.5-flash-lite';
const AI_RECOMMENDATIONS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AI_RECOMMENDATIONS_COOLDOWN_MS = 15 * 60 * 1000;
const AI_RECOMMENDATIONS_PERSIST_KEY = 'khosach_zlib_ai_recs_cache_v1';
const MAX_AI_SUGGESTIONS_REQUEST = 18;
const MAX_AI_VERIFY_CONCURRENCY = 3;

const aiRecommendationsCache = new Map<string, ZLibraryAiRecommendationsResult>();
const aiFailureCooldownUntil = new Map<string, number>();

function readPersistedAiCache(cacheKey: string): ZLibraryAiRecommendationsResult | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(AI_RECOMMENDATIONS_PERSIST_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = (parsed as Record<string, unknown>)[cacheKey] as ZLibraryAiRecommendationsResult | undefined;
    if (!record || !Array.isArray(record.items) || typeof record.generatedAt !== 'number') return null;
    if (Date.now() - record.generatedAt >= AI_RECOMMENDATIONS_CACHE_TTL_MS) return null;
    return { ...record, fromCache: true };
  } catch {
    return null;
  }
}

function writePersistedAiCache(cacheKey: string, result: ZLibraryAiRecommendationsResult): void {
  try {
    if (typeof localStorage === 'undefined') return;
    let map: Record<string, ZLibraryAiRecommendationsResult> = {};
    const raw = localStorage.getItem(AI_RECOMMENDATIONS_PERSIST_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = parsed as Record<string, ZLibraryAiRecommendationsResult>;
      }
    }
    const now = Date.now();
    const cleaned: Record<string, ZLibraryAiRecommendationsResult> = {};
    for (const [k, v] of Object.entries(map)) {
      if (v && typeof v.generatedAt === 'number' && now - v.generatedAt < AI_RECOMMENDATIONS_CACHE_TTL_MS) {
        cleaned[k] = v;
      }
    }
    cleaned[cacheKey] = result;
    // Chỉ giữ tối đa 3 cache entry gần nhất để tiết kiệm dung lượng localStorage
    const entries = Object.entries(cleaned)
      .sort((a, b) => b[1].generatedAt - a[1].generatedAt)
      .slice(0, 3);
    localStorage.setItem(AI_RECOMMENDATIONS_PERSIST_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Bỏ qua lỗi bộ nhớ tạm
  }
}

export function clearZLibraryAiRecommendationsCache(): void {
  aiRecommendationsCache.clear();
  aiFailureCooldownUntil.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(AI_RECOMMENDATIONS_PERSIST_KEY);
    }
  } catch {
    // Ignore storage error
  }
}

function buildAiCacheKey(
  config: Pick<ZLibraryConfig, 'mirrorUrl'>,
  localEbooks: readonly EbookRecord[] = [],
  localBooks: readonly BookRecord[] = [],
  refreshRound = 0,
): string {
  return [
    config.mirrorUrl.trim().toLowerCase(),
    localEbooks.length,
    localBooks.length,
    refreshRound,
  ].join('|');
}

export function getCachedZLibraryAiRecommendations(
  config: ZLibraryConfig,
  localEbooks: readonly EbookRecord[] = [],
  localBooks: readonly BookRecord[] = [],
  refreshRound = 0,
): ZLibraryBookItem[] {
  const cacheKey = buildAiCacheKey(config, localEbooks, localBooks, refreshRound);
  const mem = aiRecommendationsCache.get(cacheKey);
  if (mem && Date.now() - mem.generatedAt < AI_RECOMMENDATIONS_CACHE_TTL_MS) {
    return mem.items;
  }
  const persisted = readPersistedAiCache(cacheKey);
  if (persisted) {
    aiRecommendationsCache.set(cacheKey, persisted);
    return persisted.items;
  }
  return [];
}

/**
 * Trộn êm các sách AI đã được xác minh vào danh sách đề xuất mà vẫn giữ nguyên tỷ lệ 60% Việt / 30% Anh / 10% Ngoại ngữ khác.
 */
export function blendAiRecommendationsIntoFeed(
  baseItems: readonly ZLibraryBookItem[],
  aiItems: readonly ZLibraryBookItem[],
  limit: number = baseItems.length || 30,
): ZLibraryBookItem[] {
  if (aiItems.length === 0) return baseItems.slice(0, limit);
  if (baseItems.length === 0) return aiItems.slice(0, limit);

  const boundedBase = baseItems.slice(0, limit);
  const baseIds = new Set<string>();
  const baseEditions = new Set<string>();
  const basePoolSequence: ZLibraryLanguagePool[] = [];
  const baseByPool: Record<ZLibraryLanguagePool, ZLibraryBookItem[]> = {
    vi: [],
    en: [],
    other_lang: [],
  };

  for (const item of boundedBase) {
    const extKey = item.externalSourceId.trim().toLowerCase();
    const eks = buildZLibraryEditionKeys(item);
    if (baseIds.has(extKey) || eks.some((ek) => baseEditions.has(ek))) continue;
    baseIds.add(extKey);
    for (const ek of eks) baseEditions.add(ek);
    const pool = classifyLanguagePoolFromMetadata(item);
    basePoolSequence.push(pool);
    baseByPool[pool].push(item);
  }

  const aiCaps: Record<ZLibraryLanguagePool, number> = {
    vi: 5,
    en: 3,
    other_lang: 2,
  };
  const aiSeenIds = new Set<string>();
  const aiSeenEditions = new Set<string>();
  const aiByPool: Record<ZLibraryLanguagePool, ZLibraryBookItem[]> = {
    vi: [],
    en: [],
    other_lang: [],
  };

  for (const item of aiItems) {
    const extKey = item.externalSourceId.trim().toLowerCase();
    const eks = buildZLibraryEditionKeys(item);
    if (
      baseIds.has(extKey) ||
      aiSeenIds.has(extKey) ||
      eks.some((ek) => baseEditions.has(ek) || aiSeenEditions.has(ek))
    ) {
      continue;
    }
    const pool = classifyLanguagePoolFromMetadata(item);
    if (aiByPool[pool].length >= aiCaps[pool]) continue;
    aiSeenIds.add(extKey);
    for (const ek of eks) aiSeenEditions.add(ek);
    aiByPool[pool].push(item);
  }

  const blendedByPool: Record<ZLibraryLanguagePool, ZLibraryBookItem[]> = {
    vi: [],
    en: [],
    other_lang: [],
  };

  for (const pool of ['vi', 'en', 'other_lang'] as const) {
    const poolBase = baseByPool[pool];
    const poolTarget = poolBase.length;
    const maxAiForPool = poolTarget <= 1 ? 0 : Math.min(aiByPool[pool].length, Math.max(1, Math.floor(poolTarget * 0.4)));
    const poolAi = aiByPool[pool].slice(0, maxAiForPool);
    const trimmedBase = poolBase.slice(0, Math.max(0, poolTarget - poolAi.length));

    const combined: ZLibraryBookItem[] = [];
    let aiIdx = 0;
    let baseIdx = 0;
    while (combined.length < poolTarget && (aiIdx < poolAi.length || baseIdx < trimmedBase.length)) {
      if (baseIdx < trimmedBase.length) {
        combined.push(trimmedBase[baseIdx++]);
      }
      if (aiIdx < poolAi.length && combined.length < poolTarget && (baseIdx % 2 === 1 || baseIdx >= trimmedBase.length)) {
        combined.push(poolAi[aiIdx++]);
      }
    }
    while (aiIdx < poolAi.length && combined.length < poolTarget) {
      combined.push(poolAi[aiIdx++]);
    }
    blendedByPool[pool] = combined;
  }

  const merged: ZLibraryBookItem[] = [];
  const poolCursor: Record<ZLibraryLanguagePool, number> = {
    vi: 0,
    en: 0,
    other_lang: 0,
  };

  for (const pool of basePoolSequence) {
    const idx = poolCursor[pool];
    if (idx < blendedByPool[pool].length) {
      merged.push(blendedByPool[pool][idx]);
      poolCursor[pool] = idx + 1;
    }
  }

  // Bù thêm nếu danh sách gốc ít hơn limit và AI còn gợi ý hợp lệ chưa dùng
  if (merged.length < limit) {
    const usedIds = new Set(merged.map((m) => m.externalSourceId.trim().toLowerCase()));
    const usedEditions = new Set(merged.flatMap((m) => buildZLibraryEditionKeys(m)));
    for (const pool of ['vi', 'en', 'other_lang'] as const) {
      for (const aiItem of aiByPool[pool]) {
        if (merged.length >= limit) break;
        const extKey = aiItem.externalSourceId.trim().toLowerCase();
        const eks = buildZLibraryEditionKeys(aiItem);
        if (usedIds.has(extKey) || eks.some((ek) => usedEditions.has(ek))) continue;
        usedIds.add(extKey);
        for (const ek of eks) usedEditions.add(ek);
        merged.push(aiItem);
      }
    }
  }

  return merged.slice(0, limit);
}

function normalizeAiLanguagePool(raw?: string): ZLibraryLanguagePool {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'vi' || clean === 'vietnamese' || clean.includes('việt')) return 'vi';
  if (clean === 'en' || clean === 'english' || clean.includes('anh')) return 'en';
  if (clean === 'other_lang' || clean === 'other' || clean.length > 0) return 'other_lang';
  return 'vi';
}

function sanitizeSuggestionList(raw: unknown): GeminiBookSuggestionSeed[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { recommendations?: unknown }).recommendations)
      ? (raw as { recommendations: unknown[] }).recommendations
      : [];

  const seen = new Set<string>();
  const cleaned: GeminiBookSuggestionSeed[] = [];

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const author = typeof rec.author === 'string' ? rec.author.trim() : '';
    if (title.length < 2) continue;

    const dedupeKey = `${title.toLowerCase()}||${author.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const language = normalizeAiLanguagePool(typeof rec.language === 'string' ? rec.language : undefined);
    const reason = typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason.trim().slice(0, 72)
      : undefined;

    cleaned.push({
      title,
      author,
      language,
      ...(reason ? { reason } : {}),
    });
  }

  return cleaned.slice(0, MAX_AI_SUGGESTIONS_REQUEST);
}

async function generateBookSuggestionsWithGeminiFlashLite(params: {
  tasteSummary: ReturnType<typeof buildZLibraryTasteSummaryForAi>;
  excludeTitles: string[];
  abortSignal?: AbortSignal;
}): Promise<GeminiBookSuggestionSeed[]> {
  const available = await ensureGeminiAccessAvailable(params.abortSignal);
  if (!available) {
    throw new Error('Chưa có Gemini API Key hoặc kết nối máy chủ AI.');
  }

  const { tasteSummary, excludeTitles } = params;
  const recentLines = tasteSummary.recentAndDeepBooks.length > 0
    ? tasteSummary.recentAndDeepBooks
        .map((b) => `- "${b.title}" (${b.author || 'Không rõ'}${b.category ? `, ${b.category}` : ''})`)
        .join('\n')
    : '- Chưa có dữ liệu sách chi tiết';

  const avoidList = Array.from(new Set([
    ...tasteSummary.ownedTitlesSample,
    ...excludeTitles,
  ])).slice(0, 55);

  const prompt = `Bạn là chuyên gia tuyển chọn sách cá nhân hóa (model ${GEMINI_RECOMMENDATION_MODEL}).
Hãy gợi ý đúng 18 cuốn sách chất lượng, có thật, phổ biến trên các thư viện số quốc tế/Z-Library và hợp gu người đọc dựa trên hồ sơ dưới đây.

HỒ SƠ GU ĐỌC:
- Tác giả yêu thích: ${tasteSummary.topAuthors.join(', ') || 'Đa dạng'}
- Thể loại yêu thích: ${tasteSummary.topCategories.join(', ') || 'Văn học, Tâm lý, Kỹ năng, Khoa học'}
- Sách đã tải/đọc sâu gần đây:
${recentLines}
- Sách/chủ đề người dùng từng ẩn (tránh gợi ý na ná): ${tasteSummary.dislikedHints.join('; ') || 'Không có'}

DANH SÁCH CẦN TRÁNH (đã có trong kho hoặc đã gợi ý trước đó - TUYỆT ĐỐI KHÔNG lặp lại):
${avoidList.join(' | ') || 'Không có'}

QUY TẮC BẮT BUỘC:
1. Phân bổ ngôn ngữ chuẩn tỷ lệ:
   - 11 cuốn Tiếng Việt ("language": "vi") — ưu tiên tên ấn bản tiếng Việt phổ biến.
   - 5 cuốn Tiếng Anh ("language": "en") — tên gốc tiếng Anh.
   - 2 cuốn Ngoại ngữ khác ("language": "other_lang") — ưu tiên văn học/tri thức nổi tiếng tiếng Pháp, Nhật, Tây Ban Nha hoặc Đức (viết đúng tên gốc của ngôn ngữ đó).
2. Mở rộng khám phá thông minh: có thể cùng "chất", cùng dòng tư duy hoặc nâng cấp chiều sâu từ những cuốn người dùng đã đọc, không chỉ lặp lại một tác giả cũ.
3. Chỉ gợi ý tác phẩm thực sự tồn tại, không bịa tên sách. Trường "reason" viết ngắn gọn bằng tiếng Việt dưới 12 từ giải thích vì sao hợp gu.`;

  const config = {
    temperature: 0.55,
    maxOutputTokens: 1800,
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        recommendations: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              title: { type: 'STRING', description: 'Tên sách chính xác theo ngôn ngữ mục tiêu' },
              author: { type: 'STRING', description: 'Tên tác giả' },
              language: {
                type: 'STRING',
                enum: ['vi', 'en', 'other_lang'],
                description: 'vi (Tiếng Việt), en (Tiếng Anh), hoặc other_lang (Ngoại ngữ khác)',
              },
              reason: { type: 'STRING', description: 'Lý do gợi ý ngắn gọn bằng tiếng Việt' },
            },
            required: ['title', 'author', 'language', 'reason'],
          },
        },
      },
      required: ['recommendations'],
    },
  };

  const rawResult = await executeWithFailover(
    () => [{ role: 'user', parts: [{ text: prompt }] }],
    config,
    GEMINI_RECOMMENDATION_MODEL,
    {
      abortSignal: params.abortSignal,
      // Luôn dùng mức nền để chạy ngầm không tranh tài nguyên với đọc sách nói hay thao tác tương tác
      priority: 'background',
    },
  );

  return sanitizeSuggestionList(rawResult);
}

async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

export async function fetchZLibraryAiRecommendations(
  config: ZLibraryConfig,
  options: {
    localEbooks?: readonly EbookRecord[];
    localBooks?: readonly BookRecord[];
    excludeIds?: readonly string[];
    excludeTitles?: readonly string[];
    forceRefresh?: boolean;
    refreshRound?: number;
    abortSignal?: AbortSignal;
    suggestionGenerator?: (params: {
      tasteSummary: ReturnType<typeof buildZLibraryTasteSummaryForAi>;
      excludeTitles: string[];
      abortSignal?: AbortSignal;
    }) => Promise<GeminiBookSuggestionSeed[]>;
  } = {},
): Promise<ZLibraryAiRecommendationsResult> {
  if (!hasZLibrarySession(config)) {
    throw new Error('Chưa cấu hình tài khoản hoặc cookie Z-Library trong Cài đặt.');
  }

  const localEbooks = options.localEbooks || [];
  const localBooks = options.localBooks || [];
  const refreshRound = options.refreshRound ?? 0;
  const cacheKey = buildAiCacheKey(config, localEbooks, localBooks, refreshRound);

  if (!options.forceRefresh) {
    const mem = aiRecommendationsCache.get(cacheKey);
    if (mem && Date.now() - mem.generatedAt < AI_RECOMMENDATIONS_CACHE_TTL_MS) {
      return { ...mem, fromCache: true };
    }
    const persisted = readPersistedAiCache(cacheKey);
    if (persisted) {
      aiRecommendationsCache.set(cacheKey, persisted);
      return persisted;
    }
  }

  const cooldownUntil = aiFailureCooldownUntil.get(cacheKey) || 0;
  if (!options.forceRefresh && cooldownUntil > Date.now()) {
    throw new Error('Tạm hoãn gọi gợi ý AI nền do lỗi trước đó.');
  }

  try {
    const remoteDownloads = await fetchZLibraryDownloadedHistory(config, {
      limit: 30,
      forceRefresh: false,
    }).catch(() => [] as ZLibraryBookItem[]);

    const history = loadZLibraryTasteHistory();
    const profile = buildZLibraryTasteProfile({
      localEbooks,
      localBooks,
      remoteDownloads,
      history,
      preferVietnamese: config.preferVietnamese,
    });

    const tasteSummary = buildZLibraryTasteSummaryForAi(profile, localEbooks, localBooks);
    const generator = options.suggestionGenerator || generateBookSuggestionsWithGeminiFlashLite;

    const suggestions = await generator({
      tasteSummary,
      excludeTitles: [...(options.excludeTitles || [])],
      abortSignal: options.abortSignal,
    });

    if (options.abortSignal?.aborted) {
      throw new Error('CLIENT_ABORTED');
    }

    if (suggestions.length === 0) {
      throw new Error('Gemini chưa trả về gợi ý sách phù hợp.');
    }

    const resolvedCandidates = await runWithConcurrencyLimit(
      suggestions,
      MAX_AI_VERIFY_CONCURRENCY,
      async (suggestion) => {
        if (options.abortSignal?.aborted) return null;
        try {
          return await resolveZLibraryBookCandidate(config, suggestion);
        } catch (err) {
          log.debug('[ZLibraryAI] Không đối chiếu được gợi ý AI trên Z-Library:', {
            title: suggestion.title,
            error: err,
          });
          return null;
        }
      },
    );

    if (options.abortSignal?.aborted) {
      throw new Error('CLIENT_ABORTED');
    }

    const libraryIndex = createZLibraryLibraryIndex(localEbooks, localBooks);
    const excludedIdSet = new Set((options.excludeIds || []).map((id) => id.trim().toLowerCase()).filter(Boolean));
    for (const dismissed of profile.dismissedIds) {
      excludedIdSet.add(dismissed);
    }
    const dismissedEditionKeys = profile.dismissedEditionKeys || new Set<string>();

    const selectedByEditionKey = new Map<string, number>();
    const verifiedItems: ZLibraryBookItem[] = [];

    for (const candidate of resolvedCandidates) {
      if (!candidate) continue;
      const extKey = candidate.externalSourceId.trim().toLowerCase();
      if (excludedIdSet.has(extKey)) continue;

      const editionKeys = buildZLibraryEditionKeys(candidate);
      if (editionKeys.some((ek) => dismissedEditionKeys.has(ek))) continue;

      const matched = matchZLibraryItemAgainstIndex(candidate, libraryIndex);
      if (matched.alreadyInLibrary) continue;

      let existingIdx = -1;
      for (const ek of editionKeys) {
        const idx = selectedByEditionKey.get(ek);
        if (idx !== undefined) {
          existingIdx = idx;
          break;
        }
      }
      if (existingIdx >= 0) {
        const merged = mergeZLibraryBookItems(verifiedItems[existingIdx], matched);
        verifiedItems[existingIdx] = merged;
        for (const ek of [...editionKeys, ...buildZLibraryEditionKeys(merged)]) {
          selectedByEditionKey.set(ek, existingIdx);
        }
        continue;
      }

      excludedIdSet.add(extKey);
      const nextIdx = verifiedItems.length;
      verifiedItems.push({
        ...matched,
        formatOptions: getZLibraryItemFormatOptions(matched),
        recommendationSource: 'ai',
      });
      for (const ek of editionKeys) {
        selectedByEditionKey.set(ek, nextIdx);
      }
    }

    const ranked = diversifyAndRankRecommendations(verifiedItems, profile, {
      limit: Math.max(verifiedItems.length, 15),
      maxPerAuthor: 2,
      languageRatios: profile.preferredLanguageRatios || DEFAULT_ZLIBRARY_LANGUAGE_RATIOS,
      shuffleSeed: `ai|${refreshRound}`,
    });

    const viCount = ranked.filter((item) => item.recommendationPool === 'vi').length;
    const enCount = ranked.filter((item) => item.recommendationPool === 'en').length;
    const otherLangCount = Math.max(0, ranked.length - viCount - enCount);

    const output: ZLibraryAiRecommendationsResult = {
      items: ranked,
      requestedCount: suggestions.length,
      verifiedCount: ranked.length,
      viCount,
      enCount,
      otherLangCount,
      modelUsed: GEMINI_RECOMMENDATION_MODEL,
      generatedAt: Date.now(),
      fromCache: false,
    };

    if (ranked.length > 0) {
      aiFailureCooldownUntil.delete(cacheKey);
      aiRecommendationsCache.set(cacheKey, output);
      writePersistedAiCache(cacheKey, output);
    }

    log.info('[ZLibraryAI] Đã hoàn tất Gợi ý AI chạy ngầm', {
      model: GEMINI_RECOMMENDATION_MODEL,
      requestedCount: suggestions.length,
      verifiedCount: ranked.length,
      viCount,
      enCount,
      otherLangCount,
    });

    return output;
  } catch (err) {
    if (!(err instanceof Error && /CLIENT_ABORTED/i.test(err.message))) {
      aiFailureCooldownUntil.set(cacheKey, Date.now() + AI_RECOMMENDATIONS_COOLDOWN_MS);
    }
    throw err;
  }
}
