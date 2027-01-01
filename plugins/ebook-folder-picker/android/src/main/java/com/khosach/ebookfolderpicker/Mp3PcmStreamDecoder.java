package com.khosach.ebookfolderpicker;

import android.media.MediaCodec;
import android.media.MediaFormat;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Incrementally decodes Edge TTS 48 kbps mono 24 kHz MP3 bytes into 24 kHz 16-bit mono PCM blocks
 * using Android MediaCodec so BackgroundReaderService can feed AudioTrack, SpeechPcmLeveler,
 * and AmbientBedEngine with zero format divergence from Gemini PCM streaming.
 */
final class Mp3PcmStreamDecoder implements AutoCloseable {
    interface PcmConsumer {
        void onPcmBlock(byte[] pcmBlock);
    }

    private final int targetSampleRate;
    private final PcmConsumer consumer;
    private final ByteArrayOutputStream pendingMp3 = new ByteArrayOutputStream(8192);
    private MediaCodec decoder;
    private int outputSampleRate = 24_000;
    private int outputChannels = 1;
    private boolean id3Checked = false;
    private boolean eosQueued = false;
    private boolean closed = false;

    Mp3PcmStreamDecoder(int targetSampleRate, PcmConsumer consumer) throws Exception {
        this.targetSampleRate = targetSampleRate > 0 ? targetSampleRate : 24_000;
        this.consumer = consumer;
        MediaFormat format = MediaFormat.createAudioFormat(
            MediaFormat.MIMETYPE_AUDIO_MPEG,
            this.targetSampleRate,
            1
        );
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 65536);
        this.decoder = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_MPEG);
        this.decoder.configure(format, null, null, 0);
        this.decoder.start();
    }

    synchronized void feed(byte[] mp3Chunk) throws Exception {
        if (closed || mp3Chunk == null || mp3Chunk.length == 0) return;
        pendingMp3.write(mp3Chunk);
        drainPendingFrames(false);
    }

    synchronized void finish() throws Exception {
        if (closed) return;
        drainPendingFrames(true);
        if (!eosQueued && decoder != null) {
            int inputIdx = decoder.dequeueInputBuffer(50_000L);
            if (inputIdx >= 0) {
                decoder.queueInputBuffer(inputIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                eosQueued = true;
            }
        }
        drainDecoderOutput(true);
    }

    private void drainPendingFrames(boolean flushing) throws Exception {
        if (decoder == null) return;
        byte[] buf = pendingMp3.toByteArray();
        if (buf.length == 0) {
            drainDecoderOutput(false);
            return;
        }
        int cursor = 0;

        if (!id3Checked) {
            while (
                cursor + 10 <= buf.length &&
                buf[cursor] == 'I' &&
                buf[cursor + 1] == 'D' &&
                buf[cursor + 2] == '3'
            ) {
                int tagSize =
                    ((buf[cursor + 6] & 0x7F) << 21) |
                    ((buf[cursor + 7] & 0x7F) << 14) |
                    ((buf[cursor + 8] & 0x7F) << 7) |
                    (buf[cursor + 9] & 0x7F);
                boolean hasFooter = (buf[cursor + 5] & 0x10) != 0;
                int totalTag = 10 + tagSize + (hasFooter ? 10 : 0);
                if (cursor + totalTag > buf.length) {
                    if (!flushing) {
                        return;
                    }
                    break;
                }
                cursor += totalTag;
            }
            id3Checked = true;
        }

        while (cursor < buf.length && !closed) {
            int batchStart = -1;
            int batchEnd = cursor;
            while (batchEnd + 4 <= buf.length) {
                EdgeTtsClient.ParsedMpegFrameHeader header = EdgeTtsClient.parseMpegFrameHeader(buf, batchEnd, buf.length);
                if (header == null) {
                    if (batchStart >= 0) {
                        break;
                    }
                    batchEnd += 1;
                    continue;
                }
                if (batchStart < 0) {
                    batchStart = batchEnd;
                }
                if (batchEnd + header.frameLength - batchStart > 16_384 && batchEnd > batchStart) {
                    break;
                }
                batchEnd += header.frameLength;
                if (batchEnd - batchStart >= 4096) {
                    break;
                }
            }

            if (batchStart < 0 || batchEnd <= batchStart) {
                break;
            }

            int inputIdx = decoder.dequeueInputBuffer(20_000L);
            if (inputIdx < 0) {
                drainDecoderOutput(false);
                inputIdx = decoder.dequeueInputBuffer(20_000L);
                if (inputIdx < 0) {
                    break;
                }
            }
            ByteBuffer inBuf = decoder.getInputBuffer(inputIdx);
            if (inBuf == null) break;
            inBuf.clear();
            int len = Math.min(inBuf.capacity(), batchEnd - batchStart);
            inBuf.put(buf, batchStart, len);
            decoder.queueInputBuffer(inputIdx, 0, len, 0L, 0);
            cursor = batchStart + len;
            drainDecoderOutput(false);
        }

        if (cursor > 0) {
            int remaining = buf.length - cursor;
            pendingMp3.reset();
            if (remaining > 0) {
                pendingMp3.write(buf, cursor, remaining);
            }
        }
    }

    private void drainDecoderOutput(boolean waitUntilEos) {
        if (decoder == null || closed) return;
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long deadlineMs = System.currentTimeMillis() + 8_000L;
        while (!closed) {
            int outIdx = decoder.dequeueOutputBuffer(info, waitUntilEos ? 25_000L : 0L);
            if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!waitUntilEos || !eosQueued || System.currentTimeMillis() >= deadlineMs) {
                    break;
                }
            } else if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                MediaFormat fmt = decoder.getOutputFormat();
                if (fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                    outputSampleRate = Math.max(8000, fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE));
                }
                if (fmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                    outputChannels = Math.max(1, fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT));
                }
            } else if (outIdx >= 0) {
                ByteBuffer outBuf = decoder.getOutputBuffer(outIdx);
                if (outBuf != null && info.size > 0 && (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                    outBuf.position(info.offset);
                    outBuf.limit(info.offset + info.size);
                    byte[] rawPcm = new byte[info.size];
                    outBuf.get(rawPcm);
                    byte[] normalized = normalizeToTargetMonoPcm16(rawPcm, outputSampleRate, outputChannels, targetSampleRate);
                    if (normalized.length > 0) {
                        consumer.onPcmBlock(normalized);
                    }
                }
                decoder.releaseOutputBuffer(outIdx, false);
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                    break;
                }
            } else {
                break;
            }
        }
    }

    private static byte[] normalizeToTargetMonoPcm16(
        byte[] rawPcm,
        int srcRate,
        int srcChannels,
        int dstRate
    ) {
        if (rawPcm.length < 2) return new byte[0];
        byte[] mono;
        if (srcChannels <= 1) {
            mono = (rawPcm.length & 1) == 0 ? rawPcm : java.util.Arrays.copyOf(rawPcm, rawPcm.length & ~1);
        } else {
            int frameBytes = srcChannels * 2;
            int frameCount = rawPcm.length / frameBytes;
            mono = new byte[frameCount * 2];
            ByteBuffer src = ByteBuffer.wrap(rawPcm, 0, frameCount * frameBytes).order(ByteOrder.LITTLE_ENDIAN);
            ByteBuffer dst = ByteBuffer.wrap(mono).order(ByteOrder.LITTLE_ENDIAN);
            for (int f = 0; f < frameCount; f++) {
                int sum = 0;
                for (int ch = 0; ch < srcChannels; ch++) {
                    sum += src.getShort();
                }
                dst.putShort((short) Math.max(-32768, Math.min(32767, sum / srcChannels)));
            }
        }
        if (srcRate == dstRate || mono.length < 4) {
            return mono;
        }
        int srcSamples = mono.length / 2;
        int dstSamples = Math.max(1, (int) Math.round((srcSamples * (double) dstRate) / (double) srcRate));
        byte[] resampled = new byte[dstSamples * 2];
        ByteBuffer srcBuf = ByteBuffer.wrap(mono).order(ByteOrder.LITTLE_ENDIAN);
        ByteBuffer dstBuf = ByteBuffer.wrap(resampled).order(ByteOrder.LITTLE_ENDIAN);
        double ratio = (double) srcRate / (double) dstRate;
        for (int i = 0; i < dstSamples; i++) {
            double pos = i * ratio;
            int idx0 = Math.min(srcSamples - 1, (int) pos);
            int idx1 = Math.min(srcSamples - 1, idx0 + 1);
            double frac = pos - idx0;
            short s0 = srcBuf.getShort(idx0 * 2);
            short s1 = srcBuf.getShort(idx1 * 2);
            int val = (int) Math.round(s0 + (s1 - s0) * frac);
            dstBuf.putShort((short) Math.max(-32768, Math.min(32767, val)));
        }
        return resampled;
    }

    @Override
    public synchronized void close() {
        if (closed) return;
        closed = true;
        if (decoder != null) {
            try {
                decoder.stop();
            } catch (Exception ignored) {
            }
            try {
                decoder.release();
            } catch (Exception ignored) {
            }
            decoder = null;
        }
        pendingMp3.reset();
    }
}
