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

// Strictly Vietnamese characters NOT shared with French, German, Spanish, Portuguese, or Romanian
// (excludes â, ê, ô, ã, õ, and bare ă which appears in Romanian!)
const STRICT_VIETNAMESE_VOWELS_REGEX =
  /[ơưƠƯảạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏọồốổỗộờớởỡợủũụừứửữựỷỹỵẢẠẰẮẲẴẶẦẤẨẪẬẺẼẸỀẾỂỄỆỈĨỊỎỌỒỐỔỖỘỜỚỞỠỢỦŨỤỪỨỬỮỰỶỸỴ]/g;
const STRICT_VIETNAMESE_CHARS_REGEX =
  /[đơưĐƠƯảạằắẳẵặầấẩẫậẻẽẹềếểễệỉĩịỏọồốổỗộờớởỡợủũụừứửữựỷỹỵẢẠẰẮẲẴẶẦẤẨẪẬẺẼẸỀẾỂỄỆỈĨỊỎỌỒỐỔỖỘỜỚỞỠỢỦŨỤỪỨỬỮỰỶỸỴ]/g;
const GENERAL_VIETNAMESE_CHARS_REGEX =
  /[àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]/gi;
const KANA_CHARS_REGEX = /[\u3040-\u309F\u30A0-\u30FF]/g;
const HANGUL_CHARS_REGEX = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g;
const CJK_CHARS_REGEX = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;

const VIETNAMESE_COMMON_WORDS_REGEX =
  /(?<![\p{L}\p{N}])(?:của|và|những|trong|không|được|người|một|như|với|này|khi|đã|rất|từ|về|cũng|nhiều|nhưng|các|là|có|để|theo|trên|đến|tại|vào|sau|sẽ|bởi|vì|hoặc|mà|thì|còn|chỉ|đang)(?![\p{L}\p{N}])/giu;
const FRENCH_COMMON_WORDS_REGEX =
  /(?<![\p{L}\p{N}])(?:le|la|les|des|du|un|une|dans|pour|avec|vous|nous|cette|cet|ces|qui|que|est|sont|mais|sur|pas|plus|tout|tous|très|bien|être|avoir|faire|comme|sans|aussi|chez|leur|leurs|entre|donc|car|où|même|déjà|après|avant|encore|aux|son|ses|notre|votre)(?![\p{L}\p{N}])/giu;
const FRENCH_ELISIONS_REGEX =
  /(?<![\p{L}\p{N}])(?:l|d|j|m|t|s|n|c|qu)['’](?=\p{L})/giu;
const FRENCH_UNIQUE_CHARS_REGEX = /[çœæëïÿûùÇŒÆËÏŸÛÙ]/g;
const FRENCH_SHARED_ACCENTS_REGEX = /[àâèéêîôÀÂÈÉÊÎÔ]/g;
const GERMAN_COMMON_WORDS_REGEX =
  /(?<![\p{L}\p{N}])(?:der|die|das|und|ist|ein|eine|nicht|mit|auf|für|sich|des|dem|den|zu|von|aus|auch|aber|oder|wie|nach|noch|nur|bei|sind|wird|war|wir|sie|ihr|einer|einem|einen)(?![\p{L}\p{N}])/giu;
const GERMAN_UNIQUE_CHARS_REGEX = /[äöüßÄÖÜ]/g;
const SPANISH_COMMON_WORDS_REGEX =
  /(?<![\p{L}\p{N}])(?:el|la|los|las|una|uno|para|con|por|que|como|pero|del|en|es|son|más|sus|muy|sin|sobre|entre|todo|todos|esta|este|estos|estas|fue|era|hay|también|cuando|donde)(?![\p{L}\p{N}])/giu;
const SPANISH_UNIQUE_CHARS_REGEX = /[ñ¿¡Ñ]/g;
const SPANISH_SHARED_ACCENTS_REGEX = /[áéíóúüÁÉÍÓÚÜ]/g;
const ENGLISH_COMMON_WORDS_REGEX =
  /(?<![\p{L}\p{N}])(?:the|and|that|have|for|not|with|you|this|but|his|from|they|she|which|would|there|their|what|were|when|been|about|into|only|other|than|then|also|could|will|some|more|just|over|such|after)(?![\p{L}\p{N}])/giu;

// Other Latin-script languages (Portuguese, Italian, Romanian, Polish, Czech, Turkish, Dutch, Nordic, Indonesian/Malay)
const OTHER_LATIN_UNIQUE_CHARS_REGEX = /[șțŞŢłńśźążęćřěůčšžőűåøæþðğşıİãõÃÕ]/g;
const OTHER_LATIN_COMMON_WORDS_REGEX =
  /(?<![\p{L}\p{N}])(?:não|são|você|vocês|muito|também|porque|tudo|pelo|pela|estão|foram|ainda|sem|assim|aqui|agora|che|non|per|sono|della|delle|degli|nella|questo|questa|più|perché|anche|molto|tutto|tutti|stato|sulla|het|een|van|voor|niet|ook|maar|zijn|wordt|naar|bir|için|ile|değil|çok|var|gibi|nie|się|jest|dla|przez|tylko|bardzo|să|și|că|în|pentru|care|sunt|fost|yang|dan|tidak|dengan|untuk|adalah|akan|oleh)(?![\p{L}\p{N}])/giu;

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
    case 'pt':
    case 'por':
    case 'portuguese':
    case 'it':
    case 'ita':
    case 'italian':
    case 'ru':
    case 'rus':
    case 'russian':
    case 'uk':
    case 'ukr':
    case 'ukrainian':
    case 'th':
    case 'tha':
    case 'thai':
    case 'ar':
    case 'ara':
    case 'arabic':
    case 'hi':
    case 'hin':
    case 'hindi':
    case 'nl':
    case 'nld':
    case 'dut':
    case 'dutch':
    case 'pl':
    case 'pol':
    case 'polish':
    case 'tr':
    case 'tur':
    case 'turkish':
    case 'ro':
    case 'ron':
    case 'rum':
    case 'romanian':
    case 'id':
    case 'ind':
    case 'indonesian':
    case 'ms':
    case 'msa':
    case 'may':
    case 'malay':
    case 'sv':
    case 'swe':
    case 'swedish':
    case 'da':
    case 'dan':
    case 'danish':
    case 'no':
    case 'nor':
    case 'nb':
    case 'nn':
    case 'norwegian':
    case 'fi':
    case 'fin':
    case 'finnish':
    case 'el':
    case 'ell':
    case 'gre':
    case 'greek':
    case 'he':
    case 'heb':
    case 'hebrew':
      return 'other';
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
  const cjkCount = (sample.match(CJK_CHARS_REGEX) || []).length;
  if (kanaCount >= 3 || (kanaCount >= 1 && cjkCount >= 3)) {
    return 'ja';
  }

  const hangulCount = (sample.match(HANGUL_CHARS_REGEX) || []).length;
  if (hangulCount >= 4 || (hangulCount >= 2 && hangulCount / Math.max(1, letterCount) >= 0.15)) {
    return 'ko';
  }

  if (cjkCount >= 6 && cjkCount / Math.max(1, letterCount) >= 0.15) {
    return 'zh';
  }

  const latinScriptCount = (sample.match(/\p{Script=Latin}/gu) || []).length;
  const otherNonLatinCount = Math.max(0, letterCount - kanaCount - hangulCount - cjkCount - latinScriptCount);
  if (otherNonLatinCount >= 6 && otherNonLatinCount / Math.max(1, letterCount) >= 0.25) {
    return metadataCode && metadataCode !== 'vi' ? metadataCode : 'other';
  }

  const strictViVowelsCount = (sample.match(STRICT_VIETNAMESE_VOWELS_REGEX) || []).length;
  const strictViCount = (sample.match(STRICT_VIETNAMESE_CHARS_REGEX) || []).length;
  const generalViCount = (sample.match(GENERAL_VIETNAMESE_CHARS_REGEX) || []).length;
  const viWords = (sample.match(VIETNAMESE_COMMON_WORDS_REGEX) || []).length;

  const frenchUniqueChars = (sample.match(FRENCH_UNIQUE_CHARS_REGEX) || []).length;
  const frenchSharedAccents = (sample.match(FRENCH_SHARED_ACCENTS_REGEX) || []).length;
  const frenchElisions = (sample.match(FRENCH_ELISIONS_REGEX) || []).length;
  const frenchWords = (sample.match(FRENCH_COMMON_WORDS_REGEX) || []).length;

  const germanChars = (sample.match(GERMAN_UNIQUE_CHARS_REGEX) || []).length;
  const germanWords = (sample.match(GERMAN_COMMON_WORDS_REGEX) || []).length;

  const spanishUniqueChars = (sample.match(SPANISH_UNIQUE_CHARS_REGEX) || []).length;
  const spanishAccents = (sample.match(SPANISH_SHARED_ACCENTS_REGEX) || []).length;
  const spanishWords = (sample.match(SPANISH_COMMON_WORDS_REGEX) || []).length;

  const englishWords = (sample.match(ENGLISH_COMMON_WORDS_REGEX) || []).length;

  const otherLatinUniqueChars = (sample.match(OTHER_LATIN_UNIQUE_CHARS_REGEX) || []).length;
  const otherLatinWords = (sample.match(OTHER_LATIN_COMMON_WORDS_REGEX) || []).length;

  const viScore =
    strictViVowelsCount * 4 +
    (strictViCount - strictViVowelsCount) * 2.5 +
    viWords * 2.5 +
    (strictViVowelsCount > 0 || viWords >= 2 ? Math.min(generalViCount, letterCount * 0.15) * 0.6 : 0);

  const frScore =
    frenchUniqueChars * 3.5 +
    frenchSharedAccents * 1.1 +
    frenchElisions * 2.5 +
    frenchWords * 2.2;

  const deScore =
    germanChars * 3.5 +
    germanWords * 2.2;

  const esScore =
    spanishUniqueChars * 4.5 +
    spanishAccents * 1.1 +
    spanishWords * 2.2;

  const enScore = englishWords * 2.2;

  const otherScore =
    otherLatinUniqueChars * 3.8 +
    otherLatinWords * 2.2;

  const candidates: Array<{ code: BookLanguageCode; score: number }> = [
    { code: 'vi', score: viScore },
    { code: 'fr', score: frScore },
    { code: 'de', score: deScore },
    { code: 'es', score: esScore },
    { code: 'en', score: enScore },
    { code: 'other', score: otherScore },
  ];
  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0];
  const second = candidates[1];

  if (top.code === 'vi') {
    if (strictViVowelsCount >= 2 && top.score > second.score * 1.05) {
      return 'vi';
    }
    if (strictViCount >= 2 && viWords >= 1 && top.score > second.score * 1.05) {
      return 'vi';
    }
    if (viWords >= 2 && top.score >= 5 && top.score > second.score * 1.1) {
      return 'vi';
    }
  } else if (top.code === 'fr') {
    if (
      (frenchWords >= 2 && (frenchUniqueChars >= 1 || frenchSharedAccents >= 1 || frenchElisions >= 1)) ||
      frenchWords >= 4 ||
      (frenchElisions >= 3 && top.score >= 7.5)
    ) {
      return 'fr';
    }
  } else if (top.code === 'de') {
    if ((germanWords >= 2 && germanChars >= 1) || germanWords >= 4) {
      return 'de';
    }
  } else if (top.code === 'es') {
    if ((spanishWords >= 2 && (spanishUniqueChars >= 1 || spanishAccents >= 1)) || spanishWords >= 4) {
      return 'es';
    }
  } else if (top.code === 'en') {
    if (englishWords >= 2 || (metadataCode === 'en' && strictViVowelsCount === 0)) {
      return 'en';
    }
  } else if (top.code === 'other') {
    if (otherLatinUniqueChars >= 2 || otherLatinWords >= 3) {
      return 'other';
    }
  }

  if (metadataCode) {
    return metadataCode;
  }

  // Fallback for Latin prose without Vietnamese markers (including shorter foreign titles/excerpts)
  const asciiLatinLetters = (sample.match(/[a-zA-Z]/g) || []).length;
  if (strictViVowelsCount === 0 && viWords <= 1 && latinScriptCount >= 12) {
    if (otherLatinUniqueChars >= 1 || generalViCount >= 2 || latinScriptCount - asciiLatinLetters >= 2) {
      return 'other';
    }
    if (asciiLatinLetters >= 12 && generalViCount === 0 && strictViCount === 0) {
      return 'en';
    }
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
