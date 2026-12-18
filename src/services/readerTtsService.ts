import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { getEffectiveGeminiKeys, getGeminiApiBaseUrl, isServerKeyToken } from './geminiService';
import { chunkReaderText } from './readerTextChunker';
import {
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  ORDERED_TTS_MODELS,
  PRIMARY_TTS_MODEL,
  TtsApiCoordinator,
  classifyTtsApiError,
  geminiApiCoordinator,
  fingerprintKey,
  isCopyrightRecitationError,
  type GeminiRequestPriority,
  type TtsClassifiedApiError,
  type TtsQuotaKind,
} from './readerTtsCoordinator';
import { normalizeForSpeech } from './textSanitizer';
import { defaultAudioPackager } from './audioPackager';
import { beginNetworkTransfer, endNetworkTransfer, recordNetworkActivity } from './networkService';
import { log } from '../utils/logger';
import {
  DEFAULT_TTS_VOICE_PRESET,
  getTtsVoicePreset,
  TTS_VOICE_PRESETS,
} from '../config/ttsVoicePresets';

const SETTINGS_STORAGE_KEY = 'khosach_reader_tts_settings_v1';
const AUDIO_DB_NAME = 'khosach-reader-audio';
const AUDIO_STORE_NAME = 'audio';
export const READER_ONLINE_AUDIO_CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const READER_AUDIO_CACHE_CODEC = 'opus' as const;
export const READER_AUDIO_CACHE_BITRATE_KBPS = 24;

const ttsCoordinator = geminiApiCoordinator;
ttsCoordinator.setEventHandler((event, details) => {
  if (typeof details.requestId !== 'string') return;
  if (event === 'dispatch.waiting-for-jitter' || event === 'quota.waiting-for-slot') {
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
  region: ReaderTtsRegion;
  presetId: string;
  presetManuallySelected: boolean;
  stylePrompt: string;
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

export function buildReaderDialogueSystemInstruction(settings: ReaderTtsSettings): string {
  const preset = getTtsVoicePreset(settings.presetId);
  const stylePrompt = settings.stylePrompt?.trim() ? settings.stylePrompt : preset.stylePrompt;
  return [
    'Bạn là biên tập viên phân vai cho sách nói tiếng Việt.',
    `Preset giọng đọc: ${preset.name} (${preset.id}).`,
    'Tuân thủ đầy đủ định hướng văn phong dưới đây khi xác định người dẫn chuyện, nhân vật và cách xưng hô. Không rút gọn, diễn giải lại hoặc bỏ qua định hướng này:',
    stylePrompt,
    'Giữ nguyên tuyệt đối nội dung và thứ tự câu chữ; chế độ hội thoại chỉ dùng Narrator và Character 1 (nhân vật chính), chỉ gán Character 1 khi có dấu hiệu lời nói rõ ràng.',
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
  presetId: DEFAULT_TTS_VOICE_PRESET.id,
  presetManuallySelected: false,
  stylePrompt: DEFAULT_TTS_VOICE_PRESET.stylePrompt,
  singleVoice: DEFAULT_TTS_VOICE_PRESET.singleVoice,
  characterVoice: DEFAULT_TTS_VOICE_PRESET.characterVoices[0],
  stylePreset: 'night-vov',
  narratorVoice: DEFAULT_TTS_VOICE_PRESET.narratorVoice,
  character1Voice: DEFAULT_TTS_VOICE_PRESET.characterVoices[0],
  character2Voice: DEFAULT_TTS_VOICE_PRESET.characterVoices[1],
  style: READER_TTS_DEFAULT_STYLE,
};

export const COPYRIGHT_REWRITE_TEMPERATURE = 0.75;
export const COPYRIGHT_REWRITE_MIN_WORD_RATIO = 0.65;

export const COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION = [
  'Bạn là biên tập viên chuẩn hóa văn bản tiếng Việt chuyên dụng cho hệ thống đọc thành tiếng (Text-to-Speech).',
  'Nhiệm vụ của bạn là diễn đạt lại đoạn văn bản đầu vào theo văn phong tự nhiên, dễ nghe khi đọc thành tiếng, sao cho khác biệt về mặt cấu trúc câu và cách dùng từ so với bản gốc nhưng vẫn bảo toàn trọn vẹn 100% nội dung.',
  '',
  'QUY TẮC BẮT BUỘC:',
  '1. Bảo toàn tuyệt đối thông tin: Giữ nguyên toàn bộ tình tiết, hành động, cảm xúc, tên riêng nhân vật, địa danh, thời gian, số liệu và thứ tự diễn biến. Không tóm tắt, không lược bỏ bất kỳ câu hay chi tiết nào.',
  '2. Thay đổi cấu trúc diễn đạt:',
  '   - Biến đổi cấu trúc ngữ pháp của câu (đảo vế câu hợp lý, tách câu ghép dài thành các câu ngắn gọn mạch lạc, hoặc nối các ý liền mạch).',
  '   - Thay thế từ vựng và từ nối phổ thông bằng các từ đồng nghĩa tiếng Việt tự nhiên, giàu tính khẩu ngữ/kể chuyện để tăng độ trôi chảy khi đọc thành tiếng.',
  '   - Chuyển đổi các chữ số, ngày tháng, đơn vị đo lường sang dạng chữ đọc tiếng Việt tự nhiên (ví dụ: "1945" -> "năm một nghìn chín trăm bốn mươi lăm", "20%" -> "hai mươi phần trăm").',
  '3. Giữ nguyên lời thoại và sắc thái nhân vật: Với các câu thoại trực tiếp, giữ đúng nội dung trao đổi và tính cách nhân vật, chỉ tinh chỉnh nhẹ cách dẫn thoại hoặc nhịp ngắt câu cho tự nhiên.',
  '4. Định dạng đầu ra sạch cho TTS:',
  '   - Chỉ trả về duy nhất phần văn bản tiếng Việt đã biên tập.',
  '   - Không thêm lời mở đầu, lời giải thích, tiêu đề, ghi chú, dấu ngoặc vuông hay ký tự định dạng thừa.',
  '   - Không sử dụng ký tự ẩn hoặc ký tự đặc biệt làm ngắt âm tiết tiếng Việt.',
].join('\n');

export function buildCopyrightRewritePrompt(chunkText: string): string {
  return [
    'Hãy biên tập và diễn đạt lại toàn bộ đoạn văn bản tiếng Việt dưới đây để tối ưu nhịp điệu cho giọng đọc tự động, đảm bảo giữ nguyên đầy đủ mọi chi tiết và ý nghĩa:',
    '',
    '"""',
    chunkText,
    '"""',
  ].join('\n');
}

export function buildDialogueCopyrightRewriteSystemInstruction(settings: ReaderTtsSettings): string {
  const preset = getTtsVoicePreset(settings.presetId);
  const stylePrompt = settings.stylePrompt?.trim() ? settings.stylePrompt : preset.stylePrompt;
  const narratorVoice = settings.narratorVoice || DEFAULT_SETTINGS.narratorVoice;
  const character1Voice = settings.character1Voice || preset.characterVoices[0] || 'Algenib';

  return [
    'Bạn là biên tập viên cao cấp kiêm đạo diễn lồng tiếng sách nói (AudioBook) tiếng Việt.',
    'Nhiệm vụ của bạn là viết lại chống trích dẫn/bản quyền và phân vai hội thoại trong cùng một lần xử lý.',
    '',
    'QUY TẮC BẮT BUỘC:',
    '1. Bảo toàn tuyệt đối thông tin: Giữ nguyên toàn bộ tình tiết, hành động, cảm xúc, tên riêng nhân vật, địa danh, thời gian, số liệu và thứ tự diễn biến. Không tóm tắt, không lược bỏ bất kỳ câu hay chi tiết nào.',
    '2. Thay đổi cấu trúc diễn đạt:',
    '   - Biến đổi cấu trúc ngữ pháp của câu (đảo vế câu hợp lý, tách câu ghép dài thành câu ngắn mạch lạc, hoặc nối các ý liền mạch).',
    '   - Thay thế từ vựng và từ nối phổ thông bằng từ đồng nghĩa tiếng Việt tự nhiên, giàu tính khẩu ngữ/kể chuyện để tăng độ trôi chảy cho TTS.',
    '   - Chuyển đổi số, ngày tháng, đơn vị đo sang dạng chữ đọc tiếng Việt tự nhiên.',
    '3. Giữ nguyên lời thoại và sắc thái nhân vật. Chỉ tinh chỉnh nhẹ cách dẫn thoại hoặc nhịp ngắt câu.',
    '4. Chế độ hội thoại chỉ hỗ trợ đúng 2 giọng: Narrator (dẫn chuyện) và Character 1 (nhân vật chính).',
    `   - Người dẫn chuyện (Narrator): gán nhãn "Narrator" (giọng: ${narratorVoice}).`,
    `   - Nhân vật chính: gán nhãn "Character 1" (giọng: ${character1Voice}).`,
    '   Không tạo nhân vật thứ hai hoặc nhãn vai khác.',
    `Preset giọng đọc: ${preset.name} (${preset.id}).`,
    'Định hướng văn phong đầy đủ của preset (tuân thủ tuyệt đối, không bỏ qua):',
    stylePrompt,
    '- Đầu ra bắt buộc là JSON thuần object có thuộc tính "segments"; mỗi phần tử gồm "speaker" ("Narrator" hoặc "Character 1") và "text".',
    '- Chỉ gán Character 1 cho lời thoại trực tiếp của nhân vật chính có dấu hiệu hội thoại.',
    '- Chỉ trả JSON, không lời mở đầu, giải thích, markdown fence hoặc ký tự định dạng thừa.',
  ].join('\n\n');
}

export function buildDialogueCopyrightRewritePrompt(chunkText: string, settings: ReaderTtsSettings): string {
  const preset = getTtsVoicePreset(settings.presetId);
  const stylePrompt = settings.stylePrompt?.trim() ? settings.stylePrompt : preset.stylePrompt;
  return [
    'Hãy biên tập và diễn đạt lại toàn bộ đoạn văn bản tiếng Việt dưới đây để tối ưu nhịp điệu cho giọng đọc tự động, đồng thời phân vai hội thoại.',
    'Yêu cầu:',
    '- Trả về đúng JSON format: { "segments": [{ "speaker": "Narrator" | "Character 1", "text": "..." }] }.',
    '- Chỉ dùng 2 giọng: Narrator và Character 1 (nhân vật chính); không tạo nhân vật hoặc vai thứ hai.',
    `- Đảm bảo tuân thủ định hướng văn phong preset (${preset.name}):\n${stylePrompt}`,
    `- Phân bổ vai rõ ràng giữa Narrator (${settings.narratorVoice}) và nhân vật chính Character 1 (${settings.character1Voice}).`,
    '- Giữ nguyên đầy đủ mọi chi tiết, tình tiết, tên riêng, số liệu, lời thoại, sắc thái nhân vật và thứ tự diễn biến.',
    '- Không tóm tắt hoặc lược bỏ.',
    '- Giữ độ dài không rút gọn quá mức; nếu kết quả dưới 65% số từ bản gốc sẽ không đạt.',
    '',
    'Văn bản gốc:',
    '"""',
    chunkText,
    '"""',
  ].join('\n\n');
}

export type CopyrightRetryFailureReason =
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
    super(message, options);
    this.name = 'CopyrightRetryFailedError';
    this.reason = reason;
    this.model = model;
  }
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
}

export interface RewriteGuardrailResult {
  valid: boolean;
  text: string;
  reason?: 'empty_output' | 'excessive_truncation';
  originalWordCount: number;
  rewrittenWordCount: number;
  ratio: number;
}

function countVietnameseWords(text: string): number {
  const tokens = text.trim().match(/\S+/g) || [];
  if (!tokens.length) return 0;
  const wordTokens = tokens.filter((token) => /[\p{L}\p{N}]/u.test(token));
  return wordTokens.length > 0 ? wordTokens.length : tokens.length;
}

export function validateRewrittenChunkText(
  originalText: string,
  rawOutput: string,
): RewriteGuardrailResult {
  const cleaned = String(rawOutput || '')
    .trim()
    .replace(/^"""+/g, '')
    .replace(/"""+$/g, '')
    .replace(/"""/g, '')
    .trim();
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
  reason?: 'empty_output' | 'missing_segments' | 'excessive_truncation';
  originalWordCount: number;
  rewrittenWordCount: number;
  ratio: number;
  voiceCounts: Record<string, number>;
}

export function validateRewrittenDialogueSegments(
  originalText: string,
  rawSegments: ReaderDialogueSegment[],
): DialogueRewriteGuardrailResult {
  const originalWordCount = countVietnameseWords(originalText);
  const voiceCounts: Record<string, number> = { Narrator: 0, Character1: 0 };

  const validSegments: ReaderDialogueSegment[] = [];
  for (const seg of rawSegments || []) {
    if (seg && typeof seg.text === 'string' && seg.text.trim()) {
      const speaker = seg.speaker === 'Character1' ? 'Character1' : 'Narrator';
      validSegments.push({ speaker, text: seg.text.trim() });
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
      stylePreset: selectedPreset.id,
      style: selectedPreset.style,
    };
  } catch (error) {
    log.warn('[Reader TTS] Không thể đọc cấu hình giọng đọc:', error);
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
      character1Voice: settings.character1Voice,
      character2Voice: settings.character2Voice,
      stylePreset: settings.stylePreset,
      presetId: settings.presetId,
      presetManuallySelected: settings.presetManuallySelected,
      stylePrompt: settings.stylePrompt,
      region: 'north' as const,
      style: settings.style,
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(savedSettings));
  } catch (error) {
    log.error('[Reader TTS] Không thể lưu cấu hình giọng đọc:', error);
    throw new Error('Không thể lưu cấu hình AI đọc sách trên thiết bị.');
  }
}

export function splitReaderText(text: string): string[] {
  return chunkReaderText(normalizeForSpeech(text)).map((chunk) => chunk.text);
}

export async function segmentReaderDialogue(
  text: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  parentRequestId?: string,
  priority: GeminiRequestPriority = 'playback',
  chunkIndex?: number,
): Promise<ReaderDialogueSegment[]> {
  const keys = getEffectiveGeminiKeys();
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
  const prompt = [
    'Chia đoạn văn sau thành các lượt dẫn chuyện và lời thoại.',
    'Trả về JSON object có thuộc tính segments, mỗi phần gồm speaker (Narrator hoặc Character 1) và text.',
    'Chế độ hội thoại chỉ hỗ trợ dẫn chuyện và nhân vật chính; không tạo Character 2 hoặc vai thứ hai.',
    'Giữ nguyên nội dung, thứ tự và ngôn ngữ. Chỉ gán Character 1 cho câu thoại có dấu hiệu lời nói.',
    'Không thêm lời dẫn, không bỏ sót văn bản.',
    `Định hướng văn phong đầy đủ của preset:\n${stylePrompt}`,
    text,
  ].join('\n\n');

  try {
    const { result } = await ttsCoordinator.executeAcrossModels({
      keys: getEffectiveGeminiKeys,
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
          const response = await postReaderApi('/api/gemini/tts/segment', {
            model,
            prompt,
            systemInstruction,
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
  const prompt = buildCopyrightRewritePrompt(cleanSource);
  const estimatedTokens = estimateTokens(prompt, COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION);
  let selectedKeyHash = '';

  log.tts('tts.copyright_rewrite.start', {
    isCopyrightRetry: true,
    requestId,
    model: DIALOGUE_MODEL,
    chunkIndex: options.chunkIndex,
    textCharacters: cleanSource.length,
    totalKeys: keys.length,
  });

  try {
    const { result: rawRewritten } = await coordinator.executeAcrossModels({
      keys: resolveKeys,
      models: [DIALOGUE_MODEL],
      estimatedTokens,
      signal,
      requestId,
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
              systemInstruction: COPYRIGHT_REWRITE_SYSTEM_INSTRUCTION,
              temperature: COPYRIGHT_REWRITE_TEMPERATURE,
            },
          },
          key,
          signal,
        );
        return extractRewrittenText(response.data);
      },
    });

    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');

    const guardrail = validateRewrittenChunkText(cleanSource, rawRewritten);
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
    });
    return guardrail.text;
  } catch (error) {
    if (signal?.aborted || (error as Error)?.name === 'AbortError') throw error;
    if (error instanceof CopyrightRetryFailedError) throw error;
    if (isCopyrightRecitationError(error)) {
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
  const systemInstruction = buildDialogueCopyrightRewriteSystemInstruction(settings);
  const prompt = buildDialogueCopyrightRewritePrompt(cleanSource, settings);
  const stylePrompt = settings.stylePrompt?.trim()
    ? settings.stylePrompt
    : getTtsVoicePreset(settings.presetId).stylePrompt;
  const estimatedTokens = estimateTokens(prompt, systemInstruction);
  let selectedKeyHash = '';

  log.tts('tts.copyright_rewrite_dialogue.start', {
    isCopyrightRetry: true,
    requestId,
    model: DIALOGUE_MODEL,
    chunkIndex: options.chunkIndex,
    textCharacters: cleanSource.length,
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
      requestId,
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
              temperature: COPYRIGHT_REWRITE_TEMPERATURE,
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

    const guardrail = validateRewrittenDialogueSegments(cleanSource, rawSegments);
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

export async function generateReaderTtsAudio(
  rawText: string,
  settings: ReaderTtsSettings,
  signal?: AbortSignal,
  options: {
    priority?: GeminiRequestPriority;
    bookId?: string;
    onModelSelected?: (model: string) => void;
    awaitCacheWrite?: boolean;
    requireCacheWrite?: boolean;
    cachePurpose?: ReaderAudioCachePurpose;
    chunkIndex?: number;
    deps?: ReaderTtsRuntimeDeps;
  } = {},
): Promise<ReaderAudioResult> {
  const priority = options.priority || 'playback';
  const text = normalizeForSpeech(rawText);
  const requestId = createRequestId();
  log.tts('audio.request.start', {
    requestId,
    textCharacters: text.length,
    mode: settings.mode,
    narratorVoice: settings.mode === 'single' ? settings.singleVoice : settings.narratorVoice,
    characterVoices: settings.mode === 'dialogue'
      ? [settings.character1Voice]
      : undefined,
  });
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  let segments: ReaderDialogueSegment[];
  let forceCopyrightRewritten = false;
  if (settings.mode === 'dialogue') {
    try {
      segments = await segmentReaderDialogue(text, settings, signal, requestId, priority, options.chunkIndex);
    } catch (segmentError) {
      if (signal?.aborted || !isCopyrightRecitationError(segmentError)) {
        throw segmentError;
      }
      segments = await rewriteAndSegmentDialogueForTtsCopyrightRetry(text, settings, signal, {
        requestId,
        chunkIndex: options.chunkIndex,
        priority,
        deps: options.deps,
      });
      forceCopyrightRewritten = true;
    }
  } else {
    segments = [{ speaker: 'Narrator' as const, text }];
  }
  return generateAudioForSegments(
    segments,
    settings,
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

export function resolveReaderTtsDialogue(
  segments: ReaderDialogueSegment[],
  settings: ReaderTtsSettings,
  fallbackText = '',
): { segments: ReaderDialogueSegment[]; settings: ReaderTtsSettings } {
  const validSegments = segments
    .filter((segment) => segment.text.trim())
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

  return {
    segments: validSegments.length ? validSegments : [{ speaker: 'Narrator', text: fallbackText }],
    settings: { ...settings, mode: 'single', singleVoice: settings.narratorVoice },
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
): Promise<ReaderAudioResult> {
  const coordinator = deps?.coordinator || ttsCoordinator;
  const resolveKeys = deps?.getKeys || getEffectiveGeminiKeys;
  const postApi = deps?.postApi || postReaderApi;
  const compressBlob = deps?.compressBlob || compressAudioCacheBlob;
  const readCache = deps?.readCache || readCachedAudio;
  const writeCache = deps?.writeCache || writeCachedAudio;

  const resolvedDialogue = resolveReaderTtsDialogue(segments, settings, sourceText);
  segments = resolvedDialogue.segments;
  settings = resolvedDialogue.settings;
  const text = sourceText.trim();
  if (!text) throw new Error('Không có nội dung văn bản để đọc.');
  const startedAt = Date.now();
  const models: string[] = forceCopyrightRewritten ? [FALLBACK_TTS_MODEL] : [...ORDERED_TTS_MODELS];
  const cacheKeys = await Promise.all(models.map((model) => createReaderTtsAudioCacheKey(text, settings, model, cachePurpose)));
  const keys = resolveKeys();
  if (checkCache) {
    if (bookId && chunkIndex !== undefined) {
      const aliasKey = formatAudioBookChunkCacheKey(bookId, chunkIndex);
      const cachedByAlias = await readCache(aliasKey, requestId, models[0], signal, bookId);
      if (cachedByAlias) {
        log.tts('audio.cache.lookup', {
          requestId,
          model: models[0],
          cacheKeyPrefix: aliasKey.slice(0, 10),
          cachePurpose,
          hit: true,
        });
        log.tts('audio.request.cache-hit', {
          requestId,
          model: models[0],
          audioBytes: cachedByAlias.size,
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
      if (cached) {
        log.tts('audio.request.cache-hit', {
          requestId,
          model: models[index],
          audioBytes: cached.size,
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
          chunkIndex,
          transport: Capacitor.isNativePlatform() ? 'capacitor-http' : 'server-proxy',
          keyHash,
          totalKeys: poolAvailability.totalKeys,
          availableKeysCount: poolAvailability.eligibleKeysCount,
          activeConcurrency: coordinator.getActiveRequestCount(selectedModel),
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
              keyHash,
              durationMs: Date.now() - apiStartedAt,
            });
            throw error;
          }
          if (isCopyrightRecitationError(error)) {
            log.tts('tts.copyright_blocked', {
              isCopyrightRetry: true,
              requestId,
              model: selectedModel,
              chunkIndex,
              keyId: keyHash,
              keyHash,
              elapsedMs: Date.now() - apiStartedAt,
              retryAttempted: isCopyrightRetryAttempt,
            });
          }
          log.tts('api.request.failure', {
            requestId,
            model: selectedModel,
            chunkIndex,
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
    let rewriteTextLengthRatio: number | undefined;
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
            chunkIndex,
            transport: Capacitor.isNativePlatform() ? 'capacitor-http' : 'server-proxy',
            keyHash,
            totalKeys: poolAvailability.totalKeys,
            availableKeysCount: poolAvailability.eligibleKeysCount,
            activeConcurrency: coordinator.getActiveRequestCount(selectedModel),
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
                keyHash,
                durationMs: Date.now() - apiStartedAt,
              });
              throw error;
            }
            if (isCopyrightRecitationError(error)) {
              log.tts('tts.copyright_blocked', {
                isCopyrightRetry: true,
                requestId,
                model: selectedModel,
                chunkIndex,
                keyId: keyHash,
                keyHash,
                elapsedMs: Date.now() - apiStartedAt,
                retryAttempted: false,
              });
            }
            log.tts('api.request.failure', {
              requestId,
              model: selectedModel,
              chunkIndex,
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

      recoveredFromPrimaryCopyright = lastAttemptedModel === PRIMARY_TTS_MODEL;
      let resolvedAfterCopyright: { blob: Blob; status: number; model: string };

      // Copyright/recitation: chuyển thẳng sang 3.5-flash-lite viết lại; không thử TTS lite trước rewrite.
      if (isCopyrightRecitationError(initialError)) {
        isCopyrightRewrite = true;
        let rewrittenSegments: ReaderDialogueSegment[];
        let rewrittenSettings: ReaderTtsSettings;
        let synthText: string;

        if (settings.mode === 'dialogue') {
          rewrittenSegments = await rewriteAndSegmentDialogueForTtsCopyrightRetry(text, settings, signal, {
            requestId,
            chunkIndex,
            priority,
            deps,
          });
          rewrittenSettings = settings;
          synthText = rewrittenSegments.map((s) => s.text).join('\n');
        } else {
          const rewrittenText = await rewriteChunkForTtsCopyrightRetry(text, signal, {
            requestId,
            chunkIndex,
            priority,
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
      } else {
        throw initialError;
      }

      synthOutput = resolvedAfterCopyright;
    }

    const model = synthOutput.model;
    if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
    const compressionStartedAt = Date.now();
    const cacheResult = await compressBlob(synthOutput.blob, requestId, model, signal);
    const compressionDurationMs = Date.now() - compressionStartedAt;
    const modelIndex = models.indexOf(model);
    if (modelIndex >= 0) {
      const targetCacheKeys = new Set<string>();
      targetCacheKeys.add(cacheKeys[modelIndex]);
      if (cacheKeys[0]) {
        targetCacheKeys.add(cacheKeys[0]);
      }
      if (bookId && chunkIndex !== undefined) {
        targetCacheKeys.add(formatAudioBookChunkCacheKey(bookId, chunkIndex));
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

export function buildEffectiveTtsStyle(settings: ReaderTtsSettings, voiceId?: string): string {
  const targetVoiceId = voiceId || (settings.mode === 'dialogue' ? settings.narratorVoice : settings.singleVoice);
  const voice = READER_TTS_VOICES.find((item) => item.id === targetVoiceId);
  const toneDesc = voice ? `${voice.tone}, phù hợp thể loại ${voice.bestFor}` : 'truyền cảm, ấm áp';
  const stylePrompt = settings.stylePrompt?.trim() || getTtsVoicePreset(settings.presetId).stylePrompt;
  return `${stylePrompt} Âm sắc ${toneDesc}, phát âm tròn vành rõ chữ, giữ thanh điệu chuẩn xác.`;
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
  if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
  const serverKey = isServerKeyToken(apiKey);
  const apiBase = getGeminiApiBaseUrl();
  const isSegmentPath = path.endsWith('/segment');
  const isGeneratePath = path.endsWith('/generate');
  const isTextGenerationPath = isSegmentPath || isGeneratePath;
  const requestTimeoutMs = isTextGenerationPath ? 45_000 : 60_000;
  beginNetworkTransfer();
  recordNetworkActivity();
  try {
    if (Capacitor.isNativePlatform() && (!serverKey && !apiBase)) {
      const url = isTextGenerationPath
        ? `https://generativelanguage.googleapis.com/v1beta/models/${String(body.model)}:generateContent`
        : 'https://generativelanguage.googleapis.com/v1beta/interactions';
      let nativeData: Record<string, unknown>;
      if (isGeneratePath) {
        const rawConfig =
          body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? (body.config as Record<string, unknown>)
            : {};
        const { systemInstruction: rawSystemInstruction, ...generationConfig } = rawConfig;
        const contentsPayload =
          typeof body.contents === 'string'
            ? [{ parts: [{ text: body.contents }] }]
            : body.contents;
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
            parts: [{ text: String(body.systemInstruction) }],
          },
          contents: [{ parts: [{ text: String(body.prompt) }] }],
          generationConfig: body.generationConfig,
        };
      } else {
        nativeData = {
          model: body.model,
          input: [{ type: 'user_input', content: body.content }],
          response_format: { type: 'audio' },
          generation_config: { speech_config: body.speechConfig },
        };
      }
      const response = await awaitWithAbortSignal(CapacitorHttp.post({
        url,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        data: nativeData,
        connectTimeout: 12_000,
        readTimeout: requestTimeoutMs,
      }), signal);
      if (response.status > 0) recordNetworkActivity();
      if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      const responseData = typeof response.data === 'string' ? parseJson(response.data) || response.data : response.data;
      if (response.status < 200 || response.status >= 300) {
        throw classifyTtsApiError(response.status, responseData, response.headers as Record<string, string> | undefined);
      }
      return { ok: true, status: response.status, headers: response.headers as Record<string, string>, data: responseData };
    }

    if (Capacitor.isNativePlatform()) {
      if (!apiBase) {
        throw new Error('Không thể dùng Gemini Key máy chủ trên Android khi chưa cấu hình VITE_API_BASE_URL.');
      }
      const requestBody = { ...body };
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (serverKey) requestBody.keySlotIndex = resolveServerKeySlot(apiKey);
      else if (apiKey.trim()) headers['x-gemini-api-key'] = apiKey.trim();
      const response = await awaitWithAbortSignal(CapacitorHttp.post({
        url: `${apiBase}${path}`,
        headers,
        data: requestBody,
        connectTimeout: 12_000,
        readTimeout: requestTimeoutMs,
      }), signal);
      if (response.status > 0) recordNetworkActivity();
      if (signal?.aborted) throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      const data = typeof response.data === 'string' ? parseJson(response.data) || response.data : response.data;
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
    const requestBody = { ...body };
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

export function estimateReaderTtsTokens(text: string, settings: ReaderTtsSettings): number {
  const normalizedText = normalizeForSpeech(text);
  return estimateTokens(normalizedText, buildEffectiveTtsStyle(settings));
}

export function formatAudioBookChunkCacheKey(bookId: string, chunkIndex: number): string {
  return `audiobook-chunk:${bookId}:${chunkIndex}`;
}

export async function createReaderTtsAudioCacheKey(
  text: string,
  settings: ReaderTtsSettings,
  model: string,
  cachePurpose: ReaderAudioCachePurpose = 'online',
): Promise<string> {
  const stylePrompt = settings.stylePrompt?.trim() || getTtsVoicePreset(settings.presetId).stylePrompt;
  const stylePromptHash = await hashText(stylePrompt);
  const source = JSON.stringify({
    cacheVersion: 4,
    cachePurpose,
    cacheCodec: READER_AUDIO_CACHE_CODEC,
    cacheBitrateKbps: READER_AUDIO_CACHE_BITRATE_KBPS,
    dialogueModel: DIALOGUE_MODEL,
    dialoguePromptVersion: 2,
    text: text.replace(/\s+/g, ' ').trim(),
    presetId: settings.presetId || DEFAULT_TTS_VOICE_PRESET.id,
    voiceName: settings.mode === 'dialogue' ? settings.narratorVoice : settings.singleVoice,
    voiceNames: {
      narrator: settings.narratorVoice,
      character1: settings.character1Voice,
      character2: settings.character2Voice,
    },
    mode: settings.mode,
    region: settings.region,
    singleVoice: settings.singleVoice,
    narratorVoice: settings.narratorVoice,
    character1Voice: settings.character1Voice,
    character2Voice: settings.character2Voice,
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
          if (record.compressionAttempted || /audio\/(mp4|aac)/i.test(record.blob.type)) {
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
  if (/audio\/(mp4|aac)/i.test(blob.type)) {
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
