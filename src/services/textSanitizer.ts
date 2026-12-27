export interface SanitizedTextWithMap<T> {
  text: string;
  points: Array<T | null>;
}

export interface SpeechNormalizeOptions {
  /** Bỏ tiêu đề chương/hồi/phần/quyển/tập, tiêu đề phụ, lời tựa/giới thiệu và mào đầu đầu chương để vào thẳng nội dung chính. Default: false */
  stripChapterHeaders?: boolean;
  /** Số dòng không rỗng tối đa ở đầu mỗi chương/section để quét bỏ tiêu đề, lời tựa & mào đầu. Default: 6 */
  maxLeadingLinesToScan?: number;
}

export interface PdfPageInput {
  pageNumber: number;
  text: string;
}

export interface PdfCleanOptions extends SpeechNormalizeOptions {
  /** Minimum number of pages a running header/footer line must repeat on to be removed. Default: 3 */
  minRepeatedPages?: number;
  /** Max length of a line considered as running header/footer. Default: 59 (< 60 chars) */
  maxHeaderFooterLength?: number;
  /** Number of non-empty lines inspected at the top and bottom of each page. Default: 2 */
  edgeLineCount?: number;
  /** Optional index range [startIndex, endIndex] (inclusive) within `pages` to emit while using all pages as context. */
  emitPageRange?: { startIndex: number; endIndex: number };
  /** When true (e.g. OCR output instructed to separate paragraphs with blank lines), trust blank lines instead of breaking on every sentence-ending line inside the same page. */
  preserveBlankLineParagraphs?: boolean;
}

export interface PdfSanitizedResult {
  text: string;
  /** Character-aligned source page number for each character in `text`. */
  pageMap: Array<number | null>;
  removedHeadersFooters: number;
}

interface MappedState<T> {
  text: string;
  points: Array<T | null>;
}

const SENTENCE_END_REGEX = /[.!?\u2026:»”"')\]]\s*$/;
const NARRATION_SENTENCE_END_REGEX = /[.!?\u2026]["”’»\)\]]?\s*$/;
const DIALOGUE_START_REGEX = /^\s*(?:[-–—]\s+|["“«])/;
export const CHAPTER_HEADING_REGEX =
  /^(?:(?:chương|phần|hồi|quyển|tập|chapter|part|book|act|scene|chapitre|cap[ií]tulo|kapitel|глава)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười(?:\s+\S+)?|đầu|cuối|tiếp(?:\s+theo)?|mở\s*đầu|kết(?:\s+thúc)?)(?:[ \t]*[:.\-–—][ \t]*.*)?|第[一二三四五六七八九十百千零〇\d]+[章节回篇巻](?:[ \t]*[:：.\-–—][ \t]*.*)?|제\s*\d+\s*장(?:[ \t]*[:：.\-–—][ \t]*.*)?|(?:lời\s+(?:mở\s*đầu|nói\s*đầu|tựa|giới\s*thiệu|bạt|cảm\s*ơn|kết)|mở\s*đầu|nhập\s*đề|kết\s*(?:luận|thúc)|vĩ\s*thanh|ngoại\s*truyện|phụ\s*lục|prologue|epilogue|preface|introduction|afterword|foreword|avant[- ]propos|pr[eé]face|pr[oó]logo|introducci[oó]n|vorwort|einleitung|前言|序言|自序|导言|導言|引言|はじめに|まえがき|서문|머리말|предисловие|введение)(?:[ \t]*[:：.\-–—][ \t]*.*)?)$/i;
const RADIO_CHAPTER_HEADING_REGEX =
  /^hồi\s+thứ\s+(?:\d+|[ivxlcdm]+|nhất|nhì|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười)(?:[ \t]*[:.\-–—][ \t]*.*)?$/i;
const RADIO_FRONT_MATTER_HEADING_REGEX =
  /^[ \t]*(?:lời\s+(?:mở\s*đầu|nói\s*đầu|tựa|giới\s*thiệu(?:\s+sách|\s+của\s+[^.!?…]{1,40})?|bạt|cảm\s*ơn|tri\s*ân|kết|tác\s*giả|người\s*dịch|dịch\s*giả|người\s*viết|biên\s*tập|ban\s*biên\s*tập|nhà\s*xuất\s*bản|nxb|nhắn(?:\s+(?:bạn\s+đọc|độc\s+giả))?|dẫn|đề\s*tặng)|thay\s*lời\s+(?:tựa|mở\s*đầu|nói\s*đầu)|giới\s*thiệu(?:\s+sách|\s+tác\s*giả|\s+tác\s*phẩm)?|thư\s*ngỏ(?:\s+(?:bạn\s+đọc|độc\s+giả))?|bạn\s*đọc\s*thân\s*mến|độc\s*giả\s*thân\s*mến|kính\s*gửi\s*(?:bạn\s+đọc|quý\s+độc\s+giả|độc\s+giả)|về\s+(?:cuốn\s*sách|tác\s*giả|tác\s*phẩm)|dẫn\s*nhập|đôi\s*(?:lời|dòng)(?:\s+(?:cùng\s+)?(?:bạn\s+đọc|người\s+đọc))?|vài\s*(?:lời|dòng)|tiền\s*truyện|tặng(?:\s+[^.!?…]{1,70})?|đề\s*tặng|đề\s*từ|tóm\s*tắt(?:\s+sách)?|bản\s*quyền|thông\s*tin\s*(?:bản\s*quyền|xuất\s*bản)|mở\s*đầu|nhập\s*đề|kết\s*luận|kết\s*thúc|vĩ\s*thanh|ngoại\s*truyện|phụ\s*lục|prologue|epilogue|preface(?:\s+by\s+[^.!?…]{1,50})?|foreword(?:\s+by\s+[^.!?…]{1,50})?|introduction(?:\s+by\s+[^.!?…]{1,50})?|acknowledg(?:e)?ments?|dedication|epigraph|about\s+(?:the\s+author|this\s+(?:book|edition))|author['’]?s\s+note|translator['’]?s\s+note|editor['’]?s\s+note|note\s+(?:from\s+the\s+(?:author|editor|publisher)|to\s+(?:the\s+)?readers?|on\s+the\s+text)|dear\s+readers?|to\s+the\s+readers?|from\s+the\s+publisher|praise\s+for(?:\s+[^.!?…]{1,80})?|endorsements?|editorial\s+reviews?|also\s+by(?:\s+[^.!?…]{1,60})?|other\s+books\s+by(?:\s+[^.!?…]{1,60})?|list\s+of\s+(?:illustrations|figures|tables)|afterword|copyright(?:\s+(?:page|notice))?|avant[- ]propos|pr[eé]face|remerciements|d[eé]dicace|[àa]\s+propos\s+de\s+l['’]auteur|note\s+de\s+l['’](?:auteur|[eé]diteur|traducteur)|postface|pr[eé]sentation|pr[oó]logo|prefacio|introducci[oó]n|agradecimientos|dedicatoria|(?:sobre|acerca\s+del)\s+autor|nota\s+del\s+(?:autor|editor|traductor)|sinopsis|vorwort|einleitung|danksagung|widmung|[üu]ber\s+den\s+autor|zur\s+einf[üu]hrung|anmerkung\s+des\s+(?:autors|[üu]bersetzers)|nachwort|前言|序言|序|自序|导言|導言|引言|内容简介|內容簡介|图书简介|圖書簡介|作者简介|作者簡介|致谢|致謝|献词|獻詞|译者序|譯者序|推荐序|推薦序|出版说明|出版說明|版权页?|版權頁?|はじめに|まえがき|序文|著者紹介|謝辞|訳者あとがき|あとがき|解説|本書について|서문|머리말|들어가며|작가\s*소개|저자\s*소개|감사의\s*말|옮긴이의\s*말|추천사|предисловие|введение|благодарности|посвящение|об\s+авторе|от\s+(?:автора|переводчика|издательства)|к\s+читателю|дорогие\s+читатели|аннотация)(?:[ \t]*[:：\-–—][ \t]*[^.!?…]{0,80})?[ \t]*[.!?…]?[ \t]*$/i;
const RADIO_METADATA_LINE_REGEX =
  /^[ \t]*(?:(?:tác\s*giả|dịch\s*giả|nguồn|chuyển\s*ngữ)\s*[:：][ \t]*.{0,70}|nxb(?:\s*[:：]?\s*.{0,70})?)$/i;

const EPUB_RADIO_SEMANTIC_BLOCK_REGEX =
  /<([a-z0-9:-]+)\b(?=[^>]*\b(?:epub:type|role)\s*=\s*["'][^"']*(?:foreword|preface|introduction|prologue|dedication|acknowledgments?|abstract|epigraph|doc-epigraph|doc-preface|doc-introduction|doc-prologue|doc-foreword)[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi;
const EPUB_RADIO_CLASS_BLOCK_REGEX =
  /<([a-z0-9:-]+)\b(?=[^>]*\b(?:class|id)\s*=\s*["'][^"']*(?:epigraph|chapter[-_ ]?(?:title|header|subtitle))[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi;

export const TOC_HEADING_REGEX =
  /^[ \t]*(?:mục\s*lục|table\s*of\s*contents|contents|nội\s*dung\s*(?:sách|chính)?|danh\s*mục\s*(?:chương|nội\s*dung)?|chỉ\s*mục|sommaire|table\s+des\s+mati[eè]res|[íi]ndice|contenido|inhaltsverzeichnis|inhalt|sum[áa]rio|目录|目錄|目次|목차|содержание|оглавление)[ \t]*[:：.\-–—]?[ \t]*$/i;

export const TOC_LINE_REGEX =
  /^[ \t]*(?:(?:chương|phần|hồi|quyển|tập|mục|tiết|bài|lời|phụ|bạt|act|part|chapter|section|chapitre|cap[ií]tulo|kapitel|глава|[ivxlcdm\d]+[.:\-–—]|[^\n]{2,80}?)[ \t]*[.·•\-_~…]{2,}[ \t]*\d{1,5}[ \t]*$|(?:chương|phần|hồi|quyển|tập|chapter|part|chapitre|cap[ií]tulo|kapitel|第\s*[一二三四五六七八九十百千零〇\d]+\s*[章节回篇巻])\b.*?[ \t]{2,}\d{1,5}[ \t]*$|(?:chương|phần|hồi|quyển|tập|mục|tiết|bài|lời|phụ|bạt|act|part|chapter|section|[ivxlcdm\d]+[.:\-–—]).*?\b(?:trang|page|tr\.?|p\.?)\s*\d{1,5}[ \t]*$)/i;

export const METADATA_LINE_REGEX =
  /^[ \t]*(?:(?:tác\s*giả|author)\s*[:.\-–—]\s*.{1,60}|(?:nhà\s*xuất\s*bản|nxb|xuất\s*bản\s*bởi|published\s+by)\s*[:.\-–—]?\s*.{1,60}|©\s*.{1,120}|(?:địa\s*chỉ\s*của\s*chúng\s*tôi|bản\s*dịch\s*tiếng\s*việt|chịu\s*trách\s*nhiệm\s*xuất\s*bản|chịu\s*trách\s*nhiệm\s*nội\s*dung|biên\s*tập\s*viên|trình\s*bày\s*bìa|chế\s*bản|bản\s*quyền\s*thuộc\s*về|in\s*tại|giấy\s*phép\s*xuất\s*bản|library\s+of\s+congress|all\s+rights\s+reserved|tous\s+droits\s+r[eé]serv[eé]s|todos\s+los\s+derechos\s+reservados|alle\s+rechte\s+vorbehalten|isbn\b)\b.*)$/i;

const DECORATIVE_DIVIDER_LINE_REGEX = /^[ \t]*(?:[.*…•·♦~_=—–\-+◈❖✧✦][ \t]*){3,}[ \t]*$/;
const INLINE_DECORATIVE_DIVIDER_REGEX =
  /(^|[ \t])(?:(?:\*[ \t]*){3,}|(?:\.[ \t]*){5,}|(?:…[ \t]*){2,}|(?:[\-—–_=~+][ \t]*){4,}|(?:[•·♦❖✧✦][ \t]*){3,})(?=$|[ \t])/gm;
const STANDALONE_PAGE_NUMBER_REGEX =
  /^\s*(?:[-–—|•·[\](]?\s*\d{1,5}\s*[-–—|•·[\])]?|(?:trang|page|tr\.?|pg\.?|p\.?)\s*\d{1,5}(?:\s*(?:\/|trên|of)\s*\d{1,5})?|\d{1,5}\s*\/\s*\d{1,5})\s*$/i;
const RAW_URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`[\]]*[^\s<>"{}|\\^`[\].,;:!?)]/gi;
const INLINE_FOOTNOTE_REF_REGEX = /(?:\[\s*\d{1,3}\s*\]|\(\s*\d{1,3}\s*\))/g;
const SUPERSCRIPT_DIGIT_REGEX = /[\u00B2\u00B3\u00B9\u2070\u2074-\u2079]+/g;

export function hasSpeakableCharacters(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

export const TRAILING_NOTE_HEADING_REGEX =
  /^(?:chú\s*thích(?:\s*(?:cuối\s*chương|của\s*(?:người\s*dịch|dịch\s*giả|biên\s*tập|tác\s*giả)))?|chú\s*giải|ghi\s*chú(?:\s*cuối\s*chương)?|footnotes?|endnotes?|chapter\s*notes?|notes?)\s*[:.\-–—]?$/i;

export const END_OF_CHAPTER_MARKER_REGEX =
  /^[-–—*\s•·]*\(?\s*hết\s+(?:chương|hồi|phần|quyển|tập)(?:\s+[^\n]{0,50})?\s*\)?[-–—*\s•·]*$/i;

const NOTE_ITEM_LINE_REGEX =
  /^(?:\[\s*\d{1,3}\s*\]|\(\s*\d{1,3}\s*\)|\d{1,3}[.)]\s+|[*†‡•]\s+|[\u00B2\u00B3\u00B9\u2070\u2074-\u2079]+)/;

const HTML_IGNORED_BLOCKS_REGEX =
  /<(nav|aside|footer|header|figure|figcaption|script|style|noscript|head|svg|audio|video|canvas|button)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_IGNORED_ATTR_BLOCKS_REGEX =
  /<([a-z0-9:-]+)\b[^>]*(?:\bhidden\b|aria-hidden\s*=\s*["']true["']|epub:type\s*=\s*["'][^"']*(?:pagebreak|toc|noteref|landmarks|lot|loi|colophon|footnote|endnote|rearnote|note|backlink|page-list)[^"']*["']|role\s*=\s*["'](?:doc-pagebreak|doc-toc|doc-noteref|doc-footnote|doc-endnote|doc-backlink|doc-biblioentry|navigation)["']|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_SUP_CITATION_REGEX =
  /<sup\b[^>]*>\s*(?:<a\b[^>]*>)?\s*(?:[\[(]?\d{1,3}[\])]?|[*†‡]+)\s*(?:<\/a>)?\s*<\/sup>/gi;
const HTML_TOC_AND_META_CLASS_REGEX =
  /<(section|article|header|div|p|span|ol|ul|li|h[1-6]|a)\b[^>]*(?:class|id)\s*=\s*["'](?:[^"']*[^a-zA-Z"'])?(?:toc|table[-_]?of[-_]?contents|tableofcontents|mucluc|muc[-_]?luc|catalogue?|running[-_]?(?:head|header)|page[-_]?(?:head|header|footer)|book[-_]?(?:author|title|info|meta)|booktitle|doc[-_]?(?:author|title)|author|tac[-_]?gia|tacgia|publisher(?:[-_]?(?:info|name))?|publishing(?:[-_]?(?:info|house))?|nxb|copyright(?:[-_]?(?:info))?|isbn|footnotes?|endnotes?|rearnote|noterefs?|page[-_]?break|page[-_]?num(?:ber)?|pagenum|pageNo|toc[-_]?hidden|watermarks?|credits?|source[-_]?links?)(?=$|[^a-zA-Z])[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;
const HTML_PAGENUM_CLASS_REGEX =
  /<(span|div|p|a)\b[^>]*(?:class|id)\s*=\s*["'](?:[^"']*[^a-zA-Z"'])?(?:page[-_]?break|page[-_]?num(?:ber)?|pagenum|pageNo|toc[-_]?hidden|watermarks?|credits?|source[-_]?links?)(?=$|[^a-zA-Z])[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;

const HTML_ENTITY_MAP: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  ldquo: '"',
  rdquo: '"',
  lsquo: "'",
  rsquo: "'",
  hellip: '…',
  mdash: '—',
  ndash: '–',
  bull: '•',
  middot: '·',
  copy: '©',
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&([a-zA-Z0-9#]+);/g, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in HTML_ENTITY_MAP) return HTML_ENTITY_MAP[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

export function isChapterHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (/[,;]$/.test(trimmed)) return false;
  return CHAPTER_HEADING_REGEX.test(trimmed);
}

export function isTocLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return TOC_HEADING_REGEX.test(trimmed) || TOC_LINE_REGEX.test(trimmed);
}

export function isPdfTocPage(text: string): boolean {
  const rawLines = text.replace(/\r\n?/g, '\n').split('\n');
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0) return false;

  let hasTocTitle = false;
  let tocLineCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (TOC_HEADING_REGEX.test(line)) {
      hasTocTitle = true;
      continue;
    }
    if (TOC_LINE_REGEX.test(line)) {
      tocLineCount += 1;
    }
  }

  if (hasTocTitle && tocLineCount >= 1) return true;
  if (hasTocTitle && lines.length <= 15 && lines.every((line) => line.length <= 90)) return true;
  if (lines.length >= 4 && tocLineCount >= 3 && tocLineCount / lines.length >= 0.35) return true;
  if (tocLineCount >= 6) return true;

  return false;
}

const PDF_COPYRIGHT_SIGNAL_REGEX =
  /(?:©|bản\s*quyền|all\s*rights\s*reserved|tous\s*droits\s*r[eé]serv[eé]s|todos\s*los\s*derechos\s*reservados|alle\s*rechte\s*vorbehalten|isbn\s*[:\-\d]|library\s*of\s*congress|published\s*by|first\s*published|printed\s*in|giấy\s*phép\s*xuất\s*bản|chịu\s*trách\s*nhiệm\s*xuất\s*bản|chịu\s*trách\s*nhiệm\s*nội\s*dung|nhà\s*xuất\s*bản|(?<!\p{L})in\s*tại(?!\p{L})|nộp\s*lưu\s*chiểu|số\s*đăng\s*ký\s*kế\s*hoạch\s*xuất\s*bản|mọi\s*hình\s*thức\s*sao\s*chép|nghiêm\s*cấm\s*in\s*lậu|trình\s*bày\s*bìa|(?<!\p{L})chế\s*bản(?!\p{L})|biên\s*tập\s*viên|版权所有|版權所有|出版发行|著作権|発行所)/giu;

const PDF_HARD_LEGAL_COLOPHON_REGEX =
  /(?:©|all\s*rights\s*reserved|tous\s*droits\s*r[eé]serv[eé]s|todos\s*los\s*derechos\s*reservados|alle\s*rechte\s*vorbehalten|isbn\s*[:\-\d]|library\s*of\s*congress|giấy\s*phép\s*xuất\s*bản|chịu\s*trách\s*nhiệm\s*xuất\s*bản|số\s*đăng\s*ký\s*kế\s*hoạch\s*xuất\s*bản|nộp\s*lưu\s*chiểu|nghiêm\s*cấm\s*in\s*lậu|版权所有|版權所有)/i;

const PDF_FRONT_MATTER_SECTION_HEADING_REGEX =
  /^[ \t]*(?:lời\s+(?:mở\s*đầu|nói\s*đầu|tựa|giới\s*thiệu(?:\s+sách|\s+của\s+[^.!?…]{1,40})?|cảm\s*ơn|tri\s*ân|đề\s*tặng|tác\s*giả|người\s*dịch|dịch\s*giả|biên\s*tập|ban\s*biên\s*tập|nhà\s*xuất\s*bản|dẫn)|thay\s*lời\s+(?:tựa|mở\s*đầu|nói\s*đầu)|giới\s*thiệu(?:\s+sách|\s+tác\s*giả|\s+tác\s*phẩm)?|về\s+(?:cuốn\s*sách|tác\s*giả|tác\s*phẩm)|đôi\s*lời(?:\s+(?:cùng\s+)?(?:bạn\s+đọc|người\s+đọc))?|vài\s*lời|đề\s*tặng|đề\s*từ|dẫn\s*nhập|nhập\s*đề|mở\s*đầu|tóm\s*tắt(?:\s+sách)?|bản\s*quyền|thông\s*tin\s*(?:bản\s*quyền|xuất\s*bản)|preface(?:\s+by\s+[^.!?…]{1,50})?|foreword(?:\s+by\s+[^.!?…]{1,50})?|introduction(?:\s+by\s+[^.!?…]{1,50})?|acknowledg(?:e)?ments?|dedication|epigraph|about\s+(?:the\s+author|this\s+(?:book|edition))|author['’]?s\s+note|translator['’]?s\s+note|editor['’]?s\s+note|note\s+(?:from\s+the\s+(?:author|editor|publisher)|to\s+(?:the\s+)?readers?|on\s+the\s+text)|from\s+the\s+publisher|praise\s+for(?:\s+[^.!?…]{1,80})?|endorsements?|editorial\s+reviews?|also\s+by(?:\s+[^.!?…]{1,60})?|other\s+books\s+by(?:\s+[^.!?…]{1,60})?|list\s+of\s+(?:illustrations|figures|tables)|copyright(?:\s+(?:page|notice))?|avant[- ]propos|pr[eé]face|remerciements|d[eé]dicace|[àa]\s+propos\s+de\s+l['’]auteur|note\s+de\s+l['’](?:auteur|[eé]diteur|traducteur)|pr[eé]sentation|pr[oó]logo|prefacio|introducci[oó]n|agradecimientos|dedicatoria|(?:sobre|acerca\s+del)\s+autor|nota\s+del\s+(?:autor|editor|traductor)|sinopsis|vorwort|einleitung|danksagung|widmung|[üu]ber\s+den\s+autor|zur\s+einf[üu]hrung|anmerkung\s+des\s+(?:autors|[üu]bersetzers)|前言|序言|序|自序|导言|導言|引言|内容简介|內容簡介|图书简介|圖書簡介|作者简介|作者簡介|致谢|致謝|献词|獻詞|译者序|譯者序|推荐序|推薦序|出版说明|出版說明|版权页?|版權頁?|はじめに|まえがき|序文|著者紹介|謝辞|本書について|서문|머리말|들어가며|작가\s*소개|저자\s*소개|감사의\s*말|옮긴이의\s*말|추천사|предисловие|введение|благодарности|посвящение|об\s+авторе|от\s+(?:автора|переводчика)|аннотация)(?:[ \t]*[:：\-–—][ \t]*[^.!?…]{0,80})?[ \t]*$/i;

const EXTRA_FRONT_MATTER_SECTION_HEADING_REGEX =
  /^[ \t]*(?:lời\s+(?:nhắn(?:\s+(?:bạn\s+đọc|độc\s+giả))?|nxb|người\s+viết)|thư\s*ngỏ(?:\s+(?:bạn\s+đọc|độc\s+giả))?|bạn\s*đọc\s*thân\s*mến|độc\s*giả\s*thân\s*mến|kính\s*gửi\s*(?:bạn\s+đọc|quý\s+độc\s+giả|độc\s+giả)|đôi\s*dòng(?:\s+(?:cùng\s+)?(?:bạn\s+đọc|người\s+đọc))?|vài\s*dòng|tiền\s*truyện|prologue|dear\s+readers?|to\s+the\s+readers?|от\s+издательства|к\s+читателю|дорогие\s+читатели)(?:[ \t]*[:：\-–—!][ \t]*[^.!?…]{0,80})?[ \t]*[.!?…]?[ \t]*$/i;

const READER_LETTER_OR_COLOPHON_LINE_REGEX =
  /(?:bạn\s+đọc\s+thân\s+mến|độc\s+giả\s+thân\s+mến|kính\s+gửi\s+(?:bạn\s+đọc|độc\s+giả|quý\s+độc\s+giả)|dear\s+readers?|to\s+the\s+readers?|дорогие\s+читатели|к\s+читателю|от\s+издательства|địa\s+chỉ\s+của\s+chúng\s+tôi|bản\s+dịch\s+tiếng\s+việt|nhà\s+xuất\s+bản|(?<!\p{L})in\s+tại(?!\p{L})|©|isbn\s*[:\-\d]|all\s+rights\s+reserved|издательство|ссср|москва|на\s+вьетнамском\s+языке)/iu;

export const MAIN_CHAPTER_START_REGEX =
  /^(?:(?:chương|hồi|quyển|tập|chapter|book|chapitre|cap[ií]tulo|kapitel|глава)\s+(?:1|0?1|i|one|một|nhất|thứ\s+nhất|đầu)\b|(?:hồi\s+thứ\s+(?:1|i|nhất|một))\b|第\s*(?:1|0?1|一)\s*[章节回篇巻]|제\s*1\s*장)/i;

const PDF_MAIN_CHAPTER_START_REGEX =
  /^(?:(?:chương|phần|hồi|quyển|tập|chapter|part|book|chapitre|cap[ií]tulo|kapitel|глава)\s+(?:1|0?1|i|one|một|nhất|thứ\s+nhất|đầu)\b|(?:hồi\s+thứ\s+(?:1|i|nhất|một))\b|第\s*(?:1|0?1|一)\s*[章节回篇巻]|제\s*1\s*장)/i;

const PDF_ANY_CHAPTER_START_REGEX =
  /^(?:(?:chương|phần|hồi|quyển|tập|chapter|part|book|chapitre|cap[ií]tulo|kapitel|глава)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười(?:\s+\S+)?|nhất|nhì|thứ\s+\S+)\b|第\s*[一二三四五六七八九十百千零〇\d]+\s*[章节回篇巻]|제\s*\d+\s*장)/i;

const INLINE_PART_DIVIDER_REGEX =
  /^(?:phần|quyển|tập|part|book|volume|vol\.?)\s+(?:\d+|[ivxlcdm]+|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười(?:\s+\S+)?|thứ\s+\S+|thượng|trung|hạ|đầu)(?:\s*[:.\-–—]\s*[^\n]{1,60})?$/i;

export function isPdfMetadataOrCopyrightPage(text: string): boolean {
  const cleaned = String(text || '').trim();
  if (!cleaned) return false;
  const words = cleaned.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  if (words > 220) return false;

  const matches = cleaned.match(PDF_COPYRIGHT_SIGNAL_REGEX);
  const uniqueSignals = new Set((matches || []).map((m) => m.toLowerCase().replace(/\s+/g, ' ')));
  const sentenceCount = (cleaned.match(/[.!?…](?:\s|$)/g) || []).length;
  if (words > 100 && sentenceCount >= 5 && !PDF_HARD_LEGAL_COLOPHON_REGEX.test(cleaned)) {
    return false;
  }
  if (uniqueSignals.size >= 2) return true;
  if (uniqueSignals.size >= 1 && words <= 45) return true;
  return false;
}

export function isFrontMatterSectionHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 100 || isDialogueLine(trimmed)) return false;
  if (PDF_ANY_CHAPTER_START_REGEX.test(trimmed)) return false;
  return (
    PDF_FRONT_MATTER_SECTION_HEADING_REGEX.test(trimmed) ||
    EXTRA_FRONT_MATTER_SECTION_HEADING_REGEX.test(trimmed)
  );
}

export function isReaderLetterOrColophonLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 260) return false;
  return READER_LETTER_OR_COLOPHON_LINE_REGEX.test(trimmed);
}

export function isPdfFrontMatterStartLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120 || isDialogueLine(trimmed)) return false;
  if (PDF_ANY_CHAPTER_START_REGEX.test(trimmed)) return false;
  return isFrontMatterSectionHeadingLine(trimmed) || isReaderLetterOrColophonLine(trimmed);
}

export function isMainChapterStartLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120 || isDialogueLine(trimmed)) return false;
  if (/[,;]$/.test(trimmed)) return false;
  return MAIN_CHAPTER_START_REGEX.test(trimmed);
}

export function isPdfMainChapterStartLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 120 || isDialogueLine(trimmed)) return false;
  if (/[,;]$/.test(trimmed)) return false;
  return PDF_MAIN_CHAPTER_START_REGEX.test(trimmed) || PDF_ANY_CHAPTER_START_REGEX.test(trimmed);
}

/**
 * Tìm vị trí bắt đầu Chương 1 nằm chung bên trong cùng một tệp/trang với phần đầu sách
 * (ví dụ: Bạn đọc thân mến! + © NXB + LỜI GIỚI THIỆU + Chương 1).
 * Chỉ trả về offset > 0 khi thực sự có dấu hiệu phần phụ đứng trước mốc Chương 1.
 */
export function findInlineMainChapterStartOffset(text: string): number {
  const source = String(text || '');
  if (!source.trim()) return 0;

  let sawFrontMatterEvidence = false;
  let pendingPartOffset = -1;
  let scannedNonEmptyLines = 0;
  const maxScanLines = 180;
  const maxScanChars = Math.min(source.length, 24_000);

  let pos = 0;
  while (pos < maxScanChars && scannedNonEmptyLines < maxScanLines) {
    let lineEnd = source.indexOf('\n', pos);
    if (lineEnd < 0) lineEnd = source.length;
    const rawLine = source.slice(pos, lineEnd);
    const trimmed = rawLine.trim();
    const leadingSpaces = rawLine.length - rawLine.trimStart().length;
    const contentStart = pos + leadingSpaces;

    if (trimmed) {
      scannedNonEmptyLines += 1;

      if (isMainChapterStartLine(trimmed)) {
        if (sawFrontMatterEvidence && contentStart > 0) {
          return pendingPartOffset >= 0 ? pendingPartOffset : contentStart;
        }
        return 0;
      }

      if (INLINE_PART_DIVIDER_REGEX.test(trimmed) && sawFrontMatterEvidence) {
        if (pendingPartOffset < 0) {
          pendingPartOffset = contentStart;
        }
      } else if (
        isFrontMatterSectionHeadingLine(trimmed) ||
        isReaderLetterOrColophonLine(trimmed) ||
        TOC_HEADING_REGEX.test(trimmed) ||
        METADATA_LINE_REGEX.test(trimmed)
      ) {
        sawFrontMatterEvidence = true;
        pendingPartOffset = -1;
      } else if (pendingPartOffset >= 0 && trimmed.length > 60) {
        pendingPartOffset = -1;
      }
    }

    pos = lineEnd + 1;
  }

  return 0;
}

function getLeadingNonEmptyLines(text: string, count = 4): string[] {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !STANDALONE_PAGE_NUMBER_REGEX.test(line))
    .slice(0, count);
}

function countSpeakableWordsInText(text: string): number {
  return String(text || '')
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

/**
 * Lọc bỏ các trang đầu sách (bìa, thông tin xuất bản/bản quyền, mục lục,
 * lời giới thiệu, lời mở đầu, lời nói đầu, lời tựa, lời cảm ơn, đề tặng, về tác giả...)
 * trước khi đưa vào bước làm sạch & TTS, đồng bộ với hành vi lọc frontmatter của EPUB.
 */
export function selectPdfBodyPages(
  pages: PdfPageInput[],
): { bodyPages: PdfPageInput[]; skippedPageNumbers: number[] } {
  const skippedPageNumbers: number[] = [];
  if (pages.length === 0) {
    return { bodyPages: [], skippedPageNumbers };
  }

  // Bước 1: luôn loại bỏ trang rỗng, mục lục và trang bản quyền/xuất bản
  const nonMetaPages: PdfPageInput[] = [];
  for (const page of pages) {
    const trimmed = String(page.text || '').trim();
    if (!trimmed || !hasSpeakableCharacters(trimmed) || isPdfTocPage(trimmed) || isPdfMetadataOrCopyrightPage(trimmed)) {
      skippedPageNumbers.push(page.pageNumber);
      continue;
    }
    nonMetaPages.push(page);
  }

  if (nonMetaPages.length <= 1) {
    return {
      bodyPages: nonMetaPages.length > 0 ? nonMetaPages : pages.filter((p) => hasSpeakableCharacters(p.text || '')),
      skippedPageNumbers,
    };
  }

  const scanLimit = Math.min(
    nonMetaPages.length,
    Math.min(30, Math.max(10, Math.ceil(nonMetaPages.length * 0.35))),
  );

  // Tìm trang bắt đầu Chương 1 / Phần 1 / Hồi 1 đầu tiên trong vùng đầu sách
  let firstChapterIdx = -1;
  for (let i = 0; i < scanLimit; i += 1) {
    const headLines = getLeadingNonEmptyLines(nonMetaPages[i].text, 6);
    if (headLines.some((line) => PDF_MAIN_CHAPTER_START_REGEX.test(line))) {
      firstChapterIdx = i;
      break;
    }
  }
  if (firstChapterIdx < 0) {
    for (let i = 0; i < scanLimit; i += 1) {
      const headLines = getLeadingNonEmptyLines(nonMetaPages[i].text, 6);
      if (headLines.some((line) => isPdfMainChapterStartLine(line))) {
        firstChapterIdx = i;
        break;
      }
    }
  }

  const leadingSkipIndices = new Set<number>();

  if (firstChapterIdx > 0) {
    // Có mốc Chương/Phần rõ ràng: kiểm tra xem các trang trước đó có phải bìa/giới thiệu/lời mở đầu/tiền truyện/thư ngỏ không
    let inFrontMatterSection = false;
    for (let i = 0; i < firstChapterIdx; i += 1) {
      const text = nonMetaPages[i].text;
      const headLines = getLeadingNonEmptyLines(text, 6);
      const wordCount = countSpeakableWordsInText(text);
      const startsFrontMatter = headLines.some((line) => isPdfFrontMatterStartLine(line));
      const isShortTitleOrCover = wordCount <= 35 && !/[.!?…。！？]\s*$/.test(text.trim());

      if (startsFrontMatter) {
        inFrontMatterSection = true;
        leadingSkipIndices.add(i);
      } else if (inFrontMatterSection || isShortTitleOrCover) {
        leadingSkipIndices.add(i);
      } else if (i === 0 && wordCount <= 60) {
        leadingSkipIndices.add(i);
      }
    }
  } else {
    // Không có mốc Chương 1 rõ ràng trong đầu sách: chỉ bỏ các trang đầu mở bằng tiêu đề frontmatter tường minh
    // và các trang tiếp nối cùng phần giới thiệu/lời mở đầu ngắn.
    let inFrontMatterSection = false;
    let activeFrontMatterHeader = '';
    const maxUnanchoredScan = Math.min(scanLimit, 12);
    for (let i = 0; i < maxUnanchoredScan; i += 1) {
      const pageText = nonMetaPages[i].text;
      const headLines = getLeadingNonEmptyLines(pageText, 6);
      const matchedFrontMatterLine = headLines.find((line) => isPdfFrontMatterStartLine(line));
      const startsFrontMatter = Boolean(matchedFrontMatterLine);
      const wordCount = countSpeakableWordsInText(pageText);
      const isShortTitleOrCover = i <= 1 && wordCount <= 35 && !/[.!?…。！？]\s*$/.test(pageText.trim());

      if (startsFrontMatter) {
        inFrontMatterSection = true;
        if (matchedFrontMatterLine) {
          activeFrontMatterHeader = matchedFrontMatterLine.trim().toLowerCase();
        }
        leadingSkipIndices.add(i);
      } else if (isShortTitleOrCover && (i === 0 || inFrontMatterSection)) {
        leadingSkipIndices.add(i);
      } else if (inFrontMatterSection && i < maxUnanchoredScan) {
        const normalizedHead = headLines.map((line) => line.toLowerCase());
        const repeatsFrontMatterHeader =
          activeFrontMatterHeader.length >= 3 &&
          normalizedHead.some((line) => line.includes(activeFrontMatterHeader));
        const endsWithShortSignature =
          pageText.trim().length < 2400 ||
          headLines.some((line) => RADIO_METADATA_LINE_REGEX.test(line));
        if ((repeatsFrontMatterHeader || endsWithShortSignature) && nonMetaPages.length > i + 1) {
          leadingSkipIndices.add(i);
        } else {
          break;
        }
      } else {
        break;
      }
    }
  }

  // Bảo vệ: tuyệt đối không bỏ sạch toàn bộ nội dung sách
  if (leadingSkipIndices.size >= nonMetaPages.length) {
    return { bodyPages: nonMetaPages, skippedPageNumbers };
  }

  const bodyPages: PdfPageInput[] = [];
  for (let i = 0; i < nonMetaPages.length; i += 1) {
    if (leadingSkipIndices.has(i)) {
      skippedPageNumbers.push(nonMetaPages[i].pageNumber);
    } else {
      bodyPages.push(nonMetaPages[i]);
    }
  }

  return { bodyPages, skippedPageNumbers };
}

/**
 * Dành cho PDF scan: chỉ xét dải trang đầu tiên đã có cache OCR liên tiếp từ trang 1.
 * Tuyệt đối không đánh dấu bỏ qua các trang chưa từng OCR (tránh nhảy cóc hàng loạt trang đầu).
 */
export function selectScannedPdfCachedFrontMatterPages(
  cachedPrefixPages: PdfPageInput[],
): number[] {
  if (!cachedPrefixPages.length) return [];

  if (cachedPrefixPages.length >= 4) {
    const selection = selectPdfBodyPages(cachedPrefixPages);
    if (selection.bodyPages.length > 0 && selection.skippedPageNumbers.length > 0) {
      return selection.skippedPageNumbers;
    }
  }

  const skipped: number[] = [];
  for (let i = 0; i < cachedPrefixPages.length; i += 1) {
    const page = cachedPrefixPages[i];
    const trimmed = String(page.text || '').trim();
    if (!trimmed || !hasSpeakableCharacters(trimmed) || isPdfTocPage(trimmed) || isPdfMetadataOrCopyrightPage(trimmed)) {
      skipped.push(page.pageNumber);
      continue;
    }
    const headLines = getLeadingNonEmptyLines(trimmed, 4);
    const wordCount = countSpeakableWordsInText(trimmed);
    const startsFrontMatter = headLines.some((line) => isPdfFrontMatterStartLine(line));
    const isShortCoverOrTitle = wordCount <= 35 && !/[.!?…]\s*$/.test(trimmed);
    if (startsFrontMatter || isShortCoverOrTitle || (i === 0 && wordCount <= 60)) {
      skipped.push(page.pageNumber);
      continue;
    }
    break;
  }
  return skipped;
}

function isDialogueLine(line: string): boolean {
  return DIALOGUE_START_REGEX.test(line);
}

function isDecorativeLine(line: string): boolean {
  return DECORATIVE_DIVIDER_LINE_REGEX.test(line);
}

const ROMAN_NUMERAL_TOKEN_REGEX = /^(?=[ivxlcdm]+$)m{0,4}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;

export function normalizeHeadingCase(heading: string): string {
  const trimmed = heading.trim();
  if (!trimmed) return heading;
  const hasUpper = /\p{Lu}/u.test(trimmed);
  const hasLower = /\p{Ll}/u.test(trimmed);
  if (!hasUpper || hasLower) return heading;

  const lower = heading.toLocaleLowerCase('vi-VN');
  if (lower.length !== heading.length) {
    return heading;
  }

  const chars = lower.split('');
  let capitalizeNext = true;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (/\p{L}/u.test(ch)) {
      if (capitalizeNext) {
        chars[i] = ch.toLocaleUpperCase('vi-VN');
        capitalizeNext = false;
      }
      continue;
    }
    if (/[:\-–—.("“«/]/.test(ch)) {
      capitalizeNext = true;
    } else if (!/\s/.test(ch)) {
      capitalizeNext = false;
    }
  }

  let normalized = chars.join('');
  normalized = normalized.replace(
    /(^|[\s:(])(chương|phần|hồi|quyển|tập|chapter|part|book|act|scene|mục|tiết)\s+([ivxlcdm]+)(?=$|[\s:.\-–—,)”"])/giu,
    (full, prefix: string, label: string, roman: string) =>
      ROMAN_NUMERAL_TOKEN_REGEX.test(roman)
        ? `${prefix}${label} ${roman.toUpperCase()}`
        : full,
  );
  normalized = normalized.replace(
    /^(\s*)([ivxlcdm]+)(?=\s*[:.\-–—])/iu,
    (full, prefix: string, roman: string) =>
      ROMAN_NUMERAL_TOKEN_REGEX.test(roman) ? `${prefix}${roman.toUpperCase()}` : full,
  );
  return normalized;
}

function normalizeHeaderFooterSignature(line: string): string {
  return line
    .trim()
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/[|•·\-–—_/\\[\]()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function applyMappedReplacement<T>(
  state: MappedState<T>,
  regex: RegExp,
  replacer: (...args: string[]) => string,
): MappedState<T> {
  const globalRegex = regex.global
    ? new RegExp(regex.source, regex.flags)
    : new RegExp(regex.source, `${regex.flags}g`);

  let nextText = '';
  const nextPoints: Array<T | null> = [];
  let lastIndex = 0;

  for (const match of state.text.matchAll(globalRegex)) {
    const matchStart = match.index ?? 0;
    const matchedString = match[0];
    const matchEnd = matchStart + matchedString.length;

    if (matchStart > lastIndex) {
      nextText += state.text.slice(lastIndex, matchStart);
      for (let i = lastIndex; i < matchStart; i += 1) {
        nextPoints.push(state.points[i] ?? null);
      }
    }

    const replacement = replacer(...match);
    if (replacement.length > 0) {
      let anchorPoint: T | null = null;
      for (let i = matchStart; i < matchEnd; i += 1) {
        if (state.points[i] !== null && state.points[i] !== undefined) {
          anchorPoint = state.points[i];
          break;
        }
      }
      if (anchorPoint === null && matchStart > 0) {
        anchorPoint = state.points[matchStart - 1] ?? null;
      }
      nextText += replacement;
      for (let k = 0; k < replacement.length; k += 1) {
        nextPoints.push(anchorPoint);
      }
    }

    lastIndex = matchEnd;
  }

  if (lastIndex < state.text.length) {
    nextText += state.text.slice(lastIndex);
    for (let i = lastIndex; i < state.text.length; i += 1) {
      nextPoints.push(state.points[i] ?? null);
    }
  }

  return { text: nextText, points: nextPoints };
}

function normalizeMappedLines<T>(
  text: string,
  points: Array<T | null>,
  lineTransform: (lines: Array<{ text: string; points: Array<T | null> }>) => Array<{ text: string; points: Array<T | null> }>,
): MappedState<T> {
  const lines: Array<{ text: string; points: Array<T | null> }> = [];
  let lineStart = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i === text.length || text[i] === '\n') {
      lines.push({
        text: text.slice(lineStart, i),
        points: points.slice(lineStart, i),
      });
      lineStart = i + 1;
    }
  }

  const transformed = lineTransform(lines);
  let outText = '';
  const outPoints: Array<T | null> = [];
  for (let i = 0; i < transformed.length; i += 1) {
    if (i > 0) {
      const anchor = transformed[i].points.find((p) => p !== null && p !== undefined) ??
        transformed[i - 1].points[transformed[i - 1].points.length - 1] ??
        null;
      outText += '\n';
      outPoints.push(anchor);
    }
    outText += transformed[i].text;
    for (const point of transformed[i].points) {
      outPoints.push(point ?? null);
    }
  }
  return { text: outText, points: outPoints };
}

function isRadioChapterHeadingLine(line: string): boolean {
  const trimmed = line.trim();
  if (/^(?:mở\s*đầu|kết\s*thúc|ngoại\s*truyện)[.!?\u2026]$/i.test(trimmed)) return false;
  return isChapterHeadingLine(trimmed) || (trimmed.length <= 120 && RADIO_CHAPTER_HEADING_REGEX.test(trimmed));
}

function isNarrationLeadMarker(line: string): boolean {
  const trimmed = line.trim();
  return isRadioChapterHeadingLine(trimmed) || isRadioFrontMatterLine(trimmed);
}

function isRadioFrontMatterLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 80 || isDialogueLine(trimmed)) return false;
  if (/^(?:mở\s*đầu|kết\s*thúc|ngoại\s*truyện)[.!?\u2026]$/i.test(trimmed)) return false;
  return RADIO_FRONT_MATTER_HEADING_REGEX.test(trimmed) || RADIO_METADATA_LINE_REGEX.test(trimmed);
}

function stripNarrationLeadingLines<T>(
  state: MappedState<T>,
  maxLeadingLinesToScan: number,
): MappedState<T> {
  let scanningLeadingLines = false;
  let scannedLeadingLines = 0;
  let atSectionLead = true;

  return normalizeMappedLines(state.text, state.points, (lines) => {
    const keptLines: Array<{ text: string; points: Array<T | null> }> = [];
    for (const line of lines) {
      const trimmed = line.text.trim();
      if (!trimmed) {
        keptLines.push(line);
        continue;
      }

      if (isRadioChapterHeadingLine(trimmed)) {
        if (!atSectionLead) scannedLeadingLines = 0;
        scannedLeadingLines += 1;
        atSectionLead = true;
        scanningLeadingLines = scannedLeadingLines < maxLeadingLinesToScan;
        continue;
      }

      if (atSectionLead && isRadioFrontMatterLine(trimmed)) {
        scannedLeadingLines += 1;
        scanningLeadingLines = scannedLeadingLines < maxLeadingLinesToScan;
        continue;
      }

      if (!scanningLeadingLines) {
        atSectionLead = false;
        keptLines.push(line);
        continue;
      }

      if (scannedLeadingLines >= maxLeadingLinesToScan) {
        scanningLeadingLines = false;
        atSectionLead = false;
        keptLines.push(line);
        continue;
      }
      scannedLeadingLines += 1;

      if (
        isDialogueLine(trimmed) ||
        trimmed.length > 80 ||
        NARRATION_SENTENCE_END_REGEX.test(trimmed)
      ) {
        scanningLeadingLines = false;
        atSectionLead = false;
        keptLines.push(line);
        continue;
      }
      if (scannedLeadingLines >= maxLeadingLinesToScan) {
        scanningLeadingLines = false;
        atSectionLead = false;
      }
    }
    return keptLines;
  });
}

/**
 * Pipeline C: Chuẩn hóa văn bản đọc tự nhiên, giữ nguyên bản đồ vị trí ký tự (tương thích Unified Reading Position).
 */
export function normalizeForSpeechWithMap<T>(
  input: string,
  sourcePoints?: Array<T | null>,
  options: SpeechNormalizeOptions = {},
): SanitizedTextWithMap<T> {
  const initialPoints: Array<T | null> = sourcePoints && sourcePoints.length === input.length
    ? sourcePoints.slice()
    : Array.from({ length: input.length }, () => null);

  let state: MappedState<T> = { text: input, points: initialPoints };

  // 1. Chuẩn hóa xuống dòng & ký tự ẩn
  state = applyMappedReplacement(state, /\r\n?/g, () => '\n');
  state = applyMappedReplacement(state, /[\u200B-\u200D\uFEFF]/g, () => '');
  state = applyMappedReplacement(state, /\u00A0/g, () => ' ');

  // 2. Xóa các ký hiệu tham chiếu chú thích & URL thô (phòng trường hợp nguồn TXT/PDF cũng dính)
  state = applyMappedReplacement(state, RAW_URL_REGEX, () => '');
  state = applyMappedReplacement(state, INLINE_FOOTNOTE_REF_REGEX, () => '');
  state = applyMappedReplacement(state, SUPERSCRIPT_DIGIT_REGEX, () => '');

  // Xóa divider trước khi chuẩn hóa dấu chấm, nếu không các dải chấm sẽ thành dấu ba chấm có thể bị đọc thành lời.
  state = normalizeMappedLines(state.text, state.points, (lines) =>
    lines.flatMap((line) => isDecorativeLine(line.text)
      ? [{ text: '', points: [] }, { text: '', points: [] }]
      : [line]),
  );
  state = applyMappedReplacement(
    state,
    INLINE_DECORATIVE_DIVIDER_REGEX,
    (_all, leadingWhitespace = '') => `${leadingWhitespace}\n\n`,
  );

  // 3. Dọn khoảng trắng thừa bên trong ngoặc kép cong rồi chuẩn hóa ngoặc kép & dấu ba chấm
  state = applyMappedReplacement(state, /([“„«])[ \t]+/g, (_all, q: string) => q);
  state = applyMappedReplacement(state, /[ \t]+([”‟»])/g, (_all, q: string) => q);
  state = applyMappedReplacement(state, /[“”„‟«»]/g, () => '"');
  state = applyMappedReplacement(state, /[‘’]/g, () => "'");
  state = applyMappedReplacement(state, /\.{3,}|\.\s+\.\s+\./g, () => '…');

  // 4. Dọn dải ký tự phân cảnh / trang trí thành ngắt đoạn sạch
  state = normalizeMappedLines(state.text, state.points, (lines) =>
    lines.flatMap((line) => {
      if (isDecorativeLine(line.text)) {
        return [{ text: '', points: [] }, { text: '', points: [] }];
      }
      return [line];
    }),
  );
  state = applyMappedReplacement(state, INLINE_DECORATIVE_DIVIDER_REGEX, () => '\n\n');

  // 4b. Loại bỏ các dòng Mục lục (TOC), danh sách trang chấm chấm và masthead xuất bản/tác giả rác
  state = normalizeMappedLines(state.text, state.points, (lines) => {
    return lines.filter((line) => {
      const trimmed = line.text.trim();
      if (!trimmed) return true;
      if (TOC_HEADING_REGEX.test(trimmed)) return false;
      if (TOC_LINE_REGEX.test(trimmed)) return false;
      if (METADATA_LINE_REGEX.test(trimmed)) return false;
      return true;
    });
  });

  if (options.stripChapterHeaders) {
    const maxLeadingLinesToScan = Math.max(0, Math.floor(options.maxLeadingLinesToScan ?? 6));
    state = stripNarrationLeadingLines(state, maxLeadingLinesToScan);
  } else {
    // 5. Chuẩn hóa gạch đầu dòng hội thoại, làm sạch khoảng trắng và hợp nhất/chuẩn hóa tiêu đề chương
    state = normalizeMappedLines(state.text, state.points, (lines) => {
    const cleanedLines: Array<{ text: string; points: Array<T | null> }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      let lineState: MappedState<T> = { text: lines[i].text, points: lines[i].points };
      // Trim đầu và cuối dòng
      lineState = applyMappedReplacement(lineState, /^[ \t]+|[ \t]+$/g, () => '');
      // Gom nhiều dấu cách thành 1
      lineState = applyMappedReplacement(lineState, /[ \t]{2,}/g, () => ' ');
      // Xóa khoảng trắng thừa trước dấu câu: "xin chào ," -> "xin chào,"
      lineState = applyMappedReplacement(lineState, /[ \t]+([,.;:!?…])/g, (_all, punct: string) => punct);
      // Chuẩn hóa gạch đầu dòng hội thoại (- , – )
      lineState = applyMappedReplacement(lineState, /^(--|[—−])[ \t]*(?=\S)/g, () => '– ');
      lineState = applyMappedReplacement(lineState, /^([-–])[ \t]*(?=\S)/g, (_all, dash: string) => `${dash} `);
      cleanedLines.push(lineState);
    }

    const result: Array<{ text: string; points: Array<T | null> }> = [];

    for (let i = 0; i < cleanedLines.length; i += 1) {
      const current = cleanedLines[i];
      const trimmed = current.text.trim();
      if (!trimmed) {
        result.push(current);
        continue;
      }

      if (isChapterHeadingLine(trimmed)) {
        const normalizedCurrentHeading = normalizeHeadingCase(trimmed);
        // Kiểm tra xem dòng kế tiếp có phải là cùng 1 tiêu đề bị lặp hoặc là tiêu đề phụ của chương này
        let nextNonEmptyIndex = i + 1;
        while (nextNonEmptyIndex < cleanedLines.length && cleanedLines[nextNonEmptyIndex].text.trim() === '') {
          nextNonEmptyIndex += 1;
        }

        if (nextNonEmptyIndex < cleanedLines.length) {
          const nextTrimmed = cleanedLines[nextNonEmptyIndex].text.trim();
          const normalizedCurr = trimmed.toLowerCase().replace(/[:.\-–—\s]+$/, '');
          const normalizedNext = nextTrimmed.toLowerCase();

          // Trường hợp 1: Dòng sau lặp lại tiêu đề dòng trước (vd: "Chương 1" rồi "Chương 1: Làng quê")
          if (
            normalizedNext.startsWith(normalizedCurr) &&
            normalizedNext.length > normalizedCurr.length &&
            isChapterHeadingLine(nextTrimmed)
          ) {
            continue; // Bỏ qua dòng hiện tại, để dòng sau đại diện
          }

          // Trường hợp 2: Dòng trước là "Chương 1", dòng sau là tiêu đề phụ "Làng quê" (hoặc "NGÀY TRỞ VỀ")
          const isNextSubtitle =
            !isChapterHeadingLine(nextTrimmed) &&
            !isDialogueLine(nextTrimmed) &&
            !isDecorativeLine(nextTrimmed) &&
            nextTrimmed.length > 0 &&
            nextTrimmed.length <= 60 &&
            !SENTENCE_END_REGEX.test(nextTrimmed);

          if (isNextSubtitle) {
            const normalizedSub = normalizeHeadingCase(nextTrimmed);
            const combinedText = `${normalizedCurrentHeading.replace(/[:.\-–—\s]+$/, '')}: ${normalizedSub.replace(/[:.\-–—\s]+$/, '')}.`;
            const combinedPoints = [...current.points, ...cleanedLines[nextNonEmptyIndex].points];
            const anchor = combinedPoints.find((p) => p !== null && p !== undefined) ?? null;
            while (combinedPoints.length < combinedText.length) combinedPoints.push(anchor);

            if (result.length > 0 && result[result.length - 1].text !== '') {
              result.push({ text: '', points: [] });
            }
            result.push({ text: combinedText, points: combinedPoints.slice(0, combinedText.length) });
            result.push({ text: '', points: [] });

            i = nextNonEmptyIndex; // Đã gộp dòng kế tiếp
            continue;
          }
        }

        const trimmedHeading = normalizedCurrentHeading.replace(/[:\s]+$/, '');
        const needsPeriod = !/[.!?\u2026]$/.test(trimmedHeading);
        const finalHeading = needsPeriod ? `${trimmedHeading}.` : trimmedHeading;
        const anchor = current.points.find((p) => p !== null && p !== undefined) ??
          current.points[0] ??
          null;
        const headingPoints = current.points.slice(0, trimmedHeading.length);
        while (headingPoints.length < finalHeading.length) {
          headingPoints.push(anchor);
        }

        if (result.length > 0 && result[result.length - 1].text !== '') {
          result.push({ text: '', points: [] });
        }
        result.push({ text: finalHeading, points: headingPoints });
        if (i + 1 < cleanedLines.length && cleanedLines[i + 1].text.trim() !== '') {
          result.push({ text: '', points: [] });
        }
      } else {
        result.push(current);
      }
    }
    return result;
    });
  }

  // 6. Gom nhiều dòng trống liên tiếp về chuẩn \n\n và cắt khoảng trắng hai đầu văn bản
  state = applyMappedReplacement(state, /\n{3,}/g, () => '\n\n');
  state = applyMappedReplacement(state, /^\n+|\n+$/g, () => '');

  return state;
}

/**
 * Pipeline C (standalone): Chuẩn hóa văn bản đọc tự nhiên cho TTS.
 */
export function normalizeForSpeech(text: string, options: SpeechNormalizeOptions = {}): string {
  return normalizeForSpeechWithMap(text, undefined, options).text;
}

export function sanitizeForRadioNarration(
  text: string,
  options: Omit<SpeechNormalizeOptions, 'stripChapterHeaders'> = {},
): string {
  return normalizeForSpeech(text, { ...options, stripChapterHeaders: true });
}

/**
 * Pipeline A (có bản đồ số trang): Làm sạch danh sách trang PDF trước khi chia đoạn và đọc TTS.
 */
export function cleanPdfPagesWithMap(
  pages: Array<string | PdfPageInput>,
  options: PdfCleanOptions = {},
): PdfSanitizedResult {
  const minRepeatedPages = Math.max(2, options.minRepeatedPages ?? 3);
  const maxHeaderFooterLength = options.maxHeaderFooterLength ?? 59;
  const edgeLineCount = Math.max(1, options.edgeLineCount ?? 2);

  const normalizedPages = pages.map((entry, idx) =>
    typeof entry === 'string'
      ? { pageNumber: idx + 1, text: entry }
      : entry,
  );

  if (normalizedPages.length === 0) {
    return { text: '', pageMap: [], removedHeadersFooters: 0 };
  }

  // Bước 1: Thống kê dòng đầu & cuối mỗi trang trên toàn bộ cửa sổ trang để nhận diện Header/Footer lặp >= 3 trang
  const topSignaturePages = new Map<string, Set<number>>();
  const bottomSignaturePages = new Map<string, Set<number>>();

  const parsedPages = normalizedPages.map((page) => {
    const rawLines = page.text.replace(/\r\n?/g, '\n').split('\n');
    const nonEmptyIndices: number[] = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      if (rawLines[i].trim().length > 0) {
        nonEmptyIndices.push(i);
      }
    }
    const topIndices = new Set(nonEmptyIndices.slice(0, edgeLineCount));
    const bottomIndices = new Set(nonEmptyIndices.slice(-edgeLineCount));

    for (const idx of topIndices) {
      const trimmed = rawLines[idx].trim();
      if (trimmed.length > 0 && trimmed.length <= maxHeaderFooterLength) {
        const sig = normalizeHeaderFooterSignature(trimmed);
        if (sig) {
          if (!topSignaturePages.has(sig)) topSignaturePages.set(sig, new Set());
          topSignaturePages.get(sig)!.add(page.pageNumber);
        }
      }
    }

    for (const idx of bottomIndices) {
      const trimmed = rawLines[idx].trim();
      if (trimmed.length > 0 && trimmed.length <= maxHeaderFooterLength) {
        const sig = normalizeHeaderFooterSignature(trimmed);
        if (sig) {
          if (!bottomSignaturePages.has(sig)) bottomSignaturePages.set(sig, new Set());
          bottomSignaturePages.get(sig)!.add(page.pageNumber);
        }
      }
    }

    return {
      pageNumber: page.pageNumber,
      rawLines,
      topIndices,
      bottomIndices,
    };
  });

  const emitStart = Math.max(0, options.emitPageRange?.startIndex ?? 0);
  const emitEnd = Math.min(parsedPages.length - 1, options.emitPageRange?.endIndex ?? parsedPages.length - 1);

  let removedHeadersFooters = 0;
  const lineEntries: Array<{
    text: string;
    pageNumber: number;
    isBlank: boolean;
    pageHasBlankLines: boolean;
  }> = [];

  for (let p = emitStart; p <= emitEnd; p += 1) {
    const page = parsedPages[p];
    const rawPageJoined = page.rawLines.join('\n');
    if (
      isPdfTocPage(rawPageJoined) ||
      (options.stripChapterHeaders &&
        isPdfMetadataOrCopyrightPage(rawPageJoined) &&
        findInlineMainChapterStartOffset(rawPageJoined) === 0)
    ) {
      removedHeadersFooters += page.rawLines.length;
      continue;
    }
    const keptLines: string[] = [];

    for (let lineIdx = 0; lineIdx < page.rawLines.length; lineIdx += 1) {
      const line = page.rawLines[lineIdx];
      const trimmed = line.trim();
      const isEdge = page.topIndices.has(lineIdx) || page.bottomIndices.has(lineIdx);

      if (trimmed && (isTocLine(trimmed) || METADATA_LINE_REGEX.test(trimmed))) {
        removedHeadersFooters += 1;
        continue;
      }

      if (trimmed && isEdge) {
        if (STANDALONE_PAGE_NUMBER_REGEX.test(trimmed)) {
          removedHeadersFooters += 1;
          continue;
        }
        if (trimmed.length <= maxHeaderFooterLength) {
          const sig = normalizeHeaderFooterSignature(trimmed);
          const isRepeatedTop =
            page.topIndices.has(lineIdx) &&
            (topSignaturePages.get(sig)?.size ?? 0) >= minRepeatedPages;
          const isRepeatedBottom =
            page.bottomIndices.has(lineIdx) &&
            (bottomSignaturePages.get(sig)?.size ?? 0) >= minRepeatedPages;
          if (isRepeatedTop || isRepeatedBottom) {
            removedHeadersFooters += 1;
            continue;
          }
        }
      }

      keptLines.push(line);
    }

    // Cắt bỏ các dòng trống đầu/cuối trang sau khi đã xóa header/footer để có thể nối câu vắt qua trang
    while (keptLines.length > 0 && keptLines[0].trim() === '') keptLines.shift();
    while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === '') keptLines.pop();

    const pageHasBlankLines = keptLines.some((line) => line.trim() === '');

    for (const line of keptLines) {
      lineEntries.push({
        text: line.trim(),
        pageNumber: page.pageNumber,
        isBlank: line.trim() === '',
        pageHasBlankLines,
      });
    }
  }

  // Bước 2 & 3: Nối từ ngắt gạch nối (Dehyphenation) + Gom dòng thông minh (Smart Line Unwrapping)
  let joinedText = '';
  const joinedPageMap: Array<number | null> = [];

  const appendChars = (segment: string, pageNumber: number) => {
    joinedText += segment;
    for (let i = 0; i < segment.length; i += 1) {
      joinedPageMap.push(pageNumber);
    }
  };

  let lastNonBlankText = '';
  let lastNonBlankPageNumber: number | null = null;
  let lastNonBlankPageHasBlankLines = false;
  let lastNonBlankHadBlankAfter = false;

  for (let i = 0; i < lineEntries.length; i += 1) {
    const entry = lineEntries[i];
    if (entry.isBlank) {
      lastNonBlankHadBlankAfter = true;
      continue;
    }

    if (!lastNonBlankText) {
      appendChars(entry.text, entry.pageNumber);
      lastNonBlankText = entry.text;
      lastNonBlankPageNumber = entry.pageNumber;
      lastNonBlankPageHasBlankLines = entry.pageHasBlankLines;
      lastNonBlankHadBlankAfter = false;
      continue;
    }

    const prevLine = lastNonBlankText;
    const nextLine = entry.text;
    const isPageBoundary = lastNonBlankPageNumber !== null && lastNonBlankPageNumber !== entry.pageNumber;

    // Kiểm tra ngắt từ bằng dấu gạch nối ở cuối dòng trước (chữ + '-' hoặc soft-hyphen)
    const endsWithBrokenHyphen = /[^\s\-–—][-\u00AD]$/.test(prevLine);
    const startsWithWordTail = /^[a-zà-ỹđ]|^[A-ZÀ-ỸĐ]{2,}/u.test(nextLine);

    if (endsWithBrokenHyphen && startsWithWordTail && !isDecorativeLine(prevLine) && !isChapterHeadingLine(prevLine)) {
      // Xóa dấu gạch nối cuối cùng đã thêm trước đó rồi nối thẳng từ
      joinedText = joinedText.slice(0, -1);
      joinedPageMap.pop();
      appendChars(nextLine, entry.pageNumber);
      lastNonBlankText = prevLine.slice(0, -1) + nextLine;
      lastNonBlankPageNumber = entry.pageNumber;
      lastNonBlankPageHasBlankLines = entry.pageHasBlankLines;
      lastNonBlankHadBlankAfter = false;
      continue;
    }

    // Kiểm tra trường hợp tiêu đề chương + phụ đề hoặc lặp lại trong PDF (vd: dòng 1 "Chương 1", dòng 2 "Tuổi thơ")
    if (
      isChapterHeadingLine(prevLine) ||
      (options.stripChapterHeaders && isRadioChapterHeadingLine(prevLine))
    ) {
      const normalizedCurr = prevLine.toLowerCase().replace(/[:.\-–—\s]+$/, '');
      const normalizedNext = nextLine.toLowerCase().replace(/[:.\-–—\s]+$/, '');
      if (normalizedNext.startsWith(normalizedCurr) && isChapterHeadingLine(nextLine)) {
        const cutLen = prevLine.length;
        joinedText = joinedText.slice(0, joinedText.length - cutLen);
        for (let k = 0; k < cutLen; k += 1) joinedPageMap.pop();
        appendChars(nextLine, entry.pageNumber);
        lastNonBlankText = nextLine;
        lastNonBlankPageNumber = entry.pageNumber;
        lastNonBlankPageHasBlankLines = entry.pageHasBlankLines;
        lastNonBlankHadBlankAfter = false;
        continue;
      }

      const prevHasSubtitle = /[:.\-–—]/.test(prevLine.replace(/^[^\s:]+/, ''));
      const isNextSubtitle =
        !options.stripChapterHeaders &&
        !prevHasSubtitle &&
        !isChapterHeadingLine(nextLine) &&
        !isDialogueLine(nextLine) &&
        !isDecorativeLine(nextLine) &&
        nextLine.length > 0 &&
        nextLine.length <= 60 &&
        !SENTENCE_END_REGEX.test(nextLine);

      if (isNextSubtitle) {
        appendChars(': ', entry.pageNumber);
        appendChars(nextLine, entry.pageNumber);
        lastNonBlankText = `${prevLine.replace(/[:.\-–—\s]+$/, '')}: ${nextLine}`;
        lastNonBlankPageNumber = entry.pageNumber;
        lastNonBlankPageHasBlankLines = entry.pageHasBlankLines;
        lastNonBlankHadBlankAfter = false;
        continue;
      }
    }

    // Với nguồn OCR có dòng trống phân đoạn thật: trong cùng một trang chỉ ngắt đoạn theo dòng trống
    // (không ngắt giả khi một dòng tình cờ kết thúc bằng dấu chấm/hai chấm/ngoặc giữa đoạn).
    // Ở ranh giới chuyển trang vẫn tách đoạn nếu trang trước khép lại bằng câu hoàn chỉnh.
    const shouldBreakOnSentenceEnd = options.preserveBlankLineParagraphs
      ? isPageBoundary
        ? NARRATION_SENTENCE_END_REGEX.test(prevLine)
        : !lastNonBlankPageHasBlankLines && SENTENCE_END_REGEX.test(prevLine)
      : SENTENCE_END_REGEX.test(prevLine);

    const shouldKeepLineBreak =
      lastNonBlankHadBlankAfter ||
      shouldBreakOnSentenceEnd ||
      isChapterHeadingLine(prevLine) ||
      isChapterHeadingLine(nextLine) ||
      (options.stripChapterHeaders &&
        (
          isRadioChapterHeadingLine(prevLine) ||
          isRadioChapterHeadingLine(nextLine) ||
          isNarrationLeadMarker(prevLine) ||
          isNarrationLeadMarker(nextLine)
        )) ||
      isDialogueLine(nextLine) ||
      isDecorativeLine(prevLine) ||
      isDecorativeLine(nextLine);

    if (shouldKeepLineBreak) {
      appendChars('\n\n', entry.pageNumber);
      appendChars(nextLine, entry.pageNumber);
    } else {
      appendChars(' ', entry.pageNumber);
      appendChars(nextLine, entry.pageNumber);
    }

    lastNonBlankText = nextLine;
    lastNonBlankPageNumber = entry.pageNumber;
    lastNonBlankPageHasBlankLines = entry.pageHasBlankLines;
    lastNonBlankHadBlankAfter = false;
  }

  if (options.stripChapterHeaders && joinedText) {
    const inlineStartOffset = findInlineMainChapterStartOffset(joinedText);
    if (inlineStartOffset > 0 && inlineStartOffset < joinedText.length) {
      joinedText = joinedText.slice(inlineStartOffset);
      joinedPageMap.splice(0, inlineStartOffset);
    }
  }

  const normalized = normalizeForSpeechWithMap(joinedText, joinedPageMap, options);
  return {
    text: normalized.text,
    pageMap: normalized.points,
    removedHeadersFooters,
  };
}

/**
 * Pipeline A (standalone): Làm sạch mảng trang văn bản PDF và chuẩn hóa cho TTS.
 */
export function cleanPdfPages(pages: string[], options?: PdfCleanOptions): string {
  return cleanPdfPagesWithMap(pages, options).text;
}

/**
 * Pipeline B: Làm sạch mã HTML/XHTML của EPUB (hỗ trợ cả Browser DOMParser và môi trường Node.js).
 */
function getNarrationEpubBlockText(markup: string): string {
  return decodeHtmlEntities(markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')).trim();
}

function isShortNarrationEpubLabel(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    !isDialogueLine(trimmed)
  );
}

function stripNarrationEpubMarkup(html: string): string {
  let working = html.replace(EPUB_RADIO_SEMANTIC_BLOCK_REGEX, '');
  working = working.replace(EPUB_RADIO_CLASS_BLOCK_REGEX, (block) =>
    isShortNarrationEpubLabel(getNarrationEpubBlockText(block)) ? '' : block,
  );

  const firstParagraphIndex = working.search(/<p\b/i);
  return working.replace(/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/gi, (block, _tag: string, inner: string, offset: number) => {
    const text = getNarrationEpubBlockText(inner);
    const appearsBeforeFirstParagraph = firstParagraphIndex >= 0 && offset < firstParagraphIndex;
    if (
      text.trim().length > 0 &&
      text.trim().length <= 80 &&
      !isDialogueLine(text) &&
      (appearsBeforeFirstParagraph || isRadioChapterHeadingLine(text))
    ) {
      return '';
    }
    return block;
  });
}

export function cleanEpubHtml(html: string, options: SpeechNormalizeOptions = {}): string {
  if (!html || !html.trim()) return '';

  let extracted = '';
  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    if (doc) {
      const cleanedDoc = cleanEpubChapterDom(doc, options);
      const root = cleanedDoc?.body || cleanedDoc?.documentElement;
      if (root) {
        extracted = extractCleanTextFromEpubElement(root, options);
      }
    }
  } else {
    let working = options.stripChapterHeaders ? stripNarrationEpubMarkup(html) : html;
    // Bảo vệ <br> trước khi dọn thẻ tự đóng (ví dụ <span epub:type="pagebreak" />)
    working = working
      .replace(/<br\s*\/?>/gi, '{{READER_BR}}')
      .replace(/<[a-z0-9:-]+\b[^>]*\/\s*>/gi, '');

    // Lặp vài lượt để xử lý trường hợp thẻ lồng nhau
    for (let pass = 0; pass < 3; pass += 1) {
      const next = working
        .replace(HTML_IGNORED_BLOCKS_REGEX, '\n\n')
        .replace(HTML_IGNORED_ATTR_BLOCKS_REGEX, '\n\n')
        .replace(HTML_TOC_AND_META_CLASS_REGEX, '\n\n')
        .replace(HTML_PAGENUM_CLASS_REGEX, '')
        .replace(HTML_SUP_CITATION_REGEX, '');
      if (next === working) break;
      working = next;
    }

    // Trong HTML, xuống dòng/tab bên trong cùng một thẻ inline tương đương khoảng trắng đơn
    working = working.replace(/[ \t\r\n\f\v]+/g, ' ');

    extracted = working
      .replace(/\{\{READER_BR\}\}/g, '\n')
      .replace(/<\/(?:p|div|h[1-6]|li|blockquote|section|article|tr|dd|dt|pre)>/gi, '\n\n')
      .replace(/<(?:p|div|h[1-6]|li|blockquote|section|article|tr|dd|dt|pre)\b[^>]*>/gi, '\n\n')
      .replace(/<[^>]+>/g, '');

    extracted = decodeHtmlEntities(extracted);
    extracted = extracted
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n');
    extracted = stripTrailingNotesFromExtractedText(extracted);
  }

  return normalizeForSpeech(extracted, options);
}

const EPUB_BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'MAIN',
  'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL',
]);

const EPUB_IGNORED_TAGS = new Set([
  'ASIDE', 'AUDIO', 'BUTTON', 'CANVAS', 'FIGCAPTION', 'FIGURE', 'FOOTER',
  'HEAD', 'HEADER', 'NAV', 'NOSCRIPT', 'SCRIPT', 'STYLE', 'SVG', 'VIDEO',
]);

const EPUB_LEAF_BLOCK_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'BLOCKQUOTE', 'DT', 'DD', 'LI', 'PRE',
]);

export function shouldIgnoreEpubElement(
  element: Element,
  options: SpeechNormalizeOptions = {},
): boolean {
  const tagName = (element.tagName || '').toUpperCase();
  if (EPUB_IGNORED_TAGS.has(tagName)) return true;
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') return true;

  const styleAttr = element.getAttribute('style') || '';
  if (/\bdisplay\s*:\s*none\b|\bvisibility\s*:\s*hidden\b/i.test(styleAttr)) return true;

  const epubType = (
    element.getAttribute('epub:type') ||
    element.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') ||
    ''
  ).toLowerCase();
  const role = (element.getAttribute('role') || '').toLowerCase();

  // Bỏ qua các loại cấu trúc điều hướng, ngắt trang hoặc chú thích ngoài mạch truyện
  if (/\b(pagebreak|toc|noteref|landmarks|lot|loi|colophon|footnote|endnote|rearnote|note|backlink|page-list)\b/.test(epubType)) {
    return true;
  }
  if (/\bdoc-(?:pagebreak|toc|noteref|footnote|endnote|backlink|biblioentry)\b|navigation/.test(role)) {
    return true;
  }

  const classAndId = `${element.getAttribute('class') || ''} ${element.getAttribute('id') || ''}`;

  if (options.stripChapterHeaders) {
    if (
      /(?:^|\s)(?:foreword|preface|introduction|dedication|acknowledgments?|abstract|epigraph|doc-epigraph)(?=$|\s)/i.test(
        `${epubType} ${role}`,
      )
    ) {
      return true;
    }

    if (
      /(?:^|[\s_-])(?:epigraph|chapter[-_ ]?(?:title|header|subtitle))(?=$|[\s_-])/i.test(classAndId) &&
      isShortNarrationEpubLabel((element.textContent || '').replace(/\s+/g, ' '))
    ) {
      return true;
    }
  }

  // 1. Toàn bộ khối Mục lục (TOC / mucluc) inline
  if (
    /\b(?:toc|table[-_]?of[-_]?contents|tableofcontents|mucluc|muc[-_]?luc|catalogue?|nav[-_]?toc|index[-_]?toc)\b/i.test(
      classAndId,
    )
  ) {
    return true;
  }

  // 2. Dòng đầu/chân trang chạy (Running Header, Running Head, Page Header)
  if (
    /\b(?:running[-_]?(?:head|header)|page[-_]?(?:head|header|footer)|header[-_]?bar|top[-_]?bar)\b/i.test(
      classAndId,
    )
  ) {
    return true;
  }

  // 3. Đánh dấu ngắt trang, số trang, chú thích, watermark, credit, source-link
  if (
    /(?:^|[^a-z])(?:footnotes?|endnotes?|rearnote|noterefs?|page[-_]?break|page[-_]?num(?:ber)?|pagenum|pageNo|toc[-_]?hidden|watermarks?|credits?|source[-_]?links?)(?=$|[^a-z])/i.test(
      classAndId,
    )
  ) {
    return true;
  }

  // 4. Khối metadata đầu chương: tên tác giả, tên sách, nhà xuất bản, bản quyền
  if (
    /\b(?:doc[-_]?(?:author|title)|book[-_]?(?:author|title|info|meta)|booktitle|author|tac[-_]?gia|tacgia|publisher(?:[-_]?(?:info|name))?|publishing(?:[-_]?(?:info|house))?|nxb|copyright(?:[-_]?(?:info))?|isbn)\b/i.test(
      classAndId,
    )
  ) {
    return true;
  }

  if (tagName === 'SUP') {
    const trimmed = (element.textContent || '').trim();
    if (/^[\[(]?(?:\d{1,3}|[*†‡]+)[\])]?$/.test(trimmed)) return true;
  }

  if (tagName === 'A' && /\b(?:note[-_]?ref|footnote|endnote|noteref)\b/i.test(classAndId)) {
    const trimmed = (element.textContent || '').trim();
    if (/^[\[(]?(?:\d{1,3}|[*†‡]+)[\])]?$/.test(trimmed)) return true;
  }

  return false;
}

export function isEpubBlockTag(tagName: string): boolean {
  return EPUB_BLOCK_TAGS.has(tagName.toUpperCase());
}

function getElementChildren(element: Element): Element[] {
  const children: Element[] = [];
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 1) children.push(child as Element);
  }
  return children;
}

function hasNestedBlockDescendant(element: Element): boolean {
  for (const child of getElementChildren(element)) {
    const tag = (child.tagName || '').toUpperCase();
    if (EPUB_BLOCK_TAGS.has(tag) || hasNestedBlockDescendant(child)) {
      return true;
    }
  }
  return false;
}

/**
 * Xác định các phần tử ở cuối chương thuộc phần "Chú thích", "Ghi chú", hoặc "Hết chương..."
 * mà không làm thay đổi DOM đang hiển thị (phục vụ ánh xạ CFI của Unified Reading Position).
 */
export function findEpubFootnoteCutoffElements(root: Element): Set<Element> {
  const blocks: Array<{ element: Element; text: string; tag: string }> = [];

  const collectBlocks = (node: Element): void => {
    if (shouldIgnoreEpubElement(node)) return;
    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'OL' || tag === 'UL' || tag === 'DL') {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) blocks.push({ element: node, text, tag });
      return;
    }
    if (EPUB_LEAF_BLOCK_TAGS.has(tag)) {
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) blocks.push({ element: node, text, tag });
      return;
    }
    if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE') {
      if (!hasNestedBlockDescendant(node)) {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) blocks.push({ element: node, text, tag });
        return;
      }
    }
    for (const child of getElementChildren(node)) {
      collectBlocks(child);
    }
  };

  collectBlocks(root);
  if (blocks.length === 0) return new Set();

  let cutoffBlockIndex = -1;
  for (let i = 1; i < blocks.length; i += 1) {
    const candidate = blocks[i];
    const cleanMarkerText = candidate.text
      .replace(/^[*•·\-–—=[\]()]+|[*•·\-–—=[\]()]+$/g, '')
      .trim();

    if (TRAILING_NOTE_HEADING_REGEX.test(candidate.text) || TRAILING_NOTE_HEADING_REGEX.test(cleanMarkerText)) {
      const trailingBlocks = blocks.slice(i + 1);
      const hasNoteItemsAfter = trailingBlocks.some(
        (b) => b.tag === 'OL' || b.tag === 'UL' || b.tag === 'DL' || NOTE_ITEM_LINE_REGEX.test(b.text),
      );
      const isExplicitFooterHeading = /chú\s*thích\s*cuối|ghi\s*chú\s*cuối|footnotes?|endnotes?|chapter\s*notes?/i.test(
        candidate.text,
      );
      const isInTailHalf = i >= Math.floor(blocks.length * 0.4) || trailingBlocks.length <= 12;
      if (hasNoteItemsAfter || isExplicitFooterHeading || isInTailHalf) {
        cutoffBlockIndex = i;
        break;
      }
    }

    if (END_OF_CHAPTER_MARKER_REGEX.test(candidate.text)) {
      const priorWords = blocks
        .slice(0, i)
        .reduce((total, b) => total + b.text.split(/\s+/).filter(Boolean).length, 0);
      if (priorWords >= 12 || i >= Math.floor(blocks.length * 0.4)) {
        cutoffBlockIndex = i;
        break;
      }
    }
  }

  if (cutoffBlockIndex < 0) return new Set();
  return new Set(blocks.slice(cutoffBlockIndex).map((block) => block.element));
}

function stripTrailingNotesFromExtractedText(rawText: string): string {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n');
  const nonEmptyIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim().length > 0) nonEmptyIndices.push(i);
  }
  if (nonEmptyIndices.length < 2) return rawText;

  for (let idx = 1; idx < nonEmptyIndices.length; idx += 1) {
    const lineNum = nonEmptyIndices[idx];
    const trimmed = lines[lineNum].trim();
    if (TRAILING_NOTE_HEADING_REGEX.test(trimmed)) {
      const trailingLines = nonEmptyIndices.slice(idx + 1).map((n) => lines[n].trim());
      const hasNoteLineAfter = trailingLines.some((line) => NOTE_ITEM_LINE_REGEX.test(line));
      const isExplicitFooterHeading = /chú\s*thích\s*cuối|ghi\s*chú\s*cuối|footnotes?|endnotes?|chapter\s*notes?/i.test(
        trimmed,
      );
      if (hasNoteLineAfter || isExplicitFooterHeading || idx >= Math.floor(nonEmptyIndices.length * 0.4)) {
        return lines.slice(0, lineNum).join('\n');
      }
    }
    if (END_OF_CHAPTER_MARKER_REGEX.test(trimmed) && idx >= Math.floor(nonEmptyIndices.length * 0.4)) {
      return lines.slice(0, lineNum).join('\n');
    }
  }

  return rawText;
}

/**
 * Làm sạch cây DOM bên trong từng file chương EPUB (trả về bản sao Document đã dọn sạch).
 */
export function cleanEpubChapterDom(doc: Document): Document;
export function cleanEpubChapterDom(doc: Document, options?: SpeechNormalizeOptions): Document;
export function cleanEpubChapterDom(html: string, options?: SpeechNormalizeOptions): string;
export function cleanEpubChapterDom(
  input: Document | string,
  options: SpeechNormalizeOptions = {},
): Document | string {
  if (typeof input === 'string') {
    return cleanEpubHtml(input, options);
  }

  if (!input) {
    return input;
  }

  const clonedDoc = typeof input.cloneNode === 'function' ? (input.cloneNode(true) as Document) : input;
  if (!clonedDoc) return input;
  const root =
    clonedDoc?.body ||
    clonedDoc?.getElementsByTagName?.('body')?.[0] ||
    clonedDoc?.documentElement;
  if (!root) return clonedDoc;

  const pruneIgnored = (element: Element): void => {
    for (const child of getElementChildren(element)) {
      if (shouldIgnoreEpubElement(child, options)) {
        child.parentNode?.removeChild(child);
      } else {
        pruneIgnored(child);
      }
    }
  };
  pruneIgnored(root);

  if (options.stripChapterHeaders) {
    const scopes = [root, ...Array.from(root.querySelectorAll('section, article'))];
    for (const scope of scopes) {
      const firstParagraph = scope.querySelector('p');
      const headings = Array.from(scope.querySelectorAll('h1, h2, h3'));
      for (const heading of headings) {
        const text = (heading.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text || text.length > 80 || isDialogueLine(text)) continue;
        const appearsBeforeFirstParagraph =
          firstParagraph !== null &&
          firstParagraph !== heading &&
          Boolean(heading.compareDocumentPosition(firstParagraph) & 4);
        if (appearsBeforeFirstParagraph || isRadioChapterHeadingLine(text)) {
          heading.parentNode?.removeChild(heading);
        }
      }
    }
  }

  const cutoffElements = findEpubFootnoteCutoffElements(root);
  for (const cutoffEl of cutoffElements) {
    cutoffEl.parentNode?.removeChild(cutoffEl);
  }

  const stripInlineTextNoise = (node: Node): void => {
    if (node.nodeType === 3) {
      const original = node.nodeValue || '';
      const cleaned = original
        .replace(RAW_URL_REGEX, '')
        .replace(INLINE_FOOTNOTE_REF_REGEX, '')
        .replace(SUPERSCRIPT_DIGIT_REGEX, '');
      if (cleaned !== original) {
        node.nodeValue = cleaned;
      }
      return;
    }
    if (node.nodeType === 1) {
      for (const child of Array.from(node.childNodes)) {
        stripInlineTextNoise(child);
      }
    }
  };
  stripInlineTextNoise(root);

  return clonedDoc;
}

export function extractCleanTextFromEpubElement(
  root: Element,
  options: SpeechNormalizeOptions = {},
): string {
  const cutoffElements = findEpubFootnoteCutoffElements(root);
  let rawText = '';
  const appendLineBreaks = (count: number) => {
    if (!rawText) return;
    const trailing = rawText.match(/\n*$/)?.[0].length ?? 0;
    for (let i = trailing; i < count; i += 1) {
      rawText += '\n';
    }
  };

  const visit = (node: Node, insidePre = false): void => {
    if (node.nodeType === 3) {
      const value = node.nodeValue || '';
      rawText += insidePre ? value : value.replace(/[ \t\r\n]+/g, ' ');
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (shouldIgnoreEpubElement(element, options) || cutoffElements.has(element)) return;

    const tagName = (element.tagName || '').toUpperCase();
    if (tagName === 'BR') {
      appendLineBreaks(1);
      return;
    }

    const isBlock = isEpubBlockTag(tagName);
    if (isBlock) appendLineBreaks(2);
    const nextPre = insidePre || tagName === 'PRE';
    for (const child of Array.from(element.childNodes)) {
      visit(child, nextPre);
    }
    if (isBlock) appendLineBreaks(2);
  };

  visit(root, false);
  return rawText;
}

export const TextSanitizer = {
  cleanPdfPages,
  cleanPdfPagesWithMap,
  cleanEpubHtml,
  cleanEpubChapterDom,
  findEpubFootnoteCutoffElements,
  extractCleanTextFromEpubElement,
  normalizeHeadingCase,
  normalizeForSpeech,
  normalizeForSpeechWithMap,
  hasSpeakableCharacters,
  sanitizeForRadioNarration,
  shouldIgnoreEpubElement,
  isEpubBlockTag,
  isTocLine,
  isPdfTocPage,
  isPdfMetadataOrCopyrightPage,
  isFrontMatterSectionHeadingLine,
  isReaderLetterOrColophonLine,
  isPdfFrontMatterStartLine,
  isMainChapterStartLine,
  isPdfMainChapterStartLine,
  findInlineMainChapterStartOffset,
  selectPdfBodyPages,
  isChapterHeadingLine,
  TOC_HEADING_REGEX,
  TOC_LINE_REGEX,
  METADATA_LINE_REGEX,
  TRAILING_NOTE_HEADING_REGEX,
  END_OF_CHAPTER_MARKER_REGEX,
  MAIN_CHAPTER_START_REGEX,
};
