import {
  isUnifiedCopyrightRecitationError,
  type CopyrightRewriteDepth,
} from './copyrightPolicy';

export interface PdfOcrImageBand {
  startRatio: number;
  endRatio: number;
}

export interface PdfOcrRenderedImage {
  base64: string;
  mimeType: 'image/jpeg' | 'image/png';
  isBlank?: boolean;
}

export interface PdfOcrFallbackResult {
  text: string;
  blockedReason?: 'RECITATION';
  usedFallback?: 'bands' | 'paraphrase' | 'skipped';
  usedParaphrase?: boolean;
}

export interface PdfOcrBandMemoEntry {
  text: string;
  usedParaphrase: boolean;
}

const MAX_OCR_BAND_MEMO_ENTRIES = 32;

export interface PdfOcrCallParams {
  imageBase64: string;
  imageMimeType?: 'image/jpeg' | 'image/png';
  pageNumber: number;
  totalPages: number;
  abortSignal?: AbortSignal;
  priority?: 'playback' | 'prefetch' | 'interactive' | 'normal' | 'background';
  paraphraseMode?: boolean;
  paraphraseDepth?: CopyrightRewriteDepth;
  bandHint?: string;
}

export const DEFAULT_OCR_HALF_BANDS: PdfOcrImageBand[] = [
  { startRatio: 0, endRatio: 0.54 },
  { startRatio: 0.46, endRatio: 1 },
];

export function isDefaultOcrHalfBands(bands: PdfOcrImageBand[]): boolean {
  return (
    bands.length === 2 &&
    Math.abs(bands[0].startRatio - DEFAULT_OCR_HALF_BANDS[0].startRatio) < 0.001 &&
    Math.abs(bands[0].endRatio - DEFAULT_OCR_HALF_BANDS[0].endRatio) < 0.001 &&
    Math.abs(bands[1].startRatio - DEFAULT_OCR_HALF_BANDS[1].startRatio) < 0.001 &&
    Math.abs(bands[1].endRatio - DEFAULT_OCR_HALF_BANDS[1].endRatio) < 0.001
  );
}

/**
 * Tìm khe trắng sạch nhất (ưu tiên khoảng trống giữa 2 đoạn văn, sau đó tới khe giữa 2 dòng)
 * trong vùng 34%–66% chiều cao trang để cắt đôi trang với phần chồng lấn = 0.
 * Nếu không tìm thấy khe trắng đủ rõ, tự lùi về DEFAULT_OCR_HALF_BANDS (chồng 8%).
 */
export function findWhitespaceSplitBandsFromRowMetrics(
  rowInkFractions: ArrayLike<number>,
  pageHeightPx: number,
): PdfOcrImageBand[] {
  const totalRows = rowInkFractions.length;
  if (totalRows < 24 || pageHeightPx < 80) {
    return DEFAULT_OCR_HALF_BANDS;
  }

  const minSearchRow = Math.max(0, Math.floor(totalRows * 0.34));
  const maxSearchRow = Math.min(totalRows - 1, Math.ceil(totalRows * 0.66));
  if (maxSearchRow - minSearchRow < 8) {
    return DEFAULT_OCR_HALF_BANDS;
  }

  const MAX_EMPTY_ROW_INK = 0.008;
  const pxPerRow = pageHeightPx / totalRows;
  const minLineGapPx = 4;
  const minParagraphGapPx = Math.max(14, pageHeightPx * 0.011);

  interface GapCandidate {
    startRow: number;
    endRow: number;
    gapPx: number;
    midRatio: number;
  }

  const gaps: GapCandidate[] = [];
  let runStart = -1;
  for (let r = minSearchRow; r <= maxSearchRow; r += 1) {
    const isWhitespaceRow = (rowInkFractions[r] ?? 1) <= MAX_EMPTY_ROW_INK;
    if (isWhitespaceRow) {
      if (runStart < 0) runStart = r;
    } else if (runStart >= 0) {
      const endRow = r - 1;
      const gapPx = (endRow - runStart + 1) * pxPerRow;
      if (gapPx >= minLineGapPx) {
        const midRatio = (runStart + endRow + 1) / (2 * totalRows);
        gaps.push({ startRow: runStart, endRow, gapPx, midRatio });
      }
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const endRow = maxSearchRow;
    const gapPx = (endRow - runStart + 1) * pxPerRow;
    if (gapPx >= minLineGapPx) {
      const midRatio = (runStart + endRow + 1) / (2 * totalRows);
      gaps.push({ startRow: runStart, endRow, gapPx, midRatio });
    }
  }

  if (gaps.length === 0) {
    return DEFAULT_OCR_HALF_BANDS;
  }

  const paragraphGaps = gaps.filter((g) => g.gapPx >= minParagraphGapPx);
  const candidates = paragraphGaps.length > 0 ? paragraphGaps : gaps;

  let best = candidates[0];
  let bestScore = -Infinity;
  for (const gap of candidates) {
    const distFromCenterPx = Math.abs(gap.midRatio - 0.5) * pageHeightPx;
    const score = paragraphGaps.length > 0
      ? Math.min(gap.gapPx, 44) * 2.5 - distFromCenterPx * 0.25
      : Math.min(gap.gapPx, 12) * 1.5 - distFromCenterPx;
    if (score > bestScore) {
      bestScore = score;
      best = gap;
    }
  }

  const clampedSplit = Math.round(Math.max(0.3, Math.min(0.7, best.midRatio)) * 10_000) / 10_000;
  return [
    { startRatio: 0, endRatio: clampedSplit },
    { startRatio: clampedSplit, endRatio: 1 },
  ];
}

export function bandHasVisibleInk(
  rowInkFractions: ArrayLike<number> | null | undefined,
  startRatio: number,
  endRatio: number,
): boolean {
  if (!rowInkFractions || rowInkFractions.length === 0) return true;
  const totalRows = rowInkFractions.length;
  const clampedStart = Math.max(0, Math.min(totalRows - 1, Math.floor(totalRows * startRatio)));
  const clampedEnd = Math.max(clampedStart + 1, Math.min(totalRows, Math.ceil(totalRows * endRatio)));
  const bandRows = clampedEnd - clampedStart;
  if (bandRows <= 4) return true;

  const bodyStartRow = Math.floor(totalRows * 0.08);
  const bodyEndRow = Math.ceil(totalRows * 0.91);
  let bodyInkRows = 0;
  let marginInkRows = 0;
  let maxMarginRowInk = 0;

  for (let y = clampedStart; y < clampedEnd; y += 1) {
    const frac = rowInkFractions[y] ?? 0;
    if (frac >= 0.004) {
      if (y >= bodyStartRow && y < bodyEndRow) {
        bodyInkRows += 1;
        if (bodyInkRows >= 3) return true;
      } else {
        marginInkRows += 1;
        if (frac > maxMarginRowInk) maxMarginRowInk = frac;
      }
    }
  }

  // Bỏ qua vùng chỉ có số trang / tiêu đề đầu-cuối hẹp ngoài lề khi vùng thân hoàn toàn trống
  if (marginInkRows >= 6 && maxMarginRowInk >= 0.14) {
    return true;
  }
  return false;
}

export function isLikelyBlankEncodedPdfBand(params: {
  base64: string;
  pixelArea: number;
  rowInkFractions?: ArrayLike<number> | null;
  startRatio: number;
  endRatio: number;
}): boolean {
  if (!params.base64) return true;
  const decodedBytes = Math.ceil(params.base64.length * 0.75);
  // JPEG chất lượng 0.82 cho vùng >= ~200k pixel nếu chứa chữ thực tế luôn vượt xa ngưỡng 6 KB;
  // ~3–5 KB chỉ xuất hiện ở giấy trắng, vệt mờ hoặc số trang đơn lẻ.
  if (params.pixelArea < 200_000 || decodedBytes > 6_000) {
    return false;
  }
  if (!params.rowInkFractions || params.rowInkFractions.length === 0) {
    return decodedBytes <= 4_500;
  }
  const totalRows = params.rowInkFractions.length;
  const clampedStart = Math.max(0, Math.min(totalRows - 1, Math.floor(totalRows * params.startRatio)));
  const clampedEnd = Math.max(clampedStart + 1, Math.min(totalRows, Math.ceil(totalRows * params.endRatio)));
  const bodyStartRow = Math.floor(totalRows * 0.08);
  const bodyEndRow = Math.ceil(totalRows * 0.91);
  let bodyInkRows = 0;
  let strongBodyInkRows = 0;
  for (let y = clampedStart; y < clampedEnd; y += 1) {
    if (y < bodyStartRow || y >= bodyEndRow) continue;
    const frac = params.rowInkFractions[y] ?? 0;
    if (frac >= 0.004) bodyInkRows += 1;
    if (frac >= 0.04) strongBodyInkRows += 1;
  }
  return bodyInkRows < 10 && strongBodyInkRows < 3;
}

export function isRecitationBlockedError(error: unknown): boolean {
  return isUnifiedCopyrightRecitationError(error);
}

function normalizeBandOverlapLine(line: string): string {
  return String(line || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

interface OcrWordToken {
  norm: string;
  folded: string;
  start: number;
  end: number;
}

function foldVietnameseForOverlap(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd');
}

function tokenizeForOverlap(text: string): OcrWordToken[] {
  const tokens: OcrWordToken[] = [];
  const regex = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const norm = match[0].toLowerCase();
    tokens.push({
      norm,
      folded: foldVietnameseForOverlap(norm),
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

function advancePastClosingPunctuation(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && /[.,;:!?…。！？"”’»)\]]/.test(text[cursor])) {
    cursor += 1;
  }
  while (cursor < text.length && /\s/.test(text[cursor])) {
    cursor += 1;
  }
  return cursor;
}

function findWordLevelOverlapCut(prevText: string, nextText: string): {
  nextCutIndex: number;
  matchedMidSentence: boolean;
} | null {
  const MAX_WINDOW_TOKENS = 90;
  const allPrev = tokenizeForOverlap(prevText);
  const allNext = tokenizeForOverlap(nextText);
  if (allPrev.length === 0 || allNext.length === 0) return null;

  const prevWin = allPrev.slice(Math.max(0, allPrev.length - MAX_WINDOW_TOKENS));
  const nextWin = allNext.slice(0, Math.min(allNext.length, MAX_WINDOW_TOKENS));

  const tryMatch = (
    prevEndOffset: number,
    nextStartOffset: number,
    allowSingleMismatch: boolean,
    minWords: number,
    minChars: number,
  ): { nextCutIndex: number; matchedLen: number; matchedMidSentence: boolean } | null => {
    const pLen = prevWin.length - prevEndOffset;
    const nLen = nextWin.length - nextStartOffset;
    const maxK = Math.min(pLen, nLen);
    for (let k = maxK; k >= minWords; k -= 1) {
      let mismatches = 0;
      let totalChars = 0;
      let ok = true;
      for (let j = 0; j < k; j += 1) {
        const pTok = prevWin[pLen - k + j];
        const nTok = nextWin[nextStartOffset + j];
        totalChars += nTok.norm.length;
        if (pTok.norm === nTok.norm) continue;
        if (allowSingleMismatch && k >= 7 && pTok.folded === nTok.folded) {
          continue;
        }
        if (allowSingleMismatch && k >= 7 && mismatches < 1 && j > 0 && j < k - 1) {
          mismatches += 1;
          continue;
        }
        ok = false;
        break;
      }
      if (!ok || totalChars < minChars) continue;
      const lastNextTok = nextWin[nextStartOffset + k - 1];
      const lastPrevTok = prevWin[pLen - 1];
      const nextCutIndex = advancePastClosingPunctuation(nextText, lastNextTok.end);
      const prevTail = prevText.slice(lastPrevTok.end).trimStart();
      const matchedMidSentence = !/^[.!?…。！？]/.test(prevTail);
      return { nextCutIndex, matchedLen: k, matchedMidSentence };
    }
    return null;
  };

  // 1) Exact suffix-prefix match (handles paragraphs on a single line cleanly)
  const exact = tryMatch(0, 0, false, 3, 12);
  if (exact) return { nextCutIndex: exact.nextCutIndex, matchedMidSentence: exact.matchedMidSentence };

  // 2) Allow 1 sliced/noisy token right at either image edge
  const skipNextEdge = tryMatch(0, 1, false, 4, 16);
  if (skipNextEdge) {
    return { nextCutIndex: skipNextEdge.nextCutIndex, matchedMidSentence: skipNextEdge.matchedMidSentence };
  }
  const skipPrevEdge = tryMatch(1, 0, false, 4, 16);
  if (skipPrevEdge) {
    return { nextCutIndex: skipPrevEdge.nextCutIndex, matchedMidSentence: skipPrevEdge.matchedMidSentence };
  }

  // 3) Allow 1 OCR diacritic/typo difference inside a longer overlap (>= 7 words)
  const fuzzy = tryMatch(0, 0, true, 7, 28)
    || tryMatch(0, 1, true, 7, 28)
    || tryMatch(1, 0, true, 7, 28);
  if (fuzzy) return { nextCutIndex: fuzzy.nextCutIndex, matchedMidSentence: fuzzy.matchedMidSentence };

  return null;
}

function trimMixedParaphraseOverlap(prevText: string, nextText: string): string {
  const prevTailTokens = tokenizeForOverlap(prevText).slice(-80);
  if (prevTailTokens.length < 5) return nextText;
  const prevWordSet = new Set(
    prevTailTokens.map((t) => t.folded).filter((w) => w.length >= 2),
  );
  if (prevWordSet.size < 4) return nextText;

  // Split leading sentences in nextText while preserving offsets
  const sentenceRegex = /[^.!?…。！？]+(?:[.!?…。！？]["”’»)\]]*|\n+|$)/g;
  let match: RegExpExecArray | null;
  let cutIndex = 0;
  let sentencesChecked = 0;
  while ((match = sentenceRegex.exec(nextText)) !== null && sentencesChecked < 4) {
    const rawSentence = match[0];
    const trimmed = rawSentence.trim();
    if (!trimmed) {
      cutIndex = match.index + rawSentence.length;
      continue;
    }
    sentencesChecked += 1;
    const words = tokenizeForOverlap(trimmed)
      .map((t) => t.folded)
      .filter((w) => w.length >= 2);
    if (words.length < 4) break;
    const uniqueWords = Array.from(new Set(words));
    let shared = 0;
    for (const w of uniqueWords) {
      if (prevWordSet.has(w)) shared += 1;
    }
    const containment = shared / uniqueWords.length;
    if ((shared >= 5 && containment >= 0.55) || (uniqueWords.length >= 4 && containment >= 0.7)) {
      cutIndex = match.index + rawSentence.length;
      continue;
    }
    break;
  }

  return cutIndex > 0 ? nextText.slice(cutIndex).trim() : nextText;
}

export function mergeOverlappingOcrBands(
  bandTexts: string[],
  options?: { hasMixedParaphrase?: boolean },
): string {
  const cleanedBands = bandTexts
    .map((text) => String(text || '').replace(/\[EMPTY_PAGE\]/gi, '').trim())
    .filter(Boolean);
  if (cleanedBands.length === 0) return '';
  if (cleanedBands.length === 1) return cleanedBands[0];

  let merged = cleanedBands[0];
  for (let b = 1; b < cleanedBands.length; b += 1) {
    const prevLines = merged.split(/\r?\n/);
    const nextLines = cleanedBands[b].split(/\r?\n/);

    const prevNonEmpty: Array<{ idx: number; norm: string }> = [];
    for (let i = prevLines.length - 1; i >= 0 && prevNonEmpty.length < 4; i -= 1) {
      const norm = normalizeBandOverlapLine(prevLines[i]);
      if (norm) prevNonEmpty.unshift({ idx: i, norm });
    }
    const nextNonEmpty: Array<{ idx: number; norm: string }> = [];
    for (let i = 0; i < nextLines.length && nextNonEmpty.length < 4; i += 1) {
      const norm = normalizeBandOverlapLine(nextLines[i]);
      if (norm) nextNonEmpty.push({ idx: i, norm });
    }

    let dropNextUpToLine = -1;
    const maxCheck = Math.min(prevNonEmpty.length, nextNonEmpty.length);
    for (let k = maxCheck; k >= 1; k -= 1) {
      let allMatch = true;
      for (let j = 0; j < k; j += 1) {
        const pNorm = prevNonEmpty[prevNonEmpty.length - k + j].norm;
        const nNorm = nextNonEmpty[j].norm;
        if (pNorm === nNorm) continue;
        if (
          k === 1 &&
          Math.min(pNorm.length, nNorm.length) >= 18 &&
          (pNorm.includes(nNorm) || nNorm.includes(pNorm))
        ) {
          continue;
        }
        allMatch = false;
        break;
      }
      if (allMatch) {
        dropNextUpToLine = nextNonEmpty[k - 1].idx;
        break;
      }
    }

    let dedupedNext = dropNextUpToLine >= 0
      ? nextLines.slice(dropNextUpToLine + 1).join('\n').trim()
      : cleanedBands[b];
    let joinedMidParagraph = false;

    if (dropNextUpToLine < 0) {
      const wordOverlap = findWordLevelOverlapCut(merged, cleanedBands[b]);
      if (wordOverlap) {
        dedupedNext = cleanedBands[b].slice(wordOverlap.nextCutIndex).trim();
        joinedMidParagraph = wordOverlap.matchedMidSentence;
      } else if (options?.hasMixedParaphrase) {
        dedupedNext = trimMixedParaphraseOverlap(merged, cleanedBands[b]);
      }
    }

    if (dedupedNext) {
      const mergedTrimmed = merged.trimEnd();
      const endsWithBrokenHyphen = /[^\s\-–—][-\u00AD]$/.test(mergedTrimmed);
      const startsWithLowercase = /^[a-zà-ỹđ]/u.test(dedupedNext);
      const startsWithContinuationPunct = /^[,;:.)\]}]/u.test(dedupedNext);
      const endsWithSentencePunct = /[.!?…。！？]["”’»\)\]]*$/.test(mergedTrimmed);
      const endsWithClausePunct = /[,;]$/.test(mergedTrimmed);

      if (endsWithBrokenHyphen && startsWithLowercase) {
        merged = `${mergedTrimmed.slice(0, -1)}${dedupedNext}`;
      } else if (
        joinedMidParagraph && !endsWithSentencePunct
      ) {
        merged = `${mergedTrimmed} ${dedupedNext}`;
      } else if (
        !endsWithSentencePunct &&
        (startsWithLowercase || startsWithContinuationPunct || endsWithClausePunct)
      ) {
        merged = `${mergedTrimmed} ${dedupedNext}`;
      } else {
        merged = `${merged}\n\n${dedupedNext}`;
      }
    }
  }
  return merged.trim();
}

export interface TrailingParagraphCarry {
  pageNumber: number;
  text: string;
}

export interface SplitTrailingParagraphResult {
  headText: string;
  headPageMap: Array<number | null>;
  carry: TrailingParagraphCarry | null;
}

const COMPLETE_SENTENCE_TAIL_REGEX = /[.!?…。！？]["”’»\)\]]*$/;

/**
 * When a scanned PDF unit/batch ends mid-sentence before the next page, hold back the trailing
 * incomplete paragraph (only when earlier paragraphs exist in the same batch) so it can be merged
 * intact with the start of the next batch/unit.
 */
export function splitTrailingPartialParagraph(
  text: string,
  pageMap: Array<number | null>,
  options: { isLastSegment: boolean; fallbackPageNumber: number },
): SplitTrailingParagraphResult {
  if (options.isLastSegment || !text.trim()) {
    return { headText: text, headPageMap: pageMap, carry: null };
  }
  let trimmedEnd = text.length;
  while (trimmedEnd > 0 && /\s/.test(text[trimmedEnd - 1])) trimmedEnd -= 1;
  const trimmedText = text.slice(0, trimmedEnd);
  if (!trimmedText || COMPLETE_SENTENCE_TAIL_REGEX.test(trimmedText)) {
    return { headText: text, headPageMap: pageMap, carry: null };
  }

  const breakIndex = trimmedText.lastIndexOf('\n\n');
  if (breakIndex <= 0) {
    return { headText: text, headPageMap: pageMap, carry: null };
  }

  let headEnd = breakIndex;
  while (headEnd > 0 && /\s/.test(trimmedText[headEnd - 1])) headEnd -= 1;
  let tailStart = breakIndex + 2;
  while (tailStart < trimmedEnd && /\s/.test(trimmedText[tailStart])) tailStart += 1;

  if (headEnd <= 0 || tailStart >= trimmedEnd) {
    return { headText: text, headPageMap: pageMap, carry: null };
  }

  const tailText = trimmedText.slice(tailStart);
  let tailPageNumber: number | null = null;
  for (let i = tailStart; i < trimmedEnd; i += 1) {
    if (pageMap[i]) {
      tailPageNumber = pageMap[i];
      break;
    }
  }
  if (!tailPageNumber) {
    tailPageNumber = options.fallbackPageNumber;
  }

  return {
    headText: trimmedText.slice(0, headEnd),
    headPageMap: pageMap.slice(0, headEnd),
    carry: {
      pageNumber: tailPageNumber,
      text: tailText,
    },
  };
}

export async function runPdfOcrWithRecitationFallback(params: {
  pageNumber: number;
  totalPages: number;
  abortSignal?: AbortSignal;
  priority?: 'playback' | 'prefetch' | 'interactive' | 'normal' | 'background';
  preferBandsFirst?: boolean;
  preferParaphraseFirst?: boolean;
  preferDirectParaphrase?: boolean;
  bandResultCache?: Map<string, PdfOcrBandMemoEntry>;
  onStatus?: (message: string) => void;
  renderedFull?: PdfOcrRenderedImage;
  renderFullFn: () => Promise<PdfOcrRenderedImage>;
  renderBandsFn: (
    bands: PdfOcrImageBand[],
    fullImage?: PdfOcrRenderedImage,
  ) => Promise<PdfOcrRenderedImage[]>;
  ocrPageFn: (callParams: PdfOcrCallParams) => Promise<{ text: string }>;
  onRenderComplete?: (info: { phase: 'full' | 'bands'; durationMs: number; totalBytes: number }) => void;
  onFullPageRecitationBlocked?: () => void;
  onParaphraseRequired?: () => void;
  onSplitTriggered?: () => void;
  onRecovered?: (info: {
    usedFallback: 'bands' | 'paraphrase';
    hadBlockedSubBand: boolean;
    outputChars: number;
    durationMs: number;
  }) => void;
  onSkipped?: () => void;
}): Promise<PdfOcrFallbackResult> {
  if (params.abortSignal?.aborted) {
    throw new DOMException('Đã hủy nhận diện chữ trang scan.', 'AbortError');
  }

  let fullImage = params.renderedFull;
  let fullPageFailedReason: 'recitation' | 'timeout' | null = null;
  const shouldTryFullPageParaphraseFirst = Boolean(params.preferDirectParaphrase);
  const shouldTryFullPage = shouldTryFullPageParaphraseFirst || !params.preferBandsFirst;

  if (shouldTryFullPage) {
    if (!fullImage) {
      const renderStart = Date.now();
      fullImage = await params.renderFullFn();
      params.onRenderComplete?.({
        phase: 'full',
        durationMs: Math.max(0, Date.now() - renderStart),
        totalBytes: fullImage.base64.length,
      });
    }
    if (params.abortSignal?.aborted) {
      throw new DOMException('Đã hủy nhận diện chữ trang scan.', 'AbortError');
    }

    try {
      const fullResult = await params.ocrPageFn({
        imageBase64: fullImage.base64,
        imageMimeType: fullImage.mimeType,
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
        abortSignal: params.abortSignal,
        priority: params.priority,
        ...(shouldTryFullPageParaphraseFirst
          ? { paraphraseMode: true, paraphraseDepth: 'natural' as const }
          : {}),
      });
      if (shouldTryFullPageParaphraseFirst) {
        return {
          text: (fullResult.text || '').trim(),
          usedFallback: 'paraphrase',
          usedParaphrase: true,
        };
      }
      return { text: (fullResult.text || '').trim(), usedParaphrase: false };
    } catch (error) {
      if (params.abortSignal?.aborted) {
        throw error;
      }
      const isTimeout = /timeout|deadline|timed\s*out/i.test(
        error instanceof Error ? error.message : String(error),
      );
      if (isRecitationBlockedError(error)) {
        fullPageFailedReason = 'recitation';
      } else if (isTimeout) {
        fullPageFailedReason = 'timeout';
      } else {
        throw error;
      }
      params.onFullPageRecitationBlocked?.();
    }
  }

  // Tier 2: chia đôi trang theo chiều ngang đúng 1 lần duy nhất
  const fallbackStart = Date.now();
  params.onSplitTriggered?.();
  params.onStatus?.(
    fullPageFailedReason === 'timeout'
      ? `Trang ${params.pageNumber}/${params.totalPages} phản hồi chậm, đang chia đôi trang để nhận diện nhanh hơn…`
      : `Trang ${params.pageNumber}/${params.totalPages} bị hạn chế trích dẫn, đang chia đôi trang để nhận diện…`,
  );
  const bandRenderStart = Date.now();
  const halfImages = await params.renderBandsFn(DEFAULT_OCR_HALF_BANDS, fullImage);
  params.onRenderComplete?.({
    phase: 'bands',
    durationMs: Math.max(0, Date.now() - bandRenderStart),
    totalBytes: halfImages.reduce((sum, img) => sum + (img?.base64?.length || 0), 0),
  });
  if (params.abortSignal?.aborted) {
    throw new DOMException('Đã hủy nhận diện chữ trang scan.', 'AbortError');
  }

  interface HalfBandOutcome {
    text: string;
    usedParaphrase: boolean;
    blocked: boolean;
  }

  const saveBandMemo = (cacheKey: string, entry: PdfOcrBandMemoEntry) => {
    const cache = params.bandResultCache;
    if (!cache || !entry.text) return;
    if (cache.has(cacheKey)) cache.delete(cacheKey);
    cache.set(cacheKey, entry);
    while (cache.size > MAX_OCR_BAND_MEMO_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  };

  const clearPageBandMemo = () => {
    const cache = params.bandResultCache;
    if (!cache) return;
    for (let idx = 0; idx < DEFAULT_OCR_HALF_BANDS.length; idx += 1) {
      cache.delete(`${params.pageNumber}::section ${idx + 1}/2`);
    }
  };

  const processHalf = async (halfIdx: number): Promise<HalfBandOutcome> => {
    if (params.abortSignal?.aborted) {
      throw new DOMException('Đã hủy nhận diện chữ trang scan.', 'AbortError');
    }
    const halfImg = halfImages[halfIdx];
    if (!halfImg?.base64 || halfImg.isBlank) {
      return { text: '', usedParaphrase: false, blocked: false };
    }
    const partLabel = `section ${halfIdx + 1}/2`;
    const memoKey = `${params.pageNumber}::${partLabel}`;
    const cachedBand = params.bandResultCache?.get(memoKey);
    if (cachedBand && cachedBand.text) {
      return {
        text: cachedBand.text,
        usedParaphrase: cachedBand.usedParaphrase,
        blocked: false,
      };
    }
    if (!params.preferParaphraseFirst) {
      try {
        const halfRes = await params.ocrPageFn({
          imageBase64: halfImg.base64,
          imageMimeType: halfImg.mimeType,
          pageNumber: params.pageNumber,
          totalPages: params.totalPages,
          abortSignal: params.abortSignal,
          priority: params.priority,
          bandHint: partLabel,
        });
        const cleanText = halfRes.text?.trim() || '';
        saveBandMemo(memoKey, { text: cleanText, usedParaphrase: false });
        return {
          text: cleanText,
          usedParaphrase: false,
          blocked: false,
        };
      } catch (error) {
        if (params.abortSignal?.aborted || !isRecitationBlockedError(error)) {
          throw error;
        }
      }
    }

    // Tầng 1 & 2 trên nửa trang: diễn đạt tự nhiên, nếu vẫn dính bản quyền nặng thì nâng lên diễn đạt sâu hơn 1 lượt
    const startDepth: CopyrightRewriteDepth =
      shouldTryFullPageParaphraseFirst && fullPageFailedReason === 'recitation' ? 'deep' : 'natural';
    const depthSequence: CopyrightRewriteDepth[] = startDepth === 'deep' ? ['deep'] : ['natural', 'deep'];
    for (const depth of depthSequence) {
      try {
        const paraRes = await params.ocrPageFn({
          imageBase64: halfImg.base64,
          imageMimeType: halfImg.mimeType,
          pageNumber: params.pageNumber,
          totalPages: params.totalPages,
          abortSignal: params.abortSignal,
          priority: params.priority,
          paraphraseMode: true,
          paraphraseDepth: depth,
          bandHint: partLabel,
        });
        const cleanText = paraRes.text?.trim() || '';
        saveBandMemo(memoKey, { text: cleanText, usedParaphrase: true });
        return {
          text: cleanText,
          usedParaphrase: true,
          blocked: false,
        };
      } catch (paraError) {
        if (params.abortSignal?.aborted || !isRecitationBlockedError(paraError)) {
          throw paraError;
        }
      }
    }
    return { text: '', usedParaphrase: true, blocked: true };
  };

  const outcomes = await Promise.all(
    DEFAULT_OCR_HALF_BANDS.map((_, halfIdx) => processHalf(halfIdx)),
  );
  const collectedBands = outcomes.map((o) => o.text).filter(Boolean);
  const usedFallback: 'bands' | 'paraphrase' = outcomes.some((o) => o.usedParaphrase)
    ? 'paraphrase'
    : 'bands';
  const hadBlockedSubBand = outcomes.some((o) => o.blocked);
  const nonEmptyOutcomes = outcomes.filter((o) => o.text);
  const hasMixedParaphrase =
    nonEmptyOutcomes.length >= 2 &&
    nonEmptyOutcomes.some((o) => o.usedParaphrase) &&
    nonEmptyOutcomes.some((o) => !o.usedParaphrase);

  const mergedText = mergeOverlappingOcrBands(collectedBands, { hasMixedParaphrase });
  clearPageBandMemo();
  if (usedFallback === 'paraphrase') {
    params.onParaphraseRequired?.();
  }
  if (mergedText) {
    params.onRecovered?.({
      usedFallback,
      hadBlockedSubBand,
      outputChars: mergedText.length,
      durationMs: Math.max(0, Date.now() - fallbackStart),
    });
    return { text: mergedText, usedFallback, usedParaphrase: usedFallback === 'paraphrase' };
  }

  if (hadBlockedSubBand) {
    params.onSkipped?.();
    return { text: '', blockedReason: 'RECITATION', usedFallback: 'skipped', usedParaphrase: true };
  }

  return { text: '', usedParaphrase: usedFallback === 'paraphrase' };
}

export interface PdfUnitPageExtraction {
  text: string;
  usedLiveOcr: boolean;
  isScannedOcr: boolean;
  cacheMiss?: boolean;
}

export interface CollectPdfTextUnitPagesParams {
  anchorPage: number;
  direction: -1 | 1;
  totalPages: number;
  ocrPriority: 'playback' | 'prefetch' | 'background';
  maxOcrProbePages?: number;
  isSkippedFrontMatterPage?: (pageNumber: number) => boolean;
  isNonBodyPage?: (text: string) => boolean;
  signal?: AbortSignal;
  extractPage: (
    pageNumber: number,
    options: { allowOcr: boolean; cachedOnly?: boolean },
  ) => Promise<PdfUnitPageExtraction>;
}

export interface CollectPdfTextUnitPagesResult {
  firstNonEmptyPage: number;
  collectedPages: number[];
  skippedPages: Set<number>;
  usedLiveOcr: boolean;
  usedScannedOcr: boolean;
  ocrProbeCount: number;
}

export async function collectPdfTextUnitPages(
  params: CollectPdfTextUnitPagesParams,
): Promise<CollectPdfTextUnitPagesResult | null> {
  const {
    anchorPage,
    direction,
    totalPages,
    ocrPriority,
    signal,
    extractPage,
  } = params;
  if (totalPages < 1 || anchorPage < 1 || anchorPage > totalPages) return null;

  const maxOcrProbePages = params.maxOcrProbePages ?? 12;
  const isSkippedFrontMatter = params.isSkippedFrontMatterPage ?? (() => false);
  const isNonBodyPage = params.isNonBodyPage ?? (() => false);
  const checkAborted = () => {
    if (signal?.aborted) {
      throw new DOMException('Đã hủy đọc nội dung PDF.', 'AbortError');
    }
  };

  let ocrProbeCount = 0;
  let usedLiveOcr = false;
  let usedScannedOcr = false;
  const skippedPages = new Set<number>();

  let firstNonEmptyPage = anchorPage;
  let firstPageText = '';
  while (firstNonEmptyPage >= 1 && firstNonEmptyPage <= totalPages) {
    checkAborted();
    if (firstNonEmptyPage <= 25 && isSkippedFrontMatter(firstNonEmptyPage)) {
      skippedPages.add(firstNonEmptyPage);
      firstNonEmptyPage += direction;
      continue;
    }
    const probeResult = await extractPage(firstNonEmptyPage, { allowOcr: true });
    if (probeResult.usedLiveOcr) {
      usedLiveOcr = true;
      ocrProbeCount += 1;
    }
    if (probeResult.isScannedOcr) {
      usedScannedOcr = true;
    }
    const probe = probeResult.text;
    if (probe.trim().length > 0 && !isNonBodyPage(probe)) {
      firstPageText = probe;
      break;
    }
    skippedPages.add(firstNonEmptyPage);
    if (ocrProbeCount >= maxOcrProbePages) {
      return null;
    }
    firstNonEmptyPage += direction;
  }

  if (firstNonEmptyPage < 1 || firstNonEmptyPage > totalPages || !firstPageText) {
    return null;
  }

  const isScannedUnit = usedLiveOcr || usedScannedOcr;
  const collectedPages: number[] = [firstNonEmptyPage];
  let roughLength = firstPageText.length;

  const appendCollectedPage = (pageNumber: number, textLen: number) => {
    if (direction > 0) collectedPages.push(pageNumber);
    else collectedPages.unshift(pageNumber);
    roughLength += textLen;
  };

  if (!isScannedUnit) {
    const maxPagesPerUnit = 6;
    const targetRawChars = 4800;
    let probePage = firstNonEmptyPage + direction;
    while (
      collectedPages.length < maxPagesPerUnit &&
      roughLength < targetRawChars &&
      probePage >= 1 &&
      probePage <= totalPages
    ) {
      checkAborted();
      if (probePage <= 25 && isSkippedFrontMatter(probePage)) {
        skippedPages.add(probePage);
        probePage += direction;
        continue;
      }
      const nextResult = await extractPage(probePage, { allowOcr: true });
      if (nextResult.usedLiveOcr) {
        usedLiveOcr = true;
        ocrProbeCount += 1;
      }
      if (nextResult.isScannedOcr) {
        usedScannedOcr = true;
      }
      const raw = nextResult.text;
      if (!raw.trim() || isNonBodyPage(raw)) {
        skippedPages.add(probePage);
        probePage += direction;
        continue;
      }
      appendCollectedPage(probePage, raw.length);
      probePage += direction;
    }
  } else if (ocrPriority === 'playback') {
    // Với lúc mới bấm Play: ưu tiên phát nhanh nhất có thể.
    // Nếu trang đầu quá ngắn (< 600 ký tự), cho phép OCR thêm tối đa 1 trang.
    // Nếu đã >= 600 ký tự, chỉ ghép thêm các trang ĐÃ CÓ SẴN trong cache OCR (0ms chờ live OCR).
    if (firstPageText.length < 600) {
      let probePage = firstNonEmptyPage + direction;
      while (
        collectedPages.length < 2 &&
        roughLength < 1200 &&
        ocrProbeCount < maxOcrProbePages &&
        probePage >= 1 &&
        probePage <= totalPages
      ) {
        checkAborted();
        if (probePage <= 25 && isSkippedFrontMatter(probePage)) {
          skippedPages.add(probePage);
          probePage += direction;
          continue;
        }
        const nextResult = await extractPage(probePage, { allowOcr: true });
        if (nextResult.usedLiveOcr) {
          usedLiveOcr = true;
          ocrProbeCount += 1;
        }
        if (nextResult.isScannedOcr) {
          usedScannedOcr = true;
        }
        const raw = nextResult.text;
        if (!raw.trim() || isNonBodyPage(raw)) {
          skippedPages.add(probePage);
          probePage += direction;
          continue;
        }
        appendCollectedPage(probePage, raw.length);
        probePage += direction;
      }
    } else {
      const maxCachedPages = 5;
      const targetCachedChars = 6800;
      const softMaxChars = 8600;
      let probePage = firstNonEmptyPage + direction;
      while (
        collectedPages.length < maxCachedPages &&
        roughLength < targetCachedChars &&
        probePage >= 1 &&
        probePage <= totalPages
      ) {
        checkAborted();
        if (probePage <= 25 && isSkippedFrontMatter(probePage)) {
          skippedPages.add(probePage);
          probePage += direction;
          continue;
        }
        const nextResult = await extractPage(probePage, { allowOcr: false, cachedOnly: true });
        if (nextResult.cacheMiss) break;
        const raw = nextResult.text;
        if (!raw.trim() || isNonBodyPage(raw)) {
          skippedPages.add(probePage);
          probePage += direction;
          continue;
        }
        if (roughLength >= 5600 && roughLength + raw.length > softMaxChars) {
          break;
        }
        appendCollectedPage(probePage, raw.length);
        probePage += direction;
      }
    }
  } else {
    // Chế độ prefetch / background khi nghe liên tục: gom tối đa 6 trang (~6.800 ký tự ≈ 1.100–1.300 từ)
    // và OCR song song theo lô (tối đa 2 trang đồng thời = tối đa 4 luồng nửa trang) để tránh nghẽn burst 503/timeout.
    const maxPagesPerUnit = 6;
    const targetRawChars = 6800;
    const softMaxRawChars = 8600;
    const minBeforeSoftStop = 5600;
    const batchConcurrency = 2;
    let probePage = firstNonEmptyPage + direction;
    let hitSoftCap = false;

    while (
      !hitSoftCap &&
      collectedPages.length < maxPagesPerUnit &&
      roughLength < targetRawChars &&
      ocrProbeCount < maxOcrProbePages &&
      probePage >= 1 &&
      probePage <= totalPages
    ) {
      checkAborted();
      const avgCharsPerPage = Math.max(850, Math.round(roughLength / collectedPages.length));
      const remainingTarget = Math.max(0, targetRawChars - roughLength);
      const pageRoom = maxPagesPerUnit - collectedPages.length;
      const probeBudget = maxOcrProbePages - ocrProbeCount;
      const neededPages = Math.min(
        pageRoom,
        probeBudget,
        Math.max(1, Math.ceil(remainingTarget / avgCharsPerPage)),
      );

      const candidates: number[] = [];
      while (candidates.length < neededPages && probePage >= 1 && probePage <= totalPages) {
        if (probePage <= 25 && isSkippedFrontMatter(probePage)) {
          skippedPages.add(probePage);
          probePage += direction;
          continue;
        }
        candidates.push(probePage);
        probePage += direction;
      }
      if (!candidates.length) break;

      const results = new Array<PdfUnitPageExtraction>(candidates.length);
      for (let offset = 0; offset < candidates.length; offset += batchConcurrency) {
        checkAborted();
        const slice = candidates.slice(offset, offset + batchConcurrency);
        const sliceResults = await Promise.all(
          slice.map((pageNumber) => extractPage(pageNumber, { allowOcr: true })),
        );
        for (let j = 0; j < sliceResults.length; j += 1) {
          results[offset + j] = sliceResults[j];
        }
      }

      for (let i = 0; i < candidates.length; i += 1) {
        const candidatePage = candidates[i];
        const nextResult = results[i];
        if (nextResult.usedLiveOcr) {
          usedLiveOcr = true;
          ocrProbeCount += 1;
        }
        if (nextResult.isScannedOcr) {
          usedScannedOcr = true;
        }
        const raw = nextResult.text;
        if (!raw.trim() || isNonBodyPage(raw)) {
          skippedPages.add(candidatePage);
          continue;
        }
        if (roughLength >= minBeforeSoftStop && roughLength + raw.length > softMaxRawChars) {
          hitSoftCap = true;
          break;
        }
        appendCollectedPage(candidatePage, raw.length);
      }
    }
  }

  return {
    firstNonEmptyPage,
    collectedPages,
    skippedPages,
    usedLiveOcr,
    usedScannedOcr,
    ocrProbeCount,
  };
}

export interface PdfPageEstimateSample {
  pageNumber: number;
  speakableChars: number;
  wordCount: number;
  cachedOcrWordCount?: number;
}

export interface PdfAudioBookChunkEstimate {
  totalPages: number;
  totalChunks: number;
  startChunkIndex: number;
  scannedPagesEstimate: number;
  isEstimate: true;
}

export function computePdfChunkEstimateFromPageStats(params: {
  totalPages: number;
  samples: PdfPageEstimateSample[];
  currentPage?: number;
  targetWordsPerChunk?: number;
}): PdfAudioBookChunkEstimate {
  const totalPages = Math.max(0, Math.floor(params.totalPages));
  const samples = params.samples;
  if (totalPages === 0 || samples.length === 0) {
    return {
      totalPages,
      totalChunks: 0,
      startChunkIndex: 0,
      scannedPagesEstimate: 0,
      isEstimate: true,
    };
  }

  const targetWords = Math.max(100, Math.floor(params.targetWordsPerChunk || 1200));
  let textOrCachedSamples = 0;
  const bodyPageWordCounts: number[] = [];

  for (const sample of samples) {
    const cachedWords = Math.max(0, sample.cachedOcrWordCount || 0);
    if (sample.speakableChars >= 120) {
      textOrCachedSamples += 1;
      if (sample.wordCount >= 40) bodyPageWordCounts.push(sample.wordCount);
    } else if (cachedWords > 0) {
      textOrCachedSamples += 1;
      if (cachedWords >= 40) bodyPageWordCounts.push(cachedWords);
    }
  }

  const avgBodyWords = bodyPageWordCounts.length > 0
    ? bodyPageWordCounts.reduce((sum, count) => sum + count, 0) / bodyPageWordCounts.length
    : 300;
  const isMostlyScanned = textOrCachedSamples / samples.length < 0.5;
  const fallbackScannedPageWords = Math.max(80, Math.round(avgBodyWords));

  let sampledWordsTotal = 0;
  let scannedSamples = 0;
  let wordsBeforeCurrent = 0;
  const clampedCurrentPage = Math.min(totalPages, Math.max(1, Math.floor(params.currentPage || 1)));
  const allPagesInspected = samples.length >= totalPages;

  for (const sample of samples) {
    const cachedWords = Math.max(0, sample.cachedOcrWordCount || 0);
    let pageWords = 0;
    if (sample.speakableChars >= 120) {
      pageWords = Math.max(0, sample.wordCount);
    } else if (cachedWords > 0) {
      pageWords = cachedWords;
    } else if (isMostlyScanned) {
      pageWords = fallbackScannedPageWords;
      scannedSamples += 1;
    } else {
      pageWords = Math.max(0, sample.wordCount);
    }
    sampledWordsTotal += pageWords;
    if (allPagesInspected && sample.pageNumber < clampedCurrentPage) {
      wordsBeforeCurrent += pageWords;
    }
  }

  const avgWordsPerSample = sampledWordsTotal / samples.length;
  const estimatedTotalWords = allPagesInspected
    ? sampledWordsTotal
    : avgWordsPerSample * totalPages;
  const totalChunks = estimatedTotalWords > 0
    ? Math.max(1, Math.round(estimatedTotalWords / targetWords))
    : Math.max(1, Math.round((totalPages * 300) / targetWords));
  const scannedPagesEstimate = Math.round((scannedSamples / samples.length) * totalPages);

  let startChunkIndex = 0;
  if (clampedCurrentPage > 1 && totalChunks > 1) {
    const ratio = allPagesInspected && sampledWordsTotal > 0
      ? wordsBeforeCurrent / sampledWordsTotal
      : (clampedCurrentPage - 1) / Math.max(1, totalPages);
    startChunkIndex = Math.min(totalChunks - 1, Math.max(0, Math.floor(ratio * totalChunks)));
  }

  return {
    totalPages,
    totalChunks,
    startChunkIndex,
    scannedPagesEstimate,
    isEstimate: true,
  };
}


