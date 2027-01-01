package com.khosach.ebookfolderpicker;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native Microsoft Edge ReadAloud WebSocket client producing 24 kHz mono 48 kbps MP3 audio
 * with Sec-MS-GEC token generation and multi-turn sequential fallback.
 */
final class EdgeTtsClient {
    static final String TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
    static final String SEC_MS_GEC_VERSION = "1-130.0.2849.68";
    static final String ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";
    static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0";
    static final String OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
    static final String MIME_TYPE = "audio/mpeg";
    static final int FALLBACK_BITRATE_KBPS = 48;

    private static final long WIN_EPOCH_OFFSET_SEC = 11644473600L;
    private static final int[] MPEG_V1_L1_BITRATES = { 0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0 };
    private static final int[] MPEG_V1_L2_BITRATES = { 0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0 };
    private static final int[] MPEG_V1_L3_BITRATES = { 0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0 };
    private static final int[] MPEG_V2_L1_BITRATES = { 0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0 };
    private static final int[] MPEG_V2_L23_BITRATES = { 0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0 };
    private static final int[] MPEG_V1_RATES = { 44100, 48000, 32000 };
    private static final int[] MPEG_V2_RATES = { 22050, 24000, 16000 };
    private static final int[] MPEG_V25_RATES = { 11025, 12000, 8000 };

    private static final OkHttpClient SHARED_CLIENT = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build();

    private static final SecureRandom RANDOM = new SecureRandom();

    static final class TurnSpec {
        final String ssml;
        final int pauseAfterMs;

        TurnSpec(String ssml, int pauseAfterMs) {
            this.ssml = ssml != null ? ssml : "";
            this.pauseAfterMs = Math.max(0, Math.min(2000, pauseAfterMs));
        }
    }

    static final class CancelHandle {
        private final AtomicBoolean cancelled = new AtomicBoolean(false);
        private volatile WebSocket activeSocket = null;

        boolean isCancelled() {
            return cancelled.get();
        }

        void setActiveSocket(@Nullable WebSocket ws) {
            this.activeSocket = ws;
            if (cancelled.get() && ws != null) {
                try {
                    ws.cancel();
                } catch (Exception ignored) {
                }
            }
        }

        void cancel() {
            cancelled.set(true);
            WebSocket ws = this.activeSocket;
            this.activeSocket = null;
            if (ws != null) {
                try {
                    ws.cancel();
                } catch (Exception ignored) {
                }
            }
        }
    }

    interface AudioChunkListener {
        void onAudioChunk(byte[] mp3Chunk) throws Exception;
    }

    static List<TurnSpec> parseTurnsJson(@Nullable String turnsJson) {
        List<TurnSpec> list = new ArrayList<>();
        if (turnsJson == null || turnsJson.trim().isEmpty()) {
            return list;
        }
        try {
            JSONArray arr = new JSONArray(turnsJson);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject obj = arr.optJSONObject(i);
                if (obj == null) continue;
                String ssml = obj.optString("ssml", "").trim();
                int pauseMs = obj.has("pauseAfterMs") ? obj.optInt("pauseAfterMs", 160) : 160;
                if (!ssml.isEmpty()) {
                    list.add(new TurnSpec(ssml, pauseMs));
                }
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    static String generateSecMsGec() throws Exception {
        long winSeconds = (System.currentTimeMillis() / 1000L) + WIN_EPOCH_OFFSET_SEC;
        long rounded = winSeconds - (winSeconds % 300L);
        long ticks = rounded * 10_000_000L;
        String input = Long.toString(ticks) + TRUSTED_CLIENT_TOKEN;
        MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
        byte[] digest = sha256.digest(input.getBytes(StandardCharsets.US_ASCII));
        StringBuilder hex = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            hex.append(Character.forDigit((b >> 4) & 0xF, 16));
            hex.append(Character.forDigit(b & 0xF, 16));
        }
        return hex.toString().toUpperCase(Locale.US);
    }

    private static String randomHex32() {
        byte[] bytes = new byte[16];
        RANDOM.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString().toUpperCase(Locale.US);
    }

    private static String currentIsoTimestamp() {
        SimpleDateFormat fmt = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date());
    }

    private static byte[] synthesizeSingleSsml(
        String ssml,
        @Nullable CancelHandle cancelHandle,
        @Nullable AudioChunkListener chunkListener,
        long timeoutMs
    ) throws Exception {
        if (cancelHandle != null && cancelHandle.isCancelled()) {
            throw new IOException("Edge TTS cancelled");
        }
        String connectionId = UUID.randomUUID().toString().replace("-", "");
        String requestId = UUID.randomUUID().toString().replace("-", "");
        String secMsGec = generateSecMsGec();
        String url =
            "https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1" +
            "?TrustedClientToken=" + TRUSTED_CLIENT_TOKEN +
            "&Sec-MS-GEC=" + secMsGec +
            "&Sec-MS-GEC-Version=" + SEC_MS_GEC_VERSION +
            "&ConnectionId=" + connectionId;

        Request request = new Request.Builder()
            .url(url)
            .header("Pragma", "no-cache")
            .header("Cache-Control", "no-cache")
            .header("Origin", ORIGIN)
            .header("User-Agent", USER_AGENT)
            .header("Cookie", "muid=" + randomHex32() + ";")
            .build();

        ByteArrayOutputStream audioAccumulator = new ByteArrayOutputStream();
        CountDownLatch doneLatch = new CountDownLatch(1);
        AtomicBoolean turnEnded = new AtomicBoolean(false);
        AtomicInteger httpErrorStatus = new AtomicInteger(0);
        final Exception[] failureRef = new Exception[1];

        WebSocketListener wsListener = new WebSocketListener() {
            @Override
            public void onOpen(@NonNull WebSocket webSocket, @NonNull Response response) {
                if (cancelHandle != null && cancelHandle.isCancelled()) {
                    webSocket.cancel();
                    doneLatch.countDown();
                    return;
                }
                try {
                    String timestamp = currentIsoTimestamp();
                    String speechConfig =
                        "X-Timestamp:" + timestamp + "\r\n" +
                        "Content-Type:application/json; charset=utf-8\r\n" +
                        "Path:speech.config\r\n\r\n" +
                        "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":{" +
                        "\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"}," +
                        "\"outputFormat\":\"" + OUTPUT_FORMAT + "\"}}}}";
                    String ssmlMessage =
                        "X-RequestId:" + requestId + "\r\n" +
                        "Content-Type:application/ssml+xml\r\n" +
                        "X-Timestamp:" + timestamp + "\r\n" +
                        "Path:ssml\r\n\r\n" +
                        ssml;
                    webSocket.send(speechConfig);
                    webSocket.send(ssmlMessage);
                } catch (Exception err) {
                    failureRef[0] = err;
                    webSocket.cancel();
                    doneLatch.countDown();
                }
            }

            @Override
            public void onMessage(@NonNull WebSocket webSocket, @NonNull String text) {
                if (text.contains("Path:turn.end")) {
                    turnEnded.set(true);
                    try {
                        webSocket.close(1000, "done");
                    } catch (Exception ignored) {
                    }
                    doneLatch.countDown();
                }
            }

            @Override
            public void onMessage(@NonNull WebSocket webSocket, @NonNull ByteString bytes) {
                if (cancelHandle != null && cancelHandle.isCancelled()) {
                    webSocket.cancel();
                    doneLatch.countDown();
                    return;
                }
                int len = bytes.size();
                if (len < 2) return;
                int headerLen = ((bytes.getByte(0) & 0xFF) << 8) | (bytes.getByte(1) & 0xFF);
                if (2 + headerLen > len) return;
                String header = bytes.substring(2, 2 + headerLen).utf8();
                if (!header.contains("Path:audio")) return;
                int payloadLen = len - (2 + headerLen);
                if (payloadLen <= 0) return;
                byte[] payload = bytes.substring(2 + headerLen, len).toByteArray();
                synchronized (audioAccumulator) {
                    audioAccumulator.write(payload, 0, payload.length);
                }
                if (chunkListener != null) {
                    try {
                        chunkListener.onAudioChunk(payload);
                    } catch (Exception err) {
                        failureRef[0] = err;
                        webSocket.cancel();
                        doneLatch.countDown();
                    }
                }
            }

            @Override
            public void onClosed(@NonNull WebSocket webSocket, int code, @NonNull String reason) {
                if (!turnEnded.get() && code != 1000 && failureRef[0] == null) {
                    failureRef[0] = new IOException("Edge TTS WebSocket closed (" + code + ")");
                }
                doneLatch.countDown();
            }

            @Override
            public void onFailure(@NonNull WebSocket webSocket, @NonNull Throwable t, @Nullable Response response) {
                if (response != null) {
                    httpErrorStatus.set(response.code());
                }
                if (!turnEnded.get() && failureRef[0] == null) {
                    String msg = t.getMessage() != null ? t.getMessage() : "Edge TTS WebSocket error";
                    if (response != null) {
                        msg = "Edge TTS HTTP " + response.code() + ": " + msg;
                    }
                    failureRef[0] = new IOException(msg, t);
                }
                doneLatch.countDown();
            }
        };

        WebSocket ws = SHARED_CLIENT.newWebSocket(request, wsListener);
        if (cancelHandle != null) {
            cancelHandle.setActiveSocket(ws);
        }

        boolean completed = doneLatch.await(Math.max(10_000L, timeoutMs), TimeUnit.MILLISECONDS);
        if (cancelHandle != null) {
            cancelHandle.setActiveSocket(null);
        }
        if (!completed) {
            try {
                ws.cancel();
            } catch (Exception ignored) {
            }
            throw new IOException("Edge TTS WebSocket timeout");
        }
        if (cancelHandle != null && cancelHandle.isCancelled()) {
            throw new IOException("Edge TTS cancelled");
        }
        if (failureRef[0] != null) {
            throw failureRef[0];
        }
        byte[] out;
        synchronized (audioAccumulator) {
            out = audioAccumulator.toByteArray();
        }
        if (out.length == 0) {
            throw new IOException("Edge TTS returned empty audio (HTTP " + httpErrorStatus.get() + ")");
        }
        return out;
    }

    static byte[] synthesizeOrStream(
        String ssml,
        @Nullable List<TurnSpec> turns,
        @Nullable CancelHandle cancelHandle,
        @Nullable AudioChunkListener chunkListener
    ) throws Exception {
        final AtomicInteger emittedLiveCount = new AtomicInteger(0);
        AudioChunkListener trackedListener = chunkListener == null
            ? null
            : chunk -> {
                if (chunk != null && chunk.length > 0) {
                    emittedLiveCount.incrementAndGet();
                    chunkListener.onAudioChunk(chunk);
                }
            };

        Exception primaryErr = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            if (cancelHandle != null && cancelHandle.isCancelled()) {
                throw new IOException("Edge TTS cancelled");
            }
            int beforeAttemptCount = emittedLiveCount.get();
            try {
                return synthesizeSingleSsml(ssml, cancelHandle, trackedListener, 90_000L);
            } catch (Exception err) {
                primaryErr = err;
                if ((cancelHandle != null && cancelHandle.isCancelled()) || emittedLiveCount.get() > beforeAttemptCount) {
                    throw err;
                }
            }
        }

        if (turns == null || turns.size() <= 1 || emittedLiveCount.get() > 0) {
            throw primaryErr != null ? primaryErr : new IOException("Edge TTS synthesis failed");
        }

        ByteArrayOutputStream merged = new ByteArrayOutputStream();
        for (int i = 0; i < turns.size(); i++) {
            TurnSpec turn = turns.get(i);
            byte[] rawTurn = null;
            Exception turnErr = null;
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    rawTurn = synthesizeSingleSsml(turn.ssml, cancelHandle, null, 75_000L);
                    break;
                } catch (Exception err) {
                    turnErr = err;
                    if (cancelHandle != null && cancelHandle.isCancelled()) {
                        throw err;
                    }
                }
            }
            if (rawTurn == null) {
                throw turnErr != null ? turnErr : primaryErr;
            }
            byte[] normalized = i == 0 ? rawTurn : stripMp3Tags(rawTurn);
            if (normalized.length > 0) {
                merged.write(normalized);
                if (chunkListener != null) {
                    chunkListener.onAudioChunk(normalized);
                }
            }
            if (i < turns.size() - 1 && turn.pauseAfterMs > 0) {
                byte[] silenceFrames = createSilentMpeg24k48kFrames(turn.pauseAfterMs);
                if (silenceFrames.length > 0) {
                    merged.write(silenceFrames);
                    if (chunkListener != null) {
                        chunkListener.onAudioChunk(silenceFrames);
                    }
                }
            }
        }
        return merged.toByteArray();
    }

    static byte[] createSilentMpeg24k48kFrames(int durationMs) {
        if (durationMs <= 0) return new byte[0];
        int frameDurationMs = 24; // MPEG-2 Layer III: 576 / 24000
        int frameBytes = 144;
        int count = Math.max(1, Math.round((float) durationMs / (float) frameDurationMs));
        byte[] out = new byte[count * frameBytes];
        for (int i = 0; i < count; i++) {
            int base = i * frameBytes;
            out[base] = (byte) 0xFF;
            out[base + 1] = (byte) 0xF3;
            out[base + 2] = (byte) 0x64;
            out[base + 3] = (byte) 0xC0;
        }
        return out;
    }

    static final class ParsedMpegFrameHeader {
        final int frameLength;
        final int sampleRate;
        final int samplesPerFrame;
        final int bitrateKbps;
        final int channelMode;
        final int versionBits;
        final int layerBits;

        ParsedMpegFrameHeader(
            int frameLength,
            int sampleRate,
            int samplesPerFrame,
            int bitrateKbps,
            int channelMode,
            int versionBits,
            int layerBits
        ) {
            this.frameLength = frameLength;
            this.sampleRate = sampleRate;
            this.samplesPerFrame = samplesPerFrame;
            this.bitrateKbps = bitrateKbps;
            this.channelMode = channelMode;
            this.versionBits = versionBits;
            this.layerBits = layerBits;
        }
    }

    @Nullable
    static ParsedMpegFrameHeader parseMpegFrameHeader(byte[] bytes, int offset, int lengthLimit) {
        if (offset + 4 > lengthLimit) return null;
        int b0 = bytes[offset] & 0xFF;
        int b1 = bytes[offset + 1] & 0xFF;
        int b2 = bytes[offset + 2] & 0xFF;
        int b3 = bytes[offset + 3] & 0xFF;
        if (b0 != 0xFF || (b1 & 0xE0) != 0xE0) return null;

        int versionBits = (b1 >> 3) & 0x03;
        int layerBits = (b1 >> 1) & 0x03;
        if (versionBits == 1 || layerBits == 0) return null;

        int bitrateIdx = (b2 >> 4) & 0x0F;
        int rateIdx = (b2 >> 2) & 0x03;
        int padding = (b2 >> 1) & 0x01;
        if (bitrateIdx == 0 || bitrateIdx == 15 || rateIdx == 3) return null;

        int sampleRate = versionBits == 3
            ? MPEG_V1_RATES[rateIdx]
            : (versionBits == 2 ? MPEG_V2_RATES[rateIdx] : MPEG_V25_RATES[rateIdx]);

        int bitrateKbps;
        if (versionBits == 3) {
            bitrateKbps = layerBits == 3
                ? MPEG_V1_L1_BITRATES[bitrateIdx]
                : (layerBits == 2 ? MPEG_V1_L2_BITRATES[bitrateIdx] : MPEG_V1_L3_BITRATES[bitrateIdx]);
        } else {
            bitrateKbps = layerBits == 3
                ? MPEG_V2_L1_BITRATES[bitrateIdx]
                : MPEG_V2_L23_BITRATES[bitrateIdx];
        }
        if (bitrateKbps <= 0 || sampleRate <= 0) return null;

        int samplesPerFrame;
        int frameLength;
        if (layerBits == 3) {
            samplesPerFrame = 384;
            frameLength = (((12 * bitrateKbps * 1000) / sampleRate) + padding) * 4;
        } else if (layerBits == 2) {
            samplesPerFrame = 1152;
            frameLength = ((144 * bitrateKbps * 1000) / sampleRate) + padding;
        } else {
            samplesPerFrame = versionBits == 3 ? 1152 : 576;
            int coeff = versionBits == 3 ? 144 : 72;
            frameLength = ((coeff * bitrateKbps * 1000) / sampleRate) + padding;
        }
        if (frameLength < 4 || offset + frameLength > lengthLimit) return null;
        return new ParsedMpegFrameHeader(
            frameLength,
            sampleRate,
            samplesPerFrame,
            bitrateKbps,
            (b3 >> 6) & 0x03,
            versionBits,
            layerBits
        );
    }

    static byte[] stripMp3Tags(byte[] rawBytes) {
        if (rawBytes == null || rawBytes.length == 0) return new byte[0];
        int start = 0;
        int end = rawBytes.length;

        while (
            start + 10 <= end &&
            rawBytes[start] == 'I' &&
            rawBytes[start + 1] == 'D' &&
            rawBytes[start + 2] == '3'
        ) {
            int size =
                ((rawBytes[start + 6] & 0x7F) << 21) |
                ((rawBytes[start + 7] & 0x7F) << 14) |
                ((rawBytes[start + 8] & 0x7F) << 7) |
                (rawBytes[start + 9] & 0x7F);
            boolean hasFooter = (rawBytes[start + 5] & 0x10) != 0;
            int totalTagLen = 10 + size + (hasFooter ? 10 : 0);
            if (totalTagLen <= 0 || start + totalTagLen > end) break;
            start += totalTagLen;
        }

        if (
            end - start >= 128 &&
            rawBytes[end - 128] == 'T' &&
            rawBytes[end - 127] == 'A' &&
            rawBytes[end - 126] == 'G'
        ) {
            end -= 128;
        }

        int firstSync = start;
        while (firstSync + 4 <= end) {
            if (parseMpegFrameHeader(rawBytes, firstSync, end) != null) {
                start = firstSync;
                break;
            }
            firstSync += 1;
        }
        return (start == 0 && end == rawBytes.length) ? rawBytes : Arrays.copyOfRange(rawBytes, start, end);
    }

    static int readMp3DurationMs(byte[] rawBytes) {
        if (rawBytes == null || rawBytes.length == 0) return 0;
        byte[] bytes = stripMp3Tags(rawBytes);
        int pos = 0;
        double totalDurationSec = 0.0;
        int parsedFrames = 0;

        while (pos + 4 <= bytes.length) {
            ParsedMpegFrameHeader header = parseMpegFrameHeader(bytes, pos, bytes.length);
            if (header == null) {
                pos += 1;
                continue;
            }
            if (parsedFrames == 0) {
                int sideInfoSize = header.versionBits == 3
                    ? (header.channelMode == 3 ? 17 : 32)
                    : (header.channelMode == 3 ? 9 : 17);
                int tagOffset = pos + 4 + sideInfoSize;
                if (tagOffset + 12 <= pos + header.frameLength) {
                    String tag = new String(bytes, tagOffset, 4, StandardCharsets.US_ASCII);
                    if ("Xing".equals(tag) || "Info".equals(tag)) {
                        int flags =
                            ((bytes[tagOffset + 4] & 0xFF) << 24) |
                            ((bytes[tagOffset + 5] & 0xFF) << 16) |
                            ((bytes[tagOffset + 6] & 0xFF) << 8) |
                            (bytes[tagOffset + 7] & 0xFF);
                        if ((flags & 0x01) != 0) {
                            int frameCount =
                                ((bytes[tagOffset + 8] & 0xFF) << 24) |
                                ((bytes[tagOffset + 9] & 0xFF) << 16) |
                                ((bytes[tagOffset + 10] & 0xFF) << 8) |
                                (bytes[tagOffset + 11] & 0xFF);
                            if (frameCount > 0) {
                                return Math.max(
                                    1,
                                    (int) Math.round((frameCount * (double) header.samplesPerFrame * 1000.0) / header.sampleRate)
                                );
                            }
                        }
                    }
                }
            }
            parsedFrames += 1;
            totalDurationSec += (double) header.samplesPerFrame / (double) header.sampleRate;
            pos += header.frameLength;
        }

        if (parsedFrames > 0 && totalDurationSec > 0.0) {
            return Math.max(1, (int) Math.round(totalDurationSec * 1000.0));
        }
        return bytes.length > 0 ? Math.max(1, Math.round((bytes.length * 8.0f) / (float) FALLBACK_BITRATE_KBPS)) : 0;
    }
}
