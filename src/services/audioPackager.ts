import { log } from '../utils/logger';
import { Capacitor } from '@capacitor/core';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';

export type AudioBookCompressionMode = 'light' | 'medium' | 'max';

export interface AudioBookCompressionPreset {
  id: AudioBookCompressionMode;
  label: string;
  codec: 'opus';
  container: 'ogg';
  mimeType: 'audio/ogg';
  opusBitrateKbps: number;
  aacFallbackBitrateKbps: number;
  estimatedMbPerHour: string;
}

export const AUDIOBOOK_COMPRESSION_PRESETS: Record<AudioBookCompressionMode, AudioBookCompressionPreset> = {
  light: {
    id: 'light',
    label: 'Nhẹ',
    codec: 'opus',
    container: 'ogg',
    mimeType: 'audio/ogg',
    opusBitrateKbps: 32,
    aacFallbackBitrateKbps: 24,
    estimatedMbPerHour: '~14 MB/giờ',
  },
  medium: {
    id: 'medium',
    label: 'Vừa',
    codec: 'opus',
    container: 'ogg',
    mimeType: 'audio/ogg',
    opusBitrateKbps: 24,
    aacFallbackBitrateKbps: 24,
    estimatedMbPerHour: '~11 MB/giờ',
  },
  max: {
    id: 'max',
    label: 'Tối đa',
    codec: 'opus',
    container: 'ogg',
    mimeType: 'audio/ogg',
    opusBitrateKbps: 16,
    aacFallbackBitrateKbps: 24,
    estimatedMbPerHour: '~7 MB/giờ',
  },
};

export const DEFAULT_AUDIOBOOK_COMPRESSION_MODE: AudioBookCompressionMode = 'medium';

const COMPRESSION_MODE_STORAGE_KEY = 'khosach_audiobook_compression_mode_v1';

export function normalizeAudioBookCompressionMode(raw: unknown): AudioBookCompressionMode {
  if (raw === 'light' || raw === 'medium' || raw === 'max') {
    return raw;
  }
  return DEFAULT_AUDIOBOOK_COMPRESSION_MODE;
}

export function getAudioBookCompressionPreset(
  mode?: AudioBookCompressionMode | null,
): AudioBookCompressionPreset {
  return AUDIOBOOK_COMPRESSION_PRESETS[normalizeAudioBookCompressionMode(mode)];
}

export function loadAudioBookCompressionMode(): AudioBookCompressionMode {
  try {
    if (typeof localStorage === 'undefined') {
      return DEFAULT_AUDIOBOOK_COMPRESSION_MODE;
    }
    return normalizeAudioBookCompressionMode(localStorage.getItem(COMPRESSION_MODE_STORAGE_KEY));
  } catch {
    return DEFAULT_AUDIOBOOK_COMPRESSION_MODE;
  }
}

export function saveAudioBookCompressionMode(mode: AudioBookCompressionMode): AudioBookCompressionMode {
  const normalized = normalizeAudioBookCompressionMode(mode);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(COMPRESSION_MODE_STORAGE_KEY, normalized);
    }
  } catch {
    // ignore storage write failures
  }
  return normalized;
}

export interface AudioBookAudioFormat {
  container: 'ogg' | 'm4a' | 'mp3' | 'wav' | string;
  mimeType: string;
  codec: string;
  channels: number;
  sampleRate: number;
  bitrateKbps: number;
}

export interface PackagedAudioChunk {
  blob: Blob;
  base64: string;
  mimeType: string;
  extension: string;
  durationMs: number;
  sizeBytes: number;
  audioFormat: AudioBookAudioFormat;
  fallbackReason?: string;
  queueWaitMs?: number;
  encodeDurationMs?: number;
}

export interface AudioCompressor {
  readonly name: string;
  compress(input: {
    wavBytes: Uint8Array;
    sampleRate: number;
    durationMs: number;
    targetBitrateKbps: number;
    targetCodec?: 'opus' | 'aac';
    fallbackBitrateKbps?: number;
    includeBlob?: boolean;
    signal?: AbortSignal;
  }): Promise<PackagedAudioChunk | null>;
}

export const AUDIOBOOK_SPEECH_PROFILE = {
  channels: 1 as const,
  sampleRate: 24_000,
  bitrateKbps: AUDIOBOOK_COMPRESSION_PRESETS[DEFAULT_AUDIOBOOK_COMPRESSION_MODE].opusBitrateKbps,
  preferredContainer: 'ogg' as const,
  fallbackContainer: 'm4a' as const,
};

export function getSlowCompressionThresholdMs(audioBytes: number): number {
  // ~18MB PCM (~6.5 phút) nén Opus mất ~20-30s trên Android MediaCodec dưới tải đa luồng; cảnh báo khi chậm hơn ~450KB/s hoặc > 8s
  return Math.max(8_000, Math.round(Math.max(0, audioBytes) / 450));
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const chunkSize = 0x8000;
  const parts: string[] = new Array(Math.ceil(bytes.length / chunkSize));
  let partIdx = 0;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts[partIdx] = String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    partIdx += 1;
  }
  return btoa(parts.join(''));
}

export function base64ToUint8Array(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const WORKER_BASE64_THRESHOLD_BYTES = 512 * 1024;
let sharedPackagerWorker: Worker | null | undefined;
let workerRequestCounter = 0;
const pendingWorkerRequests = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason?: unknown) => void }
>();

function getPackagerWorker(): Worker | null {
  if (sharedPackagerWorker !== undefined) return sharedPackagerWorker;
  if (typeof Worker === 'undefined' || typeof window === 'undefined') {
    sharedPackagerWorker = null;
    return null;
  }
  try {
    const worker = new Worker(new URL('./audioPackager.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<{
      id: number;
      ok: boolean;
      type?: 'encodeBase64' | 'decodeBase64';
      base64?: string;
      buffer?: ArrayBuffer;
      error?: string;
    }>) => {
      const msg = event.data;
      const pending = pendingWorkerRequests.get(msg.id);
      if (!pending) return;
      pendingWorkerRequests.delete(msg.id);
      if (!msg.ok) {
        pending.reject(new Error(msg.error || 'AudioPackager worker error.'));
        return;
      }
      if (msg.type === 'encodeBase64') {
        pending.resolve(msg.base64 ?? '');
      } else if (msg.type === 'decodeBase64' && msg.buffer) {
        pending.resolve(new Uint8Array(msg.buffer));
      } else {
        pending.reject(new Error('Invalid AudioPackager worker response.'));
      }
    };
    worker.onerror = (err) => {
      log.warn('[AudioPackager] Worker gặp lỗi, quay về luồng chính:', err);
      for (const [, pending] of pendingWorkerRequests) {
        pending.reject(new Error('AudioPackager worker crashed.'));
      }
      pendingWorkerRequests.clear();
      try {
        worker.terminate();
      } catch {
        // ignore terminate errors
      }
      sharedPackagerWorker = null;
    };
    sharedPackagerWorker = worker;
  } catch {
    sharedPackagerWorker = null;
  }
  return sharedPackagerWorker;
}

export async function encodeBytesToBase64Async(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<string> {
  if (bytes.byteLength < WORKER_BASE64_THRESHOLD_BYTES) {
    return uint8ArrayToBase64(bytes);
  }
  const worker = getPackagerWorker();
  if (!worker) {
    return uint8ArrayToBase64(bytes);
  }
  const id = ++workerRequestCounter;
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  try {
    const task = new Promise<string>((resolve, reject) => {
      pendingWorkerRequests.set(id, {
        resolve: (value) => resolve(value as string),
        reject,
      });
      worker.postMessage({ id, type: 'encodeBase64', buffer: copy }, [copy]);
    });
    return await awaitWithAbortSignal(task, signal);
  } catch (error) {
    pendingWorkerRequests.delete(id);
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    return uint8ArrayToBase64(bytes);
  }
}

export async function decodeBase64ToBytesAsync(
  base64: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (base64.length < WORKER_BASE64_THRESHOLD_BYTES) {
    return base64ToUint8Array(base64);
  }
  const worker = getPackagerWorker();
  if (!worker) {
    return base64ToUint8Array(base64);
  }
  const id = ++workerRequestCounter;
  try {
    const task = new Promise<Uint8Array>((resolve, reject) => {
      pendingWorkerRequests.set(id, {
        resolve: (value) => resolve(value as Uint8Array),
        reject,
      });
      worker.postMessage({ id, type: 'decodeBase64', base64 });
    });
    return await awaitWithAbortSignal(task, signal);
  } catch (error) {
    pendingWorkerRequests.delete(id);
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    return base64ToUint8Array(base64);
  }
}

function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Đã hủy nén âm thanh.', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Đã hủy nén âm thanh.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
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

export function parseAudioMimeParams(mimeType: string): {
  isRawL16: boolean;
  sampleRate: number;
  channels: number;
} {
  const lower = (mimeType || '').toLowerCase();
  const rateMatch = lower.match(/rate=(\d+)/);
  const channelsMatch = lower.match(/channels=(\d+)/);
  return {
    isRawL16: lower.includes('audio/l16') || lower.includes('audio/pcm'),
    sampleRate: rateMatch ? Math.max(8000, Number(rateMatch[1])) : AUDIOBOOK_SPEECH_PROFILE.sampleRate,
    channels: channelsMatch ? Math.max(1, Number(channelsMatch[1])) : 1,
  };
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length && offset + i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

export function readMp4DurationMs(bytes: Uint8Array, fallbackBitrateKbps = 48): number {
  if (bytes.byteLength < 16) return 0;
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    while (offset + 8 <= bytes.byteLength) {
      let boxSize = view.getUint32(offset, false);
      const boxType = readAscii(bytes, offset + 4, 4);
      let headerSize = 8;
      if (boxSize === 1) {
        if (offset + 16 > bytes.byteLength) break;
        const high = view.getUint32(offset + 8, false);
        const low = view.getUint32(offset + 12, false);
        boxSize = high * 2 ** 32 + low;
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = bytes.byteLength - offset;
      }

      if (boxType === 'moov') {
        const moovEnd = Math.min(bytes.byteLength, offset + boxSize);
        let subOffset = offset + headerSize;
        while (subOffset + 8 <= moovEnd) {
          const subSize = view.getUint32(subOffset, false);
          const subType = readAscii(bytes, subOffset + 4, 4);
          if (subType === 'mvhd') {
            const version = view.getUint8(subOffset + 8);
            let timescale = 0;
            let duration = 0;
            if (version === 0) {
              timescale = view.getUint32(subOffset + 12 + 8, false);
              duration = view.getUint32(subOffset + 12 + 12, false);
            } else if (version === 1) {
              timescale = view.getUint32(subOffset + 12 + 16, false);
              const durHigh = view.getUint32(subOffset + 12 + 20, false);
              const durLow = view.getUint32(subOffset + 12 + 24, false);
              duration = durHigh * 2 ** 32 + durLow;
            }
            if (timescale > 0 && duration > 0) {
              return Math.round((duration * 1000) / timescale);
            }
          }
          if (subSize <= 8) break;
          subOffset += subSize;
        }
        break;
      }

      if (boxSize <= 8) break;
      offset += boxSize;
    }
  } catch {
    // fallback below
  }

  const kbps = Math.max(16, fallbackBitrateKbps || 48);
  return Math.max(500, Math.round((bytes.byteLength * 8 * 1000) / (kbps * 1000)));
}

export function readOggOpusDurationMs(bytes: Uint8Array, fallbackBitrateKbps = 32): number {
  if (bytes.byteLength < 28) return 0;
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let preSkip = 0;
    if (readAscii(bytes, 0, 4) === 'OggS' && bytes.byteLength >= 47) {
      const segCount = bytes[26];
      const headerPayloadStart = 27 + segCount;
      if (
        headerPayloadStart + 12 <= bytes.byteLength &&
        readAscii(bytes, headerPayloadStart, 8) === 'OpusHead'
      ) {
        preSkip = view.getUint16(headerPayloadStart + 10, true);
      }
    }

    for (let pos = bytes.byteLength - 27; pos >= 0; pos -= 1) {
      if (
        bytes[pos] === 0x4f &&
        bytes[pos + 1] === 0x67 &&
        bytes[pos + 2] === 0x67 &&
        bytes[pos + 3] === 0x53 &&
        bytes[pos + 4] === 0x00
      ) {
        const low = view.getUint32(pos + 6, true);
        const high = view.getUint32(pos + 10, true);
        if (high !== 0xffffffff || low !== 0xffffffff) {
          const granulePos = high * 2 ** 32 + low;
          const netSamples48k = Math.max(0, granulePos - preSkip);
          if (netSamples48k > 0) {
            return Math.round((netSamples48k * 1000) / 48_000);
          }
        }
      }
    }
  } catch {
    // fallback below
  }

  const kbps = Math.max(16, fallbackBitrateKbps || AUDIOBOOK_SPEECH_PROFILE.bitrateKbps);
  return Math.max(500, Math.round((bytes.byteLength * 8 * 1000) / (kbps * 1000)));
}

interface MonoPcm16BoundaryPlan {
  alignedBytes: number;
  sampleCount: number;
  sliceStartSample: number;
  keptSamples: number;
  lastOriginalSample: number;
  declickRampSamples: number;
  tailCushionSamples: number;
  totalOutSamples: number;
}

function inspectMonoPcm16SpeechBoundaries(
  monoPcm: Uint8Array,
  sampleRate: number,
): MonoPcm16BoundaryPlan | null {
  const safeRate = Math.max(8000, Math.round(sampleRate || AUDIOBOOK_SPEECH_PROFILE.sampleRate));
  const alignedBytes = monoPcm.byteLength & ~1;
  if (alignedBytes < 4) {
    return null;
  }
  const sampleCount = alignedBytes >> 1;
  const srcView = new DataView(monoPcm.buffer, monoPcm.byteOffset, alignedBytes);

  const silenceThreshold = 96; // ~-50 dBFS dead-air floor for conservative leading trim only
  const minClipForTrimSamples = Math.round(safeRate * 0.5);
  let sliceStartSample = 0;

  if (sampleCount >= minClipForTrimSamples) {
    let firstAudible = -1;
    for (let i = 0; i < sampleCount; i += 1) {
      if (Math.abs(srcView.getInt16(i * 2, true)) > silenceThreshold) {
        firstAudible = i;
        break;
      }
    }

    if (firstAudible >= 0) {
      const maxLeadSilence = Math.round(safeRate * 0.2);
      const keepLeadSilence = Math.round(safeRate * 0.08);
      if (firstAudible > maxLeadSilence) {
        sliceStartSample = firstAudible - keepLeadSilence;
      }
    }
  }

  // Giữ nguyên 100% phần đuôi âm thanh gốc (hơi thở, phụ âm cuối, thanh trầm),
  // chỉ nối thêm 4ms triệt xung DC (nếu cần) + 160ms đệm lặng tinh khiết ở phía sau.
  const keptSamples = Math.max(2, sampleCount - sliceStartSample);
  const lastOriginalSample = srcView.getInt16((sampleCount - 1) * 2, true);
  const declickRampSamples = lastOriginalSample !== 0 ? Math.max(1, Math.round(safeRate * 0.004)) : 0;
  const tailCushionSamples = Math.round(safeRate * 0.16);
  const totalOutSamples = keptSamples + declickRampSamples + tailCushionSamples;

  return {
    alignedBytes,
    sampleCount,
    sliceStartSample,
    keptSamples,
    lastOriginalSample,
    declickRampSamples,
    tailCushionSamples,
    totalOutSamples,
  };
}

function writeShapedMonoPcm16Into(
  monoPcm: Uint8Array,
  plan: MonoPcm16BoundaryPlan,
  safeRate: number,
  target: Uint8Array,
  targetOffset = 0,
): void {
  target.set(monoPcm.subarray(plan.sliceStartSample * 2, plan.sampleCount * 2), targetOffset);
  const outView = new DataView(target.buffer, target.byteOffset + targetOffset, plan.totalOutSamples * 2);

  const fadeInSamples = Math.min(Math.floor(plan.keptSamples / 4), Math.round(safeRate * 0.008));
  for (let i = 0; i < fadeInSamples; i += 1) {
    const sample = outView.getInt16(i * 2, true);
    const gain = (i + 1) / Math.max(1, fadeInSamples);
    outView.setInt16(i * 2, Math.round(sample * gain), true);
  }

  for (let i = 0; i < plan.declickRampSamples; i += 1) {
    const gain = Math.max(0, 1 - (i + 1) / plan.declickRampSamples);
    outView.setInt16((plan.keptSamples + i) * 2, Math.round(plan.lastOriginalSample * gain), true);
  }
}

export function shapeMonoPcm16SpeechBoundaries(
  monoPcm: Uint8Array,
  sampleRate: number,
): Uint8Array {
  const safeRate = Math.max(8000, Math.round(sampleRate || AUDIOBOOK_SPEECH_PROFILE.sampleRate));
  const plan = inspectMonoPcm16SpeechBoundaries(monoPcm, safeRate);
  if (!plan) {
    return monoPcm.subarray(0, monoPcm.byteLength & ~1);
  }
  const out = new Uint8Array(plan.totalOutSamples * 2);
  writeShapedMonoPcm16Into(monoPcm, plan, safeRate, out, 0);
  return out;
}

export function createMonoWavBytesFromPcm16(
  pcmBytes: Uint8Array,
  sampleRate: number,
  channels = 1,
): { wavBytes: Uint8Array; sampleRate: number; durationMs: number } {
  const safeRate = Math.max(8000, Math.round(sampleRate || AUDIOBOOK_SPEECH_PROFILE.sampleRate));
  const safeChannels = Math.max(1, Math.round(channels || 1));

  let rawMonoPcm: Uint8Array;
  if (safeChannels === 1) {
    const aligned = pcmBytes.byteLength & ~1;
    rawMonoPcm = pcmBytes.subarray(0, aligned);
  } else {
    const frameBytes = safeChannels * 2;
    const frameCount = Math.floor(pcmBytes.byteLength / frameBytes);
    rawMonoPcm = new Uint8Array(frameCount * 2);
    const srcView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, frameCount * frameBytes);
    const dstView = new DataView(rawMonoPcm.buffer);
    for (let frame = 0; frame < frameCount; frame += 1) {
      let sum = 0;
      for (let ch = 0; ch < safeChannels; ch += 1) {
        sum += srcView.getInt16(frame * frameBytes + ch * 2, true);
      }
      const avg = Math.max(-32768, Math.min(32767, Math.round(sum / safeChannels)));
      dstView.setInt16(frame * 2, avg, true);
    }
  }

  const plan = inspectMonoPcm16SpeechBoundaries(rawMonoPcm, safeRate);
  const dataLen = plan ? plan.totalOutSamples * 2 : (rawMonoPcm.byteLength & ~1);
  const wavBytes = new Uint8Array(44 + dataLen);
  const view = new DataView(wavBytes.buffer);

  // RIFF header
  wavBytes.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataLen, true);
  wavBytes.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  // fmt chunk
  wavBytes.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true); // byte rate = sampleRate * 1 * 2
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  // data chunk
  wavBytes.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataLen, true);
  if (plan) {
    writeShapedMonoPcm16Into(rawMonoPcm, plan, safeRate, wavBytes, 44);
  } else if (dataLen > 0) {
    wavBytes.set(rawMonoPcm.subarray(0, dataLen), 44);
  }

  const sampleCount = dataLen / 2;
  const durationMs = Math.max(0, Math.round((sampleCount * 1000) / safeRate));
  return { wavBytes, sampleRate: safeRate, durationMs };
}

export function normalizeWavBytesToCompactMono(
  bytes: Uint8Array,
  mimeType = 'audio/wav',
): {
  isPcmWav: boolean;
  isWavContainer: boolean;
  wavBytes: Uint8Array;
  sampleRate: number;
  channels: number;
  durationMs: number;
} {
  const mimeInfo = parseAudioMimeParams(mimeType);
  const isRiffWav =
    bytes.byteLength >= 44 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WAVE';
  if (mimeInfo.isRawL16 || (!isRiffWav && /audio\/wav/i.test(mimeType))) {
    const normalized = createMonoWavBytesFromPcm16(bytes, mimeInfo.sampleRate, mimeInfo.channels);
    return { isPcmWav: true, isWavContainer: true, channels: 1, ...normalized };
  }

  if (!isRiffWav) {
    const isOgg =
      (bytes.byteLength >= 4 && readAscii(bytes, 0, 4) === 'OggS') ||
      /audio\/(ogg|opus)/i.test(mimeType);
    const isMp4 =
      (bytes.byteLength >= 8 && readAscii(bytes, 4, 4) === 'ftyp') ||
      /audio\/(mp4|m4a|aac)/i.test(mimeType);
    const durationMs = isOgg
      ? readOggOpusDurationMs(bytes, AUDIOBOOK_SPEECH_PROFILE.bitrateKbps)
      : isMp4
        ? readMp4DurationMs(bytes, 48)
        : 0;
    return {
      isPcmWav: false,
      isWavContainer: false,
      wavBytes: bytes,
      sampleRate: mimeInfo.sampleRate,
      channels: mimeInfo.channels,
      durationMs,
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = mimeInfo.sampleRate;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataLength = Math.max(0, bytes.byteLength - 44);
  let foundData = false;

  while (pos + 8 <= bytes.byteLength) {
    const chunkId = readAscii(bytes, pos, 4);
    const chunkSize = view.getUint32(pos + 4, true);
    if (chunkId === 'fmt ' && chunkSize >= 16 && pos + 8 + 16 <= bytes.byteLength) {
      audioFormat = view.getUint16(pos + 8, true);
      channels = Math.max(1, view.getUint16(pos + 10, true));
      sampleRate = Math.max(8000, view.getUint32(pos + 12, true));
      bitsPerSample = view.getUint16(pos + 22, true);
    } else if (chunkId === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.min(chunkSize, Math.max(0, bytes.byteLength - dataOffset));
      foundData = true;
      break;
    }
    const paddedSize = chunkSize + (chunkSize % 2);
    const nextPos = pos + 8 + paddedSize;
    if (!Number.isFinite(nextPos) || nextPos <= pos) {
      break;
    }
    pos = nextPos;
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || !foundData) {
    return {
      isPcmWav: false,
      isWavContainer: true,
      wavBytes: bytes,
      sampleRate,
      channels,
      durationMs: 0,
    };
  }

  const pcmSlice = bytes.subarray(dataOffset, dataOffset + dataLength);
  const normalized = createMonoWavBytesFromPcm16(pcmSlice, sampleRate, channels);
  return { isPcmWav: true, isWavContainer: true, channels: 1, ...normalized };
}

const DEFAULT_ANDROID_COMPRESSION_CONCURRENCY = 2;

export function resolveDefaultAndroidCompressionConcurrency(options?: {
  hardwareConcurrency?: number;
  deviceMemoryGb?: number;
}): number {
  const nav =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { deviceMemory?: number })
      : undefined;
  const hw = options?.hardwareConcurrency ?? nav?.hardwareConcurrency;
  const mem = options?.deviceMemoryGb ?? nav?.deviceMemory;
  const hasEnoughCores = typeof hw === 'number' && Number.isFinite(hw) && hw >= 6;
  const hasEnoughRam = mem === undefined || !Number.isFinite(mem) || mem >= 6;
  return hasEnoughCores && hasEnoughRam ? 3 : DEFAULT_ANDROID_COMPRESSION_CONCURRENCY;
}

export function computeBase64DecodedByteLength(base64: string): number {
  if (!base64) return 0;
  const hasWhitespace = /[\s\r\n]/.test(base64);
  const compact = hasWhitespace ? base64.replace(/\s+/g, '') : base64;
  if (!compact) return 0;
  let padding = 0;
  if (compact.endsWith('==')) padding = 2;
  else if (compact.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function yieldToUi(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof window !== 'undefined') {
      window.setTimeout(resolve, 0);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

class AndroidAudioCompressor implements AudioCompressor {
  readonly name = 'android-mediacodec-audio';
  readonly maxConcurrent: number;
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrent = resolveDefaultAndroidCompressionConcurrency()) {
    this.maxConcurrent = Math.max(1, Math.min(3, Math.floor(maxConcurrent)));
  }

  private async runBounded<T>(
    signal: AbortSignal | undefined,
    task: (queueWaitMs: number) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
    }
    const waitStartedAt = Date.now();
    if (this.activeCount >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(grantSlot);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new DOMException('Đã hủy nén âm thanh.', 'AbortError'));
        };
        const grantSlot = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(grantSlot);
      });
    }
    if (signal?.aborted) {
      throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
    }
    this.activeCount += 1;
    const queueWaitMs = Date.now() - waitStartedAt;
    try {
      return await task(queueWaitMs);
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
      const nextWaiter = this.waiters.shift();
      nextWaiter?.();
    }
  }

  private async buildPackagedChunk(
    res: {
      compressed: boolean;
      base64?: string;
      mimeType?: string;
      extension?: string;
      durationMs?: number;
      sampleRate?: number;
      bitrateKbps?: number;
      reason?: string;
    },
    codec: 'opus' | 'aac',
    fallbackSampleRate: number,
    fallbackBitrateKbps: number,
    fallbackDurationMs: number,
    timing?: { queueWaitMs?: number; encodeDurationMs?: number; includeBlob?: boolean; signal?: AbortSignal },
  ): Promise<PackagedAudioChunk> {
    if (!res.compressed || !res.base64) {
      throw new Error(res.reason || `Android MediaCodec không trả về dữ liệu ${codec.toUpperCase()}.`);
    }
    const expectedExt = codec === 'opus' ? 'ogg' : 'm4a';
    if ((res.extension || '').toLowerCase() !== expectedExt) {
      throw new Error(`Định dạng đầu ra ${codec.toUpperCase()} không hợp lệ: ${res.extension || 'không xác định'}.`);
    }
    const includeBlob = timing?.includeBlob !== false;
    const mimeType = res.mimeType || (codec === 'opus' ? 'audio/ogg' : 'audio/mp4');
    let sizeBytes = 0;
    let blob: Blob;
    if (includeBlob) {
      const bytes = await decodeBase64ToBytesAsync(res.base64, timing?.signal);
      if (codec === 'opus') {
        if (bytes.byteLength < 28 || readAscii(bytes, 0, 4) !== 'OggS') {
          throw new Error('Đầu ra MediaMuxer rỗng hoặc không phải tệp Ogg Opus hợp lệ.');
        }
      } else if (bytes.byteLength < 16 || readAscii(bytes, 4, 4) !== 'ftyp') {
        throw new Error('Đầu ra MediaMuxer rỗng hoặc không phải tệp MP4/M4A hợp lệ.');
      }
      sizeBytes = bytes.byteLength;
      blob = new Blob(
        [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
        { type: mimeType },
      );
    } else {
      sizeBytes = computeBase64DecodedByteLength(res.base64);
      const headerSample = res.base64.slice(0, 40).replace(/\s+/g, '').slice(0, 24);
      const headerBytes = base64ToUint8Array(headerSample);
      if (codec === 'opus') {
        if (sizeBytes < 28 || readAscii(headerBytes, 0, 4) !== 'OggS') {
          throw new Error('Đầu ra MediaMuxer rỗng hoặc không phải tệp Ogg Opus hợp lệ.');
        }
      } else if (sizeBytes < 16 || readAscii(headerBytes, 4, 4) !== 'ftyp') {
        throw new Error('Đầu ra MediaMuxer rỗng hoặc không phải tệp MP4/M4A hợp lệ.');
      }
      blob = new Blob([], { type: mimeType });
    }

    const sampleRate = res.sampleRate || fallbackSampleRate;
    const bitrateKbps = res.bitrateKbps || fallbackBitrateKbps;
    const durationMs = res.durationMs && res.durationMs > 0 ? res.durationMs : fallbackDurationMs;

    return {
      blob,
      base64: res.base64,
      mimeType,
      extension: expectedExt,
      durationMs,
      sizeBytes,
      ...(timing?.queueWaitMs !== undefined ? { queueWaitMs: timing.queueWaitMs } : {}),
      ...(timing?.encodeDurationMs !== undefined ? { encodeDurationMs: timing.encodeDurationMs } : {}),
      audioFormat: {
        container: expectedExt,
        mimeType,
        codec: codec === 'opus' ? 'opus' : 'aac-lc',
        channels: 1,
        sampleRate,
        bitrateKbps,
      },
    };
  }

  async compress(input: {
    wavBytes: Uint8Array;
    sampleRate: number;
    durationMs: number;
    targetBitrateKbps: number;
    targetCodec?: 'opus' | 'aac';
    fallbackBitrateKbps?: number;
    includeBlob?: boolean;
    signal?: AbortSignal;
  }): Promise<PackagedAudioChunk | null> {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      return null;
    }
    if (input.signal?.aborted) {
      throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
    }

    return this.runBounded(input.signal, async (queueWaitMs) => {
      const compressionStartedAt = Date.now();
      if (queueWaitMs > 500) {
        log.tts('audiobook.compress.queue.wait', {
          queueWaitMs,
          audioBytes: input.wavBytes.byteLength,
          targetCodec: input.targetCodec ?? 'opus',
          targetBitrateKbps: input.targetBitrateKbps,
        });
      }
      const wavBase64 = await encodeBytesToBase64Async(input.wavBytes, input.signal);
      if (input.wavBytes.byteLength > 2 * 1024 * 1024) {
        await yieldToUi();
      }
      const preferOpus = (input.targetCodec ?? 'opus') === 'opus';

      if (preferOpus) {
        const opusRequestId = `opus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        const onOpusAbort = () => {
          void EbookFolderPicker.cancelAudioCompression({ requestId: opusRequestId }).catch((error) => {
            log.error('[AudioPackager] Không thể gửi yêu cầu hủy nén Opus:', error);
          });
        };
        input.signal?.addEventListener('abort', onOpusAbort, { once: true });
        try {
          const nativeOpusStartedAt = Date.now();
          const res = await awaitWithAbortSignal(EbookFolderPicker.compressAudioToOpus({
            requestId: opusRequestId,
            base64: wavBase64,
            mimeType: 'audio/wav',
            sampleRate: input.sampleRate,
            channels: 1,
            bitrateKbps: input.targetBitrateKbps,
          }), input.signal);
          if (input.signal?.aborted) {
            throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
          }
          const opusElapsedMs = Date.now() - nativeOpusStartedAt;
          const packagedOpus = await this.buildPackagedChunk(
            res,
            'opus',
            input.sampleRate,
            input.targetBitrateKbps,
            input.durationMs,
            {
              queueWaitMs,
              encodeDurationMs: Date.now() - compressionStartedAt,
              includeBlob: input.includeBlob,
              signal: input.signal,
            },
          );
          if (opusElapsedMs > getSlowCompressionThresholdMs(input.wavBytes.byteLength)) {
            log.tts('audiobook.compress.native.slow', {
              codec: 'opus',
              elapsedMs: opusElapsedMs,
              queueWaitMs,
              audioBytes: input.wavBytes.byteLength,
              bitrateKbps: input.targetBitrateKbps,
            });
          }
          return packagedOpus;
        } catch (opusError) {
          if (input.signal?.aborted || (opusError instanceof Error && opusError.name === 'AbortError')) {
            throw opusError;
          }
          log.warn('[AudioPackager] Opus không khả dụng hoặc nén lỗi, chuyển sang AAC-LC dự phòng:', opusError);
        } finally {
          input.signal?.removeEventListener('abort', onOpusAbort);
        }
      }

      if (input.signal?.aborted) {
        throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
      }

      const aacStartedAt = Date.now();
      const aacBitrateKbps = preferOpus
        ? (input.fallbackBitrateKbps ?? Math.min(64, Math.max(32, Math.round(input.targetBitrateKbps * 1.5))))
        : input.targetBitrateKbps;
      const aacRequestId = `aac-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const onAacAbort = () => {
        void EbookFolderPicker.cancelAudioCompression({ requestId: aacRequestId }).catch((error) => {
          log.error('[AudioPackager] Không thể gửi yêu cầu hủy nén AAC:', error);
        });
      };
      input.signal?.addEventListener('abort', onAacAbort, { once: true });
      try {
        const res = await awaitWithAbortSignal(EbookFolderPicker.compressAudioToM4a({
          requestId: aacRequestId,
          base64: wavBase64,
          mimeType: 'audio/wav',
          sampleRate: input.sampleRate,
          channels: 1,
          bitrateKbps: aacBitrateKbps,
        }), input.signal);
        if (input.signal?.aborted) {
          throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
        }
        const aacElapsedMs = Date.now() - aacStartedAt;
        const packagedAac = await this.buildPackagedChunk(
          res,
          'aac',
          input.sampleRate,
          aacBitrateKbps,
          input.durationMs,
          {
            queueWaitMs,
            encodeDurationMs: Date.now() - compressionStartedAt,
            includeBlob: input.includeBlob,
            signal: input.signal,
          },
        );
        if (aacElapsedMs > getSlowCompressionThresholdMs(input.wavBytes.byteLength)) {
          log.tts('audiobook.compress.native.slow', {
            codec: 'aac',
            elapsedMs: aacElapsedMs,
            queueWaitMs,
            audioBytes: input.wavBytes.byteLength,
            bitrateKbps: aacBitrateKbps,
          });
        }
        return packagedAac;
      } finally {
        input.signal?.removeEventListener('abort', onAacAbort);
      }
    });
  }
}

function extensionFromMimeType(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('ogg') || lower.includes('opus')) return 'ogg';
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'wav';
}

const packagedBlobCache = new WeakMap<Blob, Map<string, PackagedAudioChunk>>();

export class AudioPackager {
  constructor(
    private readonly compressor: AudioCompressor | null = new AndroidAudioCompressor(),
  ) {}

  async packageBlob(
    sourceBlob: Blob,
    options?: {
      targetBitrateKbps?: number;
      targetCodec?: 'opus' | 'aac';
      fallbackBitrateKbps?: number;
      includeBlob?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<PackagedAudioChunk> {
    if (options?.signal?.aborted) {
      throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
    }
    const includeBlob = options?.includeBlob !== false;
    const targetCodec = options?.targetCodec ?? 'opus';
    const bitrateKbps = options?.targetBitrateKbps ?? AUDIOBOOK_SPEECH_PROFILE.bitrateKbps;
    const fallbackBitrateKbps = options?.fallbackBitrateKbps ?? bitrateKbps;
    const cacheKey = `${targetCodec}:${bitrateKbps}`;
    const isDefaultOrNoCompressor =
      !this.compressor ||
      this.compressor.name === 'android-mediacodec-audio' ||
      this.compressor.name === 'android-mediacodec-aac';
    if (isDefaultOrNoCompressor) {
      const cachedMap = packagedBlobCache.get(sourceBlob);
      const cachedPackaged = cachedMap?.get(cacheKey);
      if (cachedPackaged && (!includeBlob || cachedPackaged.blob.size > 0)) {
        return cachedPackaged;
      }
      // If blob was already packaged into matching OGG/Opus or M4A/AAC container, return without re-compressing
      if (sourceBlob.type.toLowerCase().includes('ogg') && targetCodec === 'opus' && cachedMap?.size) {
        const existingOgg = Array.from(cachedMap.values()).find(
          (item) => item.extension === 'ogg' && (!includeBlob || item.blob.size > 0),
        );
        if (existingOgg) return existingOgg;
      }
    }
    const sourceExt = extensionFromMimeType(sourceBlob.type);
    const isAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
    let rawBuffer: ArrayBuffer | null = await sourceBlob.arrayBuffer();
    if (options?.signal?.aborted) {
      throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
    }
    let rawBytes: Uint8Array | null = new Uint8Array(rawBuffer);
    const normalized = normalizeWavBytesToCompactMono(rawBytes, sourceBlob.type || 'audio/wav');
    if (normalized.isPcmWav) {
      // normalized.wavBytes owns its compact copy; drop source PCM bytes immediately to ease GC pressure.
      rawBuffer = null;
      rawBytes = null;
    }
    if (normalized.isPcmWav && normalized.durationMs <= 0) {
      throw new Error('Dữ liệu PCM không chứa mẫu audio hợp lệ.');
    }

    const shouldTryCompressor =
      isAndroid ||
      Boolean(
        this.compressor &&
        this.compressor.name !== 'android-mediacodec-audio' &&
        this.compressor.name !== 'android-mediacodec-aac',
      );
    let fallbackReason: string | undefined;
    if (normalized.isPcmWav && shouldTryCompressor) {
      try {
        if (!this.compressor) {
          throw new Error('Thiếu bộ nén MediaCodec trên Android.');
        }
        if (normalized.wavBytes.byteLength > 2 * 1024 * 1024) {
          await yieldToUi();
        }
        const compressed = await this.compressor.compress({
          wavBytes: normalized.wavBytes,
          sampleRate: normalized.sampleRate,
          durationMs: normalized.durationMs,
          targetBitrateKbps: bitrateKbps,
          targetCodec,
          fallbackBitrateKbps,
          includeBlob,
          signal: options?.signal,
        });
        if (compressed) {
          if (includeBlob && compressed.blob.size > 0) {
            const cacheMap = packagedBlobCache.get(compressed.blob) || new Map<string, PackagedAudioChunk>();
            cacheMap.set(cacheKey, compressed);
            packagedBlobCache.set(compressed.blob, cacheMap);
          }
          return compressed;
        }
        throw new Error('Bộ nén âm thanh không trả về dữ liệu đầu ra.');
      } catch (error) {
        if (options?.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        fallbackReason = error instanceof Error ? error.message : String(error);
        if (isAndroid) {
          log.error('[AudioPackager] Nén Opus/AAC thất bại; dùng WAV dự phòng:', error);
        }
      }
    }

    if (
      isAndroid &&
      !normalized.isPcmWav &&
      !normalized.isWavContainer &&
      sourceExt !== 'm4a' &&
      sourceExt !== 'ogg' &&
      sourceExt !== 'mp3'
    ) {
      throw new Error(
        'Định dạng audio hiện tại không phải PCM/WAV, OGG, MP3 hoặc M4A; không thể tạo tệp dự phòng an toàn.',
      );
    }

    if (options?.signal?.aborted) {
      throw new DOMException('Đã hủy nén âm thanh.', 'AbortError');
    }

    if (normalized.isPcmWav) {
      const wavBase64 = await encodeBytesToBase64Async(normalized.wavBytes, options?.signal);
      const effectiveBitrateKbps = Math.round((normalized.sampleRate * 16) / 1000);
      return {
        blob: includeBlob
          ? new Blob(
              [normalized.wavBytes.buffer.slice(normalized.wavBytes.byteOffset, normalized.wavBytes.byteOffset + normalized.wavBytes.byteLength) as ArrayBuffer],
              { type: 'audio/wav' },
            )
          : new Blob([], { type: 'audio/wav' }),
        base64: wavBase64,
        mimeType: 'audio/wav',
        extension: 'wav',
        durationMs: normalized.durationMs,
        sizeBytes: normalized.wavBytes.byteLength,
        ...(fallbackReason ? { fallbackReason } : {}),
        audioFormat: {
          container: 'wav',
          mimeType: 'audio/wav',
          codec: normalized.isPcmWav ? 'pcm-s16le' : 'source',
          channels: normalized.channels,
          sampleRate: normalized.sampleRate,
          bitrateKbps: effectiveBitrateKbps,
        },
      };
    }

    const extension = sourceExt;
    const mimeType = sourceBlob.type || (extension === 'ogg' ? 'audio/ogg' : extension === 'mp3' ? 'audio/mpeg' : 'audio/wav');
    const fallbackBytes = rawBytes || normalized.wavBytes;
    const base64 = await encodeBytesToBase64Async(fallbackBytes, options?.signal);
    const effectiveDurationMs =
      normalized.durationMs > 0
        ? normalized.durationMs
        : extension === 'ogg'
          ? readOggOpusDurationMs(fallbackBytes, bitrateKbps)
          : extension === 'm4a'
            ? readMp4DurationMs(fallbackBytes, bitrateKbps)
            : 0;
    const packagedResult: PackagedAudioChunk = {
      blob: sourceBlob,
      base64,
      mimeType,
      extension,
      durationMs: effectiveDurationMs,
      sizeBytes: fallbackBytes.byteLength,
      ...(fallbackReason ? { fallbackReason } : {}),
      audioFormat: {
        container: extension,
        mimeType,
        codec: extension === 'mp3' ? 'mp3' : extension === 'ogg' ? 'opus' : extension === 'm4a' ? 'aac-lc' : 'source',
        channels: normalized.channels,
        sampleRate: normalized.sampleRate,
        bitrateKbps,
      },
    };
    if (isDefaultOrNoCompressor) {
      const cacheMap = packagedBlobCache.get(sourceBlob) || new Map<string, PackagedAudioChunk>();
      cacheMap.set(cacheKey, packagedResult);
      packagedBlobCache.set(sourceBlob, cacheMap);
    }
    return packagedResult;
  }
}

export const defaultAudioPackager = new AudioPackager();
