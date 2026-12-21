export type BookLanguageCode =
  | 'vi'
  | 'en'
  | 'zh'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'es'
  | 'other';

export type LanguageOverrideMode = 'auto' | 'vi' | 'foreign';

export const LANGUAGE_DISPLAY_NAMES: Record<BookLanguageCode, string> = {
  vi: 'Tiếng Việt',
  en: 'Tiếng Anh',
  zh: 'Tiếng Trung',
  ja: 'Tiếng Nhật',
  ko: 'Tiếng Hàn',
  fr: 'Tiếng Pháp',
  de: 'Tiếng Đức',
  es: 'Tiếng Tây Ban Nha',
  other: 'Ngoại ngữ',
};

export const LANGUAGE_NATIVE_PROMPT_NAMES: Record<BookLanguageCode, string> = {
  vi: 'Vietnamese',
  en: 'English',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  other: 'the original language',
};

const UNIQUE_VIETNAMESE_CHARS_REGEX =
  /[ăâđêôơưĂÂĐÊÔƠƯảãạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏõọồốổỗộờớởỡợủũụừứửữựỷỹỵẢÃẠẰẮẲẴẶẦẤẨẪẬẺẼẸỀẾỂỄỆỈĨỊỎÕỌỒỐỔỖỘỜỚỞỠỢỦŨỤỪỨỬỮỰỶỸỴ]/g;
const GENERAL_VIETNAMESE_CHARS_REGEX =
  /[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/gi;
const KANA_CHARS_REGEX = /[\u3040-\u309F\u30A0-\u30FF]/g;
const HANGUL_CHARS_REGEX = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g;
const CJK_CHARS_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;

const VIETNAMESE_COMMON_WORDS_REGEX =
  /\b(?:của|và|những|trong|không|được|người|một|cho|như|với|này|khi|đã|rất|từ|về|cũng|nhiều|nhưng)\b/gi;
const FRENCH_COMMON_WORDS_REGEX =
  /\b(?:le|la|les|des|du|une|dans|pour|avec|vous|nous|cette|qui|que|est|sont|mais|sur|pas)\b/gi;
const GERMAN_COMMON_WORDS_REGEX =
  /\b(?:der|die|das|und|ist|ein|eine|nicht|mit|auf|für|sich|des|dem|den|zu|von|aus)\b/gi;
const SPANISH_COMMON_WORDS_REGEX =
  /\b(?:el|la|los|las|una|uno|para|con|por|que|como|pero|del|en|es|son|más|sus|muy)\b/gi;
const ENGLISH_COMMON_WORDS_REGEX =
  /\b(?:the|and|that|have|for|not|with|you|this|but|his|from|they|she|which|would|there|their|what|were|when|been|about)\b/gi;

export function normalizeMetadataLanguageCode(metadataLanguage?: string | null): BookLanguageCode | null {
  const raw = String(metadataLanguage || '').trim().toLowerCase();
  if (!raw) return null;
  const primary = raw.split(/[-_]/)[0];
  switch (primary) {
    case 'vi':
    case 'vie':
    case 'vietnamese':
      return 'vi';
    case 'en':
    case 'eng':
    case 'english':
      return 'en';
    case 'zh':
    case 'chi':
    case 'zho':
    case 'cmn':
    case 'chinese':
      return 'zh';
    case 'ja':
    case 'jpn':
    case 'japanese':
      return 'ja';
    case 'ko':
    case 'kor':
    case 'korean':
      return 'ko';
    case 'fr':
    case 'fra':
    case 'fre':
    case 'french':
      return 'fr';
    case 'de':
    case 'deu':
    case 'ger':
    case 'german':
      return 'de';
    case 'es':
    case 'spa':
    case 'spanish':
      return 'es';
    default:
      return null;
  }
}

export function detectLanguageFromText(
  sampleText: string,
  metadataLanguage?: string | null,
): BookLanguageCode {
  const sample = String(sampleText || '').slice(0, 6000);
  const metadataCode = normalizeMetadataLanguageCode(metadataLanguage);
  const letterCount = (sample.match(/\p{L}/gu) || []).length;

  if (letterCount < 12) {
    return metadataCode || 'vi';
  }

  const kanaCount = (sample.match(KANA_CHARS_REGEX) || []).length;
  if (kanaCount >= 4) {
    return 'ja';
  }

  const hangulCount = (sample.match(HANGUL_CHARS_REGEX) || []).length;
  if (hangulCount >= 4) {
    return 'ko';
  }

  const cjkCount = (sample.match(CJK_CHARS_REGEX) || []).length;
  if (cjkCount >= 6 && cjkCount / Math.max(1, letterCount) >= 0.15) {
    return 'zh';
  }

  const uniqueViCount = (sample.match(UNIQUE_VIETNAMESE_CHARS_REGEX) || []).length;
  const generalViCount = (sample.match(GENERAL_VIETNAMESE_CHARS_REGEX) || []).length;
  const viWords = (sample.match(VIETNAMESE_COMMON_WORDS_REGEX) || []).length;

  if (uniqueViCount >= 2 || viWords >= 2 || (generalViCount / letterCount >= 0.035 && uniqueViCount >= 1)) {
    return 'vi';
  }

  const frenchAccents = (sample.match(/[çœæàâèéêëîïôùûüÿ]/gi) || []).length;
  const frenchWords = (sample.match(FRENCH_COMMON_WORDS_REGEX) || []).length;
  if (frenchWords >= 3 && (frenchAccents >= 1 || frenchWords >= 6)) {
    return 'fr';
  }

  const germanChars = (sample.match(/[äöüß]/gi) || []).length;
  const germanWords = (sample.match(GERMAN_COMMON_WORDS_REGEX) || []).length;
  if (germanWords >= 3 && (germanChars >= 1 || germanWords >= 6)) {
    return 'de';
  }

  const spanishChars = (sample.match(/[ñ¿¡áéíóúü]/gi) || []).length;
  const spanishWords = (sample.match(SPANISH_COMMON_WORDS_REGEX) || []).length;
  if (spanishWords >= 3 && (spanishChars >= 1 || spanishWords >= 6)) {
    return 'es';
  }

  const englishWords = (sample.match(ENGLISH_COMMON_WORDS_REGEX) || []).length;
  if (englishWords >= 2 || (metadataCode === 'en' && uniqueViCount === 0)) {
    return 'en';
  }

  if (metadataCode) {
    return metadataCode;
  }

  // Fallback for Latin prose without Vietnamese diacritics (assume English when sufficient Latin words exist)
  const latinLetters = (sample.match(/[a-zA-Z]/g) || []).length;
  if (latinLetters >= 40 && uniqueViCount === 0 && generalViCount === 0) {
    return 'en';
  }

  return 'vi';
}

export function resolveEffectiveLanguageCode(
  detectedLanguage: BookLanguageCode,
  overrideMode?: LanguageOverrideMode,
): BookLanguageCode {
  if (overrideMode === 'vi') {
    return 'vi';
  }
  if (overrideMode === 'foreign') {
    return detectedLanguage !== 'vi' ? detectedLanguage : 'en';
  }
  return detectedLanguage;
}

export function getLanguageDisplayLabel(code: BookLanguageCode): string {
  return LANGUAGE_DISPLAY_NAMES[code] || LANGUAGE_DISPLAY_NAMES.other;
}
