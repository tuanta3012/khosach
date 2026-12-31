package com.khosach.ebookfolderpicker;

import android.content.Context;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import android.os.Build;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/**
 * Multi-window loudness analyzer and persistent LRU cache for external local ambient music files.
 *
 * Pulls every track toward TARGET_MUSIC_RMS (~ -20.0 dBFS), matching the measured average RMS of
 * the built-in synth ambient bed so songs sit naturally below leveled speech (~ -16.6 dBFS).
 * Keeps CPU, memory, and battery impact minimal by sampling representative windows with MediaCodec
 * and caching results keyed by (uri + size + lastModified) on device.
 */
final class LocalAmbientLoudnessAnalyzer {
    private static final String TAG = "LocalAmbientLoudness";
    private static final String CACHE_FILE_NAME = "ambient_loudness_cache_v2.json";

    static final float TARGET_MUSIC_RMS = 0.10f; // ~ -20.0 dBFS
    static final float SILENCE_GATE_RMS = 0.008f; // ~ -42 dBFS
    static final float MIN_TRACK_GAIN = 0.15f; // ~ -16.48 dB
    static final float MAX_TRACK_GAIN = 3.0f; // ~ +9.54 dB clean gain without hiss/clipping
    static final float PEAK_HEADROOM = 0.88f; // ~ -1.11 dBFS clean analog headroom
    static final float HIGH_ENERGY_RMS_CAP_STRICT = 0.16f; // Keeps loud choruses below speech without DSP distortion
    static final float HIGH_ENERGY_RMS_CAP_COMPRESSED = 0.16f;
    static final float DEFAULT_INITIAL_TRACK_GAIN = 0.55f;
    static final float MAX_PLAYER_VOLUME = 0.90f; // Clean analog headroom below full scale
    static final int MAX_BOOST_MILLIBELS = 0; // LoudnessEnhancer disabled to prevent crackling/clipping

    private static final int MAX_CACHE_ENTRIES = 2000;
    private static final int MAX_SAMPLE_WINDOWS = 8;
    private static final long WINDOW_DURATION_US = 2_500_000L; // 2.5 seconds per window
    private static final float FRAME_DURATION_SEC = 0.4f;
    private static final long MAX_ANALYSIS_WALL_MS = 4_000L;
    private static final long DEQUEUE_TIMEOUT_US = 8_000L;

    static final class LoudnessProfile {
        final float activeRms;
        final float peak;
        final float highEnergyRms;
        final float gainFactor;
        final long updatedAt;

        LoudnessProfile(float activeRms, float peak, float highEnergyRms, float gainFactor, long updatedAt) {
            this.activeRms = activeRms;
            this.peak = peak;
            this.highEnergyRms = highEnergyRms;
            this.gainFactor = gainFactor;
            this.updatedAt = updatedAt;
        }
    }

    static final class GainSplit {
        final float playerVolume;
        final int boostMillibels;

        GainSplit(float playerVolume, int boostMillibels) {
            this.playerVolume = playerVolume;
            this.boostMillibels = boostMillibels;
        }
    }

    private final Object cacheLock = new Object();
    private final LinkedHashMap<String, LoudnessProfile> cache = new LinkedHashMap<String, LoudnessProfile>(64, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, LoudnessProfile> eldest) {
            return size() > MAX_CACHE_ENTRIES;
        }
    };
    private boolean cacheLoaded = false;

    static String buildCacheKey(String uriString, long sizeBytes, long lastModifiedMs) {
        String cleanUri = uriString != null ? uriString.trim() : "";
        long safeSize = Math.max(0L, sizeBytes);
        long safeMod = Math.max(0L, lastModifiedMs);
        return cleanUri + "|" + safeSize + "|" + safeMod;
    }

    void ensureCacheLoaded(Context context) {
        if (context == null) return;
        synchronized (cacheLock) {
            if (cacheLoaded) return;
            cacheLoaded = true;
            File file = new File(context.getFilesDir(), CACHE_FILE_NAME);
            if (!file.exists() || file.length() <= 0L) return;
            try (FileInputStream fis = new FileInputStream(file);
                 ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[4096];
                int n;
                while ((n = fis.read(buf)) >= 0) {
                    bos.write(buf, 0, n);
                }
                String json = new String(bos.toByteArray(), StandardCharsets.UTF_8);
                JSONObject root = new JSONObject(json);
                List<Map.Entry<String, LoudnessProfile>> loaded = new ArrayList<>();
                Iterator<String> keys = root.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    JSONObject obj = root.optJSONObject(key);
                    if (obj == null) continue;
                    float activeRms = (float) obj.optDouble("r", 0.0);
                    float peak = (float) obj.optDouble("p", 0.0);
                    float highRms = (float) obj.optDouble("h", 0.0);
                    float gain = (float) obj.optDouble("g", 1.0);
                    long updatedAt = obj.optLong("t", 0L);
                    if (isFinite(activeRms) && activeRms >= 0.0f &&
                        isFinite(peak) && peak >= 0.0f &&
                        isFinite(highRms) && highRms >= 0.0f &&
                        isFinite(gain) && gain > 0.0f) {
                        float clampedGain = clamp(gain, MIN_TRACK_GAIN, MAX_TRACK_GAIN);
                        loaded.add(new java.util.AbstractMap.SimpleEntry<>(
                            key,
                            new LoudnessProfile(activeRms, peak, highRms, clampedGain, updatedAt)
                        ));
                    }
                }
                Collections.sort(loaded, (a, b) -> Long.compare(a.getValue().updatedAt, b.getValue().updatedAt));
                int startIdx = Math.max(0, loaded.size() - MAX_CACHE_ENTRIES);
                for (int i = startIdx; i < loaded.size(); i += 1) {
                    Map.Entry<String, LoudnessProfile> entry = loaded.get(i);
                    cache.put(entry.getKey(), entry.getValue());
                }
            } catch (Exception error) {
                Log.w(TAG, "Ignoring corrupt ambient loudness cache", error);
                cache.clear();
            }
        }
    }

    LoudnessProfile getCached(Context context, String cacheKey) {
        if (cacheKey == null || cacheKey.isEmpty()) return null;
        synchronized (cacheLock) {
            if (!cacheLoaded) {
                // Only read disk if already loaded or explicitly triggered from background thread
                return null;
            }
            return cache.get(cacheKey);
        }
    }

    void putCached(Context context, String cacheKey, LoudnessProfile profile) {
        if (context == null || cacheKey == null || cacheKey.isEmpty() || profile == null) return;
        String serialized;
        synchronized (cacheLock) {
            if (!cacheLoaded) {
                ensureCacheLoaded(context);
            }
            cache.put(cacheKey, profile);
            try {
                JSONObject root = new JSONObject();
                for (Map.Entry<String, LoudnessProfile> entry : cache.entrySet()) {
                    LoudnessProfile p = entry.getValue();
                    JSONObject obj = new JSONObject();
                    obj.put("r", round4(p.activeRms));
                    obj.put("p", round4(p.peak));
                    obj.put("h", round4(p.highEnergyRms));
                    obj.put("g", round4(p.gainFactor));
                    obj.put("t", p.updatedAt);
                    root.put(entry.getKey(), obj);
                }
                serialized = root.toString();
            } catch (Exception error) {
                return;
            }
        }
        writeCacheAtomically(context, serialized);
    }

    private void writeCacheAtomically(Context context, String json) {
        File target = new File(context.getFilesDir(), CACHE_FILE_NAME);
        File tmp = new File(context.getFilesDir(), CACHE_FILE_NAME + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp, false)) {
            fos.write(json.getBytes(StandardCharsets.UTF_8));
            fos.flush();
        } catch (Exception error) {
            Log.w(TAG, "Failed writing ambient loudness cache temp file", error);
            return;
        }
        try {
            if (!tmp.renameTo(target)) {
                try (FileOutputStream fos = new FileOutputStream(target, false)) {
                    fos.write(json.getBytes(StandardCharsets.UTF_8));
                    fos.flush();
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Exception error) {
            Log.w(TAG, "Failed committing ambient loudness cache", error);
        }
    }

    static float computeNormalizedTrackGain(
        float activeRms,
        float peak,
        float highEnergyRms,
        boolean hasDynamicLimiter
    ) {
        if (!isFinite(activeRms) || activeRms <= 0.0001f) {
            return 1.0f;
        }
        float gain = TARGET_MUSIC_RMS / activeRms;

        if (isFinite(highEnergyRms) && highEnergyRms > 0.0001f) {
            float highLimit = HIGH_ENERGY_RMS_CAP_STRICT / highEnergyRms;
            if (highLimit < gain) {
                gain = highLimit;
            }
        }

        if (isFinite(peak) && peak > 0.0001f) {
            float peakLimit = PEAK_HEADROOM / peak;
            if (peakLimit < gain) {
                gain = peakLimit;
            }
        }

        return clamp(gain, MIN_TRACK_GAIN, MAX_TRACK_GAIN);
    }

    static GainSplit splitPlayerVolumeAndBoost(float effectiveGain) {
        if (!isFinite(effectiveGain) || effectiveGain <= 0.0f) {
            return new GainSplit(0.0f, 0);
        }
        return new GainSplit(clamp(effectiveGain, 0.0f, MAX_PLAYER_VOLUME), 0);
    }

    static long[] selectSampleWindowStartsUs(long durationUs, long windowUs, int maxWindows) {
        if (durationUs <= 0L) return new long[] { 0L };
        long safeWindow = Math.max(500_000L, windowUs);
        int safeMax = Math.max(1, maxWindows);
        if (durationUs <= (long) (safeWindow * 1.5)) {
            return new long[] { 0L };
        }
        long maxStart = Math.max(0L, durationUs - safeWindow);
        int targetCount = Math.min(safeMax, Math.max(1, (int) (durationUs / safeWindow)));
        if (targetCount == 1) {
            return new long[] { maxStart / 2L };
        }
        long marginStart = durationUs >= 30_000_000L ? Math.min((long) (durationUs * 0.06), maxStart / 2L) : 0L;
        long marginEnd = durationUs >= 30_000_000L
            ? Math.max(marginStart, Math.min(maxStart, (long) (durationUs * 0.90) - safeWindow))
            : maxStart;
        long span = Math.max(0L, marginEnd - marginStart);

        long[] tmp = new long[targetCount];
        int count = 0;
        for (int i = 0; i < targetCount; i += 1) {
            double ratio = (double) i / (double) (targetCount - 1);
            long start = marginStart + (long) Math.round(span * ratio);
            if (count == 0 || start > tmp[count - 1] + 50_000L) {
                tmp[count++] = start;
            }
        }
        if (count == 0) return new long[] { 0L };
        long[] out = new long[count];
        System.arraycopy(tmp, 0, out, 0, count);
        return out;
    }

    LoudnessProfile analyzeAndCacheTrack(
        Context context,
        Uri uri,
        String cacheKey,
        boolean hasDynamicLimiter,
        AtomicBoolean cancelled
    ) {
        ensureCacheLoaded(context);
        LoudnessProfile existing = getCached(context, cacheKey);
        if (existing != null) {
            return existing;
        }
        LoudnessProfile measured = analyzeTrack(context, uri, hasDynamicLimiter, cancelled);
        if (measured != null && !cancelled.get()) {
            putCached(context, cacheKey, measured);
        }
        return measured;
    }

    LoudnessProfile analyzeTrack(
        Context context,
        Uri uri,
        boolean hasDynamicLimiter,
        AtomicBoolean cancelled
    ) {
        if (context == null || uri == null || cancelled.get()) return null;

        long deadlineMs = System.currentTimeMillis() + MAX_ANALYSIS_WALL_MS;
        MediaExtractor extractor = null;
        MediaCodec codec = null;
        try {
            extractor = new MediaExtractor();
            if ("file".equalsIgnoreCase(uri.getScheme()) && uri.getPath() != null) {
                extractor.setDataSource(uri.getPath());
            } else {
                extractor.setDataSource(context, uri, null);
            }

            int audioTrackIndex = -1;
            MediaFormat inputFormat = null;
            int trackCount = extractor.getTrackCount();
            for (int i = 0; i < trackCount; i += 1) {
                MediaFormat fmt = extractor.getTrackFormat(i);
                String mime = fmt.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    audioTrackIndex = i;
                    inputFormat = fmt;
                    break;
                }
            }
            if (audioTrackIndex < 0 || inputFormat == null) {
                return null;
            }
            extractor.selectTrack(audioTrackIndex);

            String mime = inputFormat.getString(MediaFormat.KEY_MIME);
            if (mime == null) return null;

            long durationUs = inputFormat.containsKey(MediaFormat.KEY_DURATION)
                ? inputFormat.getLong(MediaFormat.KEY_DURATION)
                : 0L;
            int sampleRate = inputFormat.containsKey(MediaFormat.KEY_SAMPLE_RATE)
                ? inputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                : 44100;
            int channelCount = inputFormat.containsKey(MediaFormat.KEY_CHANNEL_COUNT)
                ? inputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                : 2;
            int pcmEncoding = readPcmEncoding(inputFormat);

            long[] windowStartsUs = selectSampleWindowStartsUs(durationUs, WINDOW_DURATION_US, MAX_SAMPLE_WINDOWS);

            codec = MediaCodec.createDecoderByType(mime);
            codec.configure(inputFormat, null, null, 0);
            codec.start();

            MediaCodec.BufferInfo bufferInfo = new MediaCodec.BufferInfo();
            List<Float> frameRmsList = new ArrayList<>();
            float globalPeak = 0.0f;

            double frameSumSq = 0.0;
            long frameSampleCount = 0L;
            long targetFrameSamples = Math.max(256L, (long) (Math.max(8000, sampleRate) * Math.max(1, channelCount) * FRAME_DURATION_SEC));

            for (int wIdx = 0; wIdx < windowStartsUs.length; wIdx += 1) {
                long windowStartUs = windowStartsUs[wIdx];
                if (cancelled.get() || System.currentTimeMillis() >= deadlineMs) {
                    break;
                }
                if (wIdx > 0) {
                    if (frameSampleCount >= 256L) {
                        frameRmsList.add((float) Math.sqrt(frameSumSq / frameSampleCount));
                    }
                    frameSumSq = 0.0;
                    frameSampleCount = 0L;
                    try {
                        Thread.sleep(10L);
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
                try {
                    extractor.seekTo(windowStartUs, MediaExtractor.SEEK_TO_CLOSEST_SYNC);
                    codec.flush();
                } catch (Exception seekError) {
                    if (windowStartUs > 0L) {
                        continue;
                    }
                }

                long windowEndUs = windowStartUs + WINDOW_DURATION_US;
                boolean inputDone = false;
                boolean outputDone = false;
                int emptySpinCount = 0;

                while (!outputDone && !cancelled.get() && System.currentTimeMillis() < deadlineMs) {
                    if (!inputDone) {
                        int inputIndex = codec.dequeueInputBuffer(DEQUEUE_TIMEOUT_US);
                        if (inputIndex >= 0) {
                            ByteBuffer inputBuffer = codec.getInputBuffer(inputIndex);
                            if (inputBuffer != null) {
                                inputBuffer.clear();
                                int sampleSize = extractor.readSampleData(inputBuffer, 0);
                                long sampleTimeUs = extractor.getSampleTime();
                                if (sampleSize < 0 || (durationUs > 0L && sampleTimeUs > windowEndUs)) {
                                    codec.queueInputBuffer(inputIndex, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                    inputDone = true;
                                } else {
                                    codec.queueInputBuffer(inputIndex, 0, sampleSize, Math.max(0L, sampleTimeUs), 0);
                                    extractor.advance();
                                }
                            } else {
                                codec.queueInputBuffer(inputIndex, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                                inputDone = true;
                            }
                        }
                    }

                    int outputIndex = codec.dequeueOutputBuffer(bufferInfo, DEQUEUE_TIMEOUT_US);
                    if (outputIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        MediaFormat outFmt = codec.getOutputFormat();
                        if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                            sampleRate = Math.max(8000, outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE));
                        }
                        if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                            channelCount = Math.max(1, outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
                        }
                        pcmEncoding = readPcmEncoding(outFmt);
                        targetFrameSamples = Math.max(256L, (long) (sampleRate * channelCount * FRAME_DURATION_SEC));
                        emptySpinCount = 0;
                    } else if (outputIndex >= 0) {
                        emptySpinCount = 0;
                        ByteBuffer outBuf = codec.getOutputBuffer(outputIndex);
                        if (outBuf != null && bufferInfo.size > 0) {
                            outBuf.position(bufferInfo.offset);
                            outBuf.limit(bufferInfo.offset + bufferInfo.size);
                            outBuf.order(ByteOrder.LITTLE_ENDIAN);

                            if (pcmEncoding == AudioFormat.ENCODING_PCM_FLOAT) {
                                int floatCount = bufferInfo.size / 4;
                                for (int i = 0; i < floatCount; i += 1) {
                                    float s = outBuf.getFloat();
                                    if (!isFinite(s)) continue;
                                    float abs = Math.abs(s);
                                    if (abs > globalPeak) globalPeak = abs;
                                    frameSumSq += (double) s * (double) s;
                                    frameSampleCount += 1L;
                                    if (frameSampleCount >= targetFrameSamples) {
                                        frameRmsList.add((float) Math.sqrt(frameSumSq / frameSampleCount));
                                        frameSumSq = 0.0;
                                        frameSampleCount = 0L;
                                    }
                                }
                            } else if (pcmEncoding == AudioFormat.ENCODING_PCM_8BIT) {
                                for (int i = 0; i < bufferInfo.size; i += 1) {
                                    int u = outBuf.get() & 0xFF;
                                    float s = (u - 128) / 128.0f;
                                    float abs = Math.abs(s);
                                    if (abs > globalPeak) globalPeak = abs;
                                    frameSumSq += (double) s * (double) s;
                                    frameSampleCount += 1L;
                                    if (frameSampleCount >= targetFrameSamples) {
                                        frameRmsList.add((float) Math.sqrt(frameSumSq / frameSampleCount));
                                        frameSumSq = 0.0;
                                        frameSampleCount = 0L;
                                    }
                                }
                            } else {
                                // Default 16-bit signed little-endian PCM
                                int shortCount = bufferInfo.size / 2;
                                for (int i = 0; i < shortCount; i += 1) {
                                    float s = outBuf.getShort() / 32768.0f;
                                    float abs = Math.abs(s);
                                    if (abs > globalPeak) globalPeak = abs;
                                    frameSumSq += (double) s * (double) s;
                                    frameSampleCount += 1L;
                                    if (frameSampleCount >= targetFrameSamples) {
                                        frameRmsList.add((float) Math.sqrt(frameSumSq / frameSampleCount));
                                        frameSumSq = 0.0;
                                        frameSampleCount = 0L;
                                    }
                                }
                            }
                        }
                        codec.releaseOutputBuffer(outputIndex, false);
                        if ((bufferInfo.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            outputDone = true;
                        }
                    } else if (outputIndex == MediaCodec.INFO_TRY_AGAIN_LATER) {
                        emptySpinCount += 1;
                        if (inputDone && emptySpinCount > 24) {
                            outputDone = true;
                        }
                    }
                }
            }

            if (cancelled.get()) {
                return null;
            }
            if (frameSampleCount >= 256L) {
                frameRmsList.add((float) Math.sqrt(frameSumSq / frameSampleCount));
            }
            if (frameRmsList.isEmpty() || globalPeak <= 0.0001f) {
                return null;
            }

            List<Float> activeFrames = new ArrayList<>();
            for (Float r : frameRmsList) {
                if (r >= SILENCE_GATE_RMS) {
                    activeFrames.add(r);
                }
            }
            if (activeFrames.isEmpty()) {
                for (Float r : frameRmsList) {
                    if (r > 0.0001f) {
                        activeFrames.add(r);
                    }
                }
            }
            if (activeFrames.isEmpty()) {
                return null;
            }

            double activeSumSq = 0.0;
            for (Float r : activeFrames) {
                activeSumSq += (double) r * (double) r;
            }
            float activeRms = (float) Math.sqrt(activeSumSq / activeFrames.size());
            Collections.sort(activeFrames);
            float highEnergyRms = computePercentile(activeFrames, 0.92f);
            float safePeak = Math.min(2.0f, globalPeak);
            float gainFactor = computeNormalizedTrackGain(activeRms, safePeak, highEnergyRms, hasDynamicLimiter);

            return new LoudnessProfile(activeRms, safePeak, highEnergyRms, gainFactor, System.currentTimeMillis());
        } catch (Exception error) {
            Log.w(TAG, "Unable to analyze track loudness for " + uri, error);
            return null;
        } finally {
            if (codec != null) {
                try {
                    codec.stop();
                } catch (Exception ignored) {
                }
                try {
                    codec.release();
                } catch (Exception ignored) {
                }
            }
            if (extractor != null) {
                try {
                    extractor.release();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static int readPcmEncoding(MediaFormat format) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
            return format.getInteger(MediaFormat.KEY_PCM_ENCODING);
        }
        return AudioFormat.ENCODING_PCM_16BIT;
    }

    private static float computePercentile(List<Float> sorted, float percentile) {
        int n = sorted.size();
        if (n == 0) return 0.0f;
        if (n == 1) return sorted.get(0);
        float p = clamp(percentile, 0.0f, 1.0f);
        float idx = p * (n - 1);
        int lower = (int) Math.floor(idx);
        int upper = (int) Math.ceil(idx);
        if (lower == upper) return sorted.get(lower);
        float w = idx - lower;
        return sorted.get(lower) * (1.0f - w) + sorted.get(upper) * w;
    }

    private static float round4(float value) {
        return Math.round(value * 10000.0f) / 10000.0f;
    }

    private static boolean isFinite(float value) {
        return !Float.isNaN(value) && !Float.isInfinite(value);
    }

    private static float clamp(float value, float min, float max) {
        return Math.min(max, Math.max(min, value));
    }
}
