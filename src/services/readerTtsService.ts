import { Capacitor, CapacitorHttp } from '@capacitor/core';
import {
  BackgroundReaderAudio,
  EbookFolderPicker,
  type BackgroundReaderTtsQueueStreamOptions,
  type BackgroundReaderTtsStreamOptions,
  type BackgroundReaderTtsStreamResult,
  type EdgeTtsTurnPayload,
} from '@khosach/ebook-folder-picker';
import { getEffectiveGeminiKeys, getGeminiApiBaseUrl, isServerKeyToken } from './geminiService';
import {
  openWebMp3Stream,
  openWebPcmStream,
  type OpenWebPcmStreamOptions,
  type WebPcmStreamHandle,
} from './webPcmStreamPlayer';
import {
  COPYRIGHT_SPLIT_PAUSE_MS,
  chunkReaderText,
  resolveInterChunkPauseMsForAmbient,
} from './readerTextChunker';
import {
  DEFAULT_AMBIENT_VOLUME_PERCENT,
  normalizeAmbientVolumePercent,
} from './localAmbientPlaylist';
import {
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  PRIMARY_TTS_MODEL,
  TtsApiCoordinator,
  classifyTtsApiError,
  geminiApiCoordinator,
  getOrderedTtsModels,
  fingerprintKey,
  isAbortLikeError,
  isCopyrightRecitationError,
  type GeminiRequestPriority,
  type TtsClassifiedApiError,
  type TtsQuotaKind,
} from './readerTtsCoordinator';
import { hasSpeakableCharacters, normalizeForSpeech, type SpeechNormalizeOptions } from './textSanitizer';
import { defaultAudioPackager } from './audioPackager';
import {
  beginNetworkTransfer,
  endNetworkTransfer,
  getNetworkStatus,
  recordNetworkActivity,
} from './networkService';
import {
  EDGE_TTS_BITRATE_KBPS,
  EDGE_TTS_MIME_TYPE,
  EDGE_TTS_MODEL_ID,
  buildEdgeTtsSynthesisPlan,
  normalizeTtsEnginePreference,
  resolveTtsEngineForNetwork,
  type ResolvedTtsEngine,
  type TtsEnginePreference,
} from './edgeTtsSsml';
import { log } from '../utils/logger';
import {
  DEFAULT_EDGE_CHARACTER_VOICE,
  DEFAULT_EDGE_NARRATOR_VOICE,
  DEFAULT_EDGE_SINGLE_VOICE,
  DEFAULT_FOREIGN_VOICE_GENDER,
  DEFAULT_TTS_VOICE_PRESET,
  type ForeignVoiceGender,
  getForeignEdgeVoice,
  getForeignVoiceForGender,
  getTtsVoicePreset,
  isEdgeTtsVoiceId,
  TTS_VOICE_PRESETS,
} from '../config/ttsVoicePresets';
import {
  type BookLanguageCode,
  LANGUAGE_NATIVE_PROMPT_NAMES,
  type LanguageOverrideMode,
} from '../utils/languageDetection';
import {
  buildUnifiedDialogueRewriteInstruction,
  buildUnifiedDialogueRewritePrompt,
  buildUnifiedTtsRewriteInstruction,
  buildUnifiedTtsRewritePrompt,
  getUnifiedParaphraseTemperature,
  hydrateCopyrightPolicyState,
  planCopyrightAttempt,
  recordCopyrightOriginalSuccess,
  recordCopyrightRecitationBlocked,
  recordCopyrightRewriteSuccess,
  updateCopyrightPolicyState,
  type CopyrightRewriteDepth,
} from './copyrightPolicy';

const SETTINGS_STORAGE_KEY = 'khosach_reader_tts_settings_v1';
const AUDIO_DB_NAME = 'khosach-reader-audio';
const AUDIO_STORE_NAME = 'audio';
export const READER_ONLINE_AUDIO_CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const READER_AUDIO_CACHE_CODEC = 'opus' as const;
export const READER_AUDIO_CACHE_BITRATE_KBPS = 24;

const ttsCoordinator = geminiApiCoordinator;
ttsCoordinator.setEventHandler((event, details) => {
  if (typeof details.requestId !== 'string') return;
  if (event === 'dispatch.waiting-for-jitter') {
    log.ttsDebug(event, details);
    return;
  }
  log.tts(event, details);
});

export { chunkReaderText };

export type ReaderTtsRegion = 'north' | 'south';
export type ReaderTtsGender = 'male' | 'female';
export type ReaderAudioCachePurpose = 'online' | 'voice-preview';

export function isReaderTtsAudioCacheExpired(
  createdAt: number,
  purpose: ReaderAudioCachePurpose | undefined = 'online',
  now = Date.now(),
): boolean {
  if (!Number.isFinite(createdAt)) return true;
  return purpose !== 'voice-preview' && createdAt <= now - READER_ONLINE_AUDIO_CACHE_TTL_MS;
}

export interface ReaderTtsSettings {
  mode: 'single' | 'dialogue';
  onlineEngine?: TtsEnginePreference;
  audioBookEngine?: TtsEnginePreference;
  region: ReaderTtsRegion;
  presetId: string;
  presetManuallySelected: boolean;
  stylePrompt: string;
  singleVoice: string;
  characterVoice: string;
  edgeSingleVoice?: string;
  edgeNarratorVoice?: string;
  edgeCharacter1Voice?: string;
  stylePreset: string;
  narratorVoice: string;
  character1Voice: string;
  character2Voice: string;
  style: string;
  languageCode?: BookLanguageCode;
  languageOverride?: LanguageOverrideMode;
  foreignGender?: ForeignVoiceGender;
  autoLightsOut?: boolean;
  ambientBedEnabled?: boolean;
  ambientMusicSource?: 'synth' | 'local_folder';
  ambientMusicFolderUri?: string;
  ambientMusicFolderName?: string;
  ambientVolumePercent?: number;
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

export type ReaderTtsSpeakerRole = 'single' | 'narrator' | 'character';

export const MAX_TTS_STYLE_LENGTH = 500;

const HANOI_ACCENT_LOCK_PREFIX = 'Bắt buộc giọng Hà Nội miền Bắc chuẩn.';
const HANOI_ACCENT_CHARACTER_PREFIX = 'Bắt buộc giọng Hà Nội miền Bắc chuẩn (thoại nhân vật tự nhiên).';
const HANOI_ACCENT_LOCK_SUFFIX = 'Giữ chuẩn giọng Hà Nội miền Bắc, cấm lẫn giọng miền Nam hay miền Trung.';

const MALE_SPEAKER_CUES = '(anh, ông, chàng, hắn, cậu, bố, cha, chú, bác, thằng, gã, lão, cụ ông, con trai, bạn trai, chồng, tên...)';
const FEMALE_SPEAKER_CUES = '(cô, chị, bà, nàng, em gái, mẹ, má, dì, mợ, cô ấy, bà ấy, con gái, bạn gái, vợ, bé gái...)';

export interface DialogueGenderRouting {
  narratorVoice: string;
  narratorGender: ReaderTtsGender | null;
  character1Voice: string;
  character1Gender: ReaderTtsGender | null;
  isOppositeGenderSplit: boolean;
  systemRule: string;
  promptRule: string;
}

function getReaderTtsVoiceGender(voiceId?: string): ReaderTtsGender | null {
  if (!voiceId) return null;
  return READER_TTS_VOICES.find((voice) => voice.id === voiceId)?.gender ?? null;
}

export function resolveDialogueGenderRouting(settings: ReaderTtsSettings): DialogueGenderRouting {
  const preset = getTtsVoicePreset(settings.presetId);
  const narratorVoice = settings.narratorVoice || DEFAULT_SETTINGS.narratorVoice;
  const character1Voice = settings.character1Voice || preset.characterVoices[0] || 'Vindemiatrix';
  const narratorGender = getReaderTtsVoiceGender(narratorVoice);
  const character1Gender = getReaderTtsVoiceGender(character1Voice);
  const isOppositeGenderSplit = Boolean(
    narratorGender && character1Gender && narratorGender !== character1Gender,
  );

  if (isOppositeGenderSplit && narratorGender && character1Gender) {
    const narratorGenderLabel = narratorGender === 'male' ? 'nam' : 'nữ';
    const characterGenderLabel = character1Gender === 'male' ? 'nam' : 'nữ';
    const narratorCues = narratorGender === 'male' ? MALE_SPEAKER_CUES : FEMALE_SPEAKER_CUES;
    const characterCues = character1Gender === 'male' ? MALE_SPEAKER_CUES : FEMALE_SPEAKER_CUES;
    const systemRule = [
      `Chế độ hội thoại chỉ dùng đúng 2 nhãn JSON: "Narrator" (giọng ${narratorGenderLabel}: ${narratorVoice}) và "Character 1" (giọng ${characterGenderLabel}: ${character1Voice}). Tuyệt đối không tạo "Character 2" hoặc nhãn vai khác.`,
      `Quy tắc tách giọng theo giới tính: vì người dẫn chuyện là giọng ${narratorGenderLabel} và nhân vật chính là giọng ${characterGenderLabel}, hãy phân toàn bộ lời dẫn chuyện VÀ lời thoại trực tiếp của các nhân vật ${narratorGenderLabel} ${narratorCues} vào "Narrator"; phân lời thoại trực tiếp của các nhân vật ${characterGenderLabel} ${characterCues} vào "Character 1".`,
      'Dựa vào ngữ cảnh, tên riêng, đại từ xưng hô và thứ tự đối đáp luân phiên để xác định đúng giới tính người nói; chỉ mặc định gán "Character 1" cho lời thoại trực tiếp khi hoàn toàn không rõ giới tính.',
      `Phần dẫn lời thoại (ví dụ: "cô nói:", "anh đáp:") luôn giữ ở "Narrator", chỉ phần câu nói trực tiếp của nhân vật ${characterGenderLabel} mới gán "Character 1".`,
    ].join('\n');
    const promptRule = `- Phân vai theo giới tính (chỉ dùng đúng 2 nhãn "Narrator" và "Character 1", cấm tạo "Character 2"): Narrator (${narratorGenderLabel}, ${narratorVoice}) đọc toàn bộ lời dẫn + thoại trực tiếp của nhân vật ${narratorGenderLabel} ${narratorCues}; Character 1 (${characterGenderLabel}, ${character1Voice}) đọc thoại trực tiếp của nhân vật ${characterGenderLabel} ${characterCues} (chỉ mặc định Character 1 khi hoàn toàn không rõ giới tính).`;
    return {
      narratorVoice,
      narratorGender,
      character1Voice,
      character1Gender,
      isOppositeGenderSplit: true,
      systemRule,
      promptRule,
    };
  }

  const systemRule = `Chế độ hội thoại chỉ dùng đúng 2 nhãn JSON: "Narrator" (dẫn chuyện, giọng: ${narratorVoice}) và "Character 1" (nhân vật chính / lời thoại trực tiếp có dấu hiệu lời nói, giọng: ${character1Voice}). Tuyệt đối không tạo "Character 2" hoặc nhãn vai khác.`;
  const promptRule = `- Chỉ dùng đúng 2 nhãn "Narrator" (dẫn chuyện, ${narratorVoice}) và "Character 1" (nhân vật chính / câu thoại có dấu hiệu lời nói, ${character1Voice}); không tạo "Character 2".`;
  return {
    narratorVoice,
    narratorGender,
    character1Voice,
    character1Gender,
    isOppositeGenderSplit: false,
    systemRule,
    promptRule,
  };
}

function clampTtsStyleWithLocks(prefix: string, body: string, suffix: string, maxLength = MAX_TTS_STYLE_LENGTH): string {
  const cleanPrefix = prefix.trim();
  const cleanSuffix = suffix.trim();
  const cleanBody = body.replace(/\s+/g, ' ').trim();
  const full = cleanBody
    ? `${cleanPrefix} ${cleanBody} ${cleanSuffix}`
    : `${cleanPrefix} ${cleanSuffix}`;
  if (full.length <= maxLength) return full;

  const available = maxLength - cleanPrefix.length - cleanSuffix.length - 2;
  if (available <= 0) {
    return `${cleanPrefix} ${cleanSuffix}`.slice(0, maxLength).trim();
  }
  const sliced = cleanBody.slice(0, available);
  const breakIndex = Math.max(
    sliced.lastIndexOf(','),
    sliced.lastIndexOf(';'),
    sliced.lastIndexOf('.'),
    sliced.lastIndexOf(' '),
  );
  const trimmedBody = (breakIndex > available * 0.55 ? sliced.slice(0, breakIndex) : sliced)
    .replace(/[,;:\s]+$/g, '')
    .trim();
  const finalBody = trimmedBody ? (/[.!?]$/.test(trimmedBody) ? trimmedBody : `${trimmedBody}.`) : '';
  const candidate = finalBody
    ? `${cleanPrefix} ${finalBody} ${cleanSuffix}`
    : `${cleanPrefix} ${cleanSuffix}`;
  return candidate.length <= maxLength ? candidate : `${cleanPrefix} ${cleanSuffix}`.slice(0, maxLength).trim();
}

export function buildReaderDialogueSystemInstruction(settings: ReaderTtsSettings): string {
  const preset = getTtsVoicePreset(settings.presetId);
  const stylePrompt = settings.stylePrompt?.trim() ? settings.stylePrompt : preset.stylePrompt;
  const routing = resolveDialogueGenderRouting(settings);
  return [
    'Bạn là biên tập viên phân vai cho sách nói tiếng Việt (chất giọng Hà Nội miền Bắc chuẩn).',
    `Preset giọng đọc: ${preset.name} (${preset.id}).`,
    'Tuân thủ đầy đủ định hướng văn phong dưới đây khi xác định người dẫn chuyện, nhân vật và cách xưng hô. Không rút gọn, diễn giải lại hoặc bỏ qua định hướng này:',
    stylePrompt,
    'Giữ nguyên tuyệt đối nội dung và thứ tự câu chữ; chỉ gán Character 1 khi có dấu hiệu lời nói trực tiếp rõ ràng.',
    routing.systemRule,
  ].join('\n\n');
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
    id: 'Enceladus',
    name: 'Enceladus',
    gender: 'male',
    tone: 'Trầm nhẹ, nhiều hơi, thủ thỉ điềm đạm',
    bestFor: 'Đọc truyện đêm khuya, phát thanh VOV',
    description: 'Trầm nhẹ, nhiều hơi · Thủ thỉ điềm đạm cho ban đêm',
  },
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
    tone: 'Dịu êm, trầm ấm, thư thái',
    bestFor: 'Đọc truyện đêm khuya, phát thanh VOV',
    description: 'Dịu êm, trầm ấm · Kiểu phát thanh đêm thư thái',
  },
  // --- Giọng Nam (Miền Bắc) ---
  {
    id: 'Algenib',
    name: 'Algenib',
    gender: 'male',
    tone: 'Trầm khàn, sâu, giàu kịch tính',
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
  {
    id: 'Achernar',
    name: 'Achernar',
    gender: 'female',
    tone: 'Dịu dàng, ấm áp, truyền cảm',
    bestFor: 'Tiểu thuyết, văn học, tự sự',
    description: 'Dịu, ấm · Tiểu thuyết và văn học',
  },
  {
    id: 'Algieba',
    name: 'Algieba',
    gender: 'male',
    tone: 'Trầm, mượt mà, giàu chiều sâu',
    bestFor: 'Văn học, hồi ký, truyện dài',
    description: 'Nam trầm, mượt · Văn học và hồi ký',
  },
  {
    id: 'Gacrux',
    name: 'Gacrux',
    gender: 'female',
    tone: 'Chững chạc, rõ ràng, điềm đạm',
    bestFor: 'Lịch sử, tri thức, hồi ký',
    description: 'Nữ chững chạc · Lịch sử và tri thức',
  },
  {
    id: 'Rasalgethi',
    name: 'Rasalgethi',
    gender: 'male',
    tone: 'Đĩnh đạc, ổn định, rành mạch',
    bestFor: 'Lịch sử, kiến thức, thuyết minh',
    description: 'Đĩnh đạc, rõ chữ · Sách tri thức',
  },
  {
    id: 'Callirrhoe',
    name: 'Callirrhoe',
    gender: 'female',
    tone: 'Tự nhiên, gần gũi, thân thiện',
    bestFor: 'Kỹ năng sống, kinh doanh',
    description: 'Nữ tự nhiên, thân thiện · Kỹ năng sống',
  },
  {
    id: 'Achird',
    name: 'Achird',
    gender: 'male',
    tone: 'Thân thiện, ấm áp, gần gũi',
    bestFor: 'Kỹ năng sống, kinh doanh',
    description: 'Nam thân thiện, ấm · Kinh doanh',
  },
  {
    id: 'Leda',
    name: 'Leda',
    gender: 'female',
    tone: 'Trẻ trung, tươi sáng, sinh động',
    bestFor: 'Thiếu nhi, tản văn vui tươi',
    description: 'Nữ trẻ trung, tươi sáng · Thiếu nhi',
  },
  {
    id: 'Autonoe',
    name: 'Autonoe',
    gender: 'female',
    tone: 'Tươi sáng, biểu cảm, sinh động',
    bestFor: 'Thiếu nhi, truyện vui',
    description: 'Nữ sinh động, biểu cảm · Truyện vui',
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
  onlineEngine: 'auto',
  audioBookEngine: 'auto',
  region: 'north',
  presetId: DEFAULT_TTS_VOICE_PRESET.id,
  presetManuallySelected: false,
  stylePrompt: DEFAULT_TTS_VOICE_PRESET.stylePrompt,
  singleVoice: DEFAULT_TTS_VOICE_PRESET.singleVoice,
  characterVoice: DEFAULT_TTS_VOICE_PRESET.characterVoices[0],
  edgeSingleVoice: DEFAULT_TTS_VOICE_PRESET.edgeProfile.singleVoice,
  edgeNarratorVoice: DEFAULT_TTS_VOICE_PRESET.edgeProfile.narratorVoice,
  edgeCharacter1Voice: DEFAULT_TTS_VOICE_PRESET.edgeProfile.characterVoices[0],
  stylePreset: 'night-vov',
  narratorVoice: DEFAULT_TTS_VOICE_PRESET.narratorVoice,
  character1Voice: DEFAULT_TTS_VOICE_PRESET.characterVoices[0],
  character2Voice: DEFAULT_TTS_VOICE_PRESET.characterVoices[1],
  style: READER_TTS_DEFAULT_STYLE,
  languageCode: 'vi',
  languageOverride: 'auto',
  foreignGender: DEFAULT_FOREIGN_VOICE_GENDER,
  autoLightsOut: true,
  ambientBedEnabled: true,
  ambientMusicSource: 'synth',
  ambientVolumePercent: DEFAULT_AMBIENT_VOLUME_PERCENT,
};

export function resolveEffectiveTtsSettings(
  settings: ReaderTtsSettings,
  languageCode: BookLanguageCode = settings.languageCode || 'vi',
): ReaderTtsSettings {
  if (languageCode === 'vi') {
    return {
      ...settings,
      languageCode: 'vi',
    };
  }
  const foreignVoice = getForeignVoiceForGender(settings.foreignGender);
  const foreignEdgeVoice = getForeignEdgeVoice(languageCode, settings.foreignGender);
  return {
    ...settings,
    languageCode,
    mode: 'single',
    singleVoice: foreignVoice,
    edgeSingleVoice: foreignEdgeVoice,
    edgeNarratorVoice: foreignEdgeVoice,
  };
}

export const COPYRIGHT_REWRITE_TEMPERATURE = getUnifiedParaphraseTemperature('natural');
export const COPYRIGHT_REWRITE_MIN_WORD_RATIO = 0.65;
export const COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO = 1.3;
export const COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO = 1.35;
export const COPYRIGHT_REWRITE_MAX_WORD_RATIO = COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO;
export const COPYRIGHT_REWRITE_MAX_SPLIT_DEPTH = 1;
export const COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO = 1.25;

export function computeRewriteMaxOutputTokens(
  originalWordCount: number,
  mode: 'single' | 'dialogue' | 'compress' = 'single',
): number {
  const safeWords = Math.max(10, Math.round(originalWordCount));
  if (mode === 'compress') {
    return Math.max(256, Math.min(8192, Math.ceil(safeWords * 2.1) + 96));
  }
  if (mode === 'dialogue') {
    return Math.max(384, Math.min(8192, Math.ceil(safeWords * 2.9) + 280));
  }
  return Math.max(256, Math.min(8192, Math.ceil(safeWords * 2.3) + 128));
}

export function computeChunkTextHash(text: string): string {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i += 1) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function splitTextIntoBalancedHalves(text: string): [string, string] | null {
  const cleaned = String(text || '').trim();
  if (cleaned.length < 40) return null;
  const totalWords = countVietnameseWords(cleaned);
  if (totalWords < 10) return null;

  const mid = Math.floor(cleaned.length / 2);
  const minPos = Math.max(15, Math.floor(cleaned.length * 0.2));
  const maxPos = Math.min(cleaned.length - 15, Math.ceil(cleaned.length * 0.8));

  const tryPickClosest = (candidates: number[]): number => {
    let best = -1;
    let bestDist = Infinity;
    for (const pos of candidates) {
      if (pos < minPos || pos > maxPos) continue;
      const dist = Math.abs(pos - mid);
      if (dist < bestDist) {
        bestDist = dist;
        best = pos;
      }
    }
    return best;
  };

  // 1. Ưu tiên ranh giới đoạn văn (\n\n) gần điểm giữa
  const paragraphBreaks: number[] = [];
  let cursor = cleaned.indexOf('\n\n');
  while (cursor >= 0) {
    paragraphBreaks.push(cursor);
    cursor = cleaned.indexOf('\n\n', cursor + 2);
  }
  let splitAt = tryPickClosest(paragraphBreaks);

  // 2. Ranh giới kết thúc câu (. ! ? … 。 ！ ？)
  if (splitAt < 0) {
    const sentenceBreaks: number[] = [];
    const sentenceRegex = /(?:[.!?\u2026]["”’»\)\]]*(?=\s)|[。！？]["”’»\)\]」』》]*)/g;
    let match: RegExpExecArray | null;
    while ((match = sentenceRegex.exec(cleaned)) !== null) {
      sentenceBreaks.push(match.index + match[0].length);
    }
    splitAt = tryPickClosest(sentenceBreaks);
  }

  // 3. Ranh giới xuống dòng đơn
  if (splitAt < 0) {
    const lineBreaks: number[] = [];
    let nl = cleaned.indexOf('\n');
    while (nl >= 0) {
      lineBreaks.push(nl);
      nl = cleaned.indexOf('\n', nl + 1);
    }
    splitAt = tryPickClosest(lineBreaks);
  }

  // 4. Ranh giới khoảng trắng gần điểm giữa
  if (splitAt < 0) {
    const spaceBreaks: number[] = [];
    for (let i = minPos; i <= maxPos; i += 1) {
      if (/\s/.test(cleaned[i])) spaceBreaks.push(i);
    }
    splitAt = tryPickClosest(spaceBreaks);
  }

  if (splitAt < 0) return null;
  const left = cleaned.slice(0, splitAt).trim();
  const right = cleaned.slice(splitAt).trim();
  if (!left || !right || left.length < 15 || right.length < 15) return null;
  if (countVietnameseWords(left) < 4 || countVietnameseWords(right) < 4) return null;
  return [left, right];
}

export async function concatenatePcmWavBlobs(blobs: Blob[]): Promise<Blob> {
  if (blobs.length === 0) {
    return new Blob([], { type: 'audio/wav' });
  }
  if (blobs.length === 1) {
    return blobs[0];
  }

  interface ParsedWavData {
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
    pcmBytes: Uint8Array;
  }

  const parsedList: ParsedWavData[] = [];
  for (const blob of blobs) {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 44) {
      parsedList.length = 0;
      break;
    }
    const view = new DataView(buffer);
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (riff !== 'RIFF' || wave !== 'WAVE') {
      parsedList.length = 0;
      break;
    }
    let offset = 12;
    let channels = 1;
    let sampleRate = 24_000;
    let bitsPerSample = 16;
    let audioFormat = 1;
    let pcmBytes: Uint8Array | null = null;
    while (offset + 8 <= bytes.length) {
      const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
      const chunkSize = view.getUint32(offset + 4, true);
      const dataStart = offset + 8;
      const dataEnd = Math.min(bytes.length, dataStart + chunkSize);
      if (id === 'fmt ' && dataEnd - dataStart >= 16) {
        audioFormat = view.getUint16(dataStart, true);
        channels = view.getUint16(dataStart + 2, true);
        sampleRate = view.getUint32(dataStart + 4, true);
        bitsPerSample = view.getUint16(dataStart + 14, true);
      } else if (id === 'data') {
        pcmBytes = bytes.subarray(dataStart, dataEnd);
        break;
      }
      offset = dataStart + chunkSize + (chunkSize % 2);
    }
    if (audioFormat !== 1 || !pcmBytes) {
      parsedList.length = 0;
      break;
    }
    parsedList.push({ channels, sampleRate, bitsPerSample, pcmBytes });
  }

  if (parsedList.length === blobs.length) {
    const first = parsedList[0];
    const compatible = parsedList.every(
      (item) =>
        item.channels === first.channels &&
        item.sampleRate === first.sampleRate &&
        item.bitsPerSample === first.bitsPerSample,
    );
    if (compatible) {
      const totalPcmBytes = parsedList.reduce((sum, item) => sum + item.pcmBytes.byteLength, 0);
      const out = new Uint8Array(44 + totalPcmBytes);
      const outView = new DataView(out.buffer);
      out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      outView.setUint32(4, 36 + totalPcmBytes, true);
      out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
      out.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt 
      outView.setUint32(16, 16, true);
      outView.setUint16(20, 1, true);
      outView.setUint16(22, first.channels, true);
      outView.setUint32(24, first.sampleRate, true);
      const byteRate = first.sampleRate * first.channels * (first.bitsPerSample / 8);
      const blockAlign = first.channels * (first.bitsPerSample / 8);
      outView.setUint32(28, byteRate, true);
      outView.setUint16(32, blockAlign, true);
      outView.setUint16(34, first.bitsPerSample, true);
      out.set([0x64, 0x61, 0x74, 0x61], 36); // data
      outView.setUint32(40, totalPcmBytes, true);
      let writeOffset = 44;
      for (const item of parsedList) {
        out.set(item.pcmBytes, writeOffset);
        writeOffset += item.pcmBytes.byteLength;
      }
      return new Blob([out.buffer], { type: 'audio/wav' });
    }
  }

  return new Blob(blobs, { type: blobs[0]?.type || 'audio/wav' });
}

export const COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION = buildUnifiedTtsRewriteInstruction({
  languageCode: 'vi',
  depth: 'natural',
});

export function getCopyrightRewriteSystemInstruction(
  languageCode?: BookLanguageCode,
  depth: CopyrightRewriteDepth = 'natural',
): string {
  if (!languageCode || languageCode === 'vi') {
    return depth === 'natural'
      ? COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION
      : buildUnifiedTtsRewriteInstruction({ languageCode: 'vi', depth });
  }
  const langName = LANGUAGE_NATIVE_PROMPT_NAMES[languageCode] || 'the original language';
  return buildUnifiedTtsRewriteInstruction({ languageCode, languageName: langName, depth });
}

export function buildCopyrightRewritePrompt(
  chunkText: string,
  originalWordCount?: number,
  languageCode?: BookLanguageCode,
  depth: CopyrightRewriteDepth = 'natural',
): string {
  const words = originalWordCount ?? countVietnameseWords(chunkText);
  const langName =
    languageCode && languageCode !== 'vi'
      ? LANGUAGE_NATIVE_PROMPT_NAMES[languageCode] || 'the original language'
      : undefined;
  return buildUnifiedTtsRewritePrompt({
    text: chunkText,
    languageCode,
    languageName: langName,
    originalWordCount: words,
    depth,
  });
}

export function buildCompressRewritePrompt(
  originalText: string,
  expandedText: string,
  originalWordCount: number,
  languageCode?: BookLanguageCode,
): string {
  if (languageCode && languageCode !== 'vi') {
    const langName = LANGUAGE_NATIVE_PROMPT_NAMES[languageCode] || 'the original language';
    return [
      `The paraphrased ${langName} draft below exceeded the allowed length compared to the original (${originalWordCount} units).`,
      `Tighten it to <= ${originalWordCount} units (<= 1.00x original) in natural spoken ${langName}, keeping all names, numbers, point of view, and core details.`,
      `Return plain ${langName} text only with no intro or outro.`,
      '',
      'Original text:',
      '"""',
      originalText,
      '"""',
      '',
      'Draft to tighten:',
      '"""',
      expandedText,
      '"""',
    ].join('\n');
  }
  return [
    `Bản viết lại dưới đây đang bị dài quá mức cho phép so với bản gốc (${originalWordCount} từ).`,
    `Hãy rút gọn câu chữ về mức <= ${originalWordCount} từ (tỷ lệ <= 1.00x bản gốc) nhưng vẫn giữ đầy đủ tên riêng, số liệu, ngôi kể và mọi chi tiết cốt lõi.`,
    'Cấm thêm lời dẫn mở đầu hoặc kết thúc; chỉ trả về văn bản tiếng Việt thuần.',
    '',
    'Văn bản gốc đối chiếu:',
    '"""',
    originalText,
    '"""',
    '',
    'Bản cần rút gọn:',
    '"""',
    expandedText,
    '"""',
  ].join('\n');
}

export function buildDialogueCopyrightRewriteSystemInstruction(
  settings: ReaderTtsSettings,
  depth: CopyrightRewriteDepth = 'natural',
): string {
  const preset = getTtsVoicePreset(settings.presetId);
  const stylePrompt = settings.stylePrompt?.trim() ? settings.stylePrompt : preset.stylePrompt;
  const routing = resolveDialogueGenderRouting(settings);
  return buildUnifiedDialogueRewriteInstruction({
    presetName: `${preset.name} (${preset.id})`,
    stylePrompt,
    routingSystemRule: routing.systemRule,
    depth,
  });
}

export function buildDialogueCopyrightRewritePrompt(
  chunkText: string,
  settings: ReaderTtsSettings,
  originalWordCount?: number,
  depth: CopyrightRewriteDepth = 'natural',
): string {
  const preset = getTtsVoicePreset(settings.presetId);
  const stylePrompt = settings.stylePrompt?.trim() ? settings.stylePrompt : preset.stylePrompt;
  const routing = resolveDialogueGenderRouting(settings);
  const words = originalWordCount ?? countVietnameseWords(chunkText);
  return buildUnifiedDialogueRewritePrompt({
    text: chunkText,
    presetName: preset.name,
    stylePrompt,
    routingPromptRule: routing.promptRule,
    originalWordCount: words,
    depth,
  });
}

export function buildDialogueCompressRewritePrompt(
  originalText: string,
  expandedSegments: ReaderDialogueSegment[],
  originalWordCount: number,
): string {
  return [
    `Bản JSON phân vai dưới đây có tổng số từ lời thoại vượt ngưỡng so với bản gốc (${originalWordCount} từ).`,
    `Hãy rút gọn các trường "text" sao cho tổng số từ lời thoại <= ${originalWordCount} từ (<= 1.00x bản gốc), giữ nguyên JSON { "segments": [{ "speaker": "Narrator" | "Character 1", "text": "..." }] }, giữ đủ tên riêng, số liệu, ngôi kể và ý chính.`,
    '',
    'Văn bản gốc đối chiếu:',
    '"""',
    originalText,
    '"""',
    '',
    'JSON cần rút gọn:',
    JSON.stringify({ segments: expandedSegments }),
  ].join('\n\n');
}

export type CopyrightRetryFailureReason =
  | 'tts_copyright_blocked'
  | 'rewrite_copyright_blocked'
  | 'rewrite_guardrail_failed'
  | 'post_rewrite_tts_copyright_blocked';

export class CopyrightRetryFailedError extends Error implements TtsClassifiedApiError {
  readonly status = 400;
  readonly quotaKind: TtsQuotaKind = 'NON_RETRYABLE';
  readonly failureKind = 'NON_RETRYABLE';
  readonly copyrightRecitation = true;
  readonly reason: CopyrightRetryFailureReason;
  readonly model?: string;

  constructor(
    message: string,
    reason: CopyrightRetryFailureReason,
    model?: string,
    options?: { cause?: unknown },
  ) {
    super(message);
    if (options?.cause) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
    this.name = 'CopyrightRetryFailedError';
    this.reason = reason;
    this.model = model;
  }
}

function logHttp400(event: string, error: unknown, details: Record<string, unknown>): void {
  const record =
    error && typeof error === 'object'
      ? error as { status?: unknown; response?: unknown }
      : undefined;
  const response =
    record?.response && typeof record.response === 'object'
      ? record.response as { status?: unknown }
      : undefined;
  const rawStatus =
    typeof record?.status === 'number'
      ? record.status
      : typeof response?.status === 'number'
        ? response.status
        : undefined;
  if (rawStatus !== 400 && !isCopyrightRecitationError(error)) return;
  log.tts('tts.api.http400', {
    event,
    status: rawStatus ?? 400,
    message: error instanceof Error ? error.message : String(error),
    ...details,
  });
}

export interface ApiResponse {
  ok: boolean;
  status: number;
  headers?: Record<string, string>;
  data: unknown;
}

export interface ReaderTtsRuntimeDeps {
  coordinator?: TtsApiCoordinator;
  getKeys?: () => string[];
  postApi?: (
    path: string,
    body: Record<string, unknown>,
    apiKey: string,
    signal?: AbortSignal,
  ) => Promise<ApiResponse>;
  compressBlob?: (
    blob: Blob,
    requestId: string,
    model: string,
    signal?: AbortSignal,
  ) => Promise<{ blob: Blob; compressionAttempted: boolean; compressionError?: string }>;
  readCache?: (
    key: string,
    requestId: string,
    model: string,
    signal?: AbortSignal,
    bookId?: string,
  ) => Promise<Blob | null>;
  writeCache?: (
    key: string,
    blob: Blob,
    createdAt?: number,
    compressionMeta?: {
      compressionAttempted?: boolean;
      compressionError?: string;
      isCopyrightRewrite?: boolean;
      rewriteTextLengthRatio?: number;
    },
    bookId?: string,
    cachePurpose?: ReaderAudioCachePurpose,
  ) => Promise<boolean>;
  isNativePlatform?: boolean;
  startNativeStream?: (options: BackgroundReaderTtsStreamOptions) => Promise<BackgroundReaderTtsStreamResult>;
  queueNextNativeStream?: (options: BackgroundReaderTtsQueueStreamOptions) => Promise<BackgroundReaderTtsStreamResult>;
  cancelNativeStream?: (options: { playbackId?: string }) => Promise<void>;
  openWebStream?: (options: OpenWebPcmStreamOptions) => WebPcmStreamHandle;
  openWebMp3Stream?: (options: OpenWebPcmStreamOptions) => WebPcmStreamHandle;
  synthesizeEdge?: (options: {
    ssml: string;
    turns?: EdgeTtsTurnPayload[];
    requestId?: string;
    signal?: AbortSignal;
  }) => Promise<Blob>;
  getConnectionType?: () => string;
}

export interface RewriteGuardrailResult {
  valid: boolean;
  text: string;
  reason?: 'empty_output' | 'excessive_truncation' | 'excessive_expansion';
  originalWordCount: number;
  rewrittenWordCount: number;
  ratio: number;
}

function countVietnameseWords(text: string): number {
  const tokens =
    text
      .trim()
      .match(
        /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[^\s\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g,
      ) || [];
  if (!tokens.length) return 0;
  const wordTokens = tokens.filter((token) => /[\p{L}\p{N}]/u.test(token));
  return wordTokens.length > 0 ? wordTokens.length : tokens.length;
}

function stripAiRewriteBoilerplate(rawOutput: string): string {
  return String(rawOutput || '')
    .trim()
    .replace(/^"""+/g, '')
    .replace(/"""+$/g, '')
    .replace(/"""/g, '')
    .replace(/^(?:dưới đây là|đoạn văn(?: bản)? đã (?:được )?(?:biên tập|viết lại)|bản (?:biên tập|viết lại)|phần biên tập)[^:\n]{0,80}:\s*/i, '')
    .trim();
}

function stripDialogueOverheadForWordCount(text: string): string {
  return String(text || '')
    .replace(/^\s*(?:\[?(?:Narrator|Character\s*[12]|Người dẫn chuyện|Nhân vật(?:\s*[12])?)\]?\s*[:\-–]\s*)+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function autoTrimRewrittenTextToTargetRatio(
  candidateText: string,
  originalWordCount: number,
  targetRatio = COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO,
): string {
  const cleaned = stripAiRewriteBoilerplate(candidateText);
  if (!cleaned || originalWordCount <= 0) return cleaned;
  const targetMaxWords = Math.max(8, Math.floor(originalWordCount * targetRatio));
  const minFloorWords = Math.max(4, Math.ceil(originalWordCount * COPYRIGHT_REWRITE_MIN_WORD_RATIO));
  if (countVietnameseWords(cleaned) <= targetMaxWords) {
    return cleaned;
  }

  // 1. Trim at clean sentence boundaries from the right while staying >= minFloorWords
  const sentences = cleaned
    .split(/(?<=[.!?\u2026]["”’»\)\]]*)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length > 1) {
    const kept: string[] = [];
    for (const sentence of sentences) {
      const candidateJoined = kept.length > 0 ? `${kept.join(' ')} ${sentence}` : sentence;
      if (countVietnameseWords(candidateJoined) <= targetMaxWords) {
        kept.push(sentence);
      } else {
        if (kept.length === 0 || countVietnameseWords(kept.join(' ')) < minFloorWords) {
          kept.push(sentence);
        }
        break;
      }
    }
    const sentenceTrimmed = kept.join(' ').trim();
    if (sentenceTrimmed && countVietnameseWords(sentenceTrimmed) <= targetMaxWords) {
      return sentenceTrimmed;
    }
    // Trim clauses inside the last kept sentence if slightly above targetMaxWords
    const lastIdx = kept.length - 1;
    if (lastIdx >= 0) {
      const prefix = kept.slice(0, lastIdx).join(' ');
      const clauses = kept[lastIdx].split(/(?<=[,;:\u2014–])\s+/).filter(Boolean);
      while (clauses.length > 1) {
        clauses.pop();
        const attemptLast = clauses.join(' ').replace(/[,;:\u2014–]+$/, '').trim() + '.';
        const merged = prefix ? `${prefix} ${attemptLast}` : attemptLast;
        if (countVietnameseWords(merged) <= targetMaxWords) {
          return merged;
        }
      }
    }
  }

  // 2. Fallback word-boundary trim along clause/word boundaries without cutting mid-word
  const tokens = cleaned.match(/\S+/g) || [];
  let wordsSeen = 0;
  let cutTokenCount = tokens.length;
  for (let i = 0; i < tokens.length; i += 1) {
    if (/[\p{L}\p{N}]/u.test(tokens[i])) {
      wordsSeen += 1;
    }
    if (wordsSeen >= targetMaxWords) {
      cutTokenCount = i + 1;
      break;
    }
  }
  const sliced = tokens.slice(0, cutTokenCount).join(' ').replace(/[,;:\u2014–]+$/, '').trim();
  return /[.!?\u2026"”’»\)\]]$/.test(sliced) ? sliced : `${sliced}.`;
}

export function autoTrimDialogueSegmentsToTargetRatio(
  segments: ReaderDialogueSegment[],
  originalWordCount: number,
  targetRatio = COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO,
): ReaderDialogueSegment[] {
  const cleanedSegments = segments
    .map((seg) => ({
      speaker: (seg.speaker === 'Character1' || seg.speaker === 'Character2' ? 'Character1' : 'Narrator') as ReaderDialogueSegment['speaker'],
      text: stripDialogueOverheadForWordCount(seg.text),
    }))
    .filter((seg) => seg.text.length > 0);
  if (!cleanedSegments.length || originalWordCount <= 0) return cleanedSegments;

  const targetMaxWords = Math.max(8, Math.floor(originalWordCount * targetRatio));
  const minFloorWords = Math.max(4, Math.ceil(originalWordCount * COPYRIGHT_REWRITE_MIN_WORD_RATIO));
  const totalWordsNow = () => countVietnameseWords(cleanedSegments.map((s) => s.text).join(' '));
  if (totalWordsNow() <= targetMaxWords) return cleanedSegments;

  const kept: ReaderDialogueSegment[] = [];
  let usedWords = 0;
  for (let i = 0; i < cleanedSegments.length; i += 1) {
    const seg = cleanedSegments[i];
    const segWords = countVietnameseWords(seg.text);
    if (usedWords + segWords <= targetMaxWords) {
      kept.push({ ...seg });
      usedWords += segWords;
      continue;
    }
    const remainingBudget = targetMaxWords - usedWords;
    if (remainingBudget >= 4 || kept.length === 0 || usedWords < minFloorWords) {
      const budgetWords = Math.max(4, remainingBudget);
      const trimmedText = autoTrimRewrittenTextToTargetRatio(
        seg.text,
        budgetWords,
        1.0,
      );
      if (trimmedText) {
        kept.push({ speaker: seg.speaker, text: trimmedText });
      }
    }
    break;
  }
  return kept;
}

export function validateRewrittenChunkText(
  originalText: string,
  rawOutput: string,
  maxRatio = COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO,
): RewriteGuardrailResult {
  const cleaned = stripAiRewriteBoilerplate(rawOutput);
  const originalWordCount = countVietnameseWords(originalText);
  const rewrittenWordCount = countVietnameseWords(cleaned);
  const ratio = originalWordCount > 0 ? rewrittenWordCount / originalWordCount : 1;

  if (!cleaned || rewrittenWordCount === 0) {
    return {
      valid: false,
      text: '',
      reason: 'empty_output',
      originalWordCount,
      rewrittenWordCount: 0,
      ratio: 0,
    };
  }
  if (
    originalWordCount > 0 &&
    rewrittenWordCount < originalWordCount * COPYRIGHT_REWRITE_MIN_WORD_RATIO
  ) {
    return {
      valid: false,
      text: cleaned,
      reason: 'excessive_truncation',
      originalWordCount,
      rewrittenWordCount,
      ratio,
    };
  }
  if (
    originalWordCount > 0 &&
    ratio > maxRatio
  ) {
    return {
      valid: false,
      text: cleaned,
      reason: 'excessive_expansion',
      originalWordCount,
      rewrittenWordCount,
      ratio,
    };
  }
  return {
    valid: true,
    text: cleaned,
    originalWordCount,
    rewrittenWordCount,
    ratio,
  };
}

export interface DialogueRewriteGuardrailResult {
  valid: boolean;
  segments: ReaderDialogueSegment[];
  reason?: 'empty_output' | 'missing_segments' | 'excessive_truncation' | 'excessive_expansion';
  originalWordCount: number;
  rewrittenWordCount: number;
  ratio: number;
  voiceCounts: Record<string, number>;
}

export function validateRewrittenDialogueSegments(
  originalText: string,
  rawSegments: ReaderDialogueSegment[],
  maxRatio = COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO,
): DialogueRewriteGuardrailResult {
  const originalWordCount = countVietnameseWords(originalText);
  const voiceCounts: Record<string, number> = { Narrator: 0, Character1: 0 };

  const validSegments: ReaderDialogueSegment[] = [];
  for (const seg of rawSegments || []) {
    if (seg && typeof seg.text === 'string' && seg.text.trim()) {
      const cleanedText = stripDialogueOverheadForWordCount(seg.text);
      if (!cleanedText) continue;
      const speaker = seg.speaker === 'Character1' || seg.speaker === 'Character2' ? 'Character1' : 'Narrator';
      validSegments.push({ speaker, text: cleanedText });
      voiceCounts[speaker] = (voiceCounts[speaker] || 0) + 1;
    }
  }

  if (validSegments.length === 0) {
    return {
      valid: false,
      segments: [],
      reason: 'missing_segments',
      originalWordCount,
      rewrittenWordCount: 0,
      ratio: 0,
      voiceCounts,
    };
  }

  // Đo số từ thuần phần lời thoại, không tính JSON keys/nhãn vai
  const combinedText = validSegments.map((s) => s.text).join(' ');
  const rewrittenWordCount = countVietnameseWords(combinedText);
  const ratio = originalWordCount > 0 ? rewrittenWordCount / originalWordCount : 1;

  if (rewrittenWordCount === 0) {
    return {
      valid: false,
      segments: validSegments,
      reason: 'empty_output',
      originalWordCount,
      rewrittenWordCount: 0,
      ratio: 0,
      voiceCounts,
    };
  }

  if (
    originalWordCount > 0 &&
    rewrittenWordCount < originalWordCount * COPYRIGHT_REWRITE_MIN_WORD_RATIO
  ) {
    return {
      valid: false,
      segments: validSegments,
      reason: 'excessive_truncation',
      originalWordCount,
      rewrittenWordCount,
      ratio,
      voiceCounts,
    };
  }

  if (
    originalWordCount > 0 &&
    ratio > maxRatio
  ) {
    return {
      valid: false,
      segments: validSegments,
      reason: 'excessive_expansion',
      originalWordCount,
      rewrittenWordCount,
      ratio,
      voiceCounts,
    };
  }

  return {
    valid: true,
    segments: validSegments,
    originalWordCount,
    rewrittenWordCount,
    ratio,
    voiceCounts,
  };
}

function extractRewrittenText(data: unknown): string {
  const response = data as {
    text?: unknown;
    promptFeedback?: { blockReason?: unknown };
    candidates?: Array<{
      finishReason?: unknown;
      content?: { parts?: Array<{ text?: unknown }> };
    }>;
  } | null;

  const blockReason = response?.promptFeedback?.blockReason;
  if (typeof blockReason === 'string' && blockReason.trim()) {
    const upper = blockReason.trim().toUpperCase();
    if (upper === 'RECITATION') {
      throw classifyTtsApiError(400, {
        error: 'Google AI từ chối biên tập vì nội dung trùng khớp tài liệu bản quyền/trích dẫn (RECITATION).',
        failureKind: 'NON_RETRYABLE',
        copyrightRecitation: true,
      });
    }
    throw classifyTtsApiError(422, {
      error: `Nội dung bị chặn khi biên tập (${upper}).`,
      failureKind: 'NON_RETRYABLE',
    });
  }

  const candidate = response?.candidates?.[0];
  const finishReason = candidate?.finishReason;
  if (typeof finishReason === 'string' && finishReason && finishReason !== 'STOP' && finishReason !== 'MAX_TOKENS') {
    const upper = finishReason.trim().toUpperCase();
    if (upper === 'RECITATION') {
      throw classifyTtsApiError(400, {
        error: 'Google AI từ chối biên tập vì nội dung trùng khớp tài liệu bản quyền/trích dẫn (RECITATION).',
        failureKind: 'NON_RETRYABLE',
        copyrightRecitation: true,
      });
    }
    throw classifyTtsApiError(422, {
      error: `Không thể biên tập văn bản (${upper}).`,
      failureKind: 'NON_RETRYABLE',
    });
  }

  if (typeof response?.text === 'string') {
    return response.text;
  }
  const parts = candidate?.content?.parts || [];
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('');
}

interface CachedAudio {
  key: string;
  blob: Blob;
  createdAt: number;
  cachePurpose?: ReaderAudioCachePurpose;
  bookIds?: string[];
  compressionAttempted?: boolean;
  compressionError?: string;
  isCopyrightRewrite?: boolean;
  rewriteTextLengthRatio?: number;
}

const cachedAudioMetadata = new WeakMap<Blob, {
  isCopyrightRewrite?: boolean;
  rewriteTextLengthRatio?: number;
}>();

function getCachedAudioMetadata(blob: Blob): {
  isCopyrightRewrite?: boolean;
  rewriteTextLengthRatio?: number;
} {
  return cachedAudioMetadata.get(blob) || {};
}

export interface ReaderAudioResult {
  blob: Blob;
  model: string;
  cached: boolean;
  isCopyrightRewrite?: boolean;
  rewriteTextLengthRatio?: number;
}

let audioDatabasePromise: Promise<IDBDatabase> | null = null;
let audioStoragePersistencePromise: Promise<void> | null = null;

export function loadReaderTtsSettings(): ReaderTtsSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}') as Partial<ReaderTtsSettings>;
    const readVoice = (voice: unknown, fallback: string) =>
      typeof voice === 'string' && READER_TTS_VOICES.some((option) => option.id === voice)
        ? voice
        : fallback;
    const storedPresetId = typeof stored.presetId === 'string' &&
      TTS_VOICE_PRESETS.some((preset) => preset.id === stored.presetId)
      ? stored.presetId
      : '';
    const voicePreset = getTtsVoicePreset(storedPresetId);
    const singleVoice = readVoice(stored.singleVoice || stored.narratorVoice, DEFAULT_SETTINGS.singleVoice);
    const narratorVoice = readVoice(stored.narratorVoice || stored.singleVoice, DEFAULT_SETTINGS.narratorVoice);
    const character1Voice = readVoice(
      stored.character1Voice || stored.characterVoice,
      voicePreset.characterVoices[0],
    );
    const character2Voice = readVoice(stored.character2Voice, voicePreset.characterVoices[1]);
    const characterVoice = character1Voice;
    const onlineEngine = normalizeTtsEnginePreference(stored.onlineEngine);
    const audioBookEngine = normalizeTtsEnginePreference(stored.audioBookEngine);
    const edgeSingleVoice = isEdgeTtsVoiceId(stored.edgeSingleVoice)
      ? stored.edgeSingleVoice
      : voicePreset.edgeProfile.singleVoice;
    const edgeNarratorVoice = isEdgeTtsVoiceId(stored.edgeNarratorVoice)
      ? stored.edgeNarratorVoice
      : voicePreset.edgeProfile.narratorVoice;
    const edgeCharacter1Voice = isEdgeTtsVoiceId(stored.edgeCharacter1Voice)
      ? stored.edgeCharacter1Voice
      : voicePreset.edgeProfile.characterVoices[0];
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
      onlineEngine,
      audioBookEngine,
      region: 'north',
      presetId: storedPresetId,
      presetManuallySelected: stored.presetManuallySelected === true,
      stylePrompt: typeof stored.stylePrompt === 'string' && stored.stylePrompt.trim()
        ? stored.stylePrompt
        : voicePreset.stylePrompt,
      singleVoice,
      narratorVoice,
      characterVoice,
      character1Voice,
      character2Voice,
      edgeSingleVoice,
      edgeNarratorVoice,
      edgeCharacter1Voice,
      stylePreset: selectedPreset.id,
      style: selectedPreset.style,
      languageCode: 'vi',
      languageOverride:
        stored.languageOverride === 'vi' || stored.languageOverride === 'foreign'
          ? stored.languageOverride
          : 'auto',
      foreignGender: stored.foreignGender === 'male' ? 'male' : 'female',
      autoLightsOut: stored.autoLightsOut !== false,
      ambientBedEnabled: stored.ambientBedEnabled !== false,
      ambientMusicSource: stored.ambientMusicSource === 'local_folder' ? 'local_folder' : 'synth',
      ambientMusicFolderUri:
        typeof stored.ambientMusicFolderUri === 'string' && stored.ambientMusicFolderUri.trim()
          ? stored.ambientMusicFolderUri.trim()
          : undefined,
      ambientMusicFolderName:
        typeof stored.ambientMusicFolderName === 'string' && stored.ambientMusicFolderName.trim()
          ? stored.ambientMusicFolderName.trim()
          : undefined,
      ambientVolumePercent: normalizeAmbientVolumePercent(stored.ambientVolumePercent),
    };
  } catch (error) {
    log.warn('[Reader TTS] Không thể đọc cấu hình giọng đọc:', error);
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveReaderTtsSettings(settings: ReaderTtsSettings): void {
  try {
    const cleanFolderUri =
      typeof settings.ambientMusicFolderUri === 'string' && settings.ambientMusicFolderUri.trim()
        ? settings.ambientMusicFolderUri.trim()
        : undefined;
    const cleanFolderName =
      typeof settings.ambientMusicFolderName === 'string' && settings.ambientMusicFolderName.trim()
        ? settings.ambientMusicFolderName.trim()
        : undefined;
    const savedSettings = {
      mode: settings.mode,
      onlineEngine: settings.onlineEngine || 'auto',
      audioBookEngine: settings.audioBookEngine || 'auto',
      singleVoice: settings.singleVoice,
      narratorVoice: settings.narratorVoice,
      characterVoice: settings.characterVoice,
      character1Voice: settings.character1Voice,
      character2Voice: settings.character2Voice,
      edgeSingleVoice: settings.edgeSingleVoice || DEFAULT_EDGE_SINGLE_VOICE,
      edgeNarratorVoice: settings.edgeNarratorVoice || DEFAULT_EDGE_NARRATOR_VOICE,
      edgeCharacter1Voice: settings.edgeCharacter1Voice || DEFAULT_EDGE_CHARACTER_VOICE,
      stylePreset: settings.stylePreset,
      presetId: settings.presetId,
      presetManuallySelected: settings.presetManuallySelected,
      stylePrompt: settings.stylePrompt,
      region: 'north' as const,
      style: settings.style,
      languageOverride:
        settings.languageOverride === 'vi' || settings.languageOverride === 'foreign'
          ? settings.languageOverride
          : ('auto' as const),
      foreignGender: settings.foreignGender === 'male' ? ('male' as const) : ('female' as const),
      autoLightsOut: settings.autoLightsOut !== false,
      ambientBedEnabled: settings.ambientBedEnabled !== false,
      ambientMusicSource:
        settings.ambientMusicSource === 'local_folder' ? ('local_folder' as const) : ('synth' as const),
      ambientVolumePercent: normalizeAmbientVolumePercent(settings.ambientVolumePercent),
      ...(cleanFolderUri ? { ambientMusicFolderUri: cleanFolderUri } : {}),
      ...(cleanFolderName ? { ambientMusicFolderName: cleanFolderName } : {}),
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(savedSettings));
  } catch (error) {
    log.error('[Reader TTS] Không thể lưu cấu hình giọng đọc:', error);
    throw new Error('Không thể lưu cấu hình AI đọc sách trên thiết bị.');
  }
}

const MAX_DIALOGUE_SEGMENT_CACHE_ENTRIES = 24;
const dialogueSegmentCache = new Map<string, ReaderDialogueSegment[]>();

function buildDialogueSegmentCacheKey(text: string, settings: ReaderTtsSettings): string {
  const routing = resolveDialogueGenderRouting(settings);
  const stylePrompt = settings.stylePrompt?.trim()
    ? settings.stylePrompt.trim()
    : getTtsVoicePreset(settings.presetId).stylePrompt;
  const sig = JSON.stringify({
    presetId: settings.presetId,
    narrator: routing.narratorVoice,
    char1: routing.character1Voice,
    styleHash: computeChunkTextHash(stylePrompt),
    textHash: computeChunkTextHash(text),
    textLen: text.length,
  });
  return sig;
}

function setDialogueSegmentCacheEntry(key: string, segments: ReaderDialogueSegment[]): void {
  if (dialogueSegmentCache.has(key)) {
    dialogueSegmentCache.delete(key);
  }
  dialogueSegmentCache.set(key, segments);
  while (dialogueSegmentCache.size > MAX_DIALOGUE_SEGMENT_CACHE_ENTRIES) {
    const oldestKey = dialogueSegmentCache.keys().next().value;
    if (oldestKey === undefined) break;
    dialogueSegmentCache.delete(oldestKey);
  }
}

export async function prefetchReaderDialogueSegments(
  rawText: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  chunkIndex?: number,
  speechOptions?: SpeechNormalizeOptions,
  deps?: ReaderTtsRuntimeDeps,
): Promise<boolean> {
  if (settings.mode !== 'dialogue' || signal?.aborted) return false;
  const normalized = normalizeForSpeech(rawText, speechOptions ?? { stripChapterHeaders: true });
  if (!hasSpeakableCharacters(normalized)) return false;
  const cacheKey = buildDialogueSegmentCacheKey(normalized, settings);
  if (dialogueSegmentCache.has(cacheKey)) return true;
  await segmentReaderDialogue(
    normalized,
    settings,
    signal,
    createRequestId(),
    'prefetch',
    chunkIndex,
    deps,
  );
  return dialogueSegmentCache.has(cacheKey);
}

export async function segmentReaderDialogue(
  text: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  parentRequestId?: string,
  priority: GeminiRequestPriority = 'playback',
  chunkIndex?: number,
  deps?: ReaderTtsRuntimeDeps,
): Promise<ReaderDialogueSegment[]> {
  const cacheKey = buildDialogueSegmentCacheKey(text, settings);
  const cached = dialogueSegmentCache.get(cacheKey);
  if (cached && cached.length > 0) {
    // Touch LRU entry
    dialogueSegmentCache.delete(cacheKey);
    dialogueSegmentCache.set(cacheKey, cached);
    log.tts('dialogue.segment.cache-hit', {
      requestId: parentRequestId || createRequestId(),
      chunkIndex,
      segmentCount: cached.length,
    });
    return cached.map((seg) => ({ ...seg }));
  }

  const coordinator = deps?.coordinator || ttsCoordinator;
  const resolveKeys = deps?.getKeys || getEffectiveGeminiKeys;
  const postApi = deps?.postApi || postReaderApi;
  const keys = resolveKeys();
  if (!keys.length) {
    log.tts('dialogue.segment.failure', { reason: 'no-api-keys', model: DIALOGUE_MODEL });
    throw new Error('Chưa cấu hình Gemini API Key.');
  }
  const startedAt = Date.now();
  const requestId = parentRequestId || createRequestId();
  const systemInstruction = buildReaderDialogueSystemInstruction(settings);
  const stylePrompt = settings.stylePrompt?.trim()
    ? settings.stylePrompt
    : getTtsVoicePreset(settings.presetId).stylePrompt;
  log.tts('dialogue.segment.start', {
    requestId,
    model: DIALOGUE_MODEL,
    chunkIndex,
    textCharacters: text.length,
    stylePromptCharacters: stylePrompt.length,
    totalKeys: keys.length,
  });
  const routing = resolveDialogueGenderRouting(settings);
  const prompt = [
    'Chia đoạn văn sau thành các lượt dẫn chuyện và lời thoại.',
    'Trả về JSON object có thuộc tính segments, mỗi phần gồm speaker ("Narrator" hoặc "Character 1") và text.',
    routing.promptRule,
    'Giữ nguyên nội dung, thứ tự và ngôn ngữ. Chỉ gán Character 1 cho câu thoại có dấu hiệu lời nói.',
    'Không thêm lời dẫn, không bỏ sót văn bản.',
    `Định hướng văn phong đầy đủ của preset:\n${stylePrompt}`,
    text,
  ].join('\n\n');

  try {
    const { result } = await coordinator.executeAcrossModels({
      keys: resolveKeys,
      models: [DIALOGUE_MODEL],
      estimatedTokens: estimateTokens(prompt, systemInstruction),
      signal,
      requestId,
      priority,
      execute: async (key, model, attempt) => {
        const keyHash = fingerprintKey(key);
        log.tts('dialogue.segment.attempt', {
          requestId,
          attempt,
          keyHash,
        });
        try {
          const response = await postApi('/api/gemini/tts/segment', {
            model,
            prompt,
            systemInstruction,
            text,
            generationConfig: { responseMimeType: 'application/json' },
          }, key, signal);
          const segments = extractDialogueSegments(response.data);
          if (!segments.length) throw new Error('Gemini không trả về các lượt thoại.');
          setDialogueSegmentCacheEntry(cacheKey, segments);
          log.tts('dialogue.segment.success', {
            requestId,
            keyHash,
            segmentCount: segments.length,
            durationMs: Date.now() - startedAt,
          });
          return segments;
        } catch (error) {
          logHttp400('dialogue.segment', error, {
            requestId,
            model,
            chunkIndex,
            attempt,
            keyHash,
          });
          if (!signal?.aborted) {
            if (isCopyrightRecitationError(error)) {
              log.tts('tts.copyright_blocked', {
                isCopyrightRetry: true,
                requestId,
                model: DIALOGUE_MODEL,
                chunkIndex,
                keyId: keyHash,
                keyHash,
                elapsedMs: Date.now() - startedAt,
                retryAttempted: false,
              });
            }
            log.tts('dialogue.segment.failure', {
              requestId,
              chunkIndex,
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

export async function rewriteChunkForTtsCopyrightRetry(
  chunkText: string,
  signal?: AbortSignal,
  options: {
    requestId?: string;
    chunkIndex?: number;
    priority?: GeminiRequestPriority;
    languageCode?: BookLanguageCode;
    depth?: CopyrightRewriteDepth;
    deps?: ReaderTtsRuntimeDeps;
  } = {},
): Promise<string> {
  const cleanSource = String(chunkText || '').trim();
  if (!cleanSource) {
    throw new CopyrightRetryFailedError(
      'Đoạn văn bản trống, không thể biên tập lại để đọc.',
      'rewrite_guardrail_failed',
      DIALOGUE_MODEL,
    );
  }
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

  const coordinator = options.deps?.coordinator || ttsCoordinator;
  const resolveKeys = options.deps?.getKeys || getEffectiveGeminiKeys;
  const postApi = options.deps?.postApi || postReaderApi;
  const keys = resolveKeys();
  if (!keys.length) {
    throw new Error('Chưa cấu hình Gemini API Key.');
  }

  const startedAt = Date.now();
  const requestId = options.requestId || createRequestId();
  const priority = options.priority || 'playback';
  const languageCode = options.languageCode;
  const depth = options.depth ?? 'natural';
  const temperature = getUnifiedParaphraseTemperature(depth);
  const systemInstruction = getCopyrightRewriteSystemInstruction(languageCode, depth);
  const originalWordCount = countVietnameseWords(cleanSource);
  const prompt = buildCopyrightRewritePrompt(cleanSource, originalWordCount, languageCode, depth);
  const estimatedTokens = estimateTokens(prompt, systemInstruction);
  const maxOutputTokens = computeRewriteMaxOutputTokens(originalWordCount, 'single');
  let selectedKeyHash = '';

  log.tts('tts.copyright_rewrite.start', {
    isCopyrightRetry: true,
    requestId,
    model: DIALOGUE_MODEL,
    chunkIndex: options.chunkIndex,
    textCharacters: cleanSource.length,
    originalWordCount,
    maxOutputTokens,
    temperature,
    rewriteDepth: depth,
    totalKeys: keys.length,
  });

  try {
    const { result: rawRewritten } = await coordinator.executeAcrossModels({
      keys: resolveKeys,
      models: [DIALOGUE_MODEL],
      estimatedTokens,
      signal,
      requestId: depth === 'deep' ? `${requestId}:deep` : requestId,
      priority,
      execute: async (key, model) => {
        const keyHash = fingerprintKey(key);
        selectedKeyHash = keyHash;
        const response = await postApi(
          '/api/gemini/generate',
          {
            model,
            contents: prompt,
            config: {
              systemInstruction,
              temperature,
              maxOutputTokens,
            },
          },
          key,
          signal,
        );
        return extractRewrittenText(response.data);
      },
    });

    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

    let guardrail = validateRewrittenChunkText(
      cleanSource,
      rawRewritten,
      COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO,
    );
    if (!guardrail.valid && guardrail.reason === 'excessive_expansion') {
      const bloatedCandidate = guardrail.text;
      const beforeWords = guardrail.rewrittenWordCount;
      const beforeRatio = guardrail.ratio;
      log.tts('tts.copyright_rewrite.guardrail_failed', {
        isCopyrightRetry: true,
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyId: selectedKeyHash || undefined,
        keyHash: selectedKeyHash || undefined,
        elapsedMs: Date.now() - startedAt,
        reason: guardrail.reason,
        originalWordCount: guardrail.originalWordCount,
        rewrittenWordCount: beforeWords,
        ratio: Number(beforeRatio.toFixed(3)),
        recoveryPhase: 'compress-rewrite',
      });

      // Lớp 1: Chạy 1 lần compress-rewrite (mục tiêu <= 1.0x bản gốc); giữ nguyên cleanSource để đối chiếu
      let candidateForTrim = bloatedCandidate;
      try {
        const compressPrompt = buildCompressRewritePrompt(cleanSource, bloatedCandidate, originalWordCount, languageCode);
        const compressTokens = estimateTokens(compressPrompt, systemInstruction);
        const compressMaxOut = computeRewriteMaxOutputTokens(originalWordCount, 'compress');
        const { result: compressedRaw } = await coordinator.executeAcrossModels({
          keys: resolveKeys,
          models: [DIALOGUE_MODEL],
          estimatedTokens: compressTokens,
          signal,
          requestId: `${requestId}:compress`,
          priority,
          execute: async (key, model) => {
            selectedKeyHash = fingerprintKey(key);
            const response = await postApi(
              '/api/gemini/generate',
              {
                model,
                contents: compressPrompt,
                config: {
                  systemInstruction,
                  temperature: 0.25,
                  maxOutputTokens: compressMaxOut,
                },
              },
              key,
              signal,
            );
            return extractRewrittenText(response.data);
          },
        });
        if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        const compressedGuardrail = validateRewrittenChunkText(
          cleanSource,
          compressedRaw,
          COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO,
        );
        log.tts('tts.copyright_rewrite.compress_rewrite', {
          isCopyrightRetry: true,
          requestId,
          model: DIALOGUE_MODEL,
          chunkIndex: options.chunkIndex,
          originalWordCount,
          beforeWordCount: beforeWords,
          beforeRatio: Number(beforeRatio.toFixed(3)),
          rewrittenWordCount: compressedGuardrail.rewrittenWordCount,
          ratio: Number(compressedGuardrail.ratio.toFixed(3)),
          valid: compressedGuardrail.valid,
        });
        if (compressedGuardrail.valid) {
          guardrail = compressedGuardrail;
        } else if (
          compressedGuardrail.rewrittenWordCount >=
          Math.ceil(originalWordCount * COPYRIGHT_REWRITE_MIN_WORD_RATIO)
        ) {
          candidateForTrim = compressedGuardrail.text;
          guardrail = compressedGuardrail;
        }
      } catch (compressError) {
        if (signal?.aborted || (compressError as Error)?.name === 'AbortError') throw compressError;
        if (isCopyrightRecitationError(compressError)) throw compressError;
      }

      // Lớp 2: Nếu vẫn vượt ngưỡng -> Auto-trim theo ranh giới câu/vế về <= 1.15x
      if (!guardrail.valid && guardrail.reason === 'excessive_expansion') {
        const preTrimWords = countVietnameseWords(candidateForTrim);
        const preTrimRatio = originalWordCount > 0 ? preTrimWords / originalWordCount : 1;
        const trimmedText = autoTrimRewrittenTextToTargetRatio(
          candidateForTrim,
          originalWordCount,
          COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO,
        );
        const trimmedGuardrail = validateRewrittenChunkText(
          cleanSource,
          trimmedText,
          COPYRIGHT_REWRITE_SINGLE_MAX_WORD_RATIO,
        );
        log.tts('tts.copyright_rewrite.auto_trim', {
          isCopyrightRetry: true,
          requestId,
          model: DIALOGUE_MODEL,
          chunkIndex: options.chunkIndex,
          originalWordCount,
          beforeWordCount: preTrimWords,
          beforeRatio: Number(preTrimRatio.toFixed(3)),
          rewrittenWordCount: trimmedGuardrail.rewrittenWordCount,
          ratio: Number(trimmedGuardrail.ratio.toFixed(3)),
          valid: trimmedGuardrail.valid,
        });
        guardrail = trimmedGuardrail;
      }
    }

    if (!guardrail.valid) {
      log.tts('tts.copyright_rewrite.guardrail_failed', {
        isCopyrightRetry: true,
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyId: selectedKeyHash || undefined,
        keyHash: selectedKeyHash || undefined,
        elapsedMs: Date.now() - startedAt,
        reason: guardrail.reason,
        originalWordCount: guardrail.originalWordCount,
        rewrittenWordCount: guardrail.rewrittenWordCount,
        ratio: Number(guardrail.ratio.toFixed(3)),
      });
      throw new CopyrightRetryFailedError(
        'Văn bản biên tập lại không đạt kiểm tra chất lượng cho TTS.',
        'rewrite_guardrail_failed',
        DIALOGUE_MODEL,
      );
    }

    log.tts('tts.copyright_rewrite.success', {
      isCopyrightRetry: true,
      requestId,
      model: DIALOGUE_MODEL,
      chunkIndex: options.chunkIndex,
      keyId: selectedKeyHash || undefined,
      keyHash: selectedKeyHash || undefined,
      elapsedMs: Date.now() - startedAt,
      originalWordCount: guardrail.originalWordCount,
      rewrittenWordCount: guardrail.rewrittenWordCount,
      ratio: Number(guardrail.ratio.toFixed(3)),
    });
    return guardrail.text;
  } catch (error) {
    if (signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
    if (error instanceof CopyrightRetryFailedError) throw error;
    if (isCopyrightRecitationError(error)) {
      logHttp400('copyright.rewrite', error, {
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyHash: selectedKeyHash || undefined,
      });
      log.tts('tts.copyright_rewrite.blocked', {
        isCopyrightRetry: true,
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyId: selectedKeyHash || undefined,
        keyHash: selectedKeyHash || undefined,
        elapsedMs: Date.now() - startedAt,
        status: (error as { status?: number }).status ?? 400,
      });
      throw new CopyrightRetryFailedError(
        error.message || 'Gemini 3.5 Flash Lite đã từ chối biên tập đoạn văn bản do bản quyền/trích dẫn.',
        'rewrite_copyright_blocked',
        DIALOGUE_MODEL,
        { cause: error },
      );
    }
    throw asReaderError(error, 'Không thể biên tập lại văn bản bằng Gemini.');
  }
}

export async function rewriteAndSegmentDialogueForTtsCopyrightRetry(
  chunkText: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  options: {
    requestId?: string;
    chunkIndex?: number;
    priority?: GeminiRequestPriority;
    depth?: CopyrightRewriteDepth;
    deps?: ReaderTtsRuntimeDeps;
  } = {},
): Promise<ReaderDialogueSegment[]> {
  const cleanSource = String(chunkText || '').trim();
  if (!cleanSource) {
    throw new CopyrightRetryFailedError(
      'Đoạn văn bản trống, không thể biên tập lại để phân vai đọc.',
      'rewrite_guardrail_failed',
      DIALOGUE_MODEL,
    );
  }
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

  const coordinator = options.deps?.coordinator || ttsCoordinator;
  const resolveKeys = options.deps?.getKeys || getEffectiveGeminiKeys;
  const postApi = options.deps?.postApi || postReaderApi;
  const keys = resolveKeys();
  if (!keys.length) {
    throw new Error('Chưa cấu hình Gemini API Key.');
  }

  const startedAt = Date.now();
  const requestId = options.requestId || createRequestId();
  const priority = options.priority || 'playback';
  const depth = options.depth ?? 'natural';
  const temperature = getUnifiedParaphraseTemperature(depth);
  const originalWordCount = countVietnameseWords(cleanSource);
  const systemInstruction = buildDialogueCopyrightRewriteSystemInstruction(settings, depth);
  const prompt = buildDialogueCopyrightRewritePrompt(cleanSource, settings, originalWordCount, depth);
  const stylePrompt = settings.stylePrompt?.trim()
    ? settings.stylePrompt
    : getTtsVoicePreset(settings.presetId).stylePrompt;
  const estimatedTokens = estimateTokens(prompt, systemInstruction);
  const maxOutputTokens = computeRewriteMaxOutputTokens(originalWordCount, 'dialogue');
  let selectedKeyHash = '';

  log.tts('tts.copyright_rewrite_dialogue.start', {
    isCopyrightRetry: true,
    requestId,
    model: DIALOGUE_MODEL,
    chunkIndex: options.chunkIndex,
    textCharacters: cleanSource.length,
    originalWordCount,
    maxOutputTokens,
    temperature,
    rewriteDepth: depth,
    stylePromptCharacters: stylePrompt.length,
    narratorVoice: settings.narratorVoice,
    character1Voice: settings.character1Voice,
    totalKeys: keys.length,
  });

  try {
    const { result: rawSegments } = await coordinator.executeAcrossModels({
      keys: resolveKeys,
      models: [DIALOGUE_MODEL],
      estimatedTokens,
      signal,
      requestId: depth === 'deep' ? `${requestId}:deep` : requestId,
      priority,
      execute: async (key, model) => {
        const keyHash = fingerprintKey(key);
        selectedKeyHash = keyHash;
        const response = await postApi(
          '/api/gemini/generate',
          {
            model,
            contents: prompt,
            config: {
              systemInstruction,
              temperature,
              maxOutputTokens,
              responseMimeType: 'application/json',
            },
          },
          key,
          signal,
        );
        const segments = extractDialogueSegments(response.data);
        return segments;
      },
    });

    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

    let guardrail = validateRewrittenDialogueSegments(
      cleanSource,
      rawSegments,
      COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO,
    );
    if (!guardrail.valid && guardrail.reason === 'excessive_expansion') {
      const bloatedSegments = guardrail.segments;
      const beforeWords = guardrail.rewrittenWordCount;
      const beforeRatio = guardrail.ratio;
      log.tts('tts.copyright_rewrite_dialogue.guardrail_failed', {
        isCopyrightRetry: true,
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyId: selectedKeyHash || undefined,
        keyHash: selectedKeyHash || undefined,
        elapsedMs: Date.now() - startedAt,
        reason: guardrail.reason,
        segmentCount: bloatedSegments.length,
        originalWordCount: guardrail.originalWordCount,
        rewrittenWordCount: beforeWords,
        ratio: Number(beforeRatio.toFixed(3)),
        recoveryPhase: 'compress-rewrite',
      });

      // Lớp 1: Chạy 1 lần compress-rewrite cho dialogue
      let candidateSegmentsForTrim = bloatedSegments;
      try {
        const compressPrompt = buildDialogueCompressRewritePrompt(
          cleanSource,
          bloatedSegments,
          originalWordCount,
        );
        const compressTokens = estimateTokens(compressPrompt, systemInstruction);
        const { result: compressedSegments } = await coordinator.executeAcrossModels({
          keys: resolveKeys,
          models: [DIALOGUE_MODEL],
          estimatedTokens: compressTokens,
          signal,
          requestId: `${requestId}:compress`,
          priority,
          execute: async (key, model) => {
            selectedKeyHash = fingerprintKey(key);
            const response = await postApi(
              '/api/gemini/generate',
              {
                model,
                contents: compressPrompt,
                config: {
                  systemInstruction,
                  temperature: 0.25,
                  maxOutputTokens,
                  responseMimeType: 'application/json',
                },
              },
              key,
              signal,
            );
            return extractDialogueSegments(response.data);
          },
        });
        if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        const compressedGuardrail = validateRewrittenDialogueSegments(
          cleanSource,
          compressedSegments,
          COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO,
        );
        log.tts('tts.copyright_rewrite_dialogue.compress_rewrite', {
          isCopyrightRetry: true,
          requestId,
          model: DIALOGUE_MODEL,
          chunkIndex: options.chunkIndex,
          originalWordCount,
          beforeWordCount: beforeWords,
          beforeRatio: Number(beforeRatio.toFixed(3)),
          rewrittenWordCount: compressedGuardrail.rewrittenWordCount,
          ratio: Number(compressedGuardrail.ratio.toFixed(3)),
          valid: compressedGuardrail.valid,
        });
        if (compressedGuardrail.valid) {
          guardrail = compressedGuardrail;
        } else if (
          compressedGuardrail.segments.length > 0 &&
          compressedGuardrail.rewrittenWordCount >=
            Math.ceil(originalWordCount * COPYRIGHT_REWRITE_MIN_WORD_RATIO)
        ) {
          candidateSegmentsForTrim = compressedGuardrail.segments;
          guardrail = compressedGuardrail;
        }
      } catch (compressError) {
        if (signal?.aborted || (compressError as Error)?.name === 'AbortError') throw compressError;
        if (isCopyrightRecitationError(compressError)) throw compressError;
      }

      // Lớp 2: Auto-trim theo ranh giới câu/vế
      if (!guardrail.valid && guardrail.reason === 'excessive_expansion') {
        const preTrimWords = countVietnameseWords(candidateSegmentsForTrim.map((s) => s.text).join(' '));
        const preTrimRatio = originalWordCount > 0 ? preTrimWords / originalWordCount : 1;
        const trimmedSegments = autoTrimDialogueSegmentsToTargetRatio(
          candidateSegmentsForTrim,
          originalWordCount,
          COPYRIGHT_REWRITE_AUTO_TRIM_TARGET_RATIO,
        );
        const trimmedGuardrail = validateRewrittenDialogueSegments(
          cleanSource,
          trimmedSegments,
          COPYRIGHT_REWRITE_DIALOGUE_MAX_WORD_RATIO,
        );
        log.tts('tts.copyright_rewrite_dialogue.auto_trim', {
          isCopyrightRetry: true,
          requestId,
          model: DIALOGUE_MODEL,
          chunkIndex: options.chunkIndex,
          originalWordCount,
          beforeWordCount: preTrimWords,
          beforeRatio: Number(preTrimRatio.toFixed(3)),
          rewrittenWordCount: trimmedGuardrail.rewrittenWordCount,
          ratio: Number(trimmedGuardrail.ratio.toFixed(3)),
          valid: trimmedGuardrail.valid,
        });
        guardrail = trimmedGuardrail;
      }
    }

    if (!guardrail.valid) {
      log.tts('tts.copyright_rewrite_dialogue.guardrail_failed', {
        isCopyrightRetry: true,
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyId: selectedKeyHash || undefined,
        keyHash: selectedKeyHash || undefined,
        elapsedMs: Date.now() - startedAt,
        reason: guardrail.reason,
        segmentCount: guardrail.segments.length,
        originalWordCount: guardrail.originalWordCount,
        rewrittenWordCount: guardrail.rewrittenWordCount,
        ratio: Number(guardrail.ratio.toFixed(3)),
      });
      throw new CopyrightRetryFailedError(
        'Phân vai và biên tập lại không đạt kiểm tra chất lượng cho TTS.',
        'rewrite_guardrail_failed',
        DIALOGUE_MODEL,
      );
    }

    log.tts('tts.copyright_rewrite_dialogue.success', {
      isCopyrightRetry: true,
      requestId,
      model: DIALOGUE_MODEL,
      chunkIndex: options.chunkIndex,
      keyId: selectedKeyHash || undefined,
      keyHash: selectedKeyHash || undefined,
      elapsedMs: Date.now() - startedAt,
      segmentCount: guardrail.segments.length,
      voiceCounts: guardrail.voiceCounts,
      originalWordCount: guardrail.originalWordCount,
      rewrittenWordCount: guardrail.rewrittenWordCount,
      ratio: Number(guardrail.ratio.toFixed(3)),
    });

    return guardrail.segments;
  } catch (error) {
    if (signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
    if (error instanceof CopyrightRetryFailedError) throw error;
    if (isCopyrightRecitationError(error)) {
      logHttp400('copyright.rewrite_dialogue', error, {
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyHash: selectedKeyHash || undefined,
      });
      log.tts('tts.copyright_rewrite_dialogue.blocked', {
        isCopyrightRetry: true,
        requestId,
        model: DIALOGUE_MODEL,
        chunkIndex: options.chunkIndex,
        keyId: selectedKeyHash || undefined,
        keyHash: selectedKeyHash || undefined,
        elapsedMs: Date.now() - startedAt,
        status: (error as { status?: number }).status ?? 400,
      });
      throw new CopyrightRetryFailedError(
        error.message || 'Gemini 3.5 Flash Lite đã từ chối biên tập và phân vai do bản quyền/trích dẫn.',
        'rewrite_copyright_blocked',
        DIALOGUE_MODEL,
        { cause: error },
      );
    }
    throw asReaderError(error, 'Không thể biên tập và phân vai hội thoại bằng Gemini.');
  }
}

async function rewriteChunkWithDepthEscalation(
  chunkText: string,
  signal: AbortSignal | undefined,
  options: {
    requestId?: string;
    chunkIndex?: number;
    priority?: GeminiRequestPriority;
    languageCode?: BookLanguageCode;
    deps?: ReaderTtsRuntimeDeps;
  } = {},
): Promise<string> {
  try {
    return await rewriteChunkForTtsCopyrightRetry(chunkText, signal, {
      ...options,
      depth: 'natural',
    });
  } catch (error) {
    if (
      signal?.aborted ||
      !(error instanceof CopyrightRetryFailedError) ||
      error.reason !== 'rewrite_copyright_blocked'
    ) {
      throw error;
    }
    return rewriteChunkForTtsCopyrightRetry(chunkText, signal, {
      ...options,
      depth: 'deep',
    });
  }
}

async function rewriteAndSegmentDialogueWithDepthEscalation(
  chunkText: string,
  settings: ReaderTtsSettings,
  signal: AbortSignal | undefined,
  options: {
    requestId?: string;
    chunkIndex?: number;
    priority?: GeminiRequestPriority;
    deps?: ReaderTtsRuntimeDeps;
  } = {},
): Promise<ReaderDialogueSegment[]> {
  try {
    return await rewriteAndSegmentDialogueForTtsCopyrightRetry(chunkText, settings, signal, {
      ...options,
      depth: 'natural',
    });
  } catch (error) {
    if (
      signal?.aborted ||
      !(error instanceof CopyrightRetryFailedError) ||
      error.reason !== 'rewrite_copyright_blocked'
    ) {
      throw error;
    }
    return rewriteAndSegmentDialogueForTtsCopyrightRetry(chunkText, settings, signal, {
      ...options,
      depth: 'deep',
    });
  }
}

export interface GenerateReaderTtsAudioOptions {
  engine?: TtsEnginePreference | ResolvedTtsEngine;
  allowEdgeFallback?: boolean;
  priority?: GeminiRequestPriority;
  bookId?: string;
  unitId?: string;
  entryId?: string;
  onModelSelected?: (model: string) => void;
  awaitCacheWrite?: boolean;
  requireCacheWrite?: boolean;
  cachePurpose?: ReaderAudioCachePurpose;
  chunkIndex?: number;
  getChunkIndex?: () => number;
  getTotalChunks?: () => number;
  parentChunkIndex?: number;
  splitDepth?: number;
  subIndex?: number;
  rewriteVersion?: number;
  textHash?: string;
  forceRewriteOnStart?: boolean;
  manageCopyrightPolicy?: boolean;
  skipWholeChunkRewriteOn400?: boolean;
  enableCopyrightSplitFallback?: boolean;
  maxSplitDepth?: number;
  skipCompression?: boolean;
  speechOptions?: SpeechNormalizeOptions;
  preferredModels?: string[];
  deps?: ReaderTtsRuntimeDeps;
}

export async function synthesizeEdgeTtsAudio(
  text: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  options: {
    requestId?: string;
    segments?: ReaderDialogueSegment[];
    deps?: ReaderTtsRuntimeDeps;
  } = {},
): Promise<Blob> {
  const plan = buildEdgeTtsSynthesisPlan({
    text,
    segments: options.segments,
    mode: settings.mode,
    presetId: settings.presetId,
    edgeSingleVoice: settings.edgeSingleVoice,
    edgeNarratorVoice: settings.edgeNarratorVoice,
    edgeCharacter1Voice: settings.edgeCharacter1Voice,
    languageCode: settings.languageCode,
    foreignGender: settings.foreignGender,
  });

  const requestId = options.requestId || createRequestId();
  if (options.deps?.synthesizeEdge) {
    return options.deps.synthesizeEdge({
      ssml: plan.ssml,
      turns: plan.turns,
      requestId,
      signal,
    });
  }

  if (options.deps?.postApi) {
    const res = await options.deps.postApi(
      '/api/tts/edge',
      {
        ssml: plan.ssml,
        turns: plan.turns,
      },
      '',
      signal,
    );
    const data = res?.data as { audioData?: string; audioMimeType?: string } | undefined;
    if (!data?.audioData) {
      throw new Error('Edge TTS không trả về dữ liệu âm thanh.');
    }
    return base64ToBlob(data.audioData, data.audioMimeType || EDGE_TTS_MIME_TYPE);
  }

  const isNative = options.deps?.isNativePlatform ?? Capacitor.isNativePlatform();
  if (isNative) {
    const res = await EbookFolderPicker.synthesizeEdgeTts({
      requestId,
      ssml: plan.ssml,
      turns: plan.turns,
    });
    if (!res || !res.base64) {
      throw new Error('Edge TTS native không trả về dữ liệu âm thanh.');
    }
    return base64ToBlob(res.base64, res.mimeType || EDGE_TTS_MIME_TYPE);
  }

  beginNetworkTransfer();
  recordNetworkActivity();
  try {
    const rawApiBase = getGeminiApiBaseUrl();
    const apiBase = rawApiBase || (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost:3000');
    const response = await fetch(`${apiBase}/api/tts/edge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ssml: plan.ssml,
        turns: plan.turns,
      }),
      signal,
    });
    if (response.status > 0) recordNetworkActivity();
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error || `Lỗi kết nối Edge TTS (${response.status})`);
    }
    const data = await response.json();
    if (!data?.audioData) {
      throw new Error('Edge TTS không trả về dữ liệu âm thanh.');
    }
    return base64ToBlob(data.audioData, data.audioMimeType || EDGE_TTS_MIME_TYPE);
  } finally {
    endNetworkTransfer();
  }
}

export async function generateReaderTtsAudio(
  rawText: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  options: GenerateReaderTtsAudioOptions = {},
): Promise<ReaderAudioResult> {
  const priority = options.priority || 'playback';
  const text = normalizeForSpeech(rawText, options.speechOptions ?? { stripChapterHeaders: true });
  const textHash = options.textHash || computeChunkTextHash(text);
  const requestId = createRequestId();
  const resolveLiveChunkIndex = () => options.getChunkIndex?.() ?? options.chunkIndex;
  const resolveTotalChunks = () => options.getTotalChunks?.();
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  if (!hasSpeakableCharacters(text)) {
    log.tts('audio.request.skipped', {
      requestId,
      reason: 'no-speakable-characters',
      textCharacters: text.length,
      ...(options.entryId ? { entryId: options.entryId } : {}),
      ...(resolveLiveChunkIndex() !== undefined ? { chunkIndex: resolveLiveChunkIndex() } : {}),
    });
    throw new Error('Không có nội dung chứa chữ hoặc số để đọc.');
  }

  const connectionType = options.deps?.getConnectionType
    ? options.deps.getConnectionType()
    : (await getNetworkStatus()).connectionType;
  const requestedEngine = options.engine ?? settings.onlineEngine ?? 'auto';
  const effectiveEngine = resolveTtsEngineForNetwork(requestedEngine, connectionType);
  const allowEdgeFallback = options.allowEdgeFallback !== false;

  const isForeignRequest = Boolean(settings.languageCode && settings.languageCode !== 'vi');
  const loggedNarratorVoice = effectiveEngine === 'edge'
    ? (isForeignRequest
        ? getForeignEdgeVoice(settings.languageCode, settings.foreignGender)
        : (settings.mode === 'single'
            ? (settings.edgeSingleVoice || DEFAULT_TTS_VOICE_PRESET.edgeProfile.singleVoice)
            : (settings.edgeNarratorVoice || DEFAULT_TTS_VOICE_PRESET.edgeProfile.narratorVoice)))
    : (settings.mode === 'single' ? settings.singleVoice : settings.narratorVoice);
  const loggedCharacterVoices = settings.mode === 'dialogue'
    ? (effectiveEngine === 'edge'
        ? (isForeignRequest ? undefined : [settings.edgeCharacter1Voice || DEFAULT_TTS_VOICE_PRESET.edgeProfile.characterVoices[0]])
        : [settings.character1Voice, settings.character2Voice].filter(Boolean))
    : undefined;

  log.tts('audio.request.start', {
    requestId,
    engine: effectiveEngine,
    textCharacters: text.length,
    mode: settings.mode,
    narratorVoice: loggedNarratorVoice,
    ...(loggedCharacterVoices ? { characterVoices: loggedCharacterVoices } : {}),
    ...(options.entryId ? { entryId: options.entryId } : {}),
    ...(options.unitId ? { unitId: options.unitId } : {}),
    ...(resolveLiveChunkIndex() !== undefined ? { chunkIndex: resolveLiveChunkIndex() } : {}),
    ...(options.parentChunkIndex !== undefined ? { parentChunkIndex: options.parentChunkIndex } : {}),
    ...(resolveTotalChunks() !== undefined ? { totalChunks: resolveTotalChunks() } : {}),
    ...(options.splitDepth ? { splitDepth: options.splitDepth, subIndex: options.subIndex } : {}),
  });

  const cacheIdentity: ReaderTtsCacheIdentityScope = {
    bookId: options.bookId,
    unitId: options.unitId,
    chunkIndex: options.chunkIndex,
    parentChunkIndex: options.parentChunkIndex,
    splitDepth: options.splitDepth,
    subIndex: options.subIndex,
    rewriteVersion: options.rewriteVersion,
    textHash,
    cachePurpose: options.cachePurpose,
    ...(settings.languageCode && settings.languageCode !== 'vi'
      ? { languageCode: settings.languageCode }
      : {}),
  };

  if (effectiveEngine === 'edge') {
    const edgeModel = EDGE_TTS_MODEL_ID;
    const cacheScopeWithModel: ReaderTtsCacheIdentityScope = {
      ...cacheIdentity,
      model: edgeModel,
    };
    const edgeCacheKey = await createReaderTtsAudioCacheKey(
      text,
      settings,
      edgeModel,
      options.cachePurpose || 'online',
      cacheScopeWithModel,
    );
    const readCache = options.deps?.readCache || readCachedAudio;
    const hitBlob = await readCache(
      edgeCacheKey,
      requestId,
      edgeModel,
      signal,
      options.bookId,
    ).catch(() => null);
    if (hitBlob && hitBlob.size > 0) {
      options.onModelSelected?.(edgeModel);
      return {
        blob: hitBlob,
        model: edgeModel,
        cached: true,
      };
    }

    options.onModelSelected?.(edgeModel);
    let edgeSegments: ReaderDialogueSegment[] | undefined;
    if (settings.mode === 'dialogue') {
      const dialogueKey = buildDialogueSegmentCacheKey(text, settings);
      const cachedSegments = dialogueSegmentCache.get(dialogueKey);
      if (cachedSegments && cachedSegments.length > 0) {
        edgeSegments = cachedSegments;
      }
    }

    const synthesizedBlob = await synthesizeEdgeTtsAudio(text, settings, signal, {
      requestId,
      segments: edgeSegments,
      deps: options.deps,
    });

    const writeCache = options.deps?.writeCache || writeCachedAudio;
    const cacheWritePromise = writeCache(
      edgeCacheKey,
      synthesizedBlob,
      Date.now(),
      { compressionAttempted: true },
      options.bookId,
      options.cachePurpose || 'online',
    );
    if (options.awaitCacheWrite) await cacheWritePromise;
    else void cacheWritePromise.catch(() => undefined);

    return {
      blob: synthesizedBlob,
      model: edgeModel,
      cached: false,
    };
  }

  const executeGeminiPipeline = async (): Promise<ReaderAudioResult> => {
    const resolveKeys = options.deps?.getKeys || getEffectiveGeminiKeys;
    const keys = resolveKeys();
    if (!keys.length) {
      throw new Error('Chưa cấu hình Gemini API Key.');
    }

  const shouldManageOnlinePolicy =
    Boolean(options.bookId) &&
    options.manageCopyrightPolicy !== false &&
    options.cachePurpose !== 'voice-preview' &&
    options.forceRewriteOnStart === undefined &&
    (options.splitDepth ?? 0) === 0;
  const onlinePolicyState = shouldManageOnlinePolicy
    ? await hydrateCopyrightPolicyState(options.bookId, 'tts_online')
    : null;
  const onlineAttemptPlan = onlinePolicyState ? planCopyrightAttempt(onlinePolicyState) : null;
  const effectiveForceRewriteOnStart = Boolean(
    options.forceRewriteOnStart || onlineAttemptPlan?.preferDirectRewrite,
  );

  if (effectiveForceRewriteOnStart) {
    let effectiveSettings = settings;
    let rewrittenSegments: ReaderDialogueSegment[];
    let synthText: string;
    if (settings.mode === 'dialogue') {
      try {
        rewrittenSegments = await rewriteAndSegmentDialogueWithDepthEscalation(text, settings, signal, {
          requestId,
          chunkIndex: options.chunkIndex,
          priority,
          deps: options.deps,
        });
        synthText = rewrittenSegments.map((s) => s.text).join('\n');
      } catch (dialogueRewriteError) {
        // Lớp 3: Fallback tối đa 1 lần sang single khi phân vai hội thoại phình/lỗi định dạng
        if (
          signal?.aborted ||
          !(dialogueRewriteError instanceof CopyrightRetryFailedError) ||
          dialogueRewriteError.reason !== 'rewrite_guardrail_failed'
        ) {
          throw dialogueRewriteError;
        }
        log.tts('tts.copyright_rewrite_dialogue.fallback_single', {
          isCopyrightRetry: true,
          requestId,
          chunkIndex: options.chunkIndex,
          reason: dialogueRewriteError.reason,
        });
        effectiveSettings = {
          ...settings,
          mode: 'single',
          singleVoice: settings.narratorVoice || settings.singleVoice,
        };
        const rewrittenText = await rewriteChunkWithDepthEscalation(text, signal, {
          requestId,
          chunkIndex: options.chunkIndex,
          priority,
          languageCode: settings.languageCode,
          deps: options.deps,
        });
        rewrittenSegments = [{ speaker: 'Narrator' as const, text: rewrittenText }];
        synthText = rewrittenText;
      }
    } else {
      const rewrittenText = await rewriteChunkWithDepthEscalation(text, signal, {
        requestId,
        chunkIndex: options.chunkIndex,
        priority,
        languageCode: settings.languageCode,
        deps: options.deps,
      });
      rewrittenSegments = [{ speaker: 'Narrator' as const, text: rewrittenText }];
      synthText = rewrittenText;
    }
    const rewriteTextLengthRatio = text.length > 0 ? synthText.length / text.length : undefined;
    try {
      const rewrittenAudio = await generateAudioForSegments(
        rewrittenSegments,
        effectiveSettings,
        synthText,
        signal,
        true,
        requestId,
        priority,
        options.bookId,
        options.onModelSelected,
        options.awaitCacheWrite,
        options.requireCacheWrite,
        options.cachePurpose,
        options.chunkIndex,
        options.deps,
        true,
        {
          ...cacheIdentity,
          entryId: options.entryId,
          getChunkIndex: options.getChunkIndex,
          getTotalChunks: options.getTotalChunks,
          rewriteVersion: options.rewriteVersion ?? 1,
          sourceTextForCacheKey: text,
          rewriteTextLengthRatio,
          skipWholeChunkRewriteOn400: true,
          skipCompression: options.skipCompression,
        },
      );
      if (shouldManageOnlinePolicy && options.bookId) {
        updateCopyrightPolicyState(options.bookId, 'tts_online', (curr) =>
          recordCopyrightRewriteSuccess(curr),
        );
      }
      return rewrittenAudio;
    } catch (directRewriteErr) {
      if (
        shouldManageOnlinePolicy &&
        options.bookId &&
        !signal?.aborted &&
        (directRewriteErr instanceof CopyrightRetryFailedError || isCopyrightRecitationError(directRewriteErr))
      ) {
        updateCopyrightPolicyState(options.bookId, 'tts_online', (curr) =>
          recordCopyrightRecitationBlocked(curr, {
            isProbe: onlineAttemptPlan?.isProbe,
            escalateDirect: true,
          }),
        );
      }
      throw directRewriteErr;
    }
  }

  const runDirectAttempt = async (): Promise<ReaderAudioResult> => {
    let segments: ReaderDialogueSegment[];
    let effectiveSettings = settings;
    let forceCopyrightRewritten = false;
    if (settings.mode === 'dialogue') {
      try {
        segments = await segmentReaderDialogue(text, settings, signal, requestId, priority, options.chunkIndex);
      } catch (segmentError) {
        if (signal?.aborted || !isCopyrightRecitationError(segmentError)) {
          throw segmentError;
        }
        if (options.skipWholeChunkRewriteOn400 || options.enableCopyrightSplitFallback) {
          throw segmentError;
        }
        try {
          segments = await rewriteAndSegmentDialogueWithDepthEscalation(text, settings, signal, {
            requestId,
            chunkIndex: options.chunkIndex,
            priority,
            deps: options.deps,
          });
        } catch (dialogueRewriteError) {
          if (
            signal?.aborted ||
            !(dialogueRewriteError instanceof CopyrightRetryFailedError) ||
            dialogueRewriteError.reason !== 'rewrite_guardrail_failed'
          ) {
            throw dialogueRewriteError;
          }
          log.tts('tts.copyright_rewrite_dialogue.fallback_single', {
            isCopyrightRetry: true,
            requestId,
            chunkIndex: options.chunkIndex,
            reason: dialogueRewriteError.reason,
          });
          effectiveSettings = {
            ...settings,
            mode: 'single',
            singleVoice: settings.narratorVoice || settings.singleVoice,
          };
          const rewrittenText = await rewriteChunkWithDepthEscalation(text, signal, {
            requestId,
            chunkIndex: options.chunkIndex,
            priority,
            languageCode: settings.languageCode,
            deps: options.deps,
          });
          segments = [{ speaker: 'Narrator' as const, text: rewrittenText }];
        }
        forceCopyrightRewritten = true;
      }
    } else {
      segments = [{ speaker: 'Narrator' as const, text }];
    }
    return generateAudioForSegments(
      segments,
      effectiveSettings,
      text,
      signal,
      true,
      requestId,
      priority,
      options.bookId,
      options.onModelSelected,
      options.awaitCacheWrite,
      options.requireCacheWrite,
      options.cachePurpose,
      options.chunkIndex,
      options.deps,
      forceCopyrightRewritten,
      {
        ...cacheIdentity,
        entryId: options.entryId,
        getChunkIndex: options.getChunkIndex,
        getTotalChunks: options.getTotalChunks,
        skipWholeChunkRewriteOn400: Boolean(
          options.skipWholeChunkRewriteOn400 || options.enableCopyrightSplitFallback,
        ),
        skipCompression: options.skipCompression,
        preferredModels: options.preferredModels,
      },
    );
  };

  try {
    const directRes = await runDirectAttempt();
    if (shouldManageOnlinePolicy && options.bookId) {
      updateCopyrightPolicyState(options.bookId, 'tts_online', (curr) => {
        if (directRes.isCopyrightRewrite) {
          const next = recordCopyrightRecitationBlocked(curr, {
            isProbe: onlineAttemptPlan?.isProbe,
            escalateDirect: false,
          });
          return recordCopyrightRewriteSuccess(next);
        }
        return recordCopyrightOriginalSuccess(curr, {
          isProbe: onlineAttemptPlan?.isProbe,
        });
      });
    }
    return directRes;
  } catch (error) {
    if (
      shouldManageOnlinePolicy &&
      options.bookId &&
      !signal?.aborted &&
      (error instanceof CopyrightRetryFailedError || isCopyrightRecitationError(error))
    ) {
      updateCopyrightPolicyState(options.bookId, 'tts_online', (curr) =>
        recordCopyrightRecitationBlocked(curr, {
          isProbe: onlineAttemptPlan?.isProbe,
          escalateDirect: true,
        }),
      );
    }
    if (
      signal?.aborted ||
      !options.enableCopyrightSplitFallback ||
      !(error instanceof CopyrightRetryFailedError || isCopyrightRecitationError(error))
    ) {
      throw error;
    }

    // Luồng Online Split -> Rewrite -> TTS (chỉ cắt đôi tối đa 1 lần duy nhất từ chunk gốc, maxSplitDepth = 1)
    const maxDepth = COPYRIGHT_REWRITE_MAX_SPLIT_DEPTH;
    const currentDepth = options.splitDepth ?? 0;
    const synthesizeWithSplit = async (
      partText: string,
      depth: number,
      subIdx: number,
    ): Promise<{ blobs: Blob[]; model: string; ratioSum: number; ratioCount: number }> => {
      if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      if (depth > 0) {
        const piece = await generateReaderTtsAudio(partText, settings, signal, {
          ...options,
          splitDepth: depth,
          subIndex: subIdx,
          parentChunkIndex: options.parentChunkIndex ?? options.chunkIndex,
          rewriteVersion: (options.rewriteVersion ?? 0) + 1,
          textHash: computeChunkTextHash(partText),
          forceRewriteOnStart: true,
          skipWholeChunkRewriteOn400: true,
          enableCopyrightSplitFallback: false,
          awaitCacheWrite: false,
          requireCacheWrite: false,
          skipCompression: true,
        });
        return {
          blobs: [piece.blob],
          model: piece.model,
          ratioSum: piece.rewriteTextLengthRatio || 1,
          ratioCount: 1,
        };
      }

      if (currentDepth >= maxDepth) {
        throw error;
      }
      const halves = splitTextIntoBalancedHalves(partText);
      if (!halves) {
        throw error;
      }
      log.tts('tts.copyright_split.created', {
        isCopyrightRetry: true,
        requestId,
        bookId: options.bookId,
        unitId: options.unitId,
        chunkIndex: options.chunkIndex,
        parentChunkIndex: options.parentChunkIndex ?? options.chunkIndex,
        splitDepth: depth + 1,
        leftLength: halves[0].length,
        rightLength: halves[1].length,
      });
      const leftRes = await synthesizeWithSplit(halves[0], depth + 1, subIdx * 2);
      const rightRes = await synthesizeWithSplit(halves[1], depth + 1, subIdx * 2 + 1);
      return {
        blobs: [...leftRes.blobs, ...rightRes.blobs],
        model: rightRes.model || leftRes.model,
        ratioSum: leftRes.ratioSum + rightRes.ratioSum,
        ratioCount: leftRes.ratioCount + rightRes.ratioCount,
      };
    };

    const splitOutcome = await synthesizeWithSplit(text, currentDepth, 0);
    const mergedRawBlob = await concatenatePcmWavBlobs(splitOutcome.blobs);
    const compressFn = options.deps?.compressBlob || compressAudioCacheBlob;
    const compressStart = Date.now();
    const compressed = await compressFn(mergedRawBlob, requestId, splitOutcome.model, signal);
    const compressionDurationMs = Date.now() - compressStart;
    if (compressionDurationMs > 10_000) {
      log.warn('[Reader TTS] Nén OGG/M4A kéo dài vượt 10 giây:', {
        requestId,
        compressionDurationMs,
        audioBytes: mergedRawBlob.size,
      });
      log.tts('audio.cache.compress-slow', {
        requestId,
        model: splitOutcome.model,
        compressionDurationMs,
        audioBytes: mergedRawBlob.size,
      });
    }
    const cachePurpose = options.cachePurpose || 'online';
    const writeFn = options.deps?.writeCache || writeCachedAudio;
    const finalCacheKey = await createReaderTtsAudioCacheKey(
      text,
      settings,
      splitOutcome.model,
      cachePurpose,
      cacheIdentity,
    );
    const avgRatio = splitOutcome.ratioCount > 0
      ? splitOutcome.ratioSum / splitOutcome.ratioCount
      : undefined;
    const cacheWritePromise = writeFn(
      finalCacheKey,
      compressed.blob,
      Date.now(),
      {
        compressionAttempted: compressed.compressionAttempted,
        compressionError: compressed.compressionError,
        isCopyrightRewrite: true,
        rewriteTextLengthRatio: avgRatio,
      },
      options.bookId,
      cachePurpose,
    );
    if (options.awaitCacheWrite) await cacheWritePromise;
    else void cacheWritePromise.catch(() => undefined);

    return {
      blob: compressed.blob,
      model: splitOutcome.model,
      cached: false,
      isCopyrightRewrite: true,
      ...(avgRatio ? { rewriteTextLengthRatio: avgRatio } : {}),
    };
  }
};

try {
  return await executeGeminiPipeline();
} catch (geminiError) {
  if (
    signal?.aborted ||
    isAbortLikeError(geminiError) ||
    !allowEdgeFallback ||
    geminiError instanceof CopyrightRetryFailedError ||
    options.skipWholeChunkRewriteOn400 ||
    (options.splitDepth ?? 0) > 0
  ) {
    throw geminiError;
  }
  const errorMessage = geminiError instanceof Error ? geminiError.message : String(geminiError);
  log.warn('[Reader TTS] Gemini TTS gặp lỗi, tự động chuyển dự phòng sang Edge TTS:', geminiError);
  log.tts('tts.engine.fallback_to_edge', {
    requestId,
    chunkIndex: options.chunkIndex,
    reason: errorMessage,
  });
  const fallbackModel = 'edge-tts-fallback';
  const edgeCacheModel = EDGE_TTS_MODEL_ID;
  const edgeCacheKey = await createReaderTtsAudioCacheKey(
    text,
    settings,
    edgeCacheModel,
    options.cachePurpose || 'online',
    {
      ...cacheIdentity,
      model: edgeCacheModel,
    },
  );
  const readCache = options.deps?.readCache || readCachedAudio;
  const fallbackHit = await readCache(
    edgeCacheKey,
    requestId,
    edgeCacheModel,
    signal,
    options.bookId,
  ).catch(() => null);
  if (fallbackHit && fallbackHit.size > 0) {
    options.onModelSelected?.(fallbackModel);
    return {
      blob: fallbackHit,
      model: fallbackModel,
      cached: true,
    };
  }

  options.onModelSelected?.(fallbackModel);
  let edgeSegments: ReaderDialogueSegment[] | undefined;
  if (settings.mode === 'dialogue') {
    const dialogueKey = buildDialogueSegmentCacheKey(text, settings);
    const cachedSegments = dialogueSegmentCache.get(dialogueKey);
    if (cachedSegments && cachedSegments.length > 0) {
      edgeSegments = cachedSegments;
    }
  }
  const fallbackBlob = await synthesizeEdgeTtsAudio(text, settings, signal, {
    requestId,
    segments: edgeSegments,
    deps: options.deps,
  });
  const writeCache = options.deps?.writeCache || writeCachedAudio;
  const fallbackCacheWrite = writeCache(
    edgeCacheKey,
    fallbackBlob,
    Date.now(),
    { compressionAttempted: true },
    options.bookId,
    options.cachePurpose || 'online',
  );
  if (options.awaitCacheWrite) await fallbackCacheWrite;
  else void fallbackCacheWrite.catch(() => undefined);

  return {
    blob: fallbackBlob,
    model: fallbackModel,
    cached: false,
  };
}
}

export interface TtsStreamRequestSpec {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function buildTtsStreamRequestSpec(params: {
  model: string;
  content: Array<Record<string, unknown>>;
  speechConfig: Array<Record<string, string>> | Record<string, unknown>;
  apiKey: string;
  isNative?: boolean;
  apiBase?: string;
}): TtsStreamRequestSpec {
  const isNative = params.isNative ?? Capacitor.isNativePlatform();
  const apiBase = params.apiBase ?? getGeminiApiBaseUrl();
  const serverKey = isServerKeyToken(params.apiKey);

  if (isNative && !serverKey && !apiBase) {
    return {
      url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        model: params.model,
        input: [{ type: 'user_input', content: params.content }],
        response_format: { type: 'audio' },
        generation_config: { speech_config: params.speechConfig },
        stream: true,
        store: false,
      }),
    };
  }

  if (isNative && !apiBase) {
    throw new Error('Không thể dùng Gemini Key máy chủ trên Android khi chưa cấu hình VITE_API_BASE_URL.');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  };
  const requestBody: Record<string, unknown> = {
    model: params.model,
    content: params.content,
    speechConfig: params.speechConfig,
  };
  if (serverKey) {
    requestBody.keySlotIndex = resolveServerKeySlot(params.apiKey);
  } else if (params.apiKey.trim()) {
    headers['x-gemini-api-key'] = params.apiKey.trim();
  }
  return {
    url: `${apiBase}/api/gemini/tts/stream`,
    headers,
    body: JSON.stringify(requestBody),
  };
}

export type OnlineTtsStreamResult =
  | {
      kind: 'native-stream';
      playbackId: string;
      queued: boolean;
      targetNotActive?: boolean;
      model: string;
      isCopyrightRewrite?: boolean;
      rewriteTextLengthRatio?: number;
      translationLengthRatio?: number;
      spokenText?: string;
      prepareSecondHalf?: (afterPlaybackId?: string) => Promise<{
        playbackId: string;
        queued: boolean;
        targetNotActive?: boolean;
      }>;
    }
  | {
      kind: 'web-stream';
      handle: WebPcmStreamHandle;
      model: string;
      isCopyrightRewrite?: boolean;
      rewriteTextLengthRatio?: number;
      translationLengthRatio?: number;
      spokenText?: string;
      openSecondHalf?: () => Promise<WebPcmStreamHandle>;
    };

export interface StreamOnlineReaderTtsOptions {
  engineOverride?: TtsEnginePreference | ResolvedTtsEngine;
  allowEdgeFallback?: boolean;
  getConnectionType?: () => string;
  priority?: GeminiRequestPriority;
  bookId?: string;
  playbackId?: string;
  afterPlaybackId?: string;
  transitionPauseMs?: number;
  title?: string;
  subtitle?: string;
  startTimeSec?: number;
  chunkIndex?: number;
  getChunkIndex?: () => number;
  getTotalChunks?: () => number;
  onModelSelected?: (model: string) => void;
  onPhaseChange?: (phase: 'copyright_rewrite' | 'copyright_split', message: string) => void;
  ambientBedEnabled?: boolean;
  enableCopyrightSplitFallback?: boolean;
  speechOptions?: SpeechNormalizeOptions;
  preferredModels?: string[];
  deps?: ReaderTtsRuntimeDeps;
}

function createOnlineStreamId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function streamOnlineReaderTts(
  rawText: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  options: StreamOnlineReaderTtsOptions = {},
): Promise<OnlineTtsStreamResult> {
  const priority = options.priority || 'playback';
  const text = normalizeForSpeech(rawText, options.speechOptions ?? { stripChapterHeaders: true });
  const requestId = createRequestId();
  const coordinator = options.deps?.coordinator || ttsCoordinator;
  const resolveKeys = options.deps?.getKeys || getEffectiveGeminiKeys;
  const isNative = options.deps?.isNativePlatform ?? Capacitor.isNativePlatform();
  const startNativeStream =
    options.deps?.startNativeStream || ((opts) => BackgroundReaderAudio.startTtsStream(opts));
  const queueNextNativeStream =
    options.deps?.queueNextNativeStream || ((opts) => BackgroundReaderAudio.queueNextTtsStream(opts));
  const cancelNativeStream =
    options.deps?.cancelNativeStream || ((opts) => BackgroundReaderAudio.cancelTtsStream(opts));
  const openWebStream = options.deps?.openWebStream || openWebPcmStream;

  if (signal?.aborted) {
    throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  }
  if (!hasSpeakableCharacters(text)) {
    throw new Error('Không có nội dung chứa chữ hoặc số để đọc.');
  }

  const title = options.title || 'Kho sách';
  const subtitle = options.subtitle || 'Đang phát đọc sách';
  const liveChunkIdx = options.getChunkIndex?.() ?? options.chunkIndex;

  const connectionType = options.getConnectionType
    ? options.getConnectionType()
    : options.deps?.getConnectionType
      ? options.deps.getConnectionType()
      : (await getNetworkStatus()).connectionType;
  const requestedEngine = options.engineOverride ?? settings.onlineEngine ?? 'auto';
  const effectiveEngine = resolveTtsEngineForNetwork(requestedEngine, connectionType);
  const allowEdgeFallback = options.allowEdgeFallback !== false;

  const streamEdgeOnlineReaderTts = async (
    modelId: string = EDGE_TTS_MODEL_ID,
  ): Promise<OnlineTtsStreamResult> => {
    options.onModelSelected?.(modelId);
    let planSegments: ReaderDialogueSegment[] | undefined;
    if (settings.mode === 'dialogue') {
      const cacheKey = buildDialogueSegmentCacheKey(text, settings);
      const cached = dialogueSegmentCache.get(cacheKey);
      if (cached && cached.length > 0) {
        planSegments = cached;
      }
    }
    const plan = buildEdgeTtsSynthesisPlan({
      text,
      segments: planSegments,
      mode: settings.mode,
      presetId: settings.presetId,
      edgeSingleVoice: settings.edgeSingleVoice,
      edgeNarratorVoice: settings.edgeNarratorVoice,
      edgeCharacter1Voice: settings.edgeCharacter1Voice,
      languageCode: settings.languageCode,
      foreignGender: settings.foreignGender,
    });
    const targetPlaybackId = options.playbackId || createOnlineStreamId();

    if (isNative) {
      const onAbortNative = () => {
        void cancelNativeStream({ playbackId: targetPlaybackId }).catch(() => undefined);
      };
      signal?.addEventListener('abort', onAbortNative, { once: true });
      try {
        const res = options.afterPlaybackId
          ? await queueNextNativeStream({
              playbackId: targetPlaybackId,
              afterPlaybackId: options.afterPlaybackId,
              engine: 'edge',
              edgeSsml: plan.ssml,
              edgeTurns: plan.turns,
              title,
              subtitle,
              ...(options.transitionPauseMs !== undefined ? { transitionPauseMs: options.transitionPauseMs } : {}),
            })
          : await startNativeStream({
              playbackId: targetPlaybackId,
              engine: 'edge',
              edgeSsml: plan.ssml,
              edgeTurns: plan.turns,
              title,
              subtitle,
              ...(options.startTimeSec && options.startTimeSec > 0.05 ? { startTimeSec: options.startTimeSec } : {}),
              ...(options.transitionPauseMs && options.transitionPauseMs > 0 ? { transitionPauseMs: options.transitionPauseMs } : {}),
            });
        if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        if (!res.started && res.aborted && options.afterPlaybackId && !res.status) {
          return {
            kind: 'native-stream',
            playbackId: targetPlaybackId,
            queued: false,
            targetNotActive: true,
            model: modelId,
          };
        }
        if (res.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        if (!res.started) {
          throw new Error(res.errorMessage || 'Không thể mở luồng âm thanh Edge TTS.');
        }
        return {
          kind: 'native-stream',
          playbackId: res.playbackId || targetPlaybackId,
          queued: Boolean(options.afterPlaybackId && (res.queued ?? true)),
          model: modelId,
        };
      } finally {
        signal?.removeEventListener('abort', onAbortNative);
      }
    }

    const openWebMp3 = options.deps?.openWebMp3Stream || openWebMp3Stream;
    const rawApiBase = getGeminiApiBaseUrl();
    const apiBase = rawApiBase || (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost:3000');
    const handle = openWebMp3({
      url: `${apiBase}/api/tts/edge/stream`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ssml: plan.ssml,
        turns: plan.turns,
      }),
      signal,
    });
    try {
      await handle.waitForFirstAudio();
      return {
        kind: 'web-stream',
        handle,
        model: modelId,
      };
    } catch (error) {
      handle.abort();
      throw error;
    }
  };

  if (effectiveEngine === 'edge') {
    return streamEdgeOnlineReaderTts(EDGE_TTS_MODEL_ID);
  }

  const keys = resolveKeys();
  if (!keys.length) {
    if (allowEdgeFallback) {
      log.warn('[Reader TTS] Không có Gemini API key, tự động chuyển nghe online sang Edge TTS.');
      return streamEdgeOnlineReaderTts('edge-tts-fallback');
    }
    throw new Error('Chưa cấu hình Gemini API Key.');
  }

  const runGeminiStreamPipeline = async (): Promise<OnlineTtsStreamResult> => {
    const models = getOrderedTtsModels(options.preferredModels);

    log.tts('stream.request.start', {
      requestId,
      textCharacters: text.length,
      mode: settings.mode,
      native: isNative,
      queued: Boolean(options.afterPlaybackId),
      ...(liveChunkIdx !== undefined ? { chunkIndex: liveChunkIdx } : {}),
    });

  const rewriteTextOrDialogue = async (
    partText: string,
    targetSettings: ReaderTtsSettings,
  ): Promise<{
    segments: ReaderDialogueSegment[];
    settings: ReaderTtsSettings;
    synthText: string;
    ratio?: number;
  }> => {
    let rewrittenSegments: ReaderDialogueSegment[];
    let rewrittenSettings = targetSettings;
    let synthText: string;

    if (targetSettings.mode === 'dialogue') {
      try {
        rewrittenSegments = await rewriteAndSegmentDialogueWithDepthEscalation(partText, targetSettings, signal, {
          requestId,
          chunkIndex: options.chunkIndex,
          priority,
          deps: options.deps,
        });
        synthText = rewrittenSegments.map((s) => s.text).join('\n');
      } catch (dialogueRewriteError) {
        if (
          signal?.aborted ||
          !(dialogueRewriteError instanceof CopyrightRetryFailedError) ||
          dialogueRewriteError.reason !== 'rewrite_guardrail_failed'
        ) {
          throw dialogueRewriteError;
        }
        rewrittenSettings = {
          ...targetSettings,
          mode: 'single',
          singleVoice: targetSettings.narratorVoice || targetSettings.singleVoice,
        };
        const rewrittenText = await rewriteChunkWithDepthEscalation(partText, signal, {
          requestId,
          chunkIndex: options.chunkIndex,
          priority,
          languageCode: targetSettings.languageCode,
          deps: options.deps,
        });
        rewrittenSegments = [{ speaker: 'Narrator', text: rewrittenText }];
        synthText = rewrittenText;
      }
    } else {
      const rewrittenText = await rewriteChunkWithDepthEscalation(partText, signal, {
        requestId,
        chunkIndex: options.chunkIndex,
        priority,
        languageCode: targetSettings.languageCode,
        deps: options.deps,
      });
      rewrittenSegments = [{ speaker: 'Narrator', text: rewrittenText }];
      synthText = rewrittenText;
    }

    return {
      segments: rewrittenSegments,
      settings: rewrittenSettings,
      synthText,
      ratio: partText.length > 0 ? synthText.length / partText.length : undefined,
    };
  };

  const dispatchStreamModels = async (
    targetSegments: ReaderDialogueSegment[],
    targetSettings: ReaderTtsSettings,
    targetModels: string[],
    targetSourceText: string,
    segOptions: {
      playbackId?: string;
      afterPlaybackId?: string;
      transitionPauseMs?: number;
      startTimeSec?: number;
      subtitle: string;
    },
  ): Promise<OnlineTtsStreamResult> => {
    const resolvedDialogue = resolveReaderTtsDialogue(targetSegments, targetSettings, targetSourceText);
    const payload = buildTtsPayload(resolvedDialogue.segments, resolvedDialogue.settings);
    const effectiveStyle = buildEffectiveTtsStyle(resolvedDialogue.settings);
    const estimatedTokens = estimateTokens(targetSourceText, effectiveStyle, resolvedDialogue.segments.length);
    const targetPlaybackId = segOptions.playbackId || createOnlineStreamId();

    const { result, model } = await coordinator.executeAcrossModels({
      keys: resolveKeys,
      models: targetModels,
      estimatedTokens,
      signal,
      requestId,
      priority,
      isFallbackModel: targetModels[0] !== PRIMARY_TTS_MODEL,
      onKeySelected: (_key, selectedModel) => {
        options.onModelSelected?.(selectedModel);
      },
      execute: async (key, selectedModel, attempt) => {
        const spec = buildTtsStreamRequestSpec({
          model: selectedModel,
          content: payload.content,
          speechConfig: payload.speechConfig,
          apiKey: key,
          isNative,
        });
        const keyHash = fingerprintKey(key);
        const attemptStartAt = Date.now();
        log.tts('stream.api.start', {
          requestId,
          model: selectedModel,
          keyHash,
          attempt,
          native: isNative,
          queued: Boolean(segOptions.afterPlaybackId),
          ...(liveChunkIdx !== undefined ? { chunkIndex: liveChunkIdx } : {}),
        });

        if (isNative) {
          const onAbortNative = () => {
            void cancelNativeStream({ playbackId: targetPlaybackId }).catch(() => undefined);
          };
          signal?.addEventListener('abort', onAbortNative, { once: true });
          try {
            const res = segOptions.afterPlaybackId
              ? await queueNextNativeStream({
                  playbackId: targetPlaybackId,
                  afterPlaybackId: segOptions.afterPlaybackId,
                  url: spec.url,
                  headers: spec.headers,
                  body: spec.body,
                  title,
                  subtitle: segOptions.subtitle,
                  ...(segOptions.transitionPauseMs !== undefined
                    ? { transitionPauseMs: segOptions.transitionPauseMs }
                    : {}),
                })
              : await startNativeStream({
                  playbackId: targetPlaybackId,
                  url: spec.url,
                  headers: spec.headers,
                  body: spec.body,
                  title,
                  subtitle: segOptions.subtitle,
                  ...(segOptions.startTimeSec && segOptions.startTimeSec > 0.05
                    ? { startTimeSec: segOptions.startTimeSec }
                    : {}),
                  ...(segOptions.transitionPauseMs && segOptions.transitionPauseMs > 0
                    ? { transitionPauseMs: segOptions.transitionPauseMs }
                    : {}),
                });

            if (signal?.aborted) {
              throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
            }
            if (
              !res.started &&
              res.aborted &&
              segOptions.afterPlaybackId &&
              !res.status
            ) {
              // Target playback finished cleanly before queueNext registered; do not penalize API key.
              return {
                kind: 'native-stream' as const,
                playbackId: targetPlaybackId,
                queued: false,
                targetNotActive: true,
              };
            }
            if (res.aborted) {
              throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
            }
            if (!res.started) {
              const parsedErrBody = res.responseBody
                ? parseJson(res.responseBody) || { error: { message: res.responseBody } }
                : { error: { message: res.errorMessage || 'Không thể mở luồng âm thanh Gemini TTS.' } };
              const errStatus = res.status || 502;
              const errHeaders = res.retryAfterHeader
                ? { 'retry-after': res.retryAfterHeader }
                : undefined;
              throw classifyTtsApiError(errStatus, parsedErrBody, errHeaders);
            }
            log.tts('stream.api.first-audio', {
              requestId,
              model: selectedModel,
              keyHash,
              native: true,
              queued: Boolean(segOptions.afterPlaybackId),
              durationMs: Date.now() - attemptStartAt,
            });
            return {
              kind: 'native-stream' as const,
              playbackId: res.playbackId || targetPlaybackId,
              queued: Boolean(segOptions.afterPlaybackId && (res.queued ?? true)),
            };
          } finally {
            signal?.removeEventListener('abort', onAbortNative);
          }
        }

        const handle = openWebStream({
          url: spec.url,
          headers: spec.headers,
          body: spec.body,
          signal,
        });
        try {
          await handle.waitForFirstAudio();
          log.tts('stream.api.first-audio', {
            requestId,
            model: selectedModel,
            keyHash,
            native: false,
            durationMs: Date.now() - attemptStartAt,
          });
          return {
            kind: 'web-stream' as const,
            handle,
          };
        } catch (error) {
          handle.abort();
          throw error;
        }
      },
    });

    if (result.kind === 'native-stream') {
      return {
        kind: 'native-stream',
        playbackId: result.playbackId,
        queued: result.queued,
        ...(result.targetNotActive ? { targetNotActive: true } : {}),
        model,
      };
    }
    return {
      kind: 'web-stream',
      handle: result.handle,
      model,
    };
  };

  const streamPolicyBookKey = options.bookId;
  const streamPolicyState = streamPolicyBookKey
    ? await hydrateCopyrightPolicyState(streamPolicyBookKey, 'tts_online')
    : null;
  const streamAttemptPlan = streamPolicyState ? planCopyrightAttempt(streamPolicyState) : null;
  const recordStreamPolicy = (outcome: 'original_ok' | 'rewrite_ok' | 'rewrite_after_block' | 'blocked') => {
    if (!streamPolicyBookKey) return;
    if (outcome === 'original_ok') {
      updateCopyrightPolicyState(streamPolicyBookKey, 'tts_online', (curr) =>
        recordCopyrightOriginalSuccess(curr, { isProbe: streamAttemptPlan?.isProbe }),
      );
    } else if (outcome === 'rewrite_ok') {
      updateCopyrightPolicyState(streamPolicyBookKey, 'tts_online', (curr) =>
        recordCopyrightRewriteSuccess(curr),
      );
    } else if (outcome === 'rewrite_after_block') {
      updateCopyrightPolicyState(streamPolicyBookKey, 'tts_online', (curr) => {
        const next = recordCopyrightRecitationBlocked(curr, {
          isProbe: streamAttemptPlan?.isProbe,
          escalateDirect: false,
        });
        return recordCopyrightRewriteSuccess(next);
      });
    } else {
      updateCopyrightPolicyState(streamPolicyBookKey, 'tts_online', (curr) =>
        recordCopyrightRecitationBlocked(curr, {
          isProbe: streamAttemptPlan?.isProbe,
          escalateDirect: true,
        }),
      );
    }
  };

  let initialErrorFromDirect: unknown = null;
  let skippedOriginalForDirectRewrite = false;
  try {
    if (streamAttemptPlan?.preferDirectRewrite) {
      skippedOriginalForDirectRewrite = true;
      throw Object.assign(new Error('Adaptive direct rewrite mode active.'), {
        copyrightRecitation: true,
        status: 400,
      });
    }
    let initialSegments: ReaderDialogueSegment[];
    let effectiveSettings = settings;
    if (settings.mode === 'dialogue') {
      initialSegments = await segmentReaderDialogue(
        text,
        settings,
        signal,
        requestId,
        priority,
        options.chunkIndex,
        options.deps,
      );
    } else {
      initialSegments = [{ speaker: 'Narrator', text }];
    }

    const originalStream = await dispatchStreamModels(initialSegments, effectiveSettings, models, text, {
      playbackId: options.playbackId,
      afterPlaybackId: options.afterPlaybackId,
      transitionPauseMs: options.transitionPauseMs,
      startTimeSec: options.startTimeSec,
      subtitle,
    });
    recordStreamPolicy('original_ok');
    return originalStream;
  } catch (initialError) {
    initialErrorFromDirect = initialError;
    if (signal?.aborted || !isCopyrightRecitationError(initialError)) {
      throw initialError;
    }

    // Attempt full-chunk copyright rewrite -> fallback model stream
    try {
      options.onPhaseChange?.('copyright_rewrite', 'Đang điều chỉnh đoạn đọc để tránh giới hạn bản quyền…');
      const rewritten = await rewriteTextOrDialogue(text, settings);
      const streamed = await dispatchStreamModels(
        rewritten.segments,
        rewritten.settings,
        [FALLBACK_TTS_MODEL],
        rewritten.synthText,
        {
          playbackId: options.playbackId,
          afterPlaybackId: options.afterPlaybackId,
          transitionPauseMs: options.transitionPauseMs,
          startTimeSec: options.startTimeSec,
          subtitle,
        },
      );
      recordStreamPolicy(skippedOriginalForDirectRewrite ? 'rewrite_ok' : 'rewrite_after_block');
      return {
        ...streamed,
        isCopyrightRewrite: true,
        ...(rewritten.ratio ? { rewriteTextLengthRatio: rewritten.ratio } : {}),
      };
    } catch (rewriteOrPostError) {
      if (
        signal?.aborted ||
        !options.enableCopyrightSplitFallback ||
        !(rewriteOrPostError instanceof CopyrightRetryFailedError || isCopyrightRecitationError(rewriteOrPostError))
      ) {
        if (!signal?.aborted && (rewriteOrPostError instanceof CopyrightRetryFailedError || isCopyrightRecitationError(rewriteOrPostError))) {
          recordStreamPolicy('blocked');
        }
        throw rewriteOrPostError;
      }
      recordStreamPolicy('blocked');
      void initialErrorFromDirect;

      const halves = splitTextIntoBalancedHalves(text);
      if (!halves) {
        throw rewriteOrPostError;
      }
      options.onPhaseChange?.('copyright_split', 'Đang tách đoạn và tạo lại âm thanh…');
      log.tts('tts.copyright_split.stream_created', {
        requestId,
        chunkIndex: options.chunkIndex,
        leftLength: halves[0].length,
        rightLength: halves[1].length,
      });
      const [leftRw, rightRw] = await Promise.all([
        rewriteTextOrDialogue(halves[0], settings),
        rewriteTextOrDialogue(halves[1], settings),
      ]);
      const avgRatio =
        leftRw.ratio && rightRw.ratio ? (leftRw.ratio + rightRw.ratio) / 2 : leftRw.ratio || rightRw.ratio;

      const leftStream = await dispatchStreamModels(
        leftRw.segments,
        leftRw.settings,
        [FALLBACK_TTS_MODEL],
        leftRw.synthText,
        {
          playbackId: options.playbackId,
          afterPlaybackId: options.afterPlaybackId,
          transitionPauseMs: options.transitionPauseMs,
          startTimeSec: options.startTimeSec,
          subtitle,
        },
      );

      const splitPauseMs = resolveInterChunkPauseMsForAmbient(
        COPYRIGHT_SPLIT_PAUSE_MS,
        options.ambientBedEnabled,
      );

      if (leftStream.kind === 'native-stream') {
        return {
          ...leftStream,
          isCopyrightRewrite: true,
          ...(avgRatio ? { rewriteTextLengthRatio: avgRatio } : {}),
          prepareSecondHalf: async (afterPlaybackId?: string) => {
            const secondId = createOnlineStreamId();
            const secondStream = await dispatchStreamModels(
              rightRw.segments,
              rightRw.settings,
              [FALLBACK_TTS_MODEL],
              rightRw.synthText,
              {
                playbackId: secondId,
                ...(afterPlaybackId ? { afterPlaybackId } : {}),
                transitionPauseMs: splitPauseMs,
                subtitle,
              },
            );
            if (secondStream.kind !== 'native-stream') {
              throw new Error('Không thể nối luồng âm thanh thứ hai trên Android.');
            }
            return {
              playbackId: secondStream.playbackId,
              queued: secondStream.queued,
              ...(secondStream.targetNotActive ? { targetNotActive: true } : {}),
            };
          },
        };
      }

      return {
        ...leftStream,
        isCopyrightRewrite: true,
        ...(avgRatio ? { rewriteTextLengthRatio: avgRatio } : {}),
        openSecondHalf: async () => {
          const secondStream = await dispatchStreamModels(
            rightRw.segments,
            rightRw.settings,
            [FALLBACK_TTS_MODEL],
            rightRw.synthText,
            {
              subtitle,
            },
          );
          if (secondStream.kind !== 'web-stream') {
            throw new Error('Không thể mở luồng âm thanh thứ hai.');
          }
          return secondStream.handle;
        },
      };
    }
  }
};

try {
  return await runGeminiStreamPipeline();
} catch (geminiStreamError) {
  if (
    signal?.aborted ||
    isAbortLikeError(geminiStreamError) ||
    !allowEdgeFallback ||
    geminiStreamError instanceof CopyrightRetryFailedError
  ) {
    throw geminiStreamError;
  }
  const streamErrorMsg = geminiStreamError instanceof Error ? geminiStreamError.message : String(geminiStreamError);
  log.warn('[Reader TTS] Gemini TTS stream gặp lỗi, tự động chuyển dự phòng sang Edge TTS:', geminiStreamError);
  log.tts('tts.stream.fallback_to_edge', {
    requestId,
    chunkIndex: liveChunkIdx,
    reason: streamErrorMsg,
  });
  return streamEdgeOnlineReaderTts('edge-tts-fallback');
}
}

export function resolveReaderTtsDialogue(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
  fallbackText = '',
): { segments: ReaderDialogueSegment[]; settings: ReaderTtsSettings } {
  const validSegments = segments
    .filter((segment) => hasSpeakableCharacters(segment.text))
    .map((segment) => ({
      ...segment,
      speaker: segment.speaker === 'Character2' ? 'Character1' : segment.speaker,
    }));
  if (settings.mode !== 'dialogue') {
    return {
      segments: validSegments.length ? validSegments : [{ speaker: 'Narrator', text: fallbackText }],
      settings,
    };
  }

  const speakers = Array.from(new Set(validSegments.map((segment) => segment.speaker)));
  const voiceFor = (speaker: ReaderDialogueSegment['speaker']) => {
    if (speaker === 'Character1' || speaker === 'Character2') return settings.character1Voice;
    return settings.narratorVoice;
  };
  const distinctVoices = new Set(speakers.map(voiceFor));
  if (speakers.length >= 2 && speakers.length <= 10 && distinctVoices.size >= 2 && distinctVoices.size <= 10) {
    return { segments: validSegments, settings };
  }

  const onlyCharacter1 =
    speakers.length === 1 &&
    speakers[0] === 'Character1' &&
    Boolean(settings.character1Voice);
  const fallbackVoice = onlyCharacter1 ? settings.character1Voice : settings.narratorVoice;
  return {
    segments: validSegments.length ? validSegments : [{ speaker: 'Narrator', text: fallbackText }],
    settings: { ...settings, mode: 'single', singleVoice: fallbackVoice },
  };
}

async function generateAudioForSegments(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
  sourceText: string,
  signal?: AbortSignal,
  checkCache = true,
  requestId = createRequestId(),
  priority: GeminiRequestPriority = 'playback',
  bookId?: string,
  onModelSelected?: (model: string) => void,
  awaitCacheWrite = false,
  requireCacheWrite = false,
  cachePurpose: ReaderAudioCachePurpose = 'online',
  chunkIndex?: number,
  deps?: ReaderTtsRuntimeDeps,
  forceCopyrightRewritten = false,
  extra?: ReaderTtsCacheIdentityScope & {
    entryId?: string;
    getChunkIndex?: () => number;
    getTotalChunks?: () => number;
    sourceTextForCacheKey?: string;
    rewriteTextLengthRatio?: number;
    skipWholeChunkRewriteOn400?: boolean;
    skipCompression?: boolean;
    preferredModels?: string[];
  },
): Promise<ReaderAudioResult> {
  const resolveLiveChunkIndex = () => extra?.getChunkIndex?.() ?? chunkIndex;
  const resolveLiveTotalChunks = () => extra?.getTotalChunks?.();
  const entryTraceMeta = () => {
    const liveIdx = resolveLiveChunkIndex();
    const total = resolveLiveTotalChunks();
    return {
      ...(extra?.entryId ? { entryId: extra.entryId } : {}),
      ...(liveIdx !== undefined ? { chunkIndex: liveIdx } : {}),
      ...(extra?.parentChunkIndex !== undefined ? { parentChunkIndex: extra.parentChunkIndex } : {}),
      ...(total !== undefined ? { totalChunks: total } : {}),
    };
  };
  const coordinator = deps?.coordinator || ttsCoordinator;
  const resolveKeys = deps?.getKeys || getEffectiveGeminiKeys;
  const postApi = deps?.postApi || postReaderApi;
  const compressBlob: NonNullable<ReaderTtsRuntimeDeps['compressBlob']> = extra?.skipCompression
    ? async (blob: Blob) => ({ blob, compressionAttempted: false })
    : (deps?.compressBlob || compressAudioCacheBlob);
  const readCache = deps?.readCache || readCachedAudio;
  const writeCache = deps?.writeCache || writeCachedAudio;

  const resolvedDialogue = resolveReaderTtsDialogue(segments, settings, sourceText);
  segments = resolvedDialogue.segments;
  settings = resolvedDialogue.settings;
  const text = sourceText.trim();
  if (!hasSpeakableCharacters(text)) throw new Error('Không có nội dung chứa chữ hoặc số để đọc.');
  const startedAt = Date.now();
  const models: string[] = forceCopyrightRewritten
    ? [FALLBACK_TTS_MODEL]
    : getOrderedTtsModels(extra?.preferredModels);
  const cacheScope: ReaderTtsCacheIdentityScope | undefined =
    bookId || extra?.unitId || extra?.splitDepth !== undefined || extra?.rewriteVersion !== undefined
      ? {
          bookId,
          unitId: extra?.unitId,
          chunkIndex,
          parentChunkIndex: extra?.parentChunkIndex,
          splitDepth: extra?.splitDepth,
          subIndex: extra?.subIndex,
          rewriteVersion: extra?.rewriteVersion,
          textHash: extra?.textHash || computeChunkTextHash(extra?.sourceTextForCacheKey || text),
          cachePurpose,
          ...(settings.languageCode && settings.languageCode !== 'vi'
            ? { languageCode: settings.languageCode }
            : {}),
        }
      : undefined;
  const cacheSourceText = extra?.sourceTextForCacheKey || text;
  const stylePromptForHash = settings.stylePrompt?.trim() || getTtsVoicePreset(settings.presetId).stylePrompt;
  const styleHashForAlias = await hashText(stylePromptForHash);
  const cacheKeys = await Promise.all(
    models.map((model) => createReaderTtsAudioCacheKey(cacheSourceText, settings, model, cachePurpose, cacheScope)),
  );
  const buildScopedAliasKey = (targetModel: string) =>
    bookId && chunkIndex !== undefined && cachePurpose === 'online'
      ? formatAudioBookChunkCacheKey({
          bookId,
          unitId: extra?.unitId,
          chunkIndex,
          parentChunkIndex: extra?.parentChunkIndex,
          splitDepth: extra?.splitDepth,
          subIndex: extra?.subIndex,
          rewriteVersion: extra?.rewriteVersion,
          textHash: cacheScope?.textHash,
          mode: settings.mode,
          singleVoice: settings.singleVoice,
          narratorVoice: settings.narratorVoice,
          character1Voice: settings.character1Voice,
          character2Voice: settings.character2Voice,
          presetId: settings.presetId,
          styleHash: styleHashForAlias.slice(0, 12),
          model: targetModel,
          cachePurpose,
          ...(settings.languageCode && settings.languageCode !== 'vi'
            ? { languageCode: settings.languageCode }
            : {}),
        })
      : undefined;
  const scopedAliasKey = buildScopedAliasKey(models[0]);

  const keys = resolveKeys();
  if (checkCache) {
    for (let index = 0; index < models.length; index += 1) {
      if (
        index > 0 &&
        keys.length > 0 &&
        !models.slice(0, index).every((prevModel) =>
          coordinator.isModelTransientOverloaded(prevModel) ||
          keys.every((key) => coordinator.isChannelRpdBlocked(key, prevModel)),
        )
      ) {
        continue;
      }
      const cached = await readCache(cacheKeys[index], requestId, models[index], signal, bookId);
      const lookupDetails = {
        requestId,
        model: models[index],
        cacheKeyPrefix: cacheKeys[index].slice(0, 10),
        cachePurpose,
        hit: Boolean(cached),
      };
      if (cached) {
        log.tts('audio.cache.lookup', lookupDetails);
      } else {
        log.ttsDebug('audio.cache.lookup', lookupDetails);
      }
      if (cached && cached.size > 0) {
        log.tts('audio.request.cache-hit', {
          requestId,
          ...entryTraceMeta(),
          model: models[index],
          audioBytes: cached.size,
          audioMimeType: cached.type || undefined,
          durationMs: Date.now() - startedAt,
        });
        onModelSelected?.(models[index]);
        const cacheMetadata = getCachedAudioMetadata(cached);
        return {
          blob: cached,
          model: models[index],
          cached: true,
          ...(cacheMetadata.isCopyrightRewrite ? { isCopyrightRewrite: true } : {}),
          ...(cacheMetadata.rewriteTextLengthRatio ? { rewriteTextLengthRatio: cacheMetadata.rewriteTextLengthRatio } : {}),
        };
      }
    }
    if (scopedAliasKey) {
      const cachedByAlias = await readCache(scopedAliasKey, requestId, models[0], signal, bookId);
      if (cachedByAlias && cachedByAlias.size > 0) {
        log.tts('audio.cache.lookup', {
          requestId,
          model: models[0],
          cacheKeyPrefix: scopedAliasKey.slice(0, 18),
          cachePurpose,
          hit: true,
        });
        log.tts('audio.request.cache-hit', {
          requestId,
          ...entryTraceMeta(),
          model: models[0],
          audioBytes: cachedByAlias.size,
          audioMimeType: cachedByAlias.type || undefined,
          durationMs: Date.now() - startedAt,
        });
        onModelSelected?.(models[0]);
        const cacheMetadata = getCachedAudioMetadata(cachedByAlias);
        return {
          blob: cachedByAlias,
          model: models[0],
          cached: true,
          ...(cacheMetadata.isCopyrightRewrite ? { isCopyrightRewrite: true } : {}),
          ...(cacheMetadata.rewriteTextLengthRatio ? { rewriteTextLengthRatio: cacheMetadata.rewriteTextLengthRatio } : {}),
        };
      }
    }
  }
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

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
    totalKeys: keys.length,
    mode: settings.mode,
    ...(extra?.splitDepth ? { splitDepth: extra.splitDepth, subIndex: extra.subIndex } : {}),
  });

  const dispatchSynthesis = async (
    targetSegments: ReaderDialogueSegment[],
    targetSettings: ReaderTtsSettings,
    targetModels: string[],
    targetSourceText: string,
    isCopyrightRetryAttempt: boolean,
  ): Promise<{ blob: Blob; status: number; model: string }> => {
    const payload = buildTtsPayload(targetSegments, targetSettings);
    const effectiveStyle = buildEffectiveTtsStyle(targetSettings);
    const estimatedTokens = estimateTokens(targetSourceText, effectiveStyle, targetSegments.length);
    const { result: rawResult, model } = await coordinator.executeAcrossModels({
      keys: resolveKeys,
      models: targetModels,
      estimatedTokens,
      signal,
      requestId,
      priority,
      isFallbackModel: targetModels[0] !== PRIMARY_TTS_MODEL,
      onKeySelected: (_key, selectedModel) => {
        onModelSelected?.(selectedModel);
      },
      execute: async (key, selectedModel, attempt, state) => {
        const keyHash = fingerprintKey(key);
        const apiStartedAt = Date.now();
        const currentKeys = resolveKeys();
        const poolAvailability = coordinator.getKeyPoolAvailability(currentKeys, selectedModel, estimatedTokens);
        log.tts('api.request.start', {
          requestId,
          model: selectedModel,
          ...entryTraceMeta(),
          transport: Capacitor.isNativePlatform() ? 'capacitor-http' : 'server-proxy',
          keyHash,
          totalKeys: poolAvailability.totalKeys,
          availableKeysCount: poolAvailability.availableKeysCount,
          inFlightKeysCount: poolAvailability.inFlightKeysCount,
          activeConcurrency: Math.max(
            poolAvailability.inFlightKeysCount,
            coordinator.getActiveRequestCount(selectedModel),
          ),
          rpdBlockedUntil: state.rpdBlockedUntil || null,
          attempt,
          textCharacters: targetSourceText.length,
          estimatedTokens,
          rpmUsed: state.timestamps60s.length,
          tpmUsed: state.tokens60s.reduce((total, event) => total + event.tokens, 0),
          inFlight: state.inFlight,
          lastUsedAt: state.lastUsedAt,
          ...(isCopyrightRetryAttempt ? { isCopyrightRetry: true } : {}),
        });
        try {
          const response = await postApi('/api/gemini/tts', {
            model: selectedModel,
            content: payload.content,
            speechConfig: payload.speechConfig,
          }, key, signal);
          const audio = responseToAudioBlob(response.data);
          log.tts('api.request.success', {
            requestId,
            model: selectedModel,
            ...entryTraceMeta(),
            keyHash,
            status: response.status,
            audioBytes: audio.size,
            audioMimeType: audio.type,
            durationMs: Date.now() - apiStartedAt,
            ...(isCopyrightRetryAttempt ? { isCopyrightRetry: true } : {}),
          });
          return { blob: audio, status: response.status };
        } catch (error) {
          if (signal?.aborted || (error as Error)?.name === 'AbortError') {
            log.tts('api.request.aborted', {
              requestId,
              model: selectedModel,
              ...entryTraceMeta(),
              keyHash,
              durationMs: Date.now() - apiStartedAt,
            });
            throw error;
          }
          const errorStatus = (error as { status?: number }).status;
          const errorMessage = error instanceof Error ? error.message : String(error);
          if (errorStatus === 400 || isCopyrightRecitationError(error)) {
            log.tts('tts.api.http400', {
              event: 'tts.synthesis',
              status: errorStatus ?? 400,
              message: errorMessage,
              requestId,
              model: selectedModel,
              ...entryTraceMeta(),
              attempt,
              keyHash,
            });
          }
          if (isCopyrightRecitationError(error)) {
            log.tts('tts.copyright_blocked', {
              isCopyrightRetry: true,
              requestId,
              model: selectedModel,
              ...entryTraceMeta(),
              keyId: keyHash,
              keyHash,
              elapsedMs: Date.now() - apiStartedAt,
              retryAttempted: isCopyrightRetryAttempt,
            });
          }
          log.tts('api.request.failure', {
            requestId,
            model: selectedModel,
            ...entryTraceMeta(),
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
    return { ...rawResult, model };
  };

  try {
    let lastAttemptedModel = models[0];
    let recoveredFromPrimaryCopyright = false;
    let isCopyrightRewrite = forceCopyrightRewritten;
    let rewriteTextLengthRatio: number | undefined = extra?.rewriteTextLengthRatio;
    let synthOutput: { blob: Blob; status: number; model: string };

    const trackingExecuteModels = async (): Promise<{ blob: Blob; status: number; model: string }> => {
      const payload = buildTtsPayload(segments, settings);
      const effectiveStyle = buildEffectiveTtsStyle(settings);
      const estimatedTokens = estimateTokens(text, effectiveStyle, segments.length);
      const { result: rawResult, model } = await coordinator.executeAcrossModels({
        keys: resolveKeys,
        models,
        estimatedTokens,
        signal,
        requestId,
        priority,
        isFallbackModel: models[0] !== PRIMARY_TTS_MODEL,
        onKeySelected: (_key, selectedModel) => {
          lastAttemptedModel = selectedModel;
          onModelSelected?.(selectedModel);
        },
        execute: async (key, selectedModel, attempt, state) => {
          lastAttemptedModel = selectedModel;
          const keyHash = fingerprintKey(key);
          const apiStartedAt = Date.now();
          const currentKeys = resolveKeys();
          const poolAvailability = coordinator.getKeyPoolAvailability(currentKeys, selectedModel, estimatedTokens);
          log.tts('api.request.start', {
            requestId,
            model: selectedModel,
            ...entryTraceMeta(),
            transport: Capacitor.isNativePlatform() ? 'capacitor-http' : 'server-proxy',
            keyHash,
            totalKeys: poolAvailability.totalKeys,
            availableKeysCount: poolAvailability.availableKeysCount,
            inFlightKeysCount: poolAvailability.inFlightKeysCount,
            activeConcurrency: Math.max(
              poolAvailability.inFlightKeysCount,
              coordinator.getActiveRequestCount(selectedModel),
            ),
            rpdBlockedUntil: state.rpdBlockedUntil || null,
            attempt,
            textCharacters: text.length,
            estimatedTokens,
            rpmUsed: state.timestamps60s.length,
            tpmUsed: state.tokens60s.reduce((total, event) => total + event.tokens, 0),
            inFlight: state.inFlight,
            lastUsedAt: state.lastUsedAt,
          });
          try {
            const response = await postApi('/api/gemini/tts', {
              model: selectedModel,
              content: payload.content,
              speechConfig: payload.speechConfig,
            }, key, signal);
            const audio = responseToAudioBlob(response.data);
            log.tts('api.request.success', {
              requestId,
              model: selectedModel,
              ...entryTraceMeta(),
              keyHash,
              status: response.status,
              audioBytes: audio.size,
              audioMimeType: audio.type,
              durationMs: Date.now() - apiStartedAt,
            });
            return { blob: audio, status: response.status };
          } catch (error) {
            if (signal?.aborted || (error as Error)?.name === 'AbortError') {
              log.tts('api.request.aborted', {
                requestId,
                model: selectedModel,
                ...entryTraceMeta(),
                keyHash,
                durationMs: Date.now() - apiStartedAt,
              });
              throw error;
            }
            const errorStatus = (error as { status?: number }).status;
            const errorMessage = error instanceof Error ? error.message : String(error);
            if (errorStatus === 400 || isCopyrightRecitationError(error)) {
              log.tts('tts.api.http400', {
                event: 'tts.synthesis.retry',
                status: errorStatus ?? 400,
                message: errorMessage,
                requestId,
                model: selectedModel,
                ...entryTraceMeta(),
                attempt,
                keyHash,
              });
            }
            if (isCopyrightRecitationError(error)) {
              log.tts('tts.copyright_blocked', {
                isCopyrightRetry: true,
                requestId,
                model: selectedModel,
                ...entryTraceMeta(),
                keyId: keyHash,
                keyHash,
                elapsedMs: Date.now() - apiStartedAt,
                retryAttempted: forceCopyrightRewritten,
              });
            }
            log.tts('api.request.failure', {
              requestId,
              model: selectedModel,
              ...entryTraceMeta(),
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
      return { ...rawResult, model };
    };

    try {
      synthOutput = await trackingExecuteModels();
    } catch (initialError) {
      if (signal?.aborted || !isCopyrightRecitationError(initialError)) {
        throw initialError;
      }

      if (forceCopyrightRewritten) {
        log.tts('tts.copyright_retry.aborted', {
          isCopyrightRetry: true,
          requestId,
          model: lastAttemptedModel,
          ...entryTraceMeta(),
          elapsedMs: Date.now() - startedAt,
          abortReason: 'copyright_blocked',
          status: (initialError as { status?: number })?.status ?? 400,
        });
        throw new CopyrightRetryFailedError(
          initialError instanceof Error && initialError.message
            ? initialError.message
            : 'Không thể tạo âm thanh sau khi biên tập lại vì giới hạn bản quyền/trích dẫn.',
          'post_rewrite_tts_copyright_blocked',
          lastAttemptedModel,
          { cause: initialError },
        );
      }

      if (extra?.skipWholeChunkRewriteOn400) {
        throw new CopyrightRetryFailedError(
          initialError instanceof Error && initialError.message
            ? initialError.message
            : 'Đoạn hiện tại bị giới hạn bản quyền/trích dẫn (400).',
          'tts_copyright_blocked',
          lastAttemptedModel,
          { cause: initialError },
        );
      }

      recoveredFromPrimaryCopyright = lastAttemptedModel === PRIMARY_TTS_MODEL;
      let resolvedAfterCopyright: { blob: Blob; status: number; model: string };

      // Copyright/recitation: chuyển thẳng sang 3.5-flash-lite viết lại; không thử TTS lite trước rewrite.
      isCopyrightRewrite = true;
      let rewrittenSegments: ReaderDialogueSegment[];
      let rewrittenSettings: ReaderTtsSettings;
      let synthText: string;

      if (settings.mode === 'dialogue') {
        try {
          rewrittenSegments = await rewriteAndSegmentDialogueWithDepthEscalation(text, settings, signal, {
            requestId,
            chunkIndex,
            priority,
            deps,
          });
          rewrittenSettings = settings;
          synthText = rewrittenSegments.map((s) => s.text).join('\n');
        } catch (dialogueRewriteError) {
          if (
            signal?.aborted ||
            !(dialogueRewriteError instanceof CopyrightRetryFailedError) ||
            dialogueRewriteError.reason !== 'rewrite_guardrail_failed'
          ) {
            throw dialogueRewriteError;
          }
          log.tts('tts.copyright_rewrite_dialogue.fallback_single', {
            isCopyrightRetry: true,
            requestId,
            chunkIndex,
            reason: dialogueRewriteError.reason,
          });
          rewrittenSettings = {
            ...settings,
            mode: 'single',
            singleVoice: settings.narratorVoice || settings.singleVoice,
          };
          const rewrittenText = await rewriteChunkWithDepthEscalation(text, signal, {
            requestId,
            chunkIndex,
            priority,
            languageCode: settings.languageCode,
            deps,
          });
          rewrittenSegments = [{ speaker: 'Narrator', text: rewrittenText }];
          synthText = rewrittenText;
        }
      } else {
        const rewrittenText = await rewriteChunkWithDepthEscalation(text, signal, {
          requestId,
          chunkIndex,
          priority,
          languageCode: settings.languageCode,
          deps,
        });
        rewrittenSegments = [{ speaker: 'Narrator', text: rewrittenText }];
        rewrittenSettings = settings;
        synthText = rewrittenText;
      }
      rewriteTextLengthRatio = text.length > 0
        ? synthText.length / text.length
        : undefined;

      try {
        resolvedAfterCopyright = await dispatchSynthesis(
          rewrittenSegments,
          rewrittenSettings,
          [FALLBACK_TTS_MODEL],
          synthText,
          true,
        );
      } catch (postRewriteError) {
        if (signal?.aborted || (postRewriteError as Error)?.name === 'AbortError') {
          throw postRewriteError;
        }
        const status = (postRewriteError as { status?: number })?.status;
        if (status === 400 || isCopyrightRecitationError(postRewriteError)) {
          log.tts('tts.copyright_retry.aborted', {
            isCopyrightRetry: true,
            requestId,
            model: FALLBACK_TTS_MODEL,
            chunkIndex,
            elapsedMs: Date.now() - startedAt,
            abortReason: 'copyright_blocked',
            status: status ?? 400,
          });
          throw new CopyrightRetryFailedError(
            postRewriteError instanceof Error && postRewriteError.message
              ? postRewriteError.message
              : 'Không thể tạo âm thanh sau khi biên tập lại vì giới hạn bản quyền/trích dẫn.',
            'post_rewrite_tts_copyright_blocked',
            FALLBACK_TTS_MODEL,
            { cause: postRewriteError },
          );
        }
        throw postRewriteError;
      }

      synthOutput = resolvedAfterCopyright;
    }

    const model = synthOutput.model;
    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
    const compressionStartedAt = Date.now();
    const cacheResult = await compressBlob(synthOutput.blob, requestId, model, signal);
    const compressionDurationMs = Date.now() - compressionStartedAt;
    if (compressionDurationMs > 10_000) {
      log.warn('[Reader TTS] Nén audio OGG/M4A chậm bất thường (>10s):', {
        requestId,
        model,
        compressionDurationMs,
        audioBytes: synthOutput.blob.size,
      });
      log.tts('audio.cache.compress-slow', {
        requestId,
        model,
        compressionDurationMs,
        audioBytes: synthOutput.blob.size,
      });
    }
    const modelIndex = models.indexOf(model);
    if (modelIndex >= 0 && !extra?.skipCompression) {
      const targetCacheKeys = new Set<string>();
      targetCacheKeys.add(cacheKeys[modelIndex]);
      if (cacheKeys[0]) {
        targetCacheKeys.add(cacheKeys[0]);
      }
      if (scopedAliasKey) {
        targetCacheKeys.add(scopedAliasKey);
      }
      const exactModelAlias = buildScopedAliasKey(model);
      if (exactModelAlias) {
        targetCacheKeys.add(exactModelAlias);
      }

      const cacheWrite = Promise.all(
        Array.from(targetCacheKeys).map((cacheKey) =>
          writeCache(cacheKey, cacheResult.blob, Date.now(), {
            compressionAttempted: cacheResult.compressionAttempted,
            compressionError: cacheResult.compressionError,
            isCopyrightRewrite,
            rewriteTextLengthRatio,
          }, bookId, cachePurpose),
        ),
      ).then((results) => {
        const saved = results.some(Boolean);
        if (!saved) {
          if (requireCacheWrite) throw new Error('Không thể lưu cache âm thanh nghe thử.');
          return false;
        }
        log.tts('audio.cache.write', {
          requestId,
          model,
          cacheKeyPrefix: cacheKeys[modelIndex].slice(0, 10),
          cachePurpose,
          audioBytes: cacheResult.blob.size,
          audioMimeType: cacheResult.blob.type,
          bitrateKbps: READER_AUDIO_CACHE_BITRATE_KBPS,
          compressionDurationMs,
          compressionAttempted: cacheResult.compressionAttempted,
          ...(recoveredFromPrimaryCopyright || isCopyrightRewrite
            ? { isCopyrightRetry: true, cachedPrimaryAlias: true, isCopyrightRewrite }
            : {}),
          ...(cacheResult.compressionError ? { compressionError: cacheResult.compressionError } : {}),
        });
        return true;
      });
      if (awaitCacheWrite) await cacheWrite;
      else void cacheWrite.catch((error: unknown) => {
        log.error('[Reader TTS] Không thể hoàn tất lưu cache audio:', error);
      });
    }
    return {
      blob: cacheResult.blob,
      model,
      cached: false,
      ...(isCopyrightRewrite ? { isCopyrightRewrite: true } : {}),
      ...(rewriteTextLengthRatio ? { rewriteTextLengthRatio } : {}),
    };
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

export function buildEffectiveTtsStyle(
  settings: ReaderTtsSettings,
  voiceId?: string,
  speakerRole: ReaderTtsSpeakerRole = 'single',
): string {
  const targetVoiceId = voiceId || (settings.mode === 'dialogue' ? settings.narratorVoice : settings.singleVoice);
  if (settings.languageCode && settings.languageCode !== 'vi') {
    const langName = LANGUAGE_NATIVE_PROMPT_NAMES[settings.languageCode] || 'the original language';
    return `Natural, clear, expressive audiobook narration in ${langName}. Warm, steady pacing, accurate native pronunciation, and natural pauses between sentences and paragraphs.`;
  }
  const voice = READER_TTS_VOICES.find((item) => item.id === targetVoiceId);
  const rawStylePrompt = settings.stylePrompt?.trim() || getTtsVoicePreset(settings.presetId).stylePrompt;
  const sanitizedBaseStyle = rawStylePrompt
    .replace(/(?:không|cấm)\s*(?:pha|lẫn)\s*giọng[^.,;]*[.,;]?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (speakerRole === 'character') {
    const tonePart = voice ? `Âm sắc ${voice.tone}.` : 'Âm sắc tự nhiên, truyền cảm.';
    const characterBody = `${tonePart} Phát âm tròn vành rõ chữ chuẩn Hà Nội, biểu cảm đối đáp tự nhiên đúng vai nhân vật, không đọc cứng như phát thanh viên.`;
    return clampTtsStyleWithLocks(
      HANOI_ACCENT_CHARACTER_PREFIX,
      characterBody,
      HANOI_ACCENT_LOCK_SUFFIX,
    );
  }

  const toneDesc = voice ? `${voice.tone}` : 'truyền cảm, ấm áp';
  const normalizedBase = sanitizedBaseStyle.replace(/[.]+$/g, '');
  const narratorBody = normalizedBase
    ? `${normalizedBase}. Âm sắc ${toneDesc}, tròn vành rõ chữ, thanh điệu chuẩn xác.`
    : `Âm sắc ${toneDesc}, phát âm tròn vành rõ chữ, thanh điệu chuẩn xác.`;
  return clampTtsStyleWithLocks(
    HANOI_ACCENT_LOCK_PREFIX,
    narratorBody,
    HANOI_ACCENT_LOCK_SUFFIX,
  );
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

export function ensureCompleteChunkEndingForSpeech(rawText: string): string {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return '';
  const match = trimmed.match(/^(.*?)([\"”’»\)\]」』》']*)$/);
  const body = (match?.[1] ?? trimmed).trimEnd();
  const closers = match?.[2] ?? '';
  if (!body) return trimmed;
  if (/[.!?\u2026。！？]$/.test(body)) {
    return `${body}${closers}`;
  }
  const isCjkOnly =
    !/[A-Za-zÀ-ỹ]/.test(body) &&
    /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF]/.test(body);
  const terminalMark = isCjkOnly ? '。' : '.';
  if (/[,;:–—\-、，；：]$/.test(body)) {
    return `${body.replace(/[,;:–—\-、，；：\s]+$/, terminalMark)}${closers}`;
  }
  return `${body}${terminalMark}${closers}`;
}

function buildTtsPayload(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
): { content: Array<Record<string, unknown>>; speechConfig: Array<Record<string, string>> | Record<string, unknown> } {
  const resolvedDialogue = resolveReaderTtsDialogue(segments, settings);
  segments = resolvedDialogue.segments;
  settings = resolvedDialogue.settings;
  const multiSpeaker = settings.mode === 'dialogue';
  const speakers = Array.from(new Set(segments.map((segment) => segment.speaker)));
  const voiceFor = (speaker: ReaderDialogueSegment['speaker']) => {
    if (speaker === 'Character1' || speaker === 'Character2') return settings.character1Voice;
    return settings.narratorVoice;
  };
  const toApiSpeaker = (speaker: ReaderDialogueSegment['speaker']) =>
    speaker === 'Character1' || speaker === 'Character2' ? 'Character 1' : 'Narrator';
  const lastSegmentIndex = segments.length - 1;
  const content = segments.map((segment, index) => {
    const speakerVoice = multiSpeaker ? voiceFor(segment.speaker) : settings.singleVoice;
    const speakerRole: ReaderTtsSpeakerRole = !multiSpeaker
      ? 'single'
      : segment.speaker === 'Narrator'
        ? 'narrator'
        : 'character';
    const effectiveStyle = buildEffectiveTtsStyle(settings, speakerVoice, speakerRole);
    const segmentText =
      index === lastSegmentIndex ? ensureCompleteChunkEndingForSpeech(segment.text) : segment.text;
    return {
      type: 'text',
      text: segmentText,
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
    text?: unknown;
    promptFeedback?: { blockReason?: unknown };
    candidates?: Array<{
      finishReason?: unknown;
      content?: { parts?: Array<{ text?: unknown }> };
    }>;
    segments?: unknown;
  } | null;

  const blockReason = response?.promptFeedback?.blockReason;
  if (typeof blockReason === 'string' && blockReason.trim()) {
    const upper = blockReason.trim().toUpperCase();
    if (upper === 'RECITATION') {
      throw classifyTtsApiError(400, {
        error: 'Google AI từ chối phân vai/biên tập vì nội dung trùng khớp tài liệu bản quyền/trích dẫn (RECITATION).',
        failureKind: 'NON_RETRYABLE',
        copyrightRecitation: true,
      });
    }
  }

  const candidate = response?.candidates?.[0];
  const finishReason = candidate?.finishReason;
  if (typeof finishReason === 'string' && finishReason.trim()) {
    const upper = finishReason.trim().toUpperCase();
    if (upper === 'RECITATION') {
      throw classifyTtsApiError(400, {
        error: 'Google AI từ chối phân vai/biên tập vì nội dung trùng khớp tài liệu bản quyền/trích dẫn (RECITATION).',
        failureKind: 'NON_RETRYABLE',
        copyrightRecitation: true,
      });
    }
  }

  const textContent =
    typeof response?.text === 'string'
      ? response.text
      : candidate?.content?.parts?.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  let raw = response?.segments;
  if (!raw && textContent) {
    const unquoted = textContent.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    raw = parseJson(unquoted)?.segments ?? parseJson(textContent)?.segments;
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const value = item as { speaker?: unknown; text?: unknown };
    if (typeof value.text !== 'string' || !value.text.trim()) return [];
    const speaker = value.speaker === 'Character1' ||
      value.speaker === 'Character 1' ||
      value.speaker === 'Character2' ||
      value.speaker === 'Character 2'
      ? 'Character1'
      : 'Narrator';
    return [{ speaker, text: value.text.trim() }];
  });
}

function responseToAudioBlob(data: unknown): Blob {
  if (!data || typeof data !== 'object') {
    throw new Error('Gemini TTS không trả về dữ liệu âm thanh hợp lệ (phản hồi rỗng).');
  }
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

export async function postReaderApi(
  path: string,
  body: Record<string, unknown>,
  apiKey: string,
  signal?: AbortSignal,
): Promise<ApiResponse> {
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  const safeBody = body && typeof body === 'object' ? body : {};
  const serverKey = isServerKeyToken(apiKey);
  const apiBase = getGeminiApiBaseUrl();
  const isSegmentPath = path.endsWith('/segment');
  const isGeneratePath = path.endsWith('/generate');
  const isTextGenerationPath = isSegmentPath || isGeneratePath;
  const requestTimeoutMs = isTextGenerationPath ? 60_000 : 75_000;
  beginNetworkTransfer();
  recordNetworkActivity();
  try {
    if (Capacitor.isNativePlatform() && (!serverKey && !apiBase)) {
      const url = isTextGenerationPath
        ? `https://generativelanguage.googleapis.com/v1beta/models/${String(safeBody.model || PRIMARY_TTS_MODEL)}:generateContent`
        : 'https://generativelanguage.googleapis.com/v1beta/interactions';
      let nativeData: Record<string, unknown>;
      if (isGeneratePath) {
        const rawConfig =
          safeBody.config && typeof safeBody.config === 'object' && !Array.isArray(safeBody.config)
            ? (safeBody.config as Record<string, unknown>)
            : {};
        const { systemInstruction: rawSystemInstruction, ...generationConfig } = rawConfig;
        const contentsPayload =
          typeof safeBody.contents === 'string'
            ? [{ parts: [{ text: safeBody.contents }] }]
            : safeBody.contents;
        nativeData = {
          ...(typeof rawSystemInstruction === 'string' && rawSystemInstruction.trim()
            ? { systemInstruction: { parts: [{ text: rawSystemInstruction }] } }
            : {}),
          contents: contentsPayload,
          ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
        };
      } else if (isSegmentPath) {
        nativeData = {
          systemInstruction: {
            parts: [{ text: String(safeBody.systemInstruction || '') }],
          },
          contents: [{ parts: [{ text: String(safeBody.prompt || '') }] }],
          generationConfig: safeBody.generationConfig,
        };
      } else {
        nativeData = {
          model: safeBody.model || PRIMARY_TTS_MODEL,
          input: [{ type: 'user_input', content: safeBody.content }],
          response_format: { type: 'audio' },
          generation_config: { speech_config: safeBody.speechConfig },
        };
      }
      const response = await awaitWithTimeoutAndAbort(
        CapacitorHttp.post({
          url,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          data: nativeData,
          connectTimeout: 18_000,
          readTimeout: requestTimeoutMs,
        }),
        requestTimeoutMs + 3_000,
        `Quá thời gian phản hồi từ máy chủ Gemini (${Math.round((requestTimeoutMs + 3000) / 1000)}s timeout).`,
        signal,
      );
      if (!response || !Number.isFinite(Number(response.status))) {
        throw new Error('Gemini TTS trả về phản hồi native rỗng.');
      }
      if (response.status > 0) recordNetworkActivity();
      if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      const responseData =
        typeof response?.data === 'string'
          ? parseJson(response.data) || response.data
          : response?.data ?? null;
      if (response.status < 200 || response.status >= 300) {
        throw classifyTtsApiError(response.status, responseData, response.headers as Record<string, string> | undefined);
      }
      return { ok: true, status: response.status, headers: response.headers as Record<string, string>, data: responseData };
    }

    if (Capacitor.isNativePlatform()) {
      if (!apiBase) {
        throw new Error('Không thể dùng Gemini Key máy chủ trên Android khi chưa cấu hình VITE_API_BASE_URL.');
      }
      const requestBody = { ...safeBody };
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (serverKey) requestBody.keySlotIndex = resolveServerKeySlot(apiKey);
      else if (apiKey.trim()) headers['x-gemini-api-key'] = apiKey.trim();
      const response = await awaitWithTimeoutAndAbort(
        CapacitorHttp.post({
          url: `${apiBase}${path}`,
          headers,
          data: requestBody,
          connectTimeout: 18_000,
          readTimeout: requestTimeoutMs,
        }),
        requestTimeoutMs + 3_000,
        `Quá thời gian phản hồi từ máy chủ Gemini proxy (${Math.round((requestTimeoutMs + 3000) / 1000)}s timeout).`,
        signal,
      );
      if (!response || !Number.isFinite(Number(response.status))) {
        throw new Error('Gemini TTS proxy trả về phản hồi native rỗng.');
      }
      if (response.status > 0) recordNetworkActivity();
      if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      const data =
        typeof response?.data === 'string'
          ? parseJson(response.data) || response.data
          : response?.data ?? null;
      if (response.status < 200 || response.status >= 300) {
        throw classifyTtsApiError(response.status, data, response.headers as Record<string, string> | undefined);
      }
      return { ok: true, status: response.status, headers: response.headers as Record<string, string>, data };
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), requestTimeoutMs);
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const requestBody = { ...safeBody };
    if (serverKey) {
      requestBody.keySlotIndex = resolveServerKeySlot(apiKey);
    } else if (apiKey.trim()) {
      headers['x-gemini-api-key'] = apiKey.trim();
    }
    try {
      const response = await fetch(`${apiBase}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      if (!response) {
        throw new Error('Gemini TTS không trả về response.');
      }
      if (response.status > 0) recordNetworkActivity();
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
  } finally {
    endNetworkTransfer();
  }
}

function estimateTokens(text: string, style = '', segmentCount = 1): number {
  const normalizedSegments = Math.max(1, segmentCount);
  const textTokens = Math.ceil(text.length / 2.7);
  const styleTokens = Math.ceil(style.length / 3);
  const segmentOverhead = (normalizedSegments - 1) * 15;
  return textTokens + styleTokens + segmentOverhead + 350;
}

export interface ReaderTtsCacheIdentityScope {
  bookId?: string;
  unitId?: string;
  chunkIndex?: number;
  parentChunkIndex?: number;
  splitDepth?: number;
  subIndex?: number;
  rewriteVersion?: number;
  textHash?: string;
  mode?: ReaderTtsSettings['mode'];
  singleVoice?: string;
  narratorVoice?: string;
  character1Voice?: string;
  character2Voice?: string;
  presetId?: string;
  styleHash?: string;
  model?: string;
  cachePurpose?: ReaderAudioCachePurpose;
  languageCode?: BookLanguageCode;
}

export function formatAudioBookChunkCacheKey(
  bookIdOrScope: string | (ReaderTtsCacheIdentityScope & { bookId: string; chunkIndex: number }),
  chunkIndex?: number,
): string {
  if (typeof bookIdOrScope === 'string') {
    return `audiobook-chunk:${bookIdOrScope}:${chunkIndex ?? 0}`;
  }
  const scope = bookIdOrScope;
  const voiceKey = scope.mode === 'dialogue'
    ? `d:${scope.narratorVoice || '-'}:${scope.character1Voice || '-'}:${scope.character2Voice || '-'}`
    : `s:${scope.singleVoice || '-'}`;
  const parent = scope.parentChunkIndex ?? scope.chunkIndex ?? 0;
  const baseParts = [
    'audiobook-chunk:v3',
    scope.bookId,
    scope.unitId || '-',
    String(parent),
    String(scope.splitDepth ?? 0),
    String(scope.subIndex ?? 0),
    String(scope.rewriteVersion ?? 0),
    scope.textHash || '-',
    voiceKey,
    scope.presetId || '-',
    scope.styleHash || '-',
    scope.model || '-',
    scope.cachePurpose || 'online',
  ];
  if (scope.languageCode && scope.languageCode !== 'vi') {
    baseParts.push(scope.languageCode);
  }
  return baseParts.join(':');
}

export async function computeTtsStylePromptHash(
  settings: { stylePrompt?: string; presetId?: string },
): Promise<string> {
  const stylePrompt = settings.stylePrompt?.trim() || getTtsVoicePreset(settings.presetId).stylePrompt;
  return hashText(stylePrompt);
}

export async function createReaderTtsAudioCacheKey(
  text: string,
  settings: ReaderTtsSettings,
  model: string,
  cachePurpose: ReaderAudioCachePurpose = 'online',
  scope?: ReaderTtsCacheIdentityScope,
): Promise<string> {
  const stylePromptHash = await computeTtsStylePromptHash(settings);
  const stableChunkIndex = scope?.parentChunkIndex ?? scope?.chunkIndex;
  const languageCode = scope?.languageCode || settings.languageCode;
  const isEdgeModel = model.startsWith('edge-tts');
  const source = JSON.stringify({
    cacheVersion: 7,
    cachePurpose,
    cacheCodec: isEdgeModel ? 'mp3' : READER_AUDIO_CACHE_CODEC,
    cacheBitrateKbps: isEdgeModel ? EDGE_TTS_BITRATE_KBPS : READER_AUDIO_CACHE_BITRATE_KBPS,
    dialogueModel: DIALOGUE_MODEL,
    dialoguePromptVersion: 4,
    text: text.replace(/\s+/g, ' ').trim(),
    ...(scope?.bookId ? { bookId: scope.bookId } : {}),
    ...(scope?.unitId ? { unitId: scope.unitId } : {}),
    ...(stableChunkIndex !== undefined ? { chunkIndex: stableChunkIndex } : {}),
    ...(scope?.parentChunkIndex !== undefined ? { parentChunkIndex: scope.parentChunkIndex } : {}),
    ...(scope?.splitDepth !== undefined ? { splitDepth: scope.splitDepth } : {}),
    ...(scope?.subIndex !== undefined ? { subIndex: scope.subIndex } : {}),
    ...(scope?.rewriteVersion !== undefined ? { rewriteVersion: scope.rewriteVersion } : {}),
    ...(scope?.textHash ? { textHash: scope.textHash } : {}),
    ...(languageCode && languageCode !== 'vi' ? { languageCode } : {}),
    presetId: settings.presetId || DEFAULT_TTS_VOICE_PRESET.id,
    voiceName: isEdgeModel
      ? (settings.mode === 'dialogue' ? settings.edgeNarratorVoice : settings.edgeSingleVoice)
      : (settings.mode === 'dialogue' ? settings.narratorVoice : settings.singleVoice),
    voiceNames: {
      narrator: isEdgeModel ? settings.edgeNarratorVoice : settings.narratorVoice,
      character1: isEdgeModel ? settings.edgeCharacter1Voice : settings.character1Voice,
      character2: isEdgeModel ? settings.edgeCharacter1Voice : settings.character2Voice,
    },
    mode: settings.mode,
    region: settings.region,
    singleVoice: settings.singleVoice,
    narratorVoice: settings.narratorVoice,
    character1Voice: settings.character1Voice,
    character2Voice: settings.character2Voice,
    ...(isEdgeModel ? {
      edgeSingleVoice: settings.edgeSingleVoice,
      edgeNarratorVoice: settings.edgeNarratorVoice,
      edgeCharacter1Voice: settings.edgeCharacter1Voice,
    } : {}),
    stylePromptHash,
    model,
  });
  return hashText(source);
}

async function hashText(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
  }
  const laneReleasePromise = promise.then(() => undefined, () => undefined);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      const error = new Error('Đã hủy yêu cầu đọc sách.');
      error.name = 'AbortError';
      (error as Error & { laneReleasePromise: Promise<void> }).laneReleasePromise = laneReleasePromise;
      reject(error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function awaitWithTimeoutAndAbort<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
  }
  const laneReleasePromise = promise.then(() => undefined, () => undefined);
  return new Promise<T>((resolve, reject) => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const error = new Error('Đã hủy yêu cầu đọc sách.');
      error.name = 'AbortError';
      (error as Error & { laneReleasePromise: Promise<void> }).laneReleasePromise = laneReleasePromise;
      reject(error);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timerId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const timeoutError = new Error(timeoutMessage);
        timeoutError.name = 'TimeoutError';
        (timeoutError as { status?: number }).status = 408;
        (timeoutError as Error & { laneReleasePromise: Promise<void> }).laneReleasePromise = laneReleasePromise;
        reject(timeoutError);
      }, timeoutMs);
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function readCachedAudio(
  key: string,
  requestId: string,
  model: string,
  signal?: AbortSignal,
  bookId?: string,
): Promise<Blob | null> {
  if (signal?.aborted) {
    throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  }
  try {
    const database = await awaitWithAbortSignal(getAudioDatabase(), signal);
    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
    return await new Promise((resolve, reject) => {
      const request = database.transaction(AUDIO_STORE_NAME, 'readonly')
        .objectStore(AUDIO_STORE_NAME).get(key);
      request.onsuccess = () => {
        if (signal?.aborted) {
          reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
          return;
        }
        const record = request.result as CachedAudio | undefined;
        if (!record) {
          resolve(null);
          return;
        }
        if (isReaderTtsAudioCacheExpired(record.createdAt, record.cachePurpose)) {
          const transaction = database.transaction(AUDIO_STORE_NAME, 'readwrite');
          transaction.objectStore(AUDIO_STORE_NAME).delete(key);
          transaction.oncomplete = () => resolve(null);
          transaction.onerror = () => reject(transaction.error || new Error('Không xóa được cache âm thanh hết hạn.'));
          transaction.onabort = () => reject(transaction.error || new Error('Không xóa được cache âm thanh hết hạn.'));
          return;
        }
        if (!record.blob) {
          resolve(null);
          return;
        }
        cachedAudioMetadata.set(record.blob, {
          ...(typeof record.isCopyrightRewrite === 'boolean'
            ? { isCopyrightRewrite: record.isCopyrightRewrite }
            : {}),
          ...(typeof record.rewriteTextLengthRatio === 'number'
            ? { rewriteTextLengthRatio: record.rewriteTextLengthRatio }
            : {}),
        });
        void (async () => {
          if (bookId) await addCachedAudioBookOwner(database, key, bookId);
          if (record.compressionAttempted || /audio\/(ogg|opus|mp4|aac|mpeg|mp3)/i.test(record.blob.type)) {
            return record.blob;
          }
          const migrated = await compressAudioCacheBlob(record.blob, requestId, model, signal);
          if (migrated.blob !== record.blob || migrated.compressionAttempted) {
            const saved = await writeCachedAudio(key, migrated.blob, record.createdAt, {
              compressionAttempted: migrated.compressionAttempted,
              compressionError: migrated.compressionError,
              isCopyrightRewrite: record.isCopyrightRewrite,
              rewriteTextLengthRatio: record.rewriteTextLengthRatio,
            }, bookId, record.cachePurpose);
            if (saved && migrated.blob !== record.blob) {
              cachedAudioMetadata.set(migrated.blob, {
                ...(typeof record.isCopyrightRewrite === 'boolean'
                  ? { isCopyrightRewrite: record.isCopyrightRewrite }
                  : {}),
                ...(typeof record.rewriteTextLengthRatio === 'number'
                  ? { rewriteTextLengthRatio: record.rewriteTextLengthRatio }
                  : {}),
              });
              log.tts('audio.cache.migrated', {
                requestId,
                model,
                cacheKeyPrefix: key.slice(0, 10),
                audioBytesBefore: record.blob.size,
                audioBytesAfter: migrated.blob.size,
              });
            }
          }
          return migrated.blob;
        })().then(resolve, reject);
      };
      request.onerror = () => reject(request.error || new Error('Không đọc được cache âm thanh.'));
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    log.warn('[Reader TTS] Không thể đọc cache audio:', error);
    log.tts('audio.cache.read-failure', {
      cacheKeyPrefix: key.slice(0, 10),
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function readReaderTtsCachedAudio(
  key: string,
  requestId: string = createRequestId(),
  model: string = PRIMARY_TTS_MODEL,
  signal?: AbortSignal,
  bookId?: string,
): Promise<Blob | null> {
  return readCachedAudio(key, requestId, model, signal, bookId);
}

async function writeCachedAudio(
  key: string,
  blob: Blob,
  createdAt = Date.now(),
  compressionMeta?: {
    compressionAttempted?: boolean;
    compressionError?: string;
    isCopyrightRewrite?: boolean;
    rewriteTextLengthRatio?: number;
  },
  bookId?: string,
  cachePurpose: ReaderAudioCachePurpose = 'online',
): Promise<boolean> {
  try {
    await requestPersistentAudioStorage(key);
    const database = await getAudioDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(AUDIO_STORE_NAME, 'readwrite');
      const store = transaction.objectStore(AUDIO_STORE_NAME);
      const getRequest = store.get(key);
      getRequest.onsuccess = () => {
        const existing = getRequest.result as CachedAudio | undefined;
        const existingBookIds = Array.isArray(existing?.bookIds)
          ? existing.bookIds.filter((ownerId): ownerId is string => typeof ownerId === 'string')
          : [];
        const bookIds = new Set(existingBookIds);
        if (bookId) bookIds.add(bookId);
        const record: CachedAudio = {
          key,
          blob,
          createdAt,
          cachePurpose,
          ...(bookIds.size > 0 ? { bookIds: [...bookIds] } : {}),
          ...(compressionMeta?.compressionAttempted ? { compressionAttempted: true } : {}),
          ...(compressionMeta?.compressionError ? { compressionError: compressionMeta.compressionError } : {}),
          ...(typeof compressionMeta?.isCopyrightRewrite === 'boolean'
            ? { isCopyrightRewrite: compressionMeta.isCopyrightRewrite }
            : typeof existing?.isCopyrightRewrite === 'boolean'
              ? { isCopyrightRewrite: existing.isCopyrightRewrite }
              : {}),
          ...(typeof compressionMeta?.rewriteTextLengthRatio === 'number'
            ? { rewriteTextLengthRatio: compressionMeta.rewriteTextLengthRatio }
            : typeof existing?.rewriteTextLengthRatio === 'number'
              ? { rewriteTextLengthRatio: existing.rewriteTextLengthRatio }
              : {}),
        };
        store.put(record);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Không ghi được cache âm thanh.'));
      transaction.onabort = () => reject(transaction.error || new Error('Không ghi được cache âm thanh.'));
    });
    return true;
  } catch (error) {
    log.warn('[Reader TTS] Không thể lưu cache audio:', error);
    log.tts('audio.cache.write-failure', {
      cacheKeyPrefix: key.slice(0, 10),
      audioBytes: blob.size,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function requestPersistentAudioStorage(cacheKey: string): Promise<void> {
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
    if (!audioStoragePersistencePromise) {
      audioStoragePersistencePromise = Promise.resolve();
      log.debug('[Reader TTS] Android WebView không cấp navigator.storage.persist(); AudioBook offline đã lưu trực tiếp qua Android SAF.');
    }
    return audioStoragePersistencePromise;
  }
  if (typeof navigator === 'undefined' || !navigator.storage?.persist) {
    return Promise.resolve();
  }
  if (!audioStoragePersistencePromise) {
    audioStoragePersistencePromise = (async () => {
      try {
        const alreadyPersistent = await navigator.storage.persisted();
        if (!alreadyPersistent && !(await navigator.storage.persist())) {
          log.ttsDebug('audio.cache.persistence-not-granted', {
            cacheKeyPrefix: cacheKey.slice(0, 10),
          });
        }
      } catch (error) {
        log.warn('[Reader TTS] Không thể yêu cầu lưu cache bền vững:', error);
      }
    })();
  }
  return audioStoragePersistencePromise;
}

async function addCachedAudioBookOwner(
  database: IDBDatabase,
  key: string,
  bookId: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(AUDIO_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(AUDIO_STORE_NAME);
    const request = store.get(key);
    request.onsuccess = () => {
      const record = request.result as CachedAudio | undefined;
      if (!record) return;
      const bookIds = Array.isArray(record.bookIds)
        ? record.bookIds.filter((ownerId): ownerId is string => typeof ownerId === 'string')
        : [];
      if (bookIds.includes(bookId)) return;
      store.put({ ...record, bookIds: [...bookIds, bookId] });
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Không gắn được cache với ebook.'));
    transaction.onabort = () => reject(transaction.error || new Error('Không gắn được cache với ebook.'));
  });
}

export async function deleteReaderTtsCacheForBooks(bookIds: string[]): Promise<void> {
  const deletedBookIds = new Set(bookIds.filter(Boolean));
  if (deletedBookIds.size === 0) return;
  const database = await getAudioDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(AUDIO_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(AUDIO_STORE_NAME);
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as CachedAudio;
      const ownerBookIds = Array.isArray(record.bookIds)
        ? record.bookIds.filter((bookId): bookId is string => typeof bookId === 'string')
        : [];
      if (ownerBookIds.some((bookId) => deletedBookIds.has(bookId))) {
        const remainingBookIds = ownerBookIds.filter((bookId) => !deletedBookIds.has(bookId));
        if (remainingBookIds.length > 0) {
          cursor.update({ ...record, bookIds: remainingBookIds });
        } else {
          cursor.delete();
        }
      }
      cursor.continue();
    };
    request.onerror = () => reject(request.error || new Error('Không thể quét cache TTS của sách đã xóa.'));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Không thể dọn cache TTS của sách đã xóa.'));
    transaction.onabort = () => reject(transaction.error || new Error('Không thể dọn cache TTS của sách đã xóa.'));
  });
}

function getAudioDatabase(): Promise<IDBDatabase> {
  if (audioDatabasePromise) return audioDatabasePromise;
  audioDatabasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(AUDIO_DB_NAME, 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(AUDIO_STORE_NAME)) {
        const store = database.createObjectStore(AUDIO_STORE_NAME, { keyPath: 'key' });
        store.createIndex('createdAt', 'createdAt');
      } else {
        const store = request.transaction?.objectStore(AUDIO_STORE_NAME);
        if (store && !store.indexNames.contains('createdAt')) {
          store.createIndex('createdAt', 'createdAt');
        }
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      void pruneExpiredCachedAudio(database).then(
        () => resolve(database),
        (error: unknown) => {
          log.tts('audio.cache.cleanup-failure', {
            message: error instanceof Error ? error.message : String(error),
          });
          resolve(database);
        },
      );
    };
    request.onerror = () => reject(request.error || new Error('Không mở được cache audio.'));
  });
  return audioDatabasePromise;
}

async function pruneExpiredCachedAudio(database: IDBDatabase): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(AUDIO_STORE_NAME, 'readwrite');
    const cutoff = Date.now() - READER_ONLINE_AUDIO_CACHE_TTL_MS;
    const request = transaction.objectStore(AUDIO_STORE_NAME)
      .index('createdAt')
      .openCursor(IDBKeyRange.upperBound(cutoff));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const record = cursor.value as CachedAudio;
      if (isReaderTtsAudioCacheExpired(record.createdAt, record.cachePurpose)) {
        cursor.delete();
      }
      cursor.continue();
    };
    request.onerror = () => reject(request.error || new Error('Không quét được cache âm thanh hết hạn.'));
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('Không dọn được cache âm thanh hết hạn.'));
    transaction.onabort = () => reject(transaction.error || new Error('Không dọn được cache âm thanh hết hạn.'));
  });
}

async function compressAudioCacheBlob(
  blob: Blob,
  requestId: string,
  model: string,
  signal?: AbortSignal,
): Promise<{ blob: Blob; compressionAttempted: boolean; compressionError?: string }> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return { blob, compressionAttempted: false };
  }
  if (/audio\/(ogg|opus|mp4|aac|mpeg|mp3)/i.test(blob.type)) {
    return { blob, compressionAttempted: true };
  }

  try {
    const packaged = await defaultAudioPackager.packageBlob(blob, {
      targetBitrateKbps: READER_AUDIO_CACHE_BITRATE_KBPS,
      targetCodec: READER_AUDIO_CACHE_CODEC,
      fallbackBitrateKbps: READER_AUDIO_CACHE_BITRATE_KBPS,
      signal,
    });
    return {
      blob: packaged.blob,
      compressionAttempted: true,
      ...(packaged.fallbackReason ? { compressionError: packaged.fallbackReason } : {}),
    };
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    const message = error instanceof Error ? error.message : String(error);
    log.tts('audio.cache.compress-failure', {
      requestId,
      model,
      audioBytes: blob.size,
      message,
    });
    return { blob, compressionAttempted: true, compressionError: message };
  }
}

function parseJson(value: string): Record<string, unknown> | null {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function createRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function asReaderError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  return new Error(fallback);
}
