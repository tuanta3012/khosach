import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

const LOG_STORAGE_KEY = 'app_debug_logs';
const LEGACY_LOG_DATE_KEY = 'app_debug_log_date';
const MAX_LOG_CHARS = 160_000;
const FLUSH_DEBOUNCE_MS = 1_200;
const LOG_RETENTION_MS = 3 * 60 * 60 * 1000;

interface StoredLogEntry {
  timestamp: number;
  line: string;
}

let logEntries: StoredLogEntry[] = [];
let bufferInitialized = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let pruneTimer: ReturnType<typeof setTimeout> | null = null;

function getVietnamDateParts(date = new Date()): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const result: Record<string, string> = {};
  parts.forEach(({ type, value }) => {
    result[type] = value;
  });
  return result;
}

function formatVietnamTimestamp(date = new Date()): string {
  const parts = getVietnamDateParts(date);
  const milliseconds = String(date.getUTCMilliseconds()).padStart(3, '0');
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}.${milliseconds} GMT+07:00`;
}

function pruneLogEntries(now = Date.now()): void {
  const cutoff = now - LOG_RETENTION_MS;
  logEntries = logEntries.filter((entry) =>
    Number.isFinite(entry.timestamp) &&
    typeof entry.line === 'string' &&
    entry.timestamp >= cutoff,
  );
  logEntries.sort((left, right) => left.timestamp - right.timestamp);
  let retainedCharacters = logEntries.reduce((total, entry) => total + entry.line.length, 0);
  while (logEntries.length > 0 && retainedCharacters > MAX_LOG_CHARS) {
    const removed = logEntries.shift();
    retainedCharacters -= removed?.line.length || 0;
  }
}

function schedulePrune(): void {
  if (pruneTimer) clearTimeout(pruneTimer);
  if (logEntries.length === 0) {
    pruneTimer = null;
    return;
  }
  const nextExpiry = logEntries[0].timestamp + LOG_RETENTION_MS;
  pruneTimer = setTimeout(() => {
    pruneTimer = null;
    pruneLogEntries();
    flushLogsToStorage();
    schedulePrune();
  }, Math.max(1_000, nextExpiry - Date.now()));
  (pruneTimer as { unref?: () => void } | null)?.unref?.();
}

function ensureBufferLoaded() {
  if (bufferInitialized) return;
  bufferInitialized = true;
  try {
    const stored = localStorage.getItem(LOG_STORAGE_KEY);
    if (stored) {
      const parsed: unknown = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        logEntries = parsed.filter((entry): entry is StoredLogEntry =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as StoredLogEntry).timestamp === 'number' &&
          typeof (entry as StoredLogEntry).line === 'string',
        );
      } else {
        logEntries = [];
      }
    }
    localStorage.removeItem(LEGACY_LOG_DATE_KEY);
    pruneLogEntries();
    schedulePrune();
  } catch (error) {
    logEntries = [];
    try {
      localStorage.removeItem(LOG_STORAGE_KEY);
    } catch (storageError) {
      originalConsole.warn('[Logger] Could not clear legacy log storage.', storageError);
    }
    originalConsole.warn('[Logger] Could not load stored diagnostic logs.', error);
  }
}

export function flushLogsToStorage(): void {
  ensureBufferLoaded();
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    pruneLogEntries();
    localStorage.setItem(LOG_STORAGE_KEY, JSON.stringify(logEntries));
  } catch (error) {
    // ignore storage quota errors
    originalConsole.warn('[Logger] Could not persist diagnostic logs.', error);
  }
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushLogsToStorage();
  }, FLUSH_DEBOUNCE_MS);
  (flushTimer as { unref?: () => void } | null)?.unref?.();
}

function sanitizeLogText(value: string): string {
  return value
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
    .replace(/((?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token)\s*[:=]\s*)[^\s,;"']+/gi, '$1[REDACTED]')
    .replace(/((?:remix[-_]?user(?:id|key))\s*[:=]\s*)[^;\s,;"']+/gi, '$1[REDACTED]')
    .replace(/((?:cookie|set-cookie)\s*[:=]\s*)[^;\r\n]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
}

function sanitizeLogValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === 'string') return sanitizeLogText(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeLogText(value.message),
      ...(value.stack ? { stack: sanitizeLogText(value.stack) } : {}),
    };
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (depth >= 5) return '[MaxDepth]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, seen, depth + 1));
  }
  const sanitized: Record<string, unknown> = {};
  Object.entries(value).forEach(([key, item]) => {
    if (/api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|password|cookie|remix[-_]?user(?:id|key)/i.test(key)) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = sanitizeLogValue(item, seen, depth + 1);
    }
  });
  return sanitized;
}

function formatArg(arg: unknown): string {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  const sanitized = sanitizeLogValue(arg);
  if (typeof sanitized === 'string') return sanitized;
  if (typeof sanitized === 'object') {
    try {
      return JSON.stringify(sanitized);
    } catch {
      return String(sanitized);
    }
  }
  return String(sanitized);
}

function sanitizeConsoleArgs(args: unknown[]): unknown[] {
  return args.map((arg) => sanitizeLogValue(arg));
}

function appendLog(level: string, message: string, ...args: unknown[]) {
  try {
    ensureBufferLoaded();
    const timestamp = Date.now();
    pruneLogEntries(timestamp);
    const formattedArgs = args.length > 0 ? ' ' + args.map(formatArg).join(' ') : '';
    const entry = `[${level}] ${formatVietnamTimestamp(new Date(timestamp))}: ${sanitizeLogText(message)}${formattedArgs}\n`;
    logEntries.push({ timestamp, line: entry });
    pruneLogEntries(timestamp);
    schedulePrune();
    if (level === 'ERROR') {
      flushLogsToStorage();
    } else {
      scheduleFlush();
    }
  } catch {
    // ignore
  }
}

// Hook original console methods
const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const DEBUG_VERBOSE_STORAGE_KEY = 'app_debug_verbose';

export function isVerboseDebugEnabled(): boolean {
  try {
    if (
      typeof window !== 'undefined' &&
      (window as { __KHOSACH_DEBUG_LOGS__?: boolean }).__KHOSACH_DEBUG_LOGS__ === true
    ) {
      return true;
    }
    return typeof localStorage !== 'undefined' && localStorage.getItem(DEBUG_VERBOSE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export const log = {
  debug: (message: string, ...args: unknown[]) => {
    if (!isVerboseDebugEnabled()) return;
    appendLog('DEBUG', message, ...args);
    originalConsole.info(sanitizeLogText(message), ...sanitizeConsoleArgs(args));
  },
  info: (message: string, ...args: unknown[]) => {
    appendLog('INFO', message, ...args);
    originalConsole.info(sanitizeLogText(message), ...sanitizeConsoleArgs(args));
  },
  warn: (message: string, ...args: unknown[]) => {
    appendLog('WARN', message, ...args);
    originalConsole.warn(sanitizeLogText(message), ...sanitizeConsoleArgs(args));
  },
  error: (message: string, ...args: unknown[]) => {
    appendLog('ERROR', message, ...args);
    originalConsole.error(sanitizeLogText(message), ...sanitizeConsoleArgs(args));
  },
  tts: (event: string, details: Record<string, unknown> = {}) => {
    const message = `[ReaderTTS] ${event}`;
    appendLog('INFO', message, details);
    originalConsole.info(sanitizeLogText(message), ...sanitizeConsoleArgs([details]));
  },
  ttsDebug: (event: string, details: Record<string, unknown> = {}) => {
    if (!isVerboseDebugEnabled()) return;
    const message = `[ReaderTTS] ${event}`;
    appendLog('DEBUG', message, details);
    originalConsole.info(sanitizeLogText(message), ...sanitizeConsoleArgs([details]));
  },
};

// Intercept global console so any background service logs are stored
console.log = (message?: any, ...optionalParams: any[]) => {
  appendLog('LOG', String(message ?? ''), ...optionalParams);
  originalConsole.log(...sanitizeConsoleArgs([message, ...optionalParams]));
};
console.info = (message?: any, ...optionalParams: any[]) => {
  appendLog('INFO', String(message ?? ''), ...optionalParams);
  originalConsole.info(...sanitizeConsoleArgs([message, ...optionalParams]));
};
console.warn = (message?: any, ...optionalParams: any[]) => {
  appendLog('WARN', String(message ?? ''), ...optionalParams);
  originalConsole.warn(...sanitizeConsoleArgs([message, ...optionalParams]));
};
console.error = (message?: any, ...optionalParams: any[]) => {
  appendLog('ERROR', String(message ?? ''), ...optionalParams);
  originalConsole.error(...sanitizeConsoleArgs([message, ...optionalParams]));
};

if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => {
    const msg = typeof event.message === 'string' ? event.message : '';
    if (
      msg.includes('ResizeObserver loop completed with undelivered notifications') ||
      msg.includes('ResizeObserver loop limit exceeded')
    ) {
      event.stopImmediatePropagation?.();
      return;
    }
    appendLog('ERROR', '[GlobalError] Lỗi JavaScript không xác định.', event.message, {
      filename: event.filename,
      line: event.lineno,
      column: event.colno,
    }, event.error);
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const msg = reason instanceof Error ? reason.message : String(reason || '');
    if (
      msg.includes('ResizeObserver loop') ||
      reason?.name === 'AbortError' ||
      msg.includes('Đã hủy yêu cầu đọc sách') ||
      msg.includes('Đã tạm dừng tải AudioBook')
    ) {
      event.preventDefault?.();
      return;
    }
    appendLog('ERROR', '[UnhandledRejection] Promise bị từ chối nhưng không được xử lý.', event.reason);
  });
  window.addEventListener('pagehide', flushLogsToStorage);
  window.addEventListener('beforeunload', flushLogsToStorage);
}

export function getStoredLogsText(appVersion?: string): string {
  flushLogsToStorage();
  let platform = 'web';
  try {
    platform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
  } catch {}
  let storedKeyCount = 0;
  try {
    const rawKeys = localStorage.getItem('gemini_api_keys_v1');
    const parsed = rawKeys ? JSON.parse(rawKeys) : [];
    storedKeyCount = Array.isArray(parsed) ? parsed.length : 0;
  } catch {}

  let preferFallbackTts = false;
  try {
    preferFallbackTts = localStorage.getItem('khosach_tts_prefer_fallback_model_v1') === 'true';
  } catch {}
  const primaryTts = preferFallbackTts ? 'gemini-3.8-flash-lite-tts' : 'gemini-3.8-flash-tts';
  const fallbackTts = preferFallbackTts ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';

  const header = [
    '=== KHO SÁCH CÁ NHÂN - DIAGNOSTIC LOG ===',
    `ExportedAt: ${formatVietnamTimestamp()}`,
    'Timezone: Asia/Ho_Chi_Minh (GMT+07:00)',
    `AppVersion: ${appVersion || 'unknown'}`,
    `Platform: ${platform}`,
    `ConfiguredKeys: ${storedKeyCount}`,
    'ActiveChatModel: gemini-3.5-flash-lite',
    `ActiveTtsModel: primary=${primaryTts}, fallback=${fallbackTts}`,
    'LogRetention: rolling 3 hours',
    '=========================================',
    '',
  ].join('\n');

  const body = logEntries.map((entry) => entry.line).join('').trim()
    ? logEntries.map((entry) => entry.line).join('')
    : '(Chưa có log nào trong vòng 3 giờ gần nhất.)\n';
  return `${header}${body}`;
}

export function clearStoredLogs(): void {
  logEntries = [];
  bufferInitialized = true;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pruneTimer) {
    clearTimeout(pruneTimer);
    pruneTimer = null;
  }
  try {
    localStorage.removeItem(LOG_STORAGE_KEY);
    localStorage.removeItem(LEGACY_LOG_DATE_KEY);
  } catch (error) {
    originalConsole.warn('[Logger] Could not clear diagnostic logs.', error);
  }
}

export interface ExportLogsResult {
  success: boolean;
  message: string;
  fileName?: string;
}

export const downloadLogs = async (appVersion?: string): Promise<ExportLogsResult> => {
  const logsText = getStoredLogsText(appVersion);
  const parts = getVietnamDateParts();
  const stamp = `${parts.day}-${parts.month}-${parts.year}_${parts.hour}-${parts.minute}-${parts.second}_VN`;
  const fileName = `khosach_logs_${stamp}.txt`;

  let isNative = false;
  try {
    isNative = Capacitor.isNativePlatform();
  } catch {
    isNative = false;
  }

  if (!isNative) {
    try {
      const blob = new Blob([logsText], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        if (a.parentNode) a.parentNode.removeChild(a);
      }, 2500);
      return {
        success: true,
        fileName,
        message: `Đã tải xuống ${fileName}`,
      };
    } catch (err) {
      return {
        success: false,
        message: `Không thể tải log: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  try {
    const cacheFile = await Filesystem.writeFile({
      path: fileName,
      data: logsText,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await Share.share({
      title: fileName,
      text: `Nhật ký ứng dụng Kho Sách (${fileName})`,
      files: [cacheFile.uri],
      dialogTitle: 'Chia sẻ file log',
    });

    return {
      success: true,
      fileName,
      message: 'Đã mở bảng chia sẻ log.',
    };
  } catch (err) {
    return {
      success: false,
      message: `Lỗi xuất log trên thiết bị: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
};
