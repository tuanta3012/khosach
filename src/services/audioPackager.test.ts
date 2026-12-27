import assert from 'node:assert/strict';
import test from 'node:test';
import { shapeMonoPcm16SpeechBoundaries } from './audioPackager';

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
