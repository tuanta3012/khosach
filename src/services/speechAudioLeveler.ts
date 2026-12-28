export interface SpeechPcmLevelerOptions {
  sampleRate?: number;
  targetRms?: number;
  noiseGateRms?: number;
  minGain?: number;
  maxGain?: number;
  kneeStart?: number;
  ceiling?: number;
}

/**
 * Smooth broadcast-grade voice loudness leveler and soft-knee peak limiter for 16-bit/float PCM narration.
 *
 * Uses a gated slow RMS follower to level quiet vs hot chunks/voices evenly without lifting silent pauses,
 * paired with a 1.2ms fast soft-knee transient limiter so sudden exclamations never spike ("vống lên").
 */
export class SpeechPcmLeveler {
  private readonly sampleRate: number;
  private readonly targetRms: number;
  private readonly noiseGateRms: number;
  private readonly minGain: number;
  private readonly maxGain: number;
  private readonly kneeStart: number;
  private readonly ceiling: number;

  private readonly shortAttackAlpha: number;
  private readonly shortReleaseAlpha: number;
  private readonly slowUpAlpha: number;
  private readonly slowDownAlpha: number;
  private readonly agcSmoothAlpha: number;
  private readonly fastAttackAlpha: number;
  private readonly fastReleaseAlpha: number;

  private shortEnergyEnv: number;
  private slowEnergyEnv: number;
  private currentAgcGain: number;
  private fastPeakEnv: number;

  constructor(options: SpeechPcmLevelerOptions = {}) {
    this.sampleRate = Math.max(8000, Math.round(options.sampleRate || 24000));
    this.targetRms = clamp(options.targetRms ?? 0.148, 0.05, 0.35);
    this.noiseGateRms = clamp(options.noiseGateRms ?? 0.016, 0.002, 0.06);
    this.minGain = clamp(options.minGain ?? 0.42, 0.2, 1.0);
    this.maxGain = clamp(options.maxGain ?? 1.85, 1.0, 3.0);
    this.kneeStart = clamp(options.kneeStart ?? 0.36, 0.15, 0.75);
    this.ceiling = clamp(options.ceiling ?? 0.74, this.kneeStart + 0.08, 0.92);

    this.shortAttackAlpha = alphaForTimeSec(this.sampleRate, 0.035);
    this.shortReleaseAlpha = alphaForTimeSec(this.sampleRate, 0.18);
    this.slowUpAlpha = alphaForTimeSec(this.sampleRate, 0.25);
    this.slowDownAlpha = alphaForTimeSec(this.sampleRate, 1.4);
    this.agcSmoothAlpha = alphaForTimeSec(this.sampleRate, 0.12);
    this.fastAttackAlpha = alphaForTimeSec(this.sampleRate, 0.0012);
    this.fastReleaseAlpha = alphaForTimeSec(this.sampleRate, 0.075);

    const initEnergy = this.targetRms * this.targetRms;
    this.shortEnergyEnv = initEnergy;
    this.slowEnergyEnv = initEnergy;
    this.currentAgcGain = 1.0;
    this.fastPeakEnv = 0.0;
  }

  public reset(): void {
    const initEnergy = this.targetRms * this.targetRms;
    this.shortEnergyEnv = initEnergy;
    this.slowEnergyEnv = initEnergy;
    this.currentAgcGain = 1.0;
    this.fastPeakEnv = 0.0;
  }

  public processFloat32InPlace(samples: Float32Array): Float32Array {
    const maxOvershoot = this.ceiling - this.kneeStart;
    const hardClip = Math.min(0.95, this.ceiling + 0.08);
    let shortEnv = this.shortEnergyEnv;
    let slowEnv = this.slowEnergyEnv;
    let agcGain = this.currentAgcGain;
    let peakEnv = this.fastPeakEnv;

    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i];
      const sq = sample * sample;

      const shortAlpha = sq > shortEnv ? this.shortAttackAlpha : this.shortReleaseAlpha;
      shortEnv += shortAlpha * (sq - shortEnv);
      const shortRms = Math.sqrt(Math.max(0, shortEnv));

      if (shortRms >= this.noiseGateRms) {
        const slowAlpha = sq > slowEnv ? this.slowUpAlpha : this.slowDownAlpha;
        slowEnv += slowAlpha * (sq - slowEnv);
      }

      const slowRms = Math.sqrt(Math.max(0, slowEnv));
      const desiredAgc = clamp(
        this.targetRms / Math.max(slowRms, this.noiseGateRms),
        this.minGain,
        this.maxGain,
      );
      agcGain += this.agcSmoothAlpha * (desiredAgc - agcGain);

      const leveled = sample * agcGain;
      const absLeveled = Math.abs(leveled);
      const fastAlpha = absLeveled > peakEnv ? this.fastAttackAlpha : this.fastReleaseAlpha;
      peakEnv += fastAlpha * (absLeveled - peakEnv);

      let peakGain = 1.0;
      if (peakEnv > this.kneeStart && maxOvershoot > 0) {
        const overshoot = peakEnv - this.kneeStart;
        const compressedPeak =
          this.kneeStart + maxOvershoot * (overshoot / (overshoot + maxOvershoot));
        peakGain = compressedPeak / peakEnv;
      }

      let out = leveled * peakGain;
      if (out > hardClip) out = hardClip;
      else if (out < -hardClip) out = -hardClip;
      samples[i] = out;
    }

    this.shortEnergyEnv = shortEnv;
    this.slowEnergyEnv = slowEnv;
    this.currentAgcGain = agcGain;
    this.fastPeakEnv = peakEnv;
    return samples;
  }

  public getCurrentAgcGain(): number {
    return this.currentAgcGain;
  }
}

function alphaForTimeSec(sampleRate: number, timeSec: number): number {
  if (timeSec <= 0) return 1;
  return 1 - Math.exp(-1 / (sampleRate * timeSec));
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}
