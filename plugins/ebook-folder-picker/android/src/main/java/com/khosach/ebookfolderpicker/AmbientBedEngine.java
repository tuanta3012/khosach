package com.khosach.ebookfolderpicker;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Log;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Lightweight procedural VOV late-night & nature ambient bed engine running inside BackgroundReaderService.
 * Uses 24 kHz mono 16-bit PCM AudioTrack with smooth crossfading, auto-ducking, and zero external audio assets.
 */
public final class AmbientBedEngine {
    private static final String TAG = "AmbientBedEngine";
    private static final int SAMPLE_RATE = 24000;
    private static final int LOOP_SECONDS = 16;
    private static final int LOOP_SAMPLES = SAMPLE_RATE * LOOP_SECONDS;
    private static final int BLOCK_SAMPLES = 1024; // ~42.6ms latency for crisp ducking & fades

    private static final double[][] PROGRESSIONS = {
        // Variation 0: Fmaj7 -> Dm9 -> Bbmaj7 -> Csus4
        { 174.61, 220.0, 261.63, 329.63, 440.0, 146.83, 220.0, 261.63, 329.63, 392.0, 116.54, 174.61, 220.0, 293.66, 349.23, 130.81, 196.0, 261.63, 293.66, 392.0 },
        // Variation 1: Am9 -> Fmaj7 -> Dm7 -> Em7
        { 110.0, 164.81, 246.94, 261.63, 329.63, 174.61, 220.0, 261.63, 329.63, 392.0, 146.83, 220.0, 261.63, 349.23, 440.0, 164.81, 246.94, 293.66, 392.0, 493.88 },
        // Variation 2: Cmaj9 -> Am7 -> Fmaj7 -> G6
        { 130.81, 196.0, 246.94, 293.66, 329.63, 110.0, 196.0, 261.63, 329.63, 392.0, 174.61, 220.0, 261.63, 329.63, 440.0, 196.0, 246.94, 293.66, 329.63, 392.0 },
        // Variation 3: Dm9 -> Bbmaj7 -> Gm7 -> A7sus4
        { 146.83, 220.0, 261.63, 329.63, 392.0, 116.54, 174.61, 220.0, 293.66, 349.23, 196.0, 233.08, 293.66, 349.23, 440.0, 110.0, 164.81, 220.0, 293.66, 329.63 }
    };

    private static final double[][] FLUTE_SCALES = {
        { 293.66, 329.63, 392.0, 440.0, 523.25, 440.0, 392.0, 329.63 },
        { 261.63, 293.66, 349.23, 392.0, 440.0, 392.0, 349.23, 293.66 },
        { 329.63, 392.0, 440.0, 523.25, 587.33, 523.25, 440.0, 392.0 },
        { 293.66, 349.23, 392.0, 440.0, 523.25, 440.0, 392.0, 293.66 }
    };

    private final Object lock = new Object();
    private final Map<String, float[]> melodicLoopCache = new LinkedHashMap<String, float[]>(4, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, float[]> eldest) {
            return size() > 2;
        }
    };

    private final LocalAmbientFolderPlayer localPlayer = new LocalAmbientFolderPlayer();

    private boolean enabled = false;
    private String preset = "vov_piano";
    private int variation = 0;
    private float speakingVolume = 0.07f;
    private float pauseVolume = 0.20f;
    private int crossfadeMs = 1400;
    private String phase = "idle"; // idle | loading | playing | between | paused
    private String musicSource = "synth"; // synth | local_folder
    private String localFolderUri = "";
    private float externalFocusScale = 1.0f;
    private volatile Context appContext = null;
    private boolean released = false;

    public AmbientBedEngine() {
        localPlayer.setEmptyFolderListener(emptyUri -> {
            boolean startSynth = false;
            synchronized (lock) {
                if (released) return;
                String expectedUri = resolveEffectiveLocalUriLocked();
                if (emptyUri != null
                    && (emptyUri.equals(expectedUri) || DefaultAmbientPackManager.isDefaultPackUri(emptyUri))
                    && shouldBeAudibleLocked()
                    && workerThread == null) {
                    startWorkerLocked();
                    startSynth = true;
                }
                lock.notifyAll();
            }
            if (startSynth) {
                Log.i(TAG, "Falling back to synth ambient bed because ambient folder has no playable audio.");
            }
        });
    }

    public void setContext(Context context) {
        if (context != null) {
            this.appContext = context.getApplicationContext();
        }
        localPlayer.setContext(context);
    }

    private Thread workerThread = null;
    private volatile AudioTrack activeTrack = null;

    // Crossfade playback state (owned by worker thread)
    private String activeGeneratorKey = "";
    private String prevGeneratorKey = "";
    private float[] activeLoop = null;
    private float[] prevLoop = null;
    private int activeCursor = 0;
    private int prevCursor = 0;
    private float crossfadeProgress = 1.0f;
    private float crossfadeStepPerSample = 1.0f / (SAMPLE_RATE * 1.4f);

    // Master gain envelope
    private float currentMasterGain = 0.0f;

    // Continuous streaming nature filter states (owned by worker thread)
    private long prngState = 104729L;
    private double rainB0 = 0.0, rainB1 = 0.0, rainB2 = 0.0, rainLp = 0.0;
    private int dropCooldown = 4000;
    private double dropPhase = 0.0, dropFreq = 700.0, dropEnv = 0.0;
    private double windBrown = 0.0, windBp1 = 0.0, windBp2 = 0.0, windLp = 0.0;
    private double streamB0 = 0.0, streamB1 = 0.0, streamFlow = 0.0, streamLp = 0.0;
    private long natureSampleClock = 0L;

    public void updateConfig(
        boolean enabled,
        String preset,
        int variation,
        float speakingVolume,
        float pauseVolume,
        int crossfadeMs,
        String phase
    ) {
        updateConfig(
            enabled,
            preset,
            variation,
            speakingVolume,
            pauseVolume,
            crossfadeMs,
            phase,
            "synth",
            ""
        );
    }

    public void updateConfig(
        boolean enabled,
        String preset,
        int variation,
        float speakingVolume,
        float pauseVolume,
        int crossfadeMs,
        String phase,
        String musicSource,
        String localFolderUri
    ) {
        final boolean cfgEnabled;
        final boolean useLocal;
        final String cfgFolderUri;
        final float cfgSpeakingVol;
        final float cfgPauseVol;
        final int cfgCrossfadeMs;
        final String cfgPhase;
        final float cfgFocusScale;

        synchronized (lock) {
            if (released) return;
            this.enabled = enabled;
            if (preset != null && !preset.trim().isEmpty()) {
                this.preset = sanitizePreset(preset);
            }
            this.variation = Math.abs(variation) % 4;
            this.speakingVolume = clamp(speakingVolume, 0.0f, 0.55f);
            this.pauseVolume = clamp(pauseVolume, 0.0f, 0.75f);
            this.crossfadeMs = Math.max(300, Math.min(3500, crossfadeMs));
            if (phase != null && !phase.trim().isEmpty()) {
                this.phase = phase.trim();
            }
            this.musicSource = "local_folder".equals(musicSource != null ? musicSource.trim() : "")
                ? "local_folder"
                : "synth";
            this.localFolderUri = localFolderUri != null ? localFolderUri.trim() : "";

            cfgFolderUri = resolveEffectiveLocalUriLocked();
            useLocal = !cfgFolderUri.isEmpty() && localPlayer.hasPlayableTracks(cfgFolderUri);
            if (!useLocal && shouldBeAudibleLocked() && workerThread == null) {
                startWorkerLocked();
            }
            cfgEnabled = this.enabled;
            cfgSpeakingVol = this.speakingVolume;
            cfgPauseVol = this.pauseVolume;
            cfgCrossfadeMs = this.crossfadeMs;
            cfgPhase = this.phase;
            cfgFocusScale = this.externalFocusScale;
            lock.notifyAll();
        }

        localPlayer.updateConfig(
            cfgEnabled && useLocal,
            useLocal,
            useLocal ? cfgFolderUri : "",
            cfgSpeakingVol,
            cfgPauseVol,
            cfgCrossfadeMs,
            useLocal ? cfgPhase : "idle",
            cfgFocusScale
        );
    }

    public void reloadDefaultPackIfActive() {
        final boolean cfgEnabled;
        final boolean useLocal;
        final String cfgTargetUri;
        final float cfgSpeakingVol;
        final float cfgPauseVol;
        final int cfgCrossfadeMs;
        final String cfgPhase;
        final float cfgFocusScale;

        synchronized (lock) {
            if (released || "local_folder".equals(musicSource)) {
                return;
            }
            cfgTargetUri = resolveEffectiveLocalUriLocked();
            useLocal = !cfgTargetUri.isEmpty() && localPlayer.hasPlayableTracks(cfgTargetUri);
            if (!useLocal) {
                return;
            }
            cfgEnabled = this.enabled;
            cfgSpeakingVol = this.speakingVolume;
            cfgPauseVol = this.pauseVolume;
            cfgCrossfadeMs = this.crossfadeMs;
            cfgPhase = this.phase;
            cfgFocusScale = this.externalFocusScale;
            lock.notifyAll();
        }

        localPlayer.forceRescanUri(cfgTargetUri);
        localPlayer.updateConfig(
            cfgEnabled && useLocal,
            useLocal,
            cfgTargetUri,
            cfgSpeakingVol,
            cfgPauseVol,
            cfgCrossfadeMs,
            useLocal ? cfgPhase : "idle",
            cfgFocusScale
        );
    }

    public void setPhase(String phase) {
        final boolean useLocal;
        final String nextPhase;
        synchronized (lock) {
            if (released) return;
            String next = phase != null ? phase.trim() : "idle";
            if (next.equals(this.phase)) return;
            this.phase = next;
            useLocal = shouldUseLocalFolderLocked();
            nextPhase = next;
            if (!useLocal && shouldBeAudibleLocked() && workerThread == null) {
                startWorkerLocked();
            }
            lock.notifyAll();
        }
        localPlayer.setPhase(useLocal ? nextPhase : "idle");
    }

    public void setAudioFocusScale(float scale) {
        final float clamped;
        synchronized (lock) {
            if (released) return;
            this.externalFocusScale = clamp(scale, 0.0f, 1.0f);
            clamped = this.externalFocusScale;
            lock.notifyAll();
        }
        localPlayer.setAudioFocusScale(clamped);
    }

    public void skipToNextTrack() {
        final boolean useLocal;
        synchronized (lock) {
            if (released) return;
            useLocal = shouldUseLocalFolderLocked();
        }
        if (useLocal) {
            localPlayer.skipToNextTrack();
        }
    }

    public void resetToIdle() {
        AudioTrack trackToStop;
        synchronized (lock) {
            if (released) return;
            this.phase = "idle";
            this.currentMasterGain = 0.0f;
            trackToStop = this.activeTrack;
            this.activeTrack = null;
            this.activeGeneratorKey = "";
            this.prevGeneratorKey = "";
            this.activeLoop = null;
            this.prevLoop = null;
            lock.notifyAll();
        }
        localPlayer.resetToIdle();
        releaseTrackQuietly(trackToStop);
    }

    public void stopImmediately() {
        Thread threadToJoin = null;
        AudioTrack trackToStop;
        synchronized (lock) {
            this.enabled = false;
            this.phase = "idle";
            this.released = true;
            this.currentMasterGain = 0.0f;
            trackToStop = this.activeTrack;
            this.activeTrack = null;
            threadToJoin = this.workerThread;
            this.workerThread = null;
            lock.notifyAll();
        }
        localPlayer.stopImmediately();
        releaseTrackQuietly(trackToStop);
        if (threadToJoin != null && threadToJoin != Thread.currentThread()) {
            try {
                threadToJoin.interrupt();
                threadToJoin.join(300L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private String resolveEffectiveLocalUriLocked() {
        if ("local_folder".equals(musicSource)) {
            if (localFolderUri != null && !localFolderUri.isEmpty()) {
                return localFolderUri;
            }
            return "";
        }
        Context ctx = appContext;
        if (ctx != null && DefaultAmbientPackManager.hasDefaultPackTracks(ctx)) {
            return DefaultAmbientPackManager.DEFAULT_PACK_INTERNAL_URI;
        }
        return "";
    }

    private boolean shouldUseLocalFolderLocked() {
        String targetUri = resolveEffectiveLocalUriLocked();
        return !targetUri.isEmpty() && localPlayer.hasPlayableTracks(targetUri);
    }

    private boolean shouldBeAudibleLocked() {
        return enabled && ("playing".equals(phase) || "loading".equals(phase) || "between".equals(phase));
    }

    private float computeTargetGainLocked() {
        if (!shouldBeAudibleLocked() || shouldUseLocalFolderLocked()) {
            return 0.0f;
        }
        float base = ("loading".equals(phase) || "between".equals(phase)) ? pauseVolume : speakingVolume;
        return base * externalFocusScale;
    }

    private void startWorkerLocked() {
        workerThread = new Thread(this::runAudioLoop, "KhoSach-AmbientBed");
        workerThread.setDaemon(true);
        workerThread.start();
    }

    private void runAudioLoop() {
        final short[] pcmShort = new short[BLOCK_SAMPLES];
        final float[] dryBlock = new float[BLOCK_SAMPLES];
        final float[] prevBlock = new float[BLOCK_SAMPLES];
        AudioTrack track = null;

        try {
            while (true) {
                boolean isReleased;
                boolean wantsAudible;
                String reqPreset;
                int reqVariation;
                int reqCrossfadeMs;
                float targetGain;

                synchronized (lock) {
                    isReleased = released;
                    if (isReleased) break;
                    wantsAudible = shouldBeAudibleLocked() && !shouldUseLocalFolderLocked();
                    targetGain = computeTargetGainLocked();

                    if (!wantsAudible && currentMasterGain <= 0.0003f) {
                        if (track != null) {
                            releaseTrackQuietly(track);
                            track = null;
                            activeTrack = null;
                        }
                        activeGeneratorKey = "";
                        prevGeneratorKey = "";
                        activeLoop = null;
                        prevLoop = null;
                        lock.wait(2000L);
                        continue;
                    }
                    reqPreset = preset;
                    reqVariation = variation;
                    reqCrossfadeMs = crossfadeMs;
                }

                if (track == null) {
                    track = createAudioTrack();
                    if (track == null) {
                        synchronized (lock) {
                            lock.wait(500L);
                        }
                        continue;
                    }
                    activeTrack = track;
                    track.play();
                }

                String desiredKey = reqPreset + ":" + reqVariation;
                if (!desiredKey.equals(activeGeneratorKey)) {
                    if (!activeGeneratorKey.isEmpty()) {
                        prevGeneratorKey = activeGeneratorKey;
                        prevLoop = activeLoop;
                        prevCursor = activeCursor;
                        crossfadeProgress = 0.0f;
                        crossfadeStepPerSample = 1.0f / Math.max(2400.0f, (reqCrossfadeMs / 1000.0f) * SAMPLE_RATE);
                    } else {
                        crossfadeProgress = 1.0f;
                    }
                    activeGeneratorKey = desiredKey;
                    activeLoop = isNaturePreset(reqPreset) ? null : getOrGenerateLoop(reqPreset, reqVariation);
                    activeCursor = 0;
                }

                // Synthesize current slot block
                fillSourceBlock(reqPreset, reqVariation, activeLoop, dryBlock, true);
                if (crossfadeProgress < 1.0f && !prevGeneratorKey.isEmpty()) {
                    String[] parts = prevGeneratorKey.split(":", 2);
                    String pPreset = parts[0];
                    int pVar = parts.length > 1 ? safeParseInt(parts[1], 0) : 0;
                    fillSourceBlock(pPreset, pVar, prevLoop, prevBlock, false);
                }

                // Mix crossfade & master envelope smoothly
                float gainStepRate = targetGain > currentMasterGain
                    ? (1.0f / (SAMPLE_RATE * 0.55f))
                    : (targetGain <= 0.0001f ? (1.0f / (SAMPLE_RATE * 0.68f)) : (1.0f / (SAMPLE_RATE * 0.42f)));
                float maxGainStep = Math.max(0.00001f, Math.max(targetGain, currentMasterGain) * gainStepRate * 2.5f + 0.000015f);

                for (int i = 0; i < BLOCK_SAMPLES; i += 1) {
                    float sample = dryBlock[i];
                    if (crossfadeProgress < 1.0f && !prevGeneratorKey.isEmpty()) {
                        sample = sample * crossfadeProgress + prevBlock[i] * (1.0f - crossfadeProgress);
                        crossfadeProgress += crossfadeStepPerSample;
                        if (crossfadeProgress >= 1.0f) {
                            crossfadeProgress = 1.0f;
                            prevGeneratorKey = "";
                            prevLoop = null;
                        }
                    }
                    float diff = targetGain - currentMasterGain;
                    if (Math.abs(diff) <= maxGainStep) {
                        currentMasterGain = targetGain;
                    } else {
                        currentMasterGain += (diff > 0.0f ? maxGainStep : -maxGainStep);
                    }
                    float out = sample * currentMasterGain;
                    if (out > 0.98f) out = 0.98f;
                    else if (out < -0.98f) out = -0.98f;
                    pcmShort[i] = (short) Math.round(out * 32767.0f);
                }

                int written = track.write(pcmShort, 0, BLOCK_SAMPLES);
                if (written < 0) {
                    releaseTrackQuietly(track);
                    track = null;
                    activeTrack = null;
                    synchronized (lock) {
                        lock.wait(250L);
                    }
                }
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } catch (Exception error) {
            Log.w(TAG, "Ambient audio thread stopped with error", error);
        } finally {
            releaseTrackQuietly(track);
            synchronized (lock) {
                if (activeTrack == track) {
                    activeTrack = null;
                }
                if (workerThread == Thread.currentThread()) {
                    workerThread = null;
                }
            }
        }
    }

    private AudioTrack createAudioTrack() {
        try {
            int minBuf = AudioTrack.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            );
            int bufBytes = Math.max(minBuf * 2, BLOCK_SAMPLES * 4 * 2);
            return new AudioTrack.Builder()
                .setAudioAttributes(
                    new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build()
                )
                .setAudioFormat(
                    new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build()
                )
                .setBufferSizeInBytes(bufBytes)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build();
        } catch (Exception error) {
            Log.w(TAG, "Unable to create AudioTrack for ambient bed", error);
            return null;
        }
    }

    private void fillSourceBlock(
        String presetName,
        int varIdx,
        float[] loopBuf,
        float[] outBlock,
        boolean isPrimary
    ) {
        if (loopBuf != null) {
            int cursor = isPrimary ? activeCursor : prevCursor;
            for (int i = 0; i < BLOCK_SAMPLES; i += 1) {
                outBlock[i] = loopBuf[cursor];
                cursor += 1;
                if (cursor >= loopBuf.length) {
                    cursor = 0;
                }
            }
            if (isPrimary) activeCursor = cursor;
            else prevCursor = cursor;
            return;
        }
        synthesizeNatureBlock(presetName, varIdx, outBlock);
    }

    private void synthesizeNatureBlock(String presetName, int varIdx, float[] outBlock) {
        if ("night_rain".equals(presetName)) {
            double lpAlpha = (1.0 / SAMPLE_RATE) / ((1.0 / (2.0 * Math.PI * 1950.0)) + (1.0 / SAMPLE_RATE));
            for (int i = 0; i < BLOCK_SAMPLES; i += 1) {
                double white = nextPrngDouble() * 2.0 - 1.0;
                rainB0 = 0.99765 * rainB0 + white * 0.099046;
                rainB1 = 0.963 * rainB1 + white * 0.2965164;
                rainB2 = 0.57 * rainB2 + white * 1.0526913;
                double pink = (rainB0 + rainB1 + rainB2 + white * 0.1848) * 0.078;
                double slowBreath = 0.86 + 0.14 * Math.sin((2.0 * Math.PI * natureSampleClock) / (SAMPLE_RATE * 5.2));
                double drop = 0.0;
                if (dropCooldown <= 0) {
                    dropCooldown = 7000 + (int) (nextPrngDouble() * 14000);
                    dropFreq = 480.0 + nextPrngDouble() * 720.0;
                    dropEnv = 0.095;
                    dropPhase = 0.0;
                } else {
                    dropCooldown -= 1;
                }
                if (dropEnv > 0.0005) {
                    dropPhase += (2.0 * Math.PI * dropFreq) / SAMPLE_RATE;
                    drop = dropEnv * Math.sin(dropPhase);
                    dropEnv *= 0.9972;
                }
                double raw = pink * slowBreath + drop;
                rainLp = rainLp + lpAlpha * (raw - rainLp);
                outBlock[i] = (float) Math.tanh(rainLp * 1.15) * 0.88f;
                natureSampleClock += 1;
            }
            return;
        }

        if ("night_wind".equals(presetName)) {
            double lpAlpha = (1.0 / SAMPLE_RATE) / ((1.0 / (2.0 * Math.PI * 1050.0)) + (1.0 / SAMPLE_RATE));
            for (int i = 0; i < BLOCK_SAMPLES; i += 1) {
                double white = nextPrngDouble() * 2.0 - 1.0;
                windBrown = (windBrown + 0.03 * white) / 1.03;
                double gust = 0.55 + 0.45 * Math.sin((2.0 * Math.PI * natureSampleClock) / (SAMPLE_RATE * 8.5) + varIdx);
                double centerHz = 185.0 + 215.0 * gust;
                double f = Math.min(0.38, 2.0 * Math.sin(Math.PI * centerHz / SAMPLE_RATE));
                windBp1 += f * (windBrown * 3.2 - windBp1 - 1.2 * windBp2);
                windBp2 += f * windBp1;
                double raw = (windBp2 * 0.45 + windBrown * 0.82) * (0.62 + 0.38 * gust);
                windLp = windLp + lpAlpha * (raw - windLp);
                outBlock[i] = (float) Math.tanh(windLp * 1.15) * 0.88f;
                natureSampleClock += 1;
            }
            return;
        }

        // soft_stream
        double lpAlpha = (1.0 / SAMPLE_RATE) / ((1.0 / (2.0 * Math.PI * 1800.0)) + (1.0 / SAMPLE_RATE));
        for (int i = 0; i < BLOCK_SAMPLES; i += 1) {
            double white = nextPrngDouble() * 2.0 - 1.0;
            streamB0 = 0.985 * streamB0 + white * 0.08;
            streamB1 = 0.88 * streamB1 + white * 0.14;
            double ripple = 0.74 + 0.26 * Math.sin((2.0 * Math.PI * natureSampleClock) / (SAMPLE_RATE * 2.9) + varIdx);
            double trickleHz = 340.0 + 180.0 * Math.sin((2.0 * Math.PI * natureSampleClock) / (SAMPLE_RATE * 3.4));
            streamFlow = 0.92 * streamFlow + 0.08 * Math.sin((2.0 * Math.PI * trickleHz * natureSampleClock) / SAMPLE_RATE) * (streamB1 * 2.0);
            double raw = (streamB0 * 0.65 + streamFlow * 0.45) * ripple;
            streamLp = streamLp + lpAlpha * (raw - streamLp);
            outBlock[i] = (float) Math.tanh(streamLp * 1.15) * 0.88f;
            natureSampleClock += 1;
        }
    }

    private float[] getOrGenerateLoop(String presetName, int varIdx) {
        String key = presetName + ":" + varIdx;
        synchronized (melodicLoopCache) {
            float[] existing = melodicLoopCache.get(key);
            if (existing != null) {
                return existing;
            }
        }
        float[] generated = synthesizeMelodicLoop(presetName, varIdx);
        synchronized (melodicLoopCache) {
            melodicLoopCache.put(key, generated);
        }
        return generated;
    }

    private static float[] synthesizeMelodicLoop(String presetName, int varIdx) {
        float[] buf = new float[LOOP_SAMPLES];
        double[] chords = PROGRESSIONS[varIdx % PROGRESSIONS.length];
        int chordCount = 4;
        double chordDur = (double) LOOP_SECONDS / chordCount;

        if ("vov_piano".equals(presetName)) {
            for (int c = 0; c < chordCount; c += 1) {
                int base = c * 5;
                double t0 = c * chordDur;
                addNote(buf, t0 + 0.02, chordDur * 0.95, chords[base], 0.34, true);
                addNote(buf, t0 + 0.45, chordDur * 0.82, chords[base + 1], 0.24, true);
                addNote(buf, t0 + 1.05, chordDur * 0.72, chords[base + 2], 0.22, true);
                addNote(buf, t0 + 1.75, chordDur * 0.65, chords[base + 3], 0.19, true);
                addNote(buf, t0 + 2.55, chordDur * 0.55, chords[base + 4], 0.16, true);
            }
            applyLoopCrossfadeAndWarmth(buf, 1950.0);
            return buf;
        }

        if ("vov_guitar".equals(presetName)) {
            int[] pattern = { 0, 2, 3, 4, 2, 3 };
            double stepDur = chordDur / pattern.length;
            for (int c = 0; c < chordCount; c += 1) {
                int base = c * 5;
                double t0 = c * chordDur;
                for (int s = 0; s < pattern.length; s += 1) {
                    double freq = chords[base + pattern[s]];
                    double amp = s == 0 ? 0.34 : 0.21;
                    addNote(buf, t0 + s * stepDur, stepDur * 2.4, freq, amp, false);
                }
            }
            applyLoopCrossfadeAndWarmth(buf, 2100.0);
            return buf;
        }

        if ("vov_flute".equals(presetName)) {
            double[] scale = FLUTE_SCALES[varIdx % FLUTE_SCALES.length];
            double droneHz = chords[0] * 0.5;
            for (int i = 0; i < LOOP_SAMPLES; i += 1) {
                double t = (double) i / SAMPLE_RATE;
                buf[i] += (float) (0.09 * Math.sin(2.0 * Math.PI * droneHz * t));
            }
            long breathRng = 987654321L + varIdx * 1337L;
            double phraseDur = (double) LOOP_SECONDS / 4.0;
            for (int p = 0; p < 4; p += 1) {
                double f1 = scale[(p * 2) % scale.length];
                double f2 = scale[(p * 2 + 1) % scale.length];
                int startIdx = (int) ((p * phraseDur + 0.25) * SAMPLE_RATE);
                int nSamples = (int) (phraseDur * 0.72 * SAMPLE_RATE);
                double phase = 0.0;
                for (int i = 0; i < nSamples && (startIdx + i) < LOOP_SAMPLES; i += 1) {
                    double u = (double) i / nSamples;
                    double env = Math.sin(Math.PI * u) * (u < 0.12 ? u / 0.12 : 1.0);
                    double glide = u < 0.45 ? f1 : f1 + (f2 - f1) * Math.min(1.0, (u - 0.45) / 0.18);
                    double vib = 1.0 + 0.0055 * Math.sin(2.0 * Math.PI * 4.6 * ((double) i / SAMPLE_RATE));
                    phase += (2.0 * Math.PI * glide * vib) / SAMPLE_RATE;
                    breathRng = (1664525L * breathRng + 1013904223L) & 0xFFFFFFFFL;
                    double breath = (((double) breathRng / 4294967296.0) - 0.5) * 0.025;
                    buf[startIdx + i] += (float) (env * (0.28 * Math.sin(phase) + 0.045 * Math.sin(2.0 * phase) + breath));
                }
            }
            applyLoopCrossfadeAndWarmth(buf, 2000.0);
            return buf;
        }

        // warm_strings
        for (int c = 0; c < chordCount; c += 1) {
            int base = c * 5;
            int startIdx = (int) (c * chordDur * SAMPLE_RATE);
            int segSamples = (int) (chordDur * SAMPLE_RATE);
            for (int i = 0; i < segSamples && (startIdx + i) < LOOP_SAMPLES; i += 1) {
                double u = (double) i / segSamples;
                double t = (double) i / SAMPLE_RATE;
                double swell = Math.sin(Math.PI * Math.min(1.0, u * 0.96 + 0.02));
                double vib = 1.0 + 0.0025 * Math.sin(2.0 * Math.PI * 3.8 * t);
                double s1 = Math.sin(2.0 * Math.PI * chords[base] * vib * t);
                double s2 = Math.sin(2.0 * Math.PI * chords[base + 1] * 1.0018 * t);
                double s3 = Math.sin(2.0 * Math.PI * chords[base + 2] * 0.9982 * t);
                double s4 = Math.sin(2.0 * Math.PI * chords[base + 3] * t);
                buf[startIdx + i] += (float) (swell * (0.14 * s1 + 0.11 * s2 + 0.09 * s3 + 0.06 * s4));
            }
        }
        applyLoopCrossfadeAndWarmth(buf, 1650.0);
        return buf;
    }

    private static void addNote(float[] buf, double startSec, double durSec, double freqHz, double amp, boolean isPiano) {
        int startIdx = Math.max(0, (int) (startSec * SAMPLE_RATE));
        int len = Math.max(1, (int) (durSec * SAMPLE_RATE));
        int attack = Math.max(1, (int) ((isPiano ? 0.018 : 0.009) * SAMPLE_RATE));
        double omega = (2.0 * Math.PI * freqHz) / SAMPLE_RATE;
        double decay = isPiano ? 1.55 : 2.2;
        int relStart = Math.max(attack, len - (int) (0.25 * SAMPLE_RATE));

        for (int i = 0; i < len && (startIdx + i) < buf.length; i += 1) {
            double t = (double) i / SAMPLE_RATE;
            double att = i < attack ? ((double) i / attack) : 1.0;
            double rel = i > relStart ? Math.max(0.0, (double) (len - i) / (len - relStart)) : 1.0;
            double env = att * rel * Math.exp(-decay * t);
            double phase = omega * i;
            double h2 = (isPiano ? 0.24 : 0.34) * Math.exp((isPiano ? -2.8 : -3.4) * t) * Math.sin(2.0 * phase);
            double h3 = (isPiano ? 0.07 : 0.12) * Math.exp((isPiano ? -4.5 : -5.0) * t) * Math.sin(3.0 * phase);
            buf[startIdx + i] += (float) (amp * env * (Math.sin(phase) + h2 + h3));
        }
    }

    private static void applyLoopCrossfadeAndWarmth(float[] buf, double cutoffHz) {
        int len = buf.length;
        int fade = Math.min(len / 5, (int) (0.8 * SAMPLE_RATE));
        if (fade > 16) {
            float[] tail = new float[fade];
            System.arraycopy(buf, len - fade, tail, 0, fade);
            for (int i = 0; i < fade; i += 1) {
                float alpha = (float) (i + 1) / fade;
                buf[i] = buf[i] * alpha + tail[i] * (1.0f - alpha);
            }
            for (int i = 0; i < fade; i += 1) {
                int idx = len - fade + i;
                float alpha = 1.0f - ((float) (i + 1) / fade);
                buf[idx] = buf[idx] * alpha + buf[i] * (1.0f - alpha) * 0.15f;
            }
        }
        double rc = 1.0 / (2.0 * Math.PI * cutoffHz);
        double dt = 1.0 / SAMPLE_RATE;
        double lpAlpha = dt / (rc + dt);
        double lp = 0.0;
        double dcX = 0.0;
        double dcY = 0.0;
        for (int i = 0; i < len; i += 1) {
            double x = buf[i];
            lp = lp + lpAlpha * (x - lp);
            double dc = lp - dcX + 0.996 * dcY;
            dcX = lp;
            dcY = dc;
            buf[i] = (float) (Math.tanh(dc * 1.15) * 0.88);
        }
        int micro = Math.min(96, len / 8);
        for (int i = 0; i < micro; i += 1) {
            float w = (float) (i + 1) / micro;
            buf[i] *= w;
            buf[len - 1 - i] *= w;
        }
    }

    private double nextPrngDouble() {
        prngState = (1664525L * prngState + 1013904223L) & 0xFFFFFFFFL;
        return (double) prngState / 4294967296.0;
    }

    private static boolean isNaturePreset(String presetName) {
        return "night_rain".equals(presetName) ||
            "night_wind".equals(presetName) ||
            "soft_stream".equals(presetName);
    }

    private static String sanitizePreset(String preset) {
        String p = preset.trim();
        switch (p) {
            case "vov_piano":
            case "vov_guitar":
            case "vov_flute":
            case "warm_strings":
            case "night_rain":
            case "night_wind":
            case "soft_stream":
                return p;
            default:
                return "vov_piano";
        }
    }

    private static int safeParseInt(String s, int fallback) {
        try {
            return Integer.parseInt(s);
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }

    private static float clamp(float val, float min, float max) {
        return Math.min(max, Math.max(min, val));
    }

    private static void releaseTrackQuietly(AudioTrack track) {
        if (track == null) return;
        try {
            track.pause();
        } catch (Exception ignored) {
        }
        try {
            track.flush();
        } catch (Exception ignored) {
        }
        try {
            track.release();
        } catch (Exception ignored) {
        }
    }
}
