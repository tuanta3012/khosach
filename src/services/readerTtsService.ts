import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { getEffectiveGeminiKeys } from './geminiService';
import { chunkReaderText } from './readerTextChunker';
import { log } from '../utils/logger';

const SETTINGS_STORAGE_KEY = 'khosach_reader_tts_settings_v1';
const QUOTA_STORAGE_KEY = 'khosach_reader_tts_quota_v1';
const AUDIO_DB_NAME = 'khosach-reader-audio';
const AUDIO_STORE_NAME = 'audio';
const PRIMARY_TTS_MODEL = 'gemini-3.8-flash-tts';
const FALLBACK_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const DIALOGUE_MODEL = 'gemini-3.5-flash-lite';
const RPM_LIMIT = 3;
const RPD_LIMIT = 10;
const TPM_LIMIT = 10_000;
const RPM_WINDOW_MS = 60_000;
const MIN_REQUEST_INTERVAL_MS = 20_000;

export { chunkReaderText };

export type ReaderTtsRegion = 'north' | 'south';

export interface ReaderTtsSettings {
  mode: 'single' | 'dialogue';
  region: ReaderTtsRegion;
  narratorVoice: string;
  character1Voice: string;
  character2Voice: string;
  style: string;
}

export interface ReaderDialogueSegment {
  speaker: 'Narrator' | 'Character1' | 'Character2';
  text: string;
}

export const READER_TTS_VOICES = [
  { id: 'Charon', description: 'Nam trầm ổn, điềm đạm; hợp sách dài và trinh thám.' },
  { id: 'Vindemiatrix', description: 'Nữ nhẹ nhàng, dịu êm; hợp thư giãn và nghe ban đêm.' },
  { id: 'Sulafat', description: 'Nữ ấm áp, giàu cảm xúc; hợp kể chuyện và tình cảm.' },
  { id: 'Gacrux', description: 'Nam trưởng thành, chững chạc; hợp tiểu thuyết và lịch sử.' },
  { id: 'Kore', description: 'Nữ rõ ràng, mạch lạc; hợp kiến thức và khảo cứu.' },
  { id: 'Puck', description: 'Nam tươi tắn, linh hoạt; hợp phiêu lưu và truyện nhẹ nhàng.' },
  { id: 'Algenib', description: 'Nam sâu, giàu nội lực; hợp truyện kịch tính.' },
  { id: 'Zephyr', description: 'Nữ tươi sáng, nhẹ nhàng; hợp nội dung thư giãn.' },
] as const;

export const READER_TTS_PRESETS = [
  {
    id: 'night-male',
    name: 'Nam trầm ấm — Phong cách kể chuyện đêm khuya',
    voice: 'Charon',
    style: 'Giọng nam trầm ấm, nhịp điệu chậm rãi, thủ thỉ, truyền cảm, lắng đọng, đặc trưng kể chuyện đêm khuya.',
  },
  {
    id: 'night-female',
    name: 'Nữ dịu êm — Phong cách kể chuyện đêm khuya',
    voice: 'Vindemiatrix',
    style: 'Giọng nữ dịu êm, mềm mại, sâu lắng, nhẹ nhàng, thư giãn, đặc trưng kể chuyện đêm khuya.',
  },
] as const;

export const READER_TTS_DEFAULT_STYLE = 'Đọc tiếng Việt tự nhiên, diễn đạt truyền cảm, rõ lời và đúng nhịp câu.';

const DEFAULT_SETTINGS: ReaderTtsSettings = {
  mode: 'single',
  region: 'north',
  narratorVoice: 'Sulafat',
  character1Voice: 'Charon',
  character2Voice: 'Kore',
  style: READER_TTS_DEFAULT_STYLE,
};

interface ApiResponse {
  ok: boolean;
  status: number;
  headers?: Record<string, string>;
  data: unknown;
}

interface ReaderApiError extends Error {
  status?: number;
  retryAfterMs?: number;
  quotaKind?: string;
}

interface TtsKeyState {
  day: string;
  timestamps: number[];
  dailyRequests: number;
  tokens: Array<{ at: number; count: number }>;
  lastUsedAt: number;
  cooldownUntil: number;
  exhaustedToday: boolean;
}

interface TtsQuotaStore {
  channels: Record<string, TtsKeyState>;
  roundRobinIndex: number;
}

interface CachedAudio {
  key: string;
  blob: Blob;
  createdAt: number;
}

interface ReaderAudioResult {
  blob: Blob;
  model: string;
  cached: boolean;
}

let quotaStore: TtsQuotaStore | null = null;
let audioDatabasePromise: Promise<IDBDatabase> | null = null;

export function loadReaderTtsSettings(): ReaderTtsSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}') as Partial<ReaderTtsSettings>;
    const readVoice = (voice: unknown, fallback: string) =>
      typeof voice === 'string' && READER_TTS_VOICES.some((option) => option.id === voice)
        ? voice
        : fallback;
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      mode: stored.mode === 'dialogue' ? 'dialogue' : 'single',
      region: stored.region === 'south' ? 'south' : 'north',
      narratorVoice: readVoice(stored.narratorVoice, DEFAULT_SETTINGS.narratorVoice),
      character1Voice: readVoice(stored.character1Voice, DEFAULT_SETTINGS.character1Voice),
      character2Voice: readVoice(stored.character2Voice, DEFAULT_SETTINGS.character2Voice),
      style: typeof stored.style === 'string' && stored.style.trim() ? stored.style : DEFAULT_SETTINGS.style,
    };
  } catch (error) {
    console.warn('[Reader TTS] Không thể đọc cấu hình giọng đọc:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveReaderTtsSettings(settings: ReaderTtsSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch (error) {
    console.error('[Reader TTS] Không thể lưu cấu hình giọng đọc:', error);
    throw new Error('Không thể lưu cấu hình AI đọc sách trên thiết bị.');
  }
}

export function splitReaderText(text: string): string[] {
  return chunkReaderText(text).map((chunk) => chunk.text);
}

export async function segmentReaderDialogue(
  text: string,
  signal?: AbortSignal,
  parentRequestId?: string,
): Promise<ReaderDialogueSegment[]> {
  const keys = getEffectiveGeminiKeys();
  if (!keys.length) {
    log.tts('dialogue.segment.failure', { reason: 'no-api-keys', model: DIALOGUE_MODEL });
    throw new Error('Chưa cấu hình Gemini API Key.');
  }
  const startedAt = Date.now();
  const requestId = parentRequestId || createRequestId();
  log.tts('dialogue.segment.start', {
    requestId,
    model: DIALOGUE_MODEL,
    textCharacters: text.length,
    keyCount: keys.length,
  });
  const prompt = [
    'Chia đoạn văn sau thành các lượt dẫn chuyện và lời thoại.',
    'Trả về JSON object có thuộc tính segments, mỗi phần gồm speaker (Narrator, Character 1 hoặc Character 2) và text.',
    'Giữ nguyên nội dung, thứ tự và ngôn ngữ. Chỉ gán Character cho câu thoại có dấu hiệu lời nói.',
    'Không thêm lời dẫn, không bỏ sót văn bản.',
    text,
  ].join('\n\n');
  let lastError: unknown;
  const start = nextRoundRobinIndex(keys.length);

  for (let attempt = 0; attempt < keys.length; attempt += 1) {
    const keyIndex = (start + attempt) % keys.length;
    const keyHash = fingerprint(keys[keyIndex]);
    log.tts('dialogue.segment.attempt', {
      requestId,
      attempt: attempt + 1,
      keyHash,
    });
    try {
      const response = await postReaderApi('/api/gemini/tts/segment', {
        model: DIALOGUE_MODEL,
        prompt,
        text,
        generationConfig: { responseMimeType: 'application/json' },
      }, keys[keyIndex], signal);
      const segments = extractDialogueSegments(response.data);
      if (!segments.length) throw new Error('Gemini không trả về các lượt thoại.');
      log.tts('dialogue.segment.success', {
        requestId,
        keyHash,
        segmentCount: segments.length,
        durationMs: Date.now() - startedAt,
      });
      return segments;
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
      log.tts('dialogue.segment.failure', {
        requestId,
        keyHash,
        attempt: attempt + 1,
        status: (error as ReaderApiError).status,
        message: error instanceof Error ? error.message : String(error),
      });
      if (!shouldTryAnotherKey(error)) throw error;
    }
  }
  throw asReaderError(lastError, 'Không thể phân vai lời thoại bằng Gemini.');
}

export async function generateReaderTtsAudio(
  text: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
): Promise<ReaderAudioResult> {
  const requestId = createRequestId();
  const startedAt = Date.now();
  log.tts('audio.request.start', {
    requestId,
    textCharacters: text.length,
    mode: settings.mode,
    narratorVoice: settings.narratorVoice,
    characterVoices: settings.mode === 'dialogue'
      ? [settings.character1Voice, settings.character2Voice]
      : undefined,
  });
  const models = [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL];
  const cacheKeys = await Promise.all(models.map((model) => createAudioCacheKey(text, settings, model)));
  for (let index = 0; index < models.length; index += 1) {
    const cached = await readCachedAudio(cacheKeys[index]);
    log.tts('audio.cache.lookup', {
      requestId,
      model: models[index],
      cacheKeyPrefix: cacheKeys[index].slice(0, 10),
      hit: Boolean(cached),
    });
    if (cached) {
      log.tts('audio.request.cache-hit', {
        requestId,
        model: models[index],
        audioBytes: cached.size,
        durationMs: Date.now() - startedAt,
      });
      return { blob: cached, model: models[index], cached: true };
    }
  }
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  return generateAudioForSegments(
    settings.mode === 'dialogue'
      ? await segmentReaderDialogue(text, signal, requestId)
      : [{ speaker: 'Narrator', text }],
    settings,
    text,
    signal,
    false,
    requestId,
  );
}

export async function synthesizeReaderAudio(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
): Promise<Blob> {
  const text = segments.map((segment) => segment.text).join('\n');
  return (await generateAudioForSegments(segments, settings, text, signal, true, createRequestId())).blob;
}

async function generateAudioForSegments(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
  sourceText: string,
  signal?: AbortSignal,
  checkCache = true,
  requestId = createRequestId(),
): Promise<ReaderAudioResult> {
  const text = sourceText.trim();
  if (!text) throw new Error('Không có nội dung văn bản để đọc.');
  const startedAt = Date.now();
  const models = [PRIMARY_TTS_MODEL, FALLBACK_TTS_MODEL];
  const cacheKeys = await Promise.all(models.map((model) => createAudioCacheKey(text, settings, model)));
  if (checkCache) {
    for (let index = 0; index < models.length; index += 1) {
      const cached = await readCachedAudio(cacheKeys[index]);
      log.tts('audio.cache.lookup', {
        requestId,
        model: models[index],
        cacheKeyPrefix: cacheKeys[index].slice(0, 10),
        hit: Boolean(cached),
      });
      if (cached) {
        log.tts('audio.request.cache-hit', {
          requestId,
          model: models[index],
          audioBytes: cached.size,
          durationMs: Date.now() - startedAt,
        });
        return { blob: cached, model: models[index], cached: true };
      }
    }
  }
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

  const keys = getEffectiveGeminiKeys();
  if (!keys.length) {
    log.tts('audio.request.failure', {
      requestId,
      reason: 'no-api-keys',
      durationMs: Date.now() - startedAt,
    });
    throw new Error('Chưa cấu hình Gemini API Key.');
  }
  log.tts('audio.request.dispatch', {
    requestId,
    textCharacters: text.length,
    segmentCount: segments.length,
    keyCount: keys.length,
    mode: settings.mode,
  });
  const payload = buildTtsPayload(segments, settings);
  let lastError: unknown;
  const blockedModels: string[] = [];

  for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
    const model = models[modelIndex];
    const excluded = new Set<string>();
    const estimatedTokens = estimateTokens(text);
    if (modelIndex > 0) {
      log.tts('model.fallback.start', {
        requestId,
        model,
        previousModel: models[modelIndex - 1],
        reason: 'primary-model-unavailable-or-failed',
      });
    } else {
      log.tts('model.primary.start', { requestId, model });
    }
    while (excluded.size < keys.length) {
      const key = selectAvailableKey(keys, model, excluded, estimatedTokens);
      if (!key) {
        blockedModels.push(model);
        log.tts('quota.no-key-available', {
          requestId,
          model,
          keyStates: getQuotaSummary(keys, model),
        });
        break;
      }
      excluded.add(key);
      reserveQuota(key, model, estimatedTokens);
      const keyHash = fingerprint(key);
      const apiStartedAt = Date.now();
      const state = getQuotaState(key, model);
      log.tts('api.request.start', {
        requestId,
        model,
        transport: Capacitor.isNativePlatform() ? 'capacitor-http' : 'server-proxy',
        keyHash,
        attempt: excluded.size,
        textCharacters: text.length,
        estimatedTokens,
        rpmUsed: state.timestamps.length,
        rpdUsed: state.dailyRequests,
        tpmUsed: state.tokens.reduce((total, entry) => total + entry.count, 0),
        lastUsedAt: state.lastUsedAt,
      });
      try {
        const response = await postReaderApi('/api/gemini/tts', {
          model,
          content: payload.content,
          speechConfig: payload.speechConfig,
        }, key, signal);
        const audio = responseToAudioBlob(response.data);
        if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        await writeCachedAudio(cacheKeys[modelIndex], audio);
        log.tts('api.request.success', {
          requestId,
          model,
          keyHash,
          status: response.status,
          audioBytes: audio.size,
          audioMimeType: audio.type,
          durationMs: Date.now() - apiStartedAt,
        });
        log.tts('audio.cache.write', {
          requestId,
          model,
          cacheKeyPrefix: cacheKeys[modelIndex].slice(0, 10),
          audioBytes: audio.size,
        });
        return { blob: audio, model, cached: false };
      } catch (error) {
        if (signal?.aborted || (error as Error)?.name === 'AbortError') {
          log.tts('api.request.aborted', {
            requestId,
            model,
            keyHash,
            durationMs: Date.now() - apiStartedAt,
          });
          throw error;
        }
        lastError = error;
        recordQuotaFailure(key, model, error);
        log.tts('api.request.failure', {
          requestId,
          model,
          keyHash,
          status: (error as ReaderApiError).status,
          retryAfterMs: (error as ReaderApiError).retryAfterMs,
          quotaKind: (error as ReaderApiError).quotaKind,
          durationMs: Date.now() - apiStartedAt,
          message: error instanceof Error ? error.message : String(error),
        });
        if (!shouldTryAnotherKey(error)) break;
        log.tts('api.request.failover', {
          requestId,
          model,
          failedKeyHash: keyHash,
          nextKeyAttempt: excluded.size + 1,
        });
      }
    }
  }

  const message = getPoolExhaustionMessage(keys, models, blockedModels);
  log.tts('audio.request.failure', {
    requestId,
    durationMs: Date.now() - startedAt,
    message: message || (lastError instanceof Error ? lastError.message : 'unknown-error'),
  });
  if (message) throw new Error(message);
  throw asReaderError(lastError, 'Không thể tạo âm thanh đọc sách.');
}

export function buildEffectiveTtsStyle(settings: ReaderTtsSettings): string {
  const regionInstruction = settings.region === 'south'
    ? 'Đọc tiếng Việt chuẩn giọng miền Nam (Sài Gòn), phát âm tự nhiên, mềm mại, truyền cảm, rõ lời và đúng nhịp câu.'
    : 'Đọc tiếng Việt chuẩn giọng miền Bắc (Hà Nội), phát âm rõ ràng, chuẩn thanh điệu, tự nhiên, truyền cảm và đúng nhịp câu.';
  const customStyle = settings.style?.trim();
  if (!customStyle || customStyle === READER_TTS_DEFAULT_STYLE) {
    return regionInstruction;
  }
  const merged = `${regionInstruction} ${customStyle}`;
  return merged.length <= 235 ? merged : regionInstruction;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function buildTtsPayload(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
): { content: Array<Record<string, unknown>>; speechConfig: Array<Record<string, string>> | Record<string, unknown> } {
  const multiSpeaker = settings.mode === 'dialogue';
  const effectiveStyle = buildEffectiveTtsStyle(settings);
  const speakers = Array.from(new Set(segments.map((segment) => segment.speaker)));
  const voiceFor = (speaker: ReaderDialogueSegment['speaker']) => {
    if (speaker === 'Character1') return settings.character1Voice;
    if (speaker === 'Character2') return settings.character2Voice;
    return settings.narratorVoice;
  };
  const toApiSpeaker = (speaker: ReaderDialogueSegment['speaker']) =>
    speaker === 'Character1' ? 'Character 1' : speaker === 'Character2' ? 'Character 2' : 'Narrator';
  const content = segments.map((segment) => ({
    type: 'text',
    text: segment.text,
    annotations: [{
      type: 'speech_metadata',
      style: effectiveStyle,
      ...(multiSpeaker ? { speaker: toApiSpeaker(segment.speaker) } : {}),
    }],
  }));
  const speechConfig = multiSpeaker
    ? {
        speakers: speakers.map((speaker) => ({
          speaker: toApiSpeaker(speaker),
          voice: voiceFor(speaker),
        })),
      }
    : [{ voice: settings.narratorVoice }];
  return { content, speechConfig };
}

function extractDialogueSegments(data: unknown): ReaderDialogueSegment[] {
  const response = data as {
    segments?: unknown;
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const candidateText = response?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('');
  const raw = response?.segments ?? (candidateText ? parseJson(candidateText)?.segments : undefined);
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const value = item as { speaker?: unknown; text?: unknown };
    if (typeof value.text !== 'string' || !value.text.trim()) return [];
    const speaker = value.speaker === 'Character1' || value.speaker === 'Character 1'
      ? 'Character1'
      : value.speaker === 'Character2' || value.speaker === 'Character 2'
        ? 'Character2'
        : 'Narrator';
    return [{ speaker, text: value.text.trim() }];
  });
}

function responseToAudioBlob(data: unknown): Blob {
  const response = data as {
    audioData?: unknown;
    audioMimeType?: unknown;
    output_audio?: { data?: unknown; mime_type?: unknown };
    outputs?: Array<{ type?: string; data?: unknown; mime_type?: unknown }>;
    candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }>;
    steps?: Array<{ content?: Array<{ type?: string; data?: unknown; mime_type?: unknown }> }>;
  };
  if (typeof response?.audioData === 'string') {
    return base64ToBlob(response.audioData, typeof response.audioMimeType === 'string'
      ? response.audioMimeType
      : 'audio/wav');
  }
  const parts = response?.candidates?.[0]?.content?.parts || [];
  const inlineData = parts.map((part) => part.inlineData || part.inline_data)
    .find((item) => item && typeof item === 'object') as { data?: unknown; mimeType?: unknown; mime_type?: unknown } | undefined;
  if (typeof inlineData?.data === 'string') {
    return base64ToBlob(inlineData.data, String(inlineData.mimeType || inlineData.mime_type || 'audio/wav'));
  }
  const outputAudio = response?.outputs
    ?.find((item) => item?.type === 'audio' && typeof item.data === 'string');
  const stepAudio = response?.steps
    ?.flatMap((step) => step.content || [])
    .find((item) => item.type === 'audio' && typeof item.data === 'string');
  const audioData = response?.output_audio?.data || outputAudio?.data || stepAudio?.data;
  const audioMimeType = response?.output_audio?.mime_type || outputAudio?.mime_type || stepAudio?.mime_type || 'audio/wav';
  if (typeof audioData === 'string') {
    return base64ToBlob(audioData, String(audioMimeType));
  }
  throw new Error('Gemini TTS không trả về dữ liệu âm thanh.');
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mimeType });
}

async function postReaderApi(
  path: string,
  body: Record<string, unknown>,
  apiKey: string,
  signal?: AbortSignal,
): Promise<ApiResponse> {
  if (Capacitor.isNativePlatform()) {
    const isSegmentRequest = path.endsWith('/segment');
    const url = isSegmentRequest
      ? `https://generativelanguage.googleapis.com/v1beta/models/${String(body.model)}:generateContent`
      : 'https://generativelanguage.googleapis.com/v1beta/interactions';
    const response = await CapacitorHttp.post({
      url,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      data: isSegmentRequest
        ? { contents: [{ parts: [{ text: String(body.prompt) }] }], generationConfig: body.generationConfig }
        : {
            model: body.model,
            input: [{ type: 'user_input', content: body.content }],
            response_format: { type: 'audio' },
            generation_config: { speech_config: body.speechConfig },
          },
      connectTimeout: 20_000,
      readTimeout: 120_000,
    });
    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
    const responseData = typeof response.data === 'string' ? parseJson(response.data) || response.data : response.data;
    if (response.status < 200 || response.status >= 300) {
      throw createApiError(response.status, responseData, response.headers as Record<string, string> | undefined);
    }
    return { ok: true, status: response.status, headers: response.headers as Record<string, string>, data: responseData };
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 120_000);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gemini-api-key': apiKey },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw createApiError(response.status, data, Object.fromEntries(response.headers.entries()));
    return { ok: true, status: response.status, headers: Object.fromEntries(response.headers.entries()), data };
  } catch (error) {
    if (signal?.aborted || controller.signal.aborted) {
      throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

function createApiError(status: number, data: unknown, headers?: Record<string, string>): ReaderApiError {
  const message = extractErrorMessage(data);
  const error = new Error(message || `Gemini API trả về HTTP ${status}.`) as ReaderApiError;
  error.status = status;
  error.quotaKind = data && typeof data === 'object'
    ? String((data as { failureKind?: unknown }).failureKind || '')
    : '';
  const retryAfter = headers?.['retry-after'] || headers?.['Retry-After'];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    error.retryAfterMs = Number.isFinite(seconds)
      ? seconds * 1000
      : Math.max(0, Date.parse(retryAfter) - Date.now());
  }
  const retrySeconds = message.match(/retry(?:\s+in|\s*delay["':\s]+)(\d+(?:\.\d+)?)\s*s/i);
  if (!error.retryAfterMs && retrySeconds) error.retryAfterMs = Number(retrySeconds[1]) * 1000;
  return error;
}

function extractErrorMessage(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const error = (data as { error?: { message?: unknown } }).error;
  return typeof error?.message === 'string' ? error.message : '';
}

function shouldTryAnotherKey(error: unknown): boolean {
  const apiError = error as ReaderApiError;
  return apiError.status === 401 || apiError.status === 403 || apiError.status === 429 ||
    /quota|rate.?limit|resource exhausted/i.test(apiError.message || '');
}

function recordQuotaFailure(key: string, model: string, error: unknown): void {
  const state = getQuotaState(key, model);
  const apiError = error as ReaderApiError;
  const message = apiError.message || '';
  if (apiError.status === 429 && (
    apiError.quotaKind === 'RPD' ||
    /requests per day|per day|daily|rpd|daily quota/i.test(message)
  )) {
    state.dailyRequests = RPD_LIMIT;
    state.exhaustedToday = true;
  } else {
    const cooldown = apiError.retryAfterMs || (apiError.status === 429 ? 35_000 : 20_000);
    state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + cooldown);
  }
  saveQuotaStore();
  log.tts('quota.key.updated-after-failure', {
    model,
    keyHash: fingerprint(key),
    rpdUsed: state.dailyRequests,
    exhaustedToday: state.exhaustedToday,
    cooldownUntil: state.cooldownUntil || null,
    cooldownRemainingMs: Math.max(0, state.cooldownUntil - Date.now()),
    quotaKind: apiError.quotaKind,
  });
}

function reserveQuota(key: string, model: string, tokens: number): void {
  const state = getQuotaState(key, model);
  const now = Date.now();
  state.timestamps = state.timestamps.filter((timestamp) => now - timestamp < RPM_WINDOW_MS);
  state.tokens = state.tokens.filter((entry) => now - entry.at < RPM_WINDOW_MS);
  state.timestamps.push(now);
  state.tokens.push({ at: now, count: tokens });
  state.dailyRequests += 1;
  state.lastUsedAt = now;
  saveQuotaStore();
}

function selectAvailableKey(
  keys: string[],
  model: string,
  excluded: Set<string>,
  estimatedTokens: number,
): string | null {
  const store = getQuotaStore();
  const start = store.roundRobinIndex % keys.length;
  const now = Date.now();
  for (let offset = 0; offset < keys.length; offset += 1) {
    const index = (start + offset) % keys.length;
    const key = keys[index];
    if (excluded.has(key)) continue;
    const state = getQuotaState(key, model);
    state.timestamps = state.timestamps.filter((timestamp) => now - timestamp < RPM_WINDOW_MS);
    state.tokens = state.tokens.filter((entry) => now - entry.at < RPM_WINDOW_MS);
    const usedTokens = state.tokens.reduce((total, entry) => total + entry.count, 0);
    if (
      state.exhaustedToday ||
      state.dailyRequests >= RPD_LIMIT ||
      now < state.cooldownUntil ||
      state.timestamps.length >= RPM_LIMIT ||
      (state.timestamps.length > 0 && now - state.lastUsedAt < MIN_REQUEST_INTERVAL_MS) ||
      usedTokens + estimatedTokens > TPM_LIMIT
    ) continue;
    store.roundRobinIndex = (index + 1) % keys.length;
    saveQuotaStore();
    return key;
  }
  return null;
}

function getPoolExhaustionMessage(keys: string[], models: string[], blockedModels: string[]): string {
  const allDailyExhausted = models.every((model) =>
    keys.every((key) => {
      const state = getQuotaState(key, model);
      return state.exhaustedToday || state.dailyRequests >= RPD_LIMIT;
    }),
  );
  if (allDailyExhausted) return 'Đã hết hạn ngạch gọi API hôm nay cho toàn bộ key và model TTS.';
  const earliestCooldown = Math.min(...models.flatMap((model) =>
    keys.map((key) => getQuotaState(key, model).cooldownUntil),
  ));
  if (earliestCooldown > Date.now()) {
    const seconds = Math.ceil((earliestCooldown - Date.now()) / 1000);
    return `Tất cả key đang tạm nghỉ theo giới hạn gọi API. Thử lại sau khoảng ${seconds} giây.`;
  }
  if (blockedModels.length) return 'Các key hiện đã chạm giới hạn RPM/TPM; vui lòng đợi hạn ngạch phút được làm mới.';
  return '';
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2) + 1_000;
}

function getQuotaSummary(keys: string[], model: string): Array<Record<string, unknown>> {
  const now = Date.now();
  return keys.map((key) => {
    const state = getQuotaState(key, model);
    state.timestamps = state.timestamps.filter((timestamp) => now - timestamp < RPM_WINDOW_MS);
    state.tokens = state.tokens.filter((entry) => now - entry.at < RPM_WINDOW_MS);
    return {
      keyHash: fingerprint(key),
      rpmUsed: state.timestamps.length,
      rpdUsed: state.dailyRequests,
      tpmUsed: state.tokens.reduce((total, entry) => total + entry.count, 0),
      lastUsedAt: state.lastUsedAt || null,
      cooldownRemainingMs: Math.max(0, state.cooldownUntil - now),
      exhaustedToday: state.exhaustedToday,
    };
  });
}

function getQuotaStore(): TtsQuotaStore {
  if (quotaStore) return quotaStore;
  try {
    const parsed = JSON.parse(localStorage.getItem(QUOTA_STORAGE_KEY) || '{}') as Partial<TtsQuotaStore>;
    quotaStore = {
      channels: parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
      roundRobinIndex: Number.isInteger(parsed.roundRobinIndex) ? parsed.roundRobinIndex! : 0,
    };
  } catch (error) {
    console.warn('[Reader TTS] Không thể đọc bộ đếm hạn ngạch đã lưu:', error);
    quotaStore = { channels: {}, roundRobinIndex: 0 };
  }
  return quotaStore;
}

function getQuotaState(key: string, model: string): TtsKeyState {
  const store = getQuotaStore();
  const channelKey = `${fingerprint(key)}:${model}`;
  const day = new Date().toISOString().slice(0, 10);
  let state = store.channels[channelKey];
  if (!state || state.day !== day) {
    state = {
      day,
      timestamps: [],
      dailyRequests: 0,
      tokens: [],
      lastUsedAt: 0,
      cooldownUntil: 0,
      exhaustedToday: false,
    };
    store.channels[channelKey] = state;
  }
  return state;
}

function saveQuotaStore(): void {
  try {
    localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(getQuotaStore()));
  } catch (error) {
    console.error('[Reader TTS] Không thể lưu bộ đếm hạn ngạch:', error);
  }
}

function fingerprint(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(36);
}

function nextRoundRobinIndex(keyCount: number): number {
  const store = getQuotaStore();
  const index = keyCount ? store.roundRobinIndex % keyCount : 0;
  store.roundRobinIndex = keyCount ? (index + 1) % keyCount : 0;
  saveQuotaStore();
  return index;
}

async function createAudioCacheKey(
  text: string,
  settings: ReaderTtsSettings,
  model: string,
): Promise<string> {
  const source = JSON.stringify({
    text: text.replace(/\s+/g, ' ').trim(),
    mode: settings.mode,
    region: settings.region,
    narratorVoice: settings.narratorVoice,
    character1Voice: settings.character1Voice,
    character2Voice: settings.character2Voice,
    style: buildEffectiveTtsStyle(settings),
    model,
  });
  const bytes = new TextEncoder().encode(source);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readCachedAudio(key: string): Promise<Blob | null> {
  try {
    const database = await getAudioDatabase();
    return await new Promise((resolve, reject) => {
      const request = database.transaction(AUDIO_STORE_NAME, 'readonly')
        .objectStore(AUDIO_STORE_NAME).get(key);
      request.onsuccess = () => resolve((request.result as CachedAudio | undefined)?.blob || null);
      request.onerror = () => reject(request.error || new Error('Không đọc được cache âm thanh.'));
    });
  } catch (error) {
    console.warn('[Reader TTS] Không thể đọc cache audio:', error);
    log.tts('audio.cache.read-failure', {
      cacheKeyPrefix: key.slice(0, 10),
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function writeCachedAudio(key: string, blob: Blob): Promise<void> {
  try {
    const database = await getAudioDatabase();
    await new Promise<void>((resolve, reject) => {
      const request = database.transaction(AUDIO_STORE_NAME, 'readwrite')
        .objectStore(AUDIO_STORE_NAME).put({ key, blob, createdAt: Date.now() } satisfies CachedAudio);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error || new Error('Không ghi được cache âm thanh.'));
    });
  } catch (error) {
    console.warn('[Reader TTS] Không thể lưu cache audio:', error);
    log.tts('audio.cache.write-failure', {
      cacheKeyPrefix: key.slice(0, 10),
      audioBytes: blob.size,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function getAudioDatabase(): Promise<IDBDatabase> {
  if (audioDatabasePromise) return audioDatabasePromise;
  audioDatabasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(AUDIO_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(AUDIO_STORE_NAME)) {
        database.createObjectStore(AUDIO_STORE_NAME, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Không mở được cache audio.'));
  });
  return audioDatabasePromise;
}

function parseJson(value: string): Record<string, unknown> | null {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function createRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function asReaderError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  return new Error(fallback);
}
