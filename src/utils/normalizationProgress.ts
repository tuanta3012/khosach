import { NORMALIZE_FIELD_KEYS, type BookRecord, type NormalizeFieldKey } from '../types';
import { isMetadataNotFound } from './metadataSentinel';

const VIETNAMESE_DIACRITIC_CHAR_RE =
  /[àáạảãăằắặẳẵâầấậẩẫèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

const VIETNAMESE_SPECIFIC_CHAR_RE =
  /[ăâđêôơưảãạắằẳẵặấầẩẫậẻẽẹếềểễệỉĩịỏõọốồổỗộởỡợủũụứừửữựỳỷỹỵ]/i;

const NON_LATIN_SCRIPT_RE =
  /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\u0370-\u03FF\u0900-\u097F]/;

const VIETNAMESE_STOPWORDS = new Set([
  'của',
  'và',
  'là',
  'được',
  'những',
  'một',
  'người',
  'với',
  'không',
  'này',
  'các',
  'đã',
  'cũng',
  'để',
  'nhưng',
  'rất',
  'đến',
  'tại',
  'lại',
  'bởi',
  'mình',
  'họ',
  'chỉ',
  'sẽ',
  'nếu',
  'đó',
  'nào',
  'nhiều',
  'rồi',
  'hơn',
  'giữa',
  'còn',
  'bằng',
  'đều',
  'phải',
  'thể',
  'làm',
  'trước',
  'đời',
  'cuộc',
  'sách',
  'cuốn',
  'tác',
  'phẩm',
  'câu',
  'chuyện',
  'về',
  'từ',
  'trên',
]);

const ENGLISH_STOPWORDS = new Set([
  'the',
  'and',
  'of',
  'that',
  'with',
  'from',
  'this',
  'for',
  'are',
  'was',
  'were',
  'his',
  'her',
  'their',
  'into',
  'about',
  'through',
  'novel',
  'story',
  'book',
  'author',
  'who',
  'which',
  'when',
  'while',
  'between',
  'over',
  'after',
  'before',
  'years',
  'has',
  'have',
  'had',
  'been',
  'will',
  'would',
  'its',
  'not',
  'but',
  'they',
  'them',
  'more',
  'most',
  'is',
  'it',
  'life',
  'world',
  'young',
  'man',
  'woman',
  'set',
  'tells',
  'follows',
  'following',
  'during',
  'tale',
  'classic',
  'epic',
  'journey',
  'family',
  'love',
  'history',
  'modern',
  'against',
  'across',
  'inside',
  'without',
  'becomes',
  'discovers',
  'reveals',
  'explores',
  'portrait',
  'memoir',
  'essay',
  'collection',
  'human',
  'time',
  'people',
  'new',
  'old',
  'first',
  'last',
  'true',
  'dark',
  'deep',
  'small',
  'great',
  'how',
  'why',
  'what',
  'where',
  'also',
  'only',
  'even',
  'still',
  'just',
  'very',
  'much',
  'many',
  'some',
  'such',
  'each',
  'every',
  'both',
  'never',
  'always',
  'among',
  'around',
  'within',
  'beyond',
  'under',
  'above',
  'towards',
  'toward',
  'upon',
]);

/**
 * Nhận diện bản tóm tắt đang là ngoại ngữ (tiếng Anh, Pháp, Nhật, Trung, Nga...)
 * để chế độ hiệu chỉnh tự động dịch/viết lại sang tiếng Việt.
 * Bảo vệ các bản tóm tắt tiếng Việt có chứa tên sách hoặc tên riêng nước ngoài.
 */
export function isForeignSummary(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const cleaned = value.trim();
  if (!cleaned || isMetadataNotFound(cleaned)) return false;

  let nonLatinForeignChars = 0;
  let totalLetters = 0;
  for (const ch of cleaned) {
    if (/\p{L}/u.test(ch)) {
      totalLetters += 1;
      if (NON_LATIN_SCRIPT_RE.test(ch)) {
        nonLatinForeignChars += 1;
      }
    }
  }

  if (totalLetters >= 8 && nonLatinForeignChars / totalLetters >= 0.35) {
    return true;
  }

  const words = cleaned.match(/\p{L}+/gu) || [];
  if (words.length < 6) return false;

  let viWords = 0;
  let viSpecificWords = 0;
  let viStopwordCount = 0;
  let enStopwordCount = 0;

  for (const rawWord of words) {
    const word = rawWord.toLocaleLowerCase('vi');
    if (VIETNAMESE_DIACRITIC_CHAR_RE.test(word)) viWords += 1;
    if (VIETNAMESE_SPECIFIC_CHAR_RE.test(word)) viSpecificWords += 1;
    if (VIETNAMESE_STOPWORDS.has(word)) viStopwordCount += 1;
    if (ENGLISH_STOPWORDS.has(word)) enStopwordCount += 1;
  }

  const viWordRatio = viWords / words.length;
  const viSpecificRatio = viSpecificWords / words.length;

  // Tóm tắt song ngữ / tiếng Anh áp đảo (ví dụ mở đầu ngắn tiếng Việt rồi dán mô tả tiếng Anh dài)
  if (enStopwordCount >= 6 && enStopwordCount > viStopwordCount * 2 && viWordRatio < 0.45) {
    return true;
  }

  // Văn bản tiếng Việt rõ ràng (kể cả khi xen lẫn tên riêng/nhan đề tiếng nước ngoài)
  if (viWordRatio >= 0.25 && viStopwordCount >= 1) return false;
  if (viWordRatio >= 0.35 && viSpecificRatio >= 0.08 && enStopwordCount < 4) return false;

  // Tóm tắt tiếng Anh (kể cả khi trích tên tác giả/địa danh Việt Nam có dấu)
  if (enStopwordCount >= 3 && viStopwordCount === 0 && viWordRatio < 0.35) {
    return true;
  }
  if (enStopwordCount >= 4 && enStopwordCount > viStopwordCount * 2 && viWordRatio < 0.3) {
    return true;
  }
  if (words.length >= 6 && viWordRatio < 0.12 && enStopwordCount >= 2) {
    return true;
  }

  // Ngoại ngữ dùng hệ chữ Latin khác (Pháp, Tây Ban Nha, Đức...) hoặc tiếng Anh thiếu stopword
  if (words.length >= 10 && viSpecificWords === 0 && viStopwordCount === 0) {
    return true;
  }

  return false;
}

export function getAiNormalizedFields(book: Pick<BookRecord, 'ai_normalized_fields'>): NormalizeFieldKey[] {
  if (!Array.isArray(book.ai_normalized_fields)) return [];
  return Array.from(new Set(book.ai_normalized_fields.filter(
    (field): field is NormalizeFieldKey =>
      typeof field === 'string' && NORMALIZE_FIELD_KEYS.includes(field as NormalizeFieldKey),
  )));
}

export function markAiFieldsComplete<T extends Pick<BookRecord, 'ai_normalized_fields' | 'is_ai_normalized'>>(
  book: T,
  fields: readonly NormalizeFieldKey[],
): T {
  return {
    ...book,
    ai_normalized_fields: Array.from(new Set([...getAiNormalizedFields(book), ...fields])),
    is_ai_normalized: true,
  };
}

export function isAiFieldComplete(
  book: Pick<BookRecord, 'ai_normalized_fields' | NormalizeFieldKey>,
  field: NormalizeFieldKey,
): boolean {
  if (!getAiNormalizedFields(book).includes(field)) return false;
  const value = book[field];
  if (typeof value !== 'string' || !value.trim()) return false;
  if (field === 'title' && value.trim().toLocaleUpperCase() === 'NONE') return false;
  if (field === 'summary' && isForeignSummary(value)) return false;
  return field !== 'category' || value.trim().toLocaleLowerCase() !== 'chung';
}

export function getMissingAiFields(
  book: Pick<BookRecord, 'ai_normalized_fields' | NormalizeFieldKey>,
  selectedFields: readonly NormalizeFieldKey[],
): NormalizeFieldKey[] {
  return selectedFields.filter((field) => !isAiFieldComplete(book, field));
}

export function groupBooksByMissingAiFields<T extends BookRecord>(
  books: readonly T[],
  selectedFields: readonly NormalizeFieldKey[],
): Array<{ fields: NormalizeFieldKey[]; books: T[] }> {
  const groups = new Map<string, { fields: NormalizeFieldKey[]; books: T[] }>();
  for (const book of books) {
    const fields = getMissingAiFields(book, selectedFields);
    if (fields.length === 0) continue;
    const key = fields.join(',');
    const group = groups.get(key) || { fields, books: [] };
    group.books.push(book);
    groups.set(key, group);
  }
  return Array.from(groups.values());
}

function hasRequiredFields(
  book: Pick<BookRecord, 'ai_normalized_fields' | NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return requiredFields.every((field) => isAiFieldComplete(book, field));
}

export function countAiProcessedBooks(
  books: readonly Pick<BookRecord, 'id' | 'is_ai_normalized' | 'ai_normalized_fields' | NormalizeFieldKey>[],
  requiredFields: readonly NormalizeFieldKey[],
  pendingReviewIds: ReadonlySet<string> = new Set(),
): number {
  return books.filter((book) =>
    !pendingReviewIds.has(book.id) &&
    hasRequiredFields(book, requiredFields),
  ).length;
}

export function isAiNormalizationComplete(
  book: Pick<BookRecord, 'is_ai_normalized' | 'ai_normalized_fields' | NormalizeFieldKey>,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return hasRequiredFields(book, requiredFields);
}

export function isAiNormalizationCompleteForPair(
  book: Pick<BookRecord, 'is_ai_normalized' | 'ai_normalized_fields' | NormalizeFieldKey>,
  _pairedBook: Pick<BookRecord, 'is_ai_normalized'> | undefined,
  requiredFields: readonly NormalizeFieldKey[],
): boolean {
  return isAiNormalizationComplete(book, requiredFields);
}
