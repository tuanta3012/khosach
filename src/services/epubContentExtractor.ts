import JSZip from 'jszip';
import {
  METADATA_LINE_REGEX,
  TOC_HEADING_REGEX,
  cleanEpubChapterDom,
  cleanEpubHtml,
  extractCleanTextFromEpubElement,
  findInlineMainChapterStartOffset,
  isChapterHeadingLine,
  isFrontMatterSectionHeadingLine,
  isMainChapterStartLine,
  isReaderLetterOrColophonLine,
  normalizeForSpeech,
  normalizeHeadingCase,
} from './textSanitizer';

export { cleanEpubChapterDom };

export const EPUB_MIN_CHAPTER_WORDS = 80;

export const IGNORED_EPUB_SPINE_TYPES = new Set([
  'cover',
  'coverpage',
  'titlepage',
  'title-page',
  'halftitle',
  'halftitlepage',
  'copyright',
  'copyright-page',
  'toc',
  'nav',
  'frontmatter',
  'backmatter',
  'foreword',
  'preface',
  'introduction',
  'prologue',
  'preamble',
  'epigraph',
  'abstract',
  'dedication',
  'acknowledgments',
  'acknowledgement',
  'acknowledgements',
  'colophon',
  'imprint',
  'bibliography',
  'index',
  'glossary',
  'notes',
  'footnotes',
  'endnotes',
  'rearnote',
  'landmarks',
  'lot',
  'loi',
  'page-list',
  'errata',
  'reader-note',
  'other.ms-cover',
  'other.ms-titlepage',
  'other.ms-preface',
]);

const IGNORED_FILENAME_REGEX =
  /^(?:cover|front[-_]?cover|back[-_]?cover|title[-_]?page|half[-_]?title|title|copyright|ban[-_]?quyen|legal|rights|imprint|colophon|xuat[-_]?ban|thong[-_]?tin[-_]?xuat[-_]?ban|toc|nav|muc[-_]?luc|table[-_]?of[-_]?contents|contents|landmarks|dedication|de[-_]?tang|acknowledg(?:e)?ments?|loi[-_]?cam[-_]?on|cam[-_]?on|preface|foreword|intro(?:duction)?|prologue|preamble|loi[-_]?tua|loi[-_]?gioi[-_]?thieu|loi[-_]?noi[-_]?dau|loi[-_]?mo[-_]?dau|mo[-_]?dau|dan[-_]?nhap|nhap[-_]?de|tien[-_]?truyen|doi[-_]?loi|vai[-_]?loi|thu[-_]?ngo|ban[-_]?doc[-_]?than[-_]?men|loi[-_]?nxb|loi[-_]?nguoi[-_]?dich|loi[-_]?dich[-_]?gia|loi[-_]?bien[-_]?tap|gioi[-_]?thieu|bibliography|tai[-_]?lieu[-_]?tham[-_]?khao|index|chi[-_]?muc|chu[-_]?muc|glossary|thuat[-_]?ngu|notes?|endnotes?|footnotes?|rearnotes?|chu[-_]?thich|chu[-_]?giai|other[-_]?books|also[-_]?by|sach[-_]?cung[-_]?tac[-_]?gia|cung[-_]?tac[-_]?gia|tac[-_]?pham[-_]?khac|quang[-_]?cao|promo(?:tion)?|ads?|advert(?:isement)?|bia[-_]?sach|trang[-_]?bia|bia|frontmatter|backmatter)(?:[-_]?\d*)?$/i;

const IGNORED_TITLE_OR_HEADING_REGEX =
  /^(?:bìa(?:\s+sách)?|trang\s+bìa|cover(?:\s+page)?|title\s*page|half\s*title|phần\s+(?:đầu|cuối)\s+sách|bản\s*quyền|thông\s*tin\s*(?:bản\s*quyền|xuất\s*bản)|xuất\s*bản|nhà\s*xuất\s*bản|giấy\s*phép\s*xuất\s*bản|copyright(?:\s*page)?|colophon|imprint|legal\s*notice|mục\s*lục|bảng\s*mục\s*lục|danh\s*mục(?:\s*chương)?|chỉ\s*mục|chú\s*mục|chú\s*thích|chú\s*giải|notes?|endnotes?|footnotes?|table\s*of\s*contents|contents|lời\s*đề\s*tặng|đề\s*tặng|lời\s*cảm\s*ơn|lời\s*tri\s*ân|cảm\s*ơn|dedication|acknowledg(?:e)?ments?|sách\s*cùng\s*tác\s*giả|tác\s*phẩm\s*(?:cùng\s*tác\s*giả|khác)|các\s*tác\s*phẩm\s*khác|giới\s*thiệu\s*sách\s*khác|quảng\s*cáo(?:\s*ebook)?|tải\s*ebook|đọc\s*thêm\s*sách\s*hay|other\s*books(?:\s+by)?|also\s*by|advertisement|tài\s*liệu\s*tham\s*khảo|thư\s*mục(?:\s+tham\s*khảo)?|thuật\s*ngữ|bảng\s*tra\s*cứu|bibliography|glossary|index)(?:\s*[:.\-–—].*)?$/i;

const PART_DIVIDER_HEADING_REGEX =
  /^(?:phần|quyển|tập|part|book|volume|vol\.?)\s+(?:\d+|[ivxlcdm]+|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười(?:\s+\S+)?|thứ\s+\S+|thượng|trung|hạ|đầu|cuối)(?:\s*[:.\-–—]\s*[^\n]{1,60})?$/i;

const STORY_OR_PROLOGUE_HEADING_REGEX =
  /^(?:(?:chương|hồi|tiết|chapter|act|scene)\s+\S+|lời\s+(?:bạt|kết)|ngoại\s*truyện|vĩ\s*thanh|kết\s*(?:luận|thúc)|epilogue|afterword)(?:\s*[:.\-–—].*)?$/i;

const COPYRIGHT_OR_AD_BODY_REGEX =
  /(?:©|bản\s*quyền|mọi\s*hình\s*thức\s*sao\s*chép|nghiêm\s*cấm\s*in\s*lậu|giấy\s*phép\s*xuất\s*bản|chịu\s*trách\s*nhiệm\s*xuất\s*bản|nhà\s*xuất\s*bản|bản\s*dịch\s*tiếng\s*việt|địa\s*chỉ\s*của\s*chúng\s*tôi|in\s*tại\s+|sách\s*cùng\s*tác\s*giả|quảng\s*cáo\s*ebook|all\s*rights\s*reserved|isbn\s*[:\-\d]+)/i;

export interface EpubSpineMetaItem {
  index: number;
  href: string;
  idref?: string;
  linear?: boolean | string;
  properties?: string[] | string;
}

export interface EpubOpfInfo {
  title: string;
  navPath: string;
  ncxPath: string;
  spine: EpubSpineMetaItem[];
  guideTypesByHref: Map<string, string[]>;
}

export interface EpubSpineEvaluationInput {
  spineIndex: number;
  href: string;
  linear?: boolean | string;
  properties?: string[] | string;
  guideTypes?: string[];
  landmarkTypes?: string[];
  tocLabel?: string;
  navPath?: string;
  ncxPath?: string;
  doc?: Document | null;
  html?: string;
  cleanedText?: string;
}

export type EpubSpineDecision = 'keep' | 'skip' | 'part-divider';

export interface EpubSpineEvaluationResult {
  decision: EpubSpineDecision;
  reason: string;
  cleanedText: string;
  wordCount: number;
  title: string;
  partLabel?: string;
  trimmedFrontMatterOffset?: number;
}

export interface ExtractedEpubChapter {
  chapterIndex: number;
  spineIndex: number;
  href: string;
  locator: string;
  title: string;
  partLabel?: string;
  text: string;
  wordCount: number;
}

export interface EpubExtractionResult {
  title: string;
  firstMainSpineIndex: number;
  skippedSpineItems: Array<{ spineIndex: number; href: string; reason: string }>;
  chapters: ExtractedEpubChapter[];
}

export function normalizeEpubArchivePath(path: string, baseFilePath = ''): string {
  if (!path) return '';
  const withoutSuffix = path.split(/[?#]/, 1)[0].trim();
  if (!withoutSuffix) return '';
  let decoded = withoutSuffix;
  try {
    decoded = decodeURIComponent(withoutSuffix);
  } catch {
    decoded = withoutSuffix;
  }

  try {
    const baseDir = baseFilePath
      ? `https://epub.local/${baseFilePath.replace(/^\/+/, '')}`
      : 'https://epub.local/';
    const resolved = new URL(decoded.replace(/^\/+/, baseFilePath ? '' : ''), baseDir);
    return decodeURIComponent(resolved.pathname).replace(/^\/+/, '');
  } catch {
    return decoded.replace(/^\/+/, '');
  }
}

export function countVietnameseWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

function getFileNameStem(href: string): string {
  const normalized = normalizeEpubArchivePath(href);
  const fileName = normalized.split('/').pop() || '';
  return fileName.replace(/\.[a-z0-9]+$/i, '').trim();
}

function splitTokens(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap((entry) => String(entry).toLowerCase().split(/\s+/)).filter(Boolean);
  }
  return String(raw).toLowerCase().split(/\s+/).filter(Boolean);
}

function getDocumentBodyElement(doc: Document | null | undefined): Element | null {
  if (!doc) return null;
  if (doc.body) return doc.body;
  if (typeof doc.querySelector === 'function') {
    const queried = doc.querySelector('body');
    if (queried) return queried;
  }
  if (typeof doc.getElementsByTagName === 'function') {
    const byTag = doc.getElementsByTagName('body');
    if (byTag && byTag.length > 0) return byTag[0];
  }
  return doc.documentElement || null;
}

function findFirstHeadingInElement(root: Element | null): string {
  if (!root) return '';
  if (typeof root.querySelector === 'function') {
    const el = root.querySelector('h1, h2, h3');
    if (el) return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }
  if (typeof root.getElementsByTagName === 'function') {
    for (const tag of ['h1', 'h2', 'h3']) {
      const list = root.getElementsByTagName(tag);
      if (list && list.length > 0) {
        const text = (list[0].textContent || '').replace(/\s+/g, ' ').trim();
        if (text) return text;
      }
    }
  }
  return '';
}

function getElementsByTagList(root: Element, tagName: string): Element[] {
  if (typeof root.getElementsByTagName === 'function') {
    return Array.from(root.getElementsByTagName(tagName));
  }
  if (typeof root.querySelectorAll === 'function') {
    return Array.from(root.querySelectorAll(tagName));
  }
  return [];
}

function extractDocumentTypesAndHeading(doc?: Document | null): {
  epubTypes: string[];
  roles: string[];
  docTitle: string;
  firstHeading: string;
  isLikelyTocDom: boolean;
} {
  if (!doc) {
    return {
      epubTypes: [],
      roles: [],
      docTitle: '',
      firstHeading: '',
      isLikelyTocDom: false,
    };
  }

  const epubTypes: string[] = [];
  const roles: string[] = [];
  const collectAttrs = (el: Element | null | undefined) => {
    if (!el) return;
    const epubType =
      el.getAttribute('epub:type') ||
      el.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') ||
      '';
    if (epubType) epubTypes.push(...splitTokens(epubType));
    const role = el.getAttribute('role') || '';
    if (role) roles.push(...splitTokens(role));
  };

  const root = doc.documentElement;
  const body = getDocumentBodyElement(doc) || root;
  collectAttrs(root);
  collectAttrs(body);
  if (body) {
    const meaningfulChildren = Array.from(body.childNodes).filter((n) => n.nodeType === 1) as Element[];
    if (meaningfulChildren.length === 1) {
      const onlyChild = meaningfulChildren[0];
      const tag = (onlyChild.tagName || '').toUpperCase();
      if (tag === 'SECTION' || tag === 'DIV' || tag === 'MAIN' || tag === 'ARTICLE') {
        collectAttrs(onlyChild);
      }
    }
  }

  let docTitle = (doc.title || '').replace(/\s+/g, ' ').trim();
  if (!docTitle && typeof doc.getElementsByTagName === 'function') {
    const titleEl = doc.getElementsByTagName('title')?.[0];
    if (titleEl) docTitle = (titleEl.textContent || '').replace(/\s+/g, ' ').trim();
  }
  const firstHeading = findFirstHeadingInElement(body);

  let isLikelyTocDom = false;
  if (body) {
    const bodyLen = (body.textContent || '').trim().length;
    const navElements = getElementsByTagList(body, 'nav');
    const tocElementCandidates = [
      ...navElements,
      ...getElementsByTagList(body, 'div'),
    ].filter((el) => {
      const epubType = (
        el.getAttribute('epub:type') ||
        el.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') ||
        ''
      ).toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      const classAndId = `${el.getAttribute('class') || ''} ${el.getAttribute('id') || ''}`;
      return (
        /\btoc\b/.test(epubType) ||
        /\bdoc-toc\b/.test(role) ||
        /\b(?:toc|mucluc|muc[-_]?luc)\b/i.test(classAndId)
      );
    });

    for (const tocEl of tocElementCandidates) {
      const navLen = (tocEl.textContent || '').trim().length;
      if (bodyLen > 0 && navLen / bodyLen > 0.55) {
        isLikelyTocDom = true;
        break;
      }
    }

    if (!isLikelyTocDom) {
      const links = getElementsByTagList(body, 'a').filter((a) => Boolean(a.getAttribute('href')));
      if (links.length >= 4) {
        let linkTextLen = 0;
        for (const link of links) {
          linkTextLen += (link.textContent || '').trim().length;
        }
        const totalTextLen = (body.textContent || '').trim().length;
        if (totalTextLen > 0 && linkTextLen / totalTextLen > 0.5) {
          const probeTitle = (firstHeading || docTitle).toLowerCase();
          if (
            !probeTitle ||
            TOC_HEADING_REGEX.test(probeTitle) ||
            /^(?:mục\s*lục|table\s*of\s*contents|contents|nội\s*dung|danh\s*mục)/i.test(probeTitle)
          ) {
            isLikelyTocDom = true;
          }
        }
      }
    }
  }

  return {
    epubTypes,
    roles,
    docTitle,
    firstHeading,
    isLikelyTocDom,
  };
}

function extractRawHtmlTypesAndHeading(html?: string): {
  epubTypes: string[];
  roles: string[];
  docTitle: string;
  firstHeading: string;
  isLikelyTocHtml: boolean;
} {
  if (!html) {
    return {
      epubTypes: [],
      roles: [],
      docTitle: '',
      firstHeading: '',
      isLikelyTocHtml: false,
    };
  }
  const epubTypes: string[] = [];
  const roles: string[] = [];
  const tagMatches = html.matchAll(/<(?:html|body|section|div|main|nav)\b([^>]*)>/gi);
  let inspected = 0;
  for (const match of tagMatches) {
    if (inspected >= 4) break;
    inspected += 1;
    const attrs = match[1] || '';
    const epubTypeMatch = attrs.match(/epub:type\s*=\s*["']([^"']+)["']/i);
    if (epubTypeMatch) epubTypes.push(...splitTokens(epubTypeMatch[1]));
    const roleMatch = attrs.match(/role\s*=\s*["']([^"']+)["']/i);
    if (roleMatch) roles.push(...splitTokens(roleMatch[1]));
  }

  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const docTitle = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
  const headingMatch = html.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i);
  const firstHeading = headingMatch ? headingMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';

  const linkMatches = Array.from(html.matchAll(/<a\b[^>]*href\s*=[^>]*>([\s\S]*?)<\/a>/gi));
  let isLikelyTocHtml = /<nav\b[^>]*(?:epub:type\s*=\s*["'][^"']*\btoc\b|role\s*=\s*["'][^"']*doc-toc)/i.test(html);
  if (!isLikelyTocHtml && linkMatches.length >= 4) {
    const plainBody = html
      .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const linkLen = linkMatches.reduce(
      (sum, m) => sum + m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().length,
      0,
    );
    if (plainBody.length > 0 && linkLen / plainBody.length > 0.5) {
      isLikelyTocHtml = true;
    }
  }

  return {
    epubTypes,
    roles,
    docTitle,
    firstHeading,
    isLikelyTocHtml,
  };
}

function detectPartDividerLabel(cleanedText: string, tocLabel?: string): string | null {
  const lines = cleanedText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    const trimmedToc = tocLabel?.trim() || '';
    if (trimmedToc && PART_DIVIDER_HEADING_REGEX.test(trimmedToc)) {
      return normalizeHeadingCase(trimmedToc).replace(/[.:\s]+$/, '');
    }
    return null;
  }

  const totalWords = countVietnameseWords(cleanedText);
  if (totalWords >= EPUB_MIN_CHAPTER_WORDS) return null;

  const firstLine = lines[0].replace(/[.:\s]+$/, '').trim();
  const matchesPartHeading = PART_DIVIDER_HEADING_REGEX.test(firstLine);
  const matchesTocPart = Boolean(tocLabel && PART_DIVIDER_HEADING_REGEX.test(tocLabel.trim()));

  if (!matchesPartHeading && !matchesTocPart) return null;

  if (lines.length === 1) {
    return normalizeHeadingCase(firstLine);
  }

  if (lines.length === 2) {
    const secondLine = lines[1].replace(/[.:\s]+$/, '').trim();
    const secondWords = countVietnameseWords(secondLine);
    const secondLooksLikeSubtitle =
      secondWords > 0 &&
      secondWords <= 14 &&
      !STORY_OR_PROLOGUE_HEADING_REGEX.test(secondLine) &&
      !isChapterHeadingLine(secondLine) &&
      !/[.!?…]$/.test(lines[1]);
    if (secondLooksLikeSubtitle) {
      return `${normalizeHeadingCase(firstLine)}: ${normalizeHeadingCase(secondLine)}`;
    }
  }

  return null;
}

/**
 * Ghép nhãn phần (ví dụ "Phần I") vào đầu tiêu đề của chương kế tiếp một cách tự nhiên.
 */
export function mergePartLabelIntoChapterText(partLabel: string, chapterText: string): string {
  const cleanPart = normalizeHeadingCase(partLabel.trim()).replace(/[.:\-–—\s]+$/, '').trim();
  if (!cleanPart || !chapterText.trim()) return chapterText;

  const lines = chapterText.split('\n');
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstNonEmptyIdx < 0) return chapterText;

  const firstLine = lines[firstNonEmptyIdx].trim();
  if (firstLine.toLowerCase().startsWith(cleanPart.toLowerCase())) {
    return chapterText;
  }

  if (isChapterHeadingLine(firstLine) || STORY_OR_PROLOGUE_HEADING_REGEX.test(firstLine)) {
    lines[firstNonEmptyIdx] = `${cleanPart}, ${firstLine}`;
    return lines.join('\n');
  }

  return `${cleanPart}.\n\n${chapterText}`;
}

export function classifyEpubSpineItem(input: EpubSpineEvaluationInput): EpubSpineEvaluationResult {
  const navNormalized = normalizeEpubArchivePath(input.navPath || '');
  const ncxNormalized = normalizeEpubArchivePath(input.ncxPath || '');
  const hrefNormalized = normalizeEpubArchivePath(input.href);

  if (
    (navNormalized && hrefNormalized === navNormalized) ||
    (ncxNormalized && hrefNormalized === ncxNormalized)
  ) {
    return {
      decision: 'skip',
      reason: 'nav-or-ncx',
      cleanedText: '',
      wordCount: 0,
      title: input.tocLabel || '',
    };
  }

  const domInfo = input.doc ? extractDocumentTypesAndHeading(input.doc) : null;
  const htmlInfo = !input.doc && input.html ? extractRawHtmlTypesAndHeading(input.html) : null;

  const semanticTypes = new Set<string>([
    ...splitTokens(input.properties),
    ...splitTokens(input.guideTypes),
    ...splitTokens(input.landmarkTypes),
    ...(domInfo?.epubTypes || []),
    ...(htmlInfo?.epubTypes || []),
  ]);

  const roleTokens = new Set<string>([...(domInfo?.roles || []), ...(htmlInfo?.roles || [])]);

  for (const typeToken of semanticTypes) {
    if (IGNORED_EPUB_SPINE_TYPES.has(typeToken)) {
      return {
        decision: 'skip',
        reason: `epub-type:${typeToken}`,
        cleanedText: '',
        wordCount: 0,
        title: input.tocLabel || domInfo?.firstHeading || domInfo?.docTitle || '',
      };
    }
  }

  for (const role of roleTokens) {
    if (/^doc-(?:cover|toc|colophon|bibliography|index|glossary|dedication|acknowledgments|backlink|pagebreak)$|^navigation$/.test(role)) {
      return {
        decision: 'skip',
        reason: `aria-role:${role}`,
        cleanedText: '',
        wordCount: 0,
        title: input.tocLabel || domInfo?.firstHeading || domInfo?.docTitle || '',
      };
    }
  }

  if (domInfo?.isLikelyTocDom || htmlInfo?.isLikelyTocHtml) {
    return {
      decision: 'skip',
      reason: 'toc-dom',
      cleanedText: '',
      wordCount: 0,
      title: input.tocLabel || domInfo?.firstHeading || htmlInfo?.firstHeading || '',
    };
  }

  const fileStem = getFileNameStem(input.href);
  const candidateHeading =
    domInfo?.firstHeading || htmlInfo?.firstHeading || input.tocLabel || domInfo?.docTitle || htmlInfo?.docTitle || '';

  let cleanedText = input.cleanedText ?? '';
  if (!cleanedText) {
    if (input.doc) {
      try {
        const cleanedDom = cleanEpubChapterDom(input.doc);
        const root = cleanedDom?.body || cleanedDom?.documentElement;
        cleanedText = root ? normalizeForSpeech(extractCleanTextFromEpubElement(root)) : '';
      } catch {
        cleanedText = '';
      }
    } else if (input.html) {
      cleanedText = cleanEpubHtml(input.html);
    }
  }

  // Nếu tệp EPUB gộp cả lời giới thiệu/thông tin NXB/thư ngỏ lẫn Chương 1 chung một file,
  // tự động cắt bỏ toàn bộ phần phụ phía trước mốc Chương 1.
  const inlineMainStartOffset = cleanedText ? findInlineMainChapterStartOffset(cleanedText) : 0;
  if (inlineMainStartOffset > 0 && inlineMainStartOffset < cleanedText.length) {
    cleanedText = cleanedText.slice(inlineMainStartOffset);
  }

  const wordCount = countVietnameseWords(cleanedText);
  if (wordCount === 0) {
    return {
      decision: 'skip',
      reason: 'empty',
      cleanedText: '',
      wordCount: 0,
      title: candidateHeading,
    };
  }

  const partLabel = detectPartDividerLabel(cleanedText, input.tocLabel);
  if (partLabel) {
    return {
      decision: 'part-divider',
      reason: 'part-divider',
      cleanedText,
      wordCount,
      title: partLabel,
      partLabel,
    };
  }

  const nonEmptyLines = cleanedText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const firstCleanedLine = nonEmptyLines[0] || '';
  const resolvedTitle = isChapterHeadingLine(firstCleanedLine)
    ? firstCleanedLine.replace(/\.$/, '')
    : candidateHeading || firstCleanedLine;

  // Nếu tiêu đề/file chứa từ khóa phần phụ nhưng bên trong KHÔNG có mốc Chương 1 cắt được -> bỏ qua.
  if (
    inlineMainStartOffset === 0 &&
    (
      (IGNORED_FILENAME_REGEX.test(fileStem) && !STORY_OR_PROLOGUE_HEADING_REGEX.test(candidateHeading)) ||
      (candidateHeading &&
        (IGNORED_TITLE_OR_HEADING_REGEX.test(candidateHeading) ||
          isFrontMatterSectionHeadingLine(candidateHeading)) &&
        !STORY_OR_PROLOGUE_HEADING_REGEX.test(candidateHeading))
    )
  ) {
    return {
      decision: 'skip',
      reason: IGNORED_FILENAME_REGEX.test(fileStem)
        ? `filename:${fileStem}`
        : `heading:${candidateHeading}`,
      cleanedText: '',
      wordCount: 0,
      title: candidateHeading,
    };
  }

  if (
    inlineMainStartOffset === 0 &&
    (
      IGNORED_TITLE_OR_HEADING_REGEX.test(firstCleanedLine) ||
      isFrontMatterSectionHeadingLine(firstCleanedLine) ||
      nonEmptyLines.slice(0, 4).some((line) => isReaderLetterOrColophonLine(line))
    )
  ) {
    const looksLikePureColophonOrFrontMatter =
      IGNORED_TITLE_OR_HEADING_REGEX.test(firstCleanedLine) ||
      isFrontMatterSectionHeadingLine(firstCleanedLine) ||
      isReaderLetterOrColophonLine(firstCleanedLine) ||
      wordCount < 260 ||
      nonEmptyLines.slice(0, 12).some((line) => isFrontMatterSectionHeadingLine(line));
    if (looksLikePureColophonOrFrontMatter) {
      return {
        decision: 'skip',
        reason: `cleaned-heading:${firstCleanedLine}`,
        cleanedText: '',
        wordCount,
        title: resolvedTitle,
      };
    }
  }

  const linearIsFalse = input.linear === false || input.linear === 'no';
  if (linearIsFalse && wordCount < EPUB_MIN_CHAPTER_WORDS) {
    return {
      decision: 'skip',
      reason: 'non-linear-short',
      cleanedText: '',
      wordCount,
      title: resolvedTitle,
    };
  }

  if (wordCount < EPUB_MIN_CHAPTER_WORDS) {
    if (COPYRIGHT_OR_AD_BODY_REGEX.test(cleanedText) || METADATA_LINE_REGEX.test(firstCleanedLine)) {
      return {
        decision: 'skip',
        reason: 'short-metadata-or-copyright',
        cleanedText: '',
        wordCount,
        title: resolvedTitle,
      };
    }

    const hasChapterHeading =
      STORY_OR_PROLOGUE_HEADING_REGEX.test(firstCleanedLine) ||
      isChapterHeadingLine(firstCleanedLine) ||
      STORY_OR_PROLOGUE_HEADING_REGEX.test(input.tocLabel || '');
    const proseLines = hasChapterHeading ? nonEmptyLines.slice(1) : nonEmptyLines;
    const proseText = proseLines.join(' ');
    const proseWords = countVietnameseWords(proseText);
    const hasSentenceEnding = /[.!?\u2026]["”’»\)\]]?/.test(proseText);

    if (!hasChapterHeading || proseWords < 20 || !hasSentenceEnding) {
      return {
        decision: 'skip',
        reason: `too-short:${wordCount}-words`,
        cleanedText: '',
        wordCount,
        title: resolvedTitle,
      };
    }
  }

  return {
    decision: 'keep',
    reason: 'main-content',
    cleanedText,
    wordCount,
    title: resolvedTitle,
    ...(inlineMainStartOffset > 0 ? { trimmedFrontMatterOffset: inlineMainStartOffset } : {}),
  };
}

/**
 * Quét cửa sổ đầu sách EPUB để tìm spine đầu tiên chứa Chương 1 / Hồi 1 / Chapter 1.
 * Nếu tìm thấy mốc Chương 1 rõ ràng trong vùng đầu sách, mọi tệp đứng trước đó
 * (bìa, bản quyền, thư ngỏ bạn đọc, lời giới thiệu nhiều phần, mở đầu, tiền truyện...) đều được bỏ qua.
 */
export function findEpubFirstMainSpineIndex(
  items: Array<{ spineIndex: number; evaluation: EpubSpineEvaluationResult }>,
): number {
  if (items.length === 0) return -1;
  const scanLimit = Math.min(items.length, Math.min(30, Math.max(10, Math.ceil(items.length * 0.35))));
  for (let i = 0; i < scanLimit; i += 1) {
    const { spineIndex, evaluation } = items[i];
    if (evaluation.decision !== 'keep') continue;
    const headLines = evaluation.cleanedText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);
    if (
      headLines.some((line) => isMainChapterStartLine(line)) ||
      isMainChapterStartLine(evaluation.title || '')
    ) {
      return spineIndex;
    }
  }
  const firstKeep = items.find((entry) => entry.evaluation.decision === 'keep');
  return firstKeep ? firstKeep.spineIndex : -1;
}

function getXmlAttr(tagChunk: string, attrName: string): string {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = tagChunk.match(new RegExp(`\\b${escaped}\\s*=\\s*["']([^"']*)["']`, 'i'));
  return match ? match[1] : '';
}

function stripXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

export function parseOpfXml(opfXml: string, opfPath: string): EpubOpfInfo {
  const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
  const title = titleMatch ? stripXmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')) : '';

  const manifestById = new Map<string, { href: string; mediaType: string; properties: string[] }>();
  let navPath = '';
  let ncxPath = '';

  for (const match of opfXml.matchAll(/<item\b([^>]*?)\/?>/gi)) {
    const attrs = match[1] || '';
    const id = getXmlAttr(attrs, 'id');
    const rawHref = getXmlAttr(attrs, 'href');
    const mediaType = getXmlAttr(attrs, 'media-type');
    const properties = splitTokens(getXmlAttr(attrs, 'properties'));
    if (!id || !rawHref) continue;

    const href = normalizeEpubArchivePath(rawHref, opfPath);
    manifestById.set(id, { href, mediaType, properties });

    if (properties.includes('nav') && !navPath) {
      navPath = href;
    }
    if (mediaType.toLowerCase() === 'application/x-dtbncx+xml' && !ncxPath) {
      ncxPath = href;
    }
  }

  const spineSectionMatch = opfXml.match(/<spine\b([^>]*)>([\s\S]*?)<\/spine>/i);
  if (!ncxPath && spineSectionMatch) {
    const tocId = getXmlAttr(spineSectionMatch[1] || '', 'toc');
    if (tocId && manifestById.has(tocId)) {
      ncxPath = manifestById.get(tocId)!.href;
    }
  }

  const spine: EpubSpineMetaItem[] = [];
  if (spineSectionMatch) {
    let idx = 0;
    for (const match of spineSectionMatch[2].matchAll(/<itemref\b([^>]*?)\/?>/gi)) {
      const attrs = match[1] || '';
      const idref = getXmlAttr(attrs, 'idref');
      if (!idref) continue;
      const manifestItem = manifestById.get(idref);
      if (!manifestItem) continue;
      const linearAttr = getXmlAttr(attrs, 'linear');
      const props = Array.from(new Set([
        ...manifestItem.properties,
        ...splitTokens(getXmlAttr(attrs, 'properties')),
      ]));
      spine.push({
        index: idx,
        idref,
        href: manifestItem.href,
        linear: linearAttr.toLowerCase() !== 'no',
        properties: props,
      });
      idx += 1;
    }
  }

  const guideTypesByHref = new Map<string, string[]>();
  const guideSectionMatch = opfXml.match(/<guide\b[^>]*>([\s\S]*?)<\/guide>/i);
  if (guideSectionMatch) {
    for (const match of guideSectionMatch[1].matchAll(/<reference\b([^>]*?)\/?>/gi)) {
      const attrs = match[1] || '';
      const type = getXmlAttr(attrs, 'type').toLowerCase().trim();
      const rawHref = getXmlAttr(attrs, 'href');
      if (!type || !rawHref) continue;
      const href = normalizeEpubArchivePath(rawHref, opfPath);
      const list = guideTypesByHref.get(href) || [];
      if (!list.includes(type)) list.push(type);
      guideTypesByHref.set(href, list);
    }
  }

  return {
    title,
    navPath,
    ncxPath,
    spine,
    guideTypesByHref,
  };
}

export function parseNavXhtmlMetadata(
  navXhtml: string,
  navPath: string,
): {
  tocLabelsByHref: Map<string, string>;
  landmarksByHref: Map<string, string[]>;
} {
  const tocLabelsByHref = new Map<string, string>();
  const landmarksByHref = new Map<string, string[]>();

  for (const navMatch of navXhtml.matchAll(/<nav\b([^>]*)>([\s\S]*?)<\/nav>/gi)) {
    const attrs = navMatch[1] || '';
    const body = navMatch[2] || '';
    const navType = `${getXmlAttr(attrs, 'epub:type')} ${getXmlAttr(attrs, 'role')}`.toLowerCase();

    for (const linkMatch of body.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const linkAttrs = linkMatch[1] || '';
      const rawHref = getXmlAttr(linkAttrs, 'href');
      if (!rawHref) continue;
      const href = normalizeEpubArchivePath(rawHref, navPath);
      const label = stripXmlEntities(linkMatch[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' '));
      const linkType = getXmlAttr(linkAttrs, 'epub:type').toLowerCase().trim();

      if (navType.includes('landmarks') && linkType) {
        const list = landmarksByHref.get(href) || [];
        for (const token of splitTokens(linkType)) {
          if (!list.includes(token)) list.push(token);
        }
        landmarksByHref.set(href, list);
      } else if (label && !tocLabelsByHref.has(href)) {
        tocLabelsByHref.set(href, label);
      }
    }
  }

  return { tocLabelsByHref, landmarksByHref };
}

export function parseNcxMetadata(ncxXml: string, ncxPath: string): Map<string, string> {
  const tocLabelsByHref = new Map<string, string>();
  for (const pointMatch of ncxXml.matchAll(/<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi)) {
    const block = pointMatch[1] || '';
    const labelMatch = block.match(/<navLabel\b[^>]*>\s*<text\b[^>]*>([\s\S]*?)<\/text>/i);
    const contentMatch = block.match(/<content\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*\/?>/i);
    if (!contentMatch) continue;
    const href = normalizeEpubArchivePath(contentMatch[1], ncxPath);
    const label = labelMatch ? stripXmlEntities(labelMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ')) : '';
    if (href && label && !tocLabelsByHref.has(href)) {
      tocLabelsByHref.set(href, label);
    }
  }
  return tocLabelsByHref;
}

function readZipEntryCaseInsensitive(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
  const normalized = normalizeEpubArchivePath(targetPath);
  const direct = zip.file(normalized);
  if (direct) return direct;
  const lower = normalized.toLowerCase();
  const foundKey = Object.keys(zip.files).find((name) => name.toLowerCase() === lower);
  return foundKey ? zip.files[foundKey] : null;
}

export async function extractEpubFromBuffer(
  source: ArrayBuffer,
  options?: { domParser?: DOMParser },
): Promise<EpubExtractionResult> {
  const zip = await JSZip.loadAsync(source);
  const containerEntry = readZipEntryCaseInsensitive(zip, 'META-INF/container.xml');
  if (!containerEntry) {
    throw new Error('EPUB thiếu tệp META-INF/container.xml.');
  }
  const containerXml = await containerEntry.async('string');
  const rootfileMatch = containerXml.match(/<rootfile\b[^>]*\bfull-path\s*=\s*["']([^"']+)["'][^>]*\/?>/i);
  if (!rootfileMatch) {
    throw new Error('Không tìm thấy rootfile OPF trong EPUB.');
  }
  const opfPath = normalizeEpubArchivePath(rootfileMatch[1]);
  const opfEntry = readZipEntryCaseInsensitive(zip, opfPath);
  if (!opfEntry) {
    throw new Error(`Không tìm thấy tệp OPF: ${opfPath}`);
  }
  const opfXml = await opfEntry.async('string');
  const opfInfo = parseOpfXml(opfXml, opfPath);

  const tocLabelsByHref = new Map<string, string>();
  const landmarksByHref = new Map<string, string[]>();

  if (opfInfo.navPath) {
    const navEntry = readZipEntryCaseInsensitive(zip, opfInfo.navPath);
    if (navEntry) {
      const navHtml = await navEntry.async('string');
      const parsedNav = parseNavXhtmlMetadata(navHtml, opfInfo.navPath);
      for (const [href, label] of parsedNav.tocLabelsByHref) {
        tocLabelsByHref.set(href, label);
      }
      for (const [href, types] of parsedNav.landmarksByHref) {
        landmarksByHref.set(href, types);
      }
    }
  }

  if (opfInfo.ncxPath) {
    const ncxEntry = readZipEntryCaseInsensitive(zip, opfInfo.ncxPath);
    if (ncxEntry) {
      const ncxXml = await ncxEntry.async('string');
      const parsedNcx = parseNcxMetadata(ncxXml, opfInfo.ncxPath);
      for (const [href, label] of parsedNcx) {
        if (!tocLabelsByHref.has(href)) tocLabelsByHref.set(href, label);
      }
    }
  }

  const domParser = options?.domParser ?? (typeof DOMParser !== 'undefined' ? new DOMParser() : undefined);
  const rawEvaluated: Array<{ item: EpubSpineMetaItem; evaluation: EpubSpineEvaluationResult }> = [];
  const skippedSpineItems: Array<{ spineIndex: number; href: string; reason: string }> = [];

  for (const item of opfInfo.spine) {
    const entry = readZipEntryCaseInsensitive(zip, item.href);
    if (!entry) {
      skippedSpineItems.push({ spineIndex: item.index, href: item.href, reason: 'missing-file' });
      continue;
    }

    const html = await entry.async('string');
    let parsedDoc: Document | null = null;
    if (domParser) {
      try {
        parsedDoc = domParser.parseFromString(html, 'text/html');
      } catch {
        parsedDoc = null;
      }
    }

    const evaluation = classifyEpubSpineItem({
      spineIndex: item.index,
      href: item.href,
      linear: item.linear,
      properties: item.properties,
      guideTypes: opfInfo.guideTypesByHref.get(item.href),
      landmarkTypes: landmarksByHref.get(item.href),
      tocLabel: tocLabelsByHref.get(item.href),
      navPath: opfInfo.navPath,
      ncxPath: opfInfo.ncxPath,
      doc: parsedDoc,
      html,
    });
    rawEvaluated.push({ item, evaluation });
  }

  const anchorMainSpineIndex = findEpubFirstMainSpineIndex(
    rawEvaluated.map(({ item, evaluation }) => ({ spineIndex: item.index, evaluation })),
  );

  const chapters: ExtractedEpubChapter[] = [];
  let pendingPartLabel: string | null = null;
  let firstMainSpineIndex = -1;

  for (const { item, evaluation } of rawEvaluated) {
    if (evaluation.decision === 'part-divider') {
      pendingPartLabel = evaluation.partLabel || evaluation.title || pendingPartLabel;
      skippedSpineItems.push({ spineIndex: item.index, href: item.href, reason: 'part-divider-merged' });
      continue;
    }

    if (anchorMainSpineIndex >= 0 && item.index < anchorMainSpineIndex) {
      skippedSpineItems.push({
        spineIndex: item.index,
        href: item.href,
        reason: evaluation.decision === 'skip' ? evaluation.reason : 'before-main-chapter-1',
      });
      continue;
    }

    if (evaluation.decision === 'skip') {
      skippedSpineItems.push({ spineIndex: item.index, href: item.href, reason: evaluation.reason });
      continue;
    }

    if (firstMainSpineIndex < 0) {
      firstMainSpineIndex = item.index;
    }

    const mergedText = pendingPartLabel
      ? mergePartLabelIntoChapterText(pendingPartLabel, evaluation.cleanedText)
      : evaluation.cleanedText;
    const chapterPartLabel = pendingPartLabel || undefined;
    pendingPartLabel = null;

    chapters.push({
      chapterIndex: chapters.length,
      spineIndex: item.index,
      href: item.href,
      locator: item.href,
      title: evaluation.title || `Chương ${chapters.length + 1}`,
      ...(chapterPartLabel ? { partLabel: chapterPartLabel } : {}),
      text: mergedText,
      wordCount: countVietnameseWords(mergedText),
    });
  }

  return {
    title: opfInfo.title,
    firstMainSpineIndex,
    skippedSpineItems,
    chapters,
  };
}

export const EpubContentExtractor = {
  extractEpubFromBuffer,
  classifyEpubSpineItem,
  findEpubFirstMainSpineIndex,
  cleanEpubChapterDom,
  mergePartLabelIntoChapterText,
  parseOpfXml,
  parseNavXhtmlMetadata,
  parseNcxMetadata,
  normalizeEpubArchivePath,
  countVietnameseWords,
  EPUB_MIN_CHAPTER_WORDS,
  IGNORED_EPUB_SPINE_TYPES,
};
