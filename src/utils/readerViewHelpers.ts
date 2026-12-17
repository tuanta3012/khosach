import type { ReaderFormat } from '../services/bookReaderEngine';

export function getReaderErrorMessage(error: unknown, format: ReaderFormat): string {
  const detail = error instanceof Error ? error.message : 'Lỗi không xác định.';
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
