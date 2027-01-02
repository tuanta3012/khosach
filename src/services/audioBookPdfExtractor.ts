import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { AudioBookEpubChapterMetadata } from './audioBookEpubProcessor';
import {
  READER_CHUNK_TARGET_WORDS,
  chunkReaderText,
  type ChapterChunkSourceSpan,
  type ChapterReaderTextChunk,
} from './readerTextChunker';
import {
  cleanPdfPagesWithMap,
  hasSpeakableCharacters,
  isPdfMetadataOrCopyrightPage,
  isPdfTocPage,
  selectPdfBodyPages,
} from './textSanitizer';
import {
  defaultAudioBookStorage,
  type AudioBookStorageBackend,
} from './audioBookStorage';
import {
  cropRenderedImageToBands,
  renderPdfPageBandsForVision,
  renderPdfPageForVision,
  type PdfVisionImageBand,
} from './pdfDigitalService';
import {
  getEffectiveGeminiKeys,
  ocrScannedPdfPageWithCoordinator,
} from './geminiService';
import type { GeminiRequestPriority } from './readerTtsCoordinator';
import {
  computePdfChunkEstimateFromPageStats,
  isRecitationBlockedError,
  mergeOverlappingOcrBands,
  runPdfOcrWithRecitationFallback,
  splitTrailingPartialParagraph,
  type PdfAudioBookChunkEstimate,
  type PdfOcrBandMemoEntry,
  type PdfOcrFallbackResult,
  type PdfPageEstimateSample,
  type TrailingParagraphCarry,
} from './pdfOcrHelpers';
import {
  hydrateCopyrightPolicyState,
  planCopyrightAttempt,
  recordCopyrightOriginalSuccess,
  recordCopyrightRecitationBlocked,
  recordCopyrightRewriteSuccess,
  seedLegacyOcrFlagsIntoPolicy,
  updateCopyrightPolicyState,
} from './copyrightPolicy';
import { readLocalPdfOcrCache } from './pdfOcrLocalCache';
import { log } from '../utils/logger';
import { getPdfjsDocumentAssetOptions } from '../utils/pdfjsConfig';

export {
  computePdfChunkEstimateFromPageStats,
  isRecitationBlockedError,
  mergeOverlappingOcrBands,
  type PdfAudioBookChunkEstimate,
  type PdfOcrBandMemoEntry,
  type PdfOcrFallbackResult,
  type PdfPageEstimateSample,
};

if (typeof window !== 'undefined' && pdfjsLib.GlobalWorkerOptions) {
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      pdfWorkerUrl,
      window.location.href,
    ).toString();
  } catch {
    // fallback or SSR / test environment
  }
}

export const PDF_OCR_CACHE_FILE = 'pdf_ocr_cache.json';

export interface PdfOcrCacheRecord {
  version: 1;
  totalPages: number;
  fingerprint?: string;
  preferBandsFirst?: boolean;
  preferParaphraseFirst?: boolean;
  updatedAt: number;
  pages: Record<string, { text: string; updatedAt: number }>;
}

/**
 * Computes a fast O(1) FNV-1a fingerprint from buffer size plus head/mid/tail 4KB samples
 * so OCR cache invalidates if a different PDF with the same page count replaces the file.
 */
export function computePdfBufferFingerprint(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const len = bytes.byteLength;
  const sampleSize = 4096;
  let hash = 0x811c9dc5;
  const mix = (value: number) => {
    hash ^= value & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  // Mix byteLength
  mix(len);
  mix(len >>> 8);
  mix(len >>> 16);
  mix(len >>> 24);
  const sampleRange = (start: number, end: number) => {
    const safeStart = Math.max(0, start);
    const safeEnd = Math.min(len, end);
    const step = Math.max(1, Math.floor((safeEnd - safeStart) / 256));
    for (let i = safeStart; i < safeEnd; i += step) {
      mix(bytes[i]);
    }
  };
  if (len <= sampleSize * 3) {
    sampleRange(0, len);
  } else {
    sampleRange(0, sampleSize);
    const mid = Math.floor(len / 2);
    sampleRange(mid - sampleSize / 2, mid + sampleSize / 2);
    sampleRange(len - sampleSize, len);
  }
  return `${len.toString(36)}-${hash.toString(16)}`;
}

export interface PdfAudioBookExtractProgress {
  stage: 'analyzing' | 'ocr' | 'cleaning';
  currentPage: number;
  totalPages: number;
  ocrPagesCompleted: number;
  ocrPagesTotal: number;
  message: string;
}

export interface ExtractedPdfAudioBookContent {
  title?: string;
  detectedLanguageSample: string;
  chapterMetadata: AudioBookEpubChapterMetadata[];
  chapterChunks: ChapterReaderTextChunk[];
  skippedPages: number[];
  ocrUsed: boolean;
  ocrPagesCount: number;
  totalPages: number;
}

export interface PdfPageTextSourceLike {
  getTextContent: () => Promise<{ items: unknown[] }>;
  getOperatorList?: () => Promise<{ fnArray: number[] }>;
}

const VISUAL_PAINT_OPS = new Set<number>(
  [
    pdfjsLib.OPS?.paintImageXObject,
    pdfjsLib.OPS?.paintInlineImageXObject,
    pdfjsLib.OPS?.paintImageMaskXObject,
    pdfjsLib.OPS?.paintFormXObjectBegin,
    pdfjsLib.OPS?.stroke,
    pdfjsLib.OPS?.fill,
    pdfjsLib.OPS?.eoFill,
    pdfjsLib.OPS?.fillStroke,
  ].filter((op): op is number => typeof op === 'number'),
);

const RASTER_IMAGE_OPS = new Set<number>(
  [
    pdfjsLib.OPS?.paintImageXObject,
    pdfjsLib.OPS?.paintInlineImageXObject,
    pdfjsLib.OPS?.paintImageMaskXObject,
  ].filter((op): op is number => typeof op === 'number'),
);

const SCAN_WATERMARK_PATTERN = /z-?lib(?:rary)?|b-?ok|1lib|singlelogin|downloaded\s+from|tải\s+từ|ebook\s+miễn\s+phí|camscanner|scanned\s+(?:by|with)/i;

interface RawPdfTextRun {
  str: string;
  hasEOL: boolean;
  x: number | null;
  y: number | null;
  width: number;
  height: number;
  rotated: boolean;
}

function joinPdfTextRuns(runs: RawPdfTextRun[]): string {
  let lines = '';
  let lastY: number | null = null;
  let lastEndX: number | null = null;
  let lastHeight = 12;
  let prevEndedWithEOL = false;

  for (const run of runs) {
    if (lines.length > 0) {
      const dy = run.y !== null && lastY !== null ? Math.abs(run.y - lastY) : 0;
      const lineBreakByY = run.y !== null && lastY !== null && dy > Math.max(3, lastHeight * 0.45);
      if (prevEndedWithEOL || lineBreakByY) {
        if (run.y !== null && lastY !== null && dy > Math.max(lastHeight, run.height) * 1.65) {
          lines += '\n\n';
        } else if (!lines.endsWith('\n')) {
          lines += '\n';
        }
      } else if (
        run.str.length > 0 &&
        !/^\s/.test(run.str) &&
        !/\s$/.test(lines) &&
        run.x !== null &&
        lastEndX !== null &&
        run.x - lastEndX > Math.max(1.5, lastHeight * 0.16)
      ) {
        lines += ' ';
      }
    }

    lines += run.str;
    if (run.y !== null) lastY = run.y;
    lastEndX = run.x !== null ? run.x + run.width : null;
    lastHeight = run.height;
    prevEndedWithEOL = run.hasEOL;
  }

  return lines
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
}

function reorderTwoColumnRunsIfNeeded(runs: RawPdfTextRun[]): RawPdfTextRun[] {
  const positioned = runs.filter((r) => r.x !== null && r.y !== null && r.str.trim().length > 0);
  if (positioned.length < 18) return runs;

  let minX = Infinity;
  let maxX = -Infinity;
  for (const r of positioned) {
    const startX = r.x as number;
    const endX = startX + r.width;
    if (startX < minX) minX = startX;
    if (endX > maxX) maxX = endX;
  }
  const spanX = maxX - minX;
  if (spanX < 280) return runs;

  // Group into lines and check whether there is a clear center gutter separating two columns
  const midX = minX + spanX * 0.5;
  const gutterHalf = spanX * 0.03;
  let leftOnly = 0;
  let rightOnly = 0;
  let crossingCenter = 0;
  let leftMinY = Infinity;
  let leftMaxY = -Infinity;
  let rightMinY = Infinity;
  let rightMaxY = -Infinity;

  for (const r of positioned) {
    const sx = r.x as number;
    const ex = sx + r.width;
    const y = r.y as number;
    if (ex < midX - gutterHalf) {
      leftOnly += 1;
      if (y < leftMinY) leftMinY = y;
      if (y > leftMaxY) leftMaxY = y;
    } else if (sx > midX + gutterHalf) {
      rightOnly += 1;
      if (y < rightMinY) rightMinY = y;
      if (y > rightMaxY) rightMaxY = y;
    } else if (r.width > spanX * 0.08) {
      crossingCenter += 1;
    }
  }

  const totalSide = leftOnly + rightOnly;
  const minSide = Math.min(leftOnly, rightOnly);
  const yOverlap = Math.min(leftMaxY, rightMaxY) - Math.max(leftMinY, rightMinY);
  const isTwoColumn =
    minSide >= 6 &&
    totalSide >= positioned.length * 0.72 &&
    crossingCenter <= Math.max(3, Math.floor(positioned.length * 0.08)) &&
    yOverlap > 120;

  if (!isTwoColumn) return runs;

  const headerRuns: RawPdfTextRun[] = [];
  const leftRuns: RawPdfTextRun[] = [];
  const rightRuns: RawPdfTextRun[] = [];
  const footerRuns: RawPdfTextRun[] = [];
  const topThreshold = Math.max(leftMaxY, rightMaxY) - 18;
  const bottomThreshold = Math.min(leftMinY, rightMinY) + 18;

  for (const r of positioned) {
    const sx = r.x as number;
    const ex = sx + r.width;
    const y = r.y as number;
    const spansCenter = sx <= midX && ex >= midX && r.width > spanX * 0.08;
    if (spansCenter && y >= topThreshold) {
      headerRuns.push(r);
    } else if (spansCenter && y <= bottomThreshold) {
      footerRuns.push(r);
    } else if ((sx + ex) * 0.5 < midX) {
      leftRuns.push(r);
    } else {
      rightRuns.push(r);
    }
  }

  const sortTopToBottom = (a: RawPdfTextRun, b: RawPdfTextRun) => {
    const ay = a.y as number;
    const by = b.y as number;
    if (Math.abs(ay - by) > Math.max(3, Math.min(a.height, b.height) * 0.45)) {
      return by - ay; // PDF Y increases upwards
    }
    return (a.x as number) - (b.x as number);
  };

  headerRuns.sort(sortTopToBottom);
  leftRuns.sort(sortTopToBottom);
  rightRuns.sort(sortTopToBottom);
  footerRuns.sort(sortTopToBottom);

  return [...headerRuns, ...leftRuns, ...rightRuns, ...footerRuns];
}

export async function extractRawTextFromPdfPage(page: PdfPageTextSourceLike): Promise<string> {
  const textContent = await page.getTextContent();
  const runs: RawPdfTextRun[] = [];
  let hasHorizontalText = false;

  for (const rawItem of textContent.items) {
    if (!rawItem || typeof rawItem !== 'object' || !('str' in rawItem)) continue;
    const item = rawItem as {
      str: string;
      hasEOL?: boolean;
      transform?: number[];
      width?: number;
      height?: number;
    };
    const str = item.str ?? '';
    const transform = Array.isArray(item.transform) ? item.transform : null;
    const x = transform ? Number(transform[4] ?? 0) : null;
    const y = transform ? Number(transform[5] ?? 0) : null;
    const a = transform ? Number(transform[0] ?? 1) : 1;
    const b = transform ? Number(transform[1] ?? 0) : 0;
    const height = Math.max(
      8,
      Math.abs(item.height || (transform ? Math.hypot(a, b) : 12) || 12),
    );
    const rotated = transform ? Math.abs(b) > Math.abs(a) * 0.85 : false;
    if (!rotated && str.trim().length > 0) {
      hasHorizontalText = true;
    }

    runs.push({
      str,
      hasEOL: Boolean(item.hasEOL),
      x,
      y,
      width: Math.max(0, Number(item.width ?? 0)),
      height,
      rotated,
    });
  }

  // Drop vertical rotated watermark stamps when normal horizontal body text exists
  const filteredRuns = hasHorizontalText ? runs.filter((r) => !r.rotated) : runs;
  const orderedRuns = reorderTwoColumnRunsIfNeeded(filteredRuns);
  return joinPdfTextRuns(orderedRuns);
}

export function isGarbledPdfDigitalText(text: string): boolean {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  const nonWs = trimmed.replace(/\s+/g, '');
  if (!nonWs) return false;

  const replacementAndPua = (nonWs.match(/[\uFFFD\uE000-\uF8FF]/g) || []).length;
  if (replacementAndPua >= 5 || replacementAndPua / nonWs.length > 0.12) {
    return true;
  }

  const lettersAndDigits = (nonWs.match(/[\p{L}\p{N}]/gu) || []).length;
  if (nonWs.length >= 40 && lettersAndDigits / nonWs.length < 0.45) {
    return true;
  }

  return false;
}

export async function detectPdfPageNeedsOcr(
  page: PdfPageTextSourceLike,
  rawDigitalText: string,
): Promise<{ needsOcr: boolean; hasRenderableContent: boolean }> {
  const speakable = rawDigitalText.replace(/[^\p{L}\p{N}]/gu, '');
  const garbled = isGarbledPdfDigitalText(rawDigitalText);
  if (speakable.length >= 260 && !garbled) {
    return { needsOcr: false, hasRenderableContent: true };
  }

  let hasVisualOps = false;
  let hasRasterImage = false;
  if (typeof page.getOperatorList === 'function') {
    try {
      const opList = await page.getOperatorList();
      const fnArray = Array.isArray(opList?.fnArray) ? opList.fnArray : [];
      hasRasterImage = fnArray.some((op) => RASTER_IMAGE_OPS.has(op));
      hasVisualOps = hasRasterImage || fnArray.some((op) => VISUAL_PAINT_OPS.has(op)) || fnArray.length >= 12;
    } catch {
      hasVisualOps = true;
    }
  } else {
    hasVisualOps = true;
  }

  // Catch scanned pages that only have a tiny header/footer/Z-Library watermark stamped as text
  if (speakable.length >= 60 && !garbled) {
    const looksLikeWatermarkOnly =
      hasRasterImage &&
      speakable.length < 220 &&
      SCAN_WATERMARK_PATTERN.test(rawDigitalText);
    if (!looksLikeWatermarkOnly) {
      return { needsOcr: false, hasRenderableContent: true };
    }
    return { needsOcr: true, hasRenderableContent: true };
  }

  if (!hasVisualOps && speakable.length === 0 && !garbled) {
    return { needsOcr: false, hasRenderableContent: false };
  }

  // Pages with tiny legitimate digital text (e.g., short dedication/heading without bitmap images) don't need OCR
  if (speakable.length > 0 && !garbled && !hasVisualOps) {
    return { needsOcr: false, hasRenderableContent: true };
  }

  return { needsOcr: hasVisualOps || garbled, hasRenderableContent: true };
}

export async function buildPdfChapterTitleLookup(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
): Promise<Map<number, string>> {
  const pageTitleMap = new Map<number, string>();
  try {
    const outline = await pdfDoc.getOutline();
    if (!outline || !outline.length) return pageTitleMap;

    const visit = async (items: NonNullable<typeof outline>): Promise<void> => {
      for (const item of items) {
        if (item.dest && item.title?.trim()) {
          try {
            const destination = typeof item.dest === 'string'
              ? await pdfDoc.getDestination(item.dest)
              : item.dest;
            const pageRef = destination?.[0];
            if (pageRef !== undefined && pageRef !== null) {
              const pageIdx = typeof pageRef === 'number'
                ? pageRef
                : await pdfDoc.getPageIndex(pageRef);
              const pageNumber = pageIdx + 1;
              if (pageNumber >= 1 && !pageTitleMap.has(pageNumber)) {
                pageTitleMap.set(pageNumber, item.title.trim());
              }
            }
          } catch {
            // Skip invalid outline entry
          }
        }
        if (item.items?.length) {
          await visit(item.items);
        }
      }
    };
    await visit(outline);
  } catch {
    // PDF may have no outline or unreadable outline
  }
  return pageTitleMap;
}

export async function readPdfOcrCache(
  storage: AudioBookStorageBackend,
  folderUri: string | undefined,
  bookDir: string | undefined,
  totalPages: number,
  fingerprint?: string,
): Promise<PdfOcrCacheRecord> {
  const empty: PdfOcrCacheRecord = {
    version: 1,
    totalPages,
    ...(fingerprint ? { fingerprint } : {}),
    updatedAt: Date.now(),
    pages: {},
  };
  if (!bookDir) return empty;
  try {
    const raw = await storage.readTextFile(folderUri, bookDir, PDF_OCR_CACHE_FILE);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<PdfOcrCacheRecord>;
    if (
      !parsed ||
      parsed.version !== 1 ||
      parsed.totalPages !== totalPages ||
      !parsed.pages ||
      typeof parsed.pages !== 'object'
    ) {
      return empty;
    }
    if (fingerprint && parsed.fingerprint && parsed.fingerprint !== fingerprint) {
      return empty;
    }
    return {
      version: 1,
      totalPages,
      ...(fingerprint ? { fingerprint } : parsed.fingerprint ? { fingerprint: parsed.fingerprint } : {}),
      ...(parsed.preferBandsFirst ? { preferBandsFirst: true } : {}),
      ...(parsed.preferParaphraseFirst ? { preferParaphraseFirst: true } : {}),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      pages: { ...parsed.pages },
    };
  } catch {
    return empty;
  }
}

export async function writePdfOcrCache(
  storage: AudioBookStorageBackend,
  folderUri: string | undefined,
  bookDir: string | undefined,
  cache: PdfOcrCacheRecord,
): Promise<void> {
  if (!bookDir) return;
  try {
    await storage.writeTextFile(folderUri, bookDir, PDF_OCR_CACHE_FILE, JSON.stringify(cache));
  } catch (error) {
    log.warn('[AudioBook PDF] Không thể lưu cache OCR PDF:', error);
  }
}

export async function ocrScannedPdfPageWithFallback(params: {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  totalPages: number;
  abortSignal?: AbortSignal;
  priority?: GeminiRequestPriority;
  preferBandsFirst?: boolean;
  preferParaphraseFirst?: boolean;
  preferDirectParaphrase?: boolean;
  bandResultCache?: Map<string, PdfOcrBandMemoEntry>;
  onFullPageRecitationBlocked?: () => void;
  onParaphraseRequired?: () => void;
  onStatus?: (message: string) => void;
  renderedFull?: { base64: string; mimeType: 'image/jpeg' | 'image/png' };
  renderFullFn?: (
    pdfDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number,
  ) => Promise<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }>;
  renderBandsFn?: (
    pdfDoc: pdfjsLib.PDFDocumentProxy,
    pageNumber: number,
    bands: PdfVisionImageBand[],
  ) => Promise<Array<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }>>;
  ocrPageFn?: typeof ocrScannedPdfPageWithCoordinator;
}): Promise<PdfOcrFallbackResult> {
  const renderFull = params.renderFullFn || renderPdfPageForVision;
  const customRenderBands = params.renderBandsFn;
  const ocrPage = params.ocrPageFn || ocrScannedPdfPageWithCoordinator;

  return runPdfOcrWithRecitationFallback({
    pageNumber: params.pageNumber,
    totalPages: params.totalPages,
    abortSignal: params.abortSignal,
    priority: params.priority,
    preferBandsFirst: params.preferBandsFirst,
    preferParaphraseFirst: params.preferParaphraseFirst,
    preferDirectParaphrase: params.preferDirectParaphrase,
    bandResultCache: params.bandResultCache,
    onFullPageRecitationBlocked: params.onFullPageRecitationBlocked,
    onParaphraseRequired: params.onParaphraseRequired,
    onStatus: params.onStatus,
    renderedFull: params.renderedFull,
    renderFullFn: () => renderFull(params.pdfDoc, params.pageNumber),
    renderBandsFn: async (bands, fullImage) => {
      if (customRenderBands) {
        return customRenderBands(params.pdfDoc, params.pageNumber, bands);
      }
      if (fullImage) {
        const cropped = await cropRenderedImageToBands(fullImage, bands);
        if (cropped && cropped.length === bands.length) {
          return cropped;
        }
      }
      return renderPdfPageBandsForVision(params.pdfDoc, params.pageNumber, bands);
    },
    ocrPageFn: (callParams) => ocrPage(callParams),
    onRenderComplete: ({ phase, durationMs, totalBytes }) => {
      log.tts('pdf.ocr.page.render', {
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
        phase,
        durationMs,
        payloadKB: Math.round(totalBytes / 1024),
      });
    },
    onSplitTriggered: () => {
      log.tts('pdf.ocr.recitation.split', {
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
        priority: params.priority ?? 'background',
      });
    },
    onRecovered: ({ usedFallback, hadBlockedSubBand, outputChars, durationMs }) => {
      log.tts('pdf.ocr.recitation.recovered', {
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
        usedFallback,
        hadBlockedSubBand,
        outputChars,
        durationMs,
      });
    },
    onSkipped: () => {
      log.tts('pdf.ocr.recitation.skipped', {
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
      });
      log.warn('[AudioBook PDF] Trang bị chặn trích dẫn (RECITATION) sau khi tách đôi & diễn đạt lại, tạm bỏ qua:', {
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
      });
    },
  });
}

export function buildPdfChapterStructureFromSanitizedText(
  sanitizedText: string,
  pageMap: Array<number | null>,
  outlineTitles: Map<number, string>,
): {
  chapterMetadata: AudioBookEpubChapterMetadata[];
  chapterChunks: ChapterReaderTextChunk[];
} {
  if (!sanitizedText.trim() || !hasSpeakableCharacters(sanitizedText)) {
    return { chapterMetadata: [], chapterChunks: [] };
  }

  interface PageTextRange {
    pageNumber: number;
    chapterIndex: number;
    chapterTitle: string;
    start: number;
    end: number;
  }

  const resolvedPageMap: number[] = new Array(sanitizedText.length);
  let lastValidPage = pageMap.find((p): p is number => typeof p === 'number' && p >= 1) ?? 1;
  for (let i = 0; i < sanitizedText.length; i += 1) {
    const p = pageMap[i];
    if (typeof p === 'number' && p >= 1) {
      lastValidPage = p;
    }
    resolvedPageMap[i] = lastValidPage;
  }

  const orderedPages: number[] = [];
  const seenPages = new Set<number>();
  const pageCharLengths = new Map<number, number>();
  const rawRanges: Array<{ pageNumber: number; start: number; end: number }> = [];

  let runPage = resolvedPageMap[0];
  let runStart = 0;
  for (let i = 0; i <= sanitizedText.length; i += 1) {
    const nextPage = i < sanitizedText.length ? resolvedPageMap[i] : -1;
    if (nextPage !== runPage) {
      const len = i - runStart;
      if (len > 0) {
        if (!seenPages.has(runPage)) {
          seenPages.add(runPage);
          orderedPages.push(runPage);
        }
        pageCharLengths.set(runPage, (pageCharLengths.get(runPage) || 0) + len);
        rawRanges.push({ pageNumber: runPage, start: runStart, end: i });
      }
      runPage = nextPage;
      runStart = i;
    }
  }

  let latestOutlineTitle = '';
  const chapterIndexByPage = new Map<number, number>();
  const chapterTitleByPage = new Map<number, string>();
  const chapterMetadata: AudioBookEpubChapterMetadata[] = orderedPages.map((pageNumber, idx) => {
    const outline = outlineTitles.get(pageNumber);
    if (outline) latestOutlineTitle = outline;
    const chapterTitle = outline || (latestOutlineTitle ? `${latestOutlineTitle} · Trang ${pageNumber}` : `Trang ${pageNumber}`);
    chapterIndexByPage.set(pageNumber, idx);
    chapterTitleByPage.set(pageNumber, chapterTitle);
    return {
      chapterIndex: idx,
      spineIndex: pageNumber,
      title: chapterTitle,
      href: String(pageNumber),
      locator: String(pageNumber),
      textLength: pageCharLengths.get(pageNumber) || 1,
    };
  });

  // Track cumulative char start inside each page when constructing sourceSpans
  const pageRanges: PageTextRange[] = rawRanges.map((range) => ({
    pageNumber: range.pageNumber,
    chapterIndex: chapterIndexByPage.get(range.pageNumber) ?? 0,
    chapterTitle: chapterTitleByPage.get(range.pageNumber) ?? `Trang ${range.pageNumber}`,
    start: range.start,
    end: range.end,
  }));

  const rawChunks = chunkReaderText(sanitizedText);
  const chunkCountsPerChapter = new Map<number, number>();
  const consumedBeforeCursorByPage = new Map<number, number>();
  let rangeCursor = 0;

  const chapterChunks: ChapterReaderTextChunk[] = rawChunks.map((chunk) => {
    while (rangeCursor < pageRanges.length && pageRanges[rangeCursor].end <= chunk.startOffset) {
      const doneRange = pageRanges[rangeCursor];
      consumedBeforeCursorByPage.set(
        doneRange.pageNumber,
        (consumedBeforeCursorByPage.get(doneRange.pageNumber) || 0) + (doneRange.end - doneRange.start),
      );
      rangeCursor += 1;
    }

    const sourceSpans: ChapterChunkSourceSpan[] = [];
    const localOffsetsWithinPage = new Map<number, number>();

    for (let idx = rangeCursor; idx < pageRanges.length; idx += 1) {
      const r = pageRanges[idx];
      if (r.start >= chunk.endOffset) break;
      const overlapStart = Math.max(chunk.startOffset, r.start);
      const overlapEnd = Math.min(chunk.endOffset, r.end);
      if (overlapStart >= overlapEnd) continue;

      const pageTotalLen = Math.max(1, pageCharLengths.get(r.pageNumber) || 1);
      const baseOffset = localOffsetsWithinPage.get(r.pageNumber) ?? (
        (consumedBeforeCursorByPage.get(r.pageNumber) || 0) + Math.max(0, overlapStart - r.start)
      );
      const spanCharLen = overlapEnd - overlapStart;
      const sourceStart = Math.min(pageTotalLen, baseOffset);
      const sourceEnd = Math.min(pageTotalLen, sourceStart + spanCharLen);
      localOffsetsWithinPage.set(r.pageNumber, sourceEnd);

      sourceSpans.push({
        chapterIndex: r.chapterIndex,
        spineIndex: r.pageNumber,
        chapterTitle: r.chapterTitle,
        sourceStart,
        sourceEnd,
        chunkStart: overlapStart - chunk.startOffset,
        chunkEnd: overlapEnd - chunk.startOffset,
        chapterTextLength: pageTotalLen,
      });
    }

    const firstSpan = sourceSpans[0] || {
      chapterIndex: 0,
      spineIndex: orderedPages[0] ?? 1,
      chapterTitle: chapterTitleByPage.get(orderedPages[0] ?? 1),
      sourceStart: 0,
      sourceEnd: chunk.text.length,
      chunkStart: 0,
      chunkEnd: chunk.text.length,
      chapterTextLength: chunk.text.length,
    };
    const chunkIndexInChapter = chunkCountsPerChapter.get(firstSpan.chapterIndex) ?? 0;
    chunkCountsPerChapter.set(firstSpan.chapterIndex, chunkIndexInChapter + 1);

    return {
      ...chunk,
      chapterIndex: firstSpan.chapterIndex,
      spineIndex: firstSpan.spineIndex,
      ...(firstSpan.chapterTitle ? { chapterTitle: firstSpan.chapterTitle } : {}),
      chunkIndexInChapter,
      isChapterEnd: false,
      sourceSpans: sourceSpans.length > 0 ? sourceSpans : [firstSpan],
    };
  });

  for (let i = 0; i < chapterChunks.length; i += 1) {
    const current = chapterChunks[i];
    const next = chapterChunks[i + 1];
    const lastSpan = current.sourceSpans[current.sourceSpans.length - 1];
    const nextFirstSpan = next?.sourceSpans[0];
    current.isChapterEnd = Boolean(
      next &&
      lastSpan &&
      nextFirstSpan &&
      lastSpan.chapterIndex !== nextFirstSpan.chapterIndex,
    );
  }

  return { chapterMetadata, chapterChunks };
}

export async function extractPdfPagesForAudioBook(
  pdfBuffer: ArrayBuffer,
  params: {
    folderUri?: string;
    bookDir?: string;
    bookId?: string;
    storage?: AudioBookStorageBackend;
    signal?: AbortSignal;
    onProgress?: (progress: PdfAudioBookExtractProgress) => void;
    renderPageForOcr?: (
      pdfDoc: pdfjsLib.PDFDocumentProxy,
      pageNumber: number,
    ) => Promise<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }>;
    renderBandsForOcr?: (
      pdfDoc: pdfjsLib.PDFDocumentProxy,
      pageNumber: number,
      bands: PdfVisionImageBand[],
    ) => Promise<Array<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }>>;
    ocrPageFn?: typeof ocrScannedPdfPageWithCoordinator;
  } = {},
): Promise<ExtractedPdfAudioBookContent> {
  if (params.signal?.aborted) {
    throw new DOMException('Đã hủy chuẩn bị AudioBook PDF.', 'AbortError');
  }
  const storage = params.storage || defaultAudioBookStorage;
  const renderPage = params.renderPageForOcr || renderPdfPageForVision;
  const renderBands = params.renderBandsForOcr || renderPdfPageBandsForVision;
  const ocrPage = params.ocrPageFn || ocrScannedPdfPageWithCoordinator;

  const clonedData = new Uint8Array(pdfBuffer.slice(0));
  const loadingTask = pdfjsLib.getDocument({
    data: clonedData,
    ...getPdfjsDocumentAssetOptions(),
  });
  const pdfDoc = await loadingTask.promise;

  try {
    const totalPages = pdfDoc.numPages;
    if (!totalPages || totalPages <= 0) {
      throw new Error('Tệp PDF không có trang nào.');
    }

    let metadataTitle = '';
    try {
      const meta = await pdfDoc.getMetadata();
      const rawTitle = (meta?.info as Record<string, unknown> | undefined)?.Title;
      if (typeof rawTitle === 'string' && rawTitle.trim()) {
        metadataTitle = rawTitle.trim();
      }
    } catch {
      // Ignore metadata error
    }

    const outlineTitles = await buildPdfChapterTitleLookup(pdfDoc);
    const pdfFingerprint = computePdfBufferFingerprint(pdfBuffer);
    const ocrCache = await readPdfOcrCache(
      storage,
      params.folderUri,
      params.bookDir,
      totalPages,
      pdfFingerprint,
    );

    const rawPageTexts: string[] = new Array(totalPages).fill('');
    const pagesNeedingOcr: number[] = [];
    const skippedPagesSet = new Set<number>();
    let cachedOcrHits = 0;

    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      if (params.signal?.aborted) {
        throw new DOMException('Đã hủy chuẩn bị AudioBook PDF.', 'AbortError');
      }
      if (pageNumber === 1 || pageNumber % 10 === 0 || pageNumber === totalPages) {
        params.onProgress?.({
          stage: 'analyzing',
          currentPage: pageNumber,
          totalPages,
          ocrPagesCompleted: 0,
          ocrPagesTotal: 0,
          message: `Đang kiểm tra trang PDF ${pageNumber}/${totalPages}…`,
        });
      }

      const page = await pdfDoc.getPage(pageNumber);
      try {
        const rawDigital = await extractRawTextFromPdfPage(page);
        const inspection = await detectPdfPageNeedsOcr(page, rawDigital);

        if (!inspection.hasRenderableContent) {
          skippedPagesSet.add(pageNumber);
          rawPageTexts[pageNumber - 1] = '';
          continue;
        }

        if (inspection.needsOcr) {
          const cachedEntry = ocrCache.pages[String(pageNumber)];
          if (cachedEntry && typeof cachedEntry.text === 'string') {
            rawPageTexts[pageNumber - 1] = cachedEntry.text;
            cachedOcrHits += 1;
          } else {
            pagesNeedingOcr.push(pageNumber);
          }
        } else {
          rawPageTexts[pageNumber - 1] = rawDigital;
        }
      } finally {
        page.cleanup?.();
      }
    }

    let ocrPagesDone = 0;
    let ocrCacheDirtyCount = 0;
    const flushOcrCacheIfDirty = async () => {
      if (ocrCacheDirtyCount > 0) {
        ocrCacheDirtyCount = 0;
        await writePdfOcrCache(storage, params.folderUri, params.bookDir, ocrCache);
      }
    };

    try {
      if (pagesNeedingOcr.length > 0) {
        if (params.ocrPageFn === undefined && getEffectiveGeminiKeys().length === 0) {
          throw new Error(
            `PDF có ${pagesNeedingOcr.length} trang scan cần OCR bằng Gemini 3.5 Flash Lite, nhưng bạn chưa cấu hình Gemini API Key trong Cài đặt.`,
          );
        }

        const ocrConcurrency = params.ocrPageFn === undefined && getEffectiveGeminiKeys().length >= 2 ? 2 : 1;
        for (let idx = 0; idx < pagesNeedingOcr.length; idx += ocrConcurrency) {
          if (params.signal?.aborted) {
            throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
          }
          const slice = pagesNeedingOcr.slice(idx, idx + ocrConcurrency);

          // Render sequentially to keep peak canvas RAM low on Android WebView
          const renderedSlice: Array<{
            pageNumber: number;
            rendered: { base64: string; mimeType: 'image/jpeg' | 'image/png' };
          }> = [];
          for (const pageNumber of slice) {
            if (params.signal?.aborted) {
              throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
            }
            params.onProgress?.({
              stage: 'ocr',
              currentPage: pageNumber,
              totalPages,
              ocrPagesCompleted: ocrPagesDone,
              ocrPagesTotal: pagesNeedingOcr.length,
              message: `Đang gửi ảnh trang scan ${ocrPagesDone + 1}/${pagesNeedingOcr.length} (trang ${pageNumber}/${totalPages}) lên Gemini 3.5 Flash Lite để OCR…`,
            });
            const rendered = await renderPage(pdfDoc, pageNumber);
            renderedSlice.push({ pageNumber, rendered });
          }

          const results = await Promise.all(
            renderedSlice.map(async ({ pageNumber, rendered }) => {
              const ocrResult = await ocrScannedPdfPageWithFallback({
                pdfDoc,
                pageNumber,
                totalPages,
                renderedFull: rendered,
                abortSignal: params.signal,
                priority: 'background',
                onStatus: (message) => {
                  params.onProgress?.({
                    stage: 'ocr',
                    currentPage: pageNumber,
                    totalPages,
                    ocrPagesCompleted: ocrPagesDone,
                    ocrPagesTotal: pagesNeedingOcr.length,
                    message,
                  });
                },
                renderFullFn: renderPage,
                renderBandsFn: renderBands,
                ocrPageFn: ocrPage,
              });
              return { pageNumber, ocrResult };
            }),
          );

          for (const { pageNumber, ocrResult } of results) {
            const extractedText = ocrResult.text || '';
            rawPageTexts[pageNumber - 1] = extractedText;
            ocrPagesDone += 1;
            if (ocrResult.blockedReason !== 'RECITATION') {
              ocrCache.pages[String(pageNumber)] = {
                text: extractedText,
                updatedAt: Date.now(),
              };
              ocrCache.updatedAt = Date.now();
              ocrCacheDirtyCount += 1;
            } else {
              skippedPagesSet.add(pageNumber);
            }
          }

          // Batch OCR cache writes (every 4 pages instead of rewriting entire JSON every page)
          if (ocrCacheDirtyCount >= 4) {
            await flushOcrCacheIfDirty();
          }
        }
      }
    } finally {
      await flushOcrCacheIfDirty();
    }

    params.onProgress?.({
      stage: 'cleaning',
      currentPage: totalPages,
      totalPages,
      ocrPagesCompleted: ocrPagesDone,
      ocrPagesTotal: pagesNeedingOcr.length,
      message: 'Đang làm sạch văn bản PDF và chia đoạn AudioBook…',
    });

    const cleanInputs: Array<{ pageNumber: number; text: string }> = [];
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      const pageText = rawPageTexts[pageNumber - 1] || '';
      if (!pageText.trim() || !hasSpeakableCharacters(pageText)) {
        skippedPagesSet.add(pageNumber);
        continue;
      }
      if (isPdfTocPage(pageText)) {
        skippedPagesSet.add(pageNumber);
        continue;
      }
      cleanInputs.push({ pageNumber, text: pageText });
    }

    const { bodyPages, skippedPageNumbers: frontMatterSkipped } = selectPdfBodyPages(cleanInputs);
    for (const p of frontMatterSkipped) {
      skippedPagesSet.add(p);
    }

    const ocrCountTotal = ocrPagesDone + cachedOcrHits;
    const sanitized = cleanPdfPagesWithMap(
      bodyPages.length > 0 ? bodyPages : cleanInputs,
      {
        stripChapterHeaders: true,
        preserveBlankLineParagraphs: ocrCountTotal > 0,
      },
    );

    const { chapterMetadata, chapterChunks } = buildPdfChapterStructureFromSanitizedText(
      sanitized.text,
      sanitized.pageMap,
      outlineTitles,
    );

    if (!chapterChunks.length) {
      throw new Error('Không trích xuất được nội dung văn bản đọc nào từ tệp PDF này.');
    }

    const skippedPages = Array.from(skippedPagesSet).sort((a, b) => a - b);
    log.tts('audiobook.preprocess.pdf.complete', {
      bookId: params.bookId,
      totalPages,
      skippedPages: skippedPages.length,
      ocrPagesNewlyProcessed: ocrPagesDone,
      ocrPagesCached: cachedOcrHits,
      textCharacters: sanitized.text.length,
      chunkCount: chapterChunks.length,
    });

    return {
      ...(metadataTitle ? { title: metadataTitle } : {}),
      detectedLanguageSample: sanitized.text.slice(0, 6000),
      chapterMetadata,
      chapterChunks,
      skippedPages,
      ocrUsed: ocrCountTotal > 0,
      ocrPagesCount: ocrCountTotal,
      totalPages,
    };
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

export interface RollingPdfAudioBookBatch {
  batchIndex: number;
  title?: string;
  startPage: number;
  endPage: number;
  nextPage: number;
  totalPages: number;
  isLastBatch: boolean;
  detectedLanguageSample: string;
  chapterMetadata: AudioBookEpubChapterMetadata[];
  chapterChunks: ChapterReaderTextChunk[];
  ocrPagesNewlyProcessed: number;
  ocrPagesCached: number;
  skippedPages: number[];
  blockedPages: number[];
}

export interface RollingPdfAudioBookSummary {
  title?: string;
  totalPages: number;
  emittedChunksCount: number;
  ocrPagesNewlyProcessed: number;
  ocrPagesCached: number;
  skippedPages: number[];
  blockedPages: number[];
}

export async function extractPdfPagesRollingForAudioBook(
  pdfBuffer: ArrayBuffer,
  params: {
    folderUri?: string;
    bookDir?: string;
    bookId?: string;
    storage?: AudioBookStorageBackend;
    signal?: AbortSignal;
    startFromPage?: number;
    initialBatchPages?: number;
    batchPages?: number;
    alreadyStartedBody?: boolean;
    onProgress?: (progress: PdfAudioBookExtractProgress) => void;
    onBatchReady: (batch: RollingPdfAudioBookBatch) => Promise<void> | void;
    waitIfBackpressured?: () => Promise<void>;
    renderPageForOcr?: (
      pdfDoc: pdfjsLib.PDFDocumentProxy,
      pageNumber: number,
    ) => Promise<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }>;
    renderBandsForOcr?: (
      pdfDoc: pdfjsLib.PDFDocumentProxy,
      pageNumber: number,
      bands: PdfVisionImageBand[],
    ) => Promise<Array<{ base64: string; mimeType: 'image/jpeg' | 'image/png' }>>;
    ocrPageFn?: typeof ocrScannedPdfPageWithCoordinator;
    openDocumentFn?: (data: Uint8Array) => Promise<{
      numPages: number;
      getPage: (pageNumber: number) => Promise<PdfPageTextSourceLike>;
      getMetadata?: () => Promise<{ info?: Record<string, unknown> }>;
      getOutline?: () => Promise<unknown[] | null>;
      destroy?: () => Promise<void>;
    }>;
  },
): Promise<RollingPdfAudioBookSummary> {
  if (params.signal?.aborted) {
    throw new DOMException('Đã hủy chuẩn bị AudioBook PDF.', 'AbortError');
  }
  const storage = params.storage || defaultAudioBookStorage;
  const renderPage = params.renderPageForOcr || renderPdfPageForVision;
  const renderBands = params.renderBandsForOcr || renderPdfPageBandsForVision;
  const ocrPage = params.ocrPageFn || ocrScannedPdfPageWithCoordinator;
  const initialBatchSize = Math.max(1, Math.min(12, Math.floor(params.initialBatchPages ?? 4)));
  const regularBatchSize = Math.max(2, Math.min(16, Math.floor(params.batchPages ?? 6)));

  const clonedData = new Uint8Array(pdfBuffer.slice(0));
  let destroyDoc: () => Promise<void> = async () => undefined;
  let pdfDoc: pdfjsLib.PDFDocumentProxy;

  if (params.openDocumentFn) {
    const customDoc = await params.openDocumentFn(clonedData);
    pdfDoc = customDoc as unknown as pdfjsLib.PDFDocumentProxy;
    destroyDoc = async () => {
      await customDoc.destroy?.().catch(() => undefined);
    };
  } else {
    const loadingTask = pdfjsLib.getDocument({
      data: clonedData,
      ...getPdfjsDocumentAssetOptions(),
    });
    pdfDoc = await loadingTask.promise;
    destroyDoc = async () => {
      await loadingTask.destroy().catch(() => undefined);
    };
  }

  try {
    const totalPages = pdfDoc.numPages;
    if (!totalPages || totalPages <= 0) {
      throw new Error('Tệp PDF không có trang nào.');
    }

    let metadataTitle = '';
    try {
      const meta = await pdfDoc.getMetadata();
      const rawTitle = (meta?.info as Record<string, unknown> | undefined)?.Title;
      if (typeof rawTitle === 'string' && rawTitle.trim()) {
        metadataTitle = rawTitle.trim();
      }
    } catch {
      // Ignore metadata error
    }

    const outlineTitles = await buildPdfChapterTitleLookup(pdfDoc);
    const pdfFingerprint = computePdfBufferFingerprint(pdfBuffer);
    const ocrCache = await readPdfOcrCache(
      storage,
      params.folderUri,
      params.bookDir,
      totalPages,
      pdfFingerprint,
    );
    const ocrPolicyBookKey = params.bookDir || pdfFingerprint;
    let ocrPolicyState = await hydrateCopyrightPolicyState(ocrPolicyBookKey, 'ocr');
    if (ocrCache.preferBandsFirst || ocrCache.preferParaphraseFirst) {
      ocrPolicyState = seedLegacyOcrFlagsIntoPolicy(ocrPolicyBookKey, {
        preferBandsFirst: ocrCache.preferBandsFirst,
        preferParaphraseFirst: ocrCache.preferParaphraseFirst,
      });
    }

    let cursorPage = Math.max(1, Math.floor(params.startFromPage ?? 1));
    let batchIndex = 0;
    let bodyStarted = Boolean(params.alreadyStartedBody || cursorPage > 1);
    let totalEmittedChunks = 0;
    let totalOcrNew = 0;
    let totalOcrCached = 0;
    let ocrCacheDirtyCount = 0;
    const allSkippedPagesSet = new Set<number>();
    const allBlockedPages: number[] = [];
    const lookbehindContext: Array<{ pageNumber: number; text: string }> = [];
    let pendingParagraphCarry: TrailingParagraphCarry | null = null;

    const flushRollingOcrCache = async () => {
      if (ocrCacheDirtyCount > 0) {
        ocrCacheDirtyCount = 0;
        await writePdfOcrCache(storage, params.folderUri, params.bookDir, ocrCache);
      }
    };

    try {
      while (cursorPage <= totalPages) {
        if (params.signal?.aborted) {
          throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
        }
        if (batchIndex > 0 && params.waitIfBackpressured) {
          await params.waitIfBackpressured();
          if (params.signal?.aborted) {
            throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
          }
        }

        const targetBatchPages = batchIndex === 0 ? initialBatchSize : regularBatchSize;
        const batchStartPage = cursorPage;
        const batchPages: Array<{ pageNumber: number; text: string }> = [];
        const batchSkippedSet = new Set<number>();
        const batchBlocked: number[] = [];
        let batchOcrNew = 0;
        let batchOcrCached = 0;
        let usableBodyCount = 0;

        while (cursorPage <= totalPages) {
          if (params.signal?.aborted) {
            throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
          }
          const pageNumber = cursorPage;
          cursorPage += 1;

          const page = await pdfDoc.getPage(pageNumber);
          let pageText = '';
          let hasRenderableContent = false;
          try {
            const rawDigital = await extractRawTextFromPdfPage(page);
            const inspection = await detectPdfPageNeedsOcr(page, rawDigital);
            hasRenderableContent = inspection.hasRenderableContent;

            if (!hasRenderableContent) {
              batchSkippedSet.add(pageNumber);
            } else if (inspection.needsOcr) {
              const cachedEntry = ocrCache.pages[String(pageNumber)];
              if (cachedEntry && typeof cachedEntry.text === 'string') {
                pageText = cachedEntry.text;
                batchOcrCached += 1;
                totalOcrCached += 1;
              } else {
                if (params.ocrPageFn === undefined && getEffectiveGeminiKeys().length === 0) {
                  throw new Error(
                    'PDF dạng scan cần Gemini API Key trong Cài đặt để OCR bằng Gemini 3.5 Flash Lite.',
                  );
                }
                params.onProgress?.({
                  stage: 'ocr',
                  currentPage: pageNumber,
                  totalPages,
                  ocrPagesCompleted: totalOcrNew + totalOcrCached,
                  ocrPagesTotal: totalPages,
                  message: `Đang gửi ảnh trang scan ${pageNumber}/${totalPages} lên Gemini 3.5 Flash Lite để OCR…`,
                });
                const attemptPlan = planCopyrightAttempt(ocrPolicyState);
                let hitFullPageRecitation = false;
                let hitParaphraseRequired = false;
                const ocrResult = await ocrScannedPdfPageWithFallback({
                  pdfDoc,
                  pageNumber,
                  totalPages,
                  abortSignal: params.signal,
                  priority: 'background',
                  preferDirectParaphrase: attemptPlan.preferDirectRewrite,
                  preferBandsFirst: attemptPlan.preferSplitFirst,
                  preferParaphraseFirst: false,
                  onFullPageRecitationBlocked: () => {
                    hitFullPageRecitation = true;
                  },
                  onParaphraseRequired: () => {
                    hitParaphraseRequired = true;
                  },
                  onStatus: (message) => {
                    params.onProgress?.({
                      stage: 'ocr',
                      currentPage: pageNumber,
                      totalPages,
                      ocrPagesCompleted: totalOcrNew + totalOcrCached,
                      ocrPagesTotal: totalPages,
                      message,
                    });
                  },
                  renderFullFn: renderPage,
                  renderBandsFn: renderBands,
                  ocrPageFn: ocrPage,
                });
                pageText = ocrResult.text || '';
                batchOcrNew += 1;
                totalOcrNew += 1;
                const usedParaphrase = Boolean(ocrResult.usedParaphrase || hitParaphraseRequired);
                if (ocrResult.blockedReason === 'RECITATION') {
                  ocrPolicyState = updateCopyrightPolicyState(ocrPolicyBookKey, 'ocr', (curr) =>
                    recordCopyrightRecitationBlocked(curr, {
                      isProbe: attemptPlan.isProbe,
                      escalateDirect: true,
                    }),
                  );
                  batchBlocked.push(pageNumber);
                  allBlockedPages.push(pageNumber);
                  batchSkippedSet.add(pageNumber);
                } else {
                  if (usedParaphrase) {
                    ocrPolicyState = updateCopyrightPolicyState(ocrPolicyBookKey, 'ocr', (curr) => {
                      const next = hitParaphraseRequired || hitFullPageRecitation
                        ? recordCopyrightRecitationBlocked(curr, {
                            isProbe: attemptPlan.isProbe,
                            escalateDirect: hitParaphraseRequired,
                          })
                        : curr;
                      return recordCopyrightRewriteSuccess(next);
                    });
                  } else if (hitFullPageRecitation) {
                    ocrPolicyState = updateCopyrightPolicyState(ocrPolicyBookKey, 'ocr', (curr) =>
                      recordCopyrightRecitationBlocked(curr, {
                        isProbe: attemptPlan.isProbe,
                        escalateDirect: false,
                      }),
                    );
                  } else {
                    ocrPolicyState = updateCopyrightPolicyState(ocrPolicyBookKey, 'ocr', (curr) =>
                      recordCopyrightOriginalSuccess(curr, {
                        isProbe: attemptPlan.isProbe,
                      }),
                    );
                  }
                  ocrCache.pages[String(pageNumber)] = {
                    text: pageText,
                    updatedAt: Date.now(),
                  };
                  ocrCache.updatedAt = Date.now();
                  ocrCacheDirtyCount += 1;
                  if (ocrCacheDirtyCount >= 4) {
                    await flushRollingOcrCache();
                  }
                }
              }
            } else {
              pageText = rawDigital;
            }
          } finally {
            page.cleanup?.();
          }

          if (!hasRenderableContent || !pageText.trim() || !hasSpeakableCharacters(pageText)) {
            batchSkippedSet.add(pageNumber);
            continue;
          }
          if (isPdfTocPage(pageText)) {
            batchSkippedSet.add(pageNumber);
            continue;
          }
          if (!bodyStarted && isPdfMetadataOrCopyrightPage(pageText)) {
            batchSkippedSet.add(pageNumber);
            continue;
          }

          batchPages.push({ pageNumber, text: pageText });
          usableBodyCount += 1;

          const reachedTarget = usableBodyCount >= targetBatchPages;
          if (reachedTarget) {
            break;
          }
          if (!bodyStarted && batchPages.length === 0 && pageNumber - batchStartPage >= 18) {
            break;
          }
        }

        await flushRollingOcrCache();

        const isLastBatch = cursorPage > totalPages;
        let emitPages = batchPages;
        if (!bodyStarted && batchPages.length > 0) {
          const selection = selectPdfBodyPages(batchPages);
          for (const p of selection.skippedPageNumbers) {
            batchSkippedSet.add(p);
          }
          emitPages = selection.bodyPages.length > 0 ? selection.bodyPages : batchPages;
          if (emitPages.length > 0) {
            bodyStarted = true;
          }
        }

        const batchSkipped = Array.from(batchSkippedSet);
        for (const p of batchSkipped) {
          allSkippedPagesSet.add(p);
        }

        let chapterMetadata: AudioBookEpubChapterMetadata[] = [];
        let chapterChunks: ChapterReaderTextChunk[] = [];
        let detectedLanguageSample = '';

        if (emitPages.length > 0 || (isLastBatch && pendingParagraphCarry)) {
          const rangeLabel = emitPages.length > 0
            ? `${emitPages[0].pageNumber}–${emitPages[emitPages.length - 1].pageNumber}/${totalPages}`
            : `${pendingParagraphCarry!.pageNumber}/${totalPages}`;
          params.onProgress?.({
            stage: 'cleaning',
            currentPage: Math.min(totalPages, cursorPage - 1),
            totalPages,
            ocrPagesCompleted: totalOcrNew + totalOcrCached,
            ocrPagesTotal: totalPages,
            message: `Đang làm sạch trang ${rangeLabel}…`,
          });
          const emitWithCarry = pendingParagraphCarry
            ? [{ pageNumber: pendingParagraphCarry.pageNumber, text: pendingParagraphCarry.text }, ...emitPages]
            : emitPages;
          const combinedForContext = [...lookbehindContext, ...emitWithCarry];
          const sanitized = cleanPdfPagesWithMap(combinedForContext, {
            stripChapterHeaders: true,
            preserveBlankLineParagraphs: batchOcrNew + batchOcrCached > 0 || Boolean(pendingParagraphCarry),
            emitPageRange: {
              startIndex: lookbehindContext.length,
              endIndex: combinedForContext.length - 1,
            },
          });
          const fallbackPage =
            emitPages[emitPages.length - 1]?.pageNumber ??
            pendingParagraphCarry?.pageNumber ??
            batchStartPage;
          const split = splitTrailingPartialParagraph(sanitized.text, sanitized.pageMap, {
            isLastSegment: isLastBatch,
            fallbackPageNumber: fallbackPage,
          });
          pendingParagraphCarry = split.carry;

          if (split.headText.trim()) {
            const built = buildPdfChapterStructureFromSanitizedText(
              split.headText,
              split.headPageMap,
              outlineTitles,
            );
            chapterMetadata = built.chapterMetadata;
            chapterChunks = built.chapterChunks;
            detectedLanguageSample = split.headText.slice(0, 6000);
          }

          for (const item of emitPages) {
            lookbehindContext.push(item);
          }
          while (lookbehindContext.length > 2) {
            lookbehindContext.shift();
          }
        }

        if (chapterChunks.length > 0 || isLastBatch) {
          totalEmittedChunks += chapterChunks.length;
          await params.onBatchReady({
            batchIndex,
            ...(metadataTitle ? { title: metadataTitle } : {}),
            startPage: batchStartPage,
            endPage: Math.min(totalPages, cursorPage - 1),
            nextPage: cursorPage,
            totalPages,
            isLastBatch,
            detectedLanguageSample,
            chapterMetadata,
            chapterChunks,
            ocrPagesNewlyProcessed: batchOcrNew,
            ocrPagesCached: batchOcrCached,
            skippedPages: batchSkipped,
            blockedPages: batchBlocked,
          });
          batchIndex += 1;
        }
      }
    } finally {
      await flushRollingOcrCache();
    }

    if (totalEmittedChunks === 0 && !params.alreadyStartedBody) {
      throw new Error('Không trích xuất được nội dung văn bản đọc nào từ tệp PDF này.');
    }

    return {
      ...(metadataTitle ? { title: metadataTitle } : {}),
      totalPages,
      emittedChunksCount: totalEmittedChunks,
      ocrPagesNewlyProcessed: totalOcrNew,
      ocrPagesCached: totalOcrCached,
      skippedPages: Array.from(allSkippedPagesSet).sort((a, b) => a - b),
      blockedPages: allBlockedPages,
    };
  } finally {
    await destroyDoc().catch(() => undefined);
  }
}

function countEstimateWords(text: string): number {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function countSpeakableChars(text: string): number {
  return String(text || '').replace(/[^\p{L}\p{N}]/gu, '').length;
}

function buildSampledPdfPageNumbers(totalPages: number, maxSamples = 50): number[] {
  if (totalPages <= 0) return [];
  if (totalPages <= maxSamples) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }
  const picked = new Set<number>([1, totalPages]);
  const step = (totalPages - 1) / Math.max(1, maxSamples - 1);
  for (let i = 1; i < maxSamples - 1; i += 1) {
    const pageNum = Math.min(totalPages, Math.max(1, Math.round(1 + i * step)));
    picked.add(pageNum);
  }
  return Array.from(picked).sort((a, b) => a - b);
}

export async function estimatePdfAudioBookChunks(
  pdfBuffer: ArrayBuffer,
  params: {
    folderUri?: string;
    bookDir?: string;
    currentPage?: number;
    signal?: AbortSignal;
  } = {},
): Promise<PdfAudioBookChunkEstimate> {
  if (params.signal?.aborted) {
    throw new DOMException('Đã hủy ước tính số đoạn PDF.', 'AbortError');
  }

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBuffer.slice(0)),
    ...getPdfjsDocumentAssetOptions(),
  });

  try {
    const pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages;
    if (!totalPages || totalPages <= 0) {
      return {
        totalPages: 0,
        totalChunks: 0,
        startChunkIndex: 0,
        scannedPagesEstimate: 0,
        isEstimate: true,
      };
    }

    const pdfFingerprint = computePdfBufferFingerprint(pdfBuffer);
    const localOcrCache = await readLocalPdfOcrCache(
      params.folderUri,
      params.bookDir,
      totalPages,
      pdfFingerprint,
    ).catch(() => null);

    const samplePages = buildSampledPdfPageNumbers(totalPages, totalPages <= 100 ? totalPages : 50);
    const samples: PdfPageEstimateSample[] = [];

    for (const pageNumber of samplePages) {
      if (params.signal?.aborted) {
        throw new DOMException('Đã hủy ước tính số đoạn PDF.', 'AbortError');
      }
      const cachedText = localOcrCache?.pages?.[String(pageNumber)]?.text || '';
      const cachedOcrWordCount = cachedText ? countEstimateWords(cachedText) : 0;

      let rawDigital = '';
      try {
        const page = await pdfDoc.getPage(pageNumber);
        rawDigital = await extractRawTextFromPdfPage(page);
        if (typeof (page as { cleanup?: () => void }).cleanup === 'function') {
          (page as { cleanup: () => void }).cleanup();
        }
      } catch {
        rawDigital = '';
      }

      samples.push({
        pageNumber,
        speakableChars: countSpeakableChars(rawDigital),
        wordCount: countEstimateWords(rawDigital),
        cachedOcrWordCount,
      });
    }

    return computePdfChunkEstimateFromPageStats({
      totalPages,
      samples,
      currentPage: params.currentPage,
      targetWordsPerChunk: READER_CHUNK_TARGET_WORDS,
    });
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}
