export type AmbientPresetId =
  | 'vov_piano'
  | 'vov_guitar'
  | 'vov_flute'
  | 'warm_strings'
  | 'night_rain'
  | 'night_wind'
  | 'soft_stream'
  | 'lofi_beats'
  | 'cafe_jazz'
  | 'cello_meditation'
  | 'harp_dreams'
  | 'campfire_night'
  | 'tibetan_bowls'
  | 'spring_birds';

export type AmbientPlaybackPhase = 'idle' | 'loading' | 'playing' | 'between' | 'paused';

export interface AmbientContextInput {
  category?: string;
  title?: string;
  presetId?: string;
  mode?: 'single' | 'dialogue';
  voiceId?: string;
  character1Voice?: string;
  isTranslatedForeign?: boolean;
  text?: string;
  subtitle?: string;
  chunkIndex?: number;
  totalChunks?: number;
  isChapterEnd?: boolean;
  isChapterOpening?: boolean;
  previousPreset?: AmbientPresetId;
  chunksSinceSwitch?: number;
}

export interface AmbientContextDecision {
  preset: AmbientPresetId;
  variation: number;
  pauseVolume: number;
  speakingVolume: number;
  crossfadeMs: number;
  reason: string;
  nextChunksSinceSwitch: number;
}

export const ALL_AMBIENT_PRESETS: readonly AmbientPresetId[] = [
  'vov_piano',
  'vov_guitar',
  'vov_flute',
  'warm_strings',
  'night_rain',
  'night_wind',
  'soft_stream',
  'lofi_beats',
  'cafe_jazz',
  'cello_meditation',
  'harp_dreams',
  'campfire_night',
  'tibetan_bowls',
  'spring_birds',
] as const;

const DEEP_MALE_VOICES = new Set(['Enceladus', 'Charon', 'Algenib', 'Orus', 'Fenrir', 'Puck']);

const PRESET_ORDER_WEIGHT: Record<AmbientPresetId, number> = {
  vov_piano: 0,
  vov_guitar: 1,
  vov_flute: 2,
  warm_strings: 3,
  night_rain: 4,
  night_wind: 5,
  soft_stream: 6,
  lofi_beats: 7,
  cafe_jazz: 8,
  cello_meditation: 9,
  harp_dreams: 10,
  campfire_night: 11,
  tibetan_bowls: 12,
  spring_birds: 13,
};

interface MoodRule {
  preset: AmbientPresetId;
  weight: number;
  tokens: readonly string[];
}

const SCENE_MOOD_RULES: readonly MoodRule[] = [
  {
    preset: 'night_rain',
    weight: 2.7,
    tokens: [
      'mưa đêm', 'mưa phùn', 'mưa rào', 'giọt mưa', 'hạt mưa', 'tiếng mưa', 'cơn mưa',
      'mái hiên', 'tí tách', 'sấm chớp', 'dông bão', 'cơn giông', 'ướt sũng', 'lũ lụt',
      'mua dem', 'mua phun', 'tieng mua', 'con mua', 'ti tach', 'sam chop', 'dong bao',
      'rain', 'rainfall', 'raindrop', 'drizzle', 'downpour', 'thunderstorm', 'pouring',
    ],
  },
  {
    preset: 'night_wind',
    weight: 2.5,
    tokens: [
      'gió lạnh', 'gió bấc', 'gió hú', 'tiếng gió', 'đêm khuya', 'đêm thâu', 'nửa đêm',
      'sương mù', 'bóng tối', 'lạnh lẽo', 'hoang vu', 'rùng mình', 'ám ảnh', 'bí ẩn',
      'ngõ vắng', 'nghĩa trang', 'ma quái', 'tĩnh mịch', 'cô tịch',
      'gio lanh', 'dem khuya', 'suong mu', 'bong toi', 'lanh leo', 'am anh', 'bi an',
      'wind', 'breeze', 'midnight', 'fog', 'mist', 'shadow', 'eerie', 'mysterious', 'darkness',
    ],
  },
  {
    preset: 'soft_stream',
    weight: 2.4,
    tokens: [
      'dòng suối', 'con suối', 'tiếng suối', 'bờ sông', 'dòng sông', 'mặt hồ', 'thác nước',
      'sóng vỗ', 'bãi biển', 'khu rừng', 'bình minh', 'nắng sớm', 'khu vườn', 'tĩnh lặng',
      'hơi thở', 'thiền định', 'thanh thản', 'an nhiên',
      'dong suoi', 'con suoi', 'tieng suoi', 'dong song', 'mat ho', 'binh minh', 'an nhien',
      'stream', 'brook', 'creek', 'river', 'waterfall', 'lake', 'waves', 'forest', 'garden', 'serene',
    ],
  },
  {
    preset: 'vov_flute',
    weight: 2.5,
    tokens: [
      'tiếng sáo', 'sáo trúc', 'ánh trăng', 'dưới trăng', 'bến đò', 'đồng quê', 'lũy tre',
      'cổ xưa', 'triều đại', 'giang hồ', 'kiếm khách', 'sư phụ', 'thiền viện', 'ngôi chùa',
      'chén trà', 'kinh thành', 'hoàng cung', 'lịch sử', 'cố hương',
      'tieng sao', 'anh trang', 'ben do', 'dong que', 'giang ho', 'kiem khach', 'co huong',
      'flute', 'bamboo', 'moonlight', 'ancient', 'dynasty', 'temple', 'monastery', 'tea',
    ],
  },
  {
    preset: 'vov_guitar',
    weight: 2.2,
    tokens: [
      'ký ức', 'kỷ niệm', 'tuổi thơ', 'hồi ức', 'chuyến đi', 'đường dài', 'ga tàu',
      'quán cà phê', 'hoàng hôn', 'chiều tà', 'lá vàng', 'mùa thu', 'bạn cũ', 'gia đình',
      'lá thư', 'quê nhà', 'thời gian', 'năm tháng', 'du ký',
      'ky uc', 'ky niem', 'tuoi tho', 'hoi uc', 'hoang hon', 'mua thu', 'que nha',
      'guitar', 'childhood', 'memory', 'nostalgia', 'journey', 'autumn', 'sunset', 'hometown',
    ],
  },
  {
    preset: 'vov_piano',
    weight: 2.1,
    tokens: [
      'tâm sự', 'nỗi nhớ', 'nước mắt', 'lặng lẽ', 'cô đơn', 'yêu thương', 'trái tim',
      'hạnh phúc', 'bình yên', 'giấc mơ', 'khung cửa', 'ánh đèn', 'nhẹ nhàng', 'thầm thì',
      'suy tư', 'triết lý', 'cuộc đời', 'tình yêu',
      'tam su', 'noi nho', 'nuoc mat', 'lang le', 'co don', 'trai tim', 'binh yen',
      'piano', 'tender', 'longing', 'tears', 'dream', 'gentle', 'solitude', 'heart',
    ],
  },
  {
    preset: 'warm_strings',
    weight: 2.4,
    tokens: [
      'kịch tính', 'chiến trường', 'định mệnh', 'bi tráng', 'vĩnh biệt', 'hy sinh',
      'cao trào', 'hồi hộp', 'khẩn trương', 'sụp đổ', 'bùng nổ', 'truy đuổi', 'tuyệt vọng',
      'lời thề', 'nghẹt thở', 'dữ dội', 'bão táp',
      'kich tinh', 'chien truong', 'dinh menh', 'bi trang', 'cao trao', 'hoi hop', 'khan truong',
      'destiny', 'battle', 'tragic', 'climax', 'suspense', 'farewell', 'urgent', 'dramatic',
    ],
  },
  {
    preset: 'lofi_beats',
    weight: 2.3,
    tokens: [
      'chill', 'study', 'relax', 'thư giãn', 'buổi tối', 'đêm khuya', 'nhẹ nhàng', 'lững lờ',
      'thanh bình', 'thong thả', 'gác mái', 'cửa sổ', 'mưa nhẹ', 'hoài niệm',
      'lofi', 'beats', 'cozy', 'evening', 'study session',
    ],
  },
  {
    preset: 'cafe_jazz',
    weight: 2.3,
    tokens: [
      'cà phê', 'quán nhỏ', 'góc phố', 'bản nhạc', 'jazz', 'giai điệu', 'thưởng thức',
      'trầm ngâm', 'trò chuyện', 'tâm tình', 'gặp gỡ', 'buổi chiều',
      'cafe', 'coffee', 'lounge', 'smooth jazz', 'saxophone', 'rhodes',
    ],
  },
  {
    preset: 'cello_meditation',
    weight: 2.4,
    tokens: [
      'trầm buồn', 'suy ngẫm', 'thâm trầm', 'nội tâm', 'cô độc', 'trầm mặc', 'triết lý',
      'chiêm nghiệm', 'bi thương', 'lặng thầm', 'tận cùng',
      'cello', 'meditation', 'deep', 'melancholy', 'reflective', 'soulful',
    ],
  },
  {
    preset: 'harp_dreams',
    weight: 2.4,
    tokens: [
      'cổ tích', 'thần tiên', 'huyền ảo', 'giấc mơ', 'cung điện', 'tiên nữ', 'phép thuật',
      'long lanh', 'huyền bí', 'thanh tao', 'suối nguồn',
      'harp', 'dreams', 'fairy tale', 'magic', 'ethereal', 'sparkling', 'fantasy',
    ],
  },
  {
    preset: 'campfire_night',
    weight: 2.5,
    tokens: [
      'lửa trại', 'đêm đông', 'ấm áp', 'bập bùng', 'trò chuyện', 'kể chuyện', 'ngoài trời',
      'cắm trại', 'rừng sâu', 'ngôi sao', 'trời đêm',
      'campfire', 'fire', 'crackling', 'warmth', 'outdoors', 'stars', 'night camping',
    ],
  },
  {
    preset: 'tibetan_bowls',
    weight: 2.5,
    tokens: [
      'thiền', 'tỉnh thức', 'an lạc', 'giác ngộ', 'tâm linh', 'năng lượng', 'chữa lành',
      'buông xả', 'chánh niệm', 'yoga', 'thanh tịnh',
      'tibetan bowl', 'singing bowl', 'meditation', 'mindfulness', 'healing', 'chakra', 'zen',
    ],
  },
  {
    preset: 'spring_birds',
    weight: 2.5,
    tokens: [
      'mùa xuân', 'chim hót', 'buổi sáng', 'bình minh', 'khu vườn', 'hoa nở', 'cành cây',
      'trong lành', 'tươi mát', 'đồng cỏ', 'nắng vàng',
      'spring', 'birds', 'chirping', 'morning', 'garden', 'fresh', 'nature', 'meadow',
    ],
  },
];

function stripVietnameseDiacritics(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function addScore(scores: Record<AmbientPresetId, number>, preset: AmbientPresetId, delta: number): void {
  scores[preset] += delta;
}

function applyBookProfilePriors(
  scores: Record<AmbientPresetId, number>,
  presetId: string,
  metaFolded: string,
): void {
  switch (presetId) {
    case 'history_knowledge':
      addScore(scores, 'vov_flute', 2.4);
      addScore(scores, 'vov_guitar', 1.4);
      addScore(scores, 'warm_strings', 1.2);
      addScore(scores, 'vov_piano', 0.6);
      break;
    case 'selfhelp_business':
      addScore(scores, 'vov_piano', 1.9);
      addScore(scores, 'soft_stream', 1.8);
      addScore(scores, 'vov_guitar', 1.0);
      addScore(scores, 'night_wind', 0.7);
      break;
    case 'mystery_action':
      addScore(scores, 'night_wind', 2.1);
      addScore(scores, 'warm_strings', 2.0);
      addScore(scores, 'night_rain', 1.3);
      addScore(scores, 'vov_piano', 0.5);
      break;
    case 'kids_light':
      addScore(scores, 'vov_guitar', 2.2);
      addScore(scores, 'soft_stream', 1.7);
      addScore(scores, 'vov_piano', 1.2);
      addScore(scores, 'vov_flute', 0.8);
      break;
    case 'literature':
    default:
      addScore(scores, 'vov_piano', 2.1);
      addScore(scores, 'vov_guitar', 1.8);
      addScore(scores, 'warm_strings', 1.1);
      addScore(scores, 'vov_flute', 0.9);
      break;
  }

  if (/\b(kiem hiep|co trang|lich su|su thi|tam quoc|thuy hu|truyen kieu|dong phuong|phat giao|thien)\b/.test(metaFolded)) {
    addScore(scores, 'vov_flute', 1.6);
  }
  if (/\b(trinh tham|kinh di|huyen bi|vu an|mat tham|ma quai|sherlock|horror|mystery|thriller)\b/.test(metaFolded)) {
    addScore(scores, 'night_wind', 1.5);
    addScore(scores, 'warm_strings', 1.3);
  }
  if (/\b(tieu thuyet|van hoc|truyen ngan|ngon tinh|hoi ky|tan van|tho|dem khuya)\b/.test(metaFolded)) {
    addScore(scores, 'vov_piano', 1.1);
    addScore(scores, 'vov_guitar', 0.9);
  }
  if (/\b(ky nang|kinh doanh|tam ly|suc khoe|tu duy|triet hoc|khoa hoc|self-help|philosophy)\b/.test(metaFolded)) {
    addScore(scores, 'soft_stream', 1.1);
    addScore(scores, 'vov_piano', 0.9);
  }
  if (/\b(thieu nhi|co tich|du ky|thien nhien|dong que)\b/.test(metaFolded)) {
    addScore(scores, 'vov_guitar', 1.1);
    addScore(scores, 'soft_stream', 1.0);
  }
}

function fastStringHash(text: string): number {
  let h = 2166136261;
  const len = Math.min(text.length, 320);
  for (let i = 0; i < len; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function countOccurrences(haystack: string, needle: string, maxHits = 3): number {
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1 && count < maxHits) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

function estimateDialogueDensity(sample: string): number {
  if (!sample) return 0;
  let quoteMarks = 0;
  let lineStartsDash = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const ch = sample[i];
    if (ch === '"' || ch === '“' || ch === '”' || ch === '«' || ch === '»') {
      quoteMarks += 1;
    } else if ((ch === '—' || ch === '-') && (i === 0 || sample[i - 1] === '\n')) {
      lineStartsDash += 1;
    }
  }
  const dialogueUnits = quoteMarks / 2 + lineStartsDash;
  return Math.min(1, (dialogueUnits * 70) / Math.max(120, sample.length));
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function analyzeAmbientContext(input: AmbientContextInput): AmbientContextDecision {
  const scores: Record<AmbientPresetId, number> = {
    vov_piano: 0.4,
    vov_guitar: 0.35,
    vov_flute: 0.2,
    warm_strings: 0.15,
    night_rain: 0.1,
    night_wind: 0.1,
    soft_stream: 0.15,
    lofi_beats: 0.2,
    cafe_jazz: 0.2,
    cello_meditation: 0.15,
    harp_dreams: 0.18,
    campfire_night: 0.12,
    tibetan_bowls: 0.15,
    spring_birds: 0.18,
  };

  const presetId = (input.presetId || 'literature').trim();
  const metaRaw = `${input.category || ''} ${input.title || ''} ${input.subtitle || ''}`.slice(0, 420).toLowerCase();
  const metaFolded = stripVietnameseDiacritics(metaRaw);
  applyBookProfilePriors(scores, presetId, metaFolded);

  const rawText = (input.text || '').slice(0, 2200);
  const combinedSample = `${input.subtitle || ''} ${rawText}`.trim();
  const lowerSample = combinedSample.toLowerCase();
  const foldedSample = stripVietnameseDiacritics(lowerSample);

  const hitReasons: Array<{ preset: AmbientPresetId; hits: number }> = [];
  let totalMoodHits = 0;

  if (lowerSample.length > 0) {
    for (const rule of SCENE_MOOD_RULES) {
      let ruleHits = 0;
      for (let i = 0; i < rule.tokens.length; i += 1) {
        const token = rule.tokens[i];
        const target = /[^\x00-\x7F]/.test(token) ? lowerSample : foldedSample;
        if (target.includes(token)) {
          ruleHits += countOccurrences(target, token, 3);
        }
      }
      if (ruleHits > 0) {
        const capped = Math.min(3.4, ruleHits);
        addScore(scores, rule.preset, capped * rule.weight);
        totalMoodHits += ruleHits;
        hitReasons.push({ preset: rule.preset, hits: ruleHits });
      }
    }
  }

  // Punctuation / dramatic intensity & pacing cues
  let exclamations = 0;
  let ellipses = 0;
  let questions = 0;
  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (ch === '!') exclamations += 1;
    else if (ch === '?') questions += 1;
    else if (ch === '…' || (ch === '.' && rawText[i + 1] === '.' && rawText[i + 2] === '.')) {
      ellipses += 1;
    }
  }

  const dialogueDensity = estimateDialogueDensity(rawText);
  if (exclamations >= 2) {
    addScore(scores, 'warm_strings', Math.min(2.0, exclamations * 0.55));
    addScore(scores, 'night_wind', Math.min(1.1, exclamations * 0.25));
  }
  if (ellipses >= 2 || questions >= 2) {
    addScore(scores, 'vov_piano', 0.85);
    addScore(scores, 'vov_guitar', 0.55);
  }
  if (dialogueDensity >= 0.35) {
    addScore(scores, 'vov_guitar', 0.65);
    addScore(scores, 'vov_piano', 0.65);
  }

  const chunkIndex = typeof input.chunkIndex === 'number' && Number.isFinite(input.chunkIndex)
    ? Math.max(0, Math.floor(input.chunkIndex))
    : 0;
  const isChapterOpening = Boolean(
    input.isChapterOpening ||
    chunkIndex === 0 ||
    /^(chương|hoi|phan|chapter|prologue)\s+\d+/i.test((input.subtitle || rawText.slice(0, 48)).trim()),
  );
  const isChapterEnd = Boolean(input.isChapterEnd);

  if (isChapterOpening) {
    addScore(scores, 'vov_piano', 0.9);
    addScore(scores, 'vov_guitar', 0.8);
    if (presetId === 'history_knowledge') {
      addScore(scores, 'vov_flute', 0.9);
    }
  }
  if (isChapterEnd) {
    addScore(scores, 'vov_piano', 1.0);
    addScore(scores, 'warm_strings', 0.9);
  }

  // Deterministic gentle variety when prose has no strong environmental override (for long multi-chapter listening)
  if (totalMoodHits === 0 && input.previousPreset === undefined) {
    const bucket = (chunkIndex + fastStringHash(input.title || '')) % 3;
    if (presetId === 'literature' && bucket === 1) addScore(scores, 'vov_guitar', 0.65);
    if (presetId === 'literature' && bucket === 2) addScore(scores, 'vov_flute', 0.55);
    if (presetId === 'selfhelp_business' && bucket === 1) addScore(scores, 'soft_stream', 0.65);
  }

  // Hysteresis / anti-jitter dwell guard so background instrument transitions gracefully rather than hopping every chunk
  const chunksSinceSwitch = typeof input.chunksSinceSwitch === 'number' && Number.isFinite(input.chunksSinceSwitch)
    ? Math.max(0, Math.floor(input.chunksSinceSwitch))
    : 0;
  const previousPreset = input.previousPreset;
  if (previousPreset && previousPreset in scores && !isChapterOpening) {
    const dwellBonus = chunksSinceSwitch === 0 ? 2.4 : chunksSinceSwitch === 1 ? 1.6 : chunksSinceSwitch === 2 ? 0.9 : 0.35;
    addScore(scores, previousPreset, dwellBonus);
  }

  let bestPreset: AmbientPresetId = 'vov_piano';
  let bestScore = -Infinity;
  for (const preset of ALL_AMBIENT_PRESETS) {
    const score = scores[preset];
    if (score > bestScore + 1e-6) {
      bestScore = score;
      bestPreset = preset;
    }
  }

  const switched = previousPreset !== undefined && bestPreset !== previousPreset;
  const nextChunksSinceSwitch = switched ? 0 : (previousPreset ? chunksSinceSwitch + 1 : 0);

  // Deterministic variation 0..3 cycling smoothly across chunks
  const variation = (chunkIndex + PRESET_ORDER_WEIGHT[bestPreset] + (fastStringHash(rawText.slice(0, 96)) & 3)) % 4;

  // Compute smart pauseVolume & speakingVolume based on voice timbre, dialogue density, genre & chapter rhythm
  let basePauseVolume = 0.205;
  let baseSpeakingVolume = 0.072;

  if (bestPreset === 'warm_strings' || bestPreset === 'night_wind') {
    basePauseVolume = 0.19;
    baseSpeakingVolume = 0.066;
  } else if (bestPreset === 'night_rain' || bestPreset === 'soft_stream') {
    basePauseVolume = 0.195;
    baseSpeakingVolume = 0.068;
  } else if (bestPreset === 'vov_flute') {
    basePauseVolume = 0.185;
    baseSpeakingVolume = 0.064;
  }

  if (isChapterEnd || isChapterOpening) {
    basePauseVolume += 0.025;
  }

  let voiceScale = 1.0;
  if (input.voiceId && DEEP_MALE_VOICES.has(input.voiceId)) {
    voiceScale *= 0.9;
  }
  if (input.mode === 'dialogue') {
    voiceScale *= 0.88;
  } else if (dialogueDensity >= 0.4) {
    voiceScale *= 0.92;
  }
  if (presetId === 'selfhelp_business') {
    voiceScale *= 0.84;
  } else if (presetId === 'literature') {
    voiceScale *= 1.04;
  }
  if (input.isTranslatedForeign) {
    voiceScale *= 0.92;
  }
  if (exclamations >= 3) {
    // High dramatic punctuation slightly lowers bed so intense speech stands clear
    voiceScale *= 0.92;
  }

  const pauseVolume = Number(clamp(basePauseVolume * (0.65 + 0.35 * voiceScale), 0.14, 0.245).toFixed(3));
  const rawSpeaking = clamp(baseSpeakingVolume * voiceScale, 0.048, 0.098);
  const speakingVolume = Number(Math.min(rawSpeaking, pauseVolume * 0.44).toFixed(3));

  const crossfadeMs = switched
    ? (isChapterOpening || isChapterEnd ? 1850 : 1550)
    : 1200;

  hitReasons.sort((a, b) => b.hits - a.hits);
  const reason = hitReasons[0]?.preset === bestPreset
    ? `scene:${bestPreset}`
    : isChapterEnd
      ? `chapter-end:${bestPreset}`
      : isChapterOpening
        ? `chapter-open:${bestPreset}`
        : `profile:${presetId}->${bestPreset}`;

  return {
    preset: bestPreset,
    variation,
    pauseVolume,
    speakingVolume,
    crossfadeMs,
    reason,
    nextChunksSinceSwitch,
  };
}
