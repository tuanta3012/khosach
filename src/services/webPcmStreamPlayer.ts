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

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  const binary = atob(clean);
  const rawBytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    rawBytes[i] = binary.charCodeAt(i);
  }
  return rawBytes;
}

function resampleMonoFloat32(samples: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || samples.length <= 1 || srcRate <= 0 || dstRate <= 0) {
    return samples;
  }
  const dstLength = Math.max(1, Math.round((samples.length * dstRate) / srcRate));
  const out = new Float32Array(dstLength);
  const ratio = srcRate / dstRate;
  for (let i = 0; i < dstLength; i += 1) {
    const pos = i * ratio;
    const idx0 = Math.min(samples.length - 1, Math.floor(pos));
    const idx1 = Math.min(samples.length - 1, idx0 + 1);
    const frac = pos - idx0;
    out[i] = samples[idx0] + (samples[idx1] - samples[idx0]) * frac;
  }
  return out;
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

function canUseMpegMediaSource(): boolean {
  if (typeof window === 'undefined' || typeof MediaSource === 'undefined') return false;
  try {
    return typeof MediaSource.isTypeSupported === 'function' && MediaSource.isTypeSupported('audio/mpeg');
  } catch {
    return false;
  }
}

function attachBinaryFlagToJsonBody(rawBody: string): string {
  try {
    const parsed = JSON.parse(rawBody);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({ ...parsed, responseFormat: 'binary' });
    }
  } catch {
    // Keep original body if not JSON
  }
  return rawBody;
}

function openWebMseMp3Stream(options: OpenWebPcmStreamOptions): WebPcmStreamHandle {
  const internalAbortController = new AbortController();
  const forwardAbort = () => internalAbortController.abort();
  if (options.signal?.aborted) {
    internalAbortController.abort();
  } else {
    options.signal?.addEventListener('abort', forwardAbort, { once: true });
  }

  let aborted = Boolean(options.signal?.aborted);
  let status: 'loading' | 'playing' | 'paused' | 'ended' | 'error' = 'loading';
  let networkComplete = false;
  let firstAudioReceived = false;
  let settledFirstAudio = false;
  let streamError: Error | null = null;
  let activeCallbacks: WebPcmStreamPlaybackCallbacks = {};
  let progressTimer: number | null = null;
  let pendingSeekSec: number | null = null;
  let pendingStartFraction: number | null = null;
  let endedDispatched = false;

  const audioEl = new Audio();
  audioEl.preload = 'auto';
  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  audioEl.src = objectUrl;

  let sourceBuffer: SourceBuffer | null = null;
  const appendQueue: Uint8Array[] = [];
  let sourceOpenSettled = false;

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

  const clearProgressTimer = () => {
    if (progressTimer !== null) {
      window.clearInterval(progressTimer);
      progressTimer = null;
    }
  };

  const cleanupMedia = () => {
    clearProgressTimer();
    audioEl.onended = null;
    audioEl.onerror = null;
    try {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
    } catch {
      // Ignore cleanup errors
    }
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore revoke errors
    }
  };

  const getSafeDurationSec = (): number => {
    const d = audioEl.duration;
    if (Number.isFinite(d) && d > 0) return d;
    if (audioEl.buffered.length > 0) {
      return Math.max(audioEl.currentTime || 0, audioEl.buffered.end(audioEl.buffered.length - 1));
    }
    return audioEl.currentTime || 0;
  };

  const tryEndOfStream = () => {
    if (!networkComplete || appendQueue.length > 0 || !sourceBuffer || sourceBuffer.updating) return;
    if (mediaSource.readyState === 'open') {
      try {
        mediaSource.endOfStream();
      } catch {
        // Ignore endOfStream race
      }
    }
  };

  const flushAppendQueue = () => {
    if (aborted || !sourceBuffer || sourceBuffer.updating || appendQueue.length === 0) {
      tryEndOfStream();
      return;
    }
    const next = appendQueue.shift();
    if (!next || next.byteLength === 0) {
      tryEndOfStream();
      return;
    }
    try {
      sourceBuffer.appendBuffer(
        next.buffer.slice(next.byteOffset, next.byteOffset + next.byteLength) as ArrayBuffer,
      );
    } catch (err) {
      markError(err);
    }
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
    const errObj = error instanceof Error ? error : new Error(String(error || 'Lỗi luồng Edge TTS.'));
    streamError = errObj;
    if (!settledFirstAudio) {
      settledFirstAudio = true;
      rejectFirstAudio(errObj);
    }
    rejectNetworkComplete(errObj);
    if (status === 'playing') {
      status = 'error';
      cleanupMedia();
      activeCallbacks.onError?.(errObj);
    }
  };

  const sourceOpenPromise = new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      if (aborted) {
        resolve();
        return;
      }
      try {
        sourceBuffer = mediaSource.addSourceBuffer('audio/mpeg');
        sourceBuffer.mode = 'sequence';
        sourceBuffer.addEventListener('updateend', flushAppendQueue);
        sourceOpenSettled = true;
        resolve();
        flushAppendQueue();
      } catch (err) {
        reject(err);
      }
    };
    mediaSource.addEventListener('sourceopen', onOpen, { once: true });
    window.setTimeout(() => {
      if (!sourceOpenSettled && !aborted) {
        reject(new Error('Không thể khởi tạo MediaSource cho audio/mpeg.'));
      }
    }, 5_000);
  });

  audioEl.onended = () => {
    if (endedDispatched || aborted) return;
    endedDispatched = true;
    status = 'ended';
    clearProgressTimer();
    const dur = getSafeDurationSec();
    activeCallbacks.onProgress?.(dur, dur);
    cleanupMedia();
    activeCallbacks.onEnded?.();
  };

  audioEl.onerror = () => {
    if (aborted || endedDispatched) return;
    markError(streamError || new Error('Lỗi phát luồng MP3 trên trình duyệt.'));
  };

  void (async () => {
    beginNetworkTransfer();
    recordNetworkActivity();
    try {
      const response = await fetch(options.url, {
        method: 'POST',
        headers: {
          Accept: 'audio/mpeg',
          'Content-Type': 'application/json',
          ...options.headers,
        },
        body: attachBinaryFlagToJsonBody(options.body),
        signal: internalAbortController.signal,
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
        throw new Error('Máy chủ không hỗ trợ đọc luồng Edge TTS.');
      }

      await sourceOpenPromise;
      if (aborted) return;

      const reader = response.body.getReader();
      let receivedBytes = 0;
      while (!aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          recordNetworkActivity();
          receivedBytes += value.byteLength;
          appendQueue.push(value);
          flushAppendQueue();
          if (!firstAudioReceived && receivedBytes >= 2_048) {
            firstAudioReceived = true;
            settledFirstAudio = true;
            resolveFirstAudio();
          }
        }
      }

      if (!aborted) {
        if (receivedBytes === 0) {
          throw new Error('Edge TTS stream kết thúc nhưng không trả về âm thanh.');
        }
        networkComplete = true;
        if (!firstAudioReceived) {
          firstAudioReceived = true;
          settledFirstAudio = true;
          resolveFirstAudio();
        }
        resolveNetworkComplete();
        tryEndOfStream();
      }
    } catch (err) {
      markError(err);
    } finally {
      endNetworkTransfer();
      options.signal?.removeEventListener('abort', forwardAbort);
    }
  })();

  const applyPendingSeek = () => {
    if (pendingSeekSec !== null) {
      const dur = getSafeDurationSec();
      if (networkComplete || pendingSeekSec <= dur) {
        const target = Math.max(0, Math.min(Math.max(dur, pendingSeekSec), pendingSeekSec));
        pendingSeekSec = null;
        try {
          audioEl.currentTime = target;
        } catch {
          // Ignore seek error before metadata ready
        }
      }
    }
  };

  const startPlaybackLoop = async (callbacks?: WebPcmStreamPlaybackCallbacks) => {
    if (callbacks) activeCallbacks = callbacks;
    if (aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');
    await firstAudioPromise;
    if (aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');

    if (callbacks?.startTimeSec && callbacks.startTimeSec > 0.05) {
      pendingSeekSec = callbacks.startTimeSec;
      pendingStartFraction = null;
    } else if (callbacks?.startFraction && callbacks.startFraction > 0.03) {
      pendingStartFraction = callbacks.startFraction;
      await networkCompletePromise.catch(() => undefined);
      if (aborted) throw new DOMException('Đã dừng đọc sách.', 'AbortError');
      const dur = getSafeDurationSec();
      pendingSeekSec = dur > 0 ? dur * (pendingStartFraction || 0) : null;
      pendingStartFraction = null;
    }

    endedDispatched = false;
    status = 'playing';
    applyPendingSeek();
    await audioEl.play();

    clearProgressTimer();
    progressTimer = window.setInterval(() => {
      if (status !== 'playing') return;
      applyPendingSeek();
      const cur = audioEl.currentTime || 0;
      const dur = Math.max(cur, getSafeDurationSec());
      activeCallbacks.onProgress?.(cur, dur);
    }, 250);
  };

  return {
    waitForFirstAudio: () => firstAudioPromise,
    waitForNetworkComplete: () => networkCompletePromise,
    play: (callbacks) => startPlaybackLoop(callbacks),
    pause: () => {
      if (status !== 'playing') return;
      status = 'paused';
      clearProgressTimer();
      try {
        audioEl.pause();
      } catch {
        // Ignore pause error
      }
    },
    resume: async () => {
      if (status !== 'paused' || aborted) return;
      await startPlaybackLoop();
    },
    seek: (targetSec: number) => {
      const clamped = Math.max(0, targetSec);
      const dur = getSafeDurationSec();
      if (networkComplete || clamped <= dur) {
        pendingSeekSec = null;
        try {
          audioEl.currentTime = networkComplete && dur > 0 ? Math.min(dur, clamped) : clamped;
        } catch {
          pendingSeekSec = clamped;
        }
      } else {
        pendingSeekSec = clamped;
      }
    },
    abort: () => {
      if (aborted) return;
      aborted = true;
      status = 'paused';
      options.signal?.removeEventListener('abort', forwardAbort);
      internalAbortController.abort();
      appendQueue.length = 0;
      cleanupMedia();
    },
    getCurrentTimeSec: () => audioEl.currentTime || 0,
    getDurationSec: () => getSafeDurationSec(),
    isNetworkComplete: () => networkComplete,
    getStatus: () => status,
  };
}

/**
 * Streams 48 kbps mono MP3 chunks from `/api/tts/edge/stream`:
 * - Prefers raw binary `audio/mpeg` + MediaSource Extensions (zero Base64, O(N) streaming).
 * - Falls back to binary/SSE WebAudio decode with geometric growth thresholds (amortized O(N)).
 */
export function openWebMp3Stream(options: OpenWebPcmStreamOptions): WebPcmStreamHandle {
  if (canUseMpegMediaSource()) {
    return openWebMseMp3Stream(options);
  }

  return createWebStreamSessionCore(options, async (core) => {
    const mp3Chunks: Uint8Array[] = [];
    let totalMp3Bytes = 0;
    let lastDecodedByteCount = 0;
    let emittedDecodedSamples = 0;
    let sawFirstAudio = false;

    const decodeCumulativeMp3 = async (forceFinal: boolean) => {
      if (core.isAborted() || totalMp3Bytes === 0) return;
      const pendingBytes = totalMp3Bytes - lastDecodedByteCount;
      // Geometric growth threshold keeps cumulative decodeAudioData O(N) amortized on non-MSE browsers
      const minThreshold =
        emittedDecodedSamples === 0
          ? 3_072
          : Math.max(24_576, Math.round(totalMp3Bytes * 0.25));
      if (!forceFinal && pendingBytes < minThreshold) {
        return;
      }

      const combined = new Uint8Array(totalMp3Bytes);
      let writeOffset = 0;
      for (const part of mp3Chunks) {
        combined.set(part, writeOffset);
        writeOffset += part.length;
      }

      try {
        const ctx = core.ensureDecodeAudioContext();
        const arrayBuf = combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength);
        const decodedAudio = await ctx.decodeAudioData(arrayBuf);
        if (core.isAborted()) return;
        lastDecodedByteCount = combined.byteLength;
        const ch0 = decodedAudio.getChannelData(0);
        const normalized =
          decodedAudio.sampleRate === core.sampleRate
            ? ch0
            : resampleMonoFloat32(ch0, decodedAudio.sampleRate, core.sampleRate);
        if (normalized.length > emittedDecodedSamples) {
          const delta = new Float32Array(normalized.subarray(emittedDecodedSamples));
          emittedDecodedSamples = normalized.length;
          sawFirstAudio = true;
          core.pushFloatSamples(delta, forceFinal);
        }
      } catch (err) {
        if (forceFinal) {
          throw err;
        }
      }
    };

    beginNetworkTransfer();
    recordNetworkActivity();
    try {
      const response = await fetch(options.url, {
        method: 'POST',
        headers: {
          Accept: 'audio/mpeg',
          'Content-Type': 'application/json',
          ...options.headers,
        },
        body: attachBinaryFlagToJsonBody(options.body),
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
        throw new Error('Máy chủ không hỗ trợ đọc luồng Edge TTS.');
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const reader = response.body.getReader();

      if (contentType.includes('text/event-stream')) {
        const decoder = new TextDecoder();
        let sseBuffer = '';
        let currentEventData: string[] = [];

        const handlePayload = async (payloadText: string): Promise<boolean> => {
          const parsed = extractSseAudioBase64AndError(payloadText);
          if (parsed.error) {
            throw classifyTtsApiError(parsed.error.status, parsed.error.data, undefined);
          }
          if (parsed.audioBase64) {
            const bytes = decodeBase64ToUint8Array(parsed.audioBase64);
            if (bytes.byteLength > 0) {
              mp3Chunks.push(bytes);
              totalMp3Bytes += bytes.byteLength;
              await decodeCumulativeMp3(Boolean(parsed.done));
            }
          }
          return Boolean(parsed.done);
        };

        const processBufferedLines = async (): Promise<boolean> => {
          let newlineIdx: number;
          while ((newlineIdx = sseBuffer.indexOf('\n')) >= 0) {
            const rawLine = sseBuffer.slice(0, newlineIdx).replace(/\r$/, '');
            sseBuffer = sseBuffer.slice(newlineIdx + 1);
            if (rawLine === '') {
              if (currentEventData.length > 0) {
                const payloadText = currentEventData.join('\n').trim();
                currentEventData = [];
                if (await handlePayload(payloadText)) {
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
            reachedDone = await processBufferedLines();
          }
        }

        if (!core.isAborted() && !reachedDone) {
          sseBuffer += decoder.decode();
          if (sseBuffer.length > 0) {
            sseBuffer += '\n';
            reachedDone = await processBufferedLines();
          }
          if (!reachedDone && currentEventData.length > 0) {
            await handlePayload(currentEventData.join('\n').trim());
          }
        }
      } else {
        while (!core.isAborted()) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            recordNetworkActivity();
            mp3Chunks.push(value);
            totalMp3Bytes += value.byteLength;
            await decodeCumulativeMp3(false);
          }
        }
      }

      if (!core.isAborted()) {
        await decodeCumulativeMp3(true);
        if (!sawFirstAudio) {
          throw new Error('Edge TTS stream kết thúc nhưng không trả về âm thanh.');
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
