import type { ReaderFormat } from '../services/bookReaderEngine';
import { isCopyrightRecitationError } from '../services/readerTtsCoordinator';
import { CopyrightRetryFailedError } from '../services/readerTtsService';
import {
  type BookLanguageCode,
  type LanguageOverrideMode,
  resolveEffectiveLanguageCode,
} from './languageDetection';
import { shouldTranslateForeignToVietnamese } from '../services/ttsTranslationService';

export function getReaderErrorMessage(error: unknown, format: ReaderFormat): string {
  const detail = error instanceof Error ? error.message : 'Lỗi không xác định.';
  if (/quyền truy cập|thư mục ebook|permission|SecurityException/i.test(detail)) {
    return `Không có quyền truy cập thư mục ebook. Hãy chọn lại thư mục trong Cài đặt rồi thử mở lại. (${detail})`;
  }
  if (/Không tìm thấy tệp|đã chọn không phải tệp|no longer exists/i.test(detail)) {
    return `Không tìm thấy tệp ebook trong thư mục đã chọn (có thể đã bị di chuyển hoặc đổi tên). (${detail})`;
  }
  if (/Quá thời gian|timeout|timed out/i.test(detail)) {
    return `Tải tệp ebook quá thời gian chờ. Hãy thử mở lại hoặc kiểm tra bộ nhớ thiết bị. (${detail})`;
  }
  if (format === 'pdf') {
    return `Không thể đọc tệp PDF. Hãy kiểm tra tệp có bị hỏng hoặc được bảo vệ hay không. (${detail})`;
  }
  if (format === 'epub') {
    return `Không thể đọc tệp EPUB. Hãy kiểm tra tệp có bị hỏng hoặc được bảo vệ hay không. (${detail})`;
  }
  return 'Định dạng ebook này chưa được hỗ trợ.';
}

export function formatAudioTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export type NativePlaybackSnapshotOutcome = 'ended' | 'active' | 'waiting';

export function getNativePlaybackSnapshotOutcome(
  state: 'idle' | 'loading' | 'playing' | 'paused',
): NativePlaybackSnapshotOutcome {
  if (state === 'idle') return 'ended';
  if (state === 'playing' || state === 'paused') return 'active';
  return 'waiting';
}

export type NativeActiveSnapshotDecision = 'ignore' | 'ended' | 'sync';

export function resolveNativeActivePlaybackSnapshot(
  snapshot: {
    state: 'idle' | 'loading' | 'playing' | 'paused';
    playbackId: string;
    endedPlaybackId?: string;
  },
  context: {
    activePlaybackId: string;
    sawPlaying: boolean;
    isDispatching: boolean;
    fallbackFromPlaybackId?: string | null;
    treatLoadingAfterPlayingAsEnded?: boolean;
  },
): NativeActiveSnapshotDecision {
  if (context.isDispatching) {
    if (
      context.fallbackFromPlaybackId &&
      snapshot.playbackId === context.fallbackFromPlaybackId
    ) {
      return 'ignore';
    }
    if (!snapshot.playbackId || snapshot.playbackId !== context.activePlaybackId) {
      return 'ignore';
    }
    if (snapshot.state === 'idle' || snapshot.state === 'loading') {
      return 'ignore';
    }
  }

  if (!snapshot.playbackId) {
    return getNativePlaybackSnapshotOutcome(snapshot.state) === 'ended' ? 'ended' : 'ignore';
  }
  if (snapshot.playbackId !== context.activePlaybackId) {
    return 'ended';
  }
  if (
    getNativePlaybackSnapshotOutcome(snapshot.state) === 'ended' ||
    snapshot.endedPlaybackId === context.activePlaybackId
  ) {
    return 'ended';
  }
  if (
    context.treatLoadingAfterPlayingAsEnded &&
    snapshot.state === 'loading' &&
    context.sawPlaying
  ) {
    return 'ended';
  }
  if (snapshot.state === 'playing' || snapshot.state === 'paused') {
    return 'sync';
  }
  return 'ignore';
}

export async function findNextNonEmptyPreparedUnit<
  TSource extends { id: string },
  TUnit extends { chunks: unknown[]; source: TSource; lastSourceId?: string },
>(options: {
  initialCursorSourceId: string;
  direction: -1 | 1;
  maxAttempts?: number;
  getAdjacentSource: (sourceId: string) => Promise<TSource | null>;
  prepareUnit: (source: TSource) => Promise<TUnit>;
  onEmptyUnit?: (source: TSource) => void;
}): Promise<TUnit | null> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 20);
  let cursorSourceId = options.initialCursorSourceId;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const source = await options.getAdjacentSource(cursorSourceId);
    if (!source) return null;
    const prepared = await options.prepareUnit(source);
    if (prepared.chunks.length > 0) {
      return prepared;
    }
    options.onEmptyUnit?.(source);
    const nextCursorId = options.direction > 0
      ? (prepared.lastSourceId ?? source.id)
      : source.id;
    if (nextCursorId === cursorSourceId) {
      return null;
    }
    cursorSourceId = nextCursorId;
  }
  return null;
}

export const READER_SCROLL_DRAG_THRESHOLD_PX = 8;
export const READER_TAP_JITTER_THRESHOLD_PX = 18;

export interface OnlineChunkSourceSpan {
  unitId: string;
  spineIndex: number;
  startOffset: number;
  endOffset: number;
  textLength?: number;
}

export interface OnlinePreparedChunkLike {
  unitId: string;
  startOffset: number;
  endOffset: number;
  locator?: string;
  sourceSpans?: OnlineChunkSourceSpan[];
}

export interface OnlinePreparedUnitLike {
  source: { id: string; text: string };
  chunks: OnlinePreparedChunkLike[];
}

export const DEFAULT_ONLINE_PLAYBACK_MS_PER_CHARACTER = 75;

const ONLINE_PACE_MAP_STORAGE_KEY = 'khosach_online_tts_ms_per_char_v1';

export function getBaseMsPerCharacterForLanguage(lang?: string): number {
  const clean = (lang || '').toLowerCase().trim().split(/[-_]/)[0];
  switch (clean) {
    case 'vi':
      return 75; // Thực đo log Gemini TTS tiếng Việt (~13-14 ký tự/giây, 5128 ký tự ≈ 400s)
    case 'zh':
    case 'ja':
    case 'ko':
      return 160; // Ký tự tượng hình CJK (~5-7 chữ/giây)
    case 'en':
    case 'fr':
    case 'es':
    case 'de':
    case 'it':
    case 'pt':
      return 72; // Ngôn ngữ Tây Âu La-tinh (~13-15 ký tự/giây)
    case 'ru':
    case 'uk':
    case 'pl':
      return 68; // Ngôn ngữ Slav (~14-16 ký tự/giây)
    default:
      return DEFAULT_ONLINE_PLAYBACK_MS_PER_CHARACTER;
  }
}

export function resolveOnlinePaceProfileKey(
  spokenLanguage?: string,
  voiceMode?: string,
  model?: string,
): string {
  const lang = (spokenLanguage || 'vi').toLowerCase().trim().split(/[-_]/)[0] || 'vi';
  const mode = (voiceMode || 'single').toLowerCase().trim() === 'dialogue' ? 'dialogue' : 'single';
  const modelLower = (model || '').toLowerCase();
  const tier = modelLower.includes('lite') ? 'lite' : modelLower.includes('flash') ? 'flash' : 'default';
  return `${lang}:${mode}:${tier}`;
}

export function loadLearnedOnlineMsPerCharMap(): Record<string, number> {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(ONLINE_PACE_MAP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 30 && value <= 300) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function saveLearnedOnlineMsPerCharMap(map: Record<string, number>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ONLINE_PACE_MAP_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota/storage errors
  }
}

export function isStreamingDurationFinal(params: {
  durationSec: number;
  durationFinal?: boolean;
  hasPendingSecondHalf?: boolean;
}): boolean {
  if (params.hasPendingSecondHalf) return false;
  if (!Number.isFinite(params.durationSec) || params.durationSec <= 0) return false;
  return params.durationFinal === true;
}

export function isUnresolvedChapterStartFallback(params: {
  spokenOffset: number;
  chunkStartOffset: number;
  resolvedLocator: string;
  unitStartLocator: string;
}): boolean {
  if (params.spokenOffset <= params.chunkStartOffset + 64) return false;
  const resolved = (params.resolvedLocator || '').trim();
  const unitStart = (params.unitStartLocator || '').trim();
  if (!resolved || resolved !== unitStart) return false;
  // Numeric PDF page locators (e.g. "16") legitimately stay constant throughout a page
  // while intra-page scrolling tracks pos.locatorProgress.
  if (/^\d+$/.test(resolved)) return false;
  return true;
}

export function estimateOnlinePlaybackDurationSec(
  textLength: number,
  millisecondsPerCharacter?: number,
  spokenLanguage?: string,
): number {
  if (!Number.isFinite(textLength) || textLength <= 0) return 1;
  const rate =
    Number.isFinite(millisecondsPerCharacter) && (millisecondsPerCharacter as number) > 0
      ? Math.max(30, Math.min(300, millisecondsPerCharacter as number))
      : getBaseMsPerCharacterForLanguage(spokenLanguage);
  return Math.max(1, (textLength * rate) / 1000);
}

export function estimateOnlinePlaybackFraction(currentTimeSec: number, durationSec: number): number {
  if (!Number.isFinite(currentTimeSec) || !Number.isFinite(durationSec) || durationSec <= 0) return 0;
  return Math.min(1, Math.max(0, currentTimeSec / durationSec));
}

export interface SentenceSpan {
  index: number;
  startOffset: number;
  endOffset: number;
  text: string;
  weight: number;
}

/**
 * Tách đoạn văn thành các mốc câu theo dấu chấm câu tự nhiên của mọi ngôn ngữ.
 * Hỗ trợ cả dấu chấm câu La-tinh (. ! ? … \n) và CJK (。 ！ ？).
 */
export function extractSentenceCheckpoints(
  text: string,
  baseOffset = 0,
): SentenceSpan[] {
  if (!text || typeof text !== 'string') return [];
  const spans: SentenceSpan[] = [];
  const sentenceEndRegex = /([.!?…\r\n]+|[\u3002\uFF01\uFF1F]+)\s*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = sentenceEndRegex.exec(text)) !== null) {
    const end = match.index + match[0].length;
    const rawSentence = text.slice(lastIndex, end);
    const trimmed = rawSentence.trim();
    if (trimmed.length > 0) {
      spans.push({
        index: spans.length,
        startOffset: baseOffset + lastIndex,
        endOffset: baseOffset + end,
        text: trimmed,
        weight: Math.max(1, trimmed.length),
      });
    }
    lastIndex = end;
  }

  if (lastIndex < text.length) {
    const remainder = text.slice(lastIndex);
    const trimmed = remainder.trim();
    if (trimmed.length > 0) {
      spans.push({
        index: spans.length,
        startOffset: baseOffset + lastIndex,
        endOffset: baseOffset + text.length,
        text: trimmed,
        weight: Math.max(1, trimmed.length),
      });
    }
  }

  return spans;
}

/**
 * Ánh xạ thời gian phát âm thanh hiện tại sang vị trí ký tự trong văn bản gốc theo mốc câu.
 * Đảm bảo khi âm thanh đang đọc câu K thì tầm mắt trên màn hình luôn bám sát câu gốc K tương ứng.
 */
export function mapPlaybackTimeToSentenceOffset(params: {
  currentTimeSec: number;
  durationSec: number;
  sourceSpans: SentenceSpan[];
  spokenSpans?: SentenceSpan[];
  fallbackStartOffset: number;
  fallbackEndOffset: number;
}): number {
  const {
    currentTimeSec,
    durationSec,
    sourceSpans,
    spokenSpans,
    fallbackStartOffset,
    fallbackEndOffset,
  } = params;

  if (!sourceSpans || sourceSpans.length === 0) {
    const fraction = durationSec > 0 ? Math.min(1, Math.max(0, currentTimeSec / durationSec)) : 0;
    return Math.round(fallbackStartOffset + (fallbackEndOffset - fallbackStartOffset) * fraction);
  }

  if (currentTimeSec <= 0) {
    return sourceSpans[0].startOffset;
  }
  if (durationSec > 0 && currentTimeSec >= durationSec) {
    return sourceSpans[sourceSpans.length - 1].endOffset;
  }

  const fraction = Math.min(1, Math.max(0, durationSec > 0 ? currentTimeSec / durationSec : 0));
  const targetSpans = (spokenSpans && spokenSpans.length > 0) ? spokenSpans : sourceSpans;
  const totalSpokenWeight = targetSpans.reduce((sum, s) => sum + s.weight, 0);
  if (totalSpokenWeight <= 0) {
    return Math.round(fallbackStartOffset + (fallbackEndOffset - fallbackStartOffset) * fraction);
  }

  const targetFraction = fraction * totalSpokenWeight;
  let accumulatedWeight = 0;
  let activeIndex = 0;
  let intraSentenceFraction = 0;

  for (let i = 0; i < targetSpans.length; i += 1) {
    const span = targetSpans[i];
    if (accumulatedWeight + span.weight >= targetFraction || i === targetSpans.length - 1) {
      activeIndex = i;
      const spanElapsed = Math.max(0, targetFraction - accumulatedWeight);
      intraSentenceFraction = span.weight > 0 ? Math.min(1, spanElapsed / span.weight) : 0;
      break;
    }
    accumulatedWeight += span.weight;
  }

  const mapFractionBySourceWeight = (targetFrac: number): number => {
    const totalSourceWeight = sourceSpans.reduce((sum, s) => sum + s.weight, 0);
    if (totalSourceWeight <= 0) {
      return Math.round(fallbackStartOffset + (fallbackEndOffset - fallbackStartOffset) * targetFrac);
    }
    const targetWeight = targetFrac * totalSourceWeight;
    let running = 0;
    for (let i = 0; i < sourceSpans.length; i += 1) {
      const span = sourceSpans[i];
      if (running + span.weight >= targetWeight || i === sourceSpans.length - 1) {
        const elapsed = Math.max(0, targetWeight - running);
        const intra = span.weight > 0 ? Math.min(1, elapsed / span.weight) : 0;
        const spanLen = span.endOffset - span.startOffset;
        return Math.round(span.startOffset + spanLen * intra);
      }
      running += span.weight;
    }
    return sourceSpans[sourceSpans.length - 1].endOffset;
  };

  if (targetSpans === sourceSpans) {
    const sourceSpan = sourceSpans[activeIndex];
    const spanLen = sourceSpan.endOffset - sourceSpan.startOffset;
    return Math.round(sourceSpan.startOffset + spanLen * intraSentenceFraction);
  }

  // Only snap 1:1 by sentence index when sentence counts match AND relative sentence weights align closely;
  // otherwise use cumulative source character weight to avoid jumping when short/long sentences mix or split/merge.
  if (targetSpans.length === sourceSpans.length) {
    const totalSourceWeight = sourceSpans.reduce((sum, s) => sum + s.weight, 0);
    if (totalSourceWeight > 0) {
      let sourceCumBefore = 0;
      for (let i = 0; i < activeIndex; i += 1) {
        sourceCumBefore += sourceSpans[i].weight;
      }
      const targetCumRatio = accumulatedWeight / totalSpokenWeight;
      const sourceCumRatio = sourceCumBefore / totalSourceWeight;
      const targetSpanRatio = targetSpans[activeIndex].weight / totalSpokenWeight;
      const sourceSpanRatio = sourceSpans[activeIndex].weight / totalSourceWeight;
      if (
        Math.abs(sourceCumRatio - targetCumRatio) <= 0.15 &&
        Math.abs(sourceSpanRatio - targetSpanRatio) <= 0.15
      ) {
        const matchedSourceSpan = sourceSpans[activeIndex];
        const matchedSpanLen = matchedSourceSpan.endOffset - matchedSourceSpan.startOffset;
        return Math.round(matchedSourceSpan.startOffset + matchedSpanLen * intraSentenceFraction);
      }
    }
  }

  return mapFractionBySourceWeight(fraction);
}

export function resolveEffectiveOnlineTextLengthRatio(
  translationLengthRatio = 1,
  rewriteTextLengthRatio = 1,
): number {
  const trRatio =
    Number.isFinite(translationLengthRatio) && translationLengthRatio > 0
      ? Math.max(0.25, Math.min(8, translationLengthRatio))
      : 1;
  const rwRatio =
    Number.isFinite(rewriteTextLengthRatio) && rewriteTextLengthRatio > 0
      ? Math.max(0.2, Math.min(3, rewriteTextLengthRatio))
      : 1;
  return Math.max(0.2, Math.min(8, trRatio * rwRatio));
}

export function updateOnlinePlaybackMsPerCharacter(
  previousRate: number,
  actualDurationSec: number,
  sourceTextLength: number,
  rewriteTextLengthRatio = 1,
): number {
  if (
    !Number.isFinite(actualDurationSec) ||
    actualDurationSec <= 0 ||
    !Number.isFinite(sourceTextLength) ||
    sourceTextLength <= 0
  ) {
    return previousRate;
  }
  const ratio = Number.isFinite(rewriteTextLengthRatio)
    ? Math.max(0.2, Math.min(8, rewriteTextLengthRatio))
    : 1;
  const sample = Math.max(30, Math.min(300, (actualDurationSec * 1000) / (sourceTextLength * ratio)));
  const prior = Number.isFinite(previousRate)
    ? Math.max(30, Math.min(300, previousRate))
    : DEFAULT_ONLINE_PLAYBACK_MS_PER_CHARACTER;
  return prior * 0.7 + sample * 0.3;
}

export interface OnlineChunkProgressLock {
  positionKey: string;
  maxCurrentTimeSec: number;
  maxFraction: number;
  maxOffset: number;
  stableDurationSec: number;
}

export function resolveMonotonicOnlinePlaybackState(params: {
  previousLock: OnlineChunkProgressLock | null;
  positionKey: string;
  currentTimeSec: number;
  durationSec: number;
  estimatedDurationSec?: number;
  chunkStartOffset: number;
  chunkEndOffset: number;
  streamCompleted?: boolean;
  isDurationConfirmed?: boolean;
  sentenceCheckpoints?: {
    sourceSpans: SentenceSpan[];
    spokenSpans?: SentenceSpan[];
  };
}): {
  currentTimeSec: number;
  durationSec: number;
  fraction: number;
  spokenOffset: number;
  nextLock: OnlineChunkProgressLock;
} {
  const {
    previousLock,
    positionKey,
    currentTimeSec,
    durationSec,
    estimatedDurationSec,
    chunkStartOffset,
    chunkEndOffset,
    streamCompleted = false,
    isDurationConfirmed = false,
    sentenceCheckpoints,
  } = params;

  const sameChunk = Boolean(previousLock && positionKey && previousLock.positionKey === positionKey);
  const safeCurrentTime = Number.isFinite(currentTimeSec) ? Math.max(0, currentTimeSec) : 0;
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  const safeEstimate =
    estimatedDurationSec !== undefined && Number.isFinite(estimatedDurationSec) && estimatedDurationSec > 0
      ? estimatedDurationSec
      : undefined;

  const clampedCurrentTime = sameChunk
    ? Math.max(previousLock!.maxCurrentTimeSec, safeCurrentTime)
    : safeCurrentTime;

  // Khi stream đã tải xong hoặc duration được xác nhận từ player, cho phép thời lượng hội tụ về thời lượng thật
  // thay vì bị kẹt vĩnh viễn ở thời lượng ước tính ảo
  let resolvedDuration: number;
  if (streamCompleted || isDurationConfirmed) {
    resolvedDuration = Math.max(safeDuration, clampedCurrentTime, 1);
  } else {
    resolvedDuration = Math.max(
      sameChunk && previousLock && previousLock.stableDurationSec > 0
        ? previousLock.stableDurationSec
        : (safeEstimate ?? safeDuration),
      safeEstimate ?? 0,
      safeDuration,
      clampedCurrentTime,
      1,
    );
  }

  const rawFraction = streamCompleted
    ? 1
    : Math.min(0.98, estimateOnlinePlaybackFraction(clampedCurrentTime, resolvedDuration));
  const fraction = streamCompleted
    ? 1
    : sameChunk
      ? Math.min(0.98, Math.max(previousLock!.maxFraction, rawFraction))
      : rawFraction;

  const start = Number.isFinite(chunkStartOffset) ? Math.max(0, chunkStartOffset) : 0;
  const end = Number.isFinite(chunkEndOffset) ? Math.max(start, chunkEndOffset) : start;

  let rawOffset: number;
  if (sentenceCheckpoints && sentenceCheckpoints.sourceSpans.length > 0) {
    rawOffset = mapPlaybackTimeToSentenceOffset({
      currentTimeSec: clampedCurrentTime,
      durationSec: resolvedDuration,
      sourceSpans: sentenceCheckpoints.sourceSpans,
      spokenSpans: sentenceCheckpoints.spokenSpans,
      fallbackStartOffset: start,
      fallbackEndOffset: end,
    });
  } else {
    rawOffset = Math.min(end, Math.max(start, Math.round(start + (end - start) * fraction)));
  }

  const spokenOffset = streamCompleted
    ? end
    : sameChunk
      ? Math.min(end, Math.max(previousLock!.maxOffset, rawOffset))
      : rawOffset;

  return {
    currentTimeSec: streamCompleted ? resolvedDuration : Math.min(resolvedDuration, clampedCurrentTime),
    durationSec: resolvedDuration,
    fraction,
    spokenOffset,
    nextLock: {
      positionKey,
      maxCurrentTimeSec: streamCompleted ? resolvedDuration : clampedCurrentTime,
      maxFraction: fraction,
      maxOffset: spokenOffset,
      stableDurationSec: resolvedDuration,
    },
  };
}

export type OnlineSyncAction =
  | { action: 'keep'; reason: 'within-active-chunk' }
  | { action: 'jump-chunk'; cursor: { unitIndex: number; chunkIndex: number } }
  | { action: 'reprepare' };

function doesChunkMatchAnchor(
  chunk: OnlinePreparedChunkLike,
  anchor: { spineIndex: number; charOffset: number; textLength?: number },
  tolerance: number,
): boolean {
  if (chunk.sourceSpans?.length) {
    return chunk.sourceSpans.some((span) => {
      if (span.spineIndex !== anchor.spineIndex) return false;
      const offset =
        span.textLength && span.textLength > 0 && anchor.textLength && anchor.textLength > 0
          ? Math.round((anchor.charOffset / anchor.textLength) * span.textLength)
          : anchor.charOffset;
      return offset >= span.startOffset - tolerance && offset <= span.endOffset + tolerance;
    });
  }
  const epubMatch = chunk.unitId.match(/^epub:(\d+)$/);
  if (epubMatch && Number(epubMatch[1]) !== anchor.spineIndex) {
    return false;
  }
  const pdfMatch = chunk.unitId.match(/^pdf:(\d+)(?:-(\d+))?$/);
  if (pdfMatch) {
    const startPage = Number(pdfMatch[1]);
    const endPage = pdfMatch[2] ? Number(pdfMatch[2]) : startPage;
    if (anchor.spineIndex < startPage || anchor.spineIndex > endPage) {
      return false;
    }
  }
  return anchor.charOffset >= chunk.startOffset - tolerance && anchor.charOffset <= chunk.endOffset + tolerance;
}

function doesChunkMatchCurrentUnit(
  chunk: OnlinePreparedChunkLike,
  currentUnit: { id: string; startOffset: number },
  tolerance: number,
): boolean {
  if (chunk.sourceSpans?.length) {
    return chunk.sourceSpans.some(
      (span) =>
        span.unitId === currentUnit.id &&
        currentUnit.startOffset >= span.startOffset - tolerance &&
        currentUnit.startOffset <= span.endOffset + tolerance,
    );
  }
  return (
    chunk.unitId === currentUnit.id &&
    currentUnit.startOffset >= chunk.startOffset - tolerance &&
    currentUnit.startOffset <= chunk.endOffset + tolerance
  );
}

export function resolveOnlineSyncAction(params: {
  units: OnlinePreparedUnitLike[];
  cursor: { unitIndex: number; chunkIndex: number };
  anchor?: {
    spineIndex: number;
    charOffset: number;
    textLength?: number;
    locator?: string;
  } | null;
  currentUnit?: {
    id: string;
    startOffset: number;
    locator?: string;
  } | null;
  toleranceChars?: number;
}): OnlineSyncAction {
  if (!params.units.length) {
    return { action: 'reprepare' };
  }
  const tol = Math.max(0, params.toleranceChars ?? 220);
  const activeChunk = params.units[params.cursor.unitIndex]?.chunks[params.cursor.chunkIndex];
  if (activeChunk) {
    if (params.anchor && doesChunkMatchAnchor(activeChunk, params.anchor, tol)) {
      return { action: 'keep', reason: 'within-active-chunk' };
    }
    if (!params.anchor && params.currentUnit && doesChunkMatchCurrentUnit(activeChunk, params.currentUnit, tol)) {
      return { action: 'keep', reason: 'within-active-chunk' };
    }
  }

  for (const passTolerance of [0, tol]) {
    for (let uIdx = 0; uIdx < params.units.length; uIdx += 1) {
      const unit = params.units[uIdx];
      for (let cIdx = 0; cIdx < unit.chunks.length; cIdx += 1) {
        const chunk = unit.chunks[cIdx];
        const matched = params.anchor
          ? doesChunkMatchAnchor(chunk, params.anchor, passTolerance)
          : params.currentUnit
            ? doesChunkMatchCurrentUnit(chunk, params.currentUnit, passTolerance)
            : false;
        if (matched) {
          if (uIdx === params.cursor.unitIndex && cIdx === params.cursor.chunkIndex) {
            return { action: 'keep', reason: 'within-active-chunk' };
          }
          return { action: 'jump-chunk', cursor: { unitIndex: uIdx, chunkIndex: cIdx } };
        }
      }
    }
  }

  return { action: 'reprepare' };
}

export function hasExceededDragThreshold(
  start: { x: number; y: number } | null,
  current: { x: number; y: number },
  thresholdPx = READER_SCROLL_DRAG_THRESHOLD_PX,
): boolean {
  if (!start) return false;
  return Math.hypot(current.x - start.x, current.y - start.y) >= thresholdPx;
}

export function isCopyrightFallbackAbort(error: unknown): boolean {
  return error instanceof CopyrightRetryFailedError || isCopyrightRecitationError(error);
}

export function isTransientOnlineTtsPlaybackError(error: unknown): boolean {
  if (!error) return false;
  if (isCopyrightFallbackAbort(error)) return false;
  if (error instanceof DOMException && error.name === 'AbortError') return false;
  const errObj = typeof error === 'object'
    ? (error as { name?: string; message?: string; status?: number; quotaKind?: string; failureKind?: string })
    : null;
  if (errObj?.name === 'AbortError') return false;
  const kind = String(errObj?.quotaKind || errObj?.failureKind || '').toUpperCase();
  if (kind === 'NON_RETRYABLE' || kind === 'AUTH' || kind === 'RPD' || kind === 'MODEL_NOT_FOUND') {
    return false;
  }
  const status = errObj?.status;
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) {
    return false;
  }
  if (kind === 'TRANSIENT' || kind === 'RPM' || kind === 'TPM') {
    return true;
  }
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : String(errObj?.message || '');
  return /timeout|timed out|socket|network|failed to fetch|load failed|econn|connection|dns|offline|unavailable|overloaded|high demand|temporar/i.test(message);
}

export function formatAudioBookErrorMessage(error: unknown): string {
  const apiErr = error && typeof error === 'object'
    ? (error as {
        status?: number;
        quotaKind?: string;
        failureKind?: string;
        retryAfterMs?: number;
      })
    : undefined;
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '';
  const clean = raw.trim();
  const status = apiErr?.status;
  const kind = (apiErr?.quotaKind || apiErr?.failureKind || '').toUpperCase();

  if (isCopyrightFallbackAbort(error) || (status === 400 && /copyright|recitation/i.test(clean))) {
    return 'Nội dung đoạn này bị bộ lọc bản quyền/trích dẫn từ chối (400).';
  }
  if (kind === 'RPD' || /hết hạn mức ngày/i.test(clean)) {
    return /hết hạn mức ngày/i.test(clean)
      ? clean
      : 'Toàn bộ API Key đã hết hạn mức ngày (RPD). Vui lòng đợi reset hoặc thêm API Key khác.';
  }
  if (kind === 'RPM' || kind === 'TPM' || (status === 429 && !/per.?day|daily|rpd/i.test(clean))) {
    if (/giới hạn RPM\/TPM|Thử lại sau/i.test(clean)) return clean;
    const waitSec = apiErr?.retryAfterMs && apiErr.retryAfterMs > 0
      ? Math.ceil(apiErr.retryAfterMs / 1000)
      : null;
    return waitSec
      ? `API đang chạm giới hạn tốc độ (429). Thử lại sau khoảng ${waitSec} giây.`
      : 'API đang chạm giới hạn tốc độ (429). Hãy đợi vài giây rồi thử tải tiếp.';
  }
  if (
    kind === 'AUTH' ||
    status === 401 ||
    status === 403 ||
    /api.?key.?not.?valid|invalid api key|expired|permission_denied|unauthenticated/i.test(clean)
  ) {
    return 'API Key không hợp lệ hoặc đã hết hạn (401/403). Hãy kiểm tra lại khóa trong Cài đặt.';
  }
  if (/encoder|mediacodec|opus|muxer|compressed/i.test(clean)) {
    return 'Lỗi bộ nén âm thanh trên thiết bị khi xử lý đoạn audio.';
  }
  if (status === 503 || /high demand|unavailable|overloaded|\b503\b/i.test(clean)) {
    return 'Máy chủ Gemini TTS đang quá tải tạm thời (503). Hãy bấm "Thử tải lại" sau ít giây.';
  }
  if (/timeout|timed out|deadline|socket|network|failed to fetch|econn|connection|dns|offline|aborted|cancel/i.test(clean)) {
    return 'Kết nối mạng bị gián đoạn hoặc quá thời gian chờ. Kiểm tra mạng rồi thử tải tiếp.';
  }
  if (kind === 'TRANSIENT') {
    return 'Máy chủ Gemini TTS đang quá tải tạm thời (503). Hãy bấm "Thử tải lại" sau ít giây.';
  }
  if (status === 400 && clean) {
    return `Yêu cầu tạo âm thanh không hợp lệ (400): ${clean}`;
  }
  if (/cannot read properties of null|reading 'body'|reading 'documentelement'/i.test(clean)) {
    return 'Trang sách hiện tại chưa có nội dung đọc được. Hãy chuyển sang chương nội dung hoặc thử lại.';
  }
  if (clean && /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(clean)) {
    return clean;
  }
  return clean
    ? `Không thể tạo âm thanh cho đoạn hiện tại (${clean}).`
    : 'Tải AudioBook offline tạm gián đoạn.';
}

export const CHUNK_NAV_DEBOUNCE_MS = 280;

export interface ChunkNavigationIntent {
  intentId: number;
  netDelta: number;
  wasPlaying: boolean;
}

export interface ChunkNavigationCoordinator {
  requestMove: (
    delta: number,
    isCurrentlyActive: boolean,
    onCommit: (intent: ChunkNavigationIntent) => void | Promise<void>,
  ) => number;
  invalidate: () => number;
  isLatest: (intentId: number) => boolean;
  getCurrentIntentId: () => number;
  dispose: () => void;
}

export function createChunkNavigationCoordinator(options?: {
  debounceMs?: number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (timer: ReturnType<typeof setTimeout>) => void;
}): ChunkNavigationCoordinator {
  const debounceMs = Math.max(0, options?.debounceMs ?? CHUNK_NAV_DEBOUNCE_MS);
  const schedule = options?.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options?.cancel ?? ((timer) => clearTimeout(timer));

  let intentId = 0;
  let pendingDelta = 0;
  let wasPlayingBeforeBurst: boolean | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPendingTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  return {
    requestMove(delta, isCurrentlyActive, onCommit) {
      intentId += 1;
      const currentIntentId = intentId;
      if (wasPlayingBeforeBurst === null) {
        wasPlayingBeforeBurst = isCurrentlyActive;
      } else if (isCurrentlyActive) {
        wasPlayingBeforeBurst = true;
      }
      pendingDelta += delta;
      clearPendingTimer();

      timer = schedule(() => {
        timer = null;
        if (currentIntentId !== intentId) return;
        const committedDelta = pendingDelta;
        const committedWasPlaying = Boolean(wasPlayingBeforeBurst);
        pendingDelta = 0;
        wasPlayingBeforeBurst = null;
        void onCommit({
          intentId: currentIntentId,
          netDelta: committedDelta,
          wasPlaying: committedWasPlaying,
        });
      }, debounceMs);

      return currentIntentId;
    },
    invalidate() {
      intentId += 1;
      clearPendingTimer();
      pendingDelta = 0;
      wasPlayingBeforeBurst = null;
      return intentId;
    },
    isLatest(candidateIntentId) {
      return candidateIntentId === intentId;
    },
    getCurrentIntentId() {
      return intentId;
    },
    dispose() {
      intentId += 1;
      clearPendingTimer();
      pendingDelta = 0;
      wasPlayingBeforeBurst = null;
    },
  };
}

export interface PdfPageViewportAlignment {
  offsetX: number;
  offsetXRatio: number;
  offsetY: number;
  offsetYRatio: number;
  sourceWidth: number;
  sourceHeight: number;
}

export function capturePdfPageViewportAlignment(params: {
  scrollLeft: number;
  scrollTop: number;
  slotLeft: number;
  pageTop: number;
  slotWidth: number;
  slotHeight: number;
  pagePaddingPx: number;
}): PdfPageViewportAlignment {
  const sourceWidth = Math.max(1, params.slotWidth);
  const sourceHeight = Math.max(1, params.slotHeight);
  const offsetX = params.scrollLeft - params.slotLeft;
  const rawOffsetY = params.scrollTop - params.pageTop;
  const offsetY = Math.min(
    Math.max(-params.pagePaddingPx, rawOffsetY),
    Math.max(0, sourceHeight - 32),
  );
  return {
    offsetX,
    offsetXRatio: offsetX / sourceWidth,
    offsetY,
    offsetYRatio: offsetY / sourceHeight,
    sourceWidth,
    sourceHeight,
  };
}

export function resolvePdfPageScrollPosition(params: {
  alignment: PdfPageViewportAlignment;
  targetSlotLeft: number;
  targetPageTop: number;
  targetWidth: number;
  targetHeight: number;
  maxScrollLeft: number;
  pagePaddingPx: number;
}): { left: number; top: number } {
  const targetWidth = Math.max(1, params.targetWidth);
  const targetHeight = Math.max(1, params.targetHeight);
  const { alignment } = params;

  const resolvedOffsetX =
    Math.abs(targetWidth - alignment.sourceWidth) <= 1
      ? alignment.offsetX
      : alignment.offsetXRatio * targetWidth;

  const resolvedOffsetY =
    alignment.offsetY < 0
      ? alignment.offsetY
      : Math.abs(targetHeight - alignment.sourceHeight) <= 1
        ? alignment.offsetY
        : alignment.offsetYRatio * targetHeight;

  const clampedOffsetY = Math.min(
    Math.max(-params.pagePaddingPx, resolvedOffsetY),
    Math.max(0, targetHeight - 32),
  );

  const left = Math.min(
    Math.max(0, Math.round(params.maxScrollLeft)),
    Math.max(0, Math.round(params.targetSlotLeft + resolvedOffsetX)),
  );
  const top = Math.max(0, Math.round(params.targetPageTop + clampedOffsetY));

  return { left, top };
}

export const AUTO_LIGHTS_OUT_IDLE_MS = 15_000;

export interface ManifestLanguageCompatibilityInput {
  sourceLanguage?: BookLanguageCode;
  voiceConfig?: { languageCode?: BookLanguageCode };
  chunks?: Array<{ translatedFromSource?: boolean }>;
}

export function doesOfflineManifestMatchActiveLanguage(
  manifest: ManifestLanguageCompatibilityInput | null | undefined,
  detectedBookLanguage: BookLanguageCode,
  languageOverride?: LanguageOverrideMode | null,
): boolean {
  if (!manifest || !manifest.chunks?.length) return false;
  const manifestLang = manifest.voiceConfig?.languageCode || 'vi';
  const effectiveLang = resolveEffectiveLanguageCode(
    detectedBookLanguage,
    languageOverride ?? undefined,
  );
  return manifestLang === effectiveLang;
}

export function isOfflineManifestTranslatedForeignToVi(
  manifest: ManifestLanguageCompatibilityInput | null | undefined,
  detectedBookLanguage: BookLanguageCode,
): boolean {
  if (!manifest) return false;
  const manifestLang = manifest.voiceConfig?.languageCode || 'vi';
  if (manifestLang !== 'vi') return false;
  if (manifest.chunks?.some((chunk) => Boolean(chunk.translatedFromSource))) {
    return true;
  }
  const sourceLang =
    manifest.sourceLanguage && manifest.sourceLanguage !== 'vi'
      ? manifest.sourceLanguage
      : detectedBookLanguage;
  return Boolean(sourceLang && sourceLang !== 'vi');
}

export function isForeignTranslatedVietnamesePlayback(params: {
  playbackMode: 'online' | 'offline' | null;
  detectedBookLanguage: BookLanguageCode;
  languageOverride?: LanguageOverrideMode | null;
  manifest?: ManifestLanguageCompatibilityInput | null;
}): boolean {
  if (params.playbackMode === 'offline') {
    if (!params.manifest) {
      return shouldTranslateForeignToVietnamese(params.detectedBookLanguage, params.languageOverride);
    }
    return isOfflineManifestTranslatedForeignToVi(params.manifest, params.detectedBookLanguage);
  }
  if (params.playbackMode === 'online') {
    return shouldTranslateForeignToVietnamese(params.detectedBookLanguage, params.languageOverride);
  }
  const effectiveLang = resolveEffectiveLanguageCode(
    params.detectedBookLanguage,
    params.languageOverride ?? undefined,
  );
  if (
    params.manifest &&
    params.manifest.chunks?.length &&
    (params.manifest.voiceConfig?.languageCode || 'vi') === effectiveLang
  ) {
    return isOfflineManifestTranslatedForeignToVi(params.manifest, params.detectedBookLanguage);
  }
  return shouldTranslateForeignToVietnamese(params.detectedBookLanguage, params.languageOverride);
}

export function shouldArmAutoLightsOutTimer(params: {
  readerStatus: 'loading' | 'ready' | 'error';
  ttsPlayerStatus: 'idle' | 'loading' | 'playing' | 'paused' | 'finished' | 'error';
  isVoicePreviewActive: boolean;
  screenDimmed: boolean;
  isOverlayOpen: boolean;
  disableAutoLightsOut?: boolean;
  isAudioBookDownloading?: boolean;
}): boolean {
  if (params.disableAutoLightsOut) return false;
  if (params.readerStatus !== 'ready') return false;
  if (params.screenDimmed) return false;
  if (params.isVoicePreviewActive) return false;
  if (params.isOverlayOpen) return false;
  return (
    params.ttsPlayerStatus === 'playing' ||
    params.ttsPlayerStatus === 'loading' ||
    Boolean(params.isAudioBookDownloading)
  );
}

export const ONLINE_LOOKAHEAD_TRANSLATION_MIN_ELAPSED_SEC = 1.5;
export const ONLINE_LOOKAHEAD_AUDIO_REMAINING_SEC = 18;
export const ONLINE_LOOKAHEAD_AUDIO_SINGLE_MIN_LEAD_SEC = 24;
export const ONLINE_LOOKAHEAD_AUDIO_COMPLEX_MIN_LEAD_SEC = 38;
export const ONLINE_LOOKAHEAD_AUDIO_MAX_LEAD_SEC = 60;
export const ONLINE_LOOKAHEAD_AUDIO_MIN_FRACTION = 0.30;
export const ONLINE_LOOKAHEAD_AUDIO_TRIGGER_FRACTION = 0.82;
export const ONLINE_LOOKAHEAD_AUDIO_MIN_ELAPSED_SEC = 2.5;
export const ONLINE_PREFETCH_RETRY_DELAYS_MS = [3_000, 8_000] as const;
export const ONLINE_PREFETCH_RETRY_MIN_REMAINING_SEC = 10;

export function resolveAdaptiveOnlineAudioLeadSec(params?: {
  isDialogueMode?: boolean;
  isTranslated?: boolean;
  firstAudioLatencyMs?: number;
}): number {
  const isComplex = Boolean(params?.isDialogueMode || params?.isTranslated);
  const floorSec = isComplex
    ? ONLINE_LOOKAHEAD_AUDIO_COMPLEX_MIN_LEAD_SEC
    : ONLINE_LOOKAHEAD_AUDIO_SINGLE_MIN_LEAD_SEC;
  const latencySec =
    typeof params?.firstAudioLatencyMs === 'number' &&
    Number.isFinite(params.firstAudioLatencyMs) &&
    params.firstAudioLatencyMs > 0
      ? params.firstAudioLatencyMs / 1000
      : 0;
  const multiplier = isComplex ? 2.0 : 1.8;
  const adaptiveSec = Math.max(floorSec, Math.ceil(latencySec * multiplier));
  return Math.min(ONLINE_LOOKAHEAD_AUDIO_MAX_LEAD_SEC, adaptiveSec);
}

export function evaluateOnlineLookaheadStep(params: {
  enabled: boolean;
  allowPrefetch: boolean;
  currentTimeSec: number;
  durationSec: number;
  translationStarted: boolean;
  audioStarted: boolean;
  hasPendingSecondHalf?: boolean;
  isDialogueMode?: boolean;
  isTranslated?: boolean;
  firstAudioLatencyMs?: number;
}): {
  shouldStartTranslation: boolean;
  shouldStartAudio: boolean;
} {
  if (!params.enabled || !params.allowPrefetch) {
    return { shouldStartTranslation: false, shouldStartAudio: false };
  }
  const currentTime = Number.isFinite(params.currentTimeSec) ? Math.max(0, params.currentTimeSec) : 0;
  const duration = Number.isFinite(params.durationSec) && params.durationSec > 0 ? params.durationSec : 0;

  const shouldStartTranslation =
    !params.translationStarted &&
    currentTime >= ONLINE_LOOKAHEAD_TRANSLATION_MIN_ELAPSED_SEC;

  const usesAdaptiveLead =
    params.isDialogueMode !== undefined ||
    params.isTranslated !== undefined ||
    params.firstAudioLatencyMs !== undefined;
  const leadSec = usesAdaptiveLead
    ? resolveAdaptiveOnlineAudioLeadSec({
        isDialogueMode: params.isDialogueMode,
        isTranslated: params.isTranslated,
        firstAudioLatencyMs: params.firstAudioLatencyMs,
      })
    : ONLINE_LOOKAHEAD_AUDIO_REMAINING_SEC;

  const remainingSec = duration > 0 ? Math.max(0, duration - currentTime) : Number.POSITIVE_INFINITY;
  const fraction = duration > 0 ? Math.min(1, currentTime / duration) : 0;
  const shouldStartAudio =
    !params.audioStarted &&
    !params.hasPendingSecondHalf &&
    currentTime >= ONLINE_LOOKAHEAD_AUDIO_MIN_ELAPSED_SEC &&
    fraction >= ONLINE_LOOKAHEAD_AUDIO_MIN_FRACTION &&
    (remainingSec <= leadSec ||
      fraction >= ONLINE_LOOKAHEAD_AUDIO_TRIGGER_FRACTION);

  return {
    shouldStartTranslation,
    shouldStartAudio,
  };
}

export function shouldRetryOnlinePrefetch(params: {
  error: unknown;
  attemptsSoFar: number;
  remainingSec: number;
  aborted: boolean;
  isPlaying: boolean;
}): { retry: boolean; delayMs: number } {
  if (params.aborted || !params.isPlaying) {
    return { retry: false, delayMs: 0 };
  }
  if (
    !Number.isFinite(params.attemptsSoFar) ||
    params.attemptsSoFar < 0 ||
    params.attemptsSoFar >= ONLINE_PREFETCH_RETRY_DELAYS_MS.length
  ) {
    return { retry: false, delayMs: 0 };
  }
  if (
    !Number.isFinite(params.remainingSec) ||
    params.remainingSec < ONLINE_PREFETCH_RETRY_MIN_REMAINING_SEC
  ) {
    return { retry: false, delayMs: 0 };
  }
  if (!isTransientOnlineTtsPlaybackError(params.error)) {
    return { retry: false, delayMs: 0 };
  }
  return {
    retry: true,
    delayMs: ONLINE_PREFETCH_RETRY_DELAYS_MS[params.attemptsSoFar],
  };
}

export function buildOnlinePrefetchAudioKey(params: {
  unitId: string;
  startOffset: number;
  sourceTextHash: string;
  isTranslated: boolean;
  voiceSignature: string;
}): string {
  const modeTag = params.isTranslated ? ':tr' : ':orig';
  return `${params.unitId}:${params.startOffset}:${params.sourceTextHash}${modeTag}:${params.voiceSignature}`;
}

export function shouldPreservePrefetchedAudioOnPause(
  entry: { resolved?: boolean; failed?: boolean } | null | undefined,
): boolean {
  return Boolean(entry && entry.resolved && !entry.failed);
}

export function shouldSwitchOnlineTtsFallbackModel(error: unknown): boolean {
  if (!error || !isTransientOnlineTtsPlaybackError(error)) {
    return false;
  }
  const errObj = typeof error === 'object'
    ? (error as { status?: number; message?: string })
    : null;
  if (errObj?.status === 503 || errObj?.status === 502 || errObj?.status === 504) {
    return true;
  }
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : String(errObj?.message || '');
  return /high demand|overloaded|unavailable|resource.?exhausted|timeout|timed out/i.test(message);
}

export function sliceOnlineChunkForContinuation<
  T extends {
    text: string;
    startOffset: number;
    endOffset: number;
    resumeOffset?: number;
    sourceSpans?: OnlineChunkSourceSpan[];
  },
>(
  chunk: T,
  elapsedSec: number,
  estimatedDurationSec: number,
): { chunk: T; continued: boolean; sliceOffset: number } {
  if (
    !chunk.text ||
    !Number.isFinite(elapsedSec) ||
    !Number.isFinite(estimatedDurationSec) ||
    elapsedSec < 3 ||
    estimatedDurationSec <= 8
  ) {
    return { chunk, continued: false, sliceOffset: 0 };
  }
  const ratio = Math.min(0.88, Math.max(0, elapsedSec / estimatedDurationSec));
  if (ratio < 0.08) {
    return { chunk, continued: false, sliceOffset: 0 };
  }
  const targetLocalOffset = Math.floor(chunk.text.length * ratio);
  const sentences = extractSentenceCheckpoints(chunk.text, 0);
  let sliceLocalOffset = 0;
  for (let i = 0; i < sentences.length; i += 1) {
    if (sentences[i].startOffset <= targetLocalOffset) {
      sliceLocalOffset = sentences[i].startOffset;
    } else {
      break;
    }
  }
  if (sliceLocalOffset <= 0) {
    return { chunk, continued: false, sliceOffset: 0 };
  }
  const tailRaw = chunk.text.slice(sliceLocalOffset);
  const trimmedLeading = tailRaw.length - tailRaw.trimStart().length;
  const actualSliceLocal = sliceLocalOffset + trimmedLeading;
  const remainingText = chunk.text.slice(actualSliceLocal).trimEnd();
  if (
    remainingText.length < 40 ||
    remainingText.length < Math.floor(chunk.text.length * 0.1)
  ) {
    return { chunk, continued: false, sliceOffset: 0 };
  }

  const nextStartOffset = chunk.startOffset + actualSliceLocal;
  const nextResumeOffset = (chunk.resumeOffset ?? chunk.startOffset) + actualSliceLocal;
  let nextSourceSpans = chunk.sourceSpans;
  if (chunk.sourceSpans && chunk.sourceSpans.length > 0) {
    let cursor = 0;
    const filtered: OnlineChunkSourceSpan[] = [];
    for (const span of chunk.sourceSpans) {
      const spanLen = Math.max(0, span.endOffset - span.startOffset);
      const spanGlobalStart = chunk.startOffset + cursor;
      const spanGlobalEnd = spanGlobalStart + spanLen;
      cursor += spanLen;
      if (spanGlobalEnd <= nextStartOffset) continue;
      if (spanGlobalStart < nextStartOffset) {
        const delta = nextStartOffset - spanGlobalStart;
        filtered.push({
          ...span,
          startOffset: span.startOffset + delta,
        });
      } else {
        filtered.push(span);
      }
    }
    if (filtered.length > 0) {
      nextSourceSpans = filtered;
    }
  }

  return {
    continued: true,
    sliceOffset: actualSliceLocal,
    chunk: {
      ...chunk,
      text: remainingText,
      startOffset: nextStartOffset,
      resumeOffset: nextResumeOffset,
      ...(nextSourceSpans ? { sourceSpans: nextSourceSpans } : {}),
    },
  };
}

export interface RemoteAudioBookSyncBookMeta {
  hasAudioBook?: boolean;
  audioBookLocalStatus?: 'ready' | 'syncing';
  audioBookUpdatedBy?: string;
  audioBookCleanedAt?: number;
}

/**
 * Xác định sách đã có AudioBook trên thiết bị khác nhưng tệp chưa đồng bộ về máy hiện tại.
 */
export function isRemoteAudioBookSyncing(
  book: RemoteAudioBookSyncBookMeta | null | undefined,
  options: {
    hasLocalPlayableAudio: boolean;
    localDeviceId?: string;
  },
): boolean {
  if (!book || book.hasAudioBook !== true) return false;
  if (book.audioBookCleanedAt) return false;
  if (options.hasLocalPlayableAudio) return false;
  if (book.audioBookLocalStatus === 'syncing') return true;
  if (
    book.audioBookUpdatedBy &&
    options.localDeviceId &&
    book.audioBookUpdatedBy !== options.localDeviceId
  ) {
    return true;
  }
  if (!book.audioBookUpdatedBy && book.audioBookLocalStatus !== 'ready') {
    return true;
  }
  return false;
}

export function formatRemoteAudioBookSyncNotice(audioBookUpdatedBy?: string): string {
  const origin = audioBookUpdatedBy?.trim();
  return origin
    ? `Đã tạo trên ${origin}. Chờ đồng bộ tệp.`
    : 'Đã tạo trên máy khác. Chờ đồng bộ tệp trước khi tải lại.';
}

export function classifyReaderTapSegment(
  clientX: number,
  containerLeft: number,
  containerWidth: number,
): 'previous' | 'toggle-controls' | 'next' {
  const safeWidth = Math.max(1, containerWidth);
  const ratio = (clientX - containerLeft) / safeWidth;
  const clampedRatio = Number.isFinite(ratio) ? Math.min(0.9999, Math.max(0, ratio)) : 0.5;
  const segment = Math.floor(clampedRatio * 3);
  if (segment <= 0) return 'previous';
  if (segment === 1) return 'toggle-controls';
  return 'next';
}

export function shouldAcceptReaderTap(params: {
  now: number;
  suppressUntil: number;
  lastTapAt: number;
  lastTouchTapAt: number;
  isSyntheticClick?: boolean;
  minRepeatIntervalMs?: number;
  syntheticClickDedupeMs?: number;
}): boolean {
  if (params.now < params.suppressUntil) {
    return false;
  }
  const syntheticWindow = Math.max(0, params.syntheticClickDedupeMs ?? 650);
  if (
    params.isSyntheticClick &&
    params.lastTouchTapAt > 0 &&
    params.now - params.lastTouchTapAt < syntheticWindow
  ) {
    return false;
  }
  const minRepeat = Math.max(0, params.minRepeatIntervalMs ?? 65);
  if (params.lastTapAt > 0 && params.now - params.lastTapAt < minRepeat) {
    return false;
  }
  return true;
}

export function isInteractiveReaderTarget(
  target: EventTarget | null,
  win?: Window | null,
): boolean {
  if (!target) return false;
  const resolvedWin = win ?? (typeof window !== 'undefined' ? window : null);
  const ElementCtor =
    (resolvedWin as { Element?: typeof Element } | null)?.Element ??
    (typeof Element !== 'undefined' ? Element : undefined);
  const NodeCtor =
    (resolvedWin as { Node?: typeof Node } | null)?.Node ??
    (typeof Node !== 'undefined' ? Node : undefined);
  let element: Element | null = null;
  if (ElementCtor && target instanceof ElementCtor) {
    element = target;
  } else if (NodeCtor && target instanceof NodeCtor) {
    element = target.parentElement;
  } else {
    const candidate = target as {
      parentElement?: Element | null;
      closest?: (selector: string) => Element | null;
    };
    if (typeof candidate.closest === 'function') {
      element = target as Element;
    } else if (candidate.parentElement) {
      element = candidate.parentElement;
    }
  }
  if (!element || typeof element.closest !== 'function') {
    return false;
  }
  return Boolean(
    element.closest(
      'a, button, input, select, textarea, [contenteditable="true"], [role="button"], [role="link"], summary',
    ),
  );
}

export function computeEpubScrolledPageTurn(params: {
  direction: 'next' | 'previous';
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  minStepPx?: number;
  stepRatio?: number;
}): {
  moved: boolean;
  targetTop: number;
  boundaryReached: boolean;
} {
  const safeClientHeight = Math.max(120, Math.round(params.clientHeight));
  const step = Math.max(
    params.minStepPx ?? 120,
    Math.round(safeClientHeight * (params.stepRatio ?? 0.9)),
  );
  const maxScroll = Math.max(0, Math.round(params.scrollHeight - params.clientHeight));
  const currentTop = Math.max(0, Math.round(params.scrollTop));

  if (params.direction === 'next') {
    if (currentTop >= maxScroll - 4) {
      return { moved: false, targetTop: maxScroll, boundaryReached: true };
    }
    const targetTop = Math.min(maxScroll, currentTop + step);
    return {
      moved: targetTop - currentTop >= 2,
      targetTop,
      boundaryReached: false,
    };
  }

  if (currentTop <= 4) {
    return { moved: false, targetTop: 0, boundaryReached: true };
  }
  const targetTop = Math.max(0, currentTop - step);
  return {
    moved: currentTop - targetTop >= 2,
    targetTop,
    boundaryReached: false,
  };
}

export function shouldSyncOfflineAudioOnManualNavigation(params: {
  explicitManualNav: boolean;
  targetChunkIndex: number;
  currentChunkIndex: number;
  targetStartSec: number;
  activePlaySec: number;
  chunkDurationSec: number;
  anchorCharOffset: number;
  lastSyncedOffset: number;
}): boolean {
  if (params.targetChunkIndex !== params.currentChunkIndex) {
    return true;
  }
  const timeThresholdSec = params.explicitManualNav ? 0.8 : 2.2;
  const charThreshold = params.explicitManualNav ? 80 : 200;
  if (
    params.chunkDurationSec > 0 &&
    Math.abs(params.targetStartSec - params.activePlaySec) >= timeThresholdSec
  ) {
    return true;
  }
  if (
    params.lastSyncedOffset < 0 ||
    Math.abs(params.anchorCharOffset - params.lastSyncedOffset) >= charThreshold
  ) {
    return true;
  }
  return false;
}

export function shouldReanchorOnlineInSameChunk(params: {
  explicitManualNav: boolean;
  anchorSpineIndex: number;
  lastSyncedSpineIndex: number;
  anchorCharOffset: number;
  lastSyncedOffset: number;
  activeChunkStartOffset: number;
  minManualDeltaChars?: number;
}): boolean {
  if (
    params.explicitManualNav &&
    params.lastSyncedSpineIndex >= 0 &&
    params.anchorSpineIndex !== params.lastSyncedSpineIndex
  ) {
    return true;
  }
  const referenceOffset =
    params.lastSyncedOffset >= 0 ? params.lastSyncedOffset : params.activeChunkStartOffset;
  const threshold = params.explicitManualNav ? (params.minManualDeltaChars ?? 90) : 420;
  return Math.abs(params.anchorCharOffset - referenceOffset) >= threshold;
}
