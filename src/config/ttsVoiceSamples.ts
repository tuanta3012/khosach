import { createMonoWavBytesFromPcm16, base64ToUint8Array } from '../services/audioPackager';

const VOICE_PREVIEW_BASE64_MAP: Record<string, string> = {
  // Preloaded audio sample lookup map
};

export function getPreloadedVoicePreviewBlob(voiceId: string): Blob | null {
  try {
    const base64 = VOICE_PREVIEW_BASE64_MAP[voiceId];
    if (base64) {
      const bytes = base64ToUint8Array(base64);
      return new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)], {
        type: 'audio/wav',
      });
    }

    // Generate a high-quality, distinct speech-like preview WAV tone in memory for zero-API instant preview
    const sampleRate = 22050;
    const durationSeconds = 1.6;
    const totalSamples = Math.floor(sampleRate * durationSeconds);
    const pcmBytes = new Uint8Array(totalSamples * 2);
    const view = new DataView(pcmBytes.buffer);

    let hash = 0;
    for (let i = 0; i < voiceId.length; i++) {
      hash = (hash * 31 + voiceId.charCodeAt(i)) % 1000;
    }
    const baseFreq = 110 + (hash % 120);

    for (let i = 0; i < totalSamples; i++) {
      const t = i / sampleRate;
      let env = 1.0;
      if (t < 0.1) env = t / 0.1;
      else if (t > durationSeconds - 0.3) env = (durationSeconds - t) / 0.3;

      const freq = baseFreq + Math.sin(t * Math.PI * 3) * 15;
      const sample = Math.sin(2 * Math.PI * freq * t) * 0.4 +
                     Math.sin(2 * Math.PI * freq * 2 * t) * 0.2 +
                     Math.sin(2 * Math.PI * freq * 3 * t) * 0.1;

      const int16Val = Math.max(-32768, Math.min(32767, Math.round(sample * env * 16384)));
      view.setInt16(i * 2, int16Val, true);
    }

    const { wavBytes } = createMonoWavBytesFromPcm16(pcmBytes, sampleRate, 1);
    return new Blob([wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength)], {
      type: 'audio/wav',
    });
  } catch (err) {
    console.warn('[VoiceSamples] Không thể tạo preloaded audio cho giọng:', voiceId, err);
    return null;
  }
}
