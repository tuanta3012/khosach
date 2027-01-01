import { classifyTtsApiError } from './readerTtsCoordinator';
import { beginNetworkTransfer, endNetworkTransfer, recordNetworkActivity } from './networkService';
import { SpeechPcmLeveler } from './speechAudioLeveler';

export const PCM_STREAM_SAMPLE_RATE = 24_000;

export interface ParsedSsePayload {
  audioBase64?: string;
  done?: boolean;
  error?: {
    status: number;
    data: unknown;
  };
}

export function extractSseAudioBase64AndError(rawPayload: string): ParsedSsePayload {
  const trimmed = rawPayload.trim();
  if (!trimmed) return {};
  if (trimmed === '[DONE]') {
    return { done: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {};
  }

  if (!parsed || typeof parsed !== 'object') return {};
  const record = parsed as {
    event_type?: unknown;
    done?: unknown;
    status?: unknown;
    message?: unknown;
    error?: { code?: unknown; status?: unknown; message?: unknown } | string;
    delta?: {
      type?: unknown;
      data?: unknown;
      inline_data?: { data?: unknown };
      inlineData?: { data?: unknown };
    };
    audioData?: unknown;
    output_audio?: { data?: unknown };
    outputs?: Array<{ type?: unknown; data?: unknown }>;
    steps?: Array<{ content?: Array<{ type?: unknown; data?: unknown }> }>;
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: { data?: unknown };
          inline_data?: { data?: unknown };
        }>;
      };
    }>;
  };

  const eventType = typeof record.event_type === 'string' ? record.event_type : '';
  if (record.error || eventType === 'error') {
    const errorObj = record.error && typeof record.error === 'object' ? record.error : null;
    const rawCode =
      typeof record.status === 'number'
        ? record.status
        : errorObj && typeof errorObj.code === 'number'
          ? errorObj.code
          : 500;
    return {
      error: {
        status: rawCode > 0 ? rawCode : 500,
        data: parsed,
      },
    };
  }

  let audioBase64 = '';
  if (record.delta) {
    if (record.delta.type === 'audio' && typeof record.delta.data === 'string') {
      audioBase64 = record.delta.data;
    } else if (typeof record.delta.inline_data?.data === 'string') {
      audioBase64 = record.delta.inline_data.data;
    } else if (typeof record.delta.inlineData?.data === 'string') {
      audioBase64 = record.delta.inlineData.data;
    }
  }
  if (!audioBase64 && typeof record.audioData === 'string') {
    audioBase64 = record.audioData;
  }
  if (!audioBase64 && typeof record.output_audio?.data === 'string') {
    audioBase64 = record.output_audio.data;
  }
  if (!audioBase64 && Array.isArray(record.outputs)) {
    const outAudio = record.outputs.find((item) => item?.type === 'audio' && typeof item.data === 'string');
    if (typeof outAudio?.data === 'string') {
      audioBase64 = outAudio.data;
    }
  }
  if (!audioBase64 && Array.isArray(record.steps)) {
    const stepAudio = record.steps
      .flatMap((step) => step.content || [])
      .find((item) => item?.type === 'audio' && typeof item.data === 'string');
    if (typeof stepAudio?.data === 'string') {
      audioBase64 = stepAudio.data;
    }
  }
  if (!audioBase64 && Array.isArray(record.candidates)) {
    const parts = record.candidates[0]?.content?.parts || [];
    const inline = parts
      .map((part) => part.inlineData || part.inline_data)
      .find((item) => item && typeof item.data === 'string');
    if (typeof inline?.data === 'string') {
      audioBase64 = inline.data;
    }
  }

  const done =
    eventType === 'interaction.completed' ||
    record.done === true;

  return {
    ...(audioBase64 ? { audioBase64 } : {}),
    ...(done ? { done: true } : {}),
  };
}

function stripWavHeaderIfPresent(bytes: Uint8Array, checkWavHeader: boolean): Uint8Array {
  if (
    !checkWavHeader ||
    bytes.length <= 44 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x41 ||
    bytes[10] !== 0x56 ||
    bytes[11] !== 0x45
  ) {
    return bytes;
  }
  let offset = 12;
  let dataOffset = 44;
  while (offset + 8 <= bytes.length) {
    const isData =
      bytes[offset] === 0x64 &&
      bytes[offset + 1] === 0x61 &&
      bytes[offset + 2] === 0x74 &&
      bytes[offset + 3] === 0x61;
    const chunkSize =
      bytes[offset + 4] |
      (bytes[offset + 5] << 8) |
      (bytes[offset + 6] << 16) |
      ((bytes[offset + 7] << 24) >>> 0);
    if (isData) {
      dataOffset = offset + 8;
      break;
    }
    if (!Number.isFinite(chunkSize) || chunkSize < 0) break;
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  return dataOffset < bytes.length ? bytes.subarray(dataOffset) : bytes;
}

export function decodePcm16LeBase64ToFloat32(
  base64: string,
  options?: { stripWavHeader?: boolean },
): Float32Array {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return new Float32Array(0);
  const binary = atob(clean);
  const rawBytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    rawBytes[i] = binary.charCodeAt(i);
  }
  const pcmBytes = stripWavHeaderIfPresent(rawBytes, Boolean(options?.stripWavHeader));
  const sampleCount = Math.floor(pcmBytes.length / 2);
  const floatSamples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const rawSample = pcmBytes[i * 2] | (pcmBytes[i * 2 + 1] << 8);
    const signedSample = (rawSample << 16) >> 16;
    floatSamples[i] = signedSample / 32768;
  }
  return floatSamples;
}

export interface WebPcmStreamPlaybackCallbacks {
  startTimeSec?: number;
  startFraction?: number;
  onProgress?: (currentTimeSec: number, durationSec: number) => void;
  onEnded?: () => void;
  onError?: (error: Error) => void;
}

export interface WebPcmStreamHandle {
  waitForFirstAudio(): Promise<void>;
  waitForNetworkComplete(): Promise<void>;
  play(callbacks?: WebPcmStreamPlaybackCallbacks): Promise<void>;
  pause(): void;
  resume(): Promise<void>;
  seek(targetSec: number): void;
  abort(): void;
  getCurrentTimeSec(): number;
  getDurationSec(): number;
  isNetworkComplete?(): boolean;
  getStatus(): 'loading' | 'playing' | 'paused' | 'ended' | 'error';
}

export interface OpenWebPcmStreamOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
  sampleRate?: number;
}

function createWebStreamSessionCore(
  options: { signal?: AbortSignal; sampleRate?: number },
  startFeeder: (core: {
    sampleRate: number;
    signal: AbortSignal;
    isAborted: () => boolean;
    speechLeveler: SpeechPcmLeveler;
    pushFloatSamples: (samples: Float32Array, isDonePacket?: boolean) => void;
    markDone: () => void;
    markError: (error: unknown) => void;
    ensureDecodeAudioContext: () => AudioContext;
  }) => Promise<void>,
): WebPcmStreamHandle {
  const sampleRate = options.sampleRate || PCM_STREAM_SAMPLE_RATE;
  const internalAbortController = new AbortController();
  const forwardAbort = () => internalAbortController.abort();
  if (options.signal?.aborted) {
    internalAbortController.abort();
  } else {
    options.signal?.addEventListener('abort', forwardAbort, { once: true });
  }

  const pcmChunks: Float32Array[] = [];
  const chunkOffsets: number[] = [];
  let totalSamples = 0;
  let firstAudioReceived = false;
  let networkComplete = false;
  let streamError: Error | null = null;
  let status: 'loading' | 'playing' | 'paused' | 'ended' | 'error' = 'loading';
  let aborted = Boolean(options.signal?.aborted);

  let audioCtx: AudioContext | null = null;
  let outputGainNode: GainNode | null = null;
  const speechLeveler = new SpeechPcmLeveler({ sampleRate });
  const activeSources = new Set<AudioBufferSourceNode>();
  let scheduledThroughSample = 0;
  let nextScheduleTimeSec = 0;
  let playOriginSample = 0;
  let playOriginCtxTimeSec = 0;
  let pausedAtSample = 0;
  let pendingSeekSample: number | null = null;
  let progressTimer: number | null = null;
  let activeCallbacks: WebPcmStreamPlaybackCallbacks = {};
  let scheduleLoopScheduled = false;
  let endedDispatched = false;
  let tailCushionAppended = false;
  let settledFirstAudio = false;

  let resolveFirstAudio!: () => void;
  let rejectFirstAudio!: (error: unknown) => void;
  const firstAudioPromise = new Promise<void>((resolve, reject) => {
    resolveFirstAudio = resolve;
    rejectFirstAudio = reject;
  });
  void firstAudioPromise.catch(() => undefined);

  let resolveNetworkComplete!: () => void;
  let rejectNetworkComplete!: (error: unknown) => void;
  const networkCompletePromise = new Promise<void>((resolve, reject) => {
    resolveNetworkComplete = resolve;
    rejectNetworkComplete = reject;
  });
  void networkCompletePromise.catch(() => undefined);

  const listenersWaitingForSamples = new Set<() => void>();
  const notifySamplesUpdated = () => {
    for (const cb of Array.from(listenersWaitingForSamples)) {
      cb();
    }
  };

  const getBufferedDurationSec = () => totalSamples / sampleRate;

  const getLiveCurrentSample = (): number => {
    if (status === 'ended') return totalSamples;
    if (status === 'paused' || status === 'loading' || !audioCtx) {
      return Math.min(totalSamples, pausedAtSample);
    }
    const elapsedSamples = Math.max(0, Math.round((audioCtx.currentTime - playOriginCtxTimeSec) * sampleRate));
    return Math.min(totalSamples, playOriginSample + elapsedSamples);
  };

  const stopScheduledSources = () => {
    for (const src of Array.from(activeSources)) {
      activeSources.delete(src);
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Ignore already-stopped source
      }
      try {
        src.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  };

  const clearProgressTimer = () => {
    if (progressTimer !== null) {
      window.clearInterval(progressTimer);
      progressTimer = null;
    }
  };

  const closeAudioContext = () => {
    stopScheduledSources();
    clearProgressTimer();
    if (outputGainNode) {
      try {
        outputGainNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      outputGainNode = null;
    }
    const ctx = audioCtx;
    audioCtx = null;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined);
    }
  };

  const finishPlaybackIfComplete = () => {
    if (endedDispatched || aborted || status !== 'playing') return;
    if (
      networkComplete &&
      scheduledThroughSample >= totalSamples &&
      activeSources.size === 0
    ) {
      endedDispatched = true;
      status = 'ended';
      pausedAtSample = totalSamples;
      clearProgressTimer();
      const dur = getBufferedDurationSec();
      activeCallbacks.onProgress?.(dur, dur);
      closeAudioContext();
      activeCallbacks.onEnded?.();
    }
  };

  const findChunkAtSample = (sampleOffset: number): { chunkIndex: number; inChunkOffset: number } => {
    let low = 0;
    let high = pcmChunks.length - 1;
    let found = 0;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (chunkOffsets[mid] <= sampleOffset) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return {
      chunkIndex: found,
      inChunkOffset: Math.max(0, sampleOffset - chunkOffsets[found]),
    };
  };

  const scheduleAvailableAudio = () => {
    scheduleLoopScheduled = false;
    if (aborted || status !== 'playing' || !audioCtx) return;

    if (pendingSeekSample !== null) {
      if (pendingSeekSample < totalSamples || networkComplete) {
        const clampedSeek = Math.max(0, Math.min(totalSamples, pendingSeekSample));
        pendingSeekSample = null;
        stopScheduledSources();
        playOriginSample = clampedSeek;
        scheduledThroughSample = clampedSeek;
        playOriginCtxTimeSec = audioCtx.currentTime + 0.025;
        nextScheduleTimeSec = playOriginCtxTimeSec;
      } else {
        // Still downloading up to requested initial seek position
        return;
      }
    }

    if (streamError && scheduledThroughSample >= totalSamples) {
      status = 'error';
      closeAudioContext();
      activeCallbacks.onError?.(streamError);
      return;
    }

    while (scheduledThroughSample < totalSamples) {
      const { chunkIndex, inChunkOffset } = findChunkAtSample(scheduledThroughSample);
      const chunk = pcmChunks[chunkIndex];
      if (!chunk) break;
      const slice = inChunkOffset > 0 ? chunk.subarray(inChunkOffset) : chunk;
      scheduledThroughSample += slice.length;
      if (slice.length === 0) continue;

      const buffer = audioCtx.createBuffer(1, slice.length, sampleRate);
      buffer.copyToChannel(slice, 0);
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(outputGainNode ?? audioCtx.destination);
      const nowTime = audioCtx.currentTime;
      const startAt = Math.max(nowTime + 0.015, nextScheduleTimeSec);
      if (activeSources.size === 0 && startAt > nowTime + 0.03) {
        // Re-anchor origin if stream briefly under-ran between frames
        playOriginSample = scheduledThroughSample - slice.length;
        playOriginCtxTimeSec = startAt;
      }
      nextScheduleTimeSec = startAt + buffer.duration;
      activeSources.add(source);
      source.onended = () => {
        activeSources.delete(source);
        if (activeSources.size === 0 && status === 'playing') {
          if (scheduledThroughSample < totalSamples) {
            scheduleAvailableAudio();
          } else {
            finishPlaybackIfComplete();
          }
        }
      };
      source.start(startAt);
    }

    finishPlaybackIfComplete();
  };

  const triggerSchedule = () => {
    if (scheduleLoopScheduled || status !== 'playing') return;
    scheduleLoopScheduled = true;
    queueMicrotask(scheduleAvailableAudio);
  };

  const ensureAudioContext = (): AudioContext => {
    const AudioCtxCtor =
      typeof window !== 'undefined'
        ? window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (!AudioCtxCtor) {
      throw new Error('Trình duyệt không hỗ trợ Web Audio API.');
    }
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioCtxCtor({ sampleRate });
      outputGainNode = audioCtx.createGain();
      outputGainNode.gain.value = 0.9;
      outputGainNode.connect(audioCtx.destination);
    }
    return audioCtx;
  };

  const applyFadeIn = (samples: Float32Array) => {
    const fadeCount = Math.min(samples.length, Math.round(sampleRate * 0.008));
    for (let i = 0; i < fadeCount; i += 1) {
      samples[i] *= (i + 1) / Math.max(1, fadeCount);
    }
  };

  const appendSilentTailCushion = () => {
    if (tailCushionAppended || pcmChunks.length === 0) return;
    tailCushionAppended = true;
    let lastSample = 0;
    for (let idx = pcmChunks.length - 1; idx >= 0; idx -= 1) {
      const ch = pcmChunks[idx];
      if (ch.length > 0) {
        lastSample = ch[ch.length - 1];
        break;
      }
    }
    const declickSamples = Math.abs(lastSample) > 1e-4 ? Math.max(1, Math.round(sampleRate * 0.004)) : 0;
    const padSamples = Math.round(sampleRate * 0.14);
    const tailBuffer = new Float32Array(declickSamples + padSamples);
    for (let i = 0; i < declickSamples; i += 1) {
      tailBuffer[i] = lastSample * Math.max(0, 1 - (i + 1) / declickSamples);
    }
    chunkOffsets.push(totalSamples);
    pcmChunks.push(tailBuffer);
    totalSamples += tailBuffer.length;
  };

  const pushFloatSamples = (decoded: Float32Array, isDonePacket = false) => {
    if (decoded.length === 0 || aborted || internalAbortController.signal.aborted) return;
    const isInitialPacket = !firstAudioReceived;
    speechLeveler.processFloat32InPlace(decoded);
    if (isInitialPacket) {
      applyFadeIn(decoded);
    }
    chunkOffsets.push(totalSamples);
    pcmChunks.push(decoded);
    totalSamples += decoded.length;
    if (isInitialPacket) {
      firstAudioReceived = true;
      settledFirstAudio = true;
      resolveFirstAudio();
    }
    notifySamplesUpdated();
    if (!isDonePacket) {
      triggerSchedule();
    }
  };

  const markDone = () => {
    if (internalAbortController.signal.aborted || aborted) return;
    appendSilentTailCushion();
    networkComplete = true;
    resolveNetworkComplete();
    notifySamplesUpdated();
    triggerSchedule();
  };

  const markError = (error: unknown) => {
    if (aborted || internalAbortController.signal.aborted || (error as Error)?.name === 'AbortError') {
      const abortErr = new DOMException('Đã hủy yêu cầu đọc sách.', 'AbortError');
      if (!settledFirstAudio) {
        settledFirstAudio = true;
        rejectFirstAudio(abortErr);
      }
      rejectNetworkComplete(abortErr);
      return;
    }
    const errObj = error instanceof Error ? error : new Error(String(error || 'Lỗi luồng âm thanh.'));
    streamError = errObj;
    if (!settledFirstAudio) {
      settledFirstAudio = true;
      rejectFirstAudio(errObj);
    }
    rejectNetworkComplete(errObj);
    const currentPlaybackStatus: string = status;
    if (currentPlaybackStatus === 'playing' && scheduledThroughSample >= totalSamples) {
      status = 'error';
      closeAudioContext();
      activeCallbacks.onError?.(errObj);
    }
  };

  void startFeeder({
    sampleRate,
    signal: internalAbortController.signal,
    isAborted: () => aborted || internalAbortController.signal.aborted,
    speechLeveler,
    pushFloatSamples,
    markDone,
    markError,
    ensureDecodeAudioContext: ensureAudioContext,
  }).finally(() => {
    options.signal?.removeEventListener('abort', forwardAbort);
  });

  const startPlaybackLoop = async (callbacks?: WebPcmStreamPlaybackCallbacks) => {
    if (callbacks) {
      activeCallbacks = callbacks;
    }
    if (aborted) {
      throw new DOMException('Đã dừng đọc sách.', 'AbortError');
    }
    await firstAudioPromise;
    if (aborted) {
      throw new DOMException('Đã dừng đọc sách.', 'AbortError');
    }

    const ctx = ensureAudioContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    if (callbacks?.startTimeSec && callbacks.startTimeSec > 0.05) {
      const targetSample = Math.round(callbacks.startTimeSec * sampleRate);
      if (networkComplete) {
        pausedAtSample = Math.max(0, Math.min(totalSamples, targetSample));
        pendingSeekSample = null;
      } else if (targetSample <= totalSamples) {
        pausedAtSample = targetSample;
        pendingSeekSample = null;
      } else {
        pausedAtSample = 0;
        pendingSeekSample = targetSample;
      }
    } else if (callbacks?.startFraction && callbacks.startFraction > 0.03) {
      // Wait for complete duration only if fraction seek requested
      await networkCompletePromise.catch(() => undefined);
      pausedAtSample = Math.max(
        0,
        Math.min(totalSamples, Math.round(totalSamples * callbacks.startFraction)),
      );
      pendingSeekSample = null;
    }

    endedDispatched = false;
    status = 'playing';
    playOriginSample = pausedAtSample;
    scheduledThroughSample = pausedAtSample;
    playOriginCtxTimeSec = ctx.currentTime + 0.025;
    nextScheduleTimeSec = playOriginCtxTimeSec;

    const sampleWaiter = () => triggerSchedule();
    listenersWaitingForSamples.add(sampleWaiter);

    clearProgressTimer();
    progressTimer = window.setInterval(() => {
      if (status !== 'playing') return;
      const curSec = getLiveCurrentSample() / sampleRate;
      const durSec = Math.max(curSec, getBufferedDurationSec());
      activeCallbacks.onProgress?.(curSec, durSec);
    }, 250);

    scheduleAvailableAudio();
  };

  return {
    waitForFirstAudio: () => firstAudioPromise,
    waitForNetworkComplete: () => networkCompletePromise,
    play: (callbacks) => startPlaybackLoop(callbacks),
    pause: () => {
      if (status !== 'playing') return;
      pausedAtSample = getLiveCurrentSample();
      status = 'paused';
      stopScheduledSources();
      clearProgressTimer();
      if (audioCtx && audioCtx.state === 'running') {
        void audioCtx.suspend().catch(() => undefined);
      }
    },
    resume: async () => {
      if (status !== 'paused' || aborted) return;
      await startPlaybackLoop();
    },
    seek: (targetSec: number) => {
      const targetSample = Math.max(0, Math.round(targetSec * sampleRate));
      if (networkComplete) {
        const clamped = Math.min(totalSamples, targetSample);
        pausedAtSample = clamped;
        pendingSeekSample = null;
        if (status === 'playing' && audioCtx) {
          stopScheduledSources();
          playOriginSample = clamped;
          scheduledThroughSample = clamped;
          playOriginCtxTimeSec = audioCtx.currentTime + 0.025;
          nextScheduleTimeSec = playOriginCtxTimeSec;
          scheduleAvailableAudio();
        }
      } else if (targetSample <= totalSamples) {
        pausedAtSample = targetSample;
        pendingSeekSample = null;
        if (status === 'playing' && audioCtx) {
          stopScheduledSources();
          playOriginSample = targetSample;
          scheduledThroughSample = targetSample;
          playOriginCtxTimeSec = audioCtx.currentTime + 0.025;
          nextScheduleTimeSec = playOriginCtxTimeSec;
          scheduleAvailableAudio();
        }
      } else {
        pendingSeekSample = targetSample;
      }
    },
    abort: () => {
      if (aborted) return;
      aborted = true;
      status = 'paused';
      listenersWaitingForSamples.clear();
      options.signal?.removeEventListener('abort', forwardAbort);
      internalAbortController.abort();
      closeAudioContext();
      pcmChunks.length = 0;
      chunkOffsets.length = 0;
      totalSamples = 0;
    },
    getCurrentTimeSec: () => getLiveCurrentSample() / sampleRate,
    getDurationSec: () => getBufferedDurationSec(),
    isNetworkComplete: () => networkComplete,
    getStatus: () => status,
  };
}

export function openWebPcmStream(options: OpenWebPcmStreamOptions): WebPcmStreamHandle {
  return createWebStreamSessionCore(options, async (core) => {
    let sawFirstAudio = false;
    beginNetworkTransfer();
    recordNetworkActivity();
    try {
      const response = await fetch(options.url, {
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
          ...options.headers,
        },
        body: options.body,
        signal: core.signal,
      });
      if (response.status > 0) recordNetworkActivity();
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw classifyTtsApiError(
          response.status,
          data,
          Object.fromEntries(response.headers.entries()),
        );
      }
      if (!response.body) {
        throw new Error('Máy chủ không hỗ trợ đọc luồng âm thanh.');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      let currentEventData: string[] = [];

      const handlePayload = (payloadText: string): boolean => {
        const parsed = extractSseAudioBase64AndError(payloadText);
        if (parsed.error) {
          throw classifyTtsApiError(parsed.error.status, parsed.error.data, undefined);
        }
        if (parsed.audioBase64) {
          const decoded = decodePcm16LeBase64ToFloat32(parsed.audioBase64, {
            stripWavHeader: !sawFirstAudio,
          });
          if (decoded.length > 0) {
            sawFirstAudio = true;
            core.pushFloatSamples(decoded, Boolean(parsed.done));
          }
        }
        if (parsed.done) {
          return true;
        }
        return false;
      };

      const processBufferedLines = (): boolean => {
        let newlineIdx: number;
        while ((newlineIdx = sseBuffer.indexOf('\n')) >= 0) {
          const rawLine = sseBuffer.slice(0, newlineIdx).replace(/\r$/, '');
          sseBuffer = sseBuffer.slice(newlineIdx + 1);
          if (rawLine === '') {
            if (currentEventData.length > 0) {
              const payloadText = currentEventData.join('\n').trim();
              currentEventData = [];
              if (handlePayload(payloadText)) {
                return true;
              }
            }
            continue;
          }
          if (rawLine.startsWith(':')) continue;
          if (rawLine.startsWith('data:')) {
            currentEventData.push(rawLine.slice(5).trim());
          }
        }
        return false;
      };

      let reachedDone = false;
      while (!core.isAborted() && !reachedDone) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          recordNetworkActivity();
          sseBuffer += decoder.decode(value, { stream: true });
          reachedDone = processBufferedLines();
        }
      }

      if (!core.isAborted() && !reachedDone) {
        sseBuffer += decoder.decode();
        if (sseBuffer.length > 0) {
          sseBuffer += '\n';
          reachedDone = processBufferedLines();
        }
        if (!reachedDone && currentEventData.length > 0) {
          handlePayload(currentEventData.join('\n').trim());
        }
      }

      if (!core.isAborted()) {
        if (!sawFirstAudio) {
          throw new Error('Gemini TTS stream kết thúc nhưng không trả về âm thanh.');
        }
        core.markDone();
      }
    } catch (error) {
      core.markError(error);
    } finally {
      endNetworkTransfer();
    }
  });
}
