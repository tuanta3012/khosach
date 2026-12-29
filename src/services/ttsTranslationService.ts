import {
  type BookLanguageCode,
  type LanguageOverrideMode,
  getLanguageDisplayLabel,
} from '../utils/languageDetection';
import type { EpubGenreId } from '../types';
import {
  DIALOGUE_MODEL,
  geminiApiCoordinator,
  type GeminiRequestPriority,
  type TtsApiCoordinator,
} from './readerTtsCoordinator';
import { getEffectiveGeminiKeys } from './geminiService';
import { computeChunkTextHash, postReaderApi } from './readerTtsService';
import {
  getTranslatedChunk,
  getTranslatedChunkByIndex,
  getTranslationProfile,
  saveTranslatedChunk,
  saveTranslationProfile,
  type TranslationGlossaryEntry,
  type TranslationStyleProfile,
} from './ttsTranslationCache';
import {
  buildUnifiedTranslationRecitationNote,
  getUnifiedParaphraseTemperature,
  hydrateCopyrightPolicyState,
  isUnifiedCopyrightRecitationError,
  planCopyrightAttempt,
  recordCopyrightOriginalSuccess,
  recordCopyrightRecitationBlocked,
  recordCopyrightRewriteSuccess,
  splitTextBalancedForCopyright,
  updateCopyrightPolicyState,
  type CopyrightRewriteDepth,
} from './copyrightPolicy';
import { log } from '../utils/logger';

export type {
  TranslationGlossaryEntry,
  TranslationStyleProfile,
  TranslatedChunkCacheEntry,
} from './ttsTranslationCache';
export {
  buildTranslatedChunkCacheKey,
  clearTranslatedChunksForBook,
  deleteTtsTranslationsForBooks,
  getTranslatedChunk,
  getTranslatedChunkByIndex,
  getTranslationProfile,
  saveTranslatedChunk,
  saveTranslationProfile,
} from './ttsTranslationCache';

export type TranslationPhase = 'analyzing_profile' | 'translating_chunk' | 'cache_hit';

export interface TtsTranslationGenreOption {
  id: EpubGenreId;
  label: string;
  stylePrompt: string;
}

export const TTS_TRANSLATION_GENRES: TtsTranslationGenreOption[] = [
  {
    id: 'van-hoc',
    label: 'Văn học & Tiểu thuyết',
    stylePrompt:
      'Văn phong văn học tiếng Việt mượt mà, giàu hình ảnh và nhịp điệu. Chọn từ ngữ tinh tế, giữ trọn cảm xúc nhân vật và cách xưng hô tự nhiên theo bối cảnh.',
  },
  {
    id: 'tam-ly-ky-nang',
    label: 'Tâm lý & Kỹ năng sống',
    stylePrompt:
      'Văn phong gần gũi, thấu cảm, mạch lạc và tự nhiên như người kể chuyện trò chuyện cùng độc giả.',
  },
  {
    id: 'kinh-te',
    label: 'Kinh tế & Kinh doanh',
    stylePrompt:
      'Văn phong sắc sảo, chuyên nghiệp, dùng chuẩn các thuật ngữ kinh doanh, tài chính, quản trị thông dụng tại Việt Nam.',
  },
  {
    id: 'lich-su-triet',
    label: 'Lịch sử & Triết học',
    stylePrompt:
      'Văn phong trang trọng, chặt chẽ, mạch lạc; giữ chính xác niên đại, sự kiện, tên nhân vật và khái niệm triết học.',
  },
  {
    id: 'khoa-hoc',
    label: 'Khoa học & Tự nhiên',
    stylePrompt:
      'Văn phong sáng rõ, logic, khách quan; chuyển ngữ chính xác khái niệm khoa học và đơn vị đo lường.',
  },
  {
    id: 'cong-nghe',
    label: 'Công nghệ & Lập trình',
    stylePrompt:
      'Văn phong súc tích, rõ ràng; giữ nguyên thuật ngữ kỹ thuật tiếng Anh phổ biến (API, AI, cloud, framework...) khi đọc tự nhiên hơn.',
  },
  {
    id: 'y-khoa',
    label: 'Y khoa & Sức khỏe',
    stylePrompt:
      'Văn phong y học chuẩn mực, khách quan, dễ nghe; ưu tiên thuật ngữ y khoa Việt Nam chính xác.',
  },
  {
    id: 'giao-trinh',
    label: 'Giáo trình & Học thuật',
    stylePrompt:
      'Văn phong sư phạm chuẩn mực, nhất quán định nghĩa và thuật ngữ xuyên suốt tác phẩm.',
  },
  {
    id: 'tong-hop',
    label: 'Tổng hợp (Tự nhiên)',
    stylePrompt:
      'Dịch tiếng Việt tự nhiên, trong sáng, dễ nghe khi đọc thành tiếng và trung thành với nguyên tác.',
  },
];

export const TRANSLATION_MODEL = DIALOGUE_MODEL;
const PROFILE_ANALYSIS_MAX_CHARS = 3_500;
const TAIL_EXCERPT_MAX_CHARS = 420;
const MIN_TAIL_SENTENCE_CHARS = 120;

export interface TtsTranslationDeps {
  coordinator?: TtsApiCoordinator;
  getKeys?: () => string[];
  postApi?: (
    path: string,
    body: Record<string, unknown>,
    apiKey: string,
    signal?: AbortSignal,
  ) => Promise<{ ok: boolean; status: number; headers?: Record<string, string>; data: unknown }>;
}

const inFlightProfilePromises = new Map<string, Promise<TranslationStyleProfile>>();
const inFlightChunkPromises = new Map<string, Promise<TranslateChunkResult>>();

export function resetTtsTranslationInMemoryStateForTests(): void {
  inFlightProfilePromises.clear();
  inFlightChunkPromises.clear();
}

export function shouldTranslateForeignToVietnamese(
  detectedLanguage?: BookLanguageCode | null,
  languageOverride?: LanguageOverrideMode | null,
): boolean {
  return Boolean(detectedLanguage && detectedLanguage !== 'vi' && languageOverride === 'vi');
}

export function getTranslationGenreOption(genreId?: EpubGenreId | string | null): TtsTranslationGenreOption {
  const found = TTS_TRANSLATION_GENRES.find((item) => item.id === genreId);
  return found || TTS_TRANSLATION_GENRES[TTS_TRANSLATION_GENRES.length - 1];
}

export function inferGenreIdFromCategory(category?: string | null): EpubGenreId {
  const text = String(category || '').toLowerCase();
  if (!text) return 'van-hoc';
  if (/(công nghệ|lập trình|it|software|tech|ai|máy tính)/.test(text)) return 'cong-nghe';
  if (/(y học|y khoa|sức khỏe|dược|health|medical)/.test(text)) return 'y-khoa';
  if (/(kinh tế|kinh doanh|tài chính|quản trị|marketing|business|finance)/.test(text)) return 'kinh-te';
  if (/(lịch sử|triết|history|philosophy)/.test(text)) return 'lich-su-triet';
  if (/(khoa học|vật lý|hóa học|sinh học|science|nature)/.test(text)) return 'khoa-hoc';
  if (/(tâm lý|kỹ năng|self-help|phát triển bản thân|psychology)/.test(text)) return 'tam-ly-ky-nang';
  if (/(giáo trình|học thuật|giáo dục|education|academic)/.test(text)) return 'giao-trinh';
  if (/(tiểu thuyết|văn học|truyện|fiction|novel|literature|fantasy|mystery)/.test(text)) return 'van-hoc';
  return 'tong-hop';
}

export function buildDefaultTranslationProfile(params: {
  bookId: string;
  sourceLanguage: BookLanguageCode;
  category?: string | null;
  userNotes?: string;
}): TranslationStyleProfile {
  const genreId = inferGenreIdFromCategory(params.category);
  const genre = getTranslationGenreOption(genreId);
  return {
    bookId: params.bookId,
    sourceLanguage: params.sourceLanguage,
    genreId,
    styleSummary: genre.stylePrompt,
    narrativeVoice:
      genreId === 'van-hoc'
        ? 'Giữ nguyên ngôi kể và giọng điệu cảm xúc của nguyên tác.'
        : 'Diễn đạt rõ ràng, tự nhiên, dễ nghe.',
    pronounRules:
      'Xưng hô tự nhiên, nhất quán theo vai vế, độ tuổi và quan hệ nhân vật trong suốt tác phẩm.',
    glossary: [],
    userNotes: String(params.userNotes || '').trim(),
    revision: 1,
    autoGenerated: false,
    updatedAt: Date.now(),
  };
}

export function extractTailExcerpt(text: string, maxChars = TAIL_EXCERPT_MAX_CHARS): string {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;

  const sliceStart = cleaned.length - maxChars;
  const tailWindow = cleaned.slice(sliceStart);

  // Prefer starting the tail at a clean sentence boundary so the model gets coherent context.
  const sentenceBoundary = tailWindow.search(/[.!?…"”]\s+/);
  if (sentenceBoundary >= 0) {
    const afterBoundary = tailWindow.slice(sentenceBoundary + 1).trim();
    if (afterBoundary.length >= MIN_TAIL_SENTENCE_CHARS) {
      return afterBoundary;
    }
  }

  // Fallback to a clause boundary or whitespace boundary.
  const clauseBoundary = tailWindow.search(/[,;:—–-]\s+/);
  if (clauseBoundary >= 0) {
    const afterClause = tailWindow.slice(clauseBoundary + 1).trim();
    if (afterClause.length >= MIN_TAIL_SENTENCE_CHARS) {
      return afterClause;
    }
  }

  const spaceIdx = tailWindow.indexOf(' ');
  return spaceIdx >= 0 ? tailWindow.slice(spaceIdx + 1).trim() : tailWindow.trim();
}

export function cleanTranslatedTextForTts(rawOutput: string): string {
  let text = String(rawOutput || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';

  // Remove accidental markdown code fences wrapping the whole answer.
  text = text.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?/, '').replace(/\n?```$/, '').trim();

  // Strip common LLM preamble lines if present on the very first line.
  text = text.replace(
    /^(?:bản dịch(?: tiếng việt)?|dịch sang tiếng việt|dưới đây là bản dịch|đây là bản dịch)\s*[:\-–]\s*/i,
    '',
  ).trim();

  // Strip wrapping quotes only if the entire response is wrapped and doesn't contain internal quotes.
  if (
    text.length >= 2 &&
    ((text.startsWith('"""') && text.endsWith('"""')) ||
      (text.startsWith("'''") && text.endsWith("'''")))
  ) {
    text = text.slice(3, -3).trim();
  }

  // Normalize excessive blank lines while keeping paragraph breaks for TTS pacing.
  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  return text;
}

function normalizeTextForOverlapCheck(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripRepeatedTailPrefix(translated: string, previousTail?: string): string {
  const cleanOut = String(translated || '').trim();
  const cleanTail = String(previousTail || '').trim();
  if (!cleanOut || !cleanTail) return cleanOut;

  // Check if the model mistakenly echoed the final sentence(s) of previousTail at the very start.
  const sentences = cleanTail
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 20);
  if (sentences.length === 0) return cleanOut;

  const candidates = [
    sentences.slice(-2).join(' '),
    sentences[sentences.length - 1],
  ].filter((s) => s.length >= 20);

  for (const candidate of candidates) {
    if (cleanOut.toLowerCase().startsWith(candidate.toLowerCase())) {
      const stripped = cleanOut.slice(candidate.length).trim();
      if (stripped.length > 0) return stripped;
    }
    const normCandidate = normalizeTextForOverlapCheck(candidate);
    const normOutStart = normalizeTextForOverlapCheck(cleanOut.slice(0, candidate.length + 24));
    if (normCandidate.length >= 24 && normOutStart.startsWith(normCandidate)) {
      const approxLen = Math.min(cleanOut.length, candidate.length);
      const nextPunct = cleanOut.slice(Math.max(0, approxLen - 10), Math.min(cleanOut.length, approxLen + 24)).search(/[.!?…]\s*/);
      if (nextPunct >= 0) {
        const cutAt = Math.max(0, approxLen - 10) + nextPunct + 1;
        const stripped = cleanOut.slice(cutAt).trim();
        if (stripped.length > 0) return stripped;
      }
    }
  }

  return cleanOut;
}

export function extractTextFromGeminiResponse(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const record = data as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;

  const candidates = record.candidates;
  if (Array.isArray(candidates) && candidates.length > 0) {
    const first = candidates[0] as { content?: { parts?: Array<{ text?: string }> } };
    const parts = first?.content?.parts;
    if (Array.isArray(parts)) {
      return parts
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim();
    }
  }
  return '';
}

function parseProfileJson(raw: string): Partial<TranslationStyleProfile> | null {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```$/, '')
    .trim();
  if (!cleaned) return null;

  const tryParse = (candidate: string): unknown => {
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  };

  let parsed = tryParse(cleaned);
  if (!parsed) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = tryParse(cleaned.slice(start, end + 1));
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;
  const validGenreIds = new Set<string>(TTS_TRANSLATION_GENRES.map((g) => g.id));
  const rawGenre = typeof obj.genreId === 'string' ? obj.genreId.trim() : '';
  const genreId: EpubGenreId | undefined = validGenreIds.has(rawGenre)
    ? (rawGenre as EpubGenreId)
    : undefined;

  const glossary: TranslationGlossaryEntry[] = Array.isArray(obj.glossary)
    ? obj.glossary
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const row = item as Record<string, unknown>;
          const source = typeof row.source === 'string' ? row.source.trim() : '';
          const target = typeof row.target === 'string' ? row.target.trim() : '';
          if (!source || !target) return null;
          return { source, target };
        })
        .filter((entry): entry is TranslationGlossaryEntry => entry !== null)
        .slice(0, 15)
    : [];

  return {
    ...(genreId ? { genreId } : {}),
    ...(typeof obj.styleSummary === 'string' && obj.styleSummary.trim()
      ? { styleSummary: obj.styleSummary.trim().slice(0, 320) }
      : {}),
    ...(typeof obj.narrativeVoice === 'string' && obj.narrativeVoice.trim()
      ? { narrativeVoice: obj.narrativeVoice.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.pronounRules === 'string' && obj.pronounRules.trim()
      ? { pronounRules: obj.pronounRules.trim().slice(0, 420) }
      : {}),
    glossary,
  };
}

function estimatePromptTokens(...parts: Array<string | undefined>): number {
  const totalChars = parts.reduce((sum, part) => sum + (part ? part.length : 0), 0);
  return Math.max(64, Math.ceil(totalChars / 3));
}

export function buildTranslationProfilePrompt(params: {
  bookTitle?: string;
  author?: string;
  category?: string;
  sourceLanguage: BookLanguageCode;
  openingSample: string;
}): { systemInstruction: string; prompt: string } {
  const langLabel = getLanguageDisplayLabel(params.sourceLanguage);
  const sample = String(params.openingSample || '').trim().slice(0, PROFILE_ANALYSIS_MAX_CHARS);
  const systemInstruction = [
    'Bạn là biên tập viên văn học và trưởng nhóm dịch thuật sách xuất bản sang tiếng Việt.',
    'Nhiệm vụ: đọc mẫu mở đầu tác phẩm và lập HỒ SƠ PHONG CÁCH DỊCH ngắn gọn, chính xác để mọi đoạn dịch sau giữ được giọng văn và cách xưng hô thống nhất.',
    'Trả về DUY NHẤT một đối tượng JSON hợp lệ đúng schema, không giải thích thêm.',
  ].join('\n');

  const validIds = TTS_TRANSLATION_GENRES.map((g) => g.id).join(', ');
  const prompt = [
    `Ngôn ngữ gốc: ${langLabel}`,
    params.bookTitle ? `Tên sách: ${params.bookTitle}` : '',
    params.author ? `Tác giả: ${params.author}` : '',
    params.category ? `Thể loại thư viện: ${params.category}` : '',
    '',
    'Hãy phân tích và trả JSON gồm các trường:',
    `- "genreId": một trong [${validIds}]`,
    '- "styleSummary": 1-2 câu mô tả văn phong tiếng Việt phù hợp (nhịp câu, sắc thái, không khí tác phẩm).',
    '- "narrativeVoice": ngôi kể và giọng điệu (ví dụ: Ngôi thứ nhất, gần gũi/ấm áp hoặc Ngôi thứ ba toàn tri, trầm lắng).',
    '- "pronounRules": quy tắc xưng hô đề xuất cho người kể chuyện và các nhân vật chính xuất hiện trong mẫu.',
    '- "glossary": mảng tối đa 12 phần tử { "source": string, "target": string } cho tên riêng/thuật ngữ quan trọng cần giữ nhất quán.',
    '',
    'MẪU MỞ ĐẦU SÁCH:',
    sample,
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  return { systemInstruction, prompt };
}

export function formatProfileSummaryLine(profile: TranslationStyleProfile): string {
  const genreLabel = getTranslationGenreOption(profile.genreId).label;
  const voiceShort = profile.narrativeVoice
    .split(/[.!?;]/)[0]
    .trim()
    .slice(0, 64);
  if (voiceShort && voiceShort.toLowerCase() !== genreLabel.toLowerCase()) {
    return `${genreLabel} · ${voiceShort}`;
  }
  return genreLabel;
}

export function buildChunkTranslationSystemInstruction(
  profile: TranslationStyleProfile,
  options?: { recitationDepth?: CopyrightRewriteDepth },
): string {
  const genre = getTranslationGenreOption(profile.genreId);
  const langLabel = getLanguageDisplayLabel(profile.sourceLanguage);
  const glossaryLines =
    profile.glossary.length > 0
      ? profile.glossary.map((g) => `- ${g.source} => ${g.target}`).join('\n')
      : '';
  const recitationNote = options?.recitationDepth
    ? buildUnifiedTranslationRecitationNote(options.recitationDepth, 'tiếng Việt')
    : '';

  return [
    `Bạn là dịch giả sách xuất bản chuyên nghiệp, dịch từ ${langLabel} sang tiếng Việt để đọc thành sách nói (audiobook).`,
    `THỂ LOẠI: ${genre.label}`,
    `ĐỊNH HƯỚNG VĂN PHONG: ${profile.styleSummary || genre.stylePrompt}`,
    profile.narrativeVoice ? `NGÔI KỂ & GIỌNG ĐIỆU: ${profile.narrativeVoice}` : '',
    profile.pronounRules ? `QUY TẮC XƯNG HÔ: ${profile.pronounRules}` : '',
    glossaryLines ? `TÊN RIÊNG & THUẬT NGỮ THỐNG NHẤT:\n${glossaryLines}` : '',
    profile.userNotes?.trim()
      ? `GHI CHÚ ƯU TIÊN TỪ NGƯỜI DÙNG (TUÂN THỦ CAO NHẤT):\n${profile.userNotes.trim()}`
      : '',
    '',
    'QUY TẮC BẮT BUỘC:',
    '1. CHỈ trả về bản dịch tiếng Việt hoàn chỉnh, thuần túy để đưa thẳng vào bộ đọc giọng nói. KHÔNG thêm lời dẫn, giải thích, tiêu đề phụ, markdown, dấu ``` hay ghi chú ngoài văn bản gốc.',
    '2. Dịch ĐẦY ĐỦ toàn bộ ý nghĩa, không tóm tắt, không lược bỏ chi tiết, không tự bịa thêm.',
    '3. Diễn đạt tiếng Việt tự nhiên, giàu nhịp điệu, nghe mượt tai; giữ nguyên lời thoại tự nhiên (giữ dấu ngoặc kép hoặc gạch đầu dòng hội thoại hợp lý).',
    '4. Nếu có đoạn đuôi bản dịch trước, phải nối tiếp liền mạch thì, nhịp văn và đại từ xưng hô. TUYỆT ĐỐI KHÔNG lặp lại câu chữ đã xuất hiện trong đoạn đuôi đó.',
    recitationNote ? `5. ${recitationNote}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildChunkTranslationPrompt(params: {
  cleanSourceText: string;
  previousTranslatedTail?: string;
  previousSourceExcerpt?: string;
}): string {
  const parts: string[] = [];
  if (params.previousTranslatedTail?.trim()) {
    parts.push(
      'ĐOẠN CUỐI CỦA BẢN DỊCH LIỀN TRƯỚC (chỉ để nối mạch văn và giữ xưng hô, TUYỆT ĐỐI KHÔNG dịch/lặp lại):',
      `<<<\n${params.previousTranslatedTail.trim()}\n>>>`,
      '',
    );
  } else if (params.previousSourceExcerpt?.trim()) {
    parts.push(
      'NGỮ CẢNH GỐC LIỀN TRƯỚC (chỉ để hiểu mạch chuyện, KHÔNG dịch phần này):',
      `<<<\n${params.previousSourceExcerpt.trim()}\n>>>`,
      '',
    );
  }

  parts.push(
    'VĂN BẢN CẦN DỊCH SANG TIẾNG VIỆT:',
    params.cleanSourceText.trim(),
  );
  return parts.join('\n');
}

function areProfilesEffectivelyEqual(
  a: TranslationStyleProfile,
  b: TranslationStyleProfile,
): boolean {
  if (a.genreId !== b.genreId) return false;
  if (a.styleSummary.trim() !== b.styleSummary.trim()) return false;
  if (a.narrativeVoice.trim() !== b.narrativeVoice.trim()) return false;
  if (a.pronounRules.trim() !== b.pronounRules.trim()) return false;
  if (a.userNotes.trim() !== b.userNotes.trim()) return false;
  if (a.glossary.length !== b.glossary.length) return false;
  return a.glossary.every(
    (entry, idx) =>
      entry.source.trim() === b.glossary[idx]?.source.trim() &&
      entry.target.trim() === b.glossary[idx]?.target.trim(),
  );
}

export async function analyzeBookTranslationProfile(params: {
  bookId: string;
  sourceLanguage: BookLanguageCode;
  openingSample: string;
  bookTitle?: string;
  author?: string;
  category?: string;
  existingProfile?: TranslationStyleProfile | null;
  preserveUserNotes?: boolean;
  persist?: boolean;
  priority?: GeminiRequestPriority;
  signal?: AbortSignal;
  deps?: TtsTranslationDeps;
}): Promise<TranslationStyleProfile> {
  const cleanSample = String(params.openingSample || '').trim();
  const baseProfile =
    params.existingProfile ||
    buildDefaultTranslationProfile({
      bookId: params.bookId,
      sourceLanguage: params.sourceLanguage,
      category: params.category,
    });
  const preservedNotes = params.preserveUserNotes ? baseProfile.userNotes : '';

  if (cleanSample.length < 60) {
    const fallback: TranslationStyleProfile = {
      ...baseProfile,
      sourceLanguage: params.sourceLanguage,
      userNotes: preservedNotes,
      updatedAt: Date.now(),
    };
    if (params.persist !== false) {
      return saveTranslationProfile(fallback);
    }
    return fallback;
  }

  const coordinator = params.deps?.coordinator || geminiApiCoordinator;
  const resolveKeys = params.deps?.getKeys || getEffectiveGeminiKeys;
  const postApi = params.deps?.postApi || postReaderApi;
  const keys = resolveKeys();
  if (!keys.length) {
    const fallback: TranslationStyleProfile = {
      ...baseProfile,
      sourceLanguage: params.sourceLanguage,
      userNotes: preservedNotes,
      updatedAt: Date.now(),
    };
    return params.persist !== false ? saveTranslationProfile(fallback) : fallback;
  }

  const { systemInstruction, prompt } = buildTranslationProfilePrompt({
    bookTitle: params.bookTitle,
    author: params.author,
    category: params.category,
    sourceLanguage: params.sourceLanguage,
    openingSample: cleanSample,
  });

  const { result: rawJsonText } = await coordinator.executeAcrossModels({
    keys: resolveKeys,
    models: [TRANSLATION_MODEL],
    estimatedTokens: estimatePromptTokens(systemInstruction, prompt),
    signal: params.signal,
    requestId: `tts-translate-profile:${params.bookId}`,
    priority: params.priority || 'playback',
    execute: async (key, model) => {
      const response = await postApi(
        '/api/gemini/generate',
        {
          model,
          contents: prompt,
          config: {
            systemInstruction,
            temperature: 0.25,
            responseMimeType: 'application/json',
          },
        },
        key,
        params.signal,
      );
      return extractTextFromGeminiResponse(response.data);
    },
  });

  const parsed = parseProfileJson(rawJsonText);
  const defaultFallback = buildDefaultTranslationProfile({
    bookId: params.bookId,
    sourceLanguage: params.sourceLanguage,
    category: params.category,
    userNotes: preservedNotes,
  });
  const nextGenreId = parsed?.genreId || defaultFallback.genreId;
  const nextGenre = getTranslationGenreOption(nextGenreId);

  const nextProfile: TranslationStyleProfile = {
    bookId: params.bookId,
    sourceLanguage: params.sourceLanguage,
    genreId: nextGenreId,
    styleSummary: parsed?.styleSummary || nextGenre.stylePrompt,
    narrativeVoice: parsed?.narrativeVoice || defaultFallback.narrativeVoice,
    pronounRules: parsed?.pronounRules || defaultFallback.pronounRules,
    glossary: parsed?.glossary || [],
    userNotes: preservedNotes,
    revision: params.existingProfile
      ? Math.max(1, params.existingProfile.revision) + 1
      : 1,
    autoGenerated: Boolean(parsed),
    updatedAt: Date.now(),
  };

  if (params.persist === false) {
    return nextProfile;
  }
  return saveTranslationProfile(nextProfile);
}

export async function getOrCreateTranslationProfile(params: {
  bookId: string;
  sourceLanguage: BookLanguageCode;
  openingSample?: string;
  bookTitle?: string;
  author?: string;
  category?: string;
  priority?: GeminiRequestPriority;
  signal?: AbortSignal;
  onPhaseChange?: (phase: TranslationPhase) => void;
  deps?: TtsTranslationDeps;
}): Promise<TranslationStyleProfile> {
  const existing = await getTranslationProfile(params.bookId);
  if (existing && existing.sourceLanguage === params.sourceLanguage) {
    return existing;
  }

  const dedupKey = `${params.bookId}::${params.sourceLanguage}`;
  const inFlight = inFlightProfilePromises.get(dedupKey);
  if (inFlight) {
    params.onPhaseChange?.('analyzing_profile');
    return inFlight;
  }

  params.onPhaseChange?.('analyzing_profile');
  const promise = (async () => {
    try {
      return await analyzeBookTranslationProfile({
        bookId: params.bookId,
        sourceLanguage: params.sourceLanguage,
        openingSample: params.openingSample || '',
        bookTitle: params.bookTitle,
        author: params.author,
        category: params.category,
        existingProfile: existing,
        preserveUserNotes: Boolean(existing?.userNotes),
        persist: true,
        priority: params.priority,
        signal: params.signal,
        deps: params.deps,
      });
    } catch (error) {
      if (params.signal?.aborted) throw error;
      log.warn('[TTS Translation] Không thể phân tích hồ sơ tự động, dùng mặc định:', error);
      const fallback = buildDefaultTranslationProfile({
        bookId: params.bookId,
        sourceLanguage: params.sourceLanguage,
        category: params.category,
        userNotes: existing?.userNotes,
      });
      return saveTranslationProfile(fallback);
    } finally {
      inFlightProfilePromises.delete(dedupKey);
    }
  })();

  inFlightProfilePromises.set(dedupKey, promise);
  return promise;
}

export async function updateTranslationProfile(
  bookId: string,
  sourceLanguage: BookLanguageCode,
  patch: Partial<
    Pick<
      TranslationStyleProfile,
      'genreId' | 'styleSummary' | 'narrativeVoice' | 'pronounRules' | 'glossary' | 'userNotes'
    >
  >,
  options: { category?: string | null; forceBumpRevision?: boolean } = {},
): Promise<TranslationStyleProfile> {
  const existing =
    (await getTranslationProfile(bookId)) ||
    buildDefaultTranslationProfile({
      bookId,
      sourceLanguage,
      category: options.category,
    });
  const nextGenreId = patch.genreId ?? existing.genreId;
  const genreChanged = patch.genreId !== undefined && patch.genreId !== existing.genreId;
  const defaultStyle = getTranslationGenreOption(nextGenreId).stylePrompt;
  const draft: TranslationStyleProfile = {
    ...existing,
    bookId,
    sourceLanguage,
    genreId: nextGenreId,
    styleSummary:
      patch.styleSummary !== undefined
        ? patch.styleSummary.trim() || defaultStyle
        : genreChanged
          ? defaultStyle
          : existing.styleSummary,
    narrativeVoice:
      patch.narrativeVoice !== undefined ? patch.narrativeVoice.trim() : existing.narrativeVoice,
    pronounRules:
      patch.pronounRules !== undefined ? patch.pronounRules.trim() : existing.pronounRules,
    glossary: patch.glossary !== undefined ? patch.glossary : existing.glossary,
    userNotes: patch.userNotes !== undefined ? patch.userNotes.trim() : existing.userNotes,
    autoGenerated: false,
    updatedAt: Date.now(),
  };

  const changed = options.forceBumpRevision || !areProfilesEffectivelyEqual(existing, draft);
  draft.revision = changed ? Math.max(1, existing.revision) + 1 : Math.max(1, existing.revision);
  return saveTranslationProfile(draft);
}

export interface TranslateChunkResult {
  translatedText: string;
  tailExcerpt: string;
  sourceTextHash: string;
  profile: TranslationStyleProfile;
  cached: boolean;
}

export async function translateCleanChunkForTts(params: {
  bookId: string;
  sourceText: string;
  sourceLanguage: BookLanguageCode;
  profile?: TranslationStyleProfile | null;
  openingSample?: string;
  bookTitle?: string;
  author?: string;
  category?: string;
  chunkIndex?: number;
  previousTranslatedTail?: string;
  previousSourceExcerpt?: string;
  priority?: GeminiRequestPriority;
  signal?: AbortSignal;
  onPhaseChange?: (phase: TranslationPhase) => void;
  deps?: TtsTranslationDeps;
}): Promise<TranslateChunkResult> {
  const cleanSource = String(params.sourceText || '').trim();
  if (!cleanSource) {
    throw new Error('Đoạn văn bản trống, không thể dịch sang tiếng Việt.');
  }
  if (params.signal?.aborted) {
    throw new DOMException('Đã hủy yêu cầu dịch sách.', 'AbortError');
  }

  const profile =
    params.profile && params.profile.sourceLanguage === params.sourceLanguage
      ? params.profile
      : await getOrCreateTranslationProfile({
          bookId: params.bookId,
          sourceLanguage: params.sourceLanguage,
          openingSample: params.openingSample || cleanSource,
          bookTitle: params.bookTitle,
          author: params.author,
          category: params.category,
          priority: params.priority,
          signal: params.signal,
          onPhaseChange: params.onPhaseChange,
          deps: params.deps,
        });

  const sourceTextHash = computeChunkTextHash(cleanSource);
  const cachedEntry = await getTranslatedChunk({
    bookId: params.bookId,
    sourceLanguage: params.sourceLanguage,
    profileRevision: profile.revision,
    sourceTextHash,
  });
  if (cachedEntry && cachedEntry.translatedText.trim().length > 0) {
    params.onPhaseChange?.('cache_hit');
    return {
      translatedText: cachedEntry.translatedText,
      tailExcerpt: cachedEntry.tailExcerpt || extractTailExcerpt(cachedEntry.translatedText),
      sourceTextHash,
      profile,
      cached: true,
    };
  }

  const dedupKey = `${params.bookId}::${params.sourceLanguage}::r${profile.revision}::${sourceTextHash}`;
  const inFlight = inFlightChunkPromises.get(dedupKey);
  if (inFlight) {
    params.onPhaseChange?.('translating_chunk');
    return inFlight;
  }

  const resolveKeys = params.deps?.getKeys || getEffectiveGeminiKeys;
  const keys = resolveKeys();
  if (!keys.length) {
    throw new Error('Chưa cấu hình Gemini API Key để dịch sách sang tiếng Việt.');
  }

  const promise = (async (): Promise<TranslateChunkResult> => {
    try {
      let resolvedPrevTail = params.previousTranslatedTail?.trim() || '';
      if (!resolvedPrevTail && params.chunkIndex !== undefined && params.chunkIndex > 0) {
        const prevEntry = await getTranslatedChunkByIndex({
          bookId: params.bookId,
          sourceLanguage: params.sourceLanguage,
          profileRevision: profile.revision,
          chunkIndex: params.chunkIndex - 1,
        });
        if (prevEntry?.tailExcerpt) {
          resolvedPrevTail = prevEntry.tailExcerpt;
        } else if (prevEntry?.translatedText) {
          resolvedPrevTail = extractTailExcerpt(prevEntry.translatedText);
        }
      }

      if (params.signal?.aborted) {
        throw new DOMException('Đã hủy yêu cầu dịch sách.', 'AbortError');
      }

      params.onPhaseChange?.('translating_chunk');
      const coordinator = params.deps?.coordinator || geminiApiCoordinator;
      const postApi = params.deps?.postApi || postReaderApi;
      const policyState = await hydrateCopyrightPolicyState(params.bookId, 'tts_translate');
      const attemptPlan = planCopyrightAttempt(policyState);

      const requestTranslation = async (
        sourcePiece: string,
        prevTail: string,
        prevSource: string | undefined,
        options: { recitationDepth?: CopyrightRewriteDepth; suffix: string },
      ): Promise<string> => {
        if (params.signal?.aborted) {
          throw new DOMException('Đã hủy yêu cầu dịch sách.', 'AbortError');
        }
        const systemInstruction = buildChunkTranslationSystemInstruction(profile, {
          recitationDepth: options.recitationDepth,
        });
        const prompt = buildChunkTranslationPrompt({
          cleanSourceText: sourcePiece,
          previousTranslatedTail: prevTail || undefined,
          previousSourceExcerpt: !prevTail ? prevSource : undefined,
        });
        const temperature = options.recitationDepth
          ? getUnifiedParaphraseTemperature(options.recitationDepth)
          : 0.35;
        const { result: rawTranslated } = await coordinator.executeAcrossModels({
          keys: resolveKeys,
          models: [TRANSLATION_MODEL],
          estimatedTokens: estimatePromptTokens(systemInstruction, prompt, sourcePiece),
          signal: params.signal,
          requestId: `tts-translate-chunk:${params.bookId}:${params.chunkIndex ?? 'x'}${options.suffix}`,
          priority: params.priority || 'playback',
          execute: async (key, model) => {
            const response = await postApi(
              '/api/gemini/generate',
              {
                model,
                contents: prompt,
                config: {
                  systemInstruction,
                  temperature,
                },
              },
              key,
              params.signal,
            );
            return extractTextFromGeminiResponse(response.data);
          },
        });
        if (params.signal?.aborted) {
          throw new DOMException('Đã hủy yêu cầu dịch sách.', 'AbortError');
        }
        let cleaned = cleanTranslatedTextForTts(rawTranslated);
        if (prevTail) {
          cleaned = stripRepeatedTailPrefix(cleaned, prevTail);
        }
        if (!cleaned) {
          throw new Error('Gemini không trả về bản dịch tiếng Việt hợp lệ.');
        }
        return cleaned;
      };

      const maxSplitDepth = 2;
      let usedRewrite = false;
      let encounteredRecitation = false;
      let hitDeepRewriteOrSplit = false;

      const translateWithRecovery = async (
        sourcePiece: string,
        prevTail: string,
        prevSource: string | undefined,
        splitDepth: number,
        preferNaturalFirst: boolean,
        suffixPrefix: string,
      ): Promise<string> => {
        const tiers: Array<CopyrightRewriteDepth | undefined> = preferNaturalFirst
          ? ['natural', 'deep']
          : [undefined, 'natural', 'deep'];

        let lastRecitationError: unknown = null;
        for (const tier of tiers) {
          const tierSuffix = tier ? `${suffixPrefix}:${tier}` : suffixPrefix;
          try {
            const text = await requestTranslation(sourcePiece, prevTail, prevSource, {
              recitationDepth: tier,
              suffix: tierSuffix,
            });
            if (tier) {
              usedRewrite = true;
              if (tier === 'deep') {
                hitDeepRewriteOrSplit = true;
              }
            }
            return text;
          } catch (error) {
            if (params.signal?.aborted) throw error;
            if (!isUnifiedCopyrightRecitationError(error)) {
              throw error;
            }
            encounteredRecitation = true;
            lastRecitationError = error;
            if (tier === 'natural') {
              hitDeepRewriteOrSplit = true;
            }
            log.warn(
              `[TTS Translation] Recitation blocked (${tier ?? 'original'}) chunk=${params.chunkIndex ?? 'x'} depth=${splitDepth}, escalating...`,
            );
          }
        }

        if (splitDepth < maxSplitDepth) {
          const halves = splitTextBalancedForCopyright(sourcePiece);
          if (halves) {
            hitDeepRewriteOrSplit = true;
            usedRewrite = true;
            const [left, right] = halves;
            const leftTranslated = await translateWithRecovery(
              left,
              prevTail,
              prevSource,
              splitDepth + 1,
              true,
              `${suffixPrefix}:L${splitDepth + 1}`,
            );
            const leftTail = extractTailExcerpt(leftTranslated);
            const rightTranslated = await translateWithRecovery(
              right,
              leftTail,
              undefined,
              splitDepth + 1,
              true,
              `${suffixPrefix}:R${splitDepth + 1}`,
            );
            return `${leftTranslated}\n\n${rightTranslated}`.trim();
          }
        }

        const blockedErr =
          lastRecitationError instanceof Error
            ? lastRecitationError
            : new Error('Đoạn văn bị bộ lọc bản quyền chặn khi dịch sang tiếng Việt.');
        throw blockedErr;
      };

      let translatedText: string;
      try {
        translatedText = await translateWithRecovery(
          cleanSource,
          resolvedPrevTail,
          params.previousSourceExcerpt,
          0,
          attemptPlan.preferDirectRewrite,
          '',
        );
      } catch (error) {
        if (!params.signal?.aborted && isUnifiedCopyrightRecitationError(error)) {
          updateCopyrightPolicyState(params.bookId, 'tts_translate', (curr) =>
            recordCopyrightRecitationBlocked(curr, {
              isProbe: attemptPlan.isProbe,
              escalateDirect: true,
            }),
          );
        }
        throw error;
      }

      if (usedRewrite) {
        updateCopyrightPolicyState(params.bookId, 'tts_translate', (curr) => {
          const next = encounteredRecitation
            ? recordCopyrightRecitationBlocked(curr, {
                isProbe: attemptPlan.isProbe,
                escalateDirect: hitDeepRewriteOrSplit,
              })
            : curr;
          return recordCopyrightRewriteSuccess(next);
        });
      } else {
        updateCopyrightPolicyState(params.bookId, 'tts_translate', (curr) =>
          recordCopyrightOriginalSuccess(curr, {
            isProbe: attemptPlan.isProbe,
          }),
        );
      }

      const tailExcerpt = extractTailExcerpt(translatedText);
      await saveTranslatedChunk({
        bookId: params.bookId,
        chunkIndex: params.chunkIndex,
        sourceTextHash,
        sourceLanguage: params.sourceLanguage,
        profileRevision: profile.revision,
        translatedText,
        tailExcerpt,
      });

      log.tts('translation.chunk.success', {
        bookId: params.bookId,
        chunkIndex: params.chunkIndex,
        sourceLanguage: params.sourceLanguage,
        profileRevision: profile.revision,
        sourceChars: cleanSource.length,
        translatedChars: translatedText.length,
        usedPrevTail: Boolean(resolvedPrevTail),
        usedCopyrightRewrite: usedRewrite,
        model: TRANSLATION_MODEL,
      });

      return {
        translatedText,
        tailExcerpt,
        sourceTextHash,
        profile,
        cached: false,
      };
    } finally {
      inFlightChunkPromises.delete(dedupKey);
    }
  })();

  inFlightChunkPromises.set(dedupKey, promise);
  return promise;
}
