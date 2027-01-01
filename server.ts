import crypto from 'crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import WebSocket from 'ws';
import { GoogleGenAI } from '@google/genai';
import {
  EDGE_TTS_INTER_TURN_PAUSE_MS,
  EDGE_TTS_MIME_TYPE,
  EDGE_TTS_OUTPUT_FORMAT,
  concatenateMp3BuffersWithoutTags,
  createSilentMpeg24k48kFrames,
  readMp3DurationMs,
  stripMp3Tags,
} from './src/services/edgeTtsSsml';
import {
  EDGE_ACCEPT_ENCODING,
  EDGE_ACCEPT_LANGUAGE,
  EDGE_SEC_MS_GEC_VERSION,
  EDGE_TRUSTED_CLIENT_TOKEN,
  EDGE_USER_AGENT,
  EDGE_WSS_ORIGIN,
  adjustEdgeClockSkewFromDateHeader,
  formatEdgeRequestTimestamp,
  generateEdgeSecMsGecV2,
} from './src/services/edgeTtsDrm';
import {
  DIALOGUE_MODEL,
  FALLBACK_TTS_MODEL,
  PRIMARY_TTS_MODEL,
  TTS_QUOTA_STORAGE_KEY,
  TtsApiCoordinator,
  fingerprintKey,
  type TtsCoordinatorStorage,
} from './src/services/readerTtsCoordinator';

const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_MODELS = new Set([DIALOGUE_MODEL]);
const ALLOWED_TTS_MODELS = new Set([
  PRIMARY_TTS_MODEL,
  FALLBACK_TTS_MODEL,
]);
const GEMINI_35_MODEL = DIALOGUE_MODEL;
const ALLOWED_TTS_VOICES = new Set([
  'Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe',
  'Callirrhoe', 'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux',
  'Iapetus', 'Kore', 'Laomedeia', 'Leda', 'Orus', 'Pulcherrima', 'Puck',
  'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel',
  'Vindemiatrix', 'Zephyr', 'Zubenelgenubi',
]);

const RPD_STATE_FILE = process.env.GEMINI_RPD_STATE_FILE || path.join(process.cwd(), '.gemini-rpd-state.json');

function hashApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16);
}

function extractRetryDelayMs(errText: string): number {
  const secMatch = errText.match(/retry(?:\s+in\s+|\s*delay["':\s]+)(\d+(?:\.\d+)?)\s*s/i);
  if (secMatch) {
    const parsed = Math.ceil(Number(secMatch[1]) * 1000);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(65_000, Math.max(20_000, parsed + 1_500));
    }
  }
  return 20_000;
}

function getServerGeminiKeys(): string[] {
  const raw = process.env.GEMINI_API_KEY || '';
  return Array.from(new Set(raw.split(/[,;\r\n]+/).map((key) => key.trim()).filter(Boolean)));
}

function saveServerQuotaStore(value: string): void {
  const temporaryPath = `${RPD_STATE_FILE}.tmp`;
  try {
    writeFileSync(temporaryPath, value, 'utf8');
    renameSync(temporaryPath, RPD_STATE_FILE);
  } catch (error) {
    console.error('[Gemini Quota] Could not persist coordinator state:', error);
    throw error;
  }
}

function loadServerQuotaStore(): string {
  try {
    const raw = readFileSync(RPD_STATE_FILE, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    if ('channels' in parsed) return raw;

    const oldBlocks = Object.entries(parsed);
    const keyByOldHash = new Map(getServerGeminiKeys().map((key) => [hashApiKey(key), key]));
    const channels: Record<string, {
      events: Array<{ ts: number; tokens: number }>;
      inFlight: number;
      lastUsedAt: number;
      cooldownUntil: number;
      rpdBlockedDate: string;
      rpdBlockedUntil: number;
    }> = {};
    for (const [oldChannel, value] of oldBlocks) {
      const separator = oldChannel.indexOf('::');
      if (separator <= 0 || !value || typeof value !== 'object') continue;
      const key = keyByOldHash.get(oldChannel.slice(0, separator));
      const block = value as { date?: unknown; until?: unknown };
      if (!key || typeof block.date !== 'string' || typeof block.until !== 'number') continue;
      const model = oldChannel.slice(separator + 2);
      channels[`${fingerprintKey(key)}:${model}`] = {
        events: [],
        inFlight: 0,
        lastUsedAt: 0,
        cooldownUntil: 0,
        rpdBlockedDate: block.date,
        rpdBlockedUntil: block.until,
      };
    }
    const migrated = JSON.stringify({
      channels,
      roundRobinIndex: 0,
      lastDispatchAt: {},
      modelRpdBlocks: {},
    });
    saveServerQuotaStore(migrated);
    return migrated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[Gemini Quota] Could not read coordinator state:', error);
    }
    return JSON.stringify({ channels: {}, roundRobinIndex: 0, lastDispatchAt: {}, modelRpdBlocks: {} });
  }
}

const serverQuotaStorage: TtsCoordinatorStorage = {
  getItem(key: string) {
    return key === TTS_QUOTA_STORAGE_KEY ? loadServerQuotaStore() : null;
  },
  setItem(key: string, value: string) {
    if (key === TTS_QUOTA_STORAGE_KEY) saveServerQuotaStore(value);
  },
};

const serverGeminiCoordinator = new TtsApiCoordinator({
  storage: serverQuotaStorage,
  onEvent: (event, details) => {
    if (
      event === 'api.request.selected' ||
      event === 'api.request.failover' ||
      event.includes('rpd') ||
      event === 'model.fallback.start' ||
      event === 'quota.waiting-rpm-tpm'
    ) {
      console.info(`[Gemini Dispatcher] ${event}`, details);
    }
  },
});

function estimateServerInputTokens(contents: unknown, config?: unknown): number {
  let textCharacters = 0;
  let imageCount = 0;
  const visit = (value: unknown, key = ''): void => {
    if (typeof value === 'string') {
      if (['text', 'systemInstruction', 'prompt', 'contents'].includes(key)) textCharacters += value.length;
      else if (key === 'data' && value.length > 256) imageCount += 1;
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item));
      return;
    }
    if (value && typeof value === 'object') {
      Object.entries(value).forEach(([childKey, child]) => visit(child, childKey));
    }
  };
  visit(contents, 'contents');
  visit(config);
  const maxOutputTokens =
    config && typeof config === 'object' && 'maxOutputTokens' in config &&
    typeof config.maxOutputTokens === 'number'
      ? config.maxOutputTokens
      : 0;
  return Math.max(1, Math.ceil(textCharacters / 2.6) + 350 + imageCount * 2_500 + maxOutputTokens);
}

function createServerGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
      // Tắt retry ngầm bên trong SDK @google/genai để tránh 1 request tự nhân thành 2-5 request khi gặp 429
      retryOptions: {
        attempts: 1,
      },
    },
  });
}

function awaitServerRequestWithAbort<T>(request: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return request;
  const createAbortError = () => {
    const error = new Error('CLIENT_ABORTED') as Error & { laneReleasePromise: Promise<T> };
    error.name = 'AbortError';
    error.laneReleasePromise = request;
    return error;
  };
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    request.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function getErrorText(err: unknown): string {
  if (err instanceof Error) {
    const details = err as Error & { status?: number; response?: unknown };
    return `${details.message || ''} ${details.status || ''} ${JSON.stringify(details.response || '')}`.toLowerCase();
  }
  try {
    return JSON.stringify(err).toLowerCase();
  } catch {
    return String(err).toLowerCase();
  }
}

type FailureKind = 'RPD' | 'RPM' | 'TPM' | 'AUTH' | 'MODEL_NOT_FOUND' | 'NON_RETRYABLE' | 'TRANSIENT' | 'OTHER';

function classifyGeminiError(err: unknown): FailureKind {
  const directKind = (err as { failureKind?: unknown } | null)?.failureKind;
  if (
    directKind === 'RPD' ||
    directKind === 'RPM' ||
    directKind === 'TPM' ||
    directKind === 'AUTH' ||
    directKind === 'MODEL_NOT_FOUND' ||
    directKind === 'NON_RETRYABLE' ||
    directKind === 'TRANSIENT' ||
    directKind === 'OTHER'
  ) {
    return directKind;
  }
  const errMsg = getErrorText(err);
  if (
    /per.?day|daily|free_tier_daily_limit|requests_per_day|requests per day|perday|tokens.?per.?day|\brpd\b|\btpd\b/.test(errMsg) ||
    (/\blimit\s*[:=]?\s*500\b/.test(errMsg) && /requests|generate_content/.test(errMsg))
  ) {
    return 'RPD';
  }
  if (/api.?key.?not.?valid|invalid api key|api_key_invalid|api.?key.?expired|api_key_expired|unauthenticated|permission_denied|http.?401|http.?403/.test(errMsg)) {
    return 'AUTH';
  }
  if (/tokens.?per.?min|tokensperminute|input_tokens|\btpm\b/.test(errMsg)) {
    return 'TPM';
  }
  if (/is not found for api version|not supported for generatecontent|models\/[^"'\s]+ is not found|\b404\b|not_found/.test(errMsg)) {
    return 'MODEL_NOT_FOUND';
  }
  if (/gemini_non_retryable|safety|recitation|copyright|blocked by|prompt was blocked|invalid_argument|\b400\b/.test(errMsg)) {
    return 'NON_RETRYABLE';
  }
  if (/429|resource_exhausted|rate.?limit|too many requests|quota exceeded/.test(errMsg)) {
    return 'RPM';
  }
  if (/503|502|500|timeout|timed out|network|failed to fetch|unavailable|socket/.test(errMsg)) {
    return 'TRANSIENT';
  }
  return 'OTHER';
}

function isServerCopyrightRecitationError(err: unknown): boolean {
  const apiError = err as { status?: unknown; copyrightRecitation?: unknown } | null;
  if (apiError?.copyrightRecitation === true) return true;
  const errMsg = getErrorText(err);
  return /copyright|recitation/i.test(errMsg) && (apiError?.status === 400 || /\b400\b/.test(errMsg));
}

function sanitizeModelConfig(rawConfig: unknown): Record<string, unknown> | undefined {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return undefined;
  }
  const input = rawConfig as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof input.systemInstruction === 'string' && input.systemInstruction.trim()) {
    safe.systemInstruction = input.systemInstruction;
  }
  if (typeof input.responseMimeType === 'string' && input.responseMimeType.trim()) {
    safe.responseMimeType = input.responseMimeType;
  }
  if (input.responseSchema && typeof input.responseSchema === 'object') {
    safe.responseSchema = input.responseSchema;
  }
  if (input.thinkingConfig && typeof input.thinkingConfig === 'object') {
    safe.thinkingConfig = input.thinkingConfig;
  }
  if (typeof input.seed === 'number' && Number.isFinite(input.seed)) {
    safe.seed = input.seed;
  }
  if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
    safe.temperature = Math.min(2, Math.max(0, input.temperature));
  }
  if (typeof input.maxOutputTokens === 'number' && Number.isFinite(input.maxOutputTokens)) {
    safe.maxOutputTokens = input.maxOutputTokens;
  }
  if (Array.isArray(input.tools)) {
    const safeTools = input.tools.filter(
      (t): t is Record<string, unknown> =>
        Boolean(t && typeof t === 'object' && !Array.isArray(t) && 'googleSearch' in (t as Record<string, unknown>))
    ).map(() => ({ googleSearch: {} }));
    if (safeTools.length > 0) {
      safe.tools = safeTools;
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function resolveRequestApiKey(req: Request, keySlotIndex?: unknown): string {
  const headerKey = req.header('x-gemini-api-key');
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const serverKeys = getServerGeminiKeys();
  if (serverKeys.length === 0) return '';
  const slot = typeof keySlotIndex === 'number' && Number.isInteger(keySlotIndex) && keySlotIndex >= 0
    ? keySlotIndex % serverKeys.length
    : 0;
  return serverKeys[slot];
}

async function startServer() {
  const app = express();
  const jsonDefault = express.json({ limit: '512kb' });
  const jsonLarge = express.json({ limit: '25mb' });
  app.use((req: Request, res: Response, next) => {
    if (req.path === '/api/gemini/generate' || req.path === '/api/gemini/stream') {
      jsonLarge(req, res, next);
      return;
    }
    jsonDefault(req, res, next);
  });

  // 1. Trạng thái Gemini API trên máy chủ (không bao giờ trả về chuỗi API Key)
  app.get('/api/gemini/status', (_req: Request, res: Response) => {
    const serverKeys = getServerGeminiKeys();
    res.json({
      serverConfigured: serverKeys.length > 0,
      serverKeyCount: serverKeys.length,
    });
  });

  // 2. Kiểm tra tính hợp lệ của Key qua máy chủ (chỉ dùng gemini-3.5-flash-lite)
  app.post('/api/gemini/test-key', async (req: Request, res: Response) => {
    const candidateKey = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const apiKey = candidateKey || getServerGeminiKeys()[0] || '';

    if (!apiKey) {
      res.status(400).json({
        success: false,
        failureKind: 'AUTH',
        message: 'Chưa nhập API Key và máy chủ chưa cấu hình GEMINI_API_KEY.',
      });
      return;
    }

    const probeModels = ['gemini-3.5-flash-lite'] as const;
    let lastFailureKind: FailureKind = 'OTHER';
    let lastErrMessage = 'Key lỗi. Chờ hoặc thay key mới.';

    for (const modelName of probeModels) {
      try {
        const response = await serverGeminiCoordinator.executeOnKey({
          key: apiKey,
          model: modelName,
          estimatedTokens: 500,
          requestId: 'server:test-key',
          paceDispatches: false,
          execute: async () => {
            const ai = createServerGeminiClient(apiKey);
            return ai.models.generateContent({
              model: modelName,
              contents: 'Ping test. Reply with word OK.',
            });
          },
        });
        if (response?.text) {
          res.json({
            success: true,
            message: 'Key hoạt động tốt (gemini-3.5-flash-lite).',
          });
          return;
        }
        lastErrMessage = 'Gemini trả về phản hồi rỗng.';
      } catch (err: unknown) {
        lastFailureKind = classifyGeminiError(err);
        if (lastFailureKind === 'AUTH') {
          res.status(401).json({
            success: false,
            failureKind: 'AUTH',
            message: 'Key không hợp lệ hoặc bị từ chối quyền.',
          });
          return;
        }
        lastErrMessage =
          lastFailureKind === 'RPD' || lastFailureKind === 'RPM' || lastFailureKind === 'TPM'
            ? 'Key hết hạn ngạch. Chờ hoặc thay key mới.'
            : err instanceof Error
            ? err.message
            : 'Key lỗi. Chờ hoặc thay key mới.';
      }
    }

    res
      .status(lastFailureKind === 'RPM' || lastFailureKind === 'TPM' || lastFailureKind === 'RPD' ? 429 : 502)
      .json({
        success: false,
        failureKind: lastFailureKind,
        message: lastErrMessage,
      });
  });

  app.post('/api/gemini/tts/segment', async (req: Request, res: Response) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const systemInstruction = typeof req.body?.systemInstruction === 'string'
      ? req.body.systemInstruction
      : '';
    if (
      !text ||
      text.length > 8000 ||
      !prompt ||
      prompt.length > 16000 ||
      !systemInstruction.trim() ||
      systemInstruction.length > 8000
    ) {
      res.status(400).json({ error: 'Đoạn văn bản đọc không hợp lệ.' });
      return;
    }

    const apiKey = resolveRequestApiKey(req, req.body?.keySlotIndex);
    if (!apiKey) {
      res.status(503).json({ error: 'Chưa có Gemini API Key trong Cài đặt.' });
      return;
    }

    const upstreamController = new AbortController();
    const abortWhenClientDisconnects = () => {
      if (!res.writableEnded) upstreamController.abort();
    };
    res.on('close', abortWhenClientDisconnects);
    try {
      const response = await serverGeminiCoordinator.executeOnKey({
        key: apiKey,
        model: GEMINI_35_MODEL,
        estimatedTokens: estimateServerInputTokens(`${systemInstruction}\n\n${prompt}`),
        signal: upstreamController.signal,
        requestId: 'server:tts:segment',
        paceDispatches: false,
        execute: async () => {
          const ai = createServerGeminiClient(apiKey);
          const request = ai.models.generateContent({
            model: GEMINI_35_MODEL,
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              systemInstruction,
            },
          });
          return awaitServerRequestWithAbort(request, upstreamController.signal);
        },
      });

      const responseText = response.text?.trim() || '';
      const jsonText = responseText.replace(/^```(?:json)?\s*|\s*```$/g, '');
      const parsed: unknown = JSON.parse(jsonText);
      const rawSegments = parsed && typeof parsed === 'object'
        ? (parsed as { segments?: unknown }).segments
        : null;
      if (!Array.isArray(rawSegments)) {
        res.status(502).json({ error: 'Gemini không trả về danh sách lượt thoại hợp lệ.' });
        return;
      }

      const segments = rawSegments.filter((item): item is { speaker: string; text: string } => {
        if (!item || typeof item !== 'object') return false;
        const segment = item as { speaker?: unknown; text?: unknown };
        return (
          ['Narrator', 'Character 1', 'Character 2'].includes(String(segment.speaker)) &&
          typeof segment.text === 'string' &&
          Boolean(segment.text.trim())
        );
      });
      const normalizedSource = text.replace(/\s+/g, '');
      const normalizedSegments = segments.map((segment) => segment.text.replace(/\s+/g, '')).join('');
      if (segments.length === 0 || normalizedSource !== normalizedSegments) {
        res.status(422).json({
          error: 'Không thể giữ nguyên văn bản khi phân vai. Hãy thử chế độ một giọng.',
        });
        return;
      }

      res.json({ segments });
    } catch (error: unknown) {
      if (upstreamController.signal.aborted) return;
      const kind = classifyGeminiError(error);
      const status =
        kind === 'AUTH'
          ? 401
          : kind === 'RPM' || kind === 'TPM' || kind === 'RPD'
            ? 429
            : kind === 'NON_RETRYABLE'
              ? 400
              : 502;
      const copyrightRecitation = status === 400 && isServerCopyrightRecitationError(error);
      const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs;
      if (status === 429 && retryAfterMs) {
        res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1_000)));
      }
      res.status(status).json({
        error: error instanceof Error ? error.message : 'Không thể phân tích lượt thoại.',
        failureKind: kind,
        ...(copyrightRecitation ? { copyrightRecitation: true } : {}),
        ...(retryAfterMs ? { retryAfterMs } : {}),
      });
    } finally {
      res.off('close', abortWhenClientDisconnects);
    }
  });

  type ValidatedTtsRequest = {
    model: string;
    content: unknown[];
    speechConfig: unknown;
    apiKey: string;
  };

  function validateAndExtractTtsRequest(req: Request, res: Response): ValidatedTtsRequest | null {
    const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const content = req.body?.content;
    const speechConfig = req.body?.speechConfig;
    if (!ALLOWED_TTS_MODELS.has(model) || !Array.isArray(content) || content.length === 0) {
      res.status(400).json({ error: 'Model hoặc nội dung Gemini TTS không hợp lệ.' });
      return null;
    }

    const totalCharacters = content.reduce((total: number, item: unknown) => {
      if (!item || typeof item !== 'object') return total;
      const text = (item as { text?: unknown }).text;
      return total + (typeof text === 'string' ? text.length : 0);
    }, 0);
    const validContent = content.length <= 160 &&
      totalCharacters <= 8000 &&
      content.every((item: unknown) => {
        if (!item || typeof item !== 'object') return false;
        const segment = item as { type?: unknown; text?: unknown; annotations?: unknown };
        if (segment.type !== 'text' || typeof segment.text !== 'string' || segment.text.length > 8000) {
          return false;
        }
        if (!Array.isArray(segment.annotations) || segment.annotations.length !== 1) return false;
        const annotation = segment.annotations[0] as {
          type?: unknown;
          style?: unknown;
          speaker?: unknown;
        };
        return annotation.type === 'speech_metadata' &&
          typeof annotation.style === 'string' &&
          annotation.style.length <= 500 &&
          (annotation.speaker === undefined ||
            ['Narrator', 'Character 1', 'Character 2'].includes(String(annotation.speaker)));
      });
    const validSpeechConfig = Array.isArray(speechConfig)
      ? speechConfig.length === 1 &&
        typeof speechConfig[0]?.voice === 'string' &&
        ALLOWED_TTS_VOICES.has(speechConfig[0].voice)
      : Boolean(
          speechConfig &&
          typeof speechConfig === 'object' &&
          Array.isArray(speechConfig.speakers) &&
          speechConfig.speakers.length > 0 &&
          speechConfig.speakers.length <= 3 &&
          speechConfig.speakers.every((speaker: unknown) =>
            Boolean(
              speaker &&
              typeof speaker === 'object' &&
              ['Narrator', 'Character 1', 'Character 2'].includes(
                String((speaker as { speaker?: unknown }).speaker),
              ) &&
              ALLOWED_TTS_VOICES.has(String((speaker as { voice?: unknown }).voice)),
            ),
          ),
        );
    if (!validContent || !validSpeechConfig) {
      res.status(400).json({ error: 'Cấu hình giọng đọc Gemini TTS không hợp lệ.' });
      return null;
    }

    const apiKey = resolveRequestApiKey(req, req.body?.keySlotIndex);
    if (!apiKey) {
      res.status(503).json({ error: 'Chưa có Gemini API Key trong Cài đặt.' });
      return null;
    }

    return { model, content, speechConfig, apiKey };
  }

  function buildUpstreamTtsHttpError(status: number, responseData: unknown, headers: Headers): Error & {
    status: number;
    failureKind: FailureKind;
    retryAfterMs: number;
    response: unknown;
  } {
    const apiError = responseData && typeof responseData === 'object'
      ? (responseData as { error?: { message?: string } }).error
      : undefined;
    const errorMessage = apiError?.message || `Gemini TTS trả về HTTP ${status}.`;
    const failureKind = classifyGeminiError({
      message: errorMessage,
      status,
      response: responseData,
    });
    const retryAfterHeader = headers.get('retry-after');
    const retryAfterMs = retryAfterHeader
      ? Number.isFinite(Number(retryAfterHeader))
        ? Number(retryAfterHeader) * 1_000
        : Math.max(0, Date.parse(retryAfterHeader) - Date.now())
      : extractRetryDelayMs(apiError?.message || '');
    const error = new Error(errorMessage) as Error & {
      status: number;
      failureKind: FailureKind;
      retryAfterMs: number;
      response: unknown;
    };
    error.status = status;
    error.failureKind = failureKind;
    error.retryAfterMs = retryAfterMs;
    error.response = responseData;
    return error;
  }

  app.post('/api/gemini/tts', async (req: Request, res: Response) => {
    const validated = validateAndExtractTtsRequest(req, res);
    if (!validated) return;
    const { model, content, speechConfig, apiKey } = validated;

    const upstreamController = new AbortController();
    const upstreamTimeout = setTimeout(() => upstreamController.abort(), 230_000);
    const abortWhenClientDisconnects = () => {
      if (!res.writableEnded) upstreamController.abort();
    };
    res.on('close', abortWhenClientDisconnects);
    try {
      const estimatedTokens = estimateServerInputTokens(content);
      const data = await serverGeminiCoordinator.executeOnKey({
        key: apiKey,
        model,
        estimatedTokens,
        signal: upstreamController.signal,
        requestId: 'server:tts',
        paceDispatches: false,
        execute: async () => {
          const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            signal: upstreamController.signal,
            body: JSON.stringify({
              model,
              input: [{ type: 'user_input', content }],
              response_format: { type: 'audio' },
              generation_config: { speech_config: speechConfig },
            }),
          });
          const responseData: unknown = await response.json().catch(() => ({}));
          if (!response.ok) {
            throw buildUpstreamTtsHttpError(response.status, responseData, response.headers);
          }
          return responseData;
        },
      });

      const responseData = data as {
        output_audio?: { data?: unknown; mime_type?: unknown };
        outputs?: Array<{ type?: string; data?: unknown; mime_type?: unknown }>;
        steps?: Array<{ content?: Array<{ type?: string; data?: unknown; mime_type?: unknown }> }>;
      };
      const outputAudio = responseData.outputs
        ?.find((item) => item?.type === 'audio' && typeof item.data === 'string');
      const stepAudio = responseData.steps
        ?.flatMap((step) => step.content || [])
        .find((item) => item.type === 'audio' && typeof item.data === 'string');
      const audioData = typeof responseData.output_audio?.data === 'string'
        ? responseData.output_audio.data
        : typeof outputAudio?.data === 'string'
          ? outputAudio.data
          : typeof stepAudio?.data === 'string'
            ? stepAudio.data
            : '';
      const audioMimeType = typeof responseData.output_audio?.mime_type === 'string'
        ? responseData.output_audio.mime_type
        : typeof outputAudio?.mime_type === 'string'
          ? outputAudio.mime_type
          : typeof stepAudio?.mime_type === 'string'
            ? stepAudio.mime_type
            : 'audio/wav';
      if (!audioData) {
        res.status(502).json({ error: 'Gemini không trả về dữ liệu âm thanh.' });
        return;
      }
      res.json({ audioData, audioMimeType });
    } catch (error: unknown) {
      if (upstreamController.signal.aborted) return;
      const kind = classifyGeminiError(error);
      const status =
        kind === 'AUTH'
          ? 401
          : kind === 'RPM' || kind === 'TPM' || kind === 'RPD'
            ? 429
            : kind === 'NON_RETRYABLE'
              ? 400
              : 502;
      const copyrightRecitation = status === 400 && isServerCopyrightRecitationError(error);
      if (status === 429 && (kind === 'RPM' || kind === 'TPM')) {
        const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs ||
          extractRetryDelayMs(error instanceof Error ? error.message : '');
        res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
      }
      res.status(status).json({
        error: error instanceof Error ? error.message : 'Không thể tạo giọng đọc Gemini TTS.',
        failureKind: kind,
        ...(copyrightRecitation ? { copyrightRecitation: true } : {}),
      });
    } finally {
      clearTimeout(upstreamTimeout);
      res.off('close', abortWhenClientDisconnects);
    }
  });

  app.post('/api/gemini/tts/stream', async (req: Request, res: Response) => {
    const validated = validateAndExtractTtsRequest(req, res);
    if (!validated) return;
    const { model, content, speechConfig, apiKey } = validated;

    const upstreamController = new AbortController();
    const upstreamTimeout = setTimeout(() => upstreamController.abort(), 230_000);
    const abortWhenClientDisconnects = () => {
      if (!res.writableEnded) upstreamController.abort();
    };
    res.on('close', abortWhenClientDisconnects);
    let sseHeadersSent = false;
    try {
      const estimatedTokens = estimateServerInputTokens(content);
      await serverGeminiCoordinator.executeOnKey({
        key: apiKey,
        model,
        estimatedTokens,
        signal: upstreamController.signal,
        requestId: 'server:tts:stream',
        paceDispatches: false,
        execute: async () => {
          const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
              'x-goog-api-key': apiKey,
            },
            signal: upstreamController.signal,
            body: JSON.stringify({
              model,
              input: [{ type: 'user_input', content }],
              response_format: { type: 'audio' },
              generation_config: { speech_config: speechConfig },
              stream: true,
              store: false,
            }),
          });
          if (!response.ok || !response.body) {
            const responseData: unknown = await response.json().catch(() => ({}));
            throw buildUpstreamTtsHttpError(response.status, responseData, response.headers);
          }

          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Connection', 'keep-alive');
          res.flushHeaders?.();
          sseHeadersSent = true;

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          try {
            while (!upstreamController.signal.aborted && !res.writableEnded) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.length > 0) {
                const textChunk = decoder.decode(value, { stream: true });
                if (textChunk) {
                  res.write(textChunk);
                }
              }
            }
            const tail = decoder.decode();
            if (tail && !res.writableEnded) {
              res.write(tail);
            }
          } finally {
            reader.releaseLock();
          }
          if (!upstreamController.signal.aborted && !res.writableEnded) {
            res.end();
          }
          return undefined;
        },
      });
    } catch (error: unknown) {
      if (upstreamController.signal.aborted) return;
      const kind = classifyGeminiError(error);
      const status =
        kind === 'AUTH'
          ? 401
          : kind === 'RPM' || kind === 'TPM' || kind === 'RPD'
            ? 429
            : kind === 'NON_RETRYABLE'
              ? 400
              : 502;
      const copyrightRecitation = status === 400 && isServerCopyrightRecitationError(error);
      if (!sseHeadersSent && !res.headersSent) {
        if (status === 429 && (kind === 'RPM' || kind === 'TPM')) {
          const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs ||
            extractRetryDelayMs(error instanceof Error ? error.message : '');
          res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
        }
        res.status(status).json({
          error: error instanceof Error ? error.message : 'Không thể phát luồng giọng đọc Gemini TTS.',
          failureKind: kind,
          ...(copyrightRecitation ? { copyrightRecitation: true } : {}),
        });
      } else if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            event_type: 'error',
            status,
            error: {
              code: status,
              message: error instanceof Error ? error.message : 'Lỗi luồng Gemini TTS.',
              failureKind: kind,
              ...(copyrightRecitation ? { copyrightRecitation: true } : {}),
            },
          })}\n\n`,
        );
        res.end();
      }
    } finally {
      clearTimeout(upstreamTimeout);
      res.off('close', abortWhenClientDisconnects);
    }
  });

  // 2c. Edge TTS WebSocket Proxy (48 kbps MP3 mono 24 kHz, Sec-MS-GEC v2)
  interface EdgeTurnPayload {
    ssml: string;
    pauseAfterMs?: number;
  }

  class EdgeHttpError extends Error {
    readonly statusCode: number;
    readonly dateHeader: string | string[] | undefined;

    constructor(statusCode: number, dateHeader: string | string[] | undefined) {
      super(`Edge TTS HTTP ${statusCode}`);
      this.name = 'EdgeHttpError';
      this.statusCode = statusCode;
      this.dateHeader = dateHeader;
    }
  }

  const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('CLIENT_ABORTED'));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('CLIENT_ABORTED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const normalizeEdgeTurns = (rawTurns: unknown): EdgeTurnPayload[] => {
    if (!Array.isArray(rawTurns)) return [];
    return rawTurns
      .filter((item): item is { ssml?: unknown; pauseAfterMs?: unknown } => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        ssml: typeof item.ssml === 'string' ? item.ssml.trim() : '',
        pauseAfterMs:
          typeof item.pauseAfterMs === 'number' && Number.isFinite(item.pauseAfterMs)
            ? Math.max(0, Math.min(2000, Math.round(item.pauseAfterMs)))
            : EDGE_TTS_INTER_TURN_PAUSE_MS,
      }))
      .filter((item) => item.ssml.length > 0 && item.ssml.length <= 80_000);
  };

  const synthesizeSingleEdgeWsSsml = (params: {
    ssml: string;
    signal: AbortSignal;
    onChunk?: (chunk: Uint8Array) => void;
    timeoutMs?: number;
  }): Promise<Uint8Array> => {
    return new Promise((resolve, reject) => {
      if (params.signal.aborted) {
        reject(new Error('CLIENT_ABORTED'));
        return;
      }

      const connectionId = crypto.randomUUID().replace(/-/g, '');
      const requestId = crypto.randomUUID().replace(/-/g, '');
      const secMsGec = generateEdgeSecMsGecV2();
      const wsUrl =
        `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
        `?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}` +
        `&ConnectionId=${connectionId}` +
        `&Sec-MS-GEC=${secMsGec}` +
        `&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}`;

      const ws = new WebSocket(wsUrl, {
        headers: {
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          Origin: EDGE_WSS_ORIGIN,
          'User-Agent': EDGE_USER_AGENT,
          'Accept-Language': EDGE_ACCEPT_LANGUAGE,
          'Accept-Encoding': EDGE_ACCEPT_ENCODING,
          Cookie: `muid=${crypto.randomBytes(16).toString('hex').toUpperCase()};`,
        },
        handshakeTimeout: 15_000,
      });

      const chunks: Buffer[] = [];
      let settled = false;
      let turnEnded = false;

      const cleanup = () => {
        clearTimeout(timeoutHandle);
        params.signal.removeEventListener('abort', onAbort);
      };

      const finishSuccess = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000);
          }
        } catch {
          // Ignore close error
        }
        resolve(new Uint8Array(Buffer.concat(chunks)));
      };

      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.terminate();
        } catch {
          // Ignore terminate error
        }
        reject(err);
      };

      const onAbort = () => finishError(new Error('CLIENT_ABORTED'));
      params.signal.addEventListener('abort', onAbort, { once: true });

      const timeoutHandle = setTimeout(() => {
        finishError(new Error('Edge TTS WebSocket timeout'));
      }, params.timeoutMs ?? 90_000);

      ws.on('unexpected-response', (_req, incoming) => {
        const statusCode = incoming.statusCode || 502;
        finishError(new EdgeHttpError(statusCode, incoming.headers?.date));
      });

      ws.on('open', () => {
        if (settled || params.signal.aborted) return;
        const timestamp = formatEdgeRequestTimestamp();
        const configFrame =
          `X-Timestamp:${timestamp}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: {
                    sentenceBoundaryEnabled: 'false',
                    wordBoundaryEnabled: 'false',
                  },
                  outputFormat: EDGE_TTS_OUTPUT_FORMAT,
                },
              },
            },
          }) +
          `\r\n`;
        const ssmlFrame =
          `X-RequestId:${requestId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${timestamp}\r\n` +
          `Path:ssml\r\n\r\n` +
          params.ssml;
        ws.send(configFrame);
        ws.send(ssmlFrame);
      });

      ws.on('message', (rawData: WebSocket.RawData, isBinary: boolean) => {
        if (settled) return;
        if (!isBinary) {
          const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
          if (text.includes('Path:turn.end')) {
            turnEnded = true;
            finishSuccess();
          }
          return;
        }
        const buf = Buffer.isBuffer(rawData)
          ? rawData
          : Array.isArray(rawData)
            ? Buffer.concat(rawData)
            : Buffer.from(rawData);
        if (buf.length < 2) return;
        const headerLen = buf.readUInt16BE(0);
        if (2 + headerLen > buf.length) return;
        const header = buf.subarray(2, 2 + headerLen).toString('utf8');
        if (!header.includes('Path:audio')) return;
        const payload = buf.subarray(2 + headerLen);
        if (payload.length > 0) {
          chunks.push(payload);
          params.onChunk?.(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
        }
      });

      ws.on('error', (err) => {
        finishError(err instanceof Error ? err : new Error(String(err)));
      });

      ws.on('close', (code, reasonBuf) => {
        if (settled) return;
        if (turnEnded || (code === 1000 && chunks.length > 0)) {
          finishSuccess();
          return;
        }
        const reason = reasonBuf ? reasonBuf.toString('utf8').trim() : '';
        finishError(
          new Error(
            `Edge TTS WebSocket closed (${code}${reason ? `: ${reason}` : ''}) before turn.end`,
          ),
        );
      });
    });
  };

  const synthesizeEdgeWithRetryAndTurns = async (params: {
    ssml: string;
    turns: EdgeTurnPayload[];
    signal: AbortSignal;
    onChunk?: (chunk: Uint8Array) => void;
  }): Promise<Uint8Array> => {
    const attemptSingle = async (ssmlText: string, forwardLive: boolean): Promise<Uint8Array> => {
      let lastErr: unknown;
      let drmRetried = false;
      let transientAttempts = 0;
      const maxTransientAttempts = 3;

      while (transientAttempts < maxTransientAttempts) {
        if (params.signal.aborted) throw new Error('CLIENT_ABORTED');
        let attemptEmitted = 0;
        try {
          const bytes = await synthesizeSingleEdgeWsSsml({
            ssml: ssmlText,
            signal: params.signal,
            onChunk: forwardLive
              ? (chunk) => {
                  attemptEmitted += 1;
                  params.onChunk?.(chunk);
                }
              : undefined,
          });
          if (bytes.byteLength === 0) {
            throw new Error('Edge TTS returned empty audio');
          }
          return bytes;
        } catch (err) {
          lastErr = err;
          if (params.signal.aborted || attemptEmitted > 0) {
            throw err;
          }
          if (err instanceof EdgeHttpError && err.statusCode === 403) {
            if (!drmRetried && adjustEdgeClockSkewFromDateHeader(err.dateHeader)) {
              drmRetried = true;
              continue;
            }
            throw err;
          }
          if (err instanceof Error && err.message.includes('closed (1007')) {
            throw err;
          }
          transientAttempts += 1;
          if (transientAttempts < maxTransientAttempts) {
            const backoffMs = transientAttempts === 1 ? 350 : 800;
            await sleepAbortable(backoffMs, params.signal);
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'Edge TTS failed'));
    };

    if (params.turns.length <= 1) {
      const targetSsml = params.turns.length === 1 ? params.turns[0].ssml : params.ssml;
      return attemptSingle(targetSsml, true);
    }

    // Edge ReadAloud rejects multi-<voice> SSML; synthesize each single-voice turn sequentially.
    const turnBuffers: Uint8Array[] = [];
    for (let i = 0; i < params.turns.length; i += 1) {
      const turn = params.turns[i];
      const rawTurnBytes = await attemptSingle(turn.ssml, false);
      const stripped = i === 0 ? rawTurnBytes : stripMp3Tags(rawTurnBytes);
      if (stripped.byteLength > 0) {
        turnBuffers.push(stripped);
        params.onChunk?.(stripped);
      }
      if (i < params.turns.length - 1 && (turn.pauseAfterMs ?? 0) > 0) {
        const pauseFrames = createSilentMpeg24k48kFrames(turn.pauseAfterMs || EDGE_TTS_INTER_TURN_PAUSE_MS);
        if (pauseFrames.byteLength > 0) {
          turnBuffers.push(pauseFrames);
          params.onChunk?.(pauseFrames);
        }
      }
    }
    const merged = concatenateMp3BuffersWithoutTags(turnBuffers, 0);
    if (merged.byteLength === 0) {
      throw new Error('Edge TTS returned empty audio');
    }
    return merged;
  };

  app.post('/api/tts/edge', async (req: Request, res: Response) => {
    const rawSsml = typeof req.body?.ssml === 'string' ? req.body.ssml.trim() : '';
    const turns = normalizeEdgeTurns(req.body?.turns);
    if (!rawSsml || rawSsml.length > 100_000) {
      res.status(400).json({ error: 'Thiếu hoặc sai định dạng SSML cho Edge TTS.' });
      return;
    }

    const upstreamController = new AbortController();
    const timeout = setTimeout(() => upstreamController.abort(), 95_000);
    const onClose = () => {
      if (!res.writableEnded) upstreamController.abort();
    };
    res.on('close', onClose);

    try {
      const mp3Bytes = await synthesizeEdgeWithRetryAndTurns({
        ssml: rawSsml,
        turns,
        signal: upstreamController.signal,
      });
      const durationMs = readMp3DurationMs(mp3Bytes, 48);
      if (req.body?.responseFormat === 'binary') {
        res.setHeader('Content-Type', EDGE_TTS_MIME_TYPE);
        res.setHeader('X-Audio-Duration-Ms', String(durationMs));
        res.send(Buffer.from(mp3Bytes.buffer, mp3Bytes.byteOffset, mp3Bytes.byteLength));
        return;
      }
      res.json({
        audioData: Buffer.from(mp3Bytes.buffer, mp3Bytes.byteOffset, mp3Bytes.byteLength).toString('base64'),
        audioMimeType: EDGE_TTS_MIME_TYPE,
        durationMs,
      });
    } catch (err: unknown) {
      if (upstreamController.signal.aborted) return;
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Không thể tạo giọng đọc Edge TTS.',
        failureKind: 'TRANSIENT',
      });
    } finally {
      clearTimeout(timeout);
      res.off('close', onClose);
    }
  });

  app.post('/api/tts/edge/stream', async (req: Request, res: Response) => {
    const rawSsml = typeof req.body?.ssml === 'string' ? req.body.ssml.trim() : '';
    const turns = normalizeEdgeTurns(req.body?.turns);
    if (!rawSsml || rawSsml.length > 100_000) {
      res.status(400).json({ error: 'Thiếu hoặc sai định dạng SSML cho Edge TTS streaming.' });
      return;
    }

    const acceptHeader = typeof req.headers.accept === 'string' ? req.headers.accept.toLowerCase() : '';
    const wantsBinary =
      req.body?.responseFormat === 'binary' ||
      (acceptHeader.includes('audio/mpeg') && !acceptHeader.startsWith('text/event-stream'));

    const upstreamController = new AbortController();
    const timeout = setTimeout(() => upstreamController.abort(), 95_000);
    const onClose = () => {
      if (!res.writableEnded) upstreamController.abort();
    };
    res.on('close', onClose);

    if (wantsBinary) {
      let headersSent = false;
      try {
        await synthesizeEdgeWithRetryAndTurns({
          ssml: rawSsml,
          turns,
          signal: upstreamController.signal,
          onChunk: (chunk) => {
            if (upstreamController.signal.aborted || res.writableEnded || chunk.byteLength === 0) return;
            if (!headersSent) {
              headersSent = true;
              res.setHeader('Content-Type', EDGE_TTS_MIME_TYPE);
              res.setHeader('Cache-Control', 'no-cache, no-transform');
              res.setHeader('Connection', 'keep-alive');
              res.setHeader('X-Accel-Buffering', 'no');
              res.flushHeaders?.();
            }
            res.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          },
        });
        if (!upstreamController.signal.aborted && !res.writableEnded) {
          if (!headersSent) {
            res.status(502).json({
              error: 'Edge TTS không trả về dữ liệu âm thanh.',
              failureKind: 'TRANSIENT',
            });
          } else {
            res.end();
          }
        }
      } catch (err: unknown) {
        if (upstreamController.signal.aborted) return;
        if (!headersSent && !res.writableEnded) {
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Lỗi luồng Edge TTS.',
            failureKind: 'TRANSIENT',
          });
        } else if (!res.writableEnded) {
          res.destroy(err instanceof Error ? err : undefined);
        }
      } finally {
        clearTimeout(timeout);
        res.off('close', onClose);
      }
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    try {
      const mp3Bytes = await synthesizeEdgeWithRetryAndTurns({
        ssml: rawSsml,
        turns,
        signal: upstreamController.signal,
        onChunk: (chunk) => {
          if (upstreamController.signal.aborted || res.writableEnded || chunk.byteLength === 0) return;
          const b64 = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('base64');
          res.write(
            `data: ${JSON.stringify({
              type: 'audio',
              mimeType: EDGE_TTS_MIME_TYPE,
              data: b64,
            })}\n\n`,
          );
        },
      });
      if (!upstreamController.signal.aborted && !res.writableEnded) {
        const durationMs = readMp3DurationMs(mp3Bytes, 48);
        res.write(`data: ${JSON.stringify({ done: true, durationMs })}\n\n`);
        res.end();
      }
    } catch (err: unknown) {
      if (upstreamController.signal.aborted) return;
      if (!res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            event_type: 'error',
            status: 502,
            error: {
              code: 502,
              message: err instanceof Error ? err.message : 'Lỗi luồng Edge TTS.',
              failureKind: 'TRANSIENT',
            },
          })}\n\n`,
        );
        res.end();
      }
    } finally {
      clearTimeout(timeout);
      res.off('close', onClose);
    }
  });

  // 3. Proxy chuẩn cho tất cả tác vụ Gemini generateContent (OCR gáy sách, Chuẩn hóa, Tra cứu, Dịch EPUB)
  app.post('/api/gemini/generate', async (req: Request, res: Response) => {
    const { model, contents, config, keySlotIndex } = req.body || {};
    const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : 'gemini-3.5-flash-lite';

    if (!ALLOWED_MODELS.has(requestedModel)) {
      res.status(400).json({
        error: `Model "${requestedModel}" không được hỗ trợ.`,
        failureKind: 'NON_RETRYABLE',
      });
      return;
    }

    if (!contents) {
      res.status(400).json({
        error: 'Thiếu nội dung đầu vào (contents).',
        failureKind: 'NON_RETRYABLE',
      });
      return;
    }

    const apiKey = resolveRequestApiKey(req, keySlotIndex);
    if (!apiKey) {
      res.status(503).json({
        error: 'Máy chủ chưa cấu hình GEMINI_API_KEY và chưa có Key trong Cài đặt.',
        failureKind: 'AUTH',
      });
      return;
    }

    const upstreamController = new AbortController();
    const abortWhenClientDisconnects = () => {
      if (!res.writableEnded) {
        upstreamController.abort();
      }
    };
    res.on('close', abortWhenClientDisconnects);

    try {
      const estimatedTokens = estimateServerInputTokens(contents, config);
      const response = await serverGeminiCoordinator.executeOnKey({
        key: apiKey,
        model: requestedModel,
        estimatedTokens,
        signal: upstreamController.signal,
        requestId: 'server:generate',
        paceDispatches: false,
        execute: async () => {
          const ai = createServerGeminiClient(apiKey);
          const safeConfig = sanitizeModelConfig(config);
          const request = ai.models.generateContent({
            model: requestedModel,
            contents,
            ...(safeConfig ? { config: safeConfig } : {}),
          });
          return awaitServerRequestWithAbort(request, upstreamController.signal);
        },
      });

      const formatBlockedMessage = (reason: string, isPromptBlock = false): string => {
        const upper = String(reason || '').toUpperCase();
        if (upper === 'RECITATION') {
          return 'Google AI từ chối vì nội dung trùng khớp tài liệu bản quyền/trích dẫn (RECITATION).';
        }
        if (upper === 'SAFETY' || upper === 'IMAGE_SAFETY') {
          return `Google AI chặn bởi bộ lọc an toàn nội dung (${upper}).`;
        }
        if (upper === 'PROHIBITED_CONTENT' || upper === 'BLOCKLIST' || upper === 'SPII') {
          return `Google AI chặn theo chính sách nội dung (${upper}).`;
        }
        return isPromptBlock
          ? `Nội dung bị chặn bởi bộ lọc an toàn Google AI (${upper || reason}).`
          : `Yêu cầu bị từ chối bởi Google AI (${upper || reason}).`;
      };

      const candidate = response?.candidates?.[0];
      const finishReason = candidate?.finishReason;
      if (finishReason && finishReason !== 'STOP' && finishReason !== 'MAX_TOKENS') {
        const isRecitation = String(finishReason).toUpperCase() === 'RECITATION';
        res.status(isRecitation ? 400 : 422).json({
          error: formatBlockedMessage(finishReason, false),
          failureKind: 'NON_RETRYABLE',
          contentBlockedReason: String(finishReason),
          ...(isRecitation ? { copyrightRecitation: true } : {}),
        });
        return;
      }

      const blockReason = response?.promptFeedback?.blockReason;
      if (blockReason) {
        const isRecitation = String(blockReason).toUpperCase() === 'RECITATION';
        res.status(isRecitation ? 400 : 422).json({
          error: formatBlockedMessage(blockReason, true),
          failureKind: 'NON_RETRYABLE',
          contentBlockedReason: String(blockReason),
          ...(isRecitation ? { copyrightRecitation: true } : {}),
        });
        return;
      }

      const rawChunks = candidate?.groundingMetadata?.groundingChunks;
      const groundingUrls: Array<{ uri: string; title?: string }> = Array.isArray(rawChunks)
        ? rawChunks
            .map((chunk: any) => ({
              uri: typeof chunk?.web?.uri === 'string' ? chunk.web.uri : '',
              title: typeof chunk?.web?.title === 'string' ? chunk.web.title : undefined,
            }))
            .filter((item: { uri: string }) => item.uri.startsWith('http'))
        : [];

      res.json({
        text: response?.text || '',
        finishReason: finishReason || 'STOP',
        ...(groundingUrls.length > 0 ? { groundingUrls } : {}),
      });
    } catch (err: unknown) {
      if (upstreamController.signal.aborted) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg === 'CLIENT_ABORTED') {
        if (!res.headersSent) {
          res.status(499).json({ error: 'Client closed request', failureKind: 'TRANSIENT' });
        }
        return;
      }

      const failureKind = classifyGeminiError(err);
      const retryAfterMs = (err as { retryAfterMs?: number }).retryAfterMs;

      const status =
        failureKind === 'AUTH'
          ? 401
          : failureKind === 'RPM' || failureKind === 'TPM' || failureKind === 'RPD'
          ? 429
          : failureKind === 'MODEL_NOT_FOUND'
          ? 404
          : failureKind === 'NON_RETRYABLE'
          ? 400
          : 502;
      res.status(status).json({
        error: errMsg,
        failureKind,
        ...(retryAfterMs ? { retryAfterMs } : {}),
      });
    } finally {
      res.off('close', abortWhenClientDisconnects);
    }
  });

  // 4. Proxy SSE Streaming cho generateContentStream
  app.post('/api/gemini/stream', async (req: Request, res: Response) => {
    const { model, contents, config, keySlotIndex } = req.body || {};
    const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : 'gemini-3.5-flash-lite';

    if (!ALLOWED_MODELS.has(requestedModel) || !contents) {
      res.status(400).json({
        error: 'Tham số model hoặc contents không hợp lệ.',
        failureKind: 'NON_RETRYABLE',
      });
      return;
    }

    const apiKey = resolveRequestApiKey(req, keySlotIndex);
    if (!apiKey) {
      res.status(503).json({
        error: 'Máy chủ chưa cấu hình GEMINI_API_KEY.',
        failureKind: 'AUTH',
      });
      return;
    }

    const upstreamController = new AbortController();
    const abortWhenClientDisconnects = () => {
      if (!res.writableEnded) {
        upstreamController.abort();
      }
    };
    res.on('close', abortWhenClientDisconnects);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    try {
      const estimatedTokens = estimateServerInputTokens(contents, config);
      await serverGeminiCoordinator.executeOnKey({
        key: apiKey,
        model: requestedModel,
        estimatedTokens,
        signal: upstreamController.signal,
        requestId: 'server:stream',
        paceDispatches: false,
        execute: async () => {
          const ai = createServerGeminiClient(apiKey);
          const safeConfig = sanitizeModelConfig(config);
          const streamRequest = ai.models.generateContentStream({
            model: requestedModel,
            contents,
            ...(safeConfig ? { config: safeConfig } : {}),
          });
          const stream = await awaitServerRequestWithAbort(streamRequest, upstreamController.signal);

          for await (const chunk of stream) {
            if (upstreamController.signal.aborted || res.writableEnded) break;
            if (chunk?.text) {
              res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
            }
          }
          return undefined;
        },
      });
      if (!upstreamController.signal.aborted && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        res.end();
      }
    } catch (err: unknown) {
      if (upstreamController.signal.aborted) return;
      const failureKind = classifyGeminiError(err);
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: errMsg, failureKind })}\n\n`);
        res.end();
      }
    } finally {
      res.off('close', abortWhenClientDisconnects);
    }
  });

  // 5. Proxy tìm bìa sách Goodreads (giải quyết CORS trên trình duyệt Web)
  app.get('/api/covers/goodreads', async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 200) {
      res.json([]);
      return;
    }
    try {
      const targetUrl = `https://www.goodreads.com/book/auto_complete?format=json&q=${encodeURIComponent(q)}`;
      const upstream = await fetch(targetUrl, {
        signal: AbortSignal.timeout(6000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; KhoSachApp/1.0)',
          Accept: 'application/json',
        },
      });
      if (!upstream.ok) {
        res.status(upstream.status).json([]);
        return;
      }
      const data = await upstream.json();
      res.json(Array.isArray(data) ? data : []);
    } catch {
      res.json([]);
    }
  });

  // 5b. Proxy tìm bìa sách tiếng Việt từ Tiki Nhà Sách (miễn phí, không cần AI)
  app.get('/api/covers/tiki', async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 200) {
      res.json([]);
      return;
    }
    try {
      const targetUrl = `https://tiki.vn/api/v2/products?limit=6&category=8322&q=${encodeURIComponent(q)}`;
      const upstream = await fetch(targetUrl, {
        signal: AbortSignal.timeout(3800),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      });
      if (!upstream.ok) {
        res.json([]);
        return;
      }
      const payload = await upstream.json() as { data?: Array<Record<string, unknown>> };
      const items = Array.isArray(payload?.data)
        ? payload.data.slice(0, 6).map((item) => ({
            name: typeof item.name === 'string' ? item.name : '',
            author_name: typeof item.author_name === 'string' ? item.author_name : '',
            thumbnail_url: typeof item.thumbnail_url === 'string' ? item.thumbnail_url : '',
            url_path: typeof item.url_path === 'string' ? item.url_path : '',
          }))
        : [];
      res.json(items);
    } catch {
      res.json([]);
    }
  });

  // 6. Proxy trích xuất og:image an toàn từ các trang sách uy tín khi dùng AI Search Grounding
  const ALLOWED_OG_HOSTS = new Set([
    'www.goodreads.com',
    'goodreads.com',
    'www.nxbtre.com.vn',
    'nxbtre.com.vn',
    'nhanam.vn',
    'www.nhanam.vn',
    'tiki.vn',
    'www.fahasa.com',
    'fahasa.com',
    'nxbkimdong.com.vn',
    'www.nxbkimdong.com.vn',
    'alphabooks.vn',
    'www.alphabooks.vn',
    'thaihabooks.com',
    'www.thaihabooks.com',
    'firstnews.com.vn',
    'www.firstnews.com.vn',
    '1980books.vn',
    'www.1980books.vn',
    'nxbhanoi.com.vn',
    'www.nxbhanoi.com.vn',
    'nxbtonghop.vn',
    'www.nxbtonghop.vn',
    'minhlongbook.vn',
    'www.minhlongbook.vn',
    'omega.vn',
    'www.omega.vn',
    'books.google.com',
    'books.google.com.vn',
    'openlibrary.org',
    'phuongnambook.com',
    'www.phuongnambook.com',
    'vinabook.com',
    'www.vinabook.com',
    'waka.vn',
    'vi.wikipedia.org',
  ]);

  const isAllowedOgUrl = (candidate: URL): boolean =>
    candidate.protocol === 'https:' && ALLOWED_OG_HOSTS.has(candidate.hostname.toLowerCase());

  const fetchAllowedOgResponse = async (initialUrl: URL): Promise<globalThis.Response | null> => {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= 5; hop++) {
      if (!isAllowedOgUrl(currentUrl)) return null;
      const response = await fetch(currentUrl.toString(), {
        signal: AbortSignal.timeout(5500),
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || hop === 5) return null;
        try {
          currentUrl = new URL(location, currentUrl);
        } catch {
          return null;
        }
        continue;
      }
      return response;
    }
    return null;
  };

  app.get('/api/covers/og', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl || rawUrl.length > 500) {
      res.json({ imageUrl: '' });
      return;
    }
    try {
      const parsed = new URL(rawUrl);
      if (!isAllowedOgUrl(parsed)) {
        res.json({ imageUrl: '' });
        return;
      }
      const upstream = await fetchAllowedOgResponse(parsed);
      if (!upstream || !upstream.ok) {
        res.json({ imageUrl: '' });
        return;
      }
      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
        res.json({ imageUrl: '' });
        return;
      }
      const html = (await upstream.text()).slice(0, 120_000);
      const ogMatch =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
        html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i);
      const imageUrl = ogMatch?.[1]?.trim() || '';
      if (imageUrl && /^https?:\/\//i.test(imageUrl)) {
        res.json({ imageUrl: imageUrl.replace(/^http:\/\//i, 'https://') });
      } else {
        res.json({ imageUrl: '' });
      }
    } catch {
      res.json({ imageUrl: '' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Kho Sách server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[Server] Failed to start:', err);
  process.exit(1);
});
