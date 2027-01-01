import { Capacitor } from '@capacitor/core';
import { BackgroundReaderAudio } from '@khosach/ebook-folder-picker';
import { log } from '../utils/logger';

export interface SleepTimerState {
  isActive: boolean;
  totalMinutes: number;
  remainingSeconds: number;
  targetEndTimeMs: number | null;
}

export const DEFAULT_SLEEP_TIMER_MINUTES = 30;

type SleepTimerListener = (state: SleepTimerState) => void;
type SleepTimerExpireCallback = () => void | Promise<void>;

let activeTargetEndTimeMs: number | null = null;
let activeTotalMinutes = DEFAULT_SLEEP_TIMER_MINUTES;
let intervalTimer: number | null = null;
let onExpireCallback: SleepTimerExpireCallback | null = null;
let nativeListenerAttached = false;
let nativeListenerPromise: Promise<void> | null = null;
let isTriggeringExpire = false;
const listeners = new Set<SleepTimerListener>();

function isNativePlatformSafe(): boolean {
  try {
    return typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function ensureNativeSleepTimerListener(): void {
  if (!isNativePlatformSafe() || nativeListenerAttached || nativeListenerPromise) return;
  nativeListenerPromise = BackgroundReaderAudio.addListener('sleepTimerExpired', () => {
    log.info('[SleepTimer] Nhận sự kiện hết giờ từ dịch vụ nền Android.');
    void triggerExpire();
  })
    .then(() => {
      nativeListenerAttached = true;
    })
    .catch((err) => {
      log.warn('[SleepTimer] Không thể đăng ký listener sleepTimerExpired native:', err);
    })
    .finally(() => {
      nativeListenerPromise = null;
    });
}

function syncNativeSleepTimer(targetEndTimeMs: number | null): void {
  if (!isNativePlatformSafe()) return;
  if (targetEndTimeMs === null) {
    void BackgroundReaderAudio.cancelSleepTimer().catch((err) => {
      log.warn('[SleepTimer] Không thể hủy hẹn giờ native:', err);
    });
    return;
  }
  ensureNativeSleepTimerListener();
  const durationMs = Math.max(1000, targetEndTimeMs - Date.now());
  void BackgroundReaderAudio.setSleepTimer({ durationMs, targetEndTimeMs }).catch((err) => {
    log.warn('[SleepTimer] Không thể đặt hẹn giờ native:', err);
  });
}

function computeRemainingSeconds(): number {
  if (!activeTargetEndTimeMs) return 0;
  return Math.max(0, Math.ceil((activeTargetEndTimeMs - Date.now()) / 1000));
}

export function getSleepTimerState(): SleepTimerState {
  const remainingSeconds = computeRemainingSeconds();
  const isActive = activeTargetEndTimeMs !== null && remainingSeconds > 0;
  return {
    isActive,
    totalMinutes: activeTotalMinutes,
    remainingSeconds,
    targetEndTimeMs: activeTargetEndTimeMs,
  };
}

function notifyListeners(): void {
  const state = getSleepTimerState();
  for (const listener of listeners) {
    try {
      listener(state);
    } catch (err) {
      log.warn('[SleepTimer] Lỗi listener cập nhật trạng thái:', err);
    }
  }
}

export function subscribeSleepTimer(listener: SleepTimerListener): () => void {
  listeners.add(listener);
  listener(getSleepTimerState());
  return () => {
    listeners.delete(listener);
  };
}

function clearInternalTimer(): void {
  if (intervalTimer !== null) {
    globalThis.clearInterval(intervalTimer);
    intervalTimer = null;
  }
}

async function triggerExpire(): Promise<void> {
  if (isTriggeringExpire) return;
  if (activeTargetEndTimeMs === null && onExpireCallback === null) return;
  isTriggeringExpire = true;
  clearInternalTimer();
  activeTargetEndTimeMs = null;
  const cb = onExpireCallback;
  onExpireCallback = null;
  notifyListeners();

  try {
    if (cb) {
      await cb();
    }
  } catch (err) {
    log.error('[SleepTimer] Lỗi khi thực thi lệnh tắt app/dừng phát:', err);
  } finally {
    isTriggeringExpire = false;
  }
}

export function checkSleepTimerExpiration(): boolean {
  if (activeTargetEndTimeMs !== null && Date.now() >= activeTargetEndTimeMs) {
    void triggerExpire();
    return true;
  }
  return false;
}

export function startSleepTimer(
  minutes: number = DEFAULT_SLEEP_TIMER_MINUTES,
  onExpire?: SleepTimerExpireCallback,
): void {
  clearInternalTimer();

  const safeMinutes = Math.min(720, Math.max(1, Math.round(Number(minutes) || DEFAULT_SLEEP_TIMER_MINUTES)));
  activeTotalMinutes = safeMinutes;
  activeTargetEndTimeMs = Date.now() + safeMinutes * 60 * 1000;
  if (onExpire) {
    onExpireCallback = onExpire;
  }

  syncNativeSleepTimer(activeTargetEndTimeMs);
  notifyListeners();

  intervalTimer = globalThis.setInterval(() => {
    if (checkSleepTimerExpiration()) {
      return;
    }
    notifyListeners();
  }, 1000) as unknown as number;

  log.info(`[SleepTimer] Đã hẹn giờ tắt app sau ${safeMinutes} phút.`);
}

export function extendSleepTimer(extraMinutes: number): void {
  if (!activeTargetEndTimeMs) {
    startSleepTimer(extraMinutes);
    return;
  }
  const addedMs = Math.max(1, Math.round(extraMinutes)) * 60 * 1000;
  activeTargetEndTimeMs += addedMs;
  activeTotalMinutes += Math.round(extraMinutes);
  syncNativeSleepTimer(activeTargetEndTimeMs);
  notifyListeners();
  log.info(`[SleepTimer] Đã gia hạn thêm ${extraMinutes} phút.`);
}

export function cancelSleepTimer(): void {
  clearInternalTimer();
  const hadTimer = activeTargetEndTimeMs !== null;
  activeTargetEndTimeMs = null;
  onExpireCallback = null;
  syncNativeSleepTimer(null);
  notifyListeners();
  if (hadTimer) {
    log.info('[SleepTimer] Đã hủy hẹn giờ tắt app.');
  }
}

export function formatSleepTimerRemaining(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '00:00';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');

  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function formatSleepTimerShortBadge(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
  const minutes = Math.ceil(totalSeconds / 60);
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  if (minutes > 1) {
    return `${minutes}m`;
  }
  return `${totalSeconds}s`;
}
