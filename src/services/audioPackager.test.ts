import assert from 'node:assert/strict';
import test from 'node:test';
import { shapeMonoPcm16SpeechBoundaries } from './audioPackager';

test('shapeMonoPcm16SpeechBoundaries trims excess leading/trailing dead air and applies edge fades', () => {
  const sampleRate = 24_000;
  const totalSamples = sampleRate * 2; // 2.0s clip (>= 0.5s trim threshold)
  const pcm = new Uint8Array(totalSamples * 2);
  const view = new DataView(pcm.buffer);

  // Leading silence: 0..600ms (0), Audible body: 600ms..1300ms (amplitude 10000), Trailing silence: 1300ms..2000ms (0)
  const bodyStart = Math.round(sampleRate * 0.6);
  const bodyEnd = Math.round(sampleRate * 1.3);
  for (let i = bodyStart; i < bodyEnd; i += 1) {
    view.setInt16(i * 2, 10_000, true);
  }

  const shaped = shapeMonoPcm16SpeechBoundaries(pcm, sampleRate);
  const outSamples = shaped.byteLength / 2;
  const outView = new DataView(shaped.buffer, shaped.byteOffset, shaped.byteLength);

  // Kept lead: 50ms + body: 700ms + kept trail: 120ms = ~870ms (20,880 samples)
  const expectedSamples = Math.round(sampleRate * 0.05) + (bodyEnd - bodyStart) + Math.round(sampleRate * 0.12);
  assert.equal(outSamples, expectedSamples);

  // Audible body remains intact in the middle
  const midIdx = Math.round(sampleRate * 0.4);
  assert.equal(outView.getInt16(midIdx * 2, true), 10_000);

  // Immediate ends remain zero (inside kept lead/trail and fade)
  assert.equal(outView.getInt16(0, true), 0);
  assert.equal(outView.getInt16((outSamples - 1) * 2, true), 0);
});

test('shapeMonoPcm16SpeechBoundaries applies gentle 8ms fade-in and 12ms fade-out on audible edges', () => {
  const sampleRate = 24_000;
  const totalSamples = Math.round(sampleRate * 0.2); // short 200ms clip -> no silence trim, only edge fades
  const pcm = new Uint8Array(totalSamples * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < totalSamples; i += 1) {
    view.setInt16(i * 2, 10_000, true);
  }

  const shaped = shapeMonoPcm16SpeechBoundaries(pcm, sampleRate);
  const outView = new DataView(shaped.buffer, shaped.byteOffset, shaped.byteLength);

  assert.equal(shaped.byteLength, pcm.byteLength);
  // First sample ramped down sharply vs mid sample
  assert.ok(outView.getInt16(0, true) < 200);
  // Last sample ramped to zero
  assert.equal(outView.getInt16((totalSamples - 1) * 2, true), 0);
  // Mid sample preserved at full amplitude
  assert.equal(outView.getInt16(Math.floor(totalSamples / 2) * 2, true), 10_000);
});
