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
  },
] as const;

export const DEFAULT_TTS_VOICE_PRESET = TTS_VOICE_PRESETS[0];

export function getTtsVoicePreset(presetId?: string | null): TtsVoicePreset {
  return TTS_VOICE_PRESETS.find((preset) => preset.id === presetId) || DEFAULT_TTS_VOICE_PRESET;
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

