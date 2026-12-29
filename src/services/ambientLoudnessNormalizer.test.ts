import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AmbientLoudnessCache,
  HIGH_ENERGY_RMS_CAP_COMPRESSED,
  HIGH_ENERGY_RMS_CAP_STRICT,
  MAX_BOOST_MILLIBELS,
  MAX_TRACK_GAIN,
  MIN_TRACK_GAIN,
  PEAK_HEADROOM,
  TARGET_MUSIC_RMS,
  buildLocalTrackCacheKey,
  computeNormalizedTrackGain,
  measureLoudnessMetricsFromChannels,
  selectSampleWindowStarts,
  splitPlayerVolumeAndBoost,
  type KeyValueStorageAdapter,
} from './ambientLoudnessNormalizer';

function createMemoryStorage(): KeyValueStorageAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function makeSine(sampleRate: number, durationSec: number, amplitude: number, freqHz = 220): Float32Array {
  const n = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

test('computeNormalizedTrackGain pulls loud and quiet tracks to -20 dBFS target with safe clamps', () => {
  // Loud mastered song (~ -7 dBFS RMS)
  const loudGain = computeNormalizedTrackGain({
    activeRms: 0.45,
    peak: 0.98,
    highEnergyRms: 0.55,
  });
  assert.ok(Math.abs(loudGain - TARGET_MUSIC_RMS / 0.45) < 0.01, `got ${loudGain}`);
  assert.ok(loudGain < 0.3 && loudGain >= MIN_TRACK_GAIN);

  // Quiet classical song (~ -28 dBFS RMS)
  const quietGain = computeNormalizedTrackGain({
    activeRms: 0.04,
    peak: 0.16,
    highEnergyRms: 0.06,
  });
  assert.ok(Math.abs(quietGain - TARGET_MUSIC_RMS / 0.04) < 0.01, `got ${quietGain}`);
  assert.ok(quietGain > 2.0 && quietGain <= MAX_TRACK_GAIN);

  // Extremely loud track clamped to MIN_TRACK_GAIN
  const extremeLoud = computeNormalizedTrackGain({
    activeRms: 0.9,
    peak: 1.0,
    highEnergyRms: 0.95,
  });
  assert.equal(extremeLoud, MIN_TRACK_GAIN);

  // Ultra quiet noise floor clamped to MAX_TRACK_GAIN
  const ultraQuiet = computeNormalizedTrackGain({
    activeRms: 0.005,
    peak: 0.02,
    highEnergyRms: 0.008,
  });
  assert.equal(ultraQuiet, MAX_TRACK_GAIN);
});

test('computeNormalizedTrackGain protects peak headroom and caps loud choruses more strictly without limiter', () => {
  // Peak headroom cap prevents clipping on sharp transients
  const peakLimited = computeNormalizedTrackGain({
    activeRms: 0.05,
    peak: 0.85,
    highEnergyRms: 0.07,
  });
  assert.ok(Math.abs(peakLimited - PEAK_HEADROOM / 0.85) < 0.001, `got ${peakLimited}`);

  // Track with mild body RMS but very loud chorus P92
  const dynamicMetrics = {
    activeRms: 0.06,
    peak: 0.35,
    highEnergyRms: 0.25,
  };
  const withLimiter = computeNormalizedTrackGain(dynamicMetrics, true);
  const withoutLimiter = computeNormalizedTrackGain(dynamicMetrics, false);
  assert.ok(Math.abs(withLimiter - HIGH_ENERGY_RMS_CAP_COMPRESSED / 0.25) < 0.001);
  assert.ok(Math.abs(withoutLimiter - HIGH_ENERGY_RMS_CAP_STRICT / 0.25) < 0.001);
  assert.ok(withoutLimiter < withLimiter);
});

test('measureLoudnessMetricsFromChannels ignores long silent intros/outros and detects loud spikes', () => {
  const sr = 8000;
  const silence = new Float32Array(sr * 2);
  const body = makeSine(sr, 4, 0.2); // RMS ~ 0.1414
  const spike = makeSine(sr, 1.2, 0.7); // RMS ~ 0.495

  const full = new Float32Array(silence.length + body.length + spike.length + silence.length);
  full.set(silence, 0);
  full.set(body, silence.length);
  full.set(spike, silence.length + body.length);

  const metrics = measureLoudnessMetricsFromChannels([full], sr, 0.4);
  assert.ok(metrics !== null);
  assert.ok(metrics.activeRms > 0.18, `expected silence-gated RMS > 0.18, got ${metrics.activeRms}`);
  assert.ok(metrics.highEnergyRms > 0.4, `expected P92 spike > 0.4, got ${metrics.highEnergyRms}`);
  assert.ok(Math.abs(metrics.peak - 0.7) < 0.01, `expected peak ~ 0.7, got ${metrics.peak}`);
});

test('selectSampleWindowStarts covers track evenly and handles short audio', () => {
  assert.deepEqual(selectSampleWindowStarts(2, 2.5, 8), [0]);
  const starts = selectSampleWindowStarts(240, 2.5, 8);
  assert.equal(starts.length, 8);
  assert.ok(starts[0] > 0);
  assert.ok(starts[starts.length - 1] < 238);
  for (let i = 1; i < starts.length; i += 1) {
    assert.ok(starts[i] > starts[i - 1]);
  }
});

test('splitPlayerVolumeAndBoost routes attenuation to player and boost to LoudnessEnhancer millibels', () => {
  assert.deepEqual(splitPlayerVolumeAndBoost(0.45, 1.0), {
    playerVolume: 0.45,
    boostMillibels: 0,
  });
  const doubled = splitPlayerVolumeAndBoost(2.0, 1.0);
  assert.equal(doubled.playerVolume, 1.0);
  assert.ok(Math.abs(doubled.boostMillibels - 602) <= 2, `got ${doubled.boostMillibels}`);

  const capped = splitPlayerVolumeAndBoost(10.0, 1.0);
  assert.equal(capped.playerVolume, 1.0);
  assert.equal(capped.boostMillibels, MAX_BOOST_MILLIBELS);
});

test('AmbientLoudnessCache persists across instances, handles corrupt JSON, and evicts LRU entries', () => {
  const storage = createMemoryStorage();
  const keyA = buildLocalTrackCacheKey('songA.mp3', 1024, 111);
  const keyB = buildLocalTrackCacheKey('songB.mp3', 2048, 222);
  const keyAModified = buildLocalTrackCacheKey('songA.mp3', 1024, 333);
  assert.notEqual(keyA, keyAModified);

  const cache1 = new AmbientLoudnessCache({ storage, maxEntries: 10 });
  for (let i = 0; i < 12; i += 1) {
    const k = buildLocalTrackCacheKey(`track_${i}.mp3`, 1000 + i, 500 + i);
    cache1.set(k, { activeRms: 0.2, peak: 0.5, highEnergyRms: 0.3 }, 0.5, 1000 + i);
  }
  assert.equal(cache1.size(), 10);
  assert.equal(cache1.get(buildLocalTrackCacheKey('track_0.mp3', 1000, 500)), null);
  assert.equal(cache1.get(buildLocalTrackCacheKey('track_1.mp3', 1001, 501)), null);
  assert.ok(cache1.get(buildLocalTrackCacheKey('track_11.mp3', 1011, 511)) !== null);

  cache1.set(keyA, { activeRms: 0.05, peak: 0.2, highEnergyRms: 0.08 }, 2.0, 2000);
  cache1.set(keyB, { activeRms: 0.4, peak: 0.9, highEnergyRms: 0.5 }, 0.25, 2001);

  // Re-open in fresh instance
  const cache2 = new AmbientLoudnessCache({ storage, maxEntries: 10 });
  assert.equal(cache2.get(keyA)?.gainFactor, 2.0);
  assert.equal(cache2.get(keyB)?.gainFactor, 0.25);

  // Corrupt JSON does not throw
  storage.setItem('khosach_ambient_loudness_cache_v1', '{broken-json');
  const cache3 = new AmbientLoudnessCache({ storage, maxEntries: 10 });
  assert.equal(cache3.get(keyA), null);
  assert.equal(cache3.size(), 0);
});
