import assert from 'node:assert/strict';
import test from 'node:test';
import { SpeechPcmLeveler } from './speechAudioLeveler';

function computeRms(samples: Float32Array, start = 0, end = samples.length): number {
  let sumSq = 0;
  const count = Math.max(1, end - start);
  for (let i = start; i < end; i += 1) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / count);
}

function makeSine(sampleRate: number, durationSec: number, amplitude: number, freqHz = 220): Float32Array {
  const len = Math.round(sampleRate * durationSec);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

test('SpeechPcmLeveler smoothly boosts quiet speech toward target RMS without NaN or clipping', () => {
  const sampleRate = 24000;
  const leveler = new SpeechPcmLeveler({ sampleRate });
  const quiet = makeSine(sampleRate, 2.0, 0.05);
  const inputRms = computeRms(quiet);
  leveler.processFloat32InPlace(quiet);

  // Measure second half after AGC converges smoothly
  const settledRms = computeRms(quiet, sampleRate, quiet.length);
  assert.ok(settledRms > inputRms * 1.4, `Expected quiet RMS (${inputRms}) to be boosted, got ${settledRms}`);
  assert.ok(settledRms <= 0.25, `Expected settled RMS to remain balanced, got ${settledRms}`);
  for (let i = 0; i < quiet.length; i += 1) {
    assert.ok(Number.isFinite(quiet[i]));
    assert.ok(Math.abs(quiet[i]) <= 0.82);
  }
});

test('SpeechPcmLeveler attenuates hot voice and clamps sudden +12dB spikes below ceiling', () => {
  const sampleRate = 24000;
  const leveler = new SpeechPcmLeveler({ sampleRate, ceiling: 0.74 });
  const signal = makeSine(sampleRate, 1.5, 0.18);
  // Inject a sudden loud exclamation burst (+12dB / full-scale blast) in middle
  for (let i = Math.floor(sampleRate * 0.6); i < Math.floor(sampleRate * 0.85); i += 1) {
    signal[i] = 0.96 * Math.sin((2 * Math.PI * 330 * i) / sampleRate);
  }

  leveler.processFloat32InPlace(signal);

  let maxAbs = 0;
  for (let i = Math.floor(sampleRate * 0.6) + 240; i < Math.floor(sampleRate * 0.85); i += 1) {
    const abs = Math.abs(signal[i]);
    if (abs > maxAbs) maxAbs = abs;
  }
  assert.ok(maxAbs <= 0.82, `Expected transient limiter to tame sudden burst, maxAbs=${maxAbs}`);
});

test('SpeechPcmLeveler noise gate holds gain steady across silent pauses without amplifying background hiss', () => {
  const sampleRate = 24000;
  const leveler = new SpeechPcmLeveler({ sampleRate });
  const speechThenSilence = new Float32Array(sampleRate * 2);
  const normalTone = makeSine(sampleRate, 1.0, 0.21);
  speechThenSilence.set(normalTone, 0);
  // Second second is near-silent noise floor (~0.002 RMS)
  for (let i = sampleRate; i < speechThenSilence.length; i += 1) {
    speechThenSilence[i] = 0.002 * ((i % 5) - 2);
  }

  leveler.processFloat32InPlace(speechThenSilence);
  const gainAfterSpeechAndSilence = leveler.getCurrentAgcGain();
  // Gain after a normal 0.21 amp (~0.148 RMS) tone should stay ~1.0 instead of pumping up to maxGain (1.85) during silence
  assert.ok(
    gainAfterSpeechAndSilence < 1.15,
    `Expected silence noise gate to prevent AGC pump, got gain=${gainAfterSpeechAndSilence}`,
  );
});
