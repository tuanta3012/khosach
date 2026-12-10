export const PRIMARY_TTS_MODEL = 'gemini-3.8-flash-tts';
export const FALLBACK_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DIALOGUE_MODEL = 'gemini-3.5-flash-lite';

export const TTS_RPM_LIMIT = 3;
export const TTS_TPM_LIMIT = 10_000;
export const DIALOGUE_RPM_LIMIT = 14;
export const DIALOGUE_TPM_LIMIT = 250_000;
export const TTS_RPM_WINDOW_MS = 62_000;
export const TTS_MIN_REQUEST_INTERVAL_MS = 2_000;
export const DIALOGUE_MIN_REQUEST_INTERVAL_MS = 1_500;
export const TTS_QUOTA_STORAGE_KEY = 'khosach_reader_tts_quota_v2';
const LEGACY_QUOTA_STORAGE_KEY = 'khosach_reader_tts_quota_v1';

export type TtsQuotaKind =
  | 'RPD'
  | 'RPM'
  | 'TPM'
  | 'AUTH'
  | 'MODEL_NOT_FOUND'
  | 'NON_RETRYABLE'
  | 'TRANSIENT'
  | 'OTHER';

export interface TtsModelLimits {
  rpmLimit: number;
  tpmLimit: number;
  windowMs: number;
  minIntervalMs: number;
}

export interface TtsChannelState {
  timestamps: number[];
  tokens: Array<{ at: number; count: number }>;
  lastUsedAt: number;
  cooldownUntil: number;
  rpdBlockedDate: string;
  rpdBlockedUntil: number;
}

export interface TtsQuotaStore {
  channels: Record<string, TtsChannelState>;
  roundRobinIndex: number;
}

export interface TtsClassifiedApiError extends Error {
  status?: number;
  retryAfterMs?: number;
  quotaKind?: TtsQuotaKind;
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
}

export function getModelLimits(model: string): TtsModelLimits {
  if (model === DIALOGUE_MODEL) {
    return {
      rpmLimit: DIALOGUE_RPM_LIMIT,
      tpmLimit: DIALOGUE_TPM_LIMIT,
      windowMs: TTS_RPM_WINDOW_MS,
      minIntervalMs: DIALOGUE_MIN_REQUEST_INTERVAL_MS,
    };
  }
  return {
    rpmLimit: TTS_RPM_LIMIT,
    tpmLimit: TTS_TPM_LIMIT,
    windowMs: TTS_RPM_WINDOW_MS,
    minIntervalMs: TTS_MIN_REQUEST_INTERVAL_MS,
  };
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
    ((status === 429 || /resource_exhausted|quota/i.test(combined)) &&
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
    rawFailureKind === 'NON_RETRYABLE' ||
    /invalid_argument|safety|recitation|blocked by|prompt was blocked/.test(combined)
  ) {
    quotaKind = 'NON_RETRYABLE';
  } else if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    rawFailureKind === 'TRANSIENT' ||
    /timeout|timed out|network|failed to fetch|unavailable|socket/.test(combined)
  ) {
    quotaKind = 'TRANSIENT';
  }

  const error = new Error(message) as TtsClassifiedApiError;
  error.status = status;
  error.quotaKind = quotaKind;
  error.retryAfterMs = extractRetryAfterMs(`${message} ${serialized}`, headers);
  return error;
}

export function classifyUnknownTtsError(error: unknown): TtsQuotaKind {
  if (!error || typeof error !== 'object') return 'OTHER';
  const apiError = error as TtsClassifiedApiError;
  if (apiError.quotaKind) return apiError.quotaKind;
  const status = typeof apiError.status === 'number' ? apiError.status : 0;
  return classifyTtsApiError(status, {
    message: apiError.message,
    failureKind: apiError.quotaKind,
  }).quotaKind || 'OTHER';
}

export function shouldTryAnotherTtsKey(error: unknown): boolean {
  const kind = classifyUnknownTtsError(error);
  return kind !== 'NON_RETRYABLE';
}

function getDefaultStorage(): TtsCoordinatorStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export class TtsApiCoordinator {
  private readonly storage: TtsCoordinatorStorage | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onEvent?: (event: string, details: Record<string, unknown>) => void;
  private store: TtsQuotaStore | null = null;

  constructor(options: TtsCoordinatorOptions = {}) {
    this.storage = options.storage === undefined ? getDefaultStorage() : options.storage;
    this.now = options.now || (() => Date.now());
    this.sleep = options.sleep || sleepWithAbort;
    this.onEvent = options.onEvent;
  }

  private getStore(): TtsQuotaStore {
    if (this.store) return this.store;
    try {
      this.storage?.removeItem?.(LEGACY_QUOTA_STORAGE_KEY);
    } catch {}
    if (!this.storage) {
      this.store = { channels: {}, roundRobinIndex: 0 };
      return this.store;
    }
    try {
      const raw = this.storage.getItem(TTS_QUOTA_STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as Partial<TtsQuotaStore>) : {};
      const channels: Record<string, TtsChannelState> = {};
      if (parsed.channels && typeof parsed.channels === 'object') {
        for (const [channelKey, entry] of Object.entries(parsed.channels)) {
          if (!entry || typeof entry !== 'object') continue;
          channels[channelKey] = {
            timestamps: Array.isArray(entry.timestamps) ? entry.timestamps.filter(Number.isFinite) : [],
            tokens: Array.isArray(entry.tokens)
              ? entry.tokens.filter((item) => item && Number.isFinite(item.at) && Number.isFinite(item.count))
              : [],
            lastUsedAt: Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : 0,
            cooldownUntil: Number.isFinite(entry.cooldownUntil) ? entry.cooldownUntil : 0,
            rpdBlockedDate: typeof entry.rpdBlockedDate === 'string' ? entry.rpdBlockedDate : '',
            rpdBlockedUntil: Number.isFinite(entry.rpdBlockedUntil) ? entry.rpdBlockedUntil : 0,
          };
        }
      }
      this.store = {
        channels,
        roundRobinIndex: Number.isInteger(parsed.roundRobinIndex) ? parsed.roundRobinIndex! : 0,
      };
    } catch {
      this.store = { channels: {}, roundRobinIndex: 0 };
    }
    return this.store;
  }

  private saveStore(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(TTS_QUOTA_STORAGE_KEY, JSON.stringify(this.getStore()));
    } catch {}
  }

  getChannelState(key: string, model: string, at = this.now()): TtsChannelState {
    const store = this.getStore();
    const channelKey = `${fingerprintKey(key)}:${model}`;
    const limits = getModelLimits(model);
    let state = store.channels[channelKey];
    let changed = false;

    if (!state) {
      state = {
        timestamps: [],
        tokens: [],
        lastUsedAt: 0,
        cooldownUntil: 0,
        rpdBlockedDate: '',
        rpdBlockedUntil: 0,
      };
      store.channels[channelKey] = state;
      changed = true;
    }

    const nextTimestamps = state.timestamps.filter((ts) => at - ts < limits.windowMs);
    if (nextTimestamps.length !== state.timestamps.length) {
      state.timestamps = nextTimestamps;
      changed = true;
    }

    const nextTokens = state.tokens.filter((entry) => at - entry.at < limits.windowMs);
    if (nextTokens.length !== state.tokens.length) {
      state.tokens = nextTokens;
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

    if (changed) this.saveStore();
    return state;
  }

  isChannelRpdBlocked(key: string, model: string, at = this.now()): boolean {
    const state = this.getChannelState(key, model, at);
    return Boolean(state.rpdBlockedUntil > at || (state.rpdBlockedDate && state.rpdBlockedDate === getPacificDateKey(at)));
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

    if (state.timestamps.length >= limits.rpmLimit) {
      readyAt = Math.max(readyAt, state.timestamps[0] + limits.windowMs);
    }
    if (state.timestamps.length > 0 && state.lastUsedAt > 0) {
      readyAt = Math.max(readyAt, state.lastUsedAt + limits.minIntervalMs);
    }

    const usedTokens = state.tokens.reduce((sum, entry) => sum + entry.count, 0);
    if (usedTokens > 0 && usedTokens + effectiveTokens > limits.tpmLimit) {
      const sorted = [...state.tokens].sort((a, b) => a.at - b.at);
      let remaining = usedTokens;
      for (const entry of sorted) {
        remaining -= entry.count;
        if (remaining === 0 || remaining + effectiveTokens <= limits.tpmLimit) {
          readyAt = Math.max(readyAt, entry.at + limits.windowMs);
          break;
        }
      }
    }
    return readyAt;
  }

  selectAvailableKey(
    keys: string[],
    model: string,
    excluded: Set<string>,
    estimatedTokens: number,
    at = this.now(),
  ): string | null {
    if (!keys.length) return null;
    const store = this.getStore();
    const limits = getModelLimits(model);
    const effectiveTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);
    const start = store.roundRobinIndex % keys.length;

    for (let offset = 0; offset < keys.length; offset += 1) {
      const index = (start + offset) % keys.length;
      const key = keys[index];
      if (excluded.has(key)) continue;
      if (this.isChannelRpdBlocked(key, model, at)) continue;

      const state = this.getChannelState(key, model, at);
      const usedTokens = state.tokens.reduce((sum, entry) => sum + entry.count, 0);
      if (
        at < state.cooldownUntil ||
        state.timestamps.length >= limits.rpmLimit ||
        (state.timestamps.length > 0 && state.lastUsedAt > 0 && at - state.lastUsedAt < limits.minIntervalMs) ||
        (usedTokens > 0 && usedTokens + effectiveTokens > limits.tpmLimit)
      ) {
        continue;
      }

      store.roundRobinIndex = (index + 1) % keys.length;
      this.saveStore();
      return key;
    }

    return null;
  }

  reserveRpmTpm(key: string, model: string, estimatedTokens: number, at = this.now()): TtsChannelState {
    const state = this.getChannelState(key, model, at);
    const limits = getModelLimits(model);
    const effectiveTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);

    state.timestamps.push(at);
    state.tokens.push({ at, count: effectiveTokens });
    state.lastUsedAt = at;
    this.saveStore();
    return state;
  }

  recordQuotaFailure(key: string, model: string, error: unknown, at = this.now()): TtsQuotaKind {
    const state = this.getChannelState(key, model, at);
    const apiError = error as TtsClassifiedApiError;
    const kind = classifyUnknownTtsError(error);

    if (kind === 'RPD') {
      state.rpdBlockedDate = getPacificDateKey(at);
      state.rpdBlockedUntil = getNextPacificResetAt(at);
      this.onEvent?.('quota.key.rpd-blocked', {
        model,
        keyHash: fingerprintKey(key),
        rpdBlockedDate: state.rpdBlockedDate,
        rpdBlockedUntil: state.rpdBlockedUntil,
      });
    } else if (kind === 'AUTH') {
      state.cooldownUntil = Math.max(state.cooldownUntil, at + 15 * 60_000);
    } else if (kind === 'RPM' || kind === 'TPM') {
      const cooldown = apiError.retryAfterMs && apiError.retryAfterMs > 0
        ? Math.min(65_000, apiError.retryAfterMs + 1_000)
        : 35_000;
      state.cooldownUntil = Math.max(state.cooldownUntil, at + cooldown);
    } else if (kind === 'TRANSIENT' || kind === 'OTHER') {
      state.cooldownUntil = Math.max(state.cooldownUntil, at + 10_000);
    }

    this.saveStore();
    this.onEvent?.('quota.key.updated-after-failure', {
      model,
      keyHash: fingerprintKey(key),
      quotaKind: kind,
      rpdBlockedDate: state.rpdBlockedDate || null,
      rpdBlockedUntil: state.rpdBlockedUntil || null,
      cooldownUntil: state.cooldownUntil || null,
      cooldownRemainingMs: Math.max(0, state.cooldownUntil - at),
    });
    return kind;
  }

  getQuotaSummary(keys: string[], model: string, at = this.now()): Array<Record<string, unknown>> {
    return keys.map((key) => {
      const state = this.getChannelState(key, model, at);
      return {
        keyHash: fingerprintKey(key),
        rpmUsed: state.timestamps.length,
        tpmUsed: state.tokens.reduce((sum, entry) => sum + entry.count, 0),
        lastUsedAt: state.lastUsedAt || null,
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
      return `Đã hết hạn mức ngày cho toàn bộ API Key ở cả model chính và model dự phòng. Hệ thống sẽ tự mở lại sau thời điểm reset tiếp theo (${resetLabel}).`;
    }

    const activeCooldowns = models.flatMap((model) =>
      keys
        .filter((key) => !this.isChannelRpdBlocked(key, model, at))
        .map((key) => this.getChannelState(key, model, at).cooldownUntil)
        .filter((until) => until > at),
    );
    if (activeCooldowns.length > 0) {
      const earliestCooldown = Math.min(...activeCooldowns);
      const seconds = Math.ceil((earliestCooldown - at) / 1000);
      return `Tất cả key đang tạm nghỉ theo giới hạn RPM/TPM. Thử lại sau khoảng ${seconds} giây.`;
    }

    return '';
  }

  async executeAcrossModels<T>(params: {
    keys: string[];
    models: string[];
    estimatedTokens: number;
    signal?: AbortSignal;
    requestId?: string;
    execute: (key: string, model: string, attempt: number, state: TtsChannelState) => Promise<T>;
  }): Promise<{ result: T; model: string; key: string }> {
    const { keys, models, estimatedTokens, signal, requestId, execute } = params;
    let lastError: unknown;

    for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
      const model = models[modelIndex];
      const limits = getModelLimits(model);
      const effectiveTokens = Math.min(Math.max(1, estimatedTokens), limits.tpmLimit);
      const permanentlyExcluded = new Set<string>();
      const roundFailed = new Set<string>();
      let attemptCount = 0;
      let rpmRetryCycleUsed = false;
      const modelWaitDeadline = this.now() + limits.windowMs + 45_000;

      if (modelIndex > 0) {
        this.onEvent?.('model.fallback.start', {
          requestId,
          model,
          previousModel: models[modelIndex - 1],
          reason: 'primary-model-rpd-or-unavailable',
        });
      } else {
        this.onEvent?.('model.primary.start', { requestId, model });
      }

      while (true) {
        if (signal?.aborted) {
          throw new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
        }

        const now = this.now();
        const eligibleKeys = keys.filter(
          (key) => !permanentlyExcluded.has(key) && !this.isChannelRpdBlocked(key, model, now),
        );

        if (eligibleKeys.length === 0) {
          this.onEvent?.('quota.no-key-available', {
            requestId,
            model,
            reason: 'all-keys-rpd-blocked-or-excluded',
            keyStates: this.getQuotaSummary(keys, model, now),
          });
          break;
        }

        const excludedForSelection = new Set<string>([...permanentlyExcluded, ...roundFailed]);
        const key = this.selectAvailableKey(keys, model, excludedForSelection, effectiveTokens, now);

        if (!key) {
          const waitingCandidates = eligibleKeys.filter((candidate) => !roundFailed.has(candidate));
          if (waitingCandidates.length > 0) {
            const nextReadyAt = Math.min(
              ...waitingCandidates.map((candidate) =>
                this.getChannelReadyAt(candidate, model, effectiveTokens, now),
              ),
            );
            if (nextReadyAt > now && nextReadyAt <= modelWaitDeadline) {
              const waitMs = Math.min(Math.max(50, nextReadyAt - now), 5_000);
              this.onEvent?.('quota.waiting-rpm-tpm', {
                requestId,
                model,
                waitMs,
                remainingMs: nextReadyAt - now,
              });
              await this.sleep(waitMs, signal);
              continue;
            }
          } else if (!rpmRetryCycleUsed) {
            const retryableCooldowns = eligibleKeys
              .map((candidate) => this.getChannelState(candidate, model, now).cooldownUntil)
              .filter((until) => until > now && until - now <= 45_000);
            if (retryableCooldowns.length > 0) {
              const earliestCooldown = Math.min(...retryableCooldowns);
              if (earliestCooldown <= modelWaitDeadline) {
                rpmRetryCycleUsed = true;
                roundFailed.clear();
                const waitMs = Math.min(Math.max(50, earliestCooldown - now), 5_000);
                this.onEvent?.('quota.waiting-cooldown-retry', {
                  requestId,
                  model,
                  waitMs,
                });
                await this.sleep(waitMs, signal);
                continue;
              }
            }
          }

          this.onEvent?.('quota.no-key-available', {
            requestId,
            model,
            keyStates: this.getQuotaSummary(keys, model, now),
          });
          break;
        }

        attemptCount += 1;
        const reservedState = this.reserveRpmTpm(key, model, effectiveTokens, now);

        try {
          const result = await execute(key, model, attemptCount, reservedState);
          return { result, model, key };
        } catch (error) {
          if (signal?.aborted || isAbortLikeError(error)) {
            throw error;
          }
          lastError = error;
          const failureKind = this.recordQuotaFailure(key, model, error, this.now());
          if (failureKind === 'NON_RETRYABLE') {
            throw error;
          }
          if (failureKind === 'MODEL_NOT_FOUND') {
            break;
          }
          if (failureKind === 'RPD' || failureKind === 'AUTH') {
            permanentlyExcluded.add(key);
          } else {
            roundFailed.add(key);
          }
          this.onEvent?.('api.request.failover', {
            requestId,
            model,
            failedKeyHash: fingerprintKey(key),
            failureKind,
            nextKeyAttempt: attemptCount + 1,
          });
        }
      }
    }

    const poolMessage = this.getPoolExhaustionMessage(keys, models, this.now());
    if (poolMessage) {
      throw new Error(poolMessage);
    }
    if (lastError instanceof Error) throw lastError;
    throw new Error('Không thể gọi Gemini TTS.');
  }
}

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
