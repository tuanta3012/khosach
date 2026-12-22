import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { ExtractedEpubChapter } from './epubContentExtractor';
import type { AudioBookEpubChapterMetadata } from './audioBookEpubProcessor';
import {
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
  isRecitationBlockedError,
  mergeOverlappingOcrBands,
  runPdfOcrWithRecitationFallback,
  type PdfOcrFallbackResult,
} from './pdfOcrHelpers';
import { log } from '../utils/logger';
import { getPdfjsDocumentAssetOptions } from '../utils/pdfjsConfig';

export {
  isRecitationBlockedError,
  mergeOverlappingOcrBands,
  type PdfOcrFallbackResult,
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
  updatedAt: number;
  pages: Record<string, { text: string; updatedAt: number }>;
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

export async function extractRawTextFromPdfPage(page: PdfPageTextSourceLike): Promise<string> {
  const textContent = await page.getTextContent();
  let lines = '';
  let lastY: number | null = null;
  let lastEndX: number | null = null;
  let lastHeight = 12;
  let prevEndedWithEOL = false;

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
    const height = Math.max(8, Math.abs(item.height || (transform ? Number(transform[0] ?? 12) : 12) || 12));

    if (lines.length > 0) {
      const dy = y !== null && lastY !== null ? Math.abs(y - lastY) : 0;
      const lineBreakByY = y !== null && lastY !== null && dy > Math.max(3, lastHeight * 0.45);
      if (prevEndedWithEOL || lineBreakByY) {
        if (y !== null && lastY !== null && dy > Math.max(lastHeight, height) * 1.65) {
          lines += '\n\n';
        } else if (!lines.endsWith('\n')) {
          lines += '\n';
        }
      } else if (
        str.length > 0 &&
        !/^\s/.test(str) &&
        !/\s$/.test(lines) &&
        x !== null &&
        lastEndX !== null &&
        x - lastEndX > Math.max(1.5, lastHeight * 0.16)
      ) {
        lines += ' ';
      }
    }

    lines += str;
    if (y !== null) lastY = y;
    if (x !== null) {
      lastEndX = x + Math.max(0, Number(item.width ?? 0));
    } else {
      lastEndX = null;
    }
    lastHeight = height;
    prevEndedWithEOL = Boolean(item.hasEOL);
  }

  return lines
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim();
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
  if (speakable.length >= 60 && !garbled) {
    return { needsOcr: false, hasRenderableContent: true };
  }

  let hasVisualOps = false;
  if (typeof page.getOperatorList === 'function') {
    try {
      const opList = await page.getOperatorList();
      const fnArray = Array.isArray(opList?.fnArray) ? opList.fnArray : [];
      hasVisualOps = fnArray.some((op) => VISUAL_PAINT_OPS.has(op)) || fnArray.length >= 12;
    } catch {
      hasVisualOps = true;
    }
  } else {
    hasVisualOps = true;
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
): Promise<PdfOcrCacheRecord> {
  const empty: PdfOcrCacheRecord = {
    version: 1,
    totalPages,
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
    return {
      version: 1,
      totalPages,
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
  let rangeCursor = 0;

  const chapterChunks: ChapterReaderTextChunk[] = rawChunks.map((chunk) => {
    while (rangeCursor < pageRanges.length && pageRanges[rangeCursor].end <= chunk.startOffset) {
      rangeCursor += 1;
    }

    const sourceSpans: ChapterChunkSourceSpan[] = [];
    const localOffsetsWithinPage = new Map<number, number>();
    // Compute how many characters of each page appeared prior to this chunk
    for (let idx = 0; idx < pageRanges.length; idx += 1) {
      const r = pageRanges[idx];
      if (r.start >= chunk.startOffset) break;
      const beforeOverlapEnd = Math.min(r.end, chunk.startOffset);
      if (beforeOverlapEnd > r.start) {
        localOffsetsWithinPage.set(
          r.pageNumber,
          (localOffsetsWithinPage.get(r.pageNumber) || 0) + (beforeOverlapEnd - r.start),
        );
      }
    }

    for (let idx = rangeCursor; idx < pageRanges.length; idx += 1) {
      const r = pageRanges[idx];
      if (r.start >= chunk.endOffset) break;
      const overlapStart = Math.max(chunk.startOffset, r.start);
      const overlapEnd = Math.min(chunk.endOffset, r.end);
      if (overlapStart >= overlapEnd) continue;

      const pageTotalLen = Math.max(1, pageCharLengths.get(r.pageNumber) || 1);
      const sourceStart = localOffsetsWithinPage.get(r.pageNumber) || 0;
      const spanCharLen = overlapEnd - overlapStart;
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
    const lastSpan = sourceSpans[sourceSpans.length - 1] || firstSpan;
    const chunkIndexInChapter = chunkCountsPerChapter.get(firstSpan.chapterIndex) ?? 0;
    chunkCountsPerChapter.set(firstSpan.chapterIndex, chunkIndexInChapter + 1);

    return {
      ...chunk,
      chapterIndex: firstSpan.chapterIndex,
      spineIndex: firstSpan.spineIndex,
      ...(firstSpan.chapterTitle ? { chapterTitle: firstSpan.chapterTitle } : {}),
      chunkIndexInChapter,
      isChapterEnd: lastSpan.sourceEnd >= lastSpan.chapterTextLength,
      sourceSpans: sourceSpans.length > 0 ? sourceSpans : [firstSpan],
    };
  });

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
    const ocrCache = await readPdfOcrCache(storage, params.folderUri, params.bookDir, totalPages);

    const rawPageTexts: string[] = new Array(totalPages).fill('');
    const pagesNeedingOcr: number[] = [];
    const skippedPages: number[] = [];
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
      const rawDigital = await extractRawTextFromPdfPage(page);
      const inspection = await detectPdfPageNeedsOcr(page, rawDigital);

      if (!inspection.hasRenderableContent) {
        skippedPages.push(pageNumber);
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
    }

    let ocrPagesDone = 0;
    if (pagesNeedingOcr.length > 0) {
      if (params.ocrPageFn === undefined && getEffectiveGeminiKeys().length === 0) {
        throw new Error(
          `PDF có ${pagesNeedingOcr.length} trang scan cần OCR bằng Gemini 3.5 Flash Lite, nhưng bạn chưa cấu hình Gemini API Key trong Cài đặt.`,
        );
      }

      for (let idx = 0; idx < pagesNeedingOcr.length; idx += 1) {
        if (params.signal?.aborted) {
          throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
        }
        const pageNumber = pagesNeedingOcr[idx];
        params.onProgress?.({
          stage: 'ocr',
          currentPage: pageNumber,
          totalPages,
          ocrPagesCompleted: idx,
          ocrPagesTotal: pagesNeedingOcr.length,
          message: `Đang gửi ảnh trang scan ${idx + 1}/${pagesNeedingOcr.length} (trang ${pageNumber}/${totalPages}) lên Gemini 3.5 Flash Lite để OCR…`,
        });

        const rendered = await renderPage(pdfDoc, pageNumber);
        if (params.signal?.aborted) {
          throw new DOMException('Đã tạm dừng OCR PDF.', 'AbortError');
        }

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
              ocrPagesCompleted: idx,
              ocrPagesTotal: pagesNeedingOcr.length,
              message,
            });
          },
          renderFullFn: renderPage,
          renderBandsFn: renderBands,
          ocrPageFn: ocrPage,
        });

        const extractedText = ocrResult.text || '';
        rawPageTexts[pageNumber - 1] = extractedText;
        ocrPagesDone += 1;
        if (ocrResult.blockedReason !== 'RECITATION') {
          ocrCache.pages[String(pageNumber)] = {
            text: extractedText,
            updatedAt: Date.now(),
          };
          ocrCache.updatedAt = Date.now();
          await writePdfOcrCache(storage, params.folderUri, params.bookDir, ocrCache);
        } else {
          skippedPages.push(pageNumber);
        }
      }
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
        if (!skippedPages.includes(pageNumber)) skippedPages.push(pageNumber);
        continue;
      }
      if (isPdfTocPage(pageText)) {
        skippedPages.push(pageNumber);
        continue;
      }
      cleanInputs.push({ pageNumber, text: pageText });
    }

    const { bodyPages, skippedPageNumbers: frontMatterSkipped } = selectPdfBodyPages(cleanInputs);
    for (const p of frontMatterSkipped) {
      if (!skippedPages.includes(p)) skippedPages.push(p);
    }

    const sanitized = cleanPdfPagesWithMap(
      bodyPages.length > 0 ? bodyPages : cleanInputs,
      {
        stripChapterHeaders: true,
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

    const ocrCountTotal = ocrPagesDone + cachedOcrHits;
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
    const ocrCache = await readPdfOcrCache(storage, params.folderUri, params.bookDir, totalPages);

    let cursorPage = Math.max(1, Math.floor(params.startFromPage ?? 1));
    let batchIndex = 0;
    let bodyStarted = Boolean(params.alreadyStartedBody || cursorPage > 1);
    let totalEmittedChunks = 0;
    let totalOcrNew = 0;
    let totalOcrCached = 0;
    const allSkippedPages: number[] = [];
    const allBlockedPages: number[] = [];
    const lookbehindContext: Array<{ pageNumber: number; text: string }> = [];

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
      const batchSkipped: number[] = [];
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
        const rawDigital = await extractRawTextFromPdfPage(page);
        const inspection = await detectPdfPageNeedsOcr(page, rawDigital);

        let pageText = '';
        if (!inspection.hasRenderableContent) {
          batchSkipped.push(pageNumber);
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
            const ocrResult = await ocrScannedPdfPageWithFallback({
              pdfDoc,
              pageNumber,
              totalPages,
              abortSignal: params.signal,
              priority: 'background',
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
            if (ocrResult.blockedReason === 'RECITATION') {
              batchBlocked.push(pageNumber);
              allBlockedPages.push(pageNumber);
              batchSkipped.push(pageNumber);
            } else {
              ocrCache.pages[String(pageNumber)] = {
                text: pageText,
                updatedAt: Date.now(),
              };
              ocrCache.updatedAt = Date.now();
              await writePdfOcrCache(storage, params.folderUri, params.bookDir, ocrCache);
            }
          }
        } else {
          pageText = rawDigital;
        }

        if (!pageText.trim() || !hasSpeakableCharacters(pageText)) {
          if (!batchSkipped.includes(pageNumber)) batchSkipped.push(pageNumber);
          continue;
        }
        if (isPdfTocPage(pageText)) {
          batchSkipped.push(pageNumber);
          continue;
        }
        if (!bodyStarted && isPdfMetadataOrCopyrightPage(pageText)) {
          batchSkipped.push(pageNumber);
          continue;
        }

        batchPages.push({ pageNumber, text: pageText });
        usableBodyCount += 1;

        const reachedTarget = usableBodyCount >= targetBatchPages;
        // Wait until we have at least 1 real body page before emitting the very first batch
        if (reachedTarget) {
          break;
        }
        // If we haven't started body yet and we're deep into front-matter, stop after scanning 18 pages without emitting
        if (!bodyStarted && batchPages.length === 0 && pageNumber - batchStartPage >= 18) {
          break;
        }
      }

      const isLastBatch = cursorPage > totalPages;
      let emitPages = batchPages;
      if (!bodyStarted && batchPages.length > 0) {
        const selection = selectPdfBodyPages(batchPages);
        for (const p of selection.skippedPageNumbers) {
          if (!batchSkipped.includes(p)) batchSkipped.push(p);
        }
        emitPages = selection.bodyPages.length > 0 ? selection.bodyPages : batchPages;
        if (emitPages.length > 0) {
          bodyStarted = true;
        }
      }

      for (const p of batchSkipped) {
        if (!allSkippedPages.includes(p)) allSkippedPages.push(p);
      }

      let chapterMetadata: AudioBookEpubChapterMetadata[] = [];
      let chapterChunks: ChapterReaderTextChunk[] = [];
      let detectedLanguageSample = '';

      if (emitPages.length > 0) {
        params.onProgress?.({
          stage: 'cleaning',
          currentPage: Math.min(totalPages, cursorPage - 1),
          totalPages,
          ocrPagesCompleted: totalOcrNew + totalOcrCached,
          ocrPagesTotal: totalPages,
          message: `Đang làm sạch trang ${emitPages[0].pageNumber}–${emitPages[emitPages.length - 1].pageNumber}/${totalPages}…`,
        });
        const combinedForContext = [...lookbehindContext, ...emitPages];
        const sanitized = cleanPdfPagesWithMap(combinedForContext, {
          stripChapterHeaders: true,
          emitPageRange: {
            startIndex: lookbehindContext.length,
            endIndex: combinedForContext.length - 1,
          },
        });
        const built = buildPdfChapterStructureFromSanitizedText(
          sanitized.text,
          sanitized.pageMap,
          outlineTitles,
        );
        chapterMetadata = built.chapterMetadata;
        chapterChunks = built.chapterChunks;
        detectedLanguageSample = sanitized.text.slice(0, 6000);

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

    if (totalEmittedChunks === 0 && !params.alreadyStartedBody) {
      throw new Error('Không trích xuất được nội dung văn bản đọc nào từ tệp PDF này.');
    }

    return {
      ...(metadataTitle ? { title: metadataTitle } : {}),
      totalPages,
      emittedChunksCount: totalEmittedChunks,
      ocrPagesNewlyProcessed: totalOcrNew,
      ocrPagesCached: totalOcrCached,
      skippedPages: allSkippedPages,
      blockedPages: allBlockedPages,
    };
  } finally {
    await destroyDoc().catch(() => undefined);
  }
}

export async function extractPdfChaptersFromBuffer(
  pdfBuffer: ArrayBuffer,
  options: {
    folderUri?: string;
    bookDir?: string;
    bookId?: string;
    storage?: AudioBookStorageBackend;
    signal?: AbortSignal;
    onProgress?: (progress: PdfAudioBookExtractProgress) => void;
  } = {},
): Promise<{
  title?: string;
  chapters: ExtractedEpubChapter[];
  detectedLanguageSample: string;
}> {
  const result = await extractPdfPagesForAudioBook(pdfBuffer, options);
  const chapters: ExtractedEpubChapter[] = result.chapterMetadata.map((meta) => ({
    chapterIndex: meta.chapterIndex,
    spineIndex: meta.spineIndex,
    title: meta.title,
    href: meta.href,
    locator: meta.locator,
    text: '',
    wordCount: 0,
  }));
  return {
    title: result.title,
    chapters,
    detectedLanguageSample: result.detectedLanguageSample,
  };
}
