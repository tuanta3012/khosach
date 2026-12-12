import { Capacitor } from '@capacitor/core';
import { EbookFolderPicker } from '@khosach/ebook-folder-picker';

export interface AudioBookAudioFormat {
  container: 'm4a' | 'wav' | string;
  mimeType: string;
  codec: string;
  channels: 1;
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
}

export interface AudioCompressor {
  readonly name: string;
  compress(input: {
    wavBytes: Uint8Array;
    sampleRate: number;
    durationMs: number;
    targetBitrateKbps: number;
  }): Promise<PackagedAudioChunk | null>;
}

export const AUDIOBOOK_SPEECH_PROFILE = {
  channels: 1 as const,
  sampleRate: 24_000,
  bitrateKbps: 56,
  preferredContainer: 'm4a' as const,
  fallbackContainer: 'wav' as const,
};

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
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

export function createMonoWavBytesFromPcm16(
  pcmBytes: Uint8Array,
  sampleRate: number,
  channels = 1,
): { wavBytes: Uint8Array; sampleRate: number; durationMs: number } {
  const safeRate = Math.max(8000, Math.round(sampleRate || AUDIOBOOK_SPEECH_PROFILE.sampleRate));
  const safeChannels = Math.max(1, Math.round(channels || 1));

  let monoPcm: Uint8Array;
  if (safeChannels === 1) {
    const aligned = pcmBytes.byteLength & ~1;
    monoPcm = pcmBytes.subarray(0, aligned);
  } else {
    const frameBytes = safeChannels * 2;
    const frameCount = Math.floor(pcmBytes.byteLength / frameBytes);
    monoPcm = new Uint8Array(frameCount * 2);
    const srcView = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, frameCount * frameBytes);
    const dstView = new DataView(monoPcm.buffer);
    for (let frame = 0; frame < frameCount; frame += 1) {
      let sum = 0;
      for (let ch = 0; ch < safeChannels; ch += 1) {
        sum += srcView.getInt16(frame * frameBytes + ch * 2, true);
      }
      const avg = Math.max(-32768, Math.min(32767, Math.round(sum / safeChannels)));
      dstView.setInt16(frame * 2, avg, true);
    }
  }

  const dataLen = monoPcm.byteLength;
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
  wavBytes.set(monoPcm, 44);

  const sampleCount = dataLen / 2;
  const durationMs = Math.max(0, Math.round((sampleCount * 1000) / safeRate));
  return { wavBytes, sampleRate: safeRate, durationMs };
}

export function normalizeWavBytesToCompactMono(
  bytes: Uint8Array,
  mimeType = 'audio/wav',
): {
  isPcmWav: boolean;
  wavBytes: Uint8Array;
  sampleRate: number;
  durationMs: number;
} {
  const mimeInfo = parseAudioMimeParams(mimeType);
  if (mimeInfo.isRawL16) {
    const normalized = createMonoWavBytesFromPcm16(bytes, mimeInfo.sampleRate, mimeInfo.channels);
    return { isPcmWav: true, ...normalized };
  }

  const isRiffWav =
    bytes.byteLength >= 44 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WAVE';
  if (!isRiffWav) {
    return {
      isPcmWav: false,
      wavBytes: bytes,
      sampleRate: mimeInfo.sampleRate,
      durationMs: 0,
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
    pos += 8 + paddedSize;
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || !foundData) {
    return {
      isPcmWav: false,
      wavBytes: bytes,
      sampleRate,
      durationMs: 0,
    };
  }

  const pcmSlice = bytes.subarray(dataOffset, dataOffset + dataLength);
  const normalized = createMonoWavBytesFromPcm16(pcmSlice, sampleRate, channels);
  return { isPcmWav: true, ...normalized };
}

class AndroidAacAudioCompressor implements AudioCompressor {
  readonly name = 'android-mediacodec-aac';

  async compress(input: {
    wavBytes: Uint8Array;
    sampleRate: number;
    durationMs: number;
    targetBitrateKbps: number;
  }): Promise<PackagedAudioChunk | null> {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
      return null;
    }
    const wavBase64 = uint8ArrayToBase64(input.wavBytes);
    const res = await EbookFolderPicker.compressAudioToM4a({
      base64: wavBase64,
      mimeType: 'audio/wav',
      sampleRate: input.sampleRate,
      channels: 1,
      bitrateKbps: input.targetBitrateKbps,
    });
    if (!res.compressed || !res.base64) {
      return null;
    }
    const bytes = base64ToUint8Array(res.base64);
    const mimeType = res.mimeType || 'audio/mp4';
    const extension = res.extension || 'm4a';
    const sampleRate = res.sampleRate || input.sampleRate;
    const bitrateKbps = res.bitrateKbps || input.targetBitrateKbps;
    const durationMs = res.durationMs && res.durationMs > 0 ? res.durationMs : input.durationMs;

    return {
      blob: new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: mimeType }),
      base64: res.base64,
      mimeType,
      extension,
      durationMs,
      sizeBytes: bytes.byteLength,
      audioFormat: {
        container: extension,
        mimeType,
        codec: 'aac-lc',
        channels: 1,
        sampleRate,
        bitrateKbps,
      },
    };
  }
}

function extensionFromMimeType(mimeType: string): string {
  const lower = (mimeType || '').toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('ogg')) return 'ogg';
  return 'wav';
}

export class AudioPackager {
  constructor(
    private readonly compressor: AudioCompressor | null = new AndroidAacAudioCompressor(),
  ) {}

  async packageBlob(
    sourceBlob: Blob,
    options?: { targetBitrateKbps?: number },
  ): Promise<PackagedAudioChunk> {
    const bitrateKbps = options?.targetBitrateKbps ?? AUDIOBOOK_SPEECH_PROFILE.bitrateKbps;
    const rawBuffer = await sourceBlob.arrayBuffer();
    const rawBytes = new Uint8Array(rawBuffer);
    const normalized = normalizeWavBytesToCompactMono(rawBytes, sourceBlob.type || 'audio/wav');

    if (normalized.isPcmWav && this.compressor) {
      try {
        const compressed = await this.compressor.compress({
          wavBytes: normalized.wavBytes,
          sampleRate: normalized.sampleRate,
          durationMs: normalized.durationMs,
          targetBitrateKbps: bitrateKbps,
        });
        if (compressed) {
          return compressed;
        }
      } catch {
        // Fallback smoothly to compact mono WAV if native compressor is unavailable
      }
    }

    if (normalized.isPcmWav) {
      const wavBase64 = uint8ArrayToBase64(normalized.wavBytes);
      const effectiveBitrateKbps = Math.round((normalized.sampleRate * 16) / 1000);
      return {
        blob: new Blob(
          [normalized.wavBytes.buffer.slice(normalized.wavBytes.byteOffset, normalized.wavBytes.byteOffset + normalized.wavBytes.byteLength) as ArrayBuffer],
          { type: 'audio/wav' },
        ),
        base64: wavBase64,
        mimeType: 'audio/wav',
        extension: 'wav',
        durationMs: normalized.durationMs,
        sizeBytes: normalized.wavBytes.byteLength,
        audioFormat: {
          container: 'wav',
          mimeType: 'audio/wav',
          codec: 'pcm-s16le',
          channels: 1,
          sampleRate: normalized.sampleRate,
          bitrateKbps: effectiveBitrateKbps,
        },
      };
    }

    const extension = extensionFromMimeType(sourceBlob.type);
    const mimeType = sourceBlob.type || 'audio/wav';
    const base64 = uint8ArrayToBase64(rawBytes);
    return {
      blob: sourceBlob,
      base64,
      mimeType,
      extension,
      durationMs: normalized.durationMs,
      sizeBytes: rawBytes.byteLength,
      audioFormat: {
        container: extension,
        mimeType,
        codec: extension === 'm4a' ? 'aac-lc' : 'source',
        channels: 1,
        sampleRate: normalized.sampleRate,
        bitrateKbps,
      },
    };
  }
}

export const defaultAudioPackager = new AudioPackager();
