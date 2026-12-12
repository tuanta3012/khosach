import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { getEffectiveGeminiKeys, isServerKeyToken } from './geminiService';
import { chunkReaderText } from './readerTextChunker';
import {
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  PRIMARY_TTS_MODEL,
  TtsApiCoordinator,
  classifyTtsApiError,
  fingerprintKey,
} from './readerTtsCoordinator';
import { normalizeForSpeech } from './textSanitizer';
import { log } from '../utils/logger';

const SETTINGS_STORAGE_KEY = 'khosach_reader_tts_settings_v1';
const AUDIO_DB_NAME = 'khosach-reader-audio';
const AUDIO_STORE_NAME = 'audio';

const ttsCoordinator = new TtsApiCoordinator({
  onEvent: (event, details) => {
    log.tts(event, details);
  },
});

export { chunkReaderText };

export type ReaderTtsRegion = 'north' | 'south';
export type ReaderTtsGender = 'male' | 'female';

export interface ReaderTtsSettings {
  mode: 'single' | 'dialogue';
  region: ReaderTtsRegion;
  singleVoice: string;
  characterVoice: string;
  stylePreset: string;
  narratorVoice: string;
  character1Voice: string;
  character2Voice: string;
  style: string;
}

export interface ReaderDialogueSegment {
  speaker: 'Narrator' | 'Character1' | 'Character2';
  text: string;
}

export interface ReaderTtsVoice {
  id: string;
  name: string;
  gender: ReaderTtsGender;
  tone: string;
  bestFor: string;
  description: string;
}

export interface ReaderTtsGenre {
  id: string;
  name: string;
  shortLabel: string;
  iconName: string;
  description: string;
  style: string;
  recommendedMaleVoice: string;
  recommendedFemaleVoice: string;
}

export const READER_TTS_VOICES: readonly ReaderTtsVoice[] = [
  // --- Giọng Đọc Truyện Đêm Khuya (Xếp trên cùng) ---
  {
    id: 'Charon',
    name: 'Charon',
    gender: 'male',
    tone: 'Trầm ấm, điềm đạm, thủ thỉ',
    bestFor: 'Đọc truyện đêm khuya, hồi ký, tự sự',
    description: 'Trầm ấm, điềm đạm · Đọc truyện đêm khuya, hồi ký, tự sự',
  },
  {
    id: 'Vindemiatrix',
    name: 'Vindemiatrix',
    gender: 'female',
    tone: 'Dịu êm, mềm mại, thư thái',
    bestFor: 'Đọc truyện đêm khuya, tản văn, thư giãn',
    description: 'Dịu êm, mềm mại · Đọc truyện đêm khuya, tản văn, thư giãn',
  },
  // --- Giọng Nam (Miền Bắc) ---
  {
    id: 'Algenib',
    name: 'Algenib',
    gender: 'male',
    tone: 'Trầm sâu, nội lực, hào sảng',
    bestFor: 'Lịch sử, kiếm hiệp, sử thi',
    description: 'Trầm sâu, nội lực · Lịch sử, kiếm hiệp, sử thi',
  },
  {
    id: 'Puck',
    name: 'Puck',
    gender: 'male',
    tone: 'Tươi tắn, linh hoạt, gần gũi',
    bestFor: 'Phiêu lưu, đời thường, truyện ngắn',
    description: 'Tươi tắn, linh hoạt · Phiêu lưu, đời thường, truyện ngắn',
  },
  {
    id: 'Orus',
    name: 'Orus',
    gender: 'male',
    tone: 'Đĩnh đạc, rõ ràng, rành mạch',
    bestFor: 'Kiến thức, khảo cứu, kinh doanh',
    description: 'Đĩnh đạc, rõ ràng · Kiến thức, khảo cứu, kinh doanh',
  },
  {
    id: 'Fenrir',
    name: 'Fenrir',
    gender: 'male',
    tone: 'Mạnh mẽ, kịch tính, dứt khoát',
    bestFor: 'Hành động, trinh thám gay cấn',
    description: 'Mạnh mẽ, kịch tính · Hành động, trinh thám gay cấn',
  },
  // --- Giọng Nữ (Miền Bắc) ---
  {
    id: 'Sulafat',
    name: 'Sulafat',
    gender: 'female',
    tone: 'Ấm áp, giàu cảm xúc, truyền cảm',
    bestFor: 'Tiểu thuyết, tình cảm, tâm lý',
    description: 'Ấm áp, truyền cảm · Tiểu thuyết, tình cảm, tâm lý',
  },
  {
    id: 'Kore',
    name: 'Kore',
    gender: 'female',
    tone: 'Rõ ràng, mạch lạc, đĩnh đạc',
    bestFor: 'Kiến thức, kỹ năng, tài liệu khoa học',
    description: 'Rõ ràng, mạch lạc · Kiến thức, kỹ năng, khoa học',
  },
  {
    id: 'Aoede',
    name: 'Aoede',
    gender: 'female',
    tone: 'Nhẹ nhàng, thanh thoát, sâu lắng',
    bestFor: 'Hồi ký, du ký, truyện ngắn',
    description: 'Nhẹ nhàng, thanh thoát · Hồi ký, du ký, truyện ngắn',
  },
  {
    id: 'Zephyr',
    name: 'Zephyr',
    gender: 'female',
    tone: 'Trong trẻo, tươi sáng, linh hoạt',
    bestFor: 'Thiếu nhi, hài hước, giải trí',
    description: 'Trong trẻo, tươi sáng · Thiếu nhi, hài hước, giải trí',
  },
] as const;

export const READER_TTS_GENRES: readonly ReaderTtsGenre[] = [
  {
    id: 'night',
    name: 'Kể chuyện đêm khuya',
    shortLabel: 'Đêm khuya',
    iconName: 'Moon',
    description: 'Trầm ấm, dịu êm, chậm rãi, thủ thỉ, sâu lắng, thư thái ngủ ngon',
    style: 'Phong cách kể chuyện đêm khuya, nhịp điệu chậm rãi, thủ thỉ, truyền cảm, lắng đọng, thư giãn và ru ngủ.',
    recommendedMaleVoice: 'Charon',
    recommendedFemaleVoice: 'Vindemiatrix',
  },
  {
    id: 'novel',
    name: 'Tiểu thuyết & Tình cảm',
    shortLabel: 'Tiểu thuyết',
    iconName: 'BookOpen',
    description: 'Truyền cảm, ấm áp, nhịp điệu cảm xúc, uyển chuyển theo mạch truyện',
    style: 'Phong cách đọc tiểu thuyết truyền cảm, ấm áp, nhịp điệu giàu cảm xúc, nhấn nhá uyển chuyển theo diễn biến tâm lý nhân vật.',
    recommendedMaleVoice: 'Charon',
    recommendedFemaleVoice: 'Sulafat',
  },
  {
    id: 'detective',
    name: 'Trinh thám & Kịch tính',
    shortLabel: 'Trinh thám',
    iconName: 'Sparkles',
    description: 'Trầm ổn, hồi hộp, lôi cuốn, nhấn nhá tình tiết gay cấn ly kỳ',
    style: 'Phong cách đọc truyện trinh thám trầm ổn, hồi hộp, gay cấn, lôi cuốn, nhấn nhá nhịp điệu dồn dập ở các khúc quanh kịch tính.',
    recommendedMaleVoice: 'Algenib',
    recommendedFemaleVoice: 'Kore',
  },
  {
    id: 'knowledge',
    name: 'Kiến thức & Khảo cứu',
    shortLabel: 'Kiến thức',
    iconName: 'Sparkles',
    description: 'Rõ ràng, đĩnh đạc, rành mạch, điềm đạm, dễ tiếp thu kiến thức',
    style: 'Phong cách đọc sách kiến thức và khảo cứu rõ ràng, đĩnh đạc, phát âm chuẩn xác từng thuật ngữ, nhịp vừa phải, dễ tiếp thu.',
    recommendedMaleVoice: 'Orus',
    recommendedFemaleVoice: 'Kore',
  },
  {
    id: 'adventure',
    name: 'Phiêu lưu & Đời thường',
    shortLabel: 'Phiêu lưu',
    iconName: 'Sparkles',
    description: 'Tươi tắn, linh hoạt, sôi nổi, tự nhiên, sinh động và gần gũi',
    style: 'Phong cách đọc truyện phiêu lưu và đời thường tươi tắn, linh hoạt, sôi nổi, mang lại cảm giác sinh động và giàu năng lượng.',
    recommendedMaleVoice: 'Puck',
    recommendedFemaleVoice: 'Zephyr',
  },
  {
    id: 'natural',
    name: 'Tự nhiên chuẩn mực',
    shortLabel: 'Tự nhiên',
    iconName: 'Sparkles',
    description: 'Cân bằng, chuẩn thanh điệu tiếng Việt, rõ lời và tròn vành rõ chữ',
    style: 'Đọc tiếng Việt tự nhiên, diễn đạt truyền cảm, rõ lời và đúng nhịp câu.',
    recommendedMaleVoice: 'Charon',
    recommendedFemaleVoice: 'Sulafat',
  },
] as const;

export const READER_TTS_PRESETS = [
  {
    id: 'night-male',
    name: 'Nam trầm ấm — Phong cách kể chuyện đêm khuya',
    voice: 'Charon',
    gender: 'male' as const,
    style: 'Phong cách kể chuyện đêm khuya, nhịp điệu chậm rãi, thủ thỉ, truyền cảm, lắng đọng, thư giãn và ru ngủ.',
  },
  {
    id: 'night-female',
    name: 'Nữ dịu êm — Phong cách kể chuyện đêm khuya',
    voice: 'Vindemiatrix',
    gender: 'female' as const,
    style: 'Phong cách kể chuyện đêm khuya, nhịp điệu chậm rãi, thủ thỉ, truyền cảm, lắng đọng, thư giãn và ru ngủ.',
  },
] as const;

export const READER_TTS_STYLE_PRESETS = [
  {
    id: 'night-vov',
    label: 'Đêm khuya VOV',
    detail: 'Miền Bắc truyền cảm',
    style: 'warm, expressive Northern Vietnamese late-night radio storytelling voice, unhurried pace, gentle emotional depth, intimate and soothing tone, natural pauses between sentences',
  },
  {
    id: 'gentle',
    label: 'Dịu êm',
    detail: 'Nhẹ nhàng, thư thái',
    style: 'gentle, soft Vietnamese narration, calm and soothing delivery, smooth pacing, warm tone, natural pauses',
  },
  {
    id: 'reflective',
    label: 'Tự sự',
    detail: 'Thân mật, sâu lắng',
    style: 'intimate Vietnamese storytelling, reflective and sincere tone, measured pace, subtle emotional expression, natural pauses',
  },
  {
    id: 'dramatic',
    label: 'Kịch tính',
    detail: 'Nhấn nhá cao trào',
    style: 'dramatic Vietnamese storytelling, expressive emotional shifts, clear character intent, dynamic pacing, natural pauses',
  },
] as const;

export const READER_TTS_DEFAULT_STYLE = READER_TTS_STYLE_PRESETS[0].style;

const DEFAULT_SETTINGS: ReaderTtsSettings = {
  mode: 'single',
  region: 'north',
  singleVoice: 'Charon',
  characterVoice: 'Sulafat',
  stylePreset: 'night-vov',
  narratorVoice: 'Charon',
  character1Voice: 'Charon',
  character2Voice: 'Sulafat',
  style: READER_TTS_DEFAULT_STYLE,
};

interface ApiResponse {
  ok: boolean;
  status: number;
  headers?: Record<string, string>;
  data: unknown;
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

let audioDatabasePromise: Promise<IDBDatabase> | null = null;

export function loadReaderTtsSettings(): ReaderTtsSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}') as Partial<ReaderTtsSettings>;
    const readVoice = (voice: unknown, fallback: string) =>
      typeof voice === 'string' && READER_TTS_VOICES.some((option) => option.id === voice)
        ? voice
        : fallback;
    const singleVoice = readVoice(stored.singleVoice || stored.narratorVoice, DEFAULT_SETTINGS.singleVoice);
    const narratorVoice = readVoice(stored.narratorVoice || stored.singleVoice, DEFAULT_SETTINGS.narratorVoice);
    const characterVoice = readVoice(stored.characterVoice || stored.character1Voice, DEFAULT_SETTINGS.characterVoice);
    const selectedPreset = READER_TTS_STYLE_PRESETS.find((preset) => preset.id === stored.stylePreset) ||
      READER_TTS_STYLE_PRESETS.find((preset) => preset.style === stored.style) ||
      READER_TTS_STYLE_PRESETS.find((preset) => {
        const legacyStyle = (stored.style || '').toLocaleLowerCase();
        return (preset.id === 'night-vov' && legacyStyle.includes('đêm khuya')) ||
          (preset.id === 'dramatic' && legacyStyle.includes('trinh thám')) ||
          (preset.id === 'reflective' &&
            (legacyStyle.includes('tiểu thuyết') || legacyStyle.includes('phiêu lưu'))) ||
          (preset.id === 'gentle' &&
            (legacyStyle.includes('tự nhiên') || legacyStyle.includes('kiến thức')));
      }) ||
      READER_TTS_STYLE_PRESETS[0];
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      mode: stored.mode === 'dialogue' ? 'dialogue' : 'single',
      region: 'north',
      singleVoice,
      narratorVoice,
      characterVoice,
      character1Voice: characterVoice,
      character2Voice: characterVoice,
      stylePreset: selectedPreset.id,
      style: selectedPreset.style,
    };
  } catch (error) {
    console.warn('[Reader TTS] Không thể đọc cấu hình giọng đọc:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveReaderTtsSettings(settings: ReaderTtsSettings): void {
  try {
    const savedSettings = {
      mode: settings.mode,
      singleVoice: settings.singleVoice,
      narratorVoice: settings.narratorVoice,
      characterVoice: settings.characterVoice,
      stylePreset: settings.stylePreset,
      region: 'north' as const,
      character1Voice: settings.characterVoice,
      character2Voice: settings.characterVoice,
      style: settings.style,
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(savedSettings));
  } catch (error) {
    console.error('[Reader TTS] Không thể lưu cấu hình giọng đọc:', error);
    throw new Error('Không thể lưu cấu hình AI đọc sách trên thiết bị.');
  }
}

export function splitReaderText(text: string): string[] {
  return chunkReaderText(normalizeForSpeech(text)).map((chunk) => chunk.text);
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

  try {
    const { result } = await ttsCoordinator.executeAcrossModels({
      keys,
      models: [DIALOGUE_MODEL],
      estimatedTokens: estimateTokens(prompt),
      signal,
      requestId,
      execute: async (key, model, attempt) => {
        const keyHash = fingerprintKey(key);
        log.tts('dialogue.segment.attempt', {
          requestId,
          attempt,
          keyHash,
        });
        try {
          const response = await postReaderApi('/api/gemini/tts/segment', {
            model,
            prompt,
            text,
            generationConfig: { responseMimeType: 'application/json' },
          }, key, signal);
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
          if (!signal?.aborted) {
            log.tts('dialogue.segment.failure', {
              requestId,
              keyHash,
              attempt,
              status: (error as { status?: number }).status,
              quotaKind: (error as { quotaKind?: string }).quotaKind,
              message: error instanceof Error ? error.message : String(error),
            });
          }
          throw error;
        }
      },
    });
    return result;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw asReaderError(error, 'Không thể phân vai lời thoại bằng Gemini.');
  }
}

export async function generateReaderTtsAudio(
  rawText: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
): Promise<ReaderAudioResult> {
  const text = normalizeForSpeech(rawText);
  const requestId = createRequestId();
  const startedAt = Date.now();
  log.tts('audio.request.start', {
    requestId,
    textCharacters: text.length,
    mode: settings.mode,
    narratorVoice: settings.mode === 'single' ? settings.singleVoice : settings.narratorVoice,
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
  const effectiveStyle = buildEffectiveTtsStyle(settings);
  const estimatedTokens = estimateTokens(text, effectiveStyle);

  try {
    const { result } = await ttsCoordinator.executeAcrossModels({
      keys,
      models,
      estimatedTokens,
      signal,
      requestId,
      execute: async (key, model, attempt, state) => {
        const keyHash = fingerprintKey(key);
        const apiStartedAt = Date.now();
        log.tts('api.request.start', {
          requestId,
          model,
          transport: Capacitor.isNativePlatform() ? 'capacitor-http' : 'server-proxy',
          keyHash,
          attempt,
          textCharacters: text.length,
          estimatedTokens,
          rpmUsed: state.timestamps.length,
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
          const modelIndex = models.indexOf(model);
          if (modelIndex >= 0) {
            await writeCachedAudio(cacheKeys[modelIndex], audio);
            log.tts('audio.cache.write', {
              requestId,
              model,
              cacheKeyPrefix: cacheKeys[modelIndex].slice(0, 10),
              audioBytes: audio.size,
            });
          }
          log.tts('api.request.success', {
            requestId,
            model,
            keyHash,
            status: response.status,
            audioBytes: audio.size,
            audioMimeType: audio.type,
            durationMs: Date.now() - apiStartedAt,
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
          log.tts('api.request.failure', {
            requestId,
            model,
            keyHash,
            status: (error as { status?: number }).status,
            retryAfterMs: (error as { retryAfterMs?: number }).retryAfterMs,
            quotaKind: (error as { quotaKind?: string }).quotaKind,
            durationMs: Date.now() - apiStartedAt,
            message: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      },
    });
    return result;
  } catch (error) {
    if (!signal?.aborted) {
      log.tts('audio.request.failure', {
        requestId,
        durationMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : 'unknown-error',
      });
    }
    throw asReaderError(error, 'Không thể tạo âm thanh đọc sách.');
  }
}

export function buildEffectiveTtsStyle(settings: ReaderTtsSettings, voiceId?: string): string {
  const targetVoiceId = voiceId || (settings.mode === 'dialogue' ? settings.narratorVoice : settings.singleVoice);
  const voice = READER_TTS_VOICES.find((item) => item.id === targetVoiceId);
  const toneDesc = voice ? `${voice.tone}, phù hợp thể loại ${voice.bestFor}` : 'truyền cảm, ấm áp';
  return `Giọng đọc tiếng Việt miền Bắc (Hà Nội) chuẩn mực, âm sắc ${toneDesc}, phát âm tròn vành rõ chữ, thanh điệu chuẩn xác, ngắt nghỉ tự nhiên theo ngữ điệu câu chuyện. Expressive Northern Vietnamese narration with authentic Hanoi accent, clear tones, smooth cadence, and natural sentence pacing.`;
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
  const speakers = Array.from(new Set(segments.map((segment) => segment.speaker)));
  const voiceFor = (speaker: ReaderDialogueSegment['speaker']) => {
    if (speaker === 'Character1') return settings.character1Voice;
    if (speaker === 'Character2') return settings.character2Voice;
    return settings.narratorVoice;
  };
  const toApiSpeaker = (speaker: ReaderDialogueSegment['speaker']) =>
    speaker === 'Character1' ? 'Character 1' : speaker === 'Character2' ? 'Character 2' : 'Narrator';
  const content = segments.map((segment) => {
    const speakerVoice = multiSpeaker ? voiceFor(segment.speaker) : settings.singleVoice;
    const effectiveStyle = buildEffectiveTtsStyle(settings, speakerVoice);
    return {
      type: 'text',
      text: segment.text,
      annotations: [{
        type: 'speech_metadata',
        style: effectiveStyle,
        ...(multiSpeaker ? { speaker: toApiSpeaker(segment.speaker) } : {}),
      }],
    };
  });
  const speechConfig = multiSpeaker
    ? {
        speakers: speakers.map((speaker) => ({
          speaker: toApiSpeaker(speaker),
          voice: voiceFor(speaker),
        })),
      }
    : [{ voice: settings.singleVoice }];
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

function resolveServerKeySlot(key: string): number {
  const match = key.match(/^__SERVER_KEY_(\d+)__$/);
  const parsed = match ? Number(match[1]) : 0;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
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
      throw classifyTtsApiError(response.status, responseData, response.headers as Record<string, string> | undefined);
    }
    return { ok: true, status: response.status, headers: response.headers as Record<string, string>, data: responseData };
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 120_000);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const requestBody = { ...body };
  if (isServerKeyToken(apiKey)) {
    requestBody.keySlotIndex = resolveServerKeySlot(apiKey);
  } else if (apiKey.trim()) {
    headers['x-gemini-api-key'] = apiKey.trim();
  }
  try {
    const response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw classifyTtsApiError(response.status, data, Object.fromEntries(response.headers.entries()));
    }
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

function estimateTokens(text: string, style = ''): number {
  return Math.ceil((text.length + style.length) / 2) + 500;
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
    singleVoice: settings.singleVoice,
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
