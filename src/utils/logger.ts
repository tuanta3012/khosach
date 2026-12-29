import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

const LOG_META_STORAGE_KEY = 'khosach_log_meta_v1';
const LEGACY_LOG_STORAGE_KEY = 'app_debug_logs';
const LEGACY_LOG_DATE_KEY = 'app_debug_log_date';
const DEBUG_VERBOSE_STORAGE_KEY = 'app_debug_verbose';

const LOG_DB_NAME = 'khosach_diagnostic_logs_v1';
const LOG_DB_VERSION = 1;
const LOG_STORE_NAME = 'snapshots';
const SNAPSHOT_META_KEY = 'meta';
const SNAPSHOT_PROTECTED_KEY = 'protected';
const SNAPSHOT_DETAIL_KEY = 'detail';

export const LOG_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_PROTECTED_CHARS = 350_000;
const MAX_PROTECTED_ENTRIES = 2_000;
const MAX_DETAIL_CHARS = 1_200_000;
const MAX_DETAIL_ENTRIES = 8_000;
const COALESCE_WINDOW_MS = 60_000;
const FLUSH_DEBOUNCE_MS = 1_500;
const ERROR_FLUSH_DEBOUNCE_MS = 250;
const PRUNE_MIN_INTERVAL_MS = 60_000;
const MAX_LATENCY_SAMPLES_PER_CATEGORY = 500;
const MAX_DIGEST_ITEMS = 40;

export type LogLevel = 'DEBUG' | 'LOG' | 'INFO' | 'WARN' | 'ERROR';
export type LogLane = 'protected' | 'detail';
export type LogCategory = 'TTS' | 'OCR' | 'AUDIOBOOK' | 'QUOTA' | 'READER' | 'SYNC' | 'APP';

interface StoredLogEntry {
  timestamp: number;
  lastTimestamp: number;
  session: string;
  level: LogLevel;
  category: LogCategory;
  event: string;
  signature: string;
  line: string;
  repeatCount: number;
  durationMs?: number;
  anomalyTags?: string[];
}

interface LogVersionMeta {
  version: string;
  previousVersion?: string;
  initializedAt: number;
  sessionCount: number;
  lastSessionAt: number;
}

interface LatencySummary {
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

let protectedEntries: StoredLogEntry[] = [];
let detailEntries: StoredLogEntry[] = [];
let protectedChars = 0;
let detailChars = 0;
let lastPruneAt = 0;
let logMeta: LogVersionMeta | null = null;
let currentSessionId = 'S1';
let currentAppVersion = 'unknown';
let versionResetPending = false;
let protectedDirty = false;
let detailDirty = false;
let metaDirty = false;
let hydratePromise: Promise<void> | null = null;
let hydrated = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushTimerIsUrgent = false;
let pruneTimer: ReturnType<typeof setTimeout> | null = null;
let activeFlushPromise: Promise<void> | null = null;
let flushQueued = false;
let dbPromise: Promise<IDBDatabase | null> | null = null;
let startupSnapshotRecordedForVersion: string | null = null;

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

function formatCompactTime(timestamp: number): string {
  const date = new Date(timestamp);
  const parts = getVietnamDateParts(date);
  const milliseconds = String(date.getUTCMilliseconds()).padStart(3, '0');
  return `${parts.day}/${parts.month} ${parts.hour}:${parts.minute}:${parts.second}.${milliseconds}`;
}

function sanitizeVersionTag(version?: string): string {
  const clean = (version || 'unknown').trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  return clean || 'unknown';
}

function readLocalMeta(): LogVersionMeta | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(LOG_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LogVersionMeta>;
    if (!parsed || typeof parsed.version !== 'string' || !parsed.version) return null;
    return {
      version: parsed.version,
      ...(typeof parsed.previousVersion === 'string' && parsed.previousVersion
        ? { previousVersion: parsed.previousVersion }
        : {}),
      initializedAt: typeof parsed.initializedAt === 'number' ? parsed.initializedAt : Date.now(),
      sessionCount: typeof parsed.sessionCount === 'number' && parsed.sessionCount > 0 ? Math.floor(parsed.sessionCount) : 1,
      lastSessionAt: typeof parsed.lastSessionAt === 'number' ? parsed.lastSessionAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeLocalMeta(meta: LogVersionMeta): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LOG_META_STORAGE_KEY, JSON.stringify(meta));
    localStorage.removeItem(LEGACY_LOG_STORAGE_KEY);
    localStorage.removeItem(LEGACY_LOG_DATE_KEY);
  } catch {
    // Ignore storage quota errors
  }
}

function openLogDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(LOG_DB_NAME, LOG_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(LOG_STORE_NAME)) {
          db.createObjectStore(LOG_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      request.onblocked = () => resolve(null);
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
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

function formatSanitizedArg(sanitized: unknown): string {
  if (sanitized === null) return 'null';
  if (sanitized === undefined) return 'undefined';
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

function classifyLogCategory(message: string): LogCategory {
  const lower = message.toLowerCase();
  if (
    lower.includes('pdf.ocr') ||
    lower.includes('pdf.unit') ||
    lower.includes('pdf.frontmatter') ||
    lower.includes('[audiobook pdf]') ||
    lower.includes('ocr ')
  ) {
    return 'OCR';
  }
  if (
    lower.includes('quota.') ||
    lower.includes('api.request') ||
    lower.includes('dispatch.') ||
    lower.includes('no-slot')
  ) {
    return 'QUOTA';
  }
  if (
    lower.includes('audiobook.') ||
    lower.includes('[audiobook]') ||
    lower.includes('audio.cache')
  ) {
    return 'AUDIOBOOK';
  }
  if (
    lower.includes('[readertts]') ||
    lower.includes('tts.') ||
    lower.includes('stream.') ||
    lower.includes('playlist.') ||
    lower.includes('audio.playback') ||
    lower.includes('voice-preview') ||
    lower.includes('translation.')
  ) {
    return 'TTS';
  }
  if (
    lower.includes('reader.') ||
    lower.includes('player.') ||
    lower.includes('[readerview]') ||
    lower.includes('epub')
  ) {
    return 'READER';
  }
  if (
    lower.includes('sync') ||
    lower.includes('drive') ||
    lower.includes('firestore') ||
    lower.includes('backup') ||
    lower.includes('[library]')
  ) {
    return 'SYNC';
  }
  return 'APP';
}

function extractDurationMs(args: unknown[]): number | undefined {
  for (const arg of args) {
    if (!arg || typeof arg !== 'object' || Array.isArray(arg)) continue;
    const obj = arg as Record<string, unknown>;
    const candidateKeys = ['durationMs', 'elapsedMs', 'latencyMs', 'ttfaMs', 'firstAudioMs', 'waitMs'];
    for (const key of candidateKeys) {
      const value = obj[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000) {
        return Math.round(value);
      }
    }
  }
  return undefined;
}

function detectAnomalyTags(level: LogLevel, text: string): string[] {
  const tags: string[] = [];
  const cleanedLower = text
    .toLowerCase()
    .replace(/"[a-z0-9_.-]+":\s*false\b/g, '')
    .replace(/\b[a-z0-9_.-]+=false\b/g, '');
  if (
    level === 'ERROR' ||
    level === 'WARN' ||
    cleanedLower.includes('error') ||
    cleanedLower.includes('fail')
  ) {
    if (/\b429\b|http429|rate[\s_-]*limit|\brpm\b|\btpm\b|resource_exhausted/.test(cleanedLower)) {
      tags.push('429');
    }
    if (/\b503\b|overload|unavailable/.test(cleanedLower)) tags.push('503');
    if (/\b400\b|http400|"status":\s*400/.test(cleanedLower)) tags.push('400');
  }
  if (/\btimeout\b|timed[\s_-]*out|\bdeadline\b/.test(cleanedLower)) tags.push('timeout');
  if (/recitation|copyright/.test(cleanedLower)) tags.push('recitation');
  if (/no-slot-available|no-key-available|all-keys-/.test(cleanedLower)) tags.push('no-slot');
  if (/fallback|queued-fallback|recitation\.split/.test(cleanedLower)) tags.push('fallback');
  return tags;
}

function isProtectedEvent(level: LogLevel, message: string, tags: string[]): boolean {
  if (level === 'ERROR' || level === 'WARN') return true;
  if (
    message.includes('[SessionStart]') ||
    message.includes('[VersionUpgrade]') ||
    message.includes('[GlobalError]') ||
    message.includes('[UnhandledRejection]')
  ) {
    return true;
  }
  return tags.some((tag) => tag === '429' || tag === '503' || tag === '400' || tag === 'no-slot');
}

function extractEventName(message: string): string {
  const trimmed = message.trim();
  if (trimmed.startsWith('[ReaderTTS] ')) {
    return trimmed.slice('[ReaderTTS] '.length).split(/\s+/)[0] || trimmed;
  }
  const bracketMatch = /^(\[[^\]]+\]\s*[^\s:]+)/.exec(trimmed);
  if (bracketMatch) return bracketMatch[1];
  return trimmed.slice(0, 80);
}

function normalizeDigestKey(entry: StoredLogEntry): string {
  const cleanLine = entry.line
    .replace(/\b\d{4,}\b/g, '#')
    .replace(/"requestId":"[^"]*"/g, '"requestId":"*"')
    .replace(/"playbackId":"[^"]*"/g, '"playbackId":"*"')
    .slice(0, 180);
  return `${entry.level}|${entry.category}|${entry.event}|${cleanLine}`;
}

function pruneLane(
  entries: StoredLogEntry[],
  maxEntries: number,
  maxChars: number,
  now: number,
): { kept: StoredLogEntry[]; chars: number } {
  const cutoff = now - LOG_RETENTION_MS;
  const kept = entries.filter((entry) =>
    entry &&
    typeof entry === 'object' &&
    Number.isFinite(entry.timestamp) &&
    typeof entry.line === 'string' &&
    (entry.lastTimestamp ?? entry.timestamp) >= cutoff,
  );
  let needsSort = false;
  for (let i = 1; i < kept.length; i += 1) {
    if (kept[i].timestamp < kept[i - 1].timestamp) {
      needsSort = true;
      break;
    }
  }
  if (needsSort) {
    kept.sort((left, right) => left.timestamp - right.timestamp);
  }

  let excessCount = kept.length > maxEntries ? kept.length - maxEntries : 0;
  if (excessCount > 0) {
    kept.splice(0, excessCount);
  }
  let retainedChars = 0;
  for (let i = 0; i < kept.length; i += 1) {
    retainedChars += kept[i].line.length;
  }
  if (retainedChars > maxChars) {
    let dropCount = 0;
    while (dropCount < kept.length && retainedChars > maxChars) {
      retainedChars -= kept[dropCount].line.length;
      dropCount += 1;
    }
    if (dropCount > 0) {
      kept.splice(0, dropCount);
    }
  }
  return { kept, chars: retainedChars };
}

function trimLaneBoundsInPlace(
  lane: StoredLogEntry[],
  chars: number,
  maxEntries: number,
  maxChars: number,
): { chars: number; trimmed: boolean } {
  let dropCount = lane.length > maxEntries ? lane.length - maxEntries : 0;
  let nextChars = chars;
  for (let i = 0; i < dropCount; i += 1) {
    nextChars -= lane[i].line.length;
  }
  while (dropCount < lane.length && nextChars > maxChars) {
    nextChars -= lane[dropCount].line.length;
    dropCount += 1;
  }
  if (dropCount > 0) {
    lane.splice(0, dropCount);
    return { chars: Math.max(0, nextChars), trimmed: true };
  }
  return { chars: Math.max(0, nextChars), trimmed: false };
}

function pruneAllEntries(now = Date.now()): boolean {
  lastPruneAt = now;
  const prevProtectedLen = protectedEntries.length;
  const prevDetailLen = detailEntries.length;
  const nextProtected = pruneLane(protectedEntries, MAX_PROTECTED_ENTRIES, MAX_PROTECTED_CHARS, now);
  const nextDetail = pruneLane(detailEntries, MAX_DETAIL_ENTRIES, MAX_DETAIL_CHARS, now);
  protectedEntries = nextProtected.kept;
  protectedChars = nextProtected.chars;
  detailEntries = nextDetail.kept;
  detailChars = nextDetail.chars;
  const changed = protectedEntries.length !== prevProtectedLen || detailEntries.length !== prevDetailLen;
  if (changed) {
    protectedDirty = true;
    detailDirty = true;
  }
  return changed;
}

function schedulePrune(forceReschedule = false): void {
  if (pruneTimer && !forceReschedule) return;
  if (pruneTimer) {
    clearTimeout(pruneTimer);
    pruneTimer = null;
  }
  const earliestProtected = protectedEntries[0]?.timestamp;
  const earliestDetail = detailEntries[0]?.timestamp;
  const earliest = Math.min(
    earliestProtected ?? Number.POSITIVE_INFINITY,
    earliestDetail ?? Number.POSITIVE_INFINITY,
  );
  if (!Number.isFinite(earliest)) {
    return;
  }
  const nextExpiry = earliest + LOG_RETENTION_MS;
  pruneTimer = setTimeout(() => {
    pruneTimer = null;
    if (pruneAllEntries()) {
      scheduleFlush();
    }
    schedulePrune(true);
  }, Math.max(5_000, nextExpiry - Date.now()));
  (pruneTimer as { unref?: () => void } | null)?.unref?.();
}

function mergeStoredEntries(existing: StoredLogEntry[], current: StoredLogEntry[]): StoredLogEntry[] {
  if (existing.length === 0) return current;
  if (current.length === 0) return existing;
  const seen = new Set<string>();
  const merged: StoredLogEntry[] = [];
  for (const item of [...existing, ...current]) {
    if (!item || typeof item.timestamp !== 'number' || typeof item.line !== 'string') continue;
    const key = `${item.timestamp}|${item.session}|${item.level}|${item.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  merged.sort((left, right) => left.timestamp - right.timestamp);
  return merged;
}

function idbGet<T>(store: IDBObjectStore, key: IDBValidKey): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    try {
      const request = store.get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function ensureHydrated(): Promise<void> {
  if (hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    if (versionResetPending) {
      hydrated = true;
      return;
    }
    const db = await openLogDb();
    if (!db) {
      hydrated = true;
      return;
    }
    try {
      const tx = db.transaction(LOG_STORE_NAME, 'readonly');
      const store = tx.objectStore(LOG_STORE_NAME);
      const [storedMeta, storedProtected, storedDetail] = await Promise.all([
        idbGet<LogVersionMeta>(store, SNAPSHOT_META_KEY),
        idbGet<StoredLogEntry[]>(store, SNAPSHOT_PROTECTED_KEY),
        idbGet<StoredLogEntry[]>(store, SNAPSHOT_DETAIL_KEY),
      ]);

      const activeVersion = logMeta?.version || currentAppVersion;
      if (storedMeta && storedMeta.version === activeVersion) {
        if (Array.isArray(storedProtected)) {
          protectedEntries = mergeStoredEntries(storedProtected, protectedEntries);
        }
        if (Array.isArray(storedDetail)) {
          detailEntries = mergeStoredEntries(storedDetail, detailEntries);
        }
        if (!logMeta) {
          logMeta = { ...storedMeta };
          currentSessionId = `S${storedMeta.sessionCount}`;
        }
        pruneAllEntries();
        schedulePrune(true);
      } else if (storedMeta && storedMeta.version !== activeVersion) {
        if (logMeta && !logMeta.previousVersion) {
          logMeta.previousVersion = storedMeta.version;
          writeLocalMeta(logMeta);
          metaDirty = true;
        }
        versionResetPending = true;
        protectedDirty = true;
        detailDirty = true;
      }
    } catch {
      // Ignore IDB read issues and keep RAM buffer active
    } finally {
      hydrated = true;
    }
  })();
  return hydratePromise;
}

async function performFlushAsync(): Promise<void> {
  if (!protectedDirty && !detailDirty && !metaDirty && !versionResetPending) return;
  const db = await openLogDb();
  if (!db) return;

  const shouldReset = versionResetPending;
  const writeMeta = shouldReset || metaDirty;
  const writeProtected = shouldReset || protectedDirty;
  const writeDetail = shouldReset || detailDirty;
  const metaSnapshot = logMeta ? { ...logMeta } : null;
  const protectedSnapshot = writeProtected ? protectedEntries.slice() : null;
  const detailSnapshot = writeDetail ? detailEntries.slice() : null;

  versionResetPending = false;
  metaDirty = false;
  protectedDirty = false;
  detailDirty = false;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(LOG_STORE_NAME, 'readwrite');
      const store = tx.objectStore(LOG_STORE_NAME);
      if (writeMeta && metaSnapshot) {
        store.put(metaSnapshot, SNAPSHOT_META_KEY);
      }
      if (writeProtected && protectedSnapshot) {
        store.put(protectedSnapshot, SNAPSHOT_PROTECTED_KEY);
      }
      if (writeDetail && detailSnapshot) {
        store.put(detailSnapshot, SNAPSHOT_DETAIL_KEY);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function flushLogsToStorage(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pruneAllEntries();
  if (logMeta) {
    writeLocalMeta(logMeta);
  }
  if (activeFlushPromise) {
    flushQueued = true;
    return;
  }
  activeFlushPromise = performFlushAsync()
    .catch(() => undefined)
    .finally(() => {
      activeFlushPromise = null;
      if (flushQueued) {
        flushQueued = false;
        flushLogsToStorage();
      }
    });
}

async function flushLogsNowAsync(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pruneAllEntries();
  if (logMeta) {
    writeLocalMeta(logMeta);
  }
  if (activeFlushPromise) {
    await activeFlushPromise;
  }
  await performFlushAsync();
}

function scheduleFlush(delayMs = FLUSH_DEBOUNCE_MS): void {
  const isUrgent = delayMs <= ERROR_FLUSH_DEBOUNCE_MS;
  if (flushTimer) {
    if (!isUrgent || flushTimerIsUrgent) return;
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushTimerIsUrgent = isUrgent;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushTimerIsUrgent = false;
    flushLogsToStorage();
  }, delayMs);
  (flushTimer as { unref?: () => void } | null)?.unref?.();
}

function gatherDeviceSnapshot(): Record<string, unknown> {
  let platform = 'web';
  try {
    platform = Capacitor.isNativePlatform() ? Capacitor.getPlatform() : 'web';
  } catch {}
  const info: Record<string, unknown> = { platform };
  if (typeof navigator !== 'undefined') {
    if (navigator.userAgent) info.ua = navigator.userAgent.slice(0, 140);
    if (typeof navigator.onLine === 'boolean') info.online = navigator.onLine;
    const navConn = (navigator as { connection?: { effectiveType?: string; downlink?: number } }).connection;
    if (navConn?.effectiveType) info.net = navConn.effectiveType;
    const navMem = (navigator as { deviceMemory?: number }).deviceMemory;
    if (typeof navMem === 'number') info.deviceMemGB = navMem;
  }
  if (typeof window !== 'undefined') {
    info.viewport = `${window.innerWidth}x${window.innerHeight}`;
  }
  if (typeof performance !== 'undefined') {
    const perfMem = (performance as { memory?: { usedJSHeapSize?: number; jsHeapSizeLimit?: number } }).memory;
    if (perfMem?.usedJSHeapSize) {
      info.jsHeapMB = Math.round(perfMem.usedJSHeapSize / (1024 * 1024));
    }
  }
  return info;
}

export function initDiagnosticLogger(appVersion: string): void {
  const normalizedVersion = (appVersion || 'unknown').trim() || 'unknown';
  currentAppVersion = normalizedVersion;
  const now = Date.now();
  const storedMeta = readLocalMeta();

  if (storedMeta && storedMeta.version === normalizedVersion) {
    if (!logMeta || logMeta.version !== normalizedVersion) {
      const nextSessionCount = storedMeta.sessionCount + 1;
      logMeta = {
        ...storedMeta,
        sessionCount: nextSessionCount,
        lastSessionAt: now,
      };
      currentSessionId = `S${nextSessionCount}`;
      writeLocalMeta(logMeta);
      metaDirty = true;
    }
    void ensureHydrated();
  } else {
    const previousVersion = storedMeta?.version;
    protectedEntries = [];
    detailEntries = [];
    protectedChars = 0;
    detailChars = 0;
    versionResetPending = true;
    hydrated = true;
    hydratePromise = Promise.resolve();
    logMeta = {
      version: normalizedVersion,
      ...(previousVersion ? { previousVersion } : {}),
      initializedAt: now,
      sessionCount: 1,
      lastSessionAt: now,
    };
    currentSessionId = 'S1';
    protectedDirty = true;
    detailDirty = true;
    metaDirty = true;
    writeLocalMeta(logMeta);
    if (previousVersion) {
      appendLog('INFO', `[VersionUpgrade] Đã làm mới log từ v${previousVersion} -> v${normalizedVersion}`, {
        previousVersion,
        version: normalizedVersion,
      });
    }
  }

  if (startupSnapshotRecordedForVersion !== `${normalizedVersion}:${currentSessionId}`) {
    startupSnapshotRecordedForVersion = `${normalizedVersion}:${currentSessionId}`;
    appendLog('INFO', `[SessionStart] Phiên ${currentSessionId} v${normalizedVersion}`, gatherDeviceSnapshot());
  }
  scheduleFlush();
}

function appendLog(
  level: LogLevel,
  message: string,
  ...args: unknown[]
): { safeMessage: string; safeArgs: unknown[] } {
  const safeMessage = sanitizeLogText(message);
  const safeArgs = args.length > 0 ? sanitizeConsoleArgs(args) : [];
  try {
    const now = Date.now();
    const formattedArgs = safeArgs.length > 0 ? ' ' + safeArgs.map(formatSanitizedArg).join(' ') : '';
    const lineContent = `${safeMessage}${formattedArgs}`;
    const category = classifyLogCategory(safeMessage);
    const event = extractEventName(safeMessage);
    const durationMs = extractDurationMs(safeArgs);
    const anomalyTags = detectAnomalyTags(level, lineContent);
    const signature = `${currentSessionId}|${level}|${category}|${lineContent}`;

    const targetProtected = isProtectedEvent(level, safeMessage, anomalyTags);
    const lane = targetProtected ? protectedEntries : detailEntries;
    const lastEntry = lane[lane.length - 1];

    if (
      lastEntry &&
      lastEntry.signature === signature &&
      now - lastEntry.lastTimestamp <= COALESCE_WINDOW_MS
    ) {
      lastEntry.repeatCount += 1;
      lastEntry.lastTimestamp = now;
      if (targetProtected) protectedDirty = true;
      else detailDirty = true;
    } else {
      const entry: StoredLogEntry = {
        timestamp: now,
        lastTimestamp: now,
        session: currentSessionId,
        level,
        category,
        event,
        signature,
        line: lineContent,
        repeatCount: 1,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(anomalyTags.length > 0 ? { anomalyTags } : {}),
      };
      lane.push(entry);
      if (targetProtected) {
        protectedChars += lineContent.length;
        const trimmed = trimLaneBoundsInPlace(lane, protectedChars, MAX_PROTECTED_ENTRIES, MAX_PROTECTED_CHARS);
        protectedChars = trimmed.chars;
        protectedDirty = true;
      } else {
        detailChars += lineContent.length;
        const trimmed = trimLaneBoundsInPlace(lane, detailChars, MAX_DETAIL_ENTRIES, MAX_DETAIL_CHARS);
        detailChars = trimmed.chars;
        detailDirty = true;
      }
    }

    const cutoff = now - LOG_RETENTION_MS;
    const oldestExpired =
      (protectedEntries.length > 0 && (protectedEntries[0].lastTimestamp ?? protectedEntries[0].timestamp) < cutoff) ||
      (detailEntries.length > 0 && (detailEntries[0].lastTimestamp ?? detailEntries[0].timestamp) < cutoff);
    if (oldestExpired && now - lastPruneAt >= PRUNE_MIN_INTERVAL_MS) {
      pruneAllEntries(now);
      schedulePrune(true);
    } else if (!pruneTimer) {
      schedulePrune();
    }

    if (level === 'ERROR') {
      scheduleFlush(ERROR_FLUSH_DEBOUNCE_MS);
    } else {
      scheduleFlush();
    }
  } catch {
    // Never break app execution from logger failures
  }
  return { safeMessage, safeArgs };
}

// Hook original console methods
const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

export function isVerboseDebugEnabled(): boolean {
  try {
    if (
      typeof window !== 'undefined' &&
      (window as { __KHOSACH_DEBUG_LOGS__?: boolean }).__KHOSACH_DEBUG_LOGS__ === false
    ) {
      return false;
    }
    if (typeof localStorage !== 'undefined' && localStorage.getItem(DEBUG_VERBOSE_STORAGE_KEY) === '0') {
      return false;
    }
    // Detailed diagnostic logging is enabled by default within bounded 24h rolling storage.
    return true;
  } catch {
    return true;
  }
}

export const log = {
  debug: (message: string, ...args: unknown[]) => {
    if (!isVerboseDebugEnabled()) return;
    const { safeMessage, safeArgs } = appendLog('DEBUG', message, ...args);
    originalConsole.info(safeMessage, ...safeArgs);
  },
  info: (message: string, ...args: unknown[]) => {
    const { safeMessage, safeArgs } = appendLog('INFO', message, ...args);
    originalConsole.info(safeMessage, ...safeArgs);
  },
  warn: (message: string, ...args: unknown[]) => {
    const { safeMessage, safeArgs } = appendLog('WARN', message, ...args);
    originalConsole.warn(safeMessage, ...safeArgs);
  },
  error: (message: string, ...args: unknown[]) => {
    const { safeMessage, safeArgs } = appendLog('ERROR', message, ...args);
    originalConsole.error(safeMessage, ...safeArgs);
  },
  tts: (event: string, details: Record<string, unknown> = {}) => {
    const message = `[ReaderTTS] ${event}`;
    const { safeMessage, safeArgs } = appendLog('INFO', message, details);
    originalConsole.info(safeMessage, ...safeArgs);
  },
  ttsDebug: (event: string, details: Record<string, unknown> = {}) => {
    if (!isVerboseDebugEnabled()) return;
    const message = `[ReaderTTS] ${event}`;
    const { safeMessage, safeArgs } = appendLog('DEBUG', message, details);
    originalConsole.info(safeMessage, ...safeArgs);
  },
};

// Intercept global console so any background service logs are stored
console.log = (message?: any, ...optionalParams: any[]) => {
  const { safeMessage, safeArgs } = appendLog('LOG', String(message ?? ''), ...optionalParams);
  originalConsole.log(safeMessage, ...safeArgs);
};
console.info = (message?: any, ...optionalParams: any[]) => {
  const { safeMessage, safeArgs } = appendLog('INFO', String(message ?? ''), ...optionalParams);
  originalConsole.info(safeMessage, ...safeArgs);
};
console.warn = (message?: any, ...optionalParams: any[]) => {
  const { safeMessage, safeArgs } = appendLog('WARN', String(message ?? ''), ...optionalParams);
  originalConsole.warn(safeMessage, ...safeArgs);
};
console.error = (message?: any, ...optionalParams: any[]) => {
  const { safeMessage, safeArgs } = appendLog('ERROR', String(message ?? ''), ...optionalParams);
  originalConsole.error(safeMessage, ...safeArgs);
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
    appendLog(
      'ERROR',
      '[GlobalError] Lỗi JavaScript không xác định.',
      event.message,
      {
        filename: event.filename,
        line: event.lineno,
        column: event.colno,
      },
      event.error,
    );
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
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushLogsToStorage();
      }
    });
  }
}

function computeLatencySummary(samples: number[]): LatencySummary | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const p50Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.5));
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: sorted[p50Idx],
    p95Ms: sorted[p95Idx],
    maxMs: sorted[sorted.length - 1],
  };
}

function buildCombinedEntries(): StoredLogEntry[] {
  const combined = [...protectedEntries, ...detailEntries];
  combined.sort((left, right) => left.timestamp - right.timestamp);
  return combined;
}

function formatEntryLine(entry: StoredLogEntry): string {
  const timeRange =
    entry.repeatCount > 1 && entry.lastTimestamp > entry.timestamp
      ? `${formatCompactTime(entry.timestamp)}..${formatCompactTime(entry.lastTimestamp)}`
      : formatCompactTime(entry.timestamp);
  const repeatSuffix = entry.repeatCount > 1 ? ` [x${entry.repeatCount}]` : '';
  return `[${entry.level}] [${entry.session}] [${entry.category}] ${timeRange}: ${entry.line}${repeatSuffix}\n`;
}

function buildSummarySections(entries: StoredLogEntry[]): string[] {
  const categories: LogCategory[] = ['TTS', 'OCR', 'AUDIOBOOK', 'QUOTA', 'READER', 'SYNC', 'APP'];
  const categoryStats = new Map<
    LogCategory,
    { total: number; errors: number; warns: number; latencies: number[] }
  >();
  categories.forEach((cat) => categoryStats.set(cat, { total: 0, errors: 0, warns: 0, latencies: [] }));

  const anomalies: Record<string, number> = {
    '429': 0,
    '503': 0,
    '400': 0,
    timeout: 0,
    recitation: 0,
    'no-slot': 0,
    fallback: 0,
  };

  const digestMap = new Map<
    string,
    {
      level: LogLevel;
      category: LogCategory;
      event: string;
      count: number;
      firstTs: number;
      lastTs: number;
      sample: string;
    }
  >();

  let totalRawEvents = 0;
  for (const entry of entries) {
    const count = Math.max(1, entry.repeatCount || 1);
    totalRawEvents += count;
    const stats = categoryStats.get(entry.category);
    if (stats) {
      stats.total += count;
      if (entry.level === 'ERROR') stats.errors += count;
      if (entry.level === 'WARN') stats.warns += count;
      if (typeof entry.durationMs === 'number' && stats.latencies.length < MAX_LATENCY_SAMPLES_PER_CATEGORY) {
        stats.latencies.push(entry.durationMs);
      }
    }
    if (entry.anomalyTags?.length) {
      for (const tag of entry.anomalyTags) {
        if (tag in anomalies) anomalies[tag] += count;
      }
    }
    if (entry.level === 'ERROR' || entry.level === 'WARN') {
      const digestKey = normalizeDigestKey(entry);
      const existing = digestMap.get(digestKey);
      if (existing) {
        existing.count += count;
        existing.firstTs = Math.min(existing.firstTs, entry.timestamp);
        existing.lastTs = Math.max(existing.lastTs, entry.lastTimestamp || entry.timestamp);
        existing.sample = entry.line.slice(0, 220);
      } else {
        digestMap.set(digestKey, {
          level: entry.level,
          category: entry.category,
          event: entry.event,
          count,
          firstTs: entry.timestamp,
          lastTs: entry.lastTimestamp || entry.timestamp,
          sample: entry.line.slice(0, 220),
        });
      }
    }
  }

  const lines: string[] = [];
  lines.push('--- [2] TÓM TẮT CHẨN ĐOÁN (24 GIỜ CỦA PHIÊN BẢN HIỆN TẠI) ---');
  lines.push(
    `Tổng sự kiện (sau gộp): ${entries.length} dòng (${totalRawEvents} lần ghi) | Protected: ${protectedEntries.length} | Detail: ${detailEntries.length}`,
  );
  lines.push(
    `Bất thường API/Hệ thống: 429=${anomalies['429']}, 503=${anomalies['503']}, 400=${anomalies['400']}, timeout=${anomalies.timeout}, recitation=${anomalies.recitation}, no-slot=${anomalies['no-slot']}, fallback=${anomalies.fallback}`,
  );
  lines.push('Phân nhóm | Tổng | WARN | ERROR | Độ trễ (n / avg / p50 / p95 / max)');
  for (const cat of categories) {
    const stat = categoryStats.get(cat)!;
    if (stat.total === 0) continue;
    const latency = computeLatencySummary(stat.latencies);
    const latencyText = latency
      ? `n=${latency.count}, avg=${latency.avgMs}ms, p50=${latency.p50Ms}ms, p95=${latency.p95Ms}ms, max=${latency.maxMs}ms`
      : '-';
    lines.push(
      `  ${cat.padEnd(9)} | ${String(stat.total).padStart(4)} | ${String(stat.warns).padStart(4)} | ${String(stat.errors).padStart(5)} | ${latencyText}`,
    );
  }
  lines.push('');

  lines.push('--- [3] LỖI & CẢNH BÁO GOM NHÓM ---');
  const sortedDigest = Array.from(digestMap.values())
    .sort((left, right) => {
      if (left.level !== right.level) return left.level === 'ERROR' ? -1 : 1;
      if (right.count !== left.count) return right.count - left.count;
      return right.lastTs - left.lastTs;
    })
    .slice(0, MAX_DIGEST_ITEMS);

  if (sortedDigest.length === 0) {
    lines.push('(Không ghi nhận ERROR hoặc WARN nào trong khung 24 giờ.)');
  } else {
    for (const item of sortedDigest) {
      lines.push(
        `• [${item.level}] [${item.category}] x${item.count} (${formatCompactTime(item.firstTs)}..${formatCompactTime(item.lastTs)}) ${item.sample}`,
      );
    }
  }
  lines.push('');
  return lines;
}

export function getStoredLogsText(appVersion?: string): string {
  pruneAllEntries();
  const effectiveVersion = appVersion || logMeta?.version || currentAppVersion || 'unknown';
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

  const entries = buildCombinedEntries();
  const windowRange =
    entries.length > 0
      ? `${formatCompactTime(entries[0].timestamp)} -> ${formatCompactTime(entries[entries.length - 1].lastTimestamp)}`
      : 'empty';
  const sessions = Array.from(new Set(entries.map((entry) => entry.session)));

  const headerLines = [
    '=== KHO SÁCH CÁ NHÂN - DIAGNOSTIC LOG ===',
    `ExportedAt: ${formatVietnamTimestamp()}`,
    'Timezone: Asia/Ho_Chi_Minh (GMT+07:00)',
    `AppVersion: ${effectiveVersion}`,
    ...(logMeta?.previousVersion ? [`PreviousVersion: ${logMeta.previousVersion}`] : []),
    `Platform: ${platform}`,
    `ConfiguredKeys: ${storedKeyCount}`,
    'ActiveChatModel: gemini-3.5-flash-lite',
    `ActiveTtsModel: primary=${primaryTts}, fallback=${fallbackTts}`,
    `LogWindow: ${windowRange} (retention 24h, current version only)`,
    `Sessions: ${sessions.length > 0 ? sessions.join(', ') : currentSessionId} (total=${logMeta?.sessionCount ?? 1})`,
    `StorageMode: indexeddb_two_lane (protected<=${Math.round(MAX_PROTECTED_CHARS / 1000)}KB, detail<=${Math.round(MAX_DETAIL_CHARS / 1000)}KB)`,
    `DetailedLogging: ${isVerboseDebugEnabled() ? 'enabled' : 'disabled'}`,
    '=========================================',
    '',
  ];

  const summaryLines = buildSummarySections(entries);
  const timelineHeader = ['--- [4] NHẬT KÝ CHI TIẾT THEO DÒNG THỜI GIAN ---'];
  const timelineBody =
    entries.length > 0
      ? entries.map(formatEntryLine).join('')
      : '(Chưa có log nào trong vòng 24 giờ gần nhất cho phiên bản này.)\n';

  return `${headerLines.join('\n')}${summaryLines.join('\n')}\n${timelineHeader.join('\n')}\n${timelineBody}`;
}

export async function getStoredLogsTextAsync(appVersion?: string): Promise<string> {
  if (appVersion && appVersion !== currentAppVersion) {
    initDiagnosticLogger(appVersion);
  }
  await ensureHydrated();
  await flushLogsNowAsync();
  return getStoredLogsText(appVersion);
}

export function clearStoredLogs(): void {
  protectedEntries = [];
  detailEntries = [];
  protectedChars = 0;
  detailChars = 0;
  lastPruneAt = 0;
  logMeta = null;
  currentSessionId = 'S1';
  startupSnapshotRecordedForVersion = null;
  versionResetPending = true;
  protectedDirty = true;
  detailDirty = true;
  metaDirty = true;
  hydrated = true;
  hydratePromise = Promise.resolve();
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
    flushTimerIsUrgent = false;
  }
  if (pruneTimer) {
    clearTimeout(pruneTimer);
    pruneTimer = null;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(LOG_META_STORAGE_KEY);
      localStorage.removeItem(LEGACY_LOG_STORAGE_KEY);
      localStorage.removeItem(LEGACY_LOG_DATE_KEY);
    }
  } catch (error) {
    originalConsole.warn('[Logger] Could not clear diagnostic logs.', error);
  }
  void openLogDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(LOG_STORE_NAME, 'readwrite');
      tx.objectStore(LOG_STORE_NAME).clear();
    } catch {
      // Ignore cleanup issues
    }
  });
}

export interface ExportLogsResult {
  success: boolean;
  message: string;
  fileName?: string;
}

export const downloadLogs = async (appVersion?: string): Promise<ExportLogsResult> => {
  const effectiveVersion = appVersion || logMeta?.version || currentAppVersion || 'unknown';
  const logsText = await getStoredLogsTextAsync(effectiveVersion);
  const parts = getVietnamDateParts();
  const stamp = `${parts.day}-${parts.month}-${parts.year}_${parts.hour}-${parts.minute}-${parts.second}_VN`;
  const fileName = `khosach_logs_v${sanitizeVersionTag(effectiveVersion)}_${stamp}.txt`;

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
