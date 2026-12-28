package com.khosach.ebookfolderpicker;

/**
 * Broadcast-grade real-time speech loudness leveler and soft-knee transient limiter
 * for 24 kHz mono 16-bit PCM speech playback.
 */
final class SpeechPcmLeveler {
    private final double targetRms;
    private final double noiseGateRms;
    private final double minGain;
    private final double maxGain;
    private final double kneeStart;
    private final double ceiling;

    private final double shortAttackAlpha;
    private final double shortReleaseAlpha;
    private final double slowUpAlpha;
    private final double slowDownAlpha;
    private final double agcSmoothAlpha;
    private final double fastAttackAlpha;
    private final double fastReleaseAlpha;

    private double shortEnergyEnv;
    private double slowEnergyEnv;
    private double currentAgcGain;
    private double fastPeakEnv;

    SpeechPcmLeveler(int sampleRateHz) {
        int sr = Math.max(8000, sampleRateHz);
        this.targetRms = 0.148;
        this.noiseGateRms = 0.016;
        this.minGain = 0.42;
        this.maxGain = 1.85;
        this.kneeStart = 0.36;
        this.ceiling = 0.74;

        this.shortAttackAlpha = alphaForTimeSec(sr, 0.035);
        this.shortReleaseAlpha = alphaForTimeSec(sr, 0.18);
        this.slowUpAlpha = alphaForTimeSec(sr, 0.25);
        this.slowDownAlpha = alphaForTimeSec(sr, 1.4);
        this.agcSmoothAlpha = alphaForTimeSec(sr, 0.12);
        this.fastAttackAlpha = alphaForTimeSec(sr, 0.0012);
        this.fastReleaseAlpha = alphaForTimeSec(sr, 0.075);

        reset();
    }

    synchronized void reset() {
        double initEnergy = targetRms * targetRms;
        this.shortEnergyEnv = initEnergy;
        this.slowEnergyEnv = initEnergy;
        this.currentAgcGain = 1.0;
        this.fastPeakEnv = 0.0;
    }

    /**
     * Copies [srcOffset .. srcOffset + length) from src into dst[0 .. length) while normalizing
     * speech RMS loudness and catching sudden transient spikes with a soft-knee limiter.
     */
    synchronized void processPcm16LeInto(byte[] src, int srcOffset, byte[] dst, int length) {
        if (src == null || dst == null || length <= 1) return;
        int usableBytes = Math.min(length, Math.min(src.length - srcOffset, dst.length)) & ~1;
        if (usableBytes <= 0) return;

        final double maxOvershoot = ceiling - kneeStart;
        final double hardClip = Math.min(0.95, ceiling + 0.08);
        double shortEnv = this.shortEnergyEnv;
        double slowEnv = this.slowEnergyEnv;
        double agcGain = this.currentAgcGain;
        double peakEnv = this.fastPeakEnv;

        for (int b = 0; b < usableBytes; b += 2) {
            int lo = src[srcOffset + b] & 0xFF;
            int hi = src[srcOffset + b + 1];
            short pcm = (short) ((hi << 8) | lo);
            double sample = pcm / 32768.0;
            double sq = sample * sample;

            double shortAlpha = sq > shortEnv ? shortAttackAlpha : shortReleaseAlpha;
            shortEnv += shortAlpha * (sq - shortEnv);
            double shortRms = Math.sqrt(Math.max(0.0, shortEnv));

            if (shortRms >= noiseGateRms) {
                double slowAlpha = sq > slowEnv ? slowUpAlpha : slowDownAlpha;
                slowEnv += slowAlpha * (sq - slowEnv);
            }

            double slowRms = Math.sqrt(Math.max(0.0, slowEnv));
            double desiredAgc = targetRms / Math.max(slowRms, noiseGateRms);
            if (desiredAgc < minGain) desiredAgc = minGain;
            else if (desiredAgc > maxGain) desiredAgc = maxGain;
            agcGain += agcSmoothAlpha * (desiredAgc - agcGain);

            double leveled = sample * agcGain;
            double absLeveled = Math.abs(leveled);
            double fastAlpha = absLeveled > peakEnv ? fastAttackAlpha : fastReleaseAlpha;
            peakEnv += fastAlpha * (absLeveled - peakEnv);

            double peakGain = 1.0;
            if (peakEnv > kneeStart && maxOvershoot > 0.0) {
                double overshoot = peakEnv - kneeStart;
                double compressedPeak =
                    kneeStart + maxOvershoot * (overshoot / (overshoot + maxOvershoot));
                peakGain = compressedPeak / peakEnv;
            }

            double out = leveled * peakGain;
            if (out > hardClip) out = hardClip;
            else if (out < -hardClip) out = -hardClip;

            int quantized = (int) Math.round(out * 32767.0);
            if (quantized > 32767) quantized = 32767;
            else if (quantized < -32768) quantized = -32768;

            dst[b] = (byte) (quantized & 0xFF);
            dst[b + 1] = (byte) ((quantized >> 8) & 0xFF);
        }

        this.shortEnergyEnv = shortEnv;
        this.slowEnergyEnv = slowEnv;
        this.currentAgcGain = agcGain;
        this.fastPeakEnv = peakEnv;
    }

    private static double alphaForTimeSec(int sampleRate, double timeSec) {
        if (timeSec <= 0.0) return 1.0;
        return 1.0 - Math.exp(-1.0 / (sampleRate * timeSec));
    }
}
