import crypto from 'crypto';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { GoogleGenAI } from '@google/genai';

const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
]);
const ALLOWED_TTS_MODELS = new Set([
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
]);
const ALLOWED_TTS_VOICES = new Set([
  'Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe',
  'Callirrhoe', 'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux',
  'Iapetus', 'Kore', 'Laomedeia', 'Leda', 'Orus', 'Pulcherrima', 'Puck',
  'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel',
  'Vindemiatrix', 'Zephyr', 'Zubenelgenubi',
]);

// Hạn mức an toàn phía cổng máy chủ (luôn thấp hơn trần 15 RPM của Google Free Tier để chừa vùng đệm độ trễ mạng)
const SERVER_SAFE_RPM_LIMIT = 14;
const SERVER_RPM_WINDOW_MS = 63_000;
const SERVER_MIN_INTERVAL_MS = 4_400; // ~13.6 RPM tối đa cho mỗi (Project/Key + Model)
const SERVER_DEFAULT_429_COOLDOWN_MS = 20_000;

interface ServerChannelState {
  timestamps: number[];
  nextAllowedAt: number;
  cooldownUntil: number;
  mutex: Promise<void>;
}

const serverChannelStates = new Map<string, ServerChannelState>();

function hashApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16);
}

function getOrCreateChannelState(keyFp: string, model: string): ServerChannelState {
  const mapKey = `${keyFp}::${model}`;
  let state = serverChannelStates.get(mapKey);
  if (!state) {
    state = {
      timestamps: [],
      nextAllowedAt: 0,
      cooldownUntil: 0,
      mutex: Promise.resolve(),
    };
    serverChannelStates.set(mapKey, state);
  }
  return state;
}

function extractRetryDelayMs(errText: string): number {
  const secMatch = errText.match(/retry(?:\s+in\s+|\s*delay["':\s]+)(\d+(?:\.\d+)?)\s*s/i);
  if (secMatch) {
    const parsed = Math.ceil(Number(secMatch[1]) * 1000);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(65_000, Math.max(SERVER_DEFAULT_429_COOLDOWN_MS, parsed + 1_500));
    }
  }
  return SERVER_DEFAULT_429_COOLDOWN_MS;
}

async function acquireServerRpmSlot(
  apiKey: string,
  model: string,
  isAborted?: () => boolean
): Promise<{ releaseTimestamp: (completionMs?: number) => void }> {
  const keyFp = hashApiKey(apiKey);
  const state = getOrCreateChannelState(keyFp, model);

  let releaseMutex!: () => void;
  const prevMutex = state.mutex;
  state.mutex = new Promise<void>((resolve) => {
    releaseMutex = resolve;
  });

  try {
    await Promise.race([
      prevMutex,
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
  } catch {}

  let slotIndex = -1;
  try {
    while (true) {
      if (isAborted?.()) {
        throw new Error('CLIENT_ABORTED');
      }

      const now = Date.now();
      state.timestamps = state.timestamps.filter((ts) => now - ts < SERVER_RPM_WINDOW_MS);

      const windowWaitUntil =
        state.timestamps.length >= SERVER_SAFE_RPM_LIMIT
          ? state.timestamps[0] + SERVER_RPM_WINDOW_MS
          : 0;

      const scheduledAt = Math.max(
        now,
        windowWaitUntil,
        state.nextAllowedAt,
        state.cooldownUntil
      );

      if (scheduledAt > now) {
        const waitMs = Math.min(scheduledAt - now, 5_000);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      state.timestamps.push(now);
      slotIndex = state.timestamps.length - 1;
      state.nextAllowedAt = now + SERVER_MIN_INTERVAL_MS;

      const activeTsRef = state.timestamps;
      const recordedAt = now;
      return {
        releaseTimestamp: (completionMs = Date.now()) => {
          // Cập nhật mốc kết thúc để cửa sổ 63s luôn tính an toàn sau thời điểm Google tiếp nhận
          const idx = activeTsRef.indexOf(recordedAt);
          if (idx !== -1 && completionMs > recordedAt) {
            activeTsRef[idx] = completionMs;
          } else if (slotIndex >= 0 && slotIndex < activeTsRef.length && completionMs > activeTsRef[slotIndex]) {
            activeTsRef[slotIndex] = completionMs;
          }
        },
      };
    }
  } finally {
    releaseMutex();
  }
}

function recordServerRpm429(apiKey: string, model: string, errText: string): { cooldownMs: number } {
  const keyFp = hashApiKey(apiKey);
  const now = Date.now();
  const cooldownMs = extractRetryDelayMs(errText);
  const state = getOrCreateChannelState(keyFp, model);

  state.timestamps = state.timestamps.filter((ts) => now - ts < SERVER_RPM_WINDOW_MS);
  state.cooldownUntil = Math.max(state.cooldownUntil, now + cooldownMs);
  state.nextAllowedAt = Math.max(state.nextAllowedAt, now + cooldownMs);

  return { cooldownMs };
}

function getServerGeminiKeys(): string[] {
  const raw = process.env.GEMINI_API_KEY || '';
  return Array.from(
    new Set(
      raw
        .split(/[,;\r\n]+/)
        .map((k) => k.trim())
        .filter(Boolean)
    )
  );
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

type FailureKind = 'RPD' | 'RPM' | 'AUTH' | 'MODEL_NOT_FOUND' | 'NON_RETRYABLE' | 'TRANSIENT' | 'OTHER';

function classifyGeminiError(err: unknown): FailureKind {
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
  if (/is not found for api version|not supported for generatecontent|models\/[^"'\s]+ is not found|\b404\b|not_found/.test(errMsg)) {
    return 'MODEL_NOT_FOUND';
  }
  if (/gemini_non_retryable|safety|recitation|blocked by|prompt was blocked|invalid_argument|\b400\b/.test(errMsg)) {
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
  app.use(express.json({ limit: '25mb' }));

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
      let releaseSlot: ((completionMs?: number) => void) | null = null;
      try {
        const slot = await acquireServerRpmSlot(apiKey, modelName);
        releaseSlot = slot.releaseTimestamp;
        const ai = createServerGeminiClient(apiKey);
        const response = await ai.models.generateContent({
          model: modelName,
          contents: 'Ping test. Reply with word OK.',
        });
        releaseSlot();
        if (response?.text) {
          res.json({
            success: true,
            message: 'Key hoạt động tốt (gemini-3.5-flash-lite).',
          });
          return;
        }
        lastErrMessage = 'Gemini trả về phản hồi rỗng.';
      } catch (err: unknown) {
        releaseSlot?.();
        lastFailureKind = classifyGeminiError(err);
        if (lastFailureKind === 'RPM') {
          recordServerRpm429(apiKey, modelName, getErrorText(err));
        }
        if (lastFailureKind === 'AUTH') {
          res.status(401).json({
            success: false,
            failureKind: 'AUTH',
            message: 'Key không hợp lệ hoặc bị từ chối quyền.',
          });
          return;
        }
        lastErrMessage =
          lastFailureKind === 'RPD' || lastFailureKind === 'RPM'
            ? 'Key hết hạn ngạch. Chờ hoặc thay key mới.'
            : err instanceof Error
            ? err.message
            : 'Key lỗi. Chờ hoặc thay key mới.';
      }
    }

    res
      .status(lastFailureKind === 'RPM' || lastFailureKind === 'RPD' ? 429 : 502)
      .json({
        success: false,
        failureKind: lastFailureKind,
        message: lastErrMessage,
      });
  });

  app.post('/api/gemini/tts/segment', async (req: Request, res: Response) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    if (!text || text.length > 3600 || !prompt || prompt.length > 10000) {
      res.status(400).json({ error: 'Đoạn văn bản đọc không hợp lệ.' });
      return;
    }

    const apiKey = resolveRequestApiKey(req, req.body?.keySlotIndex);
    if (!apiKey) {
      res.status(503).json({ error: 'Chưa có Gemini API Key trong Cài đặt.' });
      return;
    }

    let releaseSlot: ((completionMs?: number) => void) | null = null;
    try {
      const slot = await acquireServerRpmSlot(apiKey, 'gemini-3.5-flash-lite');
      releaseSlot = slot.releaseTimestamp;
      const ai = createServerGeminiClient(apiKey);
      const response = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
        config: { responseMimeType: 'application/json' },
      });
      releaseSlot();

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
      releaseSlot?.();
      const kind = classifyGeminiError(error);
      const status = kind === 'AUTH' ? 401 : kind === 'RPM' || kind === 'RPD' ? 429 : 502;
      res.status(status).json({
        error: error instanceof Error ? error.message : 'Không thể phân tích lượt thoại.',
        failureKind: kind,
      });
    }
  });

  app.post('/api/gemini/tts', async (req: Request, res: Response) => {
    const model = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const content = req.body?.content;
    const speechConfig = req.body?.speechConfig;
    if (!ALLOWED_TTS_MODELS.has(model) || !Array.isArray(content) || content.length === 0) {
      res.status(400).json({ error: 'Model hoặc nội dung Gemini TTS không hợp lệ.' });
      return;
    }

    const totalCharacters = content.reduce((total: number, item: unknown) => {
      if (!item || typeof item !== 'object') return total;
      const text = (item as { text?: unknown }).text;
      return total + (typeof text === 'string' ? text.length : 0);
    }, 0);
    const validContent = content.length <= 80 &&
      totalCharacters <= 3600 &&
      content.every((item: unknown) => {
      if (!item || typeof item !== 'object') return false;
      const segment = item as { type?: unknown; text?: unknown; annotations?: unknown };
      if (segment.type !== 'text' || typeof segment.text !== 'string' || segment.text.length > 3600) {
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
        annotation.style.length <= 240 &&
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
      return;
    }

    const apiKey = resolveRequestApiKey(req, req.body?.keySlotIndex);
    if (!apiKey) {
      res.status(503).json({ error: 'Chưa có Gemini API Key trong Cài đặt.' });
      return;
    }

    let releaseSlot: ((completionMs?: number) => void) | null = null;
    const upstreamController = new AbortController();
    const upstreamTimeout = setTimeout(() => upstreamController.abort(), 110_000);
    const abortWhenClientDisconnects = () => {
      if (!res.writableEnded) upstreamController.abort();
    };
    res.on('close', abortWhenClientDisconnects);
    try {
      const slot = await acquireServerRpmSlot(apiKey, model);
      releaseSlot = slot.releaseTimestamp;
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
      const data: unknown = await response.json().catch(() => ({}));
      releaseSlot();
      if (!response.ok) {
        const apiError = data && typeof data === 'object'
          ? (data as { error?: { message?: string } }).error
          : undefined;
        const errorMessage = apiError?.message || `Gemini TTS trả về HTTP ${response.status}.`;
        const failureKind = classifyGeminiError({
          message: errorMessage,
          status: response.status,
          response: data,
        });
        if (response.status === 429 && failureKind === 'RPM') {
          recordServerRpm429(apiKey, model, `${errorMessage} ${JSON.stringify(data || '')}`);
        }
        if (response.status === 429) {
          const upstreamRetryAfter = response.headers.get('retry-after');
          const retryAfterMs = upstreamRetryAfter
            ? Number.isFinite(Number(upstreamRetryAfter))
              ? Number(upstreamRetryAfter) * 1000
              : Math.max(0, Date.parse(upstreamRetryAfter) - Date.now())
            : extractRetryDelayMs(apiError?.message || '');
          if (retryAfterMs > 0) {
            res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
          }
        }
        res.status(response.status).json({
          error: errorMessage,
          failureKind,
        });
        return;
      }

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
      releaseSlot?.();
      const kind = classifyGeminiError(error);
      const status = kind === 'AUTH' ? 401 : kind === 'RPM' || kind === 'RPD' ? 429 : 502;
      if (status === 429 && kind === 'RPM') {
        const message = error instanceof Error ? error.message : '';
        res.setHeader('Retry-After', String(Math.ceil(extractRetryDelayMs(message) / 1000)));
      }
      res.status(status).json({
        error: error instanceof Error ? error.message : 'Không thể tạo giọng đọc Gemini TTS.',
        failureKind: kind,
      });
    } finally {
      clearTimeout(upstreamTimeout);
      res.off('close', abortWhenClientDisconnects);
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

    let clientDisconnected = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    });

    let releaseSlot: ((completionMs?: number) => void) | null = null;
    try {
      const slot = await acquireServerRpmSlot(apiKey, requestedModel, () => clientDisconnected);
      releaseSlot = slot.releaseTimestamp;

      const ai = createServerGeminiClient(apiKey);
      const safeConfig = sanitizeModelConfig(config);
      const response = await ai.models.generateContent({
        model: requestedModel,
        contents,
        ...(safeConfig ? { config: safeConfig } : {}),
      });
      releaseSlot();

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
        res.status(422).json({
          error: formatBlockedMessage(finishReason, false),
          failureKind: 'NON_RETRYABLE',
          contentBlockedReason: String(finishReason),
        });
        return;
      }

      const blockReason = response?.promptFeedback?.blockReason;
      if (blockReason) {
        res.status(422).json({
          error: formatBlockedMessage(blockReason, true),
          failureKind: 'NON_RETRYABLE',
          contentBlockedReason: String(blockReason),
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
      releaseSlot?.();
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg === 'CLIENT_ABORTED') {
        if (!res.headersSent) {
          res.status(499).json({ error: 'Client closed request', failureKind: 'TRANSIENT' });
        }
        return;
      }

      const failureKind = classifyGeminiError(err);
      let retryAfterMs: number | undefined;
      if (failureKind === 'RPM') {
        const rpmInfo = recordServerRpm429(apiKey, requestedModel, getErrorText(err));
        retryAfterMs = rpmInfo.cooldownMs;
      }

      const status =
        failureKind === 'AUTH'
          ? 401
          : failureKind === 'RPM' || failureKind === 'RPD'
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

    let clientDisconnected = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let releaseSlot: ((completionMs?: number) => void) | null = null;
    try {
      const slot = await acquireServerRpmSlot(apiKey, requestedModel, () => clientDisconnected);
      releaseSlot = slot.releaseTimestamp;

      const ai = createServerGeminiClient(apiKey);
      const safeConfig = sanitizeModelConfig(config);
      const stream = await ai.models.generateContentStream({
        model: requestedModel,
        contents,
        ...(safeConfig ? { config: safeConfig } : {}),
      });

      for await (const chunk of stream) {
        if (clientDisconnected || res.writableEnded) break;
        if (chunk?.text) {
          res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
        }
      }
      releaseSlot();
      if (!clientDisconnected && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        res.end();
      }
    } catch (err: unknown) {
      releaseSlot?.();
      const failureKind = classifyGeminiError(err);
      if (failureKind === 'RPM') {
        recordServerRpm429(apiKey, requestedModel, getErrorText(err));
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!clientDisconnected && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: errMsg, failureKind })}\n\n`);
        res.end();
      }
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

  app.get('/api/covers/og', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl || rawUrl.length > 500) {
      res.json({ imageUrl: '' });
      return;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || !ALLOWED_OG_HOSTS.has(parsed.hostname.toLowerCase())) {
        res.json({ imageUrl: '' });
        return;
      }
      const upstream = await fetch(parsed.toString(), {
        signal: AbortSignal.timeout(5500),
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
      });
      if (!upstream.ok) {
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
