import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AudioPackager,
  computeBase64DecodedByteLength,
  createMonoWavBytesFromPcm16,
  resolveDefaultAndroidCompressionConcurrency,
  shapeMonoPcm16SpeechBoundaries,
  uint8ArrayToBase64,
} from './audioPackager';

test('shapeMonoPcm16SpeechBoundaries trims only excessive leading dead air, preserves 100% of natural trailing audio, and appends 160ms silent cushion', () => {
  const sampleRate = 24_000;
  const totalSamples = sampleRate * 2; // 2.0s clip (>= 0.5s trim threshold)
  const pcm = new Uint8Array(totalSamples * 2);
  const view = new DataView(pcm.buffer);

  // Leading silence: 0..600ms (0), Audible body: 600ms..1300ms (10000), Soft trailing breath: 1300ms..1500ms (50), Trailing zeros: 1500ms..2000ms (0)
  const bodyStart = Math.round(sampleRate * 0.6);
  const bodyEnd = Math.round(sampleRate * 1.3);
  const breathEnd = Math.round(sampleRate * 1.5);
  for (let i = bodyStart; i < bodyEnd; i += 1) {
    view.setInt16(i * 2, 10_000, true);
  }
  for (let i = bodyEnd; i < breathEnd; i += 1) {
    view.setInt16(i * 2, 50, true);
  }

  const shaped = shapeMonoPcm16SpeechBoundaries(pcm, sampleRate);
  const outSamples = shaped.byteLength / 2;
  const outView = new DataView(shaped.buffer, shaped.byteOffset, shaped.byteLength);

  // Kept lead: 80ms + full remainder from bodyStart..totalSamples (1400ms) + 160ms zero-PCM cushion = 1640ms
  const keptLead = Math.round(sampleRate * 0.08);
  const keptBodyAndTrail = totalSamples - bodyStart;
  const padSamples = Math.round(sampleRate * 0.16);
  assert.equal(outSamples, keptLead + keptBodyAndTrail + padSamples);

  // Soft trailing breath below old 96 threshold is preserved intact!
  const breathSampleIdx = keptLead + (bodyEnd - bodyStart) + 100;
  assert.equal(outView.getInt16(breathSampleIdx * 2, true), 50);

  // Immediate ends remain zero (inside kept lead and 160ms silent cushion)
  assert.equal(outView.getInt16(0, true), 0);
  assert.equal(outView.getInt16((outSamples - 1) * 2, true), 0);
});

test('shapeMonoPcm16SpeechBoundaries leaves final original samples unattenuated and appends 4ms de-click decay plus 160ms zero cushion', () => {
  const sampleRate = 24_000;
  const totalSamples = Math.round(sampleRate * 0.2); // 200ms tight clip ending at full amplitude 10000
  const pcm = new Uint8Array(totalSamples * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < totalSamples; i += 1) {
    view.setInt16(i * 2, 10_000, true);
  }

  const shaped = shapeMonoPcm16SpeechBoundaries(pcm, sampleRate);
  const outView = new DataView(shaped.buffer, shaped.byteOffset, shaped.byteLength);
  const declickSamples = Math.round(sampleRate * 0.004);
  const padSamples = Math.round(sampleRate * 0.16);

  assert.equal(shaped.byteLength, (totalSamples + declickSamples + padSamples) * 2);
  // First sample ramped smoothly via 8ms fade-in
  assert.ok(outView.getInt16(0, true) < 200);
  // The VERY LAST original spoken sample is 100% preserved (not dimmed by in-place fade-out!)
  assert.equal(outView.getInt16((totalSamples - 1) * 2, true), 10_000);
  // External 4ms de-click ramp decays smoothly toward zero
  assert.ok(outView.getInt16(totalSamples * 2, true) < 10_000);
  assert.equal(outView.getInt16((totalSamples + declickSamples - 1) * 2, true), 0);
  // Trailing 160ms silent cushion ends cleanly at zero
  assert.equal(outView.getInt16((totalSamples + declickSamples + padSamples - 1) * 2, true), 0);
});

test('createMonoWavBytesFromPcm16 writes valid RIFF/WAVE header matching shapeMonoPcm16SpeechBoundaries payload', () => {
  const sampleRate = 24_000;
  const totalSamples = Math.round(sampleRate * 0.8);
  const pcm = new Uint8Array(totalSamples * 2);
  const view = new DataView(pcm.buffer);
  for (let i = Math.round(sampleRate * 0.35); i < totalSamples; i += 1) {
    view.setInt16(i * 2, 4_200, true);
  }
  const shaped = shapeMonoPcm16SpeechBoundaries(pcm, sampleRate);
  const wavResult = createMonoWavBytesFromPcm16(pcm, sampleRate, 1);

  assert.equal(wavResult.wavBytes.byteLength, 44 + shaped.byteLength);
  assert.deepEqual(wavResult.wavBytes.subarray(44), shaped);
  const headerView = new DataView(wavResult.wavBytes.buffer);
  assert.equal(headerView.getUint32(4, true), 36 + shaped.byteLength);
  assert.equal(headerView.getUint32(40, true), shaped.byteLength);
});

test('resolveDefaultAndroidCompressionConcurrency enables 3 MediaCodec slots only on 6+ core and 6GB+ devices', () => {
  assert.equal(resolveDefaultAndroidCompressionConcurrency({ hardwareConcurrency: 8, deviceMemoryGb: 8 }), 3);
  assert.equal(resolveDefaultAndroidCompressionConcurrency({ hardwareConcurrency: 8, deviceMemoryGb: undefined }), 3);
  assert.equal(resolveDefaultAndroidCompressionConcurrency({ hardwareConcurrency: 8, deviceMemoryGb: 4 }), 2);
  assert.equal(resolveDefaultAndroidCompressionConcurrency({ hardwareConcurrency: 4, deviceMemoryGb: 8 }), 2);
});

test('computeBase64DecodedByteLength computes exact byte sizes with and without padding', () => {
  for (const len of [0, 1, 2, 3, 27, 28, 29, 1024]) {
    const sample = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) sample[i] = i & 0xff;
    const encoded = uint8ArrayToBase64(sample);
    assert.equal(computeBase64DecodedByteLength(encoded), len);
  }
});

test('AudioPackager.packageBlob with includeBlob: false skips Blob materialization while preserving sizeBytes and base64', async () => {
  const sampleRate = 24_000;
  const numSamples = 2_400;
  const wav = new Uint8Array(44 + numSamples * 2);
  const view = new DataView(wav.buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) wav[offset + i] = str.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, wav.byteLength - 8, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  const packager = new AudioPackager(null);
  const packaged = await packager.packageBlob(new Blob([wav], { type: 'audio/wav' }), {
    includeBlob: false,
  });
  assert.equal(packaged.extension, 'wav');
  assert.equal(packaged.blob.size, 0);
  assert.ok(packaged.base64.length > 0);
  assert.equal(packaged.sizeBytes, computeBase64DecodedByteLength(packaged.base64));
});
