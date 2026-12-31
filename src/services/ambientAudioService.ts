import { Capacitor } from '@capacitor/core';
import { BackgroundReaderAudio } from '../../plugins/ebook-folder-picker/src';
import type {
  AmbientContextDecision,
  AmbientPlaybackPhase,
  AmbientPresetId,
} from './ambientContextAnalyzer';

import {
  buildWebLocalFileKey,
  computeWebFolderSignature,
  createPersistentLocalTrackQueue,
  normalizeAmbientVolumePercent,
  resolveEffectiveAmbientMusicSource,
  stepAmbientVolume,
  type AmbientMusicSource,
  type LocalTrackQueue,
} from './localAmbientPlaylist';
import {
  AmbientLoudnessCache,
  DEFAULT_INITIAL_TRACK_GAIN,
  MAX_PLAYER_VOLUME,
  MAX_TRACK_GAIN,
  MIN_TRACK_GAIN,
  buildLocalTrackCacheKey,
  computeNormalizedTrackGain,
  measureLoudnessMetricsFromChannels,
  selectSampleWindowStarts,
} from './ambientLoudnessNormalizer';

export interface AmbientLoopSynthOptions {
  sampleRate?: number;
  durationSec?: number;
}

export interface AmbientUpdateParams {
  enabled: boolean;
  decision: AmbientContextDecision;
  playbackPhase: AmbientPlaybackPhase;
  musicSource?: AmbientMusicSource;
  localFolderUri?: string;
  localPlaylistFiles?: File[];
  volumePercent?: number;
}

const DEFAULT_SAMPLE_RATE = 24000;
const DEFAULT_LOOP_DURATION_SEC = 16;

// Pentatonic / warm harmonic chord degrees in Hz (D minor / F major / C major9 late-night VOV palette)
const PROGRESSION_BY_VARIATION: readonly (readonly (readonly number[])[])[] = [
  // Variation 0: Fmaj7 -> Dm9 -> Bbmaj7 -> Csus4/C
  [
    [174.61, 220.0, 261.63, 329.63, 440.0],
    [146.83, 220.0, 261.63, 329.63, 392.0],
    [116.54, 174.61, 220.0, 293.66, 349.23],
    [130.81, 196.0, 261.63, 293.66, 392.0],
  ],
  // Variation 1: Am9 -> Fmaj7 -> Dm7 -> Em7
  [
    [110.0, 164.81, 246.94, 261.63, 329.63],
    [174.61, 220.0, 261.63, 329.63, 392.0],
    [146.83, 220.0, 261.63, 349.23, 440.0],
    [164.81, 246.94, 293.66, 392.0, 493.88],
  ],
  // Variation 2: Cmaj9 -> Am7 -> Fmaj7 -> G6
  [
    [130.81, 196.0, 246.94, 293.66, 329.63],
    [110.0, 196.0, 261.63, 329.63, 392.0],
    [174.61, 220.0, 261.63, 329.63, 440.0],
    [196.0, 246.94, 293.66, 329.63, 392.0],
  ],
  // Variation 3: Dm9 -> Bbmaj7 -> Gm7 -> A7sus4
  [
    [146.83, 220.0, 261.63, 329.63, 392.0],
    [116.54, 174.61, 220.0, 293.66, 349.23],
    [196.0, 233.08, 293.66, 349.23, 440.0],
    [110.0, 164.81, 220.0, 293.66, 329.63],
  ],
];

const FLUTE_SCALES_BY_VARIATION: readonly (readonly number[])[] = [
  [293.66, 329.63, 392.0, 440.0, 523.25, 440.0, 392.0, 329.63], // D pentatonic
  [261.63, 293.66, 349.23, 392.0, 440.0, 392.0, 349.23, 293.66], // C-F pentatonic
  [329.63, 392.0, 440.0, 523.25, 587.33, 523.25, 440.0, 392.0], // E-A pentatonic
  [293.66, 349.23, 392.0, 440.0, 523.25, 440.0, 349.23, 293.66], // Dm soothing
];

function createSeededPrng(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function addWarmNote(
  buf: Float32Array,
  sampleRate: number,
  startSec: number,
  durationSec: number,
  freqHz: number,
  amplitude: number,
  timbre: 'piano' | 'guitar',
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sampleRate));
  const length = Math.max(1, Math.floor(durationSec * sampleRate));
  const attackSamples = Math.max(1, Math.floor((timbre === 'piano' ? 0.018 : 0.009) * sampleRate));
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  const decayRate = timbre === 'piano' ? 1.55 : 2.2;

  for (let i = 0; i < length; i += 1) {
    const idx = startIdx + i;
    if (idx >= buf.length) break;
    const tSec = i / sampleRate;
    const attack = i < attackSamples ? i / attackSamples : 1.0;
    const releaseStart = Math.max(attackSamples, length - Math.floor(0.25 * sampleRate));
    const release = i > releaseStart ? Math.max(0, (length - i) / (length - releaseStart)) : 1.0;
    const env = attack * release * Math.exp(-decayRate * tSec);
    const phase = omega * i;
    const harmonic2 = timbre === 'piano'
      ? 0.24 * Math.exp(-2.8 * tSec) * Math.sin(2 * phase)
      : 0.34 * Math.exp(-3.4 * tSec) * Math.sin(2 * phase);
    const harmonic3 = timbre === 'piano'
      ? 0.07 * Math.exp(-4.5 * tSec) * Math.sin(3 * phase)
      : 0.12 * Math.exp(-5.0 * tSec) * Math.sin(3 * phase);
    buf[idx] += amplitude * env * (Math.sin(phase) + harmonic2 + harmonic3);
  }
}

function applySeamlessLoopAndLowpass(buf: Float32Array, sampleRate: number, cutoffHz: number): void {
  const len = buf.length;
  if (len === 0) return;

  // Crossfade last 0.8s into beginning and smooth seam so loop playback is completely click-free
  const fadeSamples = Math.min(Math.floor(len * 0.2), Math.floor(0.8 * sampleRate));
  if (fadeSamples > 16) {
    const tailBackup = buf.slice(len - fadeSamples);
    for (let i = 0; i < fadeSamples; i += 1) {
      const alpha = (i + 1) / fadeSamples;
      // Blend tail fading out into start fading in at [0..fadeSamples)
      buf[i] = buf[i] * alpha + tailBackup[i] * (1 - alpha);
    }
    // Trim loop conceptually by fading end smoothly to match buf[0] continuity
    for (let i = 0; i < fadeSamples; i += 1) {
      const idx = len - fadeSamples + i;
      const alpha = 1 - (i + 1) / fadeSamples;
      buf[idx] = buf[idx] * alpha + buf[i] * (1 - alpha) * 0.15;
    }
  }

  // Gentle 1-pole low-pass warmth + DC blocker + soft limiter
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sampleRate;
  const lpAlpha = dt / (rc + dt);
  let lpPrev = 0;
  let dcPrevX = 0;
  let dcPrevY = 0;

  for (let i = 0; i < len; i += 1) {
    const x = buf[i];
    lpPrev = lpPrev + lpAlpha * (x - lpPrev);
    const dc = lpPrev - dcPrevX + 0.996 * dcPrevY;
    dcPrevX = lpPrev;
    dcPrevY = dc;
    buf[i] = Math.tanh(dc * 1.15) * 0.88;
  }

  // Micro 4ms edge taper around 0 and end-1 for deterministic seam <= 0.02 diff
  const micro = Math.min(96, Math.floor(len / 8));
  for (let i = 0; i < micro; i += 1) {
    const w = (i + 1) / micro;
    buf[i] *= w;
    buf[len - 1 - i] *= w;
  }
}

export function synthesizeAmbientLoopSamples(
  preset: AmbientPresetId,
  variation: number,
  options?: AmbientLoopSynthOptions,
): Float32Array {
  const sampleRate = Math.max(8000, Math.round(options?.sampleRate || DEFAULT_SAMPLE_RATE));
  const durationSec = Math.max(4, Math.min(24, options?.durationSec || DEFAULT_LOOP_DURATION_SEC));
  const totalSamples = Math.floor(sampleRate * durationSec);
  const buf = new Float32Array(totalSamples);
  const varIdx = Math.abs(Math.floor(variation || 0)) % PROGRESSION_BY_VARIATION.length;
  const progression = PROGRESSION_BY_VARIATION[varIdx];
  const prng = createSeededPrng(104729 + varIdx * 7919 + preset.length * 313);

  if (preset === 'vov_piano') {
    const chordDur = durationSec / progression.length;
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const baseT = c * chordDur;
      // Bass root + warm arpeggiated notes spaced gently like late-night radio storytelling
      addWarmNote(buf, sampleRate, baseT + 0.02, chordDur * 0.96, chord[0], 0.34, 'piano');
      addWarmNote(buf, sampleRate, baseT + 0.45, chordDur * 0.82, chord[1], 0.24, 'piano');
      addWarmNote(buf, sampleRate, baseT + 1.05, chordDur * 0.72, chord[2], 0.22, 'piano');
      addWarmNote(buf, sampleRate, baseT + 1.75, chordDur * 0.65, chord[3], 0.19, 'piano');
      if (chordDur >= 3.2) {
        addWarmNote(buf, sampleRate, baseT + 2.55, chordDur * 0.55, chord[4], 0.16, 'piano');
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1950);
    return buf;
  }

  if (preset === 'vov_guitar') {
    const chordDur = durationSec / progression.length;
    const stepDur = chordDur / 6;
    const pattern = [0, 2, 3, 4, 2, 3];
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const baseT = c * chordDur;
      for (let step = 0; step < pattern.length; step += 1) {
        const noteFreq = chord[pattern[step] % chord.length];
        const amp = step === 0 ? 0.34 : 0.21;
        addWarmNote(buf, sampleRate, baseT + step * stepDur, stepDur * 2.4, noteFreq, amp, 'guitar');
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 2100);
    return buf;
  }

  if (preset === 'vov_flute') {
    const notes = FLUTE_SCALES_BY_VARIATION[varIdx];
    const chord = progression[0];
    // Subtle warm drone root + expressive breathing bamboo flute phrases
    for (let i = 0; i < totalSamples; i += 1) {
      const t = i / sampleRate;
      const drone = 0.09 * Math.sin(2 * Math.PI * (chord[0] * 0.5) * t);
      buf[i] += drone;
    }
    const phraseCount = 4;
    const phraseDur = durationSec / phraseCount;
    for (let p = 0; p < phraseCount; p += 1) {
      const f1 = notes[(p * 2) % notes.length];
      const f2 = notes[(p * 2 + 1) % notes.length];
      const startSec = p * phraseDur + 0.25;
      const lenSec = phraseDur * 0.72;
      const startIdx = Math.floor(startSec * sampleRate);
      const nSamples = Math.floor(lenSec * sampleRate);
      let phase = 0;
      for (let i = 0; i < nSamples; i += 1) {
        const idx = startIdx + i;
        if (idx >= totalSamples) break;
        const u = i / nSamples;
        const env = Math.sin(Math.PI * u) * (u < 0.12 ? u / 0.12 : 1.0);
        const glide = u < 0.45 ? f1 : f1 + (f2 - f1) * Math.min(1, (u - 0.45) / 0.18);
        const vibrato = 1 + 0.0055 * Math.sin(2 * Math.PI * 4.6 * (i / sampleRate));
        phase += (2 * Math.PI * glide * vibrato) / sampleRate;
        const breath = (prng() - 0.5) * 0.03;
        buf[idx] += env * (0.28 * Math.sin(phase) + 0.045 * Math.sin(2 * phase) + breath);
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 2000);
    return buf;
  }

  if (preset === 'warm_strings') {
    const chordDur = durationSec / progression.length;
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const startIdx = Math.floor(c * chordDur * sampleRate);
      const segSamples = Math.floor(chordDur * sampleRate);
      for (let i = 0; i < segSamples; i += 1) {
        const idx = startIdx + i;
        if (idx >= totalSamples) break;
        const u = i / segSamples;
        const t = i / sampleRate;
        const swell = Math.sin(Math.PI * Math.min(1, u * 0.96 + 0.02));
        const vibrato = 1 + 0.0025 * Math.sin(2 * Math.PI * 3.8 * t);
        const s1 = Math.sin(2 * Math.PI * chord[0] * vibrato * t);
        const s2 = Math.sin(2 * Math.PI * chord[1] * 1.0018 * t);
        const s3 = Math.sin(2 * Math.PI * chord[2] * 0.9982 * t);
        const s4 = Math.sin(2 * Math.PI * chord[3] * t);
        buf[idx] += swell * (0.14 * s1 + 0.11 * s2 + 0.09 * s3 + 0.06 * s4);
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1650);
    return buf;
  }

  if (preset === 'night_rain') {
    // Paul Kellet warm pink-ish rain bed + gentle soft droplet resonances
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let i = 0; i < totalSamples; i += 1) {
      const white = prng() * 2 - 1;
      b0 = 0.99765 * b0 + white * 0.099046;
      b1 = 0.963 * b1 + white * 0.2965164;
      b2 = 0.57 * b2 + white * 1.0526913;
      const pink = (b0 + b1 + b2 + white * 0.1848) * 0.075;
      const mod = 0.85 + 0.15 * Math.sin((2 * Math.PI * i) / (sampleRate * 4.0));
      buf[i] = pink * mod;
    }
    const dropletCount = 26 + varIdx * 4;
    for (let d = 0; d < dropletCount; d += 1) {
      const startIdx = Math.floor(prng() * (totalSamples - sampleRate * 0.2));
      const dropFreq = 520 + prng() * 680;
      const dropLen = Math.floor(0.065 * sampleRate);
      for (let j = 0; j < dropLen; j += 1) {
        const idx = startIdx + j;
        if (idx >= totalSamples) break;
        const env = Math.exp((-62 * j) / sampleRate);
        buf[idx] += 0.08 * env * Math.sin((2 * Math.PI * dropFreq * j) / sampleRate);
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 2000);
    return buf;
  }

  if (preset === 'night_wind') {
    let brown = 0;
    let bp1 = 0;
    let bp2 = 0;
    for (let i = 0; i < totalSamples; i += 1) {
      const white = prng() * 2 - 1;
      brown = (brown + 0.03 * white) / 1.03;
      const gust = 0.55 + 0.45 * Math.sin((2 * Math.PI * i) / (sampleRate * (durationSec / 2)) + varIdx);
      const centerHz = 190 + 220 * gust;
      const f = Math.min(0.4, (2 * Math.sin(Math.PI * centerHz / sampleRate)));
      bp1 += f * (brown * 3.2 - bp1 - 1.2 * bp2);
      bp2 += f * bp1;
      buf[i] = (bp2 * 0.45 + brown * 0.8) * (0.6 + 0.4 * gust);
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1100);
    return buf;
  }

  if (preset === 'soft_stream') {
    let b0 = 0;
    let b1 = 0;
    let flow = 0;
    for (let i = 0; i < totalSamples; i += 1) {
      const white = prng() * 2 - 1;
      b0 = 0.985 * b0 + white * 0.08;
      b1 = 0.88 * b1 + white * 0.14;
      const rippleLfo = 0.72 + 0.28 * Math.sin((2 * Math.PI * i) / (sampleRate * 2.667) + varIdx);
      const trickleFreq = 360 + 180 * Math.sin((2 * Math.PI * i) / (sampleRate * 3.2));
      flow = 0.92 * flow + 0.08 * Math.sin((2 * Math.PI * trickleFreq * i) / sampleRate) * (b1 * 2.0);
      buf[i] = (b0 * 0.65 + flow * 0.45) * rippleLfo;
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1850);
    return buf;
  }

  if (preset === 'lofi_beats') {
    const chordDur = durationSec / progression.length;
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const baseT = c * chordDur;
      addWarmNote(buf, sampleRate, baseT + 0.02, chordDur * 0.9, chord[0], 0.3, 'piano');
      addWarmNote(buf, sampleRate, baseT + 0.35, chordDur * 0.8, chord[2], 0.22, 'piano');
      addWarmNote(buf, sampleRate, baseT + 0.7, chordDur * 0.7, chord[3], 0.18, 'piano');
    }
    // Vinyl hiss + faint kick pulse
    for (let i = 0; i < totalSamples; i += 1) {
      const vinyl = (prng() - 0.5) * 0.035;
      const tSec = i / sampleRate;
      const beat = (tSec % 1.2) < 0.15 ? Math.sin((tSec / 0.15) * Math.PI) * 0.12 : 0;
      buf[i] += vinyl + beat;
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1700);
    return buf;
  }

  if (preset === 'cafe_jazz') {
    const chordDur = durationSec / progression.length;
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const baseT = c * chordDur;
      addWarmNote(buf, sampleRate, baseT + 0.05, chordDur * 0.85, chord[1], 0.32, 'piano');
      addWarmNote(buf, sampleRate, baseT + 0.5, chordDur * 0.7, chord[3], 0.24, 'piano');
      addWarmNote(buf, sampleRate, baseT + 1.1, chordDur * 0.6, chord[4], 0.2, 'piano');
    }
    // Brushed cymbal shimmer
    for (let i = 0; i < totalSamples; i += 1) {
      const white = (prng() - 0.5) * 0.04;
      const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * i) / (sampleRate * 0.6));
      buf[i] += white * env;
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 2200);
    return buf;
  }

  if (preset === 'cello_meditation') {
    const chordDur = durationSec / progression.length;
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const startIdx = Math.floor(c * chordDur * sampleRate);
      const segSamples = Math.floor(chordDur * sampleRate);
      const rootFreq = chord[0] * 0.5;
      for (let i = 0; i < segSamples; i += 1) {
        const idx = startIdx + i;
        if (idx >= totalSamples) break;
        const t = i / sampleRate;
        const u = i / segSamples;
        const env = Math.sin(Math.PI * u);
        const vibrato = 1 + 0.003 * Math.sin(2 * Math.PI * 4.2 * t);
        const cell = Math.sin(2 * Math.PI * rootFreq * vibrato * t) + 0.4 * Math.sin(2 * Math.PI * (rootFreq * 2) * t) + 0.15 * Math.sin(2 * Math.PI * (rootFreq * 3) * t);
        buf[idx] += env * cell * 0.28;
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1200);
    return buf;
  }

  if (preset === 'harp_dreams') {
    const notes = FLUTE_SCALES_BY_VARIATION[varIdx];
    const harpNotesCount = 12;
    const interval = durationSec / harpNotesCount;
    for (let h = 0; h < harpNotesCount; h += 1) {
      const f = notes[h % notes.length] * 1.5;
      const startT = h * interval + prng() * 0.1;
      addWarmNote(buf, sampleRate, startT, 1.8, f, 0.25, 'guitar');
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 2600);
    return buf;
  }

  if (preset === 'campfire_night') {
    const chordDur = durationSec / progression.length;
    for (let c = 0; c < progression.length; c += 1) {
      const chord = progression[c];
      const baseT = c * chordDur;
      addWarmNote(buf, sampleRate, baseT + 0.1, chordDur * 0.8, chord[0], 0.28, 'guitar');
      addWarmNote(buf, sampleRate, baseT + 0.6, chordDur * 0.7, chord[2], 0.22, 'guitar');
    }
    // Crackling campfire sparks & crickets
    let b0 = 0;
    for (let i = 0; i < totalSamples; i += 1) {
      const white = prng() * 2 - 1;
      b0 = 0.99 * b0 + white * 0.1;
      const crackle = prng() < 0.0008 ? (prng() - 0.5) * 0.6 : 0;
      const cricket = 0.04 * Math.sin(2 * Math.PI * 4200 * (i / sampleRate)) * (Math.sin((i / sampleRate) * 18) > 0.6 ? 1 : 0);
      buf[i] += b0 * 0.08 + crackle + cricket;
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 2400);
    return buf;
  }

  if (preset === 'tibetan_bowls') {
    const bowlFreqs = [146.83, 220.0, 293.66, 392.0];
    const bowlDur = durationSec / bowlFreqs.length;
    for (let b = 0; b < bowlFreqs.length; b += 1) {
      const freq = bowlFreqs[b];
      const startIdx = Math.floor(b * bowlDur * sampleRate);
      const segSamples = Math.floor(bowlDur * sampleRate * 1.2);
      for (let i = 0; i < segSamples; i += 1) {
        const idx = startIdx + i;
        if (idx >= totalSamples) break;
        const t = i / sampleRate;
        const env = Math.exp(-0.8 * t);
        const wave = Math.sin(2 * Math.PI * freq * t) + 0.3 * Math.sin(2 * Math.PI * (freq * 2.01) * t) + 0.1 * Math.sin(2 * Math.PI * (freq * 3.02) * t);
        buf[idx] += env * wave * 0.25;
      }
    }
    applySeamlessLoopAndLowpass(buf, sampleRate, 1900);
    return buf;
  }

  // spring_birds
  let streamNoise = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const white = prng() * 2 - 1;
    streamNoise = 0.98 * streamNoise + white * 0.07;
    buf[i] = streamNoise * 0.2;
  }
  const birdCalls = 6;
  for (let b = 0; b < birdCalls; b += 1) {
    const startSec = b * (durationSec / birdCalls) + prng() * 0.4;
    const startIdx = Math.floor(startSec * sampleRate);
    const callLen = Math.floor(0.18 * sampleRate);
    const baseF = 2400 + prng() * 1200;
    for (let j = 0; j < callLen; j += 1) {
      const idx = startIdx + j;
      if (idx >= totalSamples) break;
      const u = j / callLen;
      const freq = baseF + 600 * Math.sin(u * Math.PI * 4);
      const env = Math.sin(Math.PI * u);
      buf[idx] += env * 0.12 * Math.sin((2 * Math.PI * freq * j) / sampleRate);
    }
  }
  applySeamlessLoopAndLowpass(buf, sampleRate, 3200);
  return buf;
}

export interface AmbientPlaybackTargetState {
  enabled: boolean;
  preset: AmbientPresetId;
  variation: number;
  targetGain: number;
  crossfadeMs: number;
  shouldPlay: boolean;
}

export function computeAmbientPlaybackTargetState(params: AmbientUpdateParams): AmbientPlaybackTargetState {
  const { enabled, decision, playbackPhase } = params;
  if (!enabled || playbackPhase === 'idle' || playbackPhase === 'paused') {
    return {
      enabled,
      preset: decision.preset,
      variation: decision.variation,
      targetGain: 0,
      crossfadeMs: 700,
      shouldPlay: false,
    };
  }
  const volumeScale = normalizeAmbientVolumePercent(params.volumePercent) / 100;
  const baseTarget = playbackPhase === 'loading' || playbackPhase === 'between'
    ? decision.pauseVolume
    : decision.speakingVolume;
  const targetGain = Math.min(0.85, Math.max(0, Number((baseTarget * volumeScale).toFixed(4))));
  return {
    enabled,
    preset: decision.preset,
    variation: decision.variation,
    targetGain,
    crossfadeMs: decision.crossfadeMs,
    shouldPlay: true,
  };
}

class AmbientAudioController {
  private audioCtx: AudioContext | null = null;
  private masterFilter: BiquadFilterNode | null = null;
  private masterGain: GainNode | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeSlotGain: GainNode | null = null;
  private activeKey = '';
  private cachedBuffers = new Map<string, AudioBuffer>();
  private stopSuspendTimer: number | null = null;
  private lastNativeKey = '';
  private lastParams: AmbientUpdateParams | null = null;

  public update(params: AmbientUpdateParams): void {
    this.lastParams = params;
    const isNative = Capacitor.isNativePlatform();
    if (isNative) {
      this.syncNative(params);
      return;
    }
    this.syncWeb(params);
  }

  public stop(): void {
    const prevSource = this.lastParams?.musicSource || 'synth';
    const prevFolderUri = this.lastParams?.localFolderUri || '';
    this.lastParams = null;
    if (Capacitor.isNativePlatform()) {
      const resetDecision: AmbientContextDecision = {
        preset: 'vov_piano',
        variation: 0,
        pauseVolume: 0,
        speakingVolume: 0,
        crossfadeMs: 700,
        reason: 'stop',
        nextChunksSinceSwitch: 0,
      };
      this.syncNative({
        enabled: false,
        decision: resetDecision,
        playbackPhase: 'idle',
        musicSource: prevSource,
        localFolderUri: prevFolderUri,
      });
      return;
    }
    this.clearLocalAnalysisTimer();
    this.fadeOutAndStopWeb(650);
    this.scheduleLocalVolumeRamp(0, 650, true);
  }

  public skipToNextLocalTrack(): void {
    if (Capacitor.isNativePlatform()) {
      void BackgroundReaderAudio.skipAmbientTrack().catch(() => undefined);
      return;
    }
    const files = this.lastParams?.localPlaylistFiles || [];
    if (files.length === 0) return;
    this.localConsecutiveErrors = 0;
    const nextIdx = this.localQueue ? this.localQueue.next() : 0;
    this.startWebLocalTrack(files, nextIdx, true);
  }

  private syncNative(params: AmbientUpdateParams): void {
    const { enabled, decision, playbackPhase } = params;
    const effectiveSource = resolveEffectiveAmbientMusicSource({
      source: params.musicSource,
      isNative: true,
      localFolderUri: params.localFolderUri,
    });
    const cleanFolderUri = effectiveSource === 'local_folder'
      ? (params.localFolderUri || '').trim()
      : '';
    const volumeScale = normalizeAmbientVolumePercent(params.volumePercent) / 100;
    const scaledSpeakingVolume = Math.min(0.55, Math.max(0, Number((decision.speakingVolume * volumeScale).toFixed(4))));
    const scaledPauseVolume = Math.min(0.75, Math.max(0, Number((decision.pauseVolume * volumeScale).toFixed(4))));
    const bridgeKey = `${enabled ? 1 : 0}|${decision.preset}|${decision.variation}|${scaledSpeakingVolume}|${scaledPauseVolume}|${decision.crossfadeMs}|${playbackPhase}|${effectiveSource}|${cleanFolderUri}`;
    if (bridgeKey === this.lastNativeKey) return;
    this.lastNativeKey = bridgeKey;
    void BackgroundReaderAudio.setAmbientBed({
      enabled,
      preset: decision.preset,
      variation: decision.variation,
      speakingVolume: scaledSpeakingVolume,
      pauseVolume: scaledPauseVolume,
      crossfadeMs: decision.crossfadeMs,
      playbackPhase,
      musicSource: effectiveSource,
      localFolderUri: cleanFolderUri,
    }).catch(() => {
      if (this.lastNativeKey === bridgeKey) {
        this.lastNativeKey = '';
      }
    });
  }

  private ensureWebContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new AudioCtx();
      this.masterFilter = this.audioCtx.createBiquadFilter();
      this.masterFilter.type = 'lowpass';
      this.masterFilter.frequency.value = 2600;
      this.masterFilter.Q.value = 0.5;
      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = 0;
      this.masterFilter.connect(this.masterGain);
      this.masterGain.connect(this.audioCtx.destination);
    }
    return this.audioCtx;
  }

  private getOrCreateWebBuffer(ctx: AudioContext, preset: AmbientPresetId, variation: number): AudioBuffer {
    const key = `${preset}:${variation}`;
    const cached = this.cachedBuffers.get(key);
    if (cached && cached.sampleRate === ctx.sampleRate) {
      return cached;
    }
    // Keep cache compact (max 3 synthesized loops in memory)
    if (this.cachedBuffers.size >= 3) {
      const oldestKey = this.cachedBuffers.keys().next().value;
      if (oldestKey) this.cachedBuffers.delete(oldestKey);
    }
    const samples = synthesizeAmbientLoopSamples(preset, variation, {
      sampleRate: ctx.sampleRate,
      durationSec: DEFAULT_LOOP_DURATION_SEC,
    });
    const audioBuf = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    audioBuf.copyToChannel(new Float32Array(samples), 0);
    this.cachedBuffers.set(key, audioBuf);
    return audioBuf;
  }

  private localAudioElement: HTMLAudioElement | null = null;
  private localLoudnessCache = new AmbientLoudnessCache();
  private localTrackGeneration = 0;
  private localCurrentTrackGain = DEFAULT_INITIAL_TRACK_GAIN;
  private localTargetTrackGain = DEFAULT_INITIAL_TRACK_GAIN;
  private lastAppliedLocalAudioVolume = -1;
  private localAnalysisTimer: number | null = null;
  private localFilesKey = '';
  private localQueue: LocalTrackQueue | null = null;
  private currentObjectUrl = '';
  private localCurrentVolume = 0;
  private localTargetVolume = 0;
  private localRampDurationMs = 550;
  private localRampTimer: number | null = null;
  private localPauseWhenSilent = false;
  private localConsecutiveErrors = 0;
  private static readonly LOCAL_RAMP_TICK_MS = 35;
  private static readonly MAX_LOCAL_CONSECUTIVE_ERRORS = 8;
  private static readonly MAX_WEB_DECODE_FILE_BYTES = 45 * 1024 * 1024;
  private static readonly TRACK_GAIN_RAMP_MS = 650;
  private static readonly ANALYSIS_START_DELAY_MS = 550;

  private ensureLocalAudio(): HTMLAudioElement | null {
    if (typeof window === 'undefined') return null;
    if (!this.localAudioElement) {
      const audio = new Audio();
      audio.loop = false;
      audio.preload = 'auto';
      audio.volume = 0;
      this.lastAppliedLocalAudioVolume = 0;
      audio.onplaying = () => {
        this.localQueue?.markCurrentPlayed();
      };
      audio.onended = () => {
        this.localConsecutiveErrors = 0;
        const files = this.lastParams?.localPlaylistFiles || [];
        if (files.length === 0 || !this.lastParams) return;
        const target = computeAmbientPlaybackTargetState(this.lastParams);
        if (!target.shouldPlay) return;
        this.localQueue?.markCurrentPlayed();
        const nextIdx = this.localQueue ? this.localQueue.next() : 0;
        this.startWebLocalTrack(files, nextIdx, false);
      };
      audio.onerror = () => {
        const files = this.lastParams?.localPlaylistFiles || [];
        if (files.length === 0 || !this.lastParams) return;
        const target = computeAmbientPlaybackTargetState(this.lastParams);
        if (!target.shouldPlay) return;
        this.localConsecutiveErrors += 1;
        if (this.localConsecutiveErrors >= Math.min(AmbientAudioController.MAX_LOCAL_CONSECUTIVE_ERRORS, files.length)) {
          return;
        }
        const nextIdx = this.localQueue ? this.localQueue.advanceAfterError() : 0;
        window.setTimeout(() => {
          const latest = this.lastParams;
          if (!latest || !computeAmbientPlaybackTargetState(latest).shouldPlay) return;
          this.startWebLocalTrack(latest.localPlaylistFiles || [], nextIdx, false);
        }, 200);
      };
      this.localAudioElement = audio;
    }
    return this.localAudioElement;
  }

  /**
   * Applies clean scalar volume directly to HTMLAudioElement without routing through
   * Web Audio DynamicsCompressorNode (avoids automatic makeup-gain distortion, crackling
   * on WebView resume, and overlapping setTargetAtTime automation artifacts).
   */
  private applyLocalOutputGains(duckGain: number, trackGain: number): void {
    const audio = this.localAudioElement;
    if (!audio) return;
    const safeDuck = Math.min(1, Math.max(0, duckGain));
    const safeTrack = Math.min(MAX_TRACK_GAIN, Math.max(MIN_TRACK_GAIN, trackGain));
    const nextVolume = Math.min(MAX_PLAYER_VOLUME, Math.max(0, safeDuck * safeTrack));
    if (Math.abs(nextVolume - this.lastAppliedLocalAudioVolume) <= 0.0008) {
      return;
    }
    this.lastAppliedLocalAudioVolume = nextVolume;
    audio.volume = nextVolume;
  }

  private measureSampledWebChannels(buffer: AudioBuffer): Float32Array[] {
    const durationSec = buffer.duration;
    const sampleRate = buffer.sampleRate;
    const windowSec = 2.5;
    const starts = selectSampleWindowStarts(durationSec, windowSec, 8);
    const windowSamples = Math.max(1, Math.floor(windowSec * sampleRate));
    const totalSamples = starts.length * windowSamples;
    const channelCount = Math.min(2, buffer.numberOfChannels);
    const sampledChannels: Float32Array[] = [];

    for (let ch = 0; ch < channelCount; ch += 1) {
      const src = buffer.getChannelData(ch);
      const dst = new Float32Array(Math.min(src.length, totalSamples));
      let writeOffset = 0;
      for (const startSec of starts) {
        const startIdx = Math.max(0, Math.min(src.length, Math.floor(startSec * sampleRate)));
        const endIdx = Math.min(src.length, startIdx + windowSamples);
        const len = Math.max(0, Math.min(endIdx - startIdx, dst.length - writeOffset));
        if (len <= 0) continue;
        dst.set(src.subarray(startIdx, startIdx + len), writeOffset);
        writeOffset += len;
      }
      sampledChannels.push(writeOffset < dst.length ? dst.subarray(0, writeOffset) : dst);
    }
    return sampledChannels;
  }

  private clearLocalAnalysisTimer(): void {
    if (this.localAnalysisTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.localAnalysisTimer);
      this.localAnalysisTimer = null;
    }
  }

  private analyzeWebLocalTrackAsync(file: File, cacheKey: string, trackGen: number): void {
    this.clearLocalAnalysisTimer();
    if (typeof window === 'undefined' || file.size <= 0 || file.size > AmbientAudioController.MAX_WEB_DECODE_FILE_BYTES) {
      return;
    }
    this.localAnalysisTimer = window.setTimeout(() => {
      this.localAnalysisTimer = null;
      if (trackGen !== this.localTrackGeneration) return;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const ctx = this.audioCtx && this.audioCtx.state !== 'closed' ? this.audioCtx : (AudioCtx ? new AudioCtx() : null);
      const ownsCtx = ctx !== null && ctx !== this.audioCtx;
      if (!ctx || typeof ctx.decodeAudioData !== 'function') return;

      void file.arrayBuffer()
        .then((arrayBuffer) => {
          if (trackGen !== this.localTrackGeneration) return null;
          return ctx.decodeAudioData(arrayBuffer);
        })
        .then((audioBuffer) => {
          if (!audioBuffer || trackGen !== this.localTrackGeneration) return;
          const sampled = this.measureSampledWebChannels(audioBuffer);
          const metrics = measureLoudnessMetricsFromChannels(sampled, audioBuffer.sampleRate, 0.4);
          if (!metrics) return;
          const gainFactor = computeNormalizedTrackGain(metrics, false);
          this.localLoudnessCache.set(cacheKey, metrics, gainFactor);
          if (trackGen === this.localTrackGeneration) {
            this.localTargetTrackGain = gainFactor;
            this.ensureLocalRampRunning();
          }
        })
        .catch(() => {
          // Unsupported/corrupt file for Web Audio decode: keep safe fallback gain silently
        })
        .finally(() => {
          if (ownsCtx && ctx.state !== 'closed') {
            void ctx.close().catch(() => undefined);
          }
        });
    }, AmbientAudioController.ANALYSIS_START_DELAY_MS);
  }

  private clearLocalRampTimer(): void {
    if (this.localRampTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.localRampTimer);
      this.localRampTimer = null;
    }
  }

  private revokeLocalObjectUrl(): void {
    if (this.currentObjectUrl) {
      try {
        URL.revokeObjectURL(this.currentObjectUrl);
      } catch {}
      this.currentObjectUrl = '';
    }
  }

  private startWebLocalTrack(files: File[], fileIdx: number, resetVolume: boolean): void {
    const file = files[fileIdx];
    const audio = this.ensureLocalAudio();
    if (!file || !audio) return;
    this.localTrackGeneration += 1;
    const trackGen = this.localTrackGeneration;
    this.clearLocalAnalysisTimer();

    const cacheKey = buildLocalTrackCacheKey(file.name, file.size, file.lastModified);
    const cached = this.localLoudnessCache.get(cacheKey);
    const initialTrackGain = cached ? cached.gainFactor : DEFAULT_INITIAL_TRACK_GAIN;
    this.localCurrentTrackGain = initialTrackGain;
    this.localTargetTrackGain = initialTrackGain;

    this.revokeLocalObjectUrl();
    this.currentObjectUrl = URL.createObjectURL(file);
    audio.src = this.currentObjectUrl;
    if (resetVolume) {
      this.localCurrentVolume = 0;
    }
    this.lastAppliedLocalAudioVolume = -1;
    this.applyLocalOutputGains(this.localCurrentVolume, this.localCurrentTrackGain);
    audio.load();

    if (!cached) {
      this.analyzeWebLocalTrackAsync(file, cacheKey, trackGen);
    }

    const latest = this.lastParams;
    if (latest && computeAmbientPlaybackTargetState(latest).shouldPlay) {
      void audio.play().catch(() => undefined);
      const target = computeAmbientPlaybackTargetState(latest);
      this.scheduleLocalVolumeRamp(
        target.targetGain,
        resetVolume ? Math.max(450, target.crossfadeMs) : 450,
        false,
      );
    }
  }

  private ensureLocalRampRunning(): void {
    if (this.localRampTimer !== null || typeof window === 'undefined') return;
    this.localRampTimer = window.setInterval(() => {
      const currentAudio = this.localAudioElement;
      if (!currentAudio) {
        this.clearLocalRampTimer();
        return;
      }
      const span = Math.max(0.05, Math.max(this.localTargetVolume, this.localCurrentVolume));
      const maxDelta = Math.max(
        0.002,
        span * (AmbientAudioController.LOCAL_RAMP_TICK_MS / this.localRampDurationMs),
      );
      this.localCurrentVolume = stepAmbientVolume(
        this.localCurrentVolume,
        this.localTargetVolume,
        maxDelta,
      );

      const trackSpan = Math.max(0.15, Math.max(this.localTargetTrackGain, this.localCurrentTrackGain));
      const trackDelta = Math.max(
        0.003,
        trackSpan * (AmbientAudioController.LOCAL_RAMP_TICK_MS / AmbientAudioController.TRACK_GAIN_RAMP_MS),
      );
      const trackDiff = this.localTargetTrackGain - this.localCurrentTrackGain;
      if (Math.abs(trackDiff) <= trackDelta) {
        this.localCurrentTrackGain = this.localTargetTrackGain;
      } else {
        this.localCurrentTrackGain += trackDiff > 0 ? trackDelta : -trackDelta;
      }

      this.applyLocalOutputGains(this.localCurrentVolume, this.localCurrentTrackGain);

      const volumeDone = Math.abs(this.localCurrentVolume - this.localTargetVolume) <= 0.0005;
      const trackDone = Math.abs(this.localCurrentTrackGain - this.localTargetTrackGain) <= 0.002;
      if (volumeDone && trackDone) {
        this.localCurrentVolume = this.localTargetVolume;
        this.localCurrentTrackGain = this.localTargetTrackGain;
        this.applyLocalOutputGains(this.localCurrentVolume, this.localCurrentTrackGain);
        this.clearLocalRampTimer();
        if (this.localPauseWhenSilent && this.localTargetVolume <= 0.0005) {
          currentAudio.pause();
        }
      }
    }, AmbientAudioController.LOCAL_RAMP_TICK_MS);
  }

  private scheduleLocalVolumeRamp(
    targetVolume: number,
    durationMs: number,
    pauseWhenSilent: boolean,
  ): void {
    const audio = this.localAudioElement;
    if (!audio || typeof window === 'undefined') return;
    this.localTargetVolume = Math.min(1, Math.max(0, targetVolume));
    this.localRampDurationMs = Math.max(120, durationMs);
    this.localPauseWhenSilent = pauseWhenSilent;
    this.ensureLocalRampRunning();
  }

  private syncWeb(params: AmbientUpdateParams): void {
    const target = computeAmbientPlaybackTargetState(params);
    const files = params.localPlaylistFiles || [];
    const effectiveSource = resolveEffectiveAmbientMusicSource({
      source: params.musicSource,
      isNative: false,
      localFileCount: files.length,
    });

    if (effectiveSource === 'local_folder') {
      // Fade out synth source smoothly if switching from synth to local folder
      if (this.activeSource) {
        this.fadeOutAndStopWeb(Math.min(700, target.crossfadeMs));
      }

      const audio = this.ensureLocalAudio();
      if (!audio) return;

      const fileKeys = files.map((file) => buildWebLocalFileKey(file));
      const filesKey = fileKeys.join('|');
      if (filesKey !== this.localFilesKey) {
        this.localFilesKey = filesKey;
        this.localConsecutiveErrors = 0;
        this.localQueue = createPersistentLocalTrackQueue({
          trackKeys: fileKeys,
          folderSignature: computeWebFolderSignature(fileKeys),
        });
        this.startWebLocalTrack(files, this.localQueue.currentIndex(), true);
      }

      if (!target.shouldPlay) {
        this.scheduleLocalVolumeRamp(0, 680, true);
        return;
      }

      if (audio.paused) {
        if (!audio.src && this.localQueue) {
          this.startWebLocalTrack(files, this.localQueue.currentIndex(), true);
        } else {
          void audio.play().catch(() => undefined);
        }
      }
      const rampMs = this.localCurrentVolume <= 0.001
        ? Math.max(450, target.crossfadeMs)
        : target.targetGain > this.localCurrentVolume
          ? 550
          : 420;
      this.scheduleLocalVolumeRamp(target.targetGain, rampMs, false);
      return;
    }

    // Smoothly fade out and pause local audio if switching back to synth
    if (this.localAudioElement && !this.localAudioElement.paused) {
      this.scheduleLocalVolumeRamp(0, 500, true);
    }

    if (!target.shouldPlay) {
      this.fadeOutAndStopWeb(target.crossfadeMs);
      return;
    }

    const ctx = this.ensureWebContext();
    if (!ctx || !this.masterFilter || !this.masterGain) return;

    if (this.stopSuspendTimer !== null) {
      window.clearTimeout(this.stopSuspendTimer);
      this.stopSuspendTimer = null;
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }

    const key = `${target.preset}:${target.variation}`;
    const now = ctx.currentTime;
    const fadeSec = Math.max(0.25, target.crossfadeMs / 1000);

    if (!this.activeSource || this.activeKey !== key) {
      const buffer = this.getOrCreateWebBuffer(ctx, target.preset, target.variation);
      const nextSource = ctx.createBufferSource();
      nextSource.buffer = buffer;
      nextSource.loop = true;

      const nextSlotGain = ctx.createGain();
      nextSlotGain.gain.setValueAtTime(0.0001, now);
      nextSlotGain.gain.linearRampToValueAtTime(1.0, now + fadeSec);
      nextSource.connect(nextSlotGain);
      nextSlotGain.connect(this.masterFilter);
      nextSource.start(now);

      const prevSource = this.activeSource;
      const prevSlotGain = this.activeSlotGain;
      if (prevSource && prevSlotGain) {
        try {
          prevSlotGain.gain.cancelScheduledValues(now);
          prevSlotGain.gain.setValueAtTime(prevSlotGain.gain.value, now);
          prevSlotGain.gain.linearRampToValueAtTime(0.0, now + fadeSec);
          prevSource.stop(now + fadeSec + 0.08);
        } catch {}
      }

      this.activeSource = nextSource;
      this.activeSlotGain = nextSlotGain;
      this.activeKey = key;
    }

    const duckSec = target.targetGain > this.masterGain.gain.value ? 0.55 : 0.42;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setValueAtTime(this.masterGain.gain.value, now);
    this.masterGain.gain.linearRampToValueAtTime(target.targetGain, now + duckSec);
  }

  private fadeOutAndStopWeb(fadeMs: number): void {
    const ctx = this.audioCtx;
    const master = this.masterGain;
    if (!ctx || !master) return;
    const now = ctx.currentTime;
    const fadeSec = Math.max(0.2, fadeMs / 1000);
    try {
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(0.0, now + fadeSec);
    } catch {}

    if (this.stopSuspendTimer !== null) {
      window.clearTimeout(this.stopSuspendTimer);
    }
    this.stopSuspendTimer = window.setTimeout(() => {
      this.stopSuspendTimer = null;
      const latest = this.lastParams;
      if (latest && computeAmbientPlaybackTargetState(latest).shouldPlay) {
        const latestSource = resolveEffectiveAmbientMusicSource({
          source: latest.musicSource,
          isNative: false,
          localFileCount: latest.localPlaylistFiles?.length || 0,
        });
        if (latestSource === 'synth') return;
      }
      if (this.activeSource) {
        try {
          this.activeSource.stop();
          this.activeSource.disconnect();
        } catch {}
        this.activeSource = null;
      }
      if (this.activeSlotGain) {
        try {
          this.activeSlotGain.disconnect();
        } catch {}
        this.activeSlotGain = null;
      }
      this.activeKey = '';
      if (this.audioCtx && this.audioCtx.state === 'running') {
        void this.audioCtx.suspend().catch(() => undefined);
      }
    }, Math.round(fadeSec * 1000) + 120);
  }
}

export const DEFAULT_AMBIENT_PACK_ZIP_URL =
  'https://github.com/tuanta3012/khosach/releases/download/ambient-pack/sound.zip';

let defaultPackEnsurePromise: Promise<boolean> | null = null;

export async function ensureDefaultAmbientPackInBackground(): Promise<boolean> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    return false;
  }
  if (defaultPackEnsurePromise) {
    return defaultPackEnsurePromise;
  }
  const runPromise = (async () => {
    try {
      const res = await BackgroundReaderAudio.ensureDefaultAmbientPack({
        downloadUrl: DEFAULT_AMBIENT_PACK_ZIP_URL,
      });
      return Boolean(res?.ready);
    } catch (error) {
      console.warn('[AmbientAudio] Silent default pack ensure failed:', error);
      return false;
    } finally {
      defaultPackEnsurePromise = null;
    }
  })();
  defaultPackEnsurePromise = runPromise;
  return runPromise;
}

export const ambientAudioService = new AmbientAudioController();
