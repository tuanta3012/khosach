export type CopyrightChannel =
  | 'ocr'
  | 'tts_translate'
  | 'tts_online'
  | 'audiobook_offline'
  | 'translate';

export type CopyrightAdaptiveMode =
  | 'original'
  | 'split_then_rewrite'
  | 'direct_rewrite';

export type CopyrightRewriteDepth = 'natural' | 'deep';

export interface CopyrightPolicyState {
  key: string;
  bookKey: string;
  channel: CopyrightChannel;
  mode: CopyrightAdaptiveMode;
  consecutiveRecitations: number;
  consecutiveOriginalSuccesses: number;
  unitsSinceLastProbe: number;
  probeInterval: number;
  updatedAt: number;
}

export interface CopyrightAttemptPlan {
  mode: CopyrightAdaptiveMode;
  isProbe: boolean;
  preferDirectRewrite: boolean;
  preferSplitFirst: boolean;
  unitsSinceLastProbe: number;
  probeInterval: number;
}

export const DEFAULT_COPYRIGHT_PROBE_INTERVAL = 12;
export const MAX_COPYRIGHT_PROBE_INTERVAL = 15;
export const COPYRIGHT_DOWNGRADE_ORIGINAL_SUCCESS_THRESHOLD = 2;
export const COPYRIGHT_DIRECT_REWRITE_ESCALATION_THRESHOLD = 2;

const DB_NAME = 'khosach_copyright_policy_v1';
const DB_VERSION = 1;
const STORE_NAME = 'policies';
const MAX_MEMORY_ENTRIES = 300;
const MAX_IDB_ENTRIES = 500;
const PERSIST_DEBOUNCE_MS = 250;

const memoryStore = new Map<string, CopyrightPolicyState>();
const hydratePromises = new Map<string, Promise<CopyrightPolicyState>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

export function normalizeBookPolicyKey(bookKey: string | undefined | null): string {
  const cleaned = String(bookKey || '').trim().replace(/\s+/g, ' ');
  return cleaned || '__global__';
}

export function buildCopyrightPolicyStorageKey(
  bookKey: string | undefined | null,
  channel: CopyrightChannel,
): string {
  return `${normalizeBookPolicyKey(bookKey)}::${channel}`;
}

export function createDefaultCopyrightPolicyState(
  bookKey: string | undefined | null,
  channel: CopyrightChannel,
  now = Date.now(),
): CopyrightPolicyState {
  const normalizedBookKey = normalizeBookPolicyKey(bookKey);
  return {
    key: buildCopyrightPolicyStorageKey(normalizedBookKey, channel),
    bookKey: normalizedBookKey,
    channel,
    mode: 'original',
    consecutiveRecitations: 0,
    consecutiveOriginalSuccesses: 0,
    unitsSinceLastProbe: 0,
    probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
    updatedAt: now,
  };
}

function clampProbeInterval(value: unknown): number {
  const parsed = typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value)
    : DEFAULT_COPYRIGHT_PROBE_INTERVAL;
  return Math.min(MAX_COPYRIGHT_PROBE_INTERVAL, Math.max(10, parsed));
}

function sanitizeLoadedState(
  raw: unknown,
  bookKey: string,
  channel: CopyrightChannel,
): CopyrightPolicyState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<CopyrightPolicyState>;
  const mode: CopyrightAdaptiveMode =
    obj.mode === 'direct_rewrite' || obj.mode === 'split_then_rewrite' || obj.mode === 'original'
      ? obj.mode
      : 'original';
  const normalizedBookKey = normalizeBookPolicyKey(bookKey);
  return {
    key: buildCopyrightPolicyStorageKey(normalizedBookKey, channel),
    bookKey: normalizedBookKey,
    channel,
    mode,
    consecutiveRecitations: Math.max(0, Math.floor(Number(obj.consecutiveRecitations) || 0)),
    consecutiveOriginalSuccesses: Math.max(0, Math.floor(Number(obj.consecutiveOriginalSuccesses) || 0)),
    unitsSinceLastProbe: Math.max(0, Math.floor(Number(obj.unitsSinceLastProbe) || 0)),
    probeInterval: clampProbeInterval(obj.probeInterval),
    updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now(),
  };
}

export function planCopyrightAttempt(state: CopyrightPolicyState): CopyrightAttemptPlan {
  const probeInterval = clampProbeInterval(state.probeInterval);
  if (state.mode === 'original') {
    return {
      mode: 'original',
      isProbe: false,
      preferDirectRewrite: false,
      preferSplitFirst: false,
      unitsSinceLastProbe: 0,
      probeInterval,
    };
  }
  if (state.mode === 'split_then_rewrite') {
    return {
      mode: 'split_then_rewrite',
      isProbe: false,
      preferDirectRewrite: false,
      preferSplitFirst: true,
      unitsSinceLastProbe: 0,
      probeInterval,
    };
  }
  const shouldProbeOriginal = state.unitsSinceLastProbe >= probeInterval;
  return {
    mode: 'direct_rewrite',
    isProbe: shouldProbeOriginal,
    preferDirectRewrite: !shouldProbeOriginal,
    preferSplitFirst: false,
    unitsSinceLastProbe: state.unitsSinceLastProbe,
    probeInterval,
  };
}

export function recordCopyrightOriginalSuccess(
  state: CopyrightPolicyState,
  options: { isProbe?: boolean; now?: number } = {},
): CopyrightPolicyState {
  const now = options.now ?? Date.now();
  if (state.mode === 'original') {
    return {
      ...state,
      consecutiveRecitations: 0,
      consecutiveOriginalSuccesses: Math.min(999, state.consecutiveOriginalSuccesses + 1),
      unitsSinceLastProbe: 0,
      probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
      updatedAt: now,
    };
  }

  if (state.mode === 'direct_rewrite') {
    // Original succeeded (via scheduled probe or manual retry) -> step down cautiously
    return {
      ...state,
      mode: 'split_then_rewrite',
      consecutiveRecitations: 0,
      consecutiveOriginalSuccesses: 1,
      unitsSinceLastProbe: 0,
      probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
      updatedAt: now,
    };
  }

  // split_then_rewrite -> downgrade to original after threshold consecutive clean original successes
  const nextClean = state.consecutiveOriginalSuccesses + 1;
  if (nextClean >= COPYRIGHT_DOWNGRADE_ORIGINAL_SUCCESS_THRESHOLD) {
    return {
      ...state,
      mode: 'original',
      consecutiveRecitations: 0,
      consecutiveOriginalSuccesses: nextClean,
      unitsSinceLastProbe: 0,
      probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
      updatedAt: now,
    };
  }
  return {
    ...state,
    consecutiveRecitations: 0,
    consecutiveOriginalSuccesses: nextClean,
    unitsSinceLastProbe: 0,
    updatedAt: now,
  };
}

export function recordCopyrightRewriteSuccess(
  state: CopyrightPolicyState,
  options: { now?: number } = {},
): CopyrightPolicyState {
  const now = options.now ?? Date.now();
  if (state.mode === 'direct_rewrite') {
    return {
      ...state,
      consecutiveOriginalSuccesses: 0,
      unitsSinceLastProbe: Math.min(state.probeInterval, state.unitsSinceLastProbe + 1),
      updatedAt: now,
    };
  }
  return {
    ...state,
    consecutiveOriginalSuccesses: 0,
    updatedAt: now,
  };
}

export function recordCopyrightRecitationBlocked(
  state: CopyrightPolicyState,
  options: { isProbe?: boolean; escalateDirect?: boolean; now?: number } = {},
): CopyrightPolicyState {
  const now = options.now ?? Date.now();
  const nextConsecutive = Math.min(999, state.consecutiveRecitations + 1);

  if (state.mode === 'original') {
    const shouldGoDirect =
      Boolean(options.escalateDirect) ||
      nextConsecutive >= COPYRIGHT_DIRECT_REWRITE_ESCALATION_THRESHOLD;
    return {
      ...state,
      mode: shouldGoDirect ? 'direct_rewrite' : 'split_then_rewrite',
      consecutiveRecitations: nextConsecutive,
      consecutiveOriginalSuccesses: 0,
      unitsSinceLastProbe: 0,
      probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
      updatedAt: now,
    };
  }

  if (state.mode === 'split_then_rewrite') {
    const shouldGoDirect =
      Boolean(options.escalateDirect) ||
      nextConsecutive >= COPYRIGHT_DIRECT_REWRITE_ESCALATION_THRESHOLD;
    return {
      ...state,
      mode: shouldGoDirect ? 'direct_rewrite' : 'split_then_rewrite',
      consecutiveRecitations: nextConsecutive,
      consecutiveOriginalSuccesses: 0,
      unitsSinceLastProbe: 0,
      probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
      updatedAt: now,
    };
  }

  // Already in direct_rewrite
  if (options.isProbe) {
    return {
      ...state,
      consecutiveRecitations: nextConsecutive,
      consecutiveOriginalSuccesses: 0,
      unitsSinceLastProbe: 0,
      probeInterval: Math.min(MAX_COPYRIGHT_PROBE_INTERVAL, clampProbeInterval(state.probeInterval) + 1),
      updatedAt: now,
    };
  }

  return {
    ...state,
    consecutiveRecitations: nextConsecutive,
    consecutiveOriginalSuccesses: 0,
    updatedAt: now,
  };
}

const RECITATION_REASON_REGEX =
  /\b(RECITATION|IMAGE_RECITATION|COPYRIGHT_RECITATION)\b/i;
const RECITATION_MESSAGE_REGEX =
  /recitation|trùng khớp tài liệu bản quyền|bản quyền\/trích dẫn|chặn trích dẫn|copyright.*filter|copyright.*block/i;
const NON_COPYRIGHT_ERROR_REGEX =
  /\b(429|500|502|503|504)\b|rate.?limit|quota|timeout|timed out|deadline|failed to fetch|socket|network|econn|dns|offline|api.?key|permission_denied|unauthenticated|abort/i;

export function isUnifiedCopyrightRecitationError(
  error: unknown,
  fallbackStatus?: number,
): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const rec = error as {
      copyrightRecitation?: unknown;
      contentBlockedReason?: unknown;
      status?: unknown;
      message?: unknown;
      name?: unknown;
      cause?: unknown;
      code?: unknown;
      reason?: unknown;
    };
    if (rec.copyrightRecitation === true) return true;
    const reasonStr = String(rec.contentBlockedReason || '');
    if (RECITATION_REASON_REGEX.test(reasonStr)) return true;
    if (rec.name === 'CopyrightRetryFailedError') return true;
    const msg = typeof rec.message === 'string' ? rec.message : '';
    const status = typeof rec.status === 'number' ? rec.status : fallbackStatus;
    if (
      status !== undefined &&
      status !== 400 &&
      !RECITATION_REASON_REGEX.test(reasonStr) &&
      !RECITATION_MESSAGE_REGEX.test(msg)
    ) {
      return false;
    }
    if (RECITATION_MESSAGE_REGEX.test(msg)) return true;
    if (rec.cause && rec.cause !== error) {
      return isUnifiedCopyrightRecitationError(rec.cause, status);
    }
    return false;
  }
  const text = String(error);
  if (NON_COPYRIGHT_ERROR_REGEX.test(text) && !RECITATION_MESSAGE_REGEX.test(text)) {
    return false;
  }
  return RECITATION_MESSAGE_REGEX.test(text) || RECITATION_REASON_REGEX.test(text);
}

export function isRecitationBlockedReason(reason: string | undefined | null): boolean {
  return Boolean(reason && RECITATION_REASON_REGEX.test(reason));
}

export function getUnifiedParaphraseTemperature(depth: CopyrightRewriteDepth = 'natural'): number {
  return depth === 'deep' ? 0.5 : 0.35;
}

export function buildUnifiedOcrParaphraseInstruction(
  depth: CopyrightRewriteDepth = 'natural',
): string {
  if (depth === 'deep') {
    return [
      'You assist personal audiobook listening from a scanned book excerpt.',
      'Read the body prose in the image and rewrite it substantially in the same language (e.g. Vietnamese stays Vietnamese), reordering clauses and using fresh natural phrasing so sentences are clearly distinct from the printed wording while preserving 100% of facts, names, numbers, tone, and paragraph flow.',
      'Do NOT add commentary, intros, or explanations. Omit running headers, footers, page numbers, and watermarks.',
      'If the image has only blank space, artwork, or no readable body prose, return exactly [EMPTY_PAGE].',
    ].join(' ');
  }
  return [
    'You assist personal audiobook listening from a scanned book excerpt.',
    'Read the body prose in the image and rewrite it naturally in the same language (e.g. Vietnamese stays Vietnamese), preserving all facts, ideas, tone, and paragraph flow without copying sentences verbatim.',
    'Do NOT add commentary, intros, or explanations. Omit running headers, footers, page numbers, and watermarks.',
    'If the image has only blank space, artwork, or no readable body prose, return exactly [EMPTY_PAGE].',
  ].join(' ');
}

export function buildUnifiedOcrParaphrasePrompt(params: {
  pageNumber: number;
  totalPages: number;
  bandHint?: string;
  depth?: CopyrightRewriteDepth;
}): string {
  const bandSuffix = params.bandHint ? ` (${params.bandHint})` : '';
  if (params.depth === 'deep') {
    return `Rewrite the readable body prose from scanned PDF page ${params.pageNumber}/${params.totalPages}${bandSuffix} in its original language using fresh sentence structures and natural phrasing for personal audiobook listening, preserving every fact, name, number, and paragraph break without copying source sentences verbatim:`;
  }
  return `Naturally paraphrase the readable body prose from scanned PDF page ${params.pageNumber}/${params.totalPages}${bandSuffix} in its original language for personal audiobook listening, preserving full meaning and paragraph structure:`;
}

export function buildUnifiedTtsRewriteInstruction(params: {
  languageCode?: string;
  languageName?: string;
  depth?: CopyrightRewriteDepth;
}): string {
  const depth = params.depth ?? 'natural';
  const isVietnamese = !params.languageCode || params.languageCode === 'vi';
  if (isVietnamese) {
    const styleLine = depth === 'deep'
      ? 'Hãy tái cấu trúc rõ rệt các câu (đảo vế, tách/gộp câu mượt mà, thay cách diễn đạt và từ nối tự nhiên) để khác biệt rõ so với câu chữ gốc nhưng vẫn giữ trọn 100% nội dung và mạch đoạn văn.'
      : 'Diễn đạt lại tự nhiên, mượt mà khi đọc thành tiếng, thay đổi cấu trúc câu và cách dùng từ vừa đủ so với bản gốc mà vẫn giữ trọn 100% nội dung và mạch đoạn văn.';
    return [
      'Bạn là biên tập viên chuẩn hóa văn bản tiếng Việt cho hệ thống đọc sách nói (AudioBook / TTS).',
      styleLine,
      '',
      'QUY TẮC BẮT BUỘC:',
      '1. Bảo toàn tuyệt đối thông tin: giữ nguyên toàn bộ tình tiết, hành động, cảm xúc, tên riêng nhân vật, địa danh, thời gian, số liệu, ngôi kể và thì động từ. Không tóm tắt, không lược bỏ chi tiết.',
      '2. Giữ độ dài tự nhiên: tương đương bản gốc (khoảng 0.85x–1.22x số từ), không thêm lời dẫn, lời mở đầu, giải thích hay bình luận.',
      '3. Giữ nguyên lời thoại, sắc thái nhân vật và bố cục ngắt đoạn tự nhiên.',
      '4. Chỉ trả về duy nhất văn bản tiếng Việt thuần sẵn sàng để đọc TTS, không tiêu đề thừa, không ngoặc vuông hay định dạng Markdown.',
    ].join('\n');
  }

  const langName = params.languageName || 'the original language';
  const styleLine = depth === 'deep'
    ? `Substantially restructure sentences in ${langName} (reordering clauses, blending or splitting sentences smoothly, and using fresh natural wording) so phrasing is clearly distinct from the source while preserving 100% of facts and paragraph flow.`
    : `Paraphrase the passage naturally in spoken ${langName}, varying sentence structures and ordinary phrasing without copying sentences verbatim while preserving 100% of the meaning and paragraph flow.`;

  return [
    `You are an audiobook narration editor for ${langName} Text-to-Speech.`,
    styleLine,
    '',
    'MANDATORY RULES:',
    '1. Preserve all plot events, emotions, character names, places, dates, numbers, narrative point of view, and verb tense. Do not summarize or omit details.',
    '2. Keep natural spoken length (roughly 0.85x–1.22x original units). Never add intros, commentary, or explanations.',
    `3. Write strictly in ${langName}. Do NOT translate into Vietnamese or any other language.`,
    '4. Output clean plain text ready for TTS with no titles, brackets, or Markdown.',
  ].join('\n');
}

export function buildUnifiedTtsRewritePrompt(params: {
  text: string;
  languageCode?: string;
  languageName?: string;
  originalWordCount?: number;
  depth?: CopyrightRewriteDepth;
}): string {
  const depth = params.depth ?? 'natural';
  const isVietnamese = !params.languageCode || params.languageCode === 'vi';
  const words = params.originalWordCount ?? Math.max(1, params.text.trim().split(/\s+/).length);
  const targetMaxWords = Math.max(8, Math.floor(words * 1.22));
  if (!isVietnamese) {
    const langName = params.languageName || 'the original language';
    const action = depth === 'deep'
      ? `Rewrite with fresh sentence structures and clearly varied natural phrasing`
      : `Naturally paraphrase`;
    return [
      `${action} the following ${langName} passage (${words} word/character units) for personal audiobook listening. Preserve 100% of facts, names, numbers, and point of view; add NO preamble; keep length around 0.85x–1.22x (<= ${targetMaxWords} units) and keep strictly in ${langName}:`,
      '',
      '"""',
      params.text,
      '"""',
    ].join('\n');
  }
  const action = depth === 'deep'
    ? 'Hãy tái cấu trúc và diễn đạt lại rõ rệt đoạn văn bản tiếng Việt dưới đây'
    : 'Hãy diễn đạt lại tự nhiên đoạn văn bản tiếng Việt dưới đây';
  return [
    `${action} (bản gốc khoảng ${words} từ) để đọc sách nói mượt mà. Giữ nguyên 100% ý, tên riêng, số liệu, ngôi kể và nhịp đoạn văn; KHÔNG thêm lời dẫn/mở đầu; giữ độ dài tự nhiên (<= ${targetMaxWords} từ):`,
    '',
    '"""',
    params.text,
    '"""',
  ].join('\n');
}

export function buildUnifiedDialogueRewriteInstruction(params: {
  presetName: string;
  stylePrompt: string;
  routingSystemRule: string;
  depth?: CopyrightRewriteDepth;
}): string {
  const depth = params.depth ?? 'natural';
  const rewriteRule = depth === 'deep'
    ? 'Tái cấu trúc rõ rệt các câu (đảo vế, thay từ nối và cách diễn đạt tự nhiên) để khác biệt rõ so với câu chữ gốc nhưng giữ nguyên 100% thông tin và mạch đoạn văn.'
    : 'Diễn đạt lại tự nhiên, mượt mà khi đọc thành tiếng, thay đổi cấu trúc câu và cách dùng từ vừa đủ mà vẫn giữ nguyên 100% thông tin và mạch đoạn văn.';
  return [
    'Bạn là biên tập viên kiêm đạo diễn lồng tiếng sách nói (AudioBook) tiếng Việt.',
    'Nhiệm vụ: diễn đạt lại đoạn văn bản cho tự nhiên để tránh trùng lặp câu chữ gốc và phân vai hội thoại trong cùng một lượt.',
    '',
    'QUY TẮC BẮT BUỘC:',
    '1. Bảo toàn tuyệt đối thông tin: giữ nguyên toàn bộ tình tiết, hành động, cảm xúc, tên riêng nhân vật, địa danh, thời gian, số liệu, ngôi kể và thứ tự diễn biến. Không lược bỏ chi tiết.',
    `2. ${rewriteRule}`,
    '3. Giữ độ dài tự nhiên tương đương bản gốc (khoảng 0.85x–1.25x tổng số từ phần lời nói). Cấm thêm lời dẫn mở đầu/kết thúc hoặc bình luận phụ.',
    '4. Giữ nguyên lời thoại và sắc thái nhân vật; không tách vụn lượt thoại.',
    `5. ${params.routingSystemRule}`,
    `Preset giọng đọc đang chọn: ${params.presetName}.`,
    'Định hướng văn phong preset:',
    params.stylePrompt,
    '- Đầu ra bắt buộc là JSON thuần có thuộc tính "segments"; mỗi phần tử gồm "speaker" ("Narrator" hoặc "Character 1") và "text".',
    '- Chỉ gán Character 1 cho lời thoại trực tiếp có dấu hiệu hội thoại; chỉ trả JSON thuần không markdown fence.',
  ].join('\n\n');
}

export function buildUnifiedDialogueRewritePrompt(params: {
  text: string;
  presetName: string;
  stylePrompt: string;
  routingPromptRule: string;
  originalWordCount?: number;
  depth?: CopyrightRewriteDepth;
}): string {
  const depth = params.depth ?? 'natural';
  const words = params.originalWordCount ?? Math.max(1, params.text.trim().split(/\s+/).length);
  const targetMaxWords = Math.max(8, Math.floor(words * 1.25));
  const action = depth === 'deep'
    ? 'Hãy tái cấu trúc rõ rệt và diễn đạt lại tự nhiên toàn bộ đoạn văn bản tiếng Việt dưới đây'
    : 'Hãy diễn đạt lại tự nhiên toàn bộ đoạn văn bản tiếng Việt dưới đây';
  return [
    `${action} (bản gốc khoảng ${words} từ) theo đúng phong cách giọng đọc đang chọn, đồng thời phân vai hội thoại.`,
    'Yêu cầu:',
    '- Trả về đúng JSON format: { "segments": [{ "speaker": "Narrator" | "Character 1", "text": "..." }] }.',
    params.routingPromptRule,
    '- Không tách lượt thoại vụn vặt và không thêm lời dẫn/bình luận ngoài văn bản.',
    `- Tuân thủ định hướng văn phong preset (${params.presetName}):\n${params.stylePrompt}`,
    '- Giữ nguyên tên riêng, số liệu, ngôi kể, lời thoại và thứ tự diễn biến.',
    `- Giữ độ dài tự nhiên (khoảng 0.85x–1.25x, mục tiêu <= ${targetMaxWords} từ).`,
    '',
    'Văn bản gốc:',
    '"""',
    params.text,
    '"""',
  ].join('\n\n');
}

export function buildUnifiedTranslationRecitationNote(
  depth: CopyrightRewriteDepth = 'natural',
  targetLanguage = 'tiếng Việt',
): string {
  if (depth === 'deep') {
    return `Lưu ý xử lý bản quyền: Hãy dịch thoát ý sâu sang ${targetLanguage} tự nhiên, tái cấu trúc rõ rệt câu văn và thay đổi cách diễn đạt thay vì bám sát trật tự từ hay cấu trúc câu gốc; vẫn bảo toàn 100% ý nghĩa, tên riêng, số liệu, ngôi kể, xưng hô và mạch đoạn văn. Không thêm lời dẫn hay giải thích.`;
  }
  return `Lưu ý xử lý bản quyền: Hãy dịch thoát ý tự nhiên sang ${targetLanguage} mượt mà, linh hoạt cấu trúc câu và cách dùng từ thay vì bám sát từng cụm từ gốc; vẫn bảo toàn 100% ý nghĩa, tên riêng, số liệu, ngôi kể, xưng hô và mạch đoạn văn. Không thêm lời dẫn hay giải thích.`;
}

export function splitTextBalancedForCopyright(text: string): [string, string] | null {
  const clean = String(text || '').trim();
  if (clean.length < 80) return null;
  const mid = Math.floor(clean.length / 2);
  const searchRadius = Math.min(Math.floor(clean.length * 0.35), Math.max(80, Math.floor(mid * 0.8)));
  const minPos = Math.max(24, mid - searchRadius);
  const maxPos = Math.min(clean.length - 24, mid + searchRadius);

  // 1) Paragraph break closest to middle
  let bestIdx = -1;
  let bestDist = Infinity;
  let idx = clean.indexOf('\n\n', minPos);
  while (idx >= 0 && idx <= maxPos) {
    const dist = Math.abs(idx - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
    idx = clean.indexOf('\n\n', idx + 2);
  }
  if (bestIdx > 0) {
    const left = clean.slice(0, bestIdx).trim();
    const right = clean.slice(bestIdx).trim();
    if (left.length >= 20 && right.length >= 20) return [left, right];
  }

  // 2) Single newline closest to middle
  bestIdx = -1;
  bestDist = Infinity;
  idx = clean.indexOf('\n', minPos);
  while (idx >= 0 && idx <= maxPos) {
    const dist = Math.abs(idx - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
    idx = clean.indexOf('\n', idx + 1);
  }
  if (bestIdx > 0) {
    const left = clean.slice(0, bestIdx).trim();
    const right = clean.slice(bestIdx).trim();
    if (left.length >= 20 && right.length >= 20) return [left, right];
  }

  // 3) Sentence boundary closest to middle
  const sentenceRegex = /[.!?…。！？]["”’»)\]]*\s+/g;
  sentenceRegex.lastIndex = minPos;
  let match: RegExpExecArray | null;
  bestIdx = -1;
  bestDist = Infinity;
  while ((match = sentenceRegex.exec(clean)) !== null) {
    const cut = match.index + match[0].length;
    if (cut > maxPos) break;
    const dist = Math.abs(cut - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = cut;
    }
  }
  if (bestIdx > 0) {
    const left = clean.slice(0, bestIdx).trim();
    const right = clean.slice(bestIdx).trim();
    if (left.length >= 20 && right.length >= 20) return [left, right];
  }

  // 4) Fallback whitespace near midpoint
  let spaceIdx = clean.indexOf(' ', mid);
  if (spaceIdx < 0 || spaceIdx > maxPos) {
    spaceIdx = clean.lastIndexOf(' ', mid);
  }
  if (spaceIdx >= 20 && spaceIdx <= clean.length - 20) {
    const left = clean.slice(0, spaceIdx).trim();
    const right = clean.slice(spaceIdx).trim();
    if (left.length >= 16 && right.length >= 16) return [left, right];
  }
  return null;
}

function openPolicyDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function setMemoryEntry(state: CopyrightPolicyState): void {
  if (memoryStore.has(state.key)) memoryStore.delete(state.key);
  memoryStore.set(state.key, state);
  while (memoryStore.size > MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey === undefined) break;
    memoryStore.delete(oldestKey);
  }
}

function schedulePersistPolicy(state: CopyrightPolicyState): void {
  const prev = persistTimers.get(state.key);
  if (prev !== undefined) clearTimeout(prev);
  const timer = setTimeout(() => {
    persistTimers.delete(state.key);
    void persistPolicyImmediate(state);
  }, PERSIST_DEBOUNCE_MS);
  persistTimers.set(state.key, timer);
}

async function persistPolicyImmediate(state: CopyrightPolicyState): Promise<void> {
  const db = await openPolicyDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(state);
      const countReq = store.count();
      countReq.onsuccess = () => {
        if (countReq.result > MAX_IDB_ENTRIES) {
          const allReq = store.getAll();
          allReq.onsuccess = () => {
            const items = (allReq.result as CopyrightPolicyState[])
              .slice()
              .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
            const excess = items.length - MAX_IDB_ENTRIES;
            for (let i = 0; i < excess; i += 1) {
              store.delete(items[i].key);
            }
          };
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function getCopyrightPolicyState(
  bookKey: string | undefined | null,
  channel: CopyrightChannel,
): CopyrightPolicyState {
  const key = buildCopyrightPolicyStorageKey(bookKey, channel);
  const existing = memoryStore.get(key);
  if (existing) return existing;
  const fresh = createDefaultCopyrightPolicyState(bookKey, channel);
  setMemoryEntry(fresh);
  void hydrateCopyrightPolicyState(bookKey, channel);
  return fresh;
}

export async function hydrateCopyrightPolicyState(
  bookKey: string | undefined | null,
  channel: CopyrightChannel,
): Promise<CopyrightPolicyState> {
  const normalizedBookKey = normalizeBookPolicyKey(bookKey);
  const key = buildCopyrightPolicyStorageKey(normalizedBookKey, channel);
  const existingMem = memoryStore.get(key);
  if (existingMem && existingMem.mode !== 'original') {
    return existingMem;
  }
  const pending = hydratePromises.get(key);
  if (pending) return pending;

  const task = (async (): Promise<CopyrightPolicyState> => {
    const db = await openPolicyDb();
    if (!db) {
      const current = memoryStore.get(key) || createDefaultCopyrightPolicyState(normalizedBookKey, channel);
      setMemoryEntry(current);
      return current;
    }
    const loaded = await new Promise<CopyrightPolicyState | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(sanitizeLoadedState(req.result, normalizedBookKey, channel));
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    const currentMem = memoryStore.get(key);
    if (currentMem && currentMem.updatedAt > (loaded?.updatedAt || 0) && currentMem.mode !== 'original') {
      return currentMem;
    }
    const resolved = loaded || currentMem || createDefaultCopyrightPolicyState(normalizedBookKey, channel);
    setMemoryEntry(resolved);
    return resolved;
  })().finally(() => {
    hydratePromises.delete(key);
  });

  hydratePromises.set(key, task);
  return task;
}

export function updateCopyrightPolicyState(
  bookKey: string | undefined | null,
  channel: CopyrightChannel,
  updater: (current: CopyrightPolicyState) => CopyrightPolicyState,
): CopyrightPolicyState {
  const key = buildCopyrightPolicyStorageKey(bookKey, channel);
  const current = memoryStore.get(key) || createDefaultCopyrightPolicyState(bookKey, channel);
  const next = updater(current);
  setMemoryEntry(next);
  schedulePersistPolicy(next);
  return next;
}

export function seedLegacyOcrFlagsIntoPolicy(
  bookKey: string | undefined | null,
  flags: { preferBandsFirst?: boolean; preferParaphraseFirst?: boolean },
): CopyrightPolicyState {
  const key = buildCopyrightPolicyStorageKey(bookKey, 'ocr');
  const existing = memoryStore.get(key);
  if (existing && (existing.mode !== 'original' || existing.consecutiveRecitations > 0)) {
    return existing;
  }
  if (!flags.preferBandsFirst && !flags.preferParaphraseFirst) {
    return existing || createDefaultCopyrightPolicyState(bookKey, 'ocr');
  }
  const seeded: CopyrightPolicyState = {
    ...(existing || createDefaultCopyrightPolicyState(bookKey, 'ocr')),
    mode: flags.preferParaphraseFirst ? 'direct_rewrite' : 'split_then_rewrite',
    consecutiveRecitations: flags.preferParaphraseFirst ? COPYRIGHT_DIRECT_REWRITE_ESCALATION_THRESHOLD : 1,
    consecutiveOriginalSuccesses: 0,
    unitsSinceLastProbe: 0,
    probeInterval: DEFAULT_COPYRIGHT_PROBE_INTERVAL,
    updatedAt: Date.now(),
  };
  setMemoryEntry(seeded);
  schedulePersistPolicy(seeded);
  return seeded;
}

export function resetCopyrightPolicyMemoryForTests(): void {
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  hydratePromises.clear();
  memoryStore.clear();
}
