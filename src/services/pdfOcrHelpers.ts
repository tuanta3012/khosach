export interface PdfOcrImageBand {
  startRatio: number;
  endRatio: number;
}

export interface PdfOcrRenderedImage {
  base64: string;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface PdfOcrFallbackResult {
  text: string;
  blockedReason?: 'RECITATION';
  usedFallback?: 'bands' | 'paraphrase' | 'skipped';
}

export interface PdfOcrCallParams {
  imageBase64: string;
  imageMimeType?: 'image/jpeg' | 'image/png';
  pageNumber: number;
  totalPages: number;
  abortSignal?: AbortSignal;
  priority?: 'playback' | 'prefetch' | 'interactive' | 'normal' | 'background';
  paraphraseMode?: boolean;
  bandHint?: string;
}

export const DEFAULT_OCR_HALF_BANDS: PdfOcrImageBand[] = [
  { startRatio: 0, endRatio: 0.54 },
  { startRatio: 0.46, endRatio: 1 },
];

export function isRecitationBlockedError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const rec = error as { contentBlockedReason?: unknown; message?: unknown; cause?: unknown };
    if (String(rec.contentBlockedReason || '').toUpperCase() === 'RECITATION') {
      return true;
    }
    const msg = typeof rec.message === 'string' ? rec.message : '';
    if (/recitation|trùng khớp tài liệu bản quyền|bản quyền\/trích dẫn/i.test(msg)) {
      return true;
    }
    if (rec.cause && rec.cause !== error) {
      return isRecitationBlockedError(rec.cause);
    }
  }
  return /recitation|trùng khớp tài liệu bản quyền|bản quyền\/trích dẫn/i.test(String(error));
}

function normalizeBandOverlapLine(line: string): string {
  return String(line || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function mergeOverlappingOcrBands(bandTexts: string[]): string {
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

    const dedupedNext = dropNextUpToLine >= 0
      ? nextLines.slice(dropNextUpToLine + 1).join('\n').trim()
      : cleanedBands[b];
    if (dedupedNext) {
      merged = `${merged}\n\n${dedupedNext}`;
    }
  }
  return merged.trim();
}

export async function runPdfOcrWithRecitationFallback(params: {
  pageNumber: number;
  totalPages: number;
  abortSignal?: AbortSignal;
  priority?: 'playback' | 'prefetch' | 'interactive' | 'normal' | 'background';
  onStatus?: (message: string) => void;
  renderedFull?: PdfOcrRenderedImage;
  renderFullFn: () => Promise<PdfOcrRenderedImage>;
  renderBandsFn: (
    bands: PdfOcrImageBand[],
    fullImage?: PdfOcrRenderedImage,
  ) => Promise<PdfOcrRenderedImage[]>;
  ocrPageFn: (callParams: PdfOcrCallParams) => Promise<{ text: string }>;
  onRenderComplete?: (info: { phase: 'full' | 'bands'; durationMs: number; totalBytes: number }) => void;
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
    });
    return { text: (fullResult.text || '').trim() };
  } catch (error) {
    if (params.abortSignal?.aborted || !isRecitationBlockedError(error)) {
      throw error;
    }
  }

  // Tier 2: chia đôi trang theo chiều ngang đúng 1 lần duy nhất
  const fallbackStart = Date.now();
  params.onSplitTriggered?.();
  params.onStatus?.(
    `Trang ${params.pageNumber}/${params.totalPages} bị hạn chế trích dẫn, đang chia đôi trang để nhận diện…`,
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

  const processHalf = async (halfIdx: number): Promise<HalfBandOutcome> => {
    if (params.abortSignal?.aborted) {
      throw new DOMException('Đã hủy nhận diện chữ trang scan.', 'AbortError');
    }
    const halfImg = halfImages[halfIdx];
    if (!halfImg?.base64) {
      return { text: '', usedParaphrase: false, blocked: false };
    }
    const partLabel = `section ${halfIdx + 1}/2`;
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
      return {
        text: halfRes.text?.trim() || '',
        usedParaphrase: false,
        blocked: false,
      };
    } catch (error) {
      if (params.abortSignal?.aborted || !isRecitationBlockedError(error)) {
        throw error;
      }
    }

    // Không chia nhỏ ảnh thêm lần nữa; thử diễn đạt lại trực tiếp trên nửa trang bị chặn
    try {
      const paraRes = await params.ocrPageFn({
        imageBase64: halfImg.base64,
        imageMimeType: halfImg.mimeType,
        pageNumber: params.pageNumber,
        totalPages: params.totalPages,
        abortSignal: params.abortSignal,
        priority: params.priority,
        paraphraseMode: true,
        bandHint: partLabel,
      });
      return {
        text: paraRes.text?.trim() || '',
        usedParaphrase: true,
        blocked: false,
      };
    } catch (paraError) {
      if (params.abortSignal?.aborted || !isRecitationBlockedError(paraError)) {
        throw paraError;
      }
      return { text: '', usedParaphrase: true, blocked: true };
    }
  };

  const outcomes = await Promise.all(
    DEFAULT_OCR_HALF_BANDS.map((_, halfIdx) => processHalf(halfIdx)),
  );
  const collectedBands = outcomes.map((o) => o.text).filter(Boolean);
  const usedFallback: 'bands' | 'paraphrase' = outcomes.some((o) => o.usedParaphrase)
    ? 'paraphrase'
    : 'bands';
  const hadBlockedSubBand = outcomes.some((o) => o.blocked);

  const mergedText = mergeOverlappingOcrBands(collectedBands);
  if (mergedText) {
    params.onRecovered?.({
      usedFallback,
      hadBlockedSubBand,
      outputChars: mergedText.length,
      durationMs: Math.max(0, Date.now() - fallbackStart),
    });
    return { text: mergedText, usedFallback };
  }

  if (hadBlockedSubBand) {
    params.onSkipped?.();
    return { text: '', blockedReason: 'RECITATION', usedFallback: 'skipped' };
  }

  return { text: '' };
}
