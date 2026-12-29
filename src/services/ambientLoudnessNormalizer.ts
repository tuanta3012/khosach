/**
 * Automatic two-layer loudness normalization math & persistent cache for external
 * local ambient music tracks.
 *
 * Target loudness matches the measured average RMS of the built-in synthesized
 * ambient loops (~ -20.0 dBFS / RMS 0.10), so external songs sit naturally under
 * leveled speech (~ -16.6 dBFS / RMS 0.148) with zero UI controls needed.
 */

export const TARGET_MUSIC_RMS = 0.10;
export const SILENCE_GATE_RMS = 0.008;
export const MIN_TRACK_GAIN = 0.15; // ~ -16.48 dB
export const MAX_TRACK_GAIN = 4.0; // ~ +12.04 dB
export const PEAK_HEADROOM = 0.92; // ~ -0.72 dBFS
export const HIGH_ENERGY_RMS_CAP_STRICT = 0.18; // Android API 23-27 fallback (no DynamicsProcessing)
export const HIGH_ENERGY_RMS_CAP_COMPRESSED = 0.24; // With active real-time compressor/limiter
export const DEFAULT_INITIAL_TRACK_GAIN = 0.75; // Safe start while an uncached track analyzes
export const MAX_LOUDNESS_CACHE_ENTRIES = 2000;
export const LOUDNESS_CACHE_STORAGE_KEY = 'khosach_ambient_loudness_cache_v1';
export const MAX_BOOST_MILLIBELS = 1200; // +12 dB cap for LoudnessEnhancer

export interface AmbientTrackMetrics {
  activeRms: number;
  peak: number;
  highEnergyRms: number;
}

export interface AmbientLoudnessProfile extends AmbientTrackMetrics {
  gainFactor: number;
  updatedAt: number;
}

export interface GainSplitResult {
  playerVolume: number;
  boostMillibels: number;
}

export interface KeyValueStorageAdapter {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function buildLocalTrackCacheKey(
  idOrName: string,
  sizeBytes = 0,
  lastModified = 0,
): string {
  const cleanId = (idOrName || '').trim();
  const safeSize = Number.isFinite(sizeBytes) && sizeBytes > 0 ? Math.floor(sizeBytes) : 0;
  const safeMod = Number.isFinite(lastModified) && lastModified > 0 ? Math.floor(lastModified) : 0;
  return `${cleanId}|${safeSize}|${safeMod}`;
}

export function computePercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const p = clamp(percentile, 0, 1);
  const idx = p * (sortedValues.length - 1);
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  if (lower === upper) return sortedValues[lower];
  const weight = idx - lower;
  return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight;
}

export function computeNormalizedTrackGain(
  metrics: AmbientTrackMetrics,
  hasDynamicLimiter = true,
): number {
  const activeRms = Number.isFinite(metrics.activeRms) ? metrics.activeRms : 0;
  if (activeRms <= 0.0001) {
    return 1.0;
  }

  let gain = TARGET_MUSIC_RMS / activeRms;

  const highEnergyRms = Number.isFinite(metrics.highEnergyRms) ? metrics.highEnergyRms : 0;
  if (highEnergyRms > 0.0001) {
    const energyCap = hasDynamicLimiter
      ? HIGH_ENERGY_RMS_CAP_COMPRESSED
      : HIGH_ENERGY_RMS_CAP_STRICT;
    const highEnergyLimit = energyCap / highEnergyRms;
    if (highEnergyLimit < gain) {
      gain = highEnergyLimit;
    }
  }

  const peak = Number.isFinite(metrics.peak) ? metrics.peak : 0;
  if (peak > 0.0001) {
    const peakLimit = PEAK_HEADROOM / peak;
    if (peakLimit < gain) {
      gain = peakLimit;
    }
  }

  return clamp(gain, MIN_TRACK_GAIN, MAX_TRACK_GAIN);
}

export function selectSampleWindowStarts(
  durationSec: number,
  windowSec = 2.5,
  maxWindows = 8,
): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [0];
  const safeWindow = Math.max(0.5, windowSec);
  const safeMax = Math.max(1, Math.floor(maxWindows));

  if (durationSec <= safeWindow * 1.5) {
    return [0];
  }

  const maxStart = Math.max(0, durationSec - safeWindow);
  const targetCount = Math.min(safeMax, Math.max(1, Math.floor(durationSec / safeWindow)));
  if (targetCount === 1) {
    return [maxStart * 0.5];
  }

  // Skip very edge silence when track is reasonably long
  const marginStart = durationSec >= 30 ? Math.min(durationSec * 0.06, maxStart * 0.5) : 0;
  const marginEnd = durationSec >= 30 ? Math.max(marginStart, Math.min(maxStart, durationSec * 0.9 - safeWindow)) : maxStart;
  const span = Math.max(0, marginEnd - marginStart);

  const starts: number[] = [];
  for (let i = 0; i < targetCount; i += 1) {
    const ratio = i / (targetCount - 1);
    const start = marginStart + span * ratio;
    if (starts.length === 0 || start > starts[starts.length - 1] + 0.05) {
      starts.push(start);
    }
  }
  return starts.length > 0 ? starts : [0];
}

export function measureLoudnessMetricsFromChannels(
  channels: readonly Float32Array[],
  sampleRate: number,
  frameDurationSec = 0.4,
): AmbientTrackMetrics | null {
  if (!channels || channels.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return null;
  }
  const length = channels[0]?.length ?? 0;
  if (length <= 0) return null;

  const channelCount = channels.length;
  const frameSize = Math.max(64, Math.floor(sampleRate * Math.max(0.05, frameDurationSec)));
  const frameRmsList: number[] = [];
  let globalPeak = 0;

  for (let offset = 0; offset < length; offset += frameSize) {
    const end = Math.min(length, offset + frameSize);
    const count = end - offset;
    if (count < 32) break;

    let sumSq = 0;
    for (let i = offset; i < end; i += 1) {
      for (let ch = 0; ch < channelCount; ch += 1) {
        const s = channels[ch][i];
        if (!Number.isFinite(s)) continue;
        const abs = Math.abs(s);
        if (abs > globalPeak) globalPeak = abs;
        sumSq += s * s;
      }
    }
    const frameRms = Math.sqrt(sumSq / (count * channelCount));
    frameRmsList.push(frameRms);
  }

  if (frameRmsList.length === 0 || globalPeak <= 0.0001) {
    return null;
  }

  let activeFrames = frameRmsList.filter((r) => r >= SILENCE_GATE_RMS);
  if (activeFrames.length === 0) {
    activeFrames = frameRmsList.filter((r) => r > 0.0001);
  }
  if (activeFrames.length === 0) {
    return null;
  }

  let activeSumSq = 0;
  for (const r of activeFrames) {
    activeSumSq += r * r;
  }
  const activeRms = Math.sqrt(activeSumSq / activeFrames.length);
  const sorted = [...activeFrames].sort((a, b) => a - b);
  const highEnergyRms = computePercentile(sorted, 0.92);

  return {
    activeRms,
    peak: Math.min(2.0, globalPeak),
    highEnergyRms,
  };
}

export function splitPlayerVolumeAndBoost(
  effectiveGain: number,
  maxPlayerVolume = 1.0,
): GainSplitResult {
  const safeMax = clamp(maxPlayerVolume, 0.1, 1.0);
  const safeGain = Number.isFinite(effectiveGain) ? Math.max(0, effectiveGain) : 0;
  if (safeGain <= safeMax) {
    return {
      playerVolume: safeGain,
      boostMillibels: 0,
    };
  }
  const ratio = safeGain / safeMax;
  const db = 20 * Math.log10(ratio);
  const boostMillibels = clamp(Math.round(db * 100), 0, MAX_BOOST_MILLIBELS);
  return {
    playerVolume: safeMax,
    boostMillibels,
  };
}

function getDefaultStorage(): KeyValueStorageAdapter | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return null;
}

function isValidProfile(raw: unknown): raw is AmbientLoudnessProfile {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.activeRms === 'number' && Number.isFinite(obj.activeRms) && obj.activeRms >= 0 &&
    typeof obj.peak === 'number' && Number.isFinite(obj.peak) && obj.peak >= 0 &&
    typeof obj.highEnergyRms === 'number' && Number.isFinite(obj.highEnergyRms) && obj.highEnergyRms >= 0 &&
    typeof obj.gainFactor === 'number' && Number.isFinite(obj.gainFactor) && obj.gainFactor > 0 &&
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
  );
}

export class AmbientLoudnessCache {
  private readonly storage: KeyValueStorageAdapter | null;
  private readonly storageKey: string;
  private readonly maxEntries: number;
  private entries = new Map<string, AmbientLoudnessProfile>();
  private loaded = false;

  constructor(options?: {
    storage?: KeyValueStorageAdapter | null;
    storageKey?: string;
    maxEntries?: number;
  }) {
    this.storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
    this.storageKey = options?.storageKey || LOUDNESS_CACHE_STORAGE_KEY;
    this.maxEntries = Math.max(10, Math.floor(options?.maxEntries ?? MAX_LOUDNESS_CACHE_ENTRIES));
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const loadedPairs: Array<[string, AmbientLoudnessProfile]> = [];
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (key && isValidProfile(value)) {
          loadedPairs.push([
            key,
            {
              activeRms: value.activeRms,
              peak: value.peak,
              highEnergyRms: value.highEnergyRms,
              gainFactor: clamp(value.gainFactor, MIN_TRACK_GAIN, MAX_TRACK_GAIN),
              updatedAt: value.updatedAt,
            },
          ]);
        }
      }
      loadedPairs.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const startIdx = Math.max(0, loadedPairs.length - this.maxEntries);
      for (let i = startIdx; i < loadedPairs.length; i += 1) {
        const [k, v] = loadedPairs[i];
        this.entries.set(k, v);
      }
    } catch {
      // Corrupt cache should never interrupt playback
      this.entries.clear();
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      const obj: Record<string, AmbientLoudnessProfile> = {};
      for (const [key, value] of this.entries.entries()) {
        obj[key] = value;
      }
      this.storage.setItem(this.storageKey, JSON.stringify(obj));
    } catch {
      // Ignore quota exceeded or storage restrictions
    }
  }

  public get(key: string): AmbientLoudnessProfile | null {
    if (!key) return null;
    this.ensureLoaded();
    const hit = this.entries.get(key);
    if (!hit) return null;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  public set(key: string, metrics: AmbientTrackMetrics, gainFactor: number, now = Date.now()): AmbientLoudnessProfile {
    this.ensureLoaded();
    const profile: AmbientLoudnessProfile = {
      activeRms: metrics.activeRms,
      peak: metrics.peak,
      highEnergyRms: metrics.highEnergyRms,
      gainFactor: clamp(gainFactor, MIN_TRACK_GAIN, MAX_TRACK_GAIN),
      updatedAt: now,
    };
    if (key) {
      this.entries.delete(key);
      this.entries.set(key, profile);
      while (this.entries.size > this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
      this.persist();
    }
    return profile;
  }

  public size(): number {
    this.ensureLoaded();
    return this.entries.size;
  }
}
