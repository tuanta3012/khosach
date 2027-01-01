export type EdgeTtsVoiceId = 'vi-VN-HoaiMyNeural' | 'vi-VN-NamMinhNeural';

export interface EdgeTtsVoiceOption {
  id: EdgeTtsVoiceId;
  name: string;
  gender: 'male' | 'female';
  tone: string;
  bestFor: string;
  description: string;
}

export const EDGE_TTS_VOICES: readonly EdgeTtsVoiceOption[] = [
  {
    id: 'vi-VN-HoaiMyNeural',
    name: 'Hoài My',
    gender: 'female',
    tone: 'Chuẩn miền Bắc · Dịu ấm, truyền cảm',
    bestFor: 'Tiểu thuyết, kỹ năng, thiếu nhi',
    description: 'Giọng nữ Hà Nội chuẩn · Dịu ấm, rõ chữ',
  },
  {
    id: 'vi-VN-NamMinhNeural',
    name: 'Nam Minh',
    gender: 'male',
    tone: 'Chuẩn miền Bắc · Trầm đĩnh đạc',
    bestFor: 'Lịch sử, trinh thám, hồi ký',
    description: 'Giọng nam Hà Nội chuẩn · Trầm ấm, chững chạc',
  },
] as const;

export const DEFAULT_EDGE_SINGLE_VOICE: EdgeTtsVoiceId = 'vi-VN-HoaiMyNeural';
export const DEFAULT_EDGE_NARRATOR_VOICE: EdgeTtsVoiceId = 'vi-VN-NamMinhNeural';
export const DEFAULT_EDGE_CHARACTER_VOICE: EdgeTtsVoiceId = 'vi-VN-HoaiMyNeural';

export interface EdgePresetVoiceProfile {
  singleVoice: EdgeTtsVoiceId;
  narratorVoice: EdgeTtsVoiceId;
  characterVoices: readonly [EdgeTtsVoiceId, EdgeTtsVoiceId];
  rate: string;
  pitch: string;
  characterRate: string;
  characterPitch: string;
  sentenceBreakMs: number;
  paragraphBreakMs: number;
}

export interface TtsVoicePreset {
  id: string;
  name: string;
  singleVoice: string;
  femaleSingleVoice?: string;
  maleSingleVoice?: string;
  singleVoiceProfiles?: {
    female: {
      voiceId: string;
      label: string;
    };
    male: {
      voiceId: string;
      label: string;
    };
  };
  suggestedVoices: readonly string[];
  narratorVoice: string;
  characterVoices: readonly [string, string];
  stylePrompt: string;
  categoryKeywords: readonly string[];
  edgeProfile: EdgePresetVoiceProfile;
}

export const TTS_VOICE_PRESETS: readonly TtsVoicePreset[] = [
  {
    id: 'literature',
    name: 'Tiểu thuyết & Văn học',
    singleVoice: 'Vindemiatrix',
    femaleSingleVoice: 'Vindemiatrix',
    maleSingleVoice: 'Enceladus',
    singleVoiceProfiles: {
      female: {
        voiceId: 'Vindemiatrix',
        label: 'Dịu êm, trầm ấm kiểu VOV đêm',
      },
      male: {
        voiceId: 'Enceladus',
        label: 'Trầm lắng, nhiều hơi, điềm đạm kiểu VOV đêm',
      },
    },
    suggestedVoices: ['Vindemiatrix', 'Enceladus'],
    narratorVoice: 'Enceladus',
    characterVoices: ['Vindemiatrix', 'Vindemiatrix'],
    stylePrompt: 'Giọng phát thanh viên Hà Nội (miền Bắc chuẩn), kể chuyện đêm khuya chương trình VOV: phát âm tròn vành rõ chữ theo chuẩn tiếng Hà Nội, giọng trầm ấm, điềm tĩnh, tiết tấu chậm rãi, ngắt nghỉ tự nhiên và sâu lắng, không gồng kịch tính, giữ nguyên chất giọng Hà Nội đồng nhất suốt các đoạn.',
    categoryKeywords: ['tiểu thuyết', 'văn học', 'truyện', 'tình cảm'],
    edgeProfile: {
      singleVoice: 'vi-VN-HoaiMyNeural',
      narratorVoice: 'vi-VN-NamMinhNeural',
      characterVoices: ['vi-VN-HoaiMyNeural', 'vi-VN-HoaiMyNeural'],
      rate: '-6%',
      pitch: '-2Hz',
      characterRate: '-2%',
      characterPitch: '+1Hz',
      sentenceBreakMs: 320,
      paragraphBreakMs: 520,
    },
  },
  {
    id: 'history_knowledge',
    name: 'Lịch sử, Hồi ký & Tri thức',
    singleVoice: 'Charon',
    suggestedVoices: ['Gacrux', 'Orus'],
    narratorVoice: 'Rasalgethi',
    characterVoices: ['Gacrux', 'Charon'],
    stylePrompt: 'Giọng Hà Nội (miền Bắc chuẩn), điềm đạm, chững chạc, phát âm rành mạch từng câu chữ, nhịp độ ổn định, không lẫn giọng miền Nam hay miền Trung, giữ đồng nhất suốt các đoạn.',
    categoryKeywords: ['lịch sử', 'hồi ký', 'tri thức', 'kiến thức', 'khoa học', 'giáo dục'],
    edgeProfile: {
      singleVoice: 'vi-VN-NamMinhNeural',
      narratorVoice: 'vi-VN-NamMinhNeural',
      characterVoices: ['vi-VN-HoaiMyNeural', 'vi-VN-NamMinhNeural'],
      rate: '-2%',
      pitch: '-1Hz',
      characterRate: '+0%',
      characterPitch: '+0Hz',
      sentenceBreakMs: 260,
      paragraphBreakMs: 460,
    },
  },
  {
    id: 'selfhelp_business',
    name: 'Kỹ năng sống & Kinh doanh',
    singleVoice: 'Sulafat',
    suggestedVoices: ['Achird'],
    narratorVoice: 'Sulafat',
    characterVoices: ['Callirrhoe', 'Achird'],
    stylePrompt: 'Giọng Hà Nội (miền Bắc chuẩn), tự nhiên, thân thiện, rõ ràng, dễ nghe ở tốc độ bình thường lẫn tăng tốc, không lẫn giọng miền Nam hay miền Trung, giữ đồng nhất suốt các đoạn.',
    categoryKeywords: ['kỹ năng', 'kinh doanh', 'kinh tế', 'phát triển bản thân', 'self-help'],
    edgeProfile: {
      singleVoice: 'vi-VN-HoaiMyNeural',
      narratorVoice: 'vi-VN-HoaiMyNeural',
      characterVoices: ['vi-VN-NamMinhNeural', 'vi-VN-NamMinhNeural'],
      rate: '+2%',
      pitch: '+0Hz',
      characterRate: '+2%',
      characterPitch: '+0Hz',
      sentenceBreakMs: 220,
      paragraphBreakMs: 400,
    },
  },
  {
    id: 'mystery_action',
    name: 'Trinh thám, Kinh dị & Kiếm hiệp',
    singleVoice: 'Algenib',
    suggestedVoices: ['Kore', 'Fenrir'],
    narratorVoice: 'Algenib',
    characterVoices: ['Kore', 'Fenrir'],
    stylePrompt: 'Giọng Hà Nội (miền Bắc chuẩn), trầm sâu, giàu không khí kịch tính, nhấn nhá rõ cao trào nhưng vẫn rành mạch, không lẫn giọng miền Nam hay miền Trung, giữ đồng nhất suốt các đoạn.',
    categoryKeywords: ['trinh thám', 'kinh dị', 'kiếm hiệp', 'hành động', 'bí ẩn'],
    edgeProfile: {
      singleVoice: 'vi-VN-NamMinhNeural',
      narratorVoice: 'vi-VN-NamMinhNeural',
      characterVoices: ['vi-VN-HoaiMyNeural', 'vi-VN-NamMinhNeural'],
      rate: '+4%',
      pitch: '-3Hz',
      characterRate: '+6%',
      characterPitch: '+2Hz',
      sentenceBreakMs: 200,
      paragraphBreakMs: 360,
    },
  },
  {
    id: 'kids_light',
    name: 'Thiếu nhi & Tản văn vui tươi',
    singleVoice: 'Leda',
    suggestedVoices: ['Puck', 'Zephyr'],
    narratorVoice: 'Autonoe',
    characterVoices: ['Leda', 'Puck'],
    stylePrompt: 'Giọng Hà Nội (miền Bắc chuẩn), tươi sáng, sinh động, biểu cảm tự nhiên, ngắt nhịp rõ ràng, không lẫn giọng miền Nam hay miền Trung, giữ đồng nhất suốt các đoạn.',
    categoryKeywords: ['thiếu nhi', 'trẻ em', 'tản văn', 'hài hước', 'vui tươi'],
    edgeProfile: {
      singleVoice: 'vi-VN-HoaiMyNeural',
      narratorVoice: 'vi-VN-HoaiMyNeural',
      characterVoices: ['vi-VN-NamMinhNeural', 'vi-VN-HoaiMyNeural'],
      rate: '+3%',
      pitch: '+4Hz',
      characterRate: '+5%',
      characterPitch: '+6Hz',
      sentenceBreakMs: 240,
      paragraphBreakMs: 420,
    },
  },
] as const;

export const DEFAULT_TTS_VOICE_PRESET = TTS_VOICE_PRESETS[0];

export function getTtsVoicePreset(presetId?: string | null): TtsVoicePreset {
  return TTS_VOICE_PRESETS.find((preset) => preset.id === presetId) || DEFAULT_TTS_VOICE_PRESET;
}

export function getEdgePresetProfile(presetId?: string | null): EdgePresetVoiceProfile {
  return getTtsVoicePreset(presetId).edgeProfile;
}

export function isEdgeTtsVoiceId(voiceId?: string | null): voiceId is EdgeTtsVoiceId {
  return voiceId === 'vi-VN-HoaiMyNeural' || voiceId === 'vi-VN-NamMinhNeural';
}

export function getEdgeVoiceGender(voiceId?: string | null): 'male' | 'female' | null {
  const found = EDGE_TTS_VOICES.find((voice) => voice.id === voiceId);
  return found?.gender ?? null;
}

export function suggestTtsVoicePreset(category?: string | null): TtsVoicePreset | undefined {
  if (!category?.trim()) return undefined;
  const normalizedCategory = normalizeCategory(category);
  return TTS_VOICE_PRESETS.find((preset) =>
    preset.categoryKeywords.some((keyword) => normalizedCategory.includes(normalizeCategory(keyword))),
  );
}

function normalizeCategory(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('vi')
    .trim();
}

export type ForeignVoiceGender = 'female' | 'male';

export interface ForeignVoiceOption {
  gender: ForeignVoiceGender;
  voiceId: string;
  label: string;
  description: string;
}

export const FOREIGN_VOICE_OPTIONS: readonly ForeignVoiceOption[] = [
  {
    gender: 'female',
    voiceId: 'Aoede',
    label: 'Giọng Nữ phổ biến',
    description: 'Thanh thoát, tự nhiên, rõ lời (Aoede)',
  },
  {
    gender: 'male',
    voiceId: 'Charon',
    label: 'Giọng Nam phổ biến',
    description: 'Trầm ấm, điềm đạm, dễ nghe (Charon)',
  },
] as const;

export const DEFAULT_FOREIGN_VOICE_GENDER: ForeignVoiceGender = 'female';

export function getForeignVoiceForGender(gender?: string | null): string {
  return gender === 'male' ? 'Charon' : 'Aoede';
}

const FOREIGN_EDGE_VOICE_BY_LANG: Record<string, { female: string; male: string; xmlLang: string }> = {
  en: { female: 'en-US-JennyNeural', male: 'en-US-GuyNeural', xmlLang: 'en-US' },
  fr: { female: 'fr-FR-DeniseNeural', male: 'fr-FR-HenriNeural', xmlLang: 'fr-FR' },
  zh: { female: 'zh-CN-XiaoxiaoNeural', male: 'zh-CN-YunxiNeural', xmlLang: 'zh-CN' },
  ja: { female: 'ja-JP-NanamiNeural', male: 'ja-JP-KeitaNeural', xmlLang: 'ja-JP' },
  ko: { female: 'ko-KR-SunHiNeural', male: 'ko-KR-InJoonNeural', xmlLang: 'ko-KR' },
  es: { female: 'es-ES-ElviraNeural', male: 'es-ES-AlvaroNeural', xmlLang: 'es-ES' },
  de: { female: 'de-DE-KatjaNeural', male: 'de-DE-ConradNeural', xmlLang: 'de-DE' },
  ru: { female: 'ru-RU-SvetlanaNeural', male: 'ru-RU-DmitryNeural', xmlLang: 'ru-RU' },
  vi: { female: 'vi-VN-HoaiMyNeural', male: 'vi-VN-NamMinhNeural', xmlLang: 'vi-VN' },
};

export function getForeignEdgeVoiceInfo(
  languageCode?: string | null,
  gender?: string | null,
): { voiceId: string; xmlLang: string } {
  const code = (languageCode || 'en').trim().toLowerCase();
  const entry = FOREIGN_EDGE_VOICE_BY_LANG[code] || FOREIGN_EDGE_VOICE_BY_LANG.en;
  return {
    voiceId: gender === 'male' ? entry.male : entry.female,
    xmlLang: entry.xmlLang,
  };
}

export function getForeignEdgeVoice(languageCode?: string | null, gender?: string | null): string {
  return getForeignEdgeVoiceInfo(languageCode, gender).voiceId;
}

