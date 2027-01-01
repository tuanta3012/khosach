export const PRIMARY_TTS_MODEL = 'gemini-3.8-flash-tts';
export const FALLBACK_TTS_MODEL = 'gemini-3.8-flash-lite-tts';

export const ORDERED_TTS_MODELS = [
  PRIMARY_TTS_MODEL,
  FALLBACK_TTS_MODEL,
] as const;

const PREFER_FALLBACK_MODEL_STORAGE_KEY = 'khosach_tts_prefer_fallback_model_v1';

export function getPreferFallbackTtsModel(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(PREFER_FALLBACK_MODEL_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setPreferFallbackTtsModel(preferFallback: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (preferFallback) {
      localStorage.setItem(PREFER_FALLBACK_MODEL_STORAGE_KEY, 'true');
    } else {
      localStorage.removeItem(PREFER_FALLBACK_MODEL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write errors
  }
}

export function getOrderedTtsModels(preferredModels?: string[]): string[] {
  if (Array.isArray(preferredModels) && preferredModels.length > 0) {
    const valid = Array.from(
      new Set(
        preferredModels
          .map((m) => (typeof m === 'string' ? m.trim() : ''))
          .filter((m) => m.length > 0),
      ),
    );
    if (valid.length > 0) return valid;
  }
  return getPreferFallbackTtsModel()
    ? [FALLBACK_TTS_MODEL, PRIMARY_TTS_MODEL]
    : [...ORDERED_TTS_MODELS];
}

export function formatTtsModelName(model?: string): string {
  if (!model) return '';
  const clean = model.replace(/^models\//, '').trim();
  if (clean === PRIMARY_TTS_MODEL || clean === 'gemini-3.8-flash-tts') return '3.8 Flash TTS';
  if (clean === FALLBACK_TTS_MODEL || clean === 'gemini-3.8-flash-lite-tts') return '3.8 Flash Lite TTS';
  return clean;
}

export function formatTtsModelShortName(model?: string): string {
  if (!model) return '';
  const clean = model.replace(/^models\//, '').trim();
  const lower = clean.toLowerCase();
  if (clean === FALLBACK_TTS_MODEL || lower.includes('flash-lite') || lower.includes('lite-tts')) {
    return 'Lite TTS';
  }
  if (clean === PRIMARY_TTS_MODEL || lower.includes('flash-tts') || lower.includes('flash')) {
    return 'Flash TTS';
  }
  return clean;
}

export const DIALOGUE_MODEL = 'gemini-3.5-flash-lite';

export const GEMINI_35_RPM_LIMIT = 15;
export const GEMINI_35_TPM_LIMIT = 250_000;
export const GEMINI_35_MAX_IN_FLIGHT = 1;
export const TTS_RPM_LIMIT = 3;
export const TTS_TPM_LIMIT = 10_000;
export const TTS_RPM_WINDOW_MS = 60_000;
export const TTS_MAX_IN_FLIGHT = 1;
export const DISPATCH_JITTER_MIN_MS = 150;
export const DISPATCH_JITTER_MAX_MS = 350;
export const TTS_QUOTA_STORAGE_KEY = 'khosach_gemini_quota_v4';
const LEGACY_QUOTA_STORAGE_KEYS = [
  'khosach_gemini_quota_v3',
  'khosach_reader_tts_quota_v2',
  'khosach_reader_tts_quota_v1',
];
const RPM_WINDOW_MS = 60_000;
const MODEL_TRANSIENT_OVERLOAD_COOLDOWN_MS = 120_000;

export type TtsQuotaKind =
  | 'RPD'
  | 'RPM'
  | 'TPM'
  | 'AUTH'
  | 'MODEL_NOT_FOUND'
  | 'NON_RETRYABLE'
  | 'TRANSIENT'
  | 'OTHER';

export type GeminiRequestPriority = 'playback' | 'prefetch' | 'interactive' | 'normal' | 'background';

export interface TtsModelLimits {
  rpmLimit: number;
  tpmLimit: number;
  windowMs: number;
  maxInFlightPerKey: number;
}

export const CONSECUTIVE_ERROR_DECAY_MS = 90_000;

export interface TtsChannelState {
  timestamps60s: number[];
  tokens60s: Array<{ ts: number; tokens: number }>;
  inFlight: number;
  lastUsedAt: number;
  cooldownUntil: number;
  rpdBlockedDate: string;
  rpdBlockedUntil: number;
  consecutiveErrors: number;
  lastFailureAt?: number;
  lastFailureKind?: TtsQuotaKind;
}

export interface TtsQuotaStore {
  channels: Record<string, TtsChannelState>;
  roundRobinIndex: number;
  lastDispatchAt?: Record<string, number>;
  dispatchJitterMs?: Record<string, number>;
  modelRpdBlocks?: Record<string, TtsModelRpdBlock>;
  modelTransientOverloadUntil?: Record<string, number>;
}

export interface TtsModelRpdBlock {
  keySetHash: string;
  rpdBlockedDate: string;
  rpdBlockedUntil: number;
}

export interface TtsKeyPoolAvailability {
  totalKeys: number;
  eligibleKeysCount: number;
  availableKeysCount: number;
  rpdBlockedKeysCount: number;
  cooldownKeysCount: number;
  inFlightKeysCount: number;
  rateLimitedKeysCount: number;
  rpdBlockedUntil: number | null;
}

export interface TtsClassifiedApiError extends Error {
  status?: number;
  retryAfterMs?: number;
  quotaKind?: TtsQuotaKind;
  failureKind?: string;
  copyrightRecitation?: boolean;
}

export function isCopyrightRecitationError(
  error: unknown,
  inheritedStatus?: number,
): error is TtsClassifiedApiError {
  if (!error || typeof error !== 'object') return false;
  const apiError = error as TtsClassifiedApiError & {
    response?: { status?: number };
    cause?: unknown;
  };
  const effectiveStatus =
    typeof apiError.status === 'number'
      ? apiError.status
      : typeof apiError.response?.status === 'number'
        ? apiError.response.status
        : inheritedStatus;
  if (effectiveStatus !== 400) return false;
  if (apiError.copyrightRecitation === true) return true;
  if (/copyright|recitation/i.test(apiError.message || '')) return true;
  if (apiError.response) {
    try {
      if (/copyright|recitation/i.test(JSON.stringify(apiError.response))) {
        return true;
      }
    } catch {
      // ignore unserializable response
    }
  }
  if (apiError.cause && apiError.cause !== error) {
    return isCopyrightRecitationError(apiError.cause, effectiveStatus);
  }
  return false;
}

export interface TtsCoordinatorStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface TtsCoordinatorOptions {
  storage?: TtsCoordinatorStorage | null;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onEvent?: (event: string, details: Record<string, unknown>) => void;
  networkProbe?: (signal?: AbortSignal) => Promise<boolean>;
  random?: () => number;
  keyProvider?: () => string[];
}

export interface ApiKeySlot {
  key: string;
  model: string;
  state: TtsChannelState;
  released: boolean;
  reservedAt?: number;
  reservedTokens?: number;
}

export function getModelWorkerCount(model: string, configuredKeysCount: number): number {
  const keyCount = Number.isFinite(configuredKeysCount)
    ? Math.max(0, Math.floor(configuredKeysCount))
    : 0;
  if (keyCount === 0) return 0;
  if (model === DIALOGUE_MODEL) {
    return Math.min(keyCount, Math.max(3, Math.ceil(keyCount * 0.6)));
  }
  if (model === PRIMARY_TTS_MODEL || model === FALLBACK_TTS_MODEL) {
    if (keyCount <= 6) return keyCount;
    // Giữ lại tối thiểu 1 key dự phòng cho nghe trực tiếp hoặc đảo key ngay khi gặp 503/429.
    return Math.min(10, keyCount - 1);
  }
  return keyCount;
}

export function getModelLimits(model: string): TtsModelLimits {
  if (
    model === PRIMARY_TTS_MODEL ||
    model === FALLBACK_TTS_MODEL ||
    model === 'gemini-3.8-flash-tts' ||
    model === 'gemini-3.8-flash-lite-tts'
  ) {
    return {
      rpmLimit: TTS_RPM_LIMIT,
      tpmLimit: TTS_TPM_LIMIT,
      windowMs: TTS_RPM_WINDOW_MS,
      maxInFlightPerKey: TTS_MAX_IN_FLIGHT,
    };
  }
  if (model === DIALOGUE_MODEL) {
    return {
      rpmLimit: GEMINI_35_RPM_LIMIT,
      tpmLimit: GEMINI_35_TPM_LIMIT,
      windowMs: RPM_WINDOW_MS,
      maxInFlightPerKey: GEMINI_35_MAX_IN_FLIGHT,
    };
  }
  throw new Error(`Model Gemini không được hỗ trợ: ${model}`);
}

export function getPacificDateKey(timestamp = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(timestamp);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get('year')}-${values.get('month')}-${values.get('day')}`;
}

export function getNextPacificResetAt(timestamp = Date.now()): number {
  const currentDate = getPacificDateKey(timestamp);
  let cursor = Math.floor(timestamp / 3_600_000) * 3_600_000 + 3_600_000;
  for (let step = 0; step < 30; step += 1) {
    if (getPacificDateKey(cursor) !== currentDate) {
      return cursor;
    }
    cursor += 3_600_000;
  }
  return timestamp + 24 * 60 * 60 * 1000;
}

export function fingerprintKey(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function isAbortLikeError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    ((error as { name?: unknown }).name === 'AbortError' ||
      (error as { message?: unknown }).message === 'CLIENT_ABORTED'),
  );
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractRetryAfterMs(messageText: string, headers?: Record<string, string>): number | undefined {
  const headerValue = headers?.['retry-after'] || headers?.['Retry-After'];
  if (headerValue) {
    const seconds = Number(headerValue);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    const parsedDate = Date.parse(headerValue);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - Date.now());
    }
  }
  const retryMatch = messageText.match(/retry(?:\s+in\s+|\s*delay["':\s]+)(\d+(?:\.\d+)?)\s*s/i);
  if (retryMatch) {
    const seconds = Number(retryMatch[1]);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.ceil(seconds * 1000);
    }
  }
  return undefined;
}

export function extractApiErrorMessage(data: unknown, fallback = ''): string {
  if (typeof data === 'string') return data.trim() || fallback;
  if (!data || typeof data !== 'object') return fallback;

  const obj = data as {
    error?: unknown;
    message?: unknown;
  };
  if (typeof obj.error === 'string' && obj.error.trim()) {
    return obj.error.trim();
  }
  if (obj.error && typeof obj.error === 'object') {
    const nested = obj.error as { message?: unknown };
    if (typeof nested.message === 'string' && nested.message.trim()) {
      return nested.message.trim();
    }
  }
  if (typeof obj.message === 'string' && obj.message.trim()) {
    return obj.message.trim();
  }
  return fallback;
}

export function classifyTtsApiError(
  status: number,
  data: unknown,
  headers?: Record<string, string>,
): TtsClassifiedApiError {
  const message = extractApiErrorMessage(data, `Gemini API trả về HTTP ${status}.`);
  let serialized = '';
  try {
    serialized = typeof data === 'string' ? data : JSON.stringify(data || '');
  } catch {
    serialized = '';
  }

  const rawFailureKind = data && typeof data === 'object'
    ? String((data as { failureKind?: unknown }).failureKind || '').toUpperCase()
    : '';
  const combined = `${message} ${serialized} ${rawFailureKind} http_${status}`.toLowerCase();

  let quotaKind: TtsQuotaKind = 'OTHER';
  if (
    rawFailureKind === 'RPD' ||
    (status === 429 &&
      (/per.?day|daily|free_tier_daily_limit|requests_per_day|requests per day|perday|tokens.?per.?day|\brpd\b|\btpd\b/i.test(combined) ||
        (/\blimit\s*[:=]?\s*500\b/.test(combined) && /requests|generate_content/.test(combined))))
  ) {
    quotaKind = 'RPD';
  } else if (
    status === 401 ||
    status === 403 ||
    rawFailureKind === 'AUTH' ||
    /api.?key.?not.?valid|invalid api key|api_key_invalid|api.?key.?expired|api_key_expired|unauthenticated|permission_denied/.test(combined)
  ) {
    quotaKind = 'AUTH';
  } else if (
    status === 404 ||
    rawFailureKind === 'MODEL_NOT_FOUND' ||
    /is not found for api version|not supported for generatecontent|models\/[^"'\s]+ is not found|not_found/.test(combined)
  ) {
    quotaKind = 'MODEL_NOT_FOUND';
  } else if (
    status === 429 ||
    rawFailureKind === 'RPM' ||
    rawFailureKind === 'TPM' ||
    /rate.?limit|resource_exhausted|too many requests|quota exceeded/.test(combined)
  ) {
    quotaKind = /tokens.?per.?min|tokensperminute|input_tokens|\btpm\b/.test(combined)
      ? 'TPM'
      : 'RPM';
  } else if (
    status === 400 ||
    status === 422 ||
    rawFailureKind === 'NON_RETRYABLE'
  ) {
    quotaKind = 'NON_RETRYABLE';
  } else if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    rawFailureKind === 'TRANSIENT' ||
    /timeout|timed out|network|failed to fetch|unavailable|socket|dns|econn|connection/.test(combined)
  ) {
    quotaKind = 'TRANSIENT';
  }

  const error = new Error(message) as TtsClassifiedApiError;
  error.status = status;
  error.quotaKind = quotaKind;
  error.retryAfterMs = extractRetryAfterMs(`${message} ${serialized}`, headers);
  error.copyrightRecitation = status === 400 && /copyright|recitation/i.test(`${message} ${serialized}`);
  return error;
}

export function classifyUnknownTtsError(error: unknown): TtsQuotaKind {
  if (!error || typeof error !== 'object') return 'OTHER';
  const apiError = error as TtsClassifiedApiError;
  if (apiError.quotaKind) return apiError.quotaKind;
  const status = typeof apiError.status === 'number' ? apiError.status : 0;
  return classifyTtsApiError(status, {
    message: apiError.message,
    failureKind: apiError.failureKind,
  }).quotaKind || 'OTHER';
}

export function isLocalNetworkTransportError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const apiError = error as TtsClassifiedApiError & { response?: { status?: number } };
  const status =
    typeof apiError.status === 'number'
      ? apiError.status
      : typeof apiError.response?.status === 'number'
        ? apiError.response.status
        : 0;
  if (status >= 500 || status === 408) return false;
  const message = `${apiError.message || ''}`.toLowerCase();
  return /software caused connection abort|connection abort|connection reset|econnreset|econnrefused|ehostunreach|enetunreach|enotfound|failed to fetch|networkerror|network error|dns|socket|offline|internet/.test(
    message,
  );
}

function getDefaultStorage(): TtsCoordinatorStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function getKeySetHash(keys: string[]): string {
  return keys.map(fingerprintKey).sort().join('.');
}

export class TtsApiCoordinator {
  private readonly storage: TtsCoordinatorStorage | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private onEvent?: (event: string, details: Record<string, unknown>) => void;
  private networkProbe?: (signal?: AbortSignal) => Promise<boolean>;
  private keyProvider?: () => string[];
  private store: TtsQuotaStore | null = null;
  private readonly modelTransientOverloadUntil = new Map<string, number>();
  private readonly pendingDispatchesByModel = new Map<string, number>();
  private readonly laneWaiters: Array<{
    model: string;
    priority: GeminiRequestPriority;
    sequence: number;
    wake: () => void;
  }> = [];
  private waiterSequence = 0;
  private activeNetworkProbe: Promise<boolean> | null = null;
  private lastNetworkProbeAt = 0;
  private lastNetworkProbeResult: boolean | null = null;

  constructor(options: TtsCoordinatorOptions = {}) {
    this.storage = options.storage === undefined ? getDefaultStorage() : options.storage;
    this.now = options.now || (() => Date.now());
    this.sleep = options.sleep || sleepWithAbort;
    this.random = options.random || Math.random;
    this.onEvent = options.onEvent;
    this.networkProbe = options.networkProbe;
    this.keyProvider = options.keyProvider;
  }

  setEventHandler(handler?: (event: string, details: Record<string, unknown>) => void): void {
    this.onEvent = handler;
  }

  setNetworkProbe(probe?: (signal?: AbortSignal) => Promise<boolean>): void {
    this.networkProbe = probe;
  }

  setKeyProvider(provider?: () => string[]): void {
    this.keyProvider = provider;
  }

  private getStore(): TtsQuotaStore {
    if (this.store) return this.store;
    if (!this.storage) {
      this.store = { channels: {}, roundRobinIndex: 0, lastDispatchAt: {}, dispatchJitterMs: {} };
      return this.store;
    }
    try {
      const raw = this.storage.getItem(TTS_QUOTA_STORAGE_KEY);
      let parsed = raw ? (JSON.parse(raw) as Partial<TtsQuotaStore>) : null;
      if (!parsed) {
        for (const legacyKey of LEGACY_QUOTA_STORAGE_KEYS) {
          const legacyRaw = this.storage.getItem(legacyKey);
          if (legacyRaw) {
            parsed = JSON.parse(legacyRaw) as Partial<TtsQuotaStore>;
            break;
          }
        }
      }
      parsed = parsed || {};
      const channels: Record<string, TtsChannelState> = {};
      if (parsed.channels && typeof parsed.channels === 'object') {
        for (const [channelKey, entry] of Object.entries(parsed.channels)) {
          if (!entry || typeof entry !== 'object') continue;
          const legacy = entry as TtsChannelState & {
            events?: Array<{ ts: number; tokens: number }>;
            timestamps?: number[];
            tokens?: Array<{ at: number; count: number }>;
          };
          const legacyEvents = Array.isArray(legacy.events)
            ? legacy.events.filter((item) => item && Number.isFinite(item.ts) && Number.isFinite(item.tokens))
            : [];
          const timestamps60s = Array.isArray(legacy.timestamps60s)
            ? legacy.timestamps60s.filter(Number.isFinite)
            : legacyEvents.length
              ? legacyEvents.map((item) => item.ts)
              : Array.isArray(legacy.timestamps)
                ? legacy.timestamps.filter(Number.isFinite)
                : [];
          const tokens60s = Array.isArray(legacy.tokens60s)
            ? legacy.tokens60s
                .filter((item) => item && Number.isFinite(item.ts) && Number.isFinite(item.tokens))
                .map((item) => ({ ts: item.ts, tokens: item.tokens }))
            : legacyEvents.length
              ? legacyEvents.map((item) => ({ ts: item.ts, tokens: item.tokens }))
              : (Array.isArray(legacy.tokens) ? legacy.tokens : [])
                  .filter((item) => item && Number.isFinite(item.at) && Number.isFinite(item.count))
                  .map((item) => ({ ts: item.at, tokens: item.count }));
          channels[channelKey] = {
            timestamps60s,
            tokens60s,
            inFlight: 0,
            lastUsedAt: Number.isFinite(legacy.lastUsedAt) ? legacy.lastUsedAt : 0,
            cooldownUntil: Number.isFinite(legacy.cooldownUntil) ? legacy.cooldownUntil : 0,
            rpdBlockedDate: typeof legacy.rpdBlockedDate === 'string' ? legacy.rpdBlockedDate : '',
            rpdBlockedUntil: Number.isFinite(legacy.rpdBlockedUntil) ? legacy.rpdBlockedUntil : 0,
            consecutiveErrors: Number.isFinite(legacy.consecutiveErrors) ? legacy.consecutiveErrors : 0,
            ...(Number.isFinite(legacy.lastFailureAt) ? { lastFailureAt: legacy.lastFailureAt } : {}),
            ...(typeof legacy.lastFailureKind === 'string' ? { lastFailureKind: legacy.lastFailureKind } : {}),
          };
        }
      }
      const modelRpdBlocks: Record<string, TtsModelRpdBlock> = {};
      if (parsed.modelRpdBlocks && typeof parsed.modelRpdBlocks === 'object') {
        for (const [model, block] of Object.entries(parsed.modelRpdBlocks)) {
          if (
            block &&
            typeof block.keySetHash === 'string' &&
            typeof block.rpdBlockedDate === 'string' &&
            Number.isFinite(block.rpdBlockedUntil)
          ) {
            modelRpdBlocks[model] = block;
          }
        }
      }
      const modelTransientOverloadUntil: Record<string, number> = {};
      const persistedOverloadMap = (parsed as Partial<TtsQuotaStore>).modelTransientOverloadUntil;
      if (persistedOverloadMap && typeof persistedOverloadMap === 'object') {
        const currentNow = this.now();
        for (const [model, until] of Object.entries(persistedOverloadMap)) {
          if (Number.isFinite(until) && until > currentNow) {
            modelTransientOverloadUntil[model] = until;
            this.modelTransientOverloadUntil.set(model, until);
          }
        }
      }
      this.store = {
        channels,
        roundRobinIndex: Number.isInteger(parsed.roundRobinIndex) ? parsed.roundRobinIndex! : 0,
        lastDispatchAt: parsed.lastDispatchAt && typeof parsed.lastDispatchAt === 'object'
          ? parsed.lastDispatchAt
          : {},
        dispatchJitterMs: parsed.dispatchJitterMs && typeof parsed.dispatchJitterMs === 'object'
          ? parsed.dispatchJitterMs
          : {},
        modelRpdBlocks,
        modelTransientOverloadUntil,
      };
    } catch {
      this.store = {
        channels: {},
        roundRobinIndex: 0,
        lastDispatchAt: {},
        dispatchJitterMs: {},
        modelTransientOverloadUntil: {},
      };
    }
    for (const legacyKey of LEGACY_QUOTA_STORAGE_KEYS) {
      try {
        this.storage.removeItem?.(legacyKey);
      } catch {}
    }
    return this.store;
  }

  private saveStore(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(TTS_QUOTA_STORAGE_KEY, JSON.stringify(this.getStore()));
    } catch {}
  }

  private waitForLaneChange(
    model: string,
    signal?: AbortSignal,
    priority: GeminiRequestPriority = 'normal',
    timeoutMs?: number,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiter: { model: string; priority: GeminiRequestPriority; sequence: number; wake: () => void };
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        const index = this.laneWaiters.indexOf(waiter);
        if (index >= 0) this.laneWaiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
      };
      const onLaneChange = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError'));
      };
      waiter = { model, priority, sequence: this.waiterSequence++, wake: onLaneChange };
      this.laneWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(onLaneChange, Math.max(0, timeoutMs));
      }
    });
  }

  private notifyLaneWaiter(model: string): void {
    const priorityOrder: GeminiRequestPriority[] = ['playback', 'interactive', 'prefetch', 'normal', 'background'];
    const next = this.laneWaiters.filter((waiter) => waiter.model === model).sort((a, b) =>
      priorityOrder.indexOf(a.priority) - priorityOrder.indexOf(b.priority) || a.sequence - b.sequence,
    )[0];
    next?.wake();
  }

  getChannelState(key: string, model: string, at = this.now()): TtsChannelState {
    const store = this.getStore();
    const channelKey = `${fingerprintKey(key)}:${model}`;
    const limits = getModelLimits(model);
    let state = store.channels[channelKey];
    let changed = false;

    if (!state) {
      state = {
        timestamps60s: [],
        tokens60s: [],
        inFlight: 0,
        lastUsedAt: 0,
        cooldownUntil: 0,
        rpdBlockedDate: '',
        rpdBlockedUntil: 0,
        consecutiveErrors: 0,
      };
      store.channels[channelKey] = state;
      changed = true;
    }

    const nextTimestamps = state.timestamps60s.filter((timestamp) => at - timestamp < limits.windowMs);
    const nextTokens = state.tokens60s.filter((event) => at - event.ts < limits.windowMs);
    if (nextTimestamps.length !== state.timestamps60s.length || nextTokens.length !== state.tokens60s.length) {
      state.timestamps60s = nextTimestamps;
      state.tokens60s = nextTokens;
      changed = true;
    }

    // Tự động mở lại key/model khi qua thời điểm reset ngày (00:00 America/Los_Angeles)
    if (state.rpdBlockedDate || state.rpdBlockedUntil > 0) {
      const currentPacificDate = getPacificDateKey(at);
      const resetReached =
        (state.rpdBlockedUntil > 0 && at >= state.rpdBlockedUntil) ||
        (state.rpdBlockedDate !== '' && state.rpdBlockedDate !== currentPacificDate);
      if (resetReached) {
        state.rpdBlockedDate = '';
        state.rpdBlockedUntil = 0;
        state.cooldownUntil = 0;
        changed = true;
        this.onEvent?.('quota.rpd.reset-reopened', {
          model,
          keyHash: fingerprintKey(key),
          pacificDate: currentPacificDate,
        });
      } else if (state.rpdBlockedDate === currentPacificDate && state.rpdBlockedUntil <= 0) {
        state.rpdBlockedUntil = getNextPacificResetAt(at);
        changed = true;
      }
    }
    // Tự động hạ lỗi liên tiếp cũ sau thời gian nghỉ để không bỏ đói các API key khỏe mạnh
    if (state.consecutiveErrors > 0 && state.cooldownUntil <= at) {
      const refFailureTime = Math.max(
        Number.isFinite(state.lastFailureAt) ? (state.lastFailureAt || 0) : 0,
        state.cooldownUntil > 0 ? state.cooldownUntil : 0,
        state.lastUsedAt > 0 && !state.lastFailureAt ? state.lastUsedAt : 0,
      );
      if (refFailureTime > 0 && at - refFailureTime >= CONSECUTIVE_ERROR_DECAY_MS) {
        state.consecutiveErrors = 0;
        state.lastFailureAt = 0;
        state.lastFailureKind = undefined;
        if (state.cooldownUntil <= at) state.cooldownUntil = 0;
        changed = true;
      }
    } else if (state.cooldownUntil > 0 && state.cooldownUntil <= at && !state.rpdBlockedUntil) {
      state.cooldownUntil = 0;
      changed = true;
    }
    if (changed) this.saveStore();
    return state;
  }

  isChannelRpdBlocked(key: string, model: string, at = this.now()): boolean {
    const state = this.getChannelState(key, model, at);
    if (state.rpdBlockedUntil <= at) return false;
    if (state.rpdBlockedDate && state.rpdBlockedDate !== getPacificDateKey(at)) {
      return false;
    }
    return true;
  }

  isChannelCoolingDown(key: string, model: string, at = this.now()): boolean {
    const state = this.getChannelState(key, model, at);
    return this.isChannelRpdBlocked(key, model, at) || state.cooldownUntil > at;
  }

  getKeyPoolAvailability(
    keys: string[],
    model: string,
    estimatedTokens: number,
    at = this.now(),
  ): TtsKeyPoolAvailability {
    const uniqueKeys = [...new Set(keys)];
    const modelLimits = getModelLimits(model);
    if (this.isModelRpdBlocked(model, uniqueKeys, at)) {
      const block = this.getStore().modelRpdBlocks?.[model];
      return {
        totalKeys: uniqueKeys.length,
        eligibleKeysCount: 0,
        availableKeysCount: 0,
        rpdBlockedKeysCount: uniqueKeys.length,
        cooldownKeysCount: 0,
        inFlightKeysCount: 0,
        rateLimitedKeysCount: 0,
        rpdBlockedUntil: block?.rpdBlockedUntil ?? null,
      };
    }

    const availability: TtsKeyPoolAvailability = {
      totalKeys: uniqueKeys.length,
      eligibleKeysCount: 0,
      availableKeysCount: 0,
      rpdBlockedKeysCount: 0,
      cooldownKeysCount: 0,
      inFlightKeysCount: 0,
      rateLimitedKeysCount: 0,
      rpdBlockedUntil: null,
    };

    for (const key of uniqueKeys) {
      const state = this.getChannelState(key, model, at);
      if (this.isChannelRpdBlocked(key, model, at)) {
        availability.rpdBlockedKeysCount += 1;
        if (state.rpdBlockedUntil > at) {
          availability.rpdBlockedUntil = availability.rpdBlockedUntil === null
            ? state.rpdBlockedUntil
            : Math.min(availability.rpdBlockedUntil, state.rpdBlockedUntil);
        }
        continue;
      }

      if (state.cooldownUntil > at) {
        availability.cooldownKeysCount += 1;
        continue;
      }
      const rpmUsed = state.timestamps60s.length;
      const tpmUsed = state.tokens60s.reduce((sum, event) => sum + event.tokens, 0);
      if (
        estimatedTokens > modelLimits.tpmLimit ||
        rpmUsed >= modelLimits.rpmLimit ||
        tpmUsed + estimatedTokens > modelLimits.tpmLimit
      ) {
        availability.rateLimitedKeysCount += 1;
        continue;
      }
      if (state.inFlight >= modelLimits.maxInFlightPerKey) {
        availability.inFlightKeysCount += 1;
        continue;
      }
      if (this.getChannelReadyAt(key, model, estimatedTokens, at) > at) {
        availability.rateLimitedKeysCount += 1;
        continue;
      }
      availability.eligibleKeysCount += 1;
      availability.availableKeysCount += 1;
    }

    return availability;
  }

  getActiveRequestCount(model?: string): number {
    const channels = Object.entries(this.getStore().channels);
    return channels.reduce((total, [channel, state]) =>
      total + ((!model || channel.endsWith(`:${model}`)) ? state.inFlight : 0), 0);
  }

  isModelRpdBlocked(model: string, keys: string[], at = this.now()): boolean {
    const uniqueKeys = [...new Set(keys)];
    if (!uniqueKeys.length) return false;
    const store = this.getStore();
    const block = store.modelRpdBlocks?.[model];
    if (!block || block.keySetHash !== getKeySetHash(uniqueKeys)) return false;

    if (
      block.rpdBlockedUntil <= at ||
      block.rpdBlockedDate !== getPacificDateKey(at)
    ) {
      delete store.modelRpdBlocks?.[model];
      this.saveStore();
      return false;
    }
    return true;
  }

  getModelTransientOverloadUntil(model: string, at = this.now()): number {
    const store = this.getStore();
    const memUntil = this.modelTransientOverloadUntil.get(model) || 0;
    const storedUntil = store.modelTransientOverloadUntil?.[model] || 0;
    const until = Math.max(memUntil, storedUntil);
    if (until <= at) {
      if (this.modelTransientOverloadUntil.has(model) || (store.modelTransientOverloadUntil && model in store.modelTransientOverloadUntil)) {
        this.modelTransientOverloadUntil.delete(model);
        if (store.modelTransientOverloadUntil) {
          delete store.modelTransientOverloadUntil[model];
          this.saveStore();
        }
      }
      return 0;
    }
    if (memUntil !== until) {
      this.modelTransientOverloadUntil.set(model, until);
    }
    return until;
  }

  isModelTransientOverloaded(model: string, at = this.now()): boolean {
    return this.getModelTransientOverloadUntil(model, at) > at;
  }

  private setModelTransientOverloadUntil(model: string, until: number): void {
    this.modelTransientOverloadUntil.set(model, until);
    const store = this.getStore();
    store.modelTransientOverloadUntil = store.modelTransientOverloadUntil || {};
    store.modelTransientOverloadUntil[model] = until;
    this.saveStore();
  }

  private clearModelTransientOverload(model: string): void {
    const hadMem = this.modelTransientOverloadUntil.delete(model);
    const store = this.getStore();
    const hadStore = Boolean(store.modelTransientOverloadUntil && model in store.modelTransientOverloadUntil);
    if (hadStore && store.modelTransientOverloadUntil) {
      delete store.modelTransientOverloadUntil[model];
    }
    if (hadMem || hadStore) {
      this.saveStore();
    }
  }

  private updateModelRpdBlock(model: string, keys: string[], at: number, requestId?: string): void {
    const uniqueKeys = [...new Set(keys)];
    if (!uniqueKeys.length) return;
    const store = this.getStore();
    const allBlocked = uniqueKeys.every((key) => this.isChannelRpdBlocked(key, model, at));
    if (!allBlocked) return;

    const currentPacificDate = getPacificDateKey(at);
    const states = uniqueKeys.map((key) => this.getChannelState(key, model, at));
    const rpdBlockedUntil = Math.min(...states.map((state) => state.rpdBlockedUntil).filter((value) => value > at));
    if (!Number.isFinite(rpdBlockedUntil)) return;
    store.modelRpdBlocks = store.modelRpdBlocks || {};
    const keySetHash = getKeySetHash(uniqueKeys);
    const existingBlock = store.modelRpdBlocks[model];
    if (
      existingBlock &&
      existingBlock.keySetHash === keySetHash &&
      existingBlock.rpdBlockedDate === currentPacificDate &&
      existingBlock.rpdBlockedUntil === rpdBlockedUntil
    ) {
      return;
    }
    store.modelRpdBlocks[model] = {
      keySetHash,
      rpdBlockedDate: currentPacificDate,
      rpdBlockedUntil,
    };
    this.saveStore();
    this.onEvent?.('quota.model.rpd-pool-blocked', {
      requestId,
      model,
      pacificDate: currentPacificDate,
      totalKeys: uniqueKeys.length,
      availableKeysCount: 0,
      rpdBlockedUntil,
    });
  }

  setChannelCooldown(key: string, model: string, durationMs: number, at = this.now()): void {
    const state = this.getChannelState(key, model, at);
    state.cooldownUntil = Math.max(state.cooldownUntil, at + Math.max(0, durationMs));
    this.saveStore();
  }

  clearChannelCooldown(key: string, model: string, at = this.now()): void {
    const state = this.getChannelState(key, model, at);
    if (this.isChannelRpdBlocked(key, model, at)) return;
    state.cooldownUntil = 0;
    this.saveStore();
  }

  nextRoundRobinIndex(keyCount: number): number {
    const store = this.getStore();
    const index = keyCount ? store.roundRobinIndex % keyCount : 0;
    store.roundRobinIndex = keyCount ? (index + 1) % keyCount : 0;
    this.saveStore();
    return index;
  }

  private getChannelReadyAt(
    key: string,
    model: string,
    effectiveTokens: number,
    at: number,
  ): number {
    const state = this.getChannelState(key, model, at);
    const limits = getModelLimits(model);
    let readyAt = Math.max(at, state.cooldownUntil);

    if (state.timestamps60s.length >= limits.rpmLimit) {
      readyAt = Math.max(readyAt, state.timestamps60s[0] + limits.windowMs);
    }

    const usedTokens = state.tokens60s.reduce((sum, entry) => sum + entry.tokens, 0);
    if (usedTokens > 0 && usedTokens + effectiveTokens > limits.tpmLimit) {
      const sorted = [...state.tokens60s].sort((a, b) => a.ts - b.ts);
      let remaining = usedTokens;
      for (const entry of sorted) {
        remaining -= entry.tokens;
        if (remaining === 0 || remaining + effectiveTokens <= limits.tpmLimit) {
          readyAt = Math.max(readyAt, entry.ts + limits.windowMs);
          break;
        }
      }
    }
    return readyAt;
  }

  private getNextUnlockAt(
    keys: string[],
    model: string,
    estimatedTokens: number,
    at: number,
  ): number | null {
    const unlockTimes = keys
      .filter((key) => !this.isChannelRpdBlocked(key, model, at))
      .map((key) => this.getChannelReadyAt(key, model, estimatedTokens, at))
      .filter((readyAt) => readyAt > at);
    return unlockTimes.length > 0 ? Math.min(...unlockTimes) : null;
  }

  getEarliestUnlockMs(
    keys: string[],
    model: string,
    estimatedTokens: number,
    at = this.now(),
  ): number | null {
    const limits = getModelLimits(model);
    const candidates = [...new Set(keys)]
      .filter((key) =>
        !this.isChannelRpdBlocked(key, model, at) &&
        this.getChannelState(key, model, at).inFlight < limits.maxInFlightPerKey,
      )
      .map((key) => this.getChannelReadyAt(key, model, estimatedTokens, at));
    if (candidates.some((unlockAt) => unlockAt <= at)) return at;
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  async acquireKeySlot(
    model: string,
    estimatedTokens: number,
    signal?: AbortSignal,
    keys?: string[] | (() => string[]),
    excludedKeys: ReadonlySet<string> = new Set(),
    priority: GeminiRequestPriority = 'normal',
    requestId?: string,
    onAcquired?: () => void,
    failFastOnCooldown = false,
  ): Promise<ApiKeySlot | null> {
    const resolveKeys = () => [
      ...new Set((typeof keys === 'function' ? keys() : keys || this.keyProvider?.() || []).filter(Boolean)),
    ];
    let uniqueKeys = resolveKeys();
    if (uniqueKeys.length === 0) {
      throw new Error('Chưa thiết lập Gemini API Key trên máy chủ hoặc trong phần Cài đặt.');
    }
    const limits = getModelLimits(model);
    if (estimatedTokens > limits.tpmLimit) {
      throw new Error(`Đầu vào vượt giới hạn ${limits.tpmLimit} token/phút của ${model}.`);
    }

    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      }
      uniqueKeys = resolveKeys();
      if (uniqueKeys.length === 0) {
        throw new Error('Chưa thiết lập Gemini API Key trên máy chủ hoặc trong phần Cài đặt.');
      }
      const now = this.now();
      const candidates = uniqueKeys.filter((key) =>
        !excludedKeys.has(key) && !this.isChannelRpdBlocked(key, model, now),
      );
      if (candidates.length === 0) return null;

      const eligible = candidates
        .map((key) => ({ key, state: this.getChannelState(key, model, now) }))
        .filter(({ state }) =>
          state.cooldownUntil <= now &&
          state.inFlight < limits.maxInFlightPerKey &&
          state.timestamps60s.length < limits.rpmLimit &&
          state.tokens60s.reduce((sum, item) => sum + item.tokens, 0) + estimatedTokens <= limits.tpmLimit,
        )
        .sort((left, right) =>
          left.state.inFlight - right.state.inFlight ||
          (left.state.consecutiveErrors || 0) - (right.state.consecutiveErrors || 0) ||
          left.state.lastUsedAt - right.state.lastUsedAt ||
          left.state.timestamps60s.length - right.state.timestamps60s.length ||
          left.state.tokens60s.reduce((sum, item) => sum + item.tokens, 0) -
            right.state.tokens60s.reduce((sum, item) => sum + item.tokens, 0),
        );

      if (eligible.length > 0) {
        const store = this.getStore();
        const lastDispatchAt = store.lastDispatchAt?.[model] || 0;
        const jitterMs = store.dispatchJitterMs?.[model] ?? DISPATCH_JITTER_MIN_MS;
        const hasPreviousDispatch = Object.prototype.hasOwnProperty.call(
          store.lastDispatchAt || {},
          model,
        );
        const nextDispatchAt = hasPreviousDispatch ? lastDispatchAt + jitterMs : now;
        if (priority !== 'playback' && nextDispatchAt > now) {
          this.onEvent?.('dispatch.waiting-for-jitter', {
            requestId,
            model,
            waitMs: nextDispatchAt - now,
            totalKeys: uniqueKeys.length,
            eligibleKeysCount: eligible.length,
          });
          await this.sleep(nextDispatchAt - now, signal);
          continue;
        }

        const selected = eligible[0];
        const reservedTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);
        this.reserveRpmTpm(selected.key, model, estimatedTokens, now);
        selected.state.inFlight += 1;
        onAcquired?.();
        store.lastDispatchAt = store.lastDispatchAt || {};
        store.dispatchJitterMs = store.dispatchJitterMs || {};
        store.lastDispatchAt[model] = now;
        store.dispatchJitterMs[model] =
          DISPATCH_JITTER_MIN_MS +
          Math.floor(this.random() * (DISPATCH_JITTER_MAX_MS - DISPATCH_JITTER_MIN_MS + 1));
        this.saveStore();
        this.onEvent?.('api.request.selected', {
          requestId,
          model,
          keyHash: fingerprintKey(selected.key),
          totalKeys: uniqueKeys.length,
          availableKeysCount: Math.max(0, eligible.length - 1),
          rpmUsed: selected.state.timestamps60s.length,
          tpmUsed: selected.state.tokens60s.reduce((sum, item) => sum + item.tokens, 0),
          activeConcurrency: this.getActiveRequestCount(model),
        });
        return {
          key: selected.key,
          model,
          state: selected.state,
          released: false,
          reservedAt: now,
          reservedTokens,
        };
      }

      const nonBusy = candidates.filter((key) =>
        this.getChannelState(key, model, now).inFlight < limits.maxInFlightPerKey,
      );
      const earliestUnlockMs = this.getNextUnlockAt(nonBusy, model, estimatedTokens, now);
      const anyBusy = nonBusy.length < candidates.length;
      const allBusy = nonBusy.length === 0;
      const states = candidates.map((key) => this.getChannelState(key, model, now));
      const reason = allBusy
        ? 'all_keys_in_flight'
        : states.every((state) => state.cooldownUntil > now)
          ? 'cooldown_active'
          : states.some((state) => state.timestamps60s.length >= limits.rpmLimit)
            ? 'rpm_window_full'
            : 'tpm_window_full';
      this.onEvent?.('quota.waiting-for-slot', {
        requestId,
        model,
        reason,
        earliestUnlockMs,
        totalKeys: uniqueKeys.length,
        candidateKeysCount: candidates.length,
      });

      if (failFastOnCooldown && !anyBusy) {
        return null;
      }

      if (anyBusy) {
        await this.waitForLaneChange(model, signal, priority, earliestUnlockMs === null
          ? undefined
          : Math.max(0, earliestUnlockMs - now));
      } else if (earliestUnlockMs !== null) {
        await this.sleep(Math.max(0, earliestUnlockMs - now), signal);
      } else {
        await this.waitForLaneChange(model, signal, priority);
      }
    }
  }

  private rollbackReservedRpmTpm(slot: ApiKeySlot): void {
    if (slot.reservedAt === undefined) return;
    const state = this.getChannelState(slot.key, slot.model, this.now());
    const tsIdx = state.timestamps60s.lastIndexOf(slot.reservedAt);
    if (tsIdx >= 0) {
      state.timestamps60s.splice(tsIdx, 1);
    }
    if (slot.reservedTokens !== undefined) {
      for (let i = state.tokens60s.length - 1; i >= 0; i -= 1) {
        const entry = state.tokens60s[i];
        if (entry.ts === slot.reservedAt && entry.tokens === slot.reservedTokens) {
          state.tokens60s.splice(i, 1);
          break;
        }
      }
    }
    slot.reservedAt = undefined;
    slot.reservedTokens = undefined;
    this.saveStore();
  }

  releaseKeySlot(slot: ApiKeySlot): void {
    if (slot.released) return;
    slot.released = true;
    const state = this.getChannelState(slot.key, slot.model, this.now());
    state.inFlight = Math.max(0, state.inFlight - 1);
    this.saveStore();
    this.notifyLaneWaiter(slot.model);
  }

  reportKeySuccess(key: string, model: string, _requestId?: string): void {
    const state = this.getChannelState(key, model, this.now());
    state.consecutiveErrors = 0;
    state.lastFailureAt = 0;
    state.lastFailureKind = undefined;
    this.clearModelTransientOverload(model);
    this.saveStore();
  }

  reportKeyFailure(
    key: string,
    model: string,
    error: unknown,
    at = this.now(),
    requestId?: string,
  ): TtsQuotaKind {
    return this.recordQuotaFailure(key, model, error, at, requestId);
  }

  selectAvailableKey(
    keys: string[],
    model: string,
    excluded: Set<string>,
    estimatedTokens: number,
    at = this.now(),
  ): string | null {
    if (!keys.length) return null;
    const limits = getModelLimits(model);
    const effectiveTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);
    let bestKey: string | null = null;
    let bestInFlight = Number.POSITIVE_INFINITY;
    let bestConsecutiveErrors = Number.POSITIVE_INFINITY;
    let bestLastUsedAt = Number.POSITIVE_INFINITY;
    let bestRpmUsed = Number.POSITIVE_INFINITY;
    let bestTpmUsed = Number.POSITIVE_INFINITY;
    for (const key of keys) {
      if (excluded.has(key)) continue;
      if (this.isChannelRpdBlocked(key, model, at)) continue;

      const state = this.getChannelState(key, model, at);
      if (state.inFlight >= limits.maxInFlightPerKey) continue;
      if (this.getChannelReadyAt(key, model, effectiveTokens, at) > at) continue;

      const consecutiveErrors = state.consecutiveErrors || 0;
      const rpmUsed = state.timestamps60s.length;
      const tpmUsed = state.tokens60s.reduce((sum, event) => sum + event.tokens, 0);
      const candidateLastUsedAt = state.lastUsedAt || 0;
      const betterCandidate = state.inFlight < bestInFlight ||
        (state.inFlight === bestInFlight && consecutiveErrors < bestConsecutiveErrors) ||
        (state.inFlight === bestInFlight && consecutiveErrors === bestConsecutiveErrors && candidateLastUsedAt < bestLastUsedAt) ||
        (state.inFlight === bestInFlight && consecutiveErrors === bestConsecutiveErrors && candidateLastUsedAt === bestLastUsedAt && rpmUsed < bestRpmUsed) ||
        (state.inFlight === bestInFlight && consecutiveErrors === bestConsecutiveErrors && candidateLastUsedAt === bestLastUsedAt && rpmUsed === bestRpmUsed && tpmUsed < bestTpmUsed);
      if (betterCandidate) {
        bestInFlight = state.inFlight;
        bestConsecutiveErrors = consecutiveErrors;
        bestLastUsedAt = candidateLastUsedAt;
        bestRpmUsed = rpmUsed;
        bestTpmUsed = tpmUsed;
        bestKey = key;
      }
    }
    return bestKey;
  }

  reserveRpmTpm(key: string, model: string, estimatedTokens: number, at = this.now()): TtsChannelState {
    const state = this.getChannelState(key, model, at);
    const limits = getModelLimits(model);
    const effectiveTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);

    state.timestamps60s.push(at);
    state.tokens60s.push({ ts: at, tokens: effectiveTokens });
    state.lastUsedAt = at;
    this.saveStore();
    return state;
  }

  recordQuotaFailure(
    key: string,
    model: string,
    error: unknown,
    at = this.now(),
    requestId?: string,
  ): TtsQuotaKind {
    const state = this.getChannelState(key, model, at);
    const apiError = error as TtsClassifiedApiError;
    const kind = classifyUnknownTtsError(error);
    const copyrightRecitation = isCopyrightRecitationError(error);

    if (!copyrightRecitation) {
      state.consecutiveErrors = (state.consecutiveErrors || 0) + 1;
      state.lastFailureAt = at;
      state.lastFailureKind = kind;
    }

    if (kind === 'RPD') {
      state.rpdBlockedDate = getPacificDateKey(at);
      state.rpdBlockedUntil = getNextPacificResetAt(at);
      this.onEvent?.('quota.key.rpd-blocked', {
        requestId,
        model,
        keyHash: fingerprintKey(key),
        rpdBlockedDate: state.rpdBlockedDate,
        rpdBlockedUntil: state.rpdBlockedUntil,
      });
    } else if (kind === 'AUTH') {
      state.cooldownUntil = Math.max(state.cooldownUntil, at + 15 * 60_000);
    } else if (kind === 'RPM' || kind === 'TPM') {
      const cooldown = apiError.retryAfterMs && apiError.retryAfterMs > 0
        ? Math.min(60_000, apiError.retryAfterMs)
        : 60_000;
      state.cooldownUntil = Math.max(state.cooldownUntil, at + cooldown);
    } else if (kind === 'TRANSIENT' || kind === 'OTHER') {
      // Escalating jittered cooldown for 503 / timeout: tránh burst retry vào cùng key/model.
      const errorStep = Math.min(2, Math.max(0, (state.consecutiveErrors || 1) - 1));
      const baseCooldown = errorStep === 0 ? 8000 : errorStep === 1 ? 15000 : 30000;
      const jitterCooldown = Math.floor(this.random() * 5000);
      state.cooldownUntil = Math.max(state.cooldownUntil, at + baseCooldown + jitterCooldown);
    }
    this.saveStore();
    this.onEvent?.('quota.key.updated-after-failure', {
      requestId,
      model,
      keyHash: fingerprintKey(key),
      quotaKind: kind,
      consecutiveErrors: state.consecutiveErrors,
      rpdBlockedDate: state.rpdBlockedDate || null,
      rpdBlockedUntil: state.rpdBlockedUntil || null,
      cooldownUntil: state.cooldownUntil || null,
      cooldownRemainingMs: copyrightRecitation
        ? 0
        : Math.max(0, state.cooldownUntil - at),
    });
    return kind;
  }

  getQuotaSummary(keys: string[], model: string, at = this.now()): Array<Record<string, unknown>> {
    return keys.map((key) => {
      const state = this.getChannelState(key, model, at);
      return {
        keyHash: fingerprintKey(key),
        rpmUsed: state.timestamps60s.length,
        tpmUsed: state.tokens60s.reduce((sum, entry) => sum + entry.tokens, 0),
        inFlight: state.inFlight,
        lastUsedAt: state.lastUsedAt || null,
        rpdBlocked: this.isChannelRpdBlocked(key, model, at),
        cooldownRemainingMs: Math.max(0, state.cooldownUntil - at),
        rpdBlockedUntil: state.rpdBlockedUntil || null,
      };
    });
  }

  getPoolExhaustionMessage(keys: string[], models: string[], at = this.now()): string {
    if (!keys.length || !models.length) return '';

    const rpdBlocks: number[] = [];
    let allRpdBlocked = true;
    for (const model of models) {
      if (this.isModelRpdBlocked(model, keys, at)) {
        const block = this.getStore().modelRpdBlocks?.[model];
        if (block?.rpdBlockedUntil) rpdBlocks.push(block.rpdBlockedUntil);
        continue;
      }
      for (const key of keys) {
        const state = this.getChannelState(key, model, at);
        if (this.isChannelRpdBlocked(key, model, at)) {
          if (state.rpdBlockedUntil > at) rpdBlocks.push(state.rpdBlockedUntil);
        } else {
          allRpdBlocked = false;
        }
      }
    }

    if (allRpdBlocked) {
      const earliestResetAt = rpdBlocks.length > 0 ? Math.min(...rpdBlocks) : getNextPacificResetAt(at);
      const resetLabel = formatResetTimeLabel(earliestResetAt);
      return `Đã hết hạn mức ngày cho toàn bộ API Key trên các model đang dùng. Hệ thống sẽ tự mở lại sau thời điểm reset tiếp theo (${resetLabel}).`;
    }

    const coolingDownStates = models.flatMap((model) =>
      keys
        .filter((key) => !this.isChannelRpdBlocked(key, model, at))
        .map((key) => this.getChannelState(key, model, at))
        .filter((state) => state.cooldownUntil > at),
    );
    const rateLimitCooldowns = coolingDownStates
      .filter((state) =>
        state.lastFailureKind === 'RPM' ||
        state.lastFailureKind === 'TPM' ||
        state.lastFailureKind === undefined,
      )
      .map((state) => state.cooldownUntil);
    if (coolingDownStates.length > 0 && rateLimitCooldowns.length === coolingDownStates.length) {
      const earliestCooldown = Math.min(...rateLimitCooldowns);
      const seconds = Math.ceil((earliestCooldown - at) / 1000);
      return `Tất cả API Key đang tạm nghỉ theo giới hạn RPM/TPM. Thử lại sau khoảng ${seconds} giây.`;
    }

    return '';
  }

  async executeAcrossModels<T>(params: {
    keys: string[] | (() => string[]);
    models: string[];
    estimatedTokens: number;
    signal?: AbortSignal;
    requestId?: string;
    priority?: GeminiRequestPriority;
    taskType?: string;
    excludeKeys?: string[];
    isFallbackModel?: boolean;
    onKeySelected?: (key: string, model: string) => void;
    execute: (key: string, model: string, attempt: number, state: TtsChannelState) => Promise<T>;
  }): Promise<{ result: T; model: string; key: string }> {
    const { models, estimatedTokens, signal, requestId, execute } = params;
    const resolveKeys = () => [...new Set(typeof params.keys === 'function' ? params.keys() : params.keys)];
    let uniqueKeys = resolveKeys();
    const priority = params.priority || 'normal';
    const excludedKeys = new Set(params.excludeKeys || []);
    let lastError: unknown;
    let shouldTryFallback = false;
    let fallbackReason = 'primary-model-rpd-or-unavailable';

    for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
      const model = models[modelIndex];
      uniqueKeys = resolveKeys();
      const limits = getModelLimits(model);
      if (uniqueKeys.length === 0) {
        throw new Error('Chưa thiết lập Gemini API Key trên máy chủ hoặc trong phần Cài đặt.');
      }
      if (estimatedTokens > limits.tpmLimit) {
        throw new Error(`Đầu vào vượt giới hạn ${limits.tpmLimit} token/phút của ${model}.`);
      }
      const effectiveTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);
      const permanentlyExcluded = new Set<string>();
      const roundFailed = new Set<string>();
      const transientFailuresByKey = new Map<string, number>();
      let attemptCount = 0;
      let modelTransientFailures = 0;
      let ocrMaxAttemptsReached = false;
      shouldTryFallback = false;

      const preCheckNow = this.now();
      const preEligibleKeys = uniqueKeys.filter(
        (key) => !excludedKeys.has(key) && !this.isChannelRpdBlocked(key, model, preCheckNow),
      );
      const alreadyModelRpdBlocked = this.isModelRpdBlocked(model, uniqueKeys, preCheckNow);
      if (alreadyModelRpdBlocked || (preEligibleKeys.length === 0 && modelIndex < models.length - 1)) {
        if (!alreadyModelRpdBlocked && uniqueKeys.every((key) => this.isChannelRpdBlocked(key, model, preCheckNow))) {
          this.updateModelRpdBlock(model, uniqueKeys, preCheckNow, requestId);
        }
        const block = this.getStore().modelRpdBlocks?.[model];
        this.onEvent?.('quota.model.rpd-pool-blocked', {
          requestId,
          model,
          totalKeys: uniqueKeys.length,
          availableKeysCount: 0,
          rpdBlockedUntil: block?.rpdBlockedUntil ?? null,
          cached: true,
        });
        fallbackReason = 'primary-model-rpd-blocked';
        shouldTryFallback = true;
        continue;
      }

      const cachedOverloadUntil = this.getModelTransientOverloadUntil(model, preCheckNow);
      if (modelIndex < models.length - 1 && cachedOverloadUntil > preCheckNow) {
        this.onEvent?.('quota.model.transient-overloaded', {
          requestId,
          model,
          fallbackModel: models[modelIndex + 1],
          overloadUntil: cachedOverloadUntil,
          cached: true,
        });
        fallbackReason = 'primary-model-transient-overload';
        shouldTryFallback = true;
        continue;
      }
      const initialAvailability = this.getKeyPoolAvailability(uniqueKeys, model, effectiveTokens);
      const adjustPendingDispatch = (delta: number) => {
        const next = Math.max(0, (this.pendingDispatchesByModel.get(model) || 0) + delta);
        if (next === 0) this.pendingDispatchesByModel.delete(model);
        else this.pendingDispatchesByModel.set(model, next);
      };
      const pendingBeforeStart = this.pendingDispatchesByModel.get(model) || 0;
      const startAvailableKeysCount = Math.max(0, initialAvailability.availableKeysCount - pendingBeforeStart);
      const startActiveConcurrency = this.getActiveRequestCount(model) + pendingBeforeStart;
      let hasPendingDispatch = true;
      adjustPendingDispatch(1);

      const treatAsFallback = modelIndex > 0 || Boolean(params.isFallbackModel) || (model === FALLBACK_TTS_MODEL && models.length === 1);
      if (treatAsFallback) {
        this.onEvent?.('model.fallback.start', {
          requestId,
          model,
          previousModel: modelIndex > 0 ? models[modelIndex - 1] : PRIMARY_TTS_MODEL,
          reason: fallbackReason,
          totalKeys: uniqueKeys.length,
          availableKeysCount: startAvailableKeysCount,
          activeConcurrency: startActiveConcurrency,
        });
      } else {
        this.onEvent?.('model.primary.start', {
          requestId,
          model,
          totalKeys: uniqueKeys.length,
          availableKeysCount: startAvailableKeysCount,
          activeConcurrency: startActiveConcurrency,
        });
      }

      try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        }

        uniqueKeys = resolveKeys();
        if (uniqueKeys.length === 0) {
          throw new Error('Chưa thiết lập Gemini API Key trên máy chủ hoặc trong phần Cài đặt.');
        }
        const now = this.now();
        const eligibleKeys = uniqueKeys.filter(
          (key) =>
            !excludedKeys.has(key) &&
            !permanentlyExcluded.has(key) &&
            !this.isChannelRpdBlocked(key, model, now),
        );

        if (eligibleKeys.length === 0) {
          if (hasPendingDispatch) {
            adjustPendingDispatch(-1);
            hasPendingDispatch = false;
          }
          this.updateModelRpdBlock(model, uniqueKeys, now, requestId);
          const allRpdBlocked = uniqueKeys.length > 0 &&
            uniqueKeys.every((key) => this.isChannelRpdBlocked(key, model, now));
          const nonExcludedKeys = uniqueKeys.filter((key) => !excludedKeys.has(key));
          const allRemainingBlocked = nonExcludedKeys.length > 0 &&
            nonExcludedKeys.every((key) => permanentlyExcluded.has(key) || this.isChannelRpdBlocked(key, model, now));
          this.onEvent?.('quota.no-key-available', {
            requestId,
            model,
            reason: allRpdBlocked
              ? 'all-keys-rpd-blocked'
              : allRemainingBlocked
                ? 'all-keys-rpd-or-auth-blocked'
                : 'all-keys-excluded',
            totalKeys: uniqueKeys.length,
            availableKeysCount: 0,
            keyStates: this.getQuotaSummary(uniqueKeys, model, now),
          });
          if (modelIndex < models.length - 1 && (allRpdBlocked || allRemainingBlocked)) {
            fallbackReason = allRpdBlocked ? 'primary-model-rpd-blocked' : 'primary-model-rpd-or-unavailable';
            shouldTryFallback = true;
          }
          break;
        }

        if (!hasPendingDispatch) {
          adjustPendingDispatch(1);
          hasPendingDispatch = true;
        }
        const availability = this.getKeyPoolAvailability(uniqueKeys, model, effectiveTokens, now);
        if (modelIndex < models.length - 1 && availability.availableKeysCount === 0) {
          const hasRpdDrainOnModel = uniqueKeys.some((key) =>
            this.isChannelRpdBlocked(key, model, now),
          );
          if (hasRpdDrainOnModel) {
            const nextModel = models[modelIndex + 1];
            const nextLimits = getModelLimits(nextModel);
            const nextTokens = Math.min(Math.max(1, estimatedTokens), nextLimits.tpmLimit);
            const nextAvail = this.getKeyPoolAvailability(uniqueKeys, nextModel, nextTokens, now);
            const hasIdleEligibleKeyOnCurrent = eligibleKeys.some((key) => {
              if (roundFailed.has(key)) return false;
              const state = this.getChannelState(key, model, now);
              return state.inFlight < limits.maxInFlightPerKey && state.cooldownUntil <= now;
            });
            if (!hasIdleEligibleKeyOnCurrent && nextAvail.availableKeysCount > 0) {
              if (hasPendingDispatch) {
                adjustPendingDispatch(-1);
                hasPendingDispatch = false;
              }
              this.onEvent?.('quota.model.rpd-draining-fallback', {
                requestId,
                model,
                fallbackModel: nextModel,
                totalKeys: uniqueKeys.length,
                fallbackAvailableKeysCount: nextAvail.availableKeysCount,
              });
              fallbackReason = 'primary-model-rpd-draining';
              shouldTryFallback = true;
              break;
            }
          }
        }
        let slot: ApiKeySlot | null;
        try {
          slot = await this.acquireKeySlot(
            model,
            effectiveTokens,
            signal,
            resolveKeys,
            new Set([...excludedKeys, ...permanentlyExcluded, ...roundFailed]),
            priority,
            requestId,
            () => {
              if (hasPendingDispatch) {
                adjustPendingDispatch(-1);
                hasPendingDispatch = false;
              }
            },
            params.taskType === 'cover_grounding',
          );
        } finally {
          if (hasPendingDispatch) {
            adjustPendingDispatch(-1);
            hasPendingDispatch = false;
          }
        }
        if (!slot) {
          const checkNow = this.now();
          const nonExcludedKeys = uniqueKeys.filter((key) => !excludedKeys.has(key));
          const canFallbackFromPool = modelIndex < models.length - 1 &&
            nonExcludedKeys.some((key) =>
              this.isChannelRpdBlocked(key, model, checkNow) ||
              permanentlyExcluded.has(key) ||
              roundFailed.has(key),
            );
          this.onEvent?.('quota.no-key-available', {
            requestId,
            model,
            reason: canFallbackFromPool
              ? 'round-exhausted-fallback'
              : ocrMaxAttemptsReached
                ? 'ocr-max-attempts-reached'
                : 'no-slot-available',
            totalKeys: uniqueKeys.length,
            availableKeysCount: availability.availableKeysCount,
            keyStates: this.getQuotaSummary(uniqueKeys, model, checkNow),
          });
          if (canFallbackFromPool) {
            fallbackReason = 'primary-model-rpd-or-unavailable';
            shouldTryFallback = true;
          }
          break;
        }
        const key = slot.key;
        attemptCount += 1;

        try {
          params.onKeySelected?.(key, model);
          const result = await execute(key, model, attemptCount, slot.state);
          this.reportKeySuccess(key, model, requestId);
          return { result, model, key };
        } catch (error) {
          if (signal?.aborted || isAbortLikeError(error)) {
            this.rollbackReservedRpmTpm(slot);
            throw error;
          }
          lastError = error;
          const failureKind = this.reportKeyFailure(key, model, error, this.now(), requestId);
          if (failureKind === 'RPD') {
            permanentlyExcluded.add(key);
            const rpdNow = this.now();
            this.updateModelRpdBlock(model, uniqueKeys, rpdNow, requestId);
            if (modelIndex < models.length - 1) {
              const hasIdlePrimaryKey = uniqueKeys.some((candidate) => {
                if (
                  excludedKeys.has(candidate) ||
                  permanentlyExcluded.has(candidate) ||
                  roundFailed.has(candidate) ||
                  this.isChannelRpdBlocked(candidate, model, rpdNow)
                ) {
                  return false;
                }
                const candidateState = this.getChannelState(candidate, model, rpdNow);
                return (
                  candidateState.inFlight < limits.maxInFlightPerKey &&
                  candidateState.cooldownUntil <= rpdNow
                );
              });
              const nextModel = models[modelIndex + 1];
              const nextLimits = getModelLimits(nextModel);
              const nextTokens = Math.min(Math.max(1, estimatedTokens), nextLimits.tpmLimit);
              const nextAvail = this.getKeyPoolAvailability(uniqueKeys, nextModel, nextTokens, rpdNow);
              if (!hasIdlePrimaryKey && nextAvail.availableKeysCount > 0) {
                fallbackReason = 'primary-model-rpd-draining';
                shouldTryFallback = true;
              }
            }
          }
          if (failureKind === 'NON_RETRYABLE') {
            throw error;
          }
          if (failureKind === 'MODEL_NOT_FOUND') {
            fallbackReason = 'model-not-found';
            shouldTryFallback = true;
            break;
          }
          if (failureKind === 'TRANSIENT' && !isLocalNetworkTransportError(error)) {
            modelTransientFailures += 1;
            if (
              modelIndex < models.length - 1 &&
              (modelTransientFailures >= 2 || slot.state.consecutiveErrors >= 2)
            ) {
              const overloadUntil = this.now() + MODEL_TRANSIENT_OVERLOAD_COOLDOWN_MS;
              this.setModelTransientOverloadUntil(model, overloadUntil);
              this.onEvent?.('quota.model.transient-overloaded', {
                requestId,
                model,
                fallbackModel: models[modelIndex + 1],
                overloadUntil,
                transientFailures: modelTransientFailures,
                consecutiveErrors: slot.state.consecutiveErrors,
                cached: false,
              });
              fallbackReason = 'primary-model-transient-overload';
              shouldTryFallback = true;
              break;
            }
          }
          if (failureKind === 'AUTH') {
            permanentlyExcluded.add(key);
          } else if (
            params.taskType === 'cover_grounding' &&
            (failureKind === 'RPM' || failureKind === 'TPM')
          ) {
            roundFailed.add(key);
          } else if (failureKind === 'TRANSIENT' || failureKind === 'OTHER') {
            const transientCount = (transientFailuresByKey.get(key) || 0) + 1;
            transientFailuresByKey.set(key, transientCount);
            const maxTransientAttemptsOnModel =
              params.taskType === 'pdf_ocr'
                ? 1
                : modelIndex === models.length - 1
                  ? 2
                  : 1;
            if (transientCount >= maxTransientAttemptsOnModel) {
              roundFailed.add(key);
            }
            if (params.taskType === 'pdf_ocr') {
              const totalOcrTransientFailures = Array.from(transientFailuresByKey.values()).reduce(
                (sum, count) => sum + count,
                0,
              );
              const isSplitBandRequest = Boolean(requestId?.includes(':section '));
              const maxOcrKeyAttempts =
                priority === 'playback' && uniqueKeys.length > 2 && !isSplitBandRequest
                  ? 3
                  : Math.min(5, uniqueKeys.length);
              if (totalOcrTransientFailures >= maxOcrKeyAttempts) {
                ocrMaxAttemptsReached = true;
                for (const candidateKey of uniqueKeys) {
                  roundFailed.add(candidateKey);
                }
              }
            }
          }
          if (
            failureKind === 'TRANSIENT' &&
            /network|failed to fetch|socket|connection|dns|econn|offline|internet/i.test(
              error instanceof Error ? error.message : String(error),
            ) &&
            this.networkProbe
          ) {
            const probeNow = this.now();
            if (this.activeNetworkProbe) {
              await this.activeNetworkProbe.catch(() => false);
            } else if (
              this.lastNetworkProbeResult !== null &&
              probeNow - this.lastNetworkProbeAt < 2_000
            ) {
              // Skip redundant duplicate probe immediately after a recent check
            } else {
              const probeRunner = this.networkProbe;
              const sharedProbe = probeRunner(signal);
              this.activeNetworkProbe = sharedProbe;
              try {
                const isOnline = await sharedProbe;
                this.lastNetworkProbeAt = this.now();
                this.lastNetworkProbeResult = isOnline;
                this.onEvent?.('network.probe.completed', { requestId, model, isOnline });
              } catch (probeError) {
                this.lastNetworkProbeAt = this.now();
                this.lastNetworkProbeResult = null;
                this.onEvent?.('network.probe.failed', {
                  requestId,
                  model,
                  error: probeError instanceof Error ? probeError.message : String(probeError),
                });
              } finally {
                if (this.activeNetworkProbe === sharedProbe) {
                  this.activeNetworkProbe = null;
                }
              }
            }
          }
          this.onEvent?.('api.request.failover', {
            requestId,
            model,
            keyHash: fingerprintKey(key),
            failedKeyHash: fingerprintKey(key),
            failureKind,
            rpdBlockedUntil: this.getChannelState(key, model, this.now()).rpdBlockedUntil || null,
            nextKeyAttempt: attemptCount + 1,
            totalKeys: uniqueKeys.length,
            availableKeysCount: this.getKeyPoolAvailability(uniqueKeys, model, effectiveTokens).availableKeysCount,
          });
        } finally {
          this.releaseKeySlot(slot);
        }

        if (shouldTryFallback) break;
      }
      } finally {
        if (hasPendingDispatch) {
          adjustPendingDispatch(-1);
          hasPendingDispatch = false;
        }
      }

      if (!shouldTryFallback) break;
    }

    const poolMessage = this.getPoolExhaustionMessage(uniqueKeys, models, this.now());
    if (poolMessage) {
      const allModelsRpdBlocked = uniqueKeys.length > 0 && models.every((model) =>
        uniqueKeys.every((key) => this.isChannelRpdBlocked(key, model)),
      );
      const blockedUntil = allModelsRpdBlocked
        ? Math.min(...models.flatMap((model) =>
            uniqueKeys.map((key) => this.getChannelState(key, model).rpdBlockedUntil),
          ).filter((until) => until > this.now()))
        : Math.min(...models.flatMap((model) =>
            uniqueKeys
              .filter((key) => !this.isChannelRpdBlocked(key, model))
              .map((key) => this.getChannelState(key, model).cooldownUntil),
          ).filter((until) => until > this.now()));
      const kind: TtsQuotaKind = allModelsRpdBlocked ? 'RPD' : 'RPM';
      const error = new Error(poolMessage) as TtsClassifiedApiError;
      error.status = 429;
      error.quotaKind = kind;
      error.failureKind = kind;
      if (Number.isFinite(blockedUntil)) {
        error.retryAfterMs = Math.max(0, blockedUntil - this.now());
      }
      throw error;
    }
    if (lastError instanceof Error) throw lastError;
    throw new Error('Không thể gọi Gemini API.');
  }

  async executeOnKey<T>(params: {
    key: string;
    model: string;
    estimatedTokens: number;
    signal?: AbortSignal;
    requestId?: string;
    priority?: GeminiRequestPriority;
    execute: (key: string, model: string, attempt: number, state: TtsChannelState) => Promise<T>;
  }): Promise<T> {
    const { result } = await this.executeAcrossModels({
      keys: [params.key],
      models: [params.model],
      estimatedTokens: params.estimatedTokens,
      signal: params.signal,
      requestId: params.requestId,
      priority: params.priority,
      execute: params.execute,
    });
    return result;
  }
}

export const geminiApiCoordinator = new TtsApiCoordinator();
export { TtsApiCoordinator as ApiKeyScheduler, TtsApiCoordinator as KeyPoolManager };

function formatResetTimeLabel(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      day: '2-digit',
      month: '2-digit',
    }).format(timestamp);
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}
