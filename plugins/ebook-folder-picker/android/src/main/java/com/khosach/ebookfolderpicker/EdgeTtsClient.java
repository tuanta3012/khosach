package com.khosach.ebookfolderpicker;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.text.ParseException;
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
import java.util.concurrent.atomic.AtomicLong;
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
 * with Sec-MS-GEC v2 (CS64 + customized SHA-256), clock-skew sync on HTTP 403,
 * and sequential single-voice multi-turn synthesis.
 */
final class EdgeTtsClient {
    static final String TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
    static final String CHROMIUM_FULL_VERSION = "143.0.3650.75";
    static final String CHROMIUM_MAJOR_VERSION = "143";
    static final String SEC_MS_GEC_VERSION = "2-" + CHROMIUM_FULL_VERSION;
    static final String ORIGIN = "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold";
    static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/" + CHROMIUM_MAJOR_VERSION + ".0.0.0 Safari/537.36 " +
        "Edg/" + CHROMIUM_MAJOR_VERSION + ".0.0.0";
    static final String ACCEPT_LANGUAGE = "en-US,en;q=0.9";
    static final String OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
    static final String MIME_TYPE = "audio/mpeg";
    static final int FALLBACK_BITRATE_KBPS = 48;

    private static final long WIN_EPOCH_OFFSET_SEC = 11644473600L;
    private static final AtomicLong CLOCK_SKEW_MS = new AtomicLong(0L);

    // FIPS 180-4 SHA-256 initial hash values
    private static final int[] SHA256_INITIAL = {
        0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
        0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
    };
    // Edge Sec-MS-GEC v2 customized state & pre-schedule constants
    private static final int[] SHA256_STATE = {
        0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
        0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
    };
    private static final int[] SHA256_SCHEDULE = {
        0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
        0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
        0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
        0xD258B060, 0x72766564,
    };
    private static final int[] SHA256_ROUND_CONSTANTS = {
        0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
        0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
        0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
        0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
        0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
        0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
        0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
        0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
    };
    private static final int SHA256_ADJUSTMENT = 0xC9DC06A7;
    private static final int[] SHA256_BLOCK_CONSTANTS = buildBlockConstants();
    private static final int SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80;
    private static final int SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0;

    private static final int[][] CS64_COEFFICIENTS = {
        { 0xE82E91B1, 0xB32700D0 },
        { 0x44DE24C6, 0x88DFF51D },
        { 0x3BEB65BC, 0x29514038 },
        { 0xC89C5933, 0xB328CBDF },
        { 0x8D1EC211, 0xD405B4D5 },
        { 0x314EF5D5, 0x26E55F3C },
        { 0xE92491B1, 0x607801C6 },
        { 0xF0A5B9D5, 0x82B2C1FB },
        { 0x06064CF3, 0xFA51A3DA },
        { 0xDA79FA60, 0x207CC464 },
        { 0xBED20560, 0x3C3C74F3 },
        { 0x89F9C9F8, 0xD2D14B61 },
        { 0x35FA38C6, 0xBB04A2C1 },
        { 0xCB49E3C6, 0xC5626167 },
    };
    private static final int CS64_FACTOR = 0x82893933;
    private static final int CS64_ADJUSTMENT0 = 0xF2F90B1A;
    private static final int CS64_ADJUSTMENT1 = 0x0B1A0000;

    private static int[] buildBlockConstants() {
        int[] copy = Arrays.copyOf(SHA256_ROUND_CONSTANTS, SHA256_ROUND_CONSTANTS.length);
        copy[14] = SHA256_ADJUSTMENT;
        return copy;
    }

    private static final class EdgeHttpException extends IOException {
        final int statusCode;
        @Nullable final String dateHeader;

        EdgeHttpException(int statusCode, @Nullable String dateHeader, String message, @Nullable Throwable cause) {
            super(message, cause);
            this.statusCode = statusCode;
            this.dateHeader = dateHeader;
        }
    }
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

    private static int rotr32(int value, int bits) {
        return (value >>> bits) | (value << (32 - bits));
    }

    private static int sigma0(int value) {
        return rotr32(value, 7) ^ rotr32(value, 18) ^ (value >>> 3);
    }

    private static int sigma1(int value) {
        return rotr32(value, 17) ^ rotr32(value, 19) ^ (value >>> 10);
    }

    private static int bigSigma0(int value) {
        return rotr32(value, 2) ^ rotr32(value, 13) ^ rotr32(value, 22);
    }

    private static int bigSigma1(int value) {
        return rotr32(value, 6) ^ rotr32(value, 11) ^ rotr32(value, 25);
    }

    private static void expandSha256Schedule(int[] words, int firstWord) {
        for (int i = firstWord; i < 64; i++) {
            int s1 = sigma1(words[i - 2]);
            int s0 = sigma0(words[i - 15]);
            words[i] = s1 + words[i - 7] + s0 + words[i - 16];
        }
    }

    private static int[] sha256Rounds(int[] state, int[] words, int firstRound) {
        int a = state[0];
        int b = state[1];
        int c = state[2];
        int d = state[3];
        int e = state[4];
        int f = state[5];
        int g = state[6];
        int h = state[7];
        int[] constants = (firstRound == 14) ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
        for (int i = firstRound; i < 64; i++) {
            int ch = g ^ (e & (f ^ g));
            int maj = (a & b) | (c & (a | b));
            int t1 = h + bigSigma1(e) + ch + constants[i] + words[i];
            int t2 = bigSigma0(a) + maj;
            h = g;
            g = f;
            f = e;
            e = d + t1;
            d = c;
            c = b;
            b = a;
            a = t1 + t2;
        }
        return new int[] { a, b, c, d, e, f, g, h };
    }

    private static int[] sha256Init(byte[] data) {
        int[] words = new int[64];
        words[14] = ((data[0] & 0xFF) << 16) | ((data[1] & 0xFF) << 8) | (data[2] & 0xFF);
        words[15] =
            ((data[3] & 0xFF) << 24) |
            ((data[4] & 0xFF) << 16) |
            ((data[5] & 0xFF) << 8) |
            (data[6] & 0xFF);

        for (int i = 16; i < 30; i++) {
            int value = SHA256_SCHEDULE[i - 16];
            if (i - 2 >= 14) {
                int s1 = sigma1(words[i - 2]);
                value += (i == 16) ? (s1 ^ SHA256_SIGMA1_ADJUSTMENT) : s1;
            }
            if (i - 7 >= 14) {
                value += words[i - 7];
            }
            if (i - 15 >= 14) {
                int s0 = sigma0(words[i - 15]);
                value += (i == 29) ? (s0 ^ SHA256_SIGMA0_ADJUSTMENT) : s0;
            }
            words[i] = value;
        }

        words[30] =
            sigma1(words[28]) +
            words[23] +
            sigma0(words[15]) +
            words[14] +
            SHA256_ADJUSTMENT -
            SHA256_ROUND_CONSTANTS[14];

        expandSha256Schedule(words, 31);
        int[] working = sha256Rounds(SHA256_STATE, words, 14);
        int[] out = new int[8];
        for (int i = 0; i < 8; i++) {
            out[i] = SHA256_INITIAL[i] + working[i];
        }
        return out;
    }

    private static byte[] customSha256Digest(byte[] data) {
        if (data.length < 7) {
            throw new IllegalArgumentException("Token salt must contain at least seven bytes");
        }
        int totalLen = 57 + data.length;
        int remLen = data.length - 7;
        int padZeroCount = ((55 - totalLen) % 64 + 64) % 64;
        byte[] padded = new byte[remLen + 1 + padZeroCount + 8];
        System.arraycopy(data, 7, padded, 0, remLen);
        padded[remLen] = (byte) 0x80;

        long bitLen = (long) totalLen * 8L;
        for (int i = 0; i < 8; i++) {
            padded[padded.length - 1 - i] = (byte) ((bitLen >>> (i * 8)) & 0xFFL);
        }

        int[] state = sha256Init(data);
        int[] words = new int[64];
        for (int offset = 0; offset < padded.length; offset += 64) {
            for (int i = 0; i < 16; i++) {
                int pos = offset + i * 4;
                words[i] =
                    ((padded[pos] & 0xFF) << 24) |
                    ((padded[pos + 1] & 0xFF) << 16) |
                    ((padded[pos + 2] & 0xFF) << 8) |
                    (padded[pos + 3] & 0xFF);
            }
            expandSha256Schedule(words, 16);
            int[] working = sha256Rounds(state, words, 0);
            for (int i = 0; i < 8; i++) {
                state[i] += working[i];
            }
        }

        byte[] out = new byte[32];
        for (int i = 0; i < 8; i++) {
            int v = state[i];
            out[i * 4] = (byte) ((v >>> 24) & 0xFF);
            out[i * 4 + 1] = (byte) ((v >>> 16) & 0xFF);
            out[i * 4 + 2] = (byte) ((v >>> 8) & 0xFF);
            out[i * 4 + 3] = (byte) (v & 0xFF);
        }
        return out;
    }

    private static int readLe32(byte[] bytes, int offset) {
        return (bytes[offset] & 0xFF) |
            ((bytes[offset + 1] & 0xFF) << 8) |
            ((bytes[offset + 2] & 0xFF) << 16) |
            ((bytes[offset + 3] & 0xFF) << 24);
    }

    private static int[] wordsLe4Even(byte[] data) {
        int padLen = (4 - (data.length % 4)) % 4;
        byte[] padded = new byte[data.length + padLen];
        System.arraycopy(data, 0, padded, 0, data.length);
        int wordCount = padded.length / 4;
        int evenCount = (wordCount % 2 == 0) ? wordCount : (wordCount + 1);
        int[] words = new int[evenCount];
        for (int i = 0; i < wordCount; i++) {
            words[i] = readLe32(padded, i * 4);
        }
        return words;
    }

    private static int[] cs64Digest(byte[] data, byte[] digest) {
        int keyA = readLe32(digest, 0) | 1;
        int keyB = readLe32(digest, 4) | 1;
        int factorA = keyA * CS64_FACTOR;
        int factorB = keyB * CS64_FACTOR;

        byte[] prefixed = new byte[1 + data.length];
        prefixed[0] = 0;
        System.arraycopy(data, 0, prefixed, 1, data.length);
        int[] words = wordsLe4Even(prefixed);

        int totalPairs = CS64_COEFFICIENTS.length + words.length;
        int[] terms = new int[totalPairs];
        int[] offsets = new int[totalPairs];

        for (int i = 0; i < CS64_COEFFICIENTS.length; i++) {
            terms[i] = CS64_COEFFICIENTS[i][0] * ((i % 2 == 0) ? factorA : factorB);
            offsets[i] = CS64_COEFFICIENTS[i][1];
        }
        int base = CS64_COEFFICIENTS.length;
        for (int i = 0; i < words.length; i++) {
            int word = words[i];
            int term = word * ((i % 2 == 0) ? keyA : keyB);
            int offset = Integer.rotateLeft(word, 16) * ((i % 2 == 0) ? 0xEF0569FB : 0xC31713DB);
            if (i == 0) {
                term += CS64_ADJUSTMENT0 * factorA;
                offset += CS64_ADJUSTMENT1;
            }
            terms[base + i] = term;
            offsets[base + i] = offset;
        }

        int swapAcc = 0;
        int swapLast = 0;
        int state = 0;
        int acc = 0;
        for (int i = 0; i < totalPairs; i += 2) {
            int x = terms[i];
            int y = terms[i + 1];

            int t = Integer.rotateLeft(offsets[i] + x, 16);
            int q = t * 0x76F50F34;
            swapAcc += Integer.rotateLeft(q, 16) * 0xC3EFEA97 + q;

            t = Integer.rotateLeft(offsets[i + 1] + y, 16);
            q = t * 0x1881CE3C;
            swapLast = Integer.rotateLeft(q, 16) * 0x35BD1EC9 + q;
            swapAcc += swapLast;

            state = state * keyA + x;
            state = Integer.rotateLeft(state, 16) * 0xCF98B111;
            state = Integer.rotateLeft(state, 16) * 0x87085B9F;
            state = Integer.rotateLeft(state, 16) * 0x12CEB96D;
            state = Integer.rotateLeft(state, 16) * 0x257E1D83;
            acc += state;

            t = state * keyB + y;
            t = Integer.rotateLeft(t, 16) * 0xA27416F5;
            t = Integer.rotateLeft(t, 16) * 0xD38396FF;
            t = Integer.rotateLeft(t, 16) * 0x7C932B89;
            state = Integer.rotateLeft(t, 16) * 0xBFA49F69;
            acc += state;
        }
        return new int[] { swapLast ^ state, swapAcc ^ acc };
    }

    private static void appendHexByte(StringBuilder sb, int value) {
        sb.append(Character.forDigit((value >>> 4) & 0xF, 16));
        sb.append(Character.forDigit(value & 0xF, 16));
    }

    private static long adjustedNowMs() {
        return System.currentTimeMillis() + CLOCK_SKEW_MS.get();
    }

    @Nullable
    static Long parseRfc2616DateMs(@Nullable String dateHeader) {
        if (dateHeader == null) return null;
        String trimmed = dateHeader.trim();
        if (trimmed.isEmpty()) return null;
        String[] patterns = {
            "EEE, dd MMM yyyy HH:mm:ss zzz",
            "EEEE, dd-MMM-yy HH:mm:ss zzz",
            "EEE MMM d HH:mm:ss yyyy",
        };
        TimeZone gmt = TimeZone.getTimeZone("GMT");
        for (String pattern : patterns) {
            try {
                SimpleDateFormat fmt = new SimpleDateFormat(pattern, Locale.US);
                fmt.setTimeZone(gmt);
                fmt.setLenient(true);
                Date parsed = fmt.parse(trimmed);
                if (parsed != null) {
                    return parsed.getTime();
                }
            } catch (ParseException ignored) {
            }
        }
        return null;
    }

    static boolean adjustClockSkewFromDateHeader(@Nullable String dateHeader) {
        Long serverMs = parseRfc2616DateMs(dateHeader);
        if (serverMs == null) return false;
        long deltaMs = serverMs - adjustedNowMs();
        CLOCK_SKEW_MS.addAndGet(deltaMs);
        return true;
    }

    static String generateSecMsGecV2(long unixSeconds) {
        long winSeconds = unixSeconds + WIN_EPOCH_OFFSET_SEC;
        long rounded = winSeconds - (winSeconds % 300L);
        long ticks = rounded * 10_000_000L;
        byte[] input = (Long.toString(ticks) + TRUSTED_CLIENT_TOKEN).getBytes(StandardCharsets.US_ASCII);
        byte[] shaDigest = customSha256Digest(input);
        int[] cs64 = cs64Digest(input, shaDigest);

        StringBuilder hex = new StringBuilder(81);
        for (int shift = 0; shift < 32; shift += 8) {
            appendHexByte(hex, (cs64[0] >>> shift) & 0xFF);
        }
        for (int shift = 0; shift < 32; shift += 8) {
            appendHexByte(hex, (cs64[1] >>> shift) & 0xFF);
        }
        hex.append('-');
        for (byte b : shaDigest) {
            appendHexByte(hex, b & 0xFF);
        }
        return hex.toString().toUpperCase(Locale.US);
    }

    static String generateSecMsGec() {
        return generateSecMsGecV2(adjustedNowMs() / 1000L);
    }

    private static String randomHex32() {
        byte[] bytes = new byte[16];
        RANDOM.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : bytes) {
            appendHexByte(sb, b & 0xFF);
        }
        return sb.toString().toUpperCase(Locale.US);
    }

    private static String currentEdgeTimestamp() {
        SimpleDateFormat fmt = new SimpleDateFormat(
            "EEE, dd MMM yyyy HH:mm:ss 'GMT+0000 (Coordinated Universal Time)'",
            Locale.US
        );
        fmt.setTimeZone(TimeZone.getTimeZone("GMT"));
        return fmt.format(new Date(adjustedNowMs()));
    }

    private static void sleepAbortable(long ms, @Nullable CancelHandle cancelHandle) throws IOException {
        long deadline = System.currentTimeMillis() + ms;
        while (System.currentTimeMillis() < deadline) {
            if (cancelHandle != null && cancelHandle.isCancelled()) {
                throw new IOException("Edge TTS cancelled");
            }
            long remain = Math.min(50L, Math.max(1L, deadline - System.currentTimeMillis()));
            try {
                Thread.sleep(remain);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                throw new IOException("Edge TTS cancelled");
            }
        }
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
            "&ConnectionId=" + connectionId +
            "&Sec-MS-GEC=" + secMsGec +
            "&Sec-MS-GEC-Version=" + SEC_MS_GEC_VERSION;

        Request request = new Request.Builder()
            .url(url)
            .header("Pragma", "no-cache")
            .header("Cache-Control", "no-cache")
            .header("Origin", ORIGIN)
            .header("User-Agent", USER_AGENT)
            .header("Accept-Language", ACCEPT_LANGUAGE)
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
                    String timestamp = currentEdgeTimestamp();
                    String speechConfig =
                        "X-Timestamp:" + timestamp + "\r\n" +
                        "Content-Type:application/json; charset=utf-8\r\n" +
                        "Path:speech.config\r\n\r\n" +
                        "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":{" +
                        "\"sentenceBoundaryEnabled\":\"false\",\"wordBoundaryEnabled\":\"false\"}," +
                        "\"outputFormat\":\"" + OUTPUT_FORMAT + "\"}}}}\r\n";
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
                    String suffix = (reason != null && !reason.trim().isEmpty()) ? ": " + reason.trim() : "";
                    failureRef[0] = new IOException("Edge TTS WebSocket closed (" + code + suffix + ")");
                }
                doneLatch.countDown();
            }

            @Override
            public void onFailure(@NonNull WebSocket webSocket, @NonNull Throwable t, @Nullable Response response) {
                if (response != null) {
                    int code = response.code();
                    httpErrorStatus.set(code);
                    if (!turnEnded.get() && failureRef[0] == null) {
                        String msg = t.getMessage() != null ? t.getMessage() : "Edge TTS WebSocket error";
                        failureRef[0] = new EdgeHttpException(
                            code,
                            response.header("Date"),
                            "Edge TTS HTTP " + code + ": " + msg,
                            t
                        );
                    }
                } else if (!turnEnded.get() && failureRef[0] == null) {
                    String msg = t.getMessage() != null ? t.getMessage() : "Edge TTS WebSocket error";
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

    private static byte[] attemptSingleWithDrmAndBackoff(
        String ssml,
        @Nullable CancelHandle cancelHandle,
        @Nullable AudioChunkListener chunkListener,
        long timeoutMs
    ) throws Exception {
        Exception lastErr = null;
        boolean drmRetried = false;
        int transientAttempts = 0;
        final int maxTransientAttempts = 3;

        while (transientAttempts < maxTransientAttempts) {
            if (cancelHandle != null && cancelHandle.isCancelled()) {
                throw new IOException("Edge TTS cancelled");
            }
            final AtomicInteger emittedThisAttempt = new AtomicInteger(0);
            AudioChunkListener wrappedListener = chunkListener == null
                ? null
                : chunk -> {
                    if (chunk != null && chunk.length > 0) {
                        emittedThisAttempt.incrementAndGet();
                        chunkListener.onAudioChunk(chunk);
                    }
                };
            try {
                return synthesizeSingleSsml(ssml, cancelHandle, wrappedListener, timeoutMs);
            } catch (Exception err) {
                lastErr = err;
                if ((cancelHandle != null && cancelHandle.isCancelled()) || emittedThisAttempt.get() > 0) {
                    throw err;
                }
                if (err instanceof EdgeHttpException) {
                    EdgeHttpException httpErr = (EdgeHttpException) err;
                    if (httpErr.statusCode == 403) {
                        if (!drmRetried && adjustClockSkewFromDateHeader(httpErr.dateHeader)) {
                            drmRetried = true;
                            continue;
                        }
                        throw err;
                    }
                }
                String msg = err.getMessage();
                if (msg != null && msg.contains("closed (1007")) {
                    throw err;
                }
                transientAttempts += 1;
                if (transientAttempts < maxTransientAttempts) {
                    sleepAbortable(transientAttempts == 1 ? 350L : 800L, cancelHandle);
                }
            }
        }
        throw lastErr != null ? lastErr : new IOException("Edge TTS synthesis failed");
    }

    static byte[] synthesizeOrStream(
        String ssml,
        @Nullable List<TurnSpec> turns,
        @Nullable CancelHandle cancelHandle,
        @Nullable AudioChunkListener chunkListener
    ) throws Exception {
        if (turns == null || turns.size() <= 1) {
            String targetSsml = (turns != null && turns.size() == 1) ? turns.get(0).ssml : ssml;
            return attemptSingleWithDrmAndBackoff(targetSsml, cancelHandle, chunkListener, 90_000L);
        }

        // Edge ReadAloud rejects multi-<voice> SSML; synthesize each single-voice turn sequentially.
        ByteArrayOutputStream merged = new ByteArrayOutputStream();
        for (int i = 0; i < turns.size(); i++) {
            TurnSpec turn = turns.get(i);
            byte[] rawTurn = attemptSingleWithDrmAndBackoff(turn.ssml, cancelHandle, null, 75_000L);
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
        byte[] result = merged.toByteArray();
        if (result.length == 0) {
            throw new IOException("Edge TTS returned empty audio");
        }
        return result;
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
