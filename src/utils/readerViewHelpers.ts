import type { ReaderFormat } from '../services/bookReaderEngine';
import { isCopyrightRecitationError } from '../services/readerTtsCoordinator';
import { CopyrightRetryFailedError } from '../services/readerTtsService';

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

export const READER_SCROLL_DRAG_THRESHOLD_PX = 8;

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
  if (status === 503 || kind === 'TRANSIENT' || /high demand|unavailable|overloaded|\b503\b/i.test(clean)) {
    return 'Máy chủ Gemini TTS đang quá tải tạm thời (503). Hãy bấm "Thử tải lại" sau ít giây.';
  }
  if (/encoder|mediacodec|opus|muxer|compressed/i.test(clean)) {
    return 'Lỗi bộ nén âm thanh trên thiết bị khi xử lý đoạn audio.';
  }
  if (/timeout|timed out|socket|network|failed to fetch|econn|connection|dns|offline|aborted|cancel/i.test(clean)) {
    return 'Kết nối mạng bị gián đoạn hoặc quá thời gian chờ. Kiểm tra mạng rồi thử tải tiếp.';
  }
  if (status === 400 && clean) {
    return `Yêu cầu tạo âm thanh không hợp lệ (400): ${clean}`;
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

