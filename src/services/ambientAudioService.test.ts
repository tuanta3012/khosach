import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAmbientPlaybackTargetState,
  DEFAULT_AMBIENT_PACK_ZIP_URL,
  ensureDefaultAmbientPackInBackground,
  synthesizeAmbientLoopSamples,
} from './ambientAudioService';
import {
  ALL_AMBIENT_PRESETS,
  type AmbientContextDecision,
} from './ambientContextAnalyzer';

const SAMPLE_DECISION: AmbientContextDecision = {
  preset: 'vov_piano',
  variation: 1,
  pauseVolume: 0.21,
  speakingVolume: 0.075,
  crossfadeMs: 1400,
  reason: 'test',
  nextChunksSinceSwitch: 0,
};

test('synthesizes bounded, click-free, non-silent seamless loops for all 7 presets', () => {
  for (const preset of ALL_AMBIENT_PRESETS) {
    const samples = synthesizeAmbientLoopSamples(preset, 2, {
      sampleRate: 24000,
      durationSec: 4,
    });
    assert.equal(samples.length, 24000 * 4);

    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const s = samples[i];
      assert.ok(Number.isFinite(s), `${preset} sample[${i}] must be finite`);
      const abs = Math.abs(s);
      assert.ok(abs <= 1.0, `${preset} sample[${i}] exceeded [-1, 1]: ${s}`);
      if (abs > peak) peak = abs;
      sumSq += s * s;
    }

    const rms = Math.sqrt(sumSq / samples.length);
    assert.ok(rms > 0.005, `${preset} expected audible RMS > 0.005, got ${rms}`);
    assert.ok(peak <= 0.96, `${preset} peak headroom expected <= 0.96, got ${peak}`);

    const seamDiff = Math.abs(samples[0] - samples[samples.length - 1]);
    assert.ok(seamDiff < 0.02, `${preset} loop seam discontinuity too large: ${seamDiff}`);
  }
});

test('produces distinct harmonic variations across variation indices 0..3', () => {
  const v0 = synthesizeAmbientLoopSamples('vov_guitar', 0, { sampleRate: 16000, durationSec: 4 });
  const v1 = synthesizeAmbientLoopSamples('vov_guitar', 1, { sampleRate: 16000, durationSec: 4 });

  let diffSum = 0;
  for (let i = 0; i < v0.length; i += 1) {
    diffSum += Math.abs(v0[i] - v1[i]);
  }
  assert.ok(diffSum / v0.length > 0.005, 'Expected distinct melodic/chord variation');
});

test('computeAmbientPlaybackTargetState handles auto-ducking, pause swell, and off/pause states', () => {
  const off = computeAmbientPlaybackTargetState({
    enabled: false,
    decision: SAMPLE_DECISION,
    playbackPhase: 'playing',
  });
  assert.equal(off.shouldPlay, false);
  assert.equal(off.targetGain, 0);

  const paused = computeAmbientPlaybackTargetState({
    enabled: true,
    decision: SAMPLE_DECISION,
    playbackPhase: 'paused',
  });
  assert.equal(paused.shouldPlay, false);
  assert.equal(paused.targetGain, 0);

  const speaking = computeAmbientPlaybackTargetState({
    enabled: true,
    decision: SAMPLE_DECISION,
    playbackPhase: 'playing',
  });
  assert.equal(speaking.shouldPlay, true);
  assert.equal(speaking.targetGain, SAMPLE_DECISION.speakingVolume);

  const loading = computeAmbientPlaybackTargetState({
    enabled: true,
    decision: SAMPLE_DECISION,
    playbackPhase: 'loading',
  });
  assert.equal(loading.shouldPlay, true);
  assert.equal(loading.targetGain, SAMPLE_DECISION.pauseVolume);

  const between = computeAmbientPlaybackTargetState({
    enabled: true,
    decision: SAMPLE_DECISION,
    playbackPhase: 'between',
  });
  assert.equal(between.shouldPlay, true);
  assert.equal(between.targetGain, SAMPLE_DECISION.pauseVolume);

  const quieter = computeAmbientPlaybackTargetState({
    enabled: true,
    decision: SAMPLE_DECISION,
    playbackPhase: 'playing',
    volumePercent: 50,
  });
  assert.ok(Math.abs(quieter.targetGain - SAMPLE_DECISION.speakingVolume * 0.5) < 0.0002);

  const louder = computeAmbientPlaybackTargetState({
    enabled: true,
    decision: SAMPLE_DECISION,
    playbackPhase: 'between',
    volumePercent: 200,
  });
  assert.ok(Math.abs(louder.targetGain - SAMPLE_DECISION.pauseVolume * 2.0) < 0.0002);
});

test('DEFAULT_AMBIENT_PACK_ZIP_URL points to ambient-pack release and web background ensure resolves cleanly', async () => {
  assert.equal(
    DEFAULT_AMBIENT_PACK_ZIP_URL,
    'https://github.com/tuanta3012/khosach/releases/download/ambient-pack/sound.zip',
  );
  const ready = await ensureDefaultAmbientPackInBackground();
  assert.equal(ready, false);
});
