package com.khosach.ebookfolderpicker;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.audiofx.DynamicsProcessing;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.util.Base64;
import android.util.Log;
import androidx.annotation.Nullable;
import androidx.documentfile.provider.DocumentFile;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

public class BackgroundReaderService extends Service {
    private static final String TAG = "BackgroundReaderService";
    private static final String CHANNEL_ID = "khosach_reader_playback";
    private static final int NOTIFICATION_ID = 4108;
    private static final String PREFS_OFFLINE_POS = "khosach_bg_reader_audio_pos_v1";
    private static final Object OFFLINE_POS_PREFS_LOCK = new Object();

    public static final String ACTION_PLAY = "com.khosach.ebookfolderpicker.ACTION_PLAY";
    public static final String ACTION_PAUSE = "com.khosach.ebookfolderpicker.ACTION_PAUSE";
    public static final String ACTION_PREVIOUS = "com.khosach.ebookfolderpicker.ACTION_PREVIOUS";
    public static final String ACTION_NEXT = "com.khosach.ebookfolderpicker.ACTION_NEXT";
    public static final String ACTION_STOP = "com.khosach.ebookfolderpicker.ACTION_STOP";
    public static final String ACTION_SLEEP_TIMER_EXPIRE = "com.khosach.ebookfolderpicker.ACTION_SLEEP_TIMER_EXPIRE";
    private static final int SLEEP_TIMER_REQUEST_CODE = 4110;

    public static final class OfflineQueueItem {
        public final int index;
        public final String filePath;
        public final String subtitle;
        public final long durationMs;
        public final int pauseAfterMs;

        public OfflineQueueItem(int index, String filePath, String subtitle, long durationMs) {
            this(index, filePath, subtitle, durationMs, 500);
        }

        public OfflineQueueItem(int index, String filePath, String subtitle, long durationMs, int pauseAfterMs) {
            this.index = index;
            this.filePath = filePath != null ? filePath : "";
            this.subtitle = subtitle != null ? subtitle : "";
            this.durationMs = Math.max(0L, durationMs);
            this.pauseAfterMs = Math.max(0, Math.min(10000, pauseAfterMs));
        }
    }

    public static final class PlaybackSnapshot {
        public final String state;
        public final String playbackId;
        public final String queueSessionId;
        public final int chunkIndex;
        public final double currentTimeSec;
        public final double durationSec;
        public final boolean queueFinished;
        public final boolean stoppedByUser;
        public final String errorMessage;
        public final String endedPlaybackId;
        public final boolean durationFinal;

        public PlaybackSnapshot(
            String state,
            String playbackId,
            String queueSessionId,
            int chunkIndex,
            double currentTimeSec,
            double durationSec,
            boolean queueFinished,
            boolean stoppedByUser,
            String errorMessage,
            String endedPlaybackId
        ) {
            this(
                state,
                playbackId,
                queueSessionId,
                chunkIndex,
                currentTimeSec,
                durationSec,
                queueFinished,
                stoppedByUser,
                errorMessage,
                endedPlaybackId,
                false
            );
        }

        public PlaybackSnapshot(
            String state,
            String playbackId,
            String queueSessionId,
            int chunkIndex,
            double currentTimeSec,
            double durationSec,
            boolean queueFinished,
            boolean stoppedByUser,
            String errorMessage,
            String endedPlaybackId,
            boolean durationFinal
        ) {
            this.state = state != null ? state : "idle";
            this.playbackId = playbackId != null ? playbackId : "";
            this.queueSessionId = queueSessionId != null ? queueSessionId : "";
            this.chunkIndex = chunkIndex;
            this.currentTimeSec = Math.max(0.0, currentTimeSec);
            this.durationSec = Math.max(0.0, durationSec);
            this.queueFinished = queueFinished;
            this.stoppedByUser = stoppedByUser;
            this.errorMessage = errorMessage != null ? errorMessage : "";
            this.endedPlaybackId = endedPlaybackId != null ? endedPlaybackId : "";
            this.durationFinal = durationFinal;
        }
    }

    public interface Listener {
        void onPlaybackProgress(
            String playbackId,
            double currentTimeSec,
            double durationSec,
            String queueSessionId,
            int chunkIndex,
            String subtitle,
            String state,
            boolean durationFinal
        );
        void onPlaybackEnded(String playbackId);
        void onPlaybackError(String playbackId, String message);
        void onMediaAction(String action);
        void onQueueChunkStarted(
            String queueSessionId,
            String playbackId,
            int chunkIndex,
            String subtitle,
            double durationSec
        );
        void onQueueNeedChunk(
            String queueSessionId,
            String playbackId,
            int chunkIndex,
            String subtitle,
            String reason
        );
        void onQueueFinished(String queueSessionId, int lastChunkIndex);
        void onQueuedAudioStarted(String playbackId, String afterPlaybackId, String subtitle);
        void onPlaybackStateChanged(String state);
        void onSleepTimerExpired();
    }

    private static volatile long sleepTimerEndElapsedMs = 0L;
    private static volatile long sleepTimerTargetWallMs = 0L;

    private static volatile BackgroundReaderService instance;
    private static volatile Listener listener;
    private static volatile PlaybackSnapshot lastSnapshot = new PlaybackSnapshot(
        "idle",
        "",
        "",
        -1,
        0.0,
        0.0,
        false,
        false,
        "" ,
        ""
    );

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService streamNetExecutor = Executors.newCachedThreadPool();
    private final ExecutorService streamPlayExecutor = Executors.newSingleThreadExecutor();
    private final AtomicLong queueEpoch = new AtomicLong(0);
    private final Object safMapLock = new Object();

    private static final int STREAM_SAMPLE_RATE = 24_000;
    private static final int STREAM_BYTES_PER_SEC = STREAM_SAMPLE_RATE * 2; // 16-bit mono PCM

    public static final class StreamStartOutcome {
        public final boolean started;
        public final boolean aborted;
        public final int httpStatus;
        public final String retryAfterHeader;
        public final String errorResponseBody;
        public final String errorMessage;

        public StreamStartOutcome(
            boolean started,
            boolean aborted,
            int httpStatus,
            String retryAfterHeader,
            String errorResponseBody,
            String errorMessage
        ) {
            this.started = started;
            this.aborted = aborted;
            this.httpStatus = httpStatus;
            this.retryAfterHeader = retryAfterHeader != null ? retryAfterHeader : "";
            this.errorResponseBody = errorResponseBody != null ? errorResponseBody : "";
            this.errorMessage = errorMessage != null ? errorMessage : "";
        }
    }

    private static final class PcmStreamSession {
        final String playbackId;
        final String afterPlaybackId;
        final String title;
        final String subtitle;
        final String url;
        final Map<String, String> headers;
        final String bodyJson;
        final String engine;
        final String edgeSsml;
        final String edgeTurnsJson;
        final int initialSeekMs;
        final int preGapMs;
        final Object lock = new Object();
        final List<byte[]> blocks = new ArrayList<>();
        final CountDownLatch firstAudioOrErrorLatch = new CountDownLatch(1);
        long totalReceivedBytes = 0L;
        volatile long playedCursorBytes = 0L;
        volatile long pendingSeekBytes = -1L;
        volatile boolean paused = false;
        volatile boolean cancelled = false;
        volatile boolean networkCompleted = false;
        volatile boolean firstAudioReceived = false;
        volatile boolean preGapActive = false;
        volatile int httpStatus = 0;
        volatile String retryAfterHeader = "";
        volatile String errorResponseBody = "";
        volatile String errorMessage = "";
        volatile float volume = 1.0f;
        volatile HttpURLConnection activeConnection = null;
        volatile EdgeTtsClient.CancelHandle activeEdgeCancelHandle = null;
        volatile AudioTrack activeAudioTrack = null;

        final long createdAtMs;
        volatile boolean hasAmbientDuckFocus = false;

        PcmStreamSession(
            String playbackId,
            String afterPlaybackId,
            String title,
            String subtitle,
            String url,
            Map<String, String> headers,
            String bodyJson,
            String engine,
            String edgeSsml,
            String edgeTurnsJson,
            int initialSeekMs,
            int preGapMs
        ) {
            this.playbackId = playbackId;
            this.afterPlaybackId = afterPlaybackId != null ? afterPlaybackId : "";
            this.title = title;
            this.subtitle = subtitle;
            this.url = url != null ? url : "";
            this.headers = headers;
            this.bodyJson = bodyJson != null ? bodyJson : "";
            this.engine = "edge".equals(engine) ? "edge" : "gemini";
            this.edgeSsml = edgeSsml != null ? edgeSsml : "";
            this.edgeTurnsJson = edgeTurnsJson != null ? edgeTurnsJson : "";
            this.initialSeekMs = Math.max(0, initialSeekMs);
            this.preGapMs = Math.max(0, Math.min(10000, preGapMs));
            this.createdAtMs = android.os.SystemClock.elapsedRealtime();
            if (this.initialSeekMs > 0) {
                this.pendingSeekBytes = ((long) this.initialSeekMs * 48L) & ~1L;
            }
        }

        long getCurrentPositionMs() {
            return Math.max(0L, playedCursorBytes / 48L);
        }

        long getDurationMs() {
            long totalBytes;
            synchronized (lock) {
                totalBytes = totalReceivedBytes;
            }
            return Math.max(getCurrentPositionMs(), totalBytes / 48L);
        }

        void cancelAndRelease(ExecutorService netCleanupExecutor) {
            cancelled = true;
            HttpURLConnection conn = activeConnection;
            activeConnection = null;
            if (conn != null && netCleanupExecutor != null && !netCleanupExecutor.isShutdown()) {
                netCleanupExecutor.execute(() -> {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                });
            }
            EdgeTtsClient.CancelHandle edgeHandle = activeEdgeCancelHandle;
            activeEdgeCancelHandle = null;
            if (edgeHandle != null) {
                edgeHandle.cancel();
            }
            synchronized (lock) {
                blocks.clear();
                lock.notifyAll();
            }
            firstAudioOrErrorLatch.countDown();
        }
    }

    private static final class AmbientConfig {
        final boolean enabled;
        final String preset;
        final int variation;
        final float speakingVolume;
        final float pauseVolume;
        final int crossfadeMs;
        final String requestedPhase;
        final String musicSource;
        final String localFolderUri;

        AmbientConfig(
            boolean enabled,
            String preset,
            int variation,
            float speakingVolume,
            float pauseVolume,
            int crossfadeMs,
            String requestedPhase
        ) {
            this(enabled, preset, variation, speakingVolume, pauseVolume, crossfadeMs, requestedPhase, "synth", "");
        }

        AmbientConfig(
            boolean enabled,
            String preset,
            int variation,
            float speakingVolume,
            float pauseVolume,
            int crossfadeMs,
            String requestedPhase,
            String musicSource,
            String localFolderUri
        ) {
            this.enabled = enabled;
            this.preset = preset != null ? preset : "vov_piano";
            this.variation = variation;
            this.speakingVolume = speakingVolume;
            this.pauseVolume = pauseVolume;
            this.crossfadeMs = crossfadeMs;
            this.requestedPhase = requestedPhase != null ? requestedPhase : "idle";
            this.musicSource = "local_folder".equals(musicSource != null ? musicSource.trim() : "")
                ? "local_folder"
                : "synth";
            this.localFolderUri = localFolderUri != null ? localFolderUri.trim() : "";
        }
    }

    private static volatile AmbientConfig lastAmbientConfig = null;
    private static volatile String pendingSessionTitle = null;
    private static volatile String pendingSessionSubtitle = null;
    private static volatile String pendingSessionState = null;

    private final AmbientBedEngine ambientBedEngine = new AmbientBedEngine();
    private final SpeechPcmLeveler speechPcmLeveler = new SpeechPcmLeveler(STREAM_SAMPLE_RATE);

    private volatile PcmStreamSession activeStreamSession = null;
    private volatile PcmStreamSession queuedStreamSession = null;
    private Runnable pendingOfflineGapRunnable = null;
    private boolean offlineGapWaiting = false;

    private MediaPlayer mediaPlayer;
    private DynamicsProcessing speechDynamicsProcessing = null;
    private boolean mediaPlayerPrepared = false;
    private boolean pauseRequestedBeforePrepared = false;
    private int pendingPrepareStartTimeMs = 0;
    private MediaSession mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private boolean hasAudioFocus = false;
    private boolean pausedByTransientAudioFocus = false;
    private boolean foregroundStarted = false;
    private long lastWakeLockRenewAtMs = 0L;

    private String currentPlaybackId = "";
    private String currentFilePath = "";
    private String currentTitle = "Kho sách";
    private String currentSubtitle = "Đang đọc sách";
    private String currentState = "idle"; // idle | loading | playing | paused
    private long lastDurationMs = 0L;
    private boolean queueFinishedFlag = false;
    private boolean stoppedByUserFlag = false;
    private String lastPlaybackErrorMessage = "";
    private String lastEndedPlaybackId = "";
    private String lastNotifiedState = "idle";
    private static final long WAITING_NEXT_CHUNK_TIMEOUT_MS = 5 * 60 * 1000L;
    private final Runnable waitingNextChunkWatchdog = new Runnable() {
        @Override
        public void run() {
            if (isMediaPlayerPlaying() || isOfflineQueueActive()) {
                return;
            }
            if ("loading".equals(currentState) && !lastEndedPlaybackId.isEmpty()) {
                Log.w(TAG, "Timed out waiting for next online chunk; releasing wake locks.");
                currentState = "idle";
                releaseWakeLocks();
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
            }
        }
    };

    // Single-chunk pre-queued audio (for online TTS pre-fetch)
    private String singleQueuedPlaybackId = "";
    private String singleQueuedAfterPlaybackId = "";
    private String singleQueuedFilePath = "";
    private String singleQueuedTitle = "";
    private String singleQueuedSubtitle = "";

    // Native offline audiobook queue
    private String queueSessionId = "";
    private String queueFolderUri = "";
    private String queueBookDir = "";
    private final List<OfflineQueueItem> queueItems = new ArrayList<>();
    private int queueCurrentIndex = -1;
    private long lastKnownQueuePosMs = 0L;
    private long lastNativePersistAtMs = 0L;
    private int stagedQueueIndex = -1;
    private String stagedQueueFilePath = "";
    private int stagingTargetIndex = -1;

    // SAF folder lookup cache (guarded by safMapLock)
    private String safCachedFolderUri = "";
    private String safCachedBookDir = "";
    private Map<String, Uri> safFileUris = Collections.emptyMap();

    private final AudioManager.OnAudioFocusChangeListener audioFocusChangeListener = focusChange -> {
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            if ("playing".equals(currentState)) {
                pausedByTransientAudioFocus = true;
                pauseInternal(true, false);
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS) {
            pausedByTransientAudioFocus = false;
            hasAudioFocus = false;
            if ("playing".equals(currentState)) {
                pauseInternal(true, true);
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            ambientBedEngine.setAudioFocusScale(0.35f);
            float duckSpeechVol = 0.35f;
            if (mediaPlayer != null) {
                try {
                    mediaPlayer.setVolume(duckSpeechVol, duckSpeechVol);
                } catch (Exception ignored) {
                }
            }
            PcmStreamSession stream = activeStreamSession;
            if (stream != null) {
                stream.hasAmbientDuckFocus = true;
                stream.volume = duckSpeechVol;
                AudioTrack track = stream.activeAudioTrack;
                if (track != null) {
                    try {
                        track.setVolume(duckSpeechVol);
                    } catch (Exception ignored) {
                    }
                }
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
            ambientBedEngine.setAudioFocusScale(1.0f);
            float fullSpeechVol = resolveSpeechPlaybackVolume();
            if (mediaPlayer != null) {
                try {
                    mediaPlayer.setVolume(fullSpeechVol, fullSpeechVol);
                } catch (Exception ignored) {
                }
            }
            PcmStreamSession stream = activeStreamSession;
            if (stream != null) {
                stream.hasAmbientDuckFocus = false;
                stream.volume = fullSpeechVol;
                AudioTrack track = stream.activeAudioTrack;
                if (track != null) {
                    try {
                        track.setVolume(fullSpeechVol);
                    } catch (Exception ignored) {
                    }
                }
            }
            if (pausedByTransientAudioFocus && "paused".equals(currentState)) {
                pausedByTransientAudioFocus = false;
                resumeInternal(true);
            }
        }
    };

    private boolean isMediaPlayerPlaying() {
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.cancelled && stream.firstAudioReceived && "playing".equals(currentState)) {
            return true;
        }
        MediaPlayer player = mediaPlayer;
        if (player == null || !mediaPlayerPrepared) return false;
        try {
            return player.isPlaying();
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean isCurrentDurationFinal() {
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.cancelled) {
            return stream.networkCompleted;
        }
        return mediaPlayer != null && mediaPlayerPrepared && lastDurationMs > 0L;
    }

    private void emitLiveProgress(long posMs, long durMs) {
        emitLiveProgress(posMs, durMs, isCurrentDurationFinal());
    }

    private void emitLiveProgress(long posMs, long durMs, boolean durationFinal) {
        Listener activeListener = listener;
        if (activeListener == null || currentPlaybackId.isEmpty()) return;
        activeListener.onPlaybackProgress(
            currentPlaybackId,
            Math.max(0L, posMs) / 1000.0,
            Math.max(0L, durMs) / 1000.0,
            queueSessionId,
            queueCurrentIndex,
            currentSubtitle,
            currentState,
            durationFinal
        );
    }

    private final Runnable sleepTimerRunnable = this::checkAndTriggerSleepTimer;

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            if (checkAndTriggerSleepTimer()) {
                return;
            }
            PcmStreamSession stream = activeStreamSession;
            if (stream != null && !stream.cancelled) {
                if ("playing".equals(currentState)) {
                    long posMs = stream.getCurrentPositionMs();
                    long durMs = stream.getDurationMs();
                    lastKnownQueuePosMs = posMs;
                    if (durMs > 0) {
                        lastDurationMs = durMs;
                    }
                    if (System.currentTimeMillis() - lastWakeLockRenewAtMs >= 10 * 60 * 1000L) {
                        acquireWakeLocks();
                    }
                    publishSnapshotOnMain();
                    emitLiveProgress(posMs, durMs > 0 ? durMs : lastDurationMs, stream.networkCompleted);
                    mainHandler.postDelayed(this, 900);
                }
                return;
            }
            MediaPlayer player = mediaPlayer;
            if (player == null) {
                return;
            }
            boolean isNativePlaying = isMediaPlayerPlaying();
            if (isNativePlaying && "loading".equals(currentState)) {
                currentState = "playing";
                acquireWakeLocks();
                updateMediaSessionMetadataAndState();
                updateNotification();
            }
            if (!"playing".equals(currentState) && !isNativePlaying) {
                return;
            }
            if (isNativePlaying) {
                try {
                    int posMs = Math.max(0, player.getCurrentPosition());
                    int durMs = Math.max(0, player.getDuration());
                    lastKnownQueuePosMs = posMs;
                    if (durMs > 0) {
                        lastDurationMs = durMs;
                    }
                    if (System.currentTimeMillis() - lastNativePersistAtMs >= 2500L) {
                        persistOfflineQueuePosition(false);
                    }
                    if (System.currentTimeMillis() - lastWakeLockRenewAtMs >= 10 * 60 * 1000L) {
                        acquireWakeLocks();
                    }
                    publishSnapshotOnMain();
                    emitLiveProgress(posMs, durMs > 0 ? durMs : lastDurationMs);
                } catch (Exception ignored) {
                }
            }
            mainHandler.postDelayed(this, 900);
        }
    };

    public static final class PersistedOfflinePosition {
        public final boolean exists;
        public final int chunkIndex;
        public final double timeSec;
        public final double durationSec;
        public final boolean completed;
        public final long updatedAt;

        public PersistedOfflinePosition(
            boolean exists,
            int chunkIndex,
            double timeSec,
            double durationSec,
            boolean completed,
            long updatedAt
        ) {
            this.exists = exists;
            this.chunkIndex = chunkIndex;
            this.timeSec = timeSec;
            this.durationSec = durationSec;
            this.completed = completed;
            this.updatedAt = updatedAt;
        }
    }

    public static final class PersistedOfflinePositionEntry {
        public final String folderUri;
        public final String bookDir;
        public final int chunkIndex;
        public final double timeSec;
        public final double durationSec;
        public final boolean completed;
        public final long updatedAt;

        public PersistedOfflinePositionEntry(
            String folderUri,
            String bookDir,
            int chunkIndex,
            double timeSec,
            double durationSec,
            boolean completed,
            long updatedAt
        ) {
            this.folderUri = folderUri != null ? folderUri : "";
            this.bookDir = bookDir != null ? bookDir : "";
            this.chunkIndex = chunkIndex;
            this.timeSec = timeSec;
            this.durationSec = durationSec;
            this.completed = completed;
            this.updatedAt = updatedAt;
        }
    }

    private static String buildOfflinePosKey(String folderUri, String bookDir) {
        return (folderUri != null ? folderUri : "") + "::" + (bookDir != null ? bookDir : "");
    }

    private static void saveOfflinePositionToPrefs(
        Context context,
        String folderUri,
        String bookDir,
        int chunkIndex,
        double timeSec,
        double durationSec,
        boolean completed,
        long updatedAt,
        boolean synchronousCommit
    ) {
        if (context == null || folderUri == null || folderUri.isEmpty() || bookDir == null || bookDir.isEmpty()) {
            return;
        }
        synchronized (OFFLINE_POS_PREFS_LOCK) {
            try {
                JSONObject json = new JSONObject();
                json.put("folderUri", folderUri);
                json.put("bookDir", bookDir);
                json.put("chunkIndex", Math.max(0, chunkIndex));
                json.put("timeSec", Math.max(0.0, timeSec));
                if (durationSec > 0.0) {
                    json.put("durationSec", durationSec);
                }
                json.put("completed", completed);
                json.put("updatedAt", updatedAt);
                SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(PREFS_OFFLINE_POS, Context.MODE_PRIVATE);
                SharedPreferences.Editor editor = prefs.edit()
                    .putString(buildOfflinePosKey(folderUri, bookDir), json.toString());
                if (synchronousCommit) {
                    editor.commit();
                } else {
                    editor.apply();
                }
            } catch (Exception error) {
                Log.w(TAG, "Failed to persist offline position", error);
            }
        }
    }

    public static PersistedOfflinePosition readOfflinePositionFromPrefs(
        Context context,
        String folderUri,
        String bookDir
    ) {
        if (context == null || folderUri == null || folderUri.isEmpty() || bookDir == null || bookDir.isEmpty()) {
            return new PersistedOfflinePosition(false, 0, 0.0, 0.0, false, 0L);
        }
        synchronized (OFFLINE_POS_PREFS_LOCK) {
            try {
                SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(PREFS_OFFLINE_POS, Context.MODE_PRIVATE);
                String raw = prefs.getString(buildOfflinePosKey(folderUri, bookDir), null);
                if (raw == null || raw.isEmpty()) {
                    return new PersistedOfflinePosition(false, 0, 0.0, 0.0, false, 0L);
                }
                JSONObject json = new JSONObject(raw);
                int chunkIndex = json.optInt("chunkIndex", -1);
                double timeSec = json.optDouble("timeSec", 0.0);
                double durationSec = json.optDouble("durationSec", 0.0);
                boolean completed = json.optBoolean("completed", false);
                long updatedAt = json.optLong("updatedAt", 0L);
                if (!completed && (chunkIndex < 0 || !Double.isFinite(timeSec) || timeSec < 0.0)) {
                    return new PersistedOfflinePosition(false, 0, 0.0, 0.0, false, 0L);
                }
                return new PersistedOfflinePosition(
                    true,
                    Math.max(0, chunkIndex),
                    Double.isFinite(timeSec) && timeSec >= 0.0 ? timeSec : 0.0,
                    Double.isFinite(durationSec) && durationSec > 0.0 ? durationSec : 0.0,
                    completed,
                    Math.max(0L, updatedAt)
                );
            } catch (Exception error) {
                Log.w(TAG, "Failed to read persisted offline position", error);
                return new PersistedOfflinePosition(false, 0, 0.0, 0.0, false, 0L);
            }
        }
    }

    public static List<PersistedOfflinePositionEntry> readAllOfflinePositionsFromPrefs(Context context) {
        List<PersistedOfflinePositionEntry> result = new ArrayList<>();
        if (context == null) {
            return result;
        }
        synchronized (OFFLINE_POS_PREFS_LOCK) {
            try {
                SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(PREFS_OFFLINE_POS, Context.MODE_PRIVATE);
                Map<String, ?> all = prefs.getAll();
                if (all == null || all.isEmpty()) {
                    return result;
                }
                for (Map.Entry<String, ?> entry : all.entrySet()) {
                    Object rawVal = entry.getValue();
                    if (!(rawVal instanceof String)) {
                        continue;
                    }
                    String raw = (String) rawVal;
                    if (raw.isEmpty()) {
                        continue;
                    }
                    try {
                        JSONObject json = new JSONObject(raw);
                        String folderUri = json.optString("folderUri", "");
                        String bookDir = json.optString("bookDir", "");
                        if (folderUri.isEmpty() || bookDir.isEmpty()) {
                            String key = entry.getKey();
                            if (key != null && key.contains("::")) {
                                int delimIdx = key.indexOf("::");
                                if (folderUri.isEmpty()) {
                                    folderUri = key.substring(0, delimIdx);
                                }
                                if (bookDir.isEmpty()) {
                                    bookDir = key.substring(delimIdx + 2);
                                }
                            }
                        }
                        int chunkIndex = json.optInt("chunkIndex", -1);
                        double timeSec = json.optDouble("timeSec", 0.0);
                        double durationSec = json.optDouble("durationSec", 0.0);
                        boolean completed = json.optBoolean("completed", false);
                        long updatedAt = json.optLong("updatedAt", 0L);
                        if (!completed && (chunkIndex < 0 || !Double.isFinite(timeSec) || timeSec < 0.0)) {
                            continue;
                        }
                        result.add(new PersistedOfflinePositionEntry(
                            folderUri,
                            bookDir,
                            Math.max(0, chunkIndex),
                            Double.isFinite(timeSec) && timeSec >= 0.0 ? timeSec : 0.0,
                            Double.isFinite(durationSec) && durationSec > 0.0 ? durationSec : 0.0,
                            completed,
                            Math.max(0L, updatedAt)
                        ));
                    } catch (Exception parseErr) {
                        Log.w(TAG, "Failed parsing position entry: " + entry.getKey(), parseErr);
                    }
                }
            } catch (Exception error) {
                Log.w(TAG, "Failed to read all persisted offline positions", error);
            }
        }
        return result;
    }

    public static void clearOfflinePositionInPrefs(
        Context context,
        String folderUri,
        String bookDir
    ) {
        if (context == null || folderUri == null || folderUri.isEmpty() || bookDir == null || bookDir.isEmpty()) {
            return;
        }
        synchronized (OFFLINE_POS_PREFS_LOCK) {
            try {
                SharedPreferences prefs = context.getApplicationContext()
                    .getSharedPreferences(PREFS_OFFLINE_POS, Context.MODE_PRIVATE);
                prefs.edit().remove(buildOfflinePosKey(folderUri, bookDir)).apply();
            } catch (Exception ignored) {
            }
        }
    }

    private void persistOfflineQueuePosition(boolean synchronousCommit) {
        if (
            !isOfflineQueueActive() ||
            queueFolderUri.isEmpty() ||
            queueBookDir.isEmpty() ||
            queueCurrentIndex < 0 ||
            queueCurrentIndex >= queueItems.size() ||
            queueFinishedFlag
        ) {
            return;
        }
        long posMs = Math.max(0L, lastKnownQueuePosMs);
        long durMs = lastDurationMs;
        MediaPlayer player = mediaPlayer;
        if (player != null && mediaPlayerPrepared) {
            try {
                posMs = Math.max(0L, player.getCurrentPosition());
                int playerDur = player.getDuration();
                if (playerDur > 0) {
                    durMs = playerDur;
                    lastDurationMs = playerDur;
                }
                lastKnownQueuePosMs = posMs;
            } catch (Exception ignored) {
            }
        } else if (durMs <= 0L) {
            durMs = queueItems.get(queueCurrentIndex).durationMs;
        }
        long now = System.currentTimeMillis();
        lastNativePersistAtMs = now;
        saveOfflinePositionToPrefs(
            getApplicationContext(),
            queueFolderUri,
            queueBookDir,
            queueCurrentIndex,
            posMs / 1000.0,
            durMs > 0L ? durMs / 1000.0 : 0.0,
            false,
            now,
            synchronousCommit
        );
    }

    public static void setListener(@Nullable Listener nextListener) {
        listener = nextListener;
    }

    public static long getSleepTimerTargetWallMs() {
        return sleepTimerTargetWallMs;
    }

    public static boolean isSleepTimerActive() {
        long endElapsed = sleepTimerEndElapsedMs;
        return endElapsed > 0L && SystemClock.elapsedRealtime() < endElapsed;
    }

    public static void setSleepTimerStatic(@Nullable Context context, long durationMs, long targetWallMs) {
        long safeDurationMs = Math.max(1000L, durationMs);
        sleepTimerEndElapsedMs = SystemClock.elapsedRealtime() + safeDurationMs;
        sleepTimerTargetWallMs = targetWallMs > 0L ? targetWallMs : (System.currentTimeMillis() + safeDurationMs);
        BackgroundReaderService service = instance;
        if (service != null) {
            service.scheduleSleepTimerOnMain(safeDurationMs);
        }
    }

    public static void cancelSleepTimerStatic(@Nullable Context context) {
        sleepTimerEndElapsedMs = 0L;
        sleepTimerTargetWallMs = 0L;
        BackgroundReaderService service = instance;
        if (service != null) {
            service.cancelSleepTimerOnMain();
        } else if (context != null) {
            cancelServiceSleepTimerAlarm(context.getApplicationContext());
        }
    }

    private static PendingIntent buildSleepTimerPendingIntent(Context context) {
        Intent intent = new Intent(context, BackgroundReaderService.class);
        intent.setAction(ACTION_SLEEP_TIMER_EXPIRE);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getService(context, SLEEP_TIMER_REQUEST_CODE, intent, flags);
    }

    private static void cancelServiceSleepTimerAlarm(Context context) {
        try {
            AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                alarmManager.cancel(buildSleepTimerPendingIntent(context));
            }
        } catch (Exception ignored) {
        }
    }

    private void scheduleSleepTimerOnMain(long durationMs) {
        Runnable task = () -> {
            mainHandler.removeCallbacks(sleepTimerRunnable);
            long endElapsed = sleepTimerEndElapsedMs;
            if (endElapsed <= 0L) {
                cancelServiceSleepTimerAlarm(getApplicationContext());
                return;
            }
            long remainingMs = endElapsed - SystemClock.elapsedRealtime();
            if (remainingMs <= 0L) {
                triggerSleepTimerExpiredOnMain();
                return;
            }
            long nextCheckMs = Math.min(remainingMs, 60_000L);
            mainHandler.postDelayed(sleepTimerRunnable, Math.max(100L, nextCheckMs));
            try {
                AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
                if (alarmManager != null) {
                    PendingIntent pi = buildSleepTimerPendingIntent(getApplicationContext());
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        if (alarmManager.canScheduleExactAlarms()) {
                            alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, endElapsed, pi);
                        } else {
                            alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, endElapsed, pi);
                        }
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, endElapsed, pi);
                    } else {
                        alarmManager.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, endElapsed, pi);
                    }
                }
            } catch (SecurityException se) {
                try {
                    AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
                    if (alarmManager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        alarmManager.setAndAllowWhileIdle(
                            AlarmManager.ELAPSED_REALTIME_WAKEUP,
                            endElapsed,
                            buildSleepTimerPendingIntent(getApplicationContext())
                        );
                    }
                } catch (Exception ignored) {
                }
            } catch (Exception error) {
                Log.w(TAG, "Unable to schedule native sleep timer alarm", error);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private void cancelSleepTimerOnMain() {
        Runnable task = () -> {
            mainHandler.removeCallbacks(sleepTimerRunnable);
            cancelServiceSleepTimerAlarm(getApplicationContext());
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private boolean checkAndTriggerSleepTimer() {
        long endElapsed = sleepTimerEndElapsedMs;
        if (endElapsed <= 0L) {
            return false;
        }
        long remainingMs = endElapsed - SystemClock.elapsedRealtime();
        if (remainingMs <= 0L) {
            triggerSleepTimerExpiredOnMain();
            return true;
        }
        mainHandler.removeCallbacks(sleepTimerRunnable);
        mainHandler.postDelayed(sleepTimerRunnable, Math.max(100L, Math.min(remainingMs, 60_000L)));
        return false;
    }

    void triggerSleepTimerExpiredOnMain() {
        Runnable expireTask = () -> {
            sleepTimerEndElapsedMs = 0L;
            sleepTimerTargetWallMs = 0L;
            mainHandler.removeCallbacks(sleepTimerRunnable);
            cancelServiceSleepTimerAlarm(getApplicationContext());
            Log.i(TAG, "Native sleep timer expired; persisting position and stopping playback.");
            persistOfflineQueuePosition(true);
            Listener current = listener;
            if (current != null) {
                try {
                    current.onSleepTimerExpired();
                } catch (Exception ignored) {
                }
            }
            stopPlaybackAndService(true);
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            expireTask.run();
        } else {
            mainHandler.post(expireTask);
        }
    }

    @Nullable
    public static BackgroundReaderService getInstance() {
        return instance;
    }

    public boolean isBackgroundPlaybackActive() {
        return "playing".equals(currentState) || "loading".equals(currentState);
    }

    public static boolean isAnyBackgroundPlaybackActive() {
        BackgroundReaderService service = instance;
        return service != null && service.isBackgroundPlaybackActive();
    }

    public static PlaybackSnapshot readLatestPlaybackSnapshot() {
        BackgroundReaderService service = instance;
        if (service != null) {
            return service.captureLiveSnapshot();
        }
        return lastSnapshot;
    }

    public static void setPendingSessionMetadata(
        @Nullable String title,
        @Nullable String subtitle,
        @Nullable String state
    ) {
        if (title != null && !title.trim().isEmpty()) {
            pendingSessionTitle = title.trim();
        }
        if (subtitle != null && !subtitle.trim().isEmpty()) {
            pendingSessionSubtitle = subtitle.trim();
        }
        if (state != null && !state.trim().isEmpty()) {
            pendingSessionState = state.trim();
        }
    }

    public static void clearPendingSessionMetadata() {
        pendingSessionTitle = null;
        pendingSessionSubtitle = null;
        pendingSessionState = null;
    }

    public static void updateStaticAmbientConfig(
        boolean enabled,
        String preset,
        int variation,
        float speakingVolume,
        float pauseVolume,
        int crossfadeMs,
        String requestedPhase
    ) {
        updateStaticAmbientConfig(
            enabled,
            preset,
            variation,
            speakingVolume,
            pauseVolume,
            crossfadeMs,
            requestedPhase,
            "synth",
            ""
        );
    }

    public static void updateStaticAmbientConfig(
        boolean enabled,
        String preset,
        int variation,
        float speakingVolume,
        float pauseVolume,
        int crossfadeMs,
        String requestedPhase,
        String musicSource,
        String localFolderUri
    ) {
        AmbientConfig next = new AmbientConfig(
            enabled,
            preset,
            variation,
            speakingVolume,
            pauseVolume,
            crossfadeMs,
            requestedPhase,
            musicSource,
            localFolderUri
        );
        lastAmbientConfig = next;
        BackgroundReaderService service = instance;
        if (service != null) {
            service.applyAmbientConfig(next);
        }
    }

    public static void notifyDefaultAmbientPackReady() {
        BackgroundReaderService service = instance;
        if (service != null) {
            service.onDefaultAmbientPackReady();
        }
    }

    public void onDefaultAmbientPackReady() {
        mainHandler.post(ambientBedEngine::reloadDefaultPackIfActive);
    }

    public void skipAmbientTrack() {
        mainHandler.post(ambientBedEngine::skipToNextTrack);
    }

    private String resolveEffectiveAmbientPhaseLockedOnMain() {
        AmbientConfig cfg = lastAmbientConfig;
        if (cfg == null || !cfg.enabled) {
            return "idle";
        }
        if ("paused".equals(currentState) || "idle".equals(currentState)) {
            if (offlineGapWaiting) {
                return "between";
            }
            return "paused";
        }
        if (offlineGapWaiting) {
            return "between";
        }
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.cancelled) {
            if (!stream.firstAudioReceived) {
                return "loading";
            }
            if (stream.preGapActive) {
                return "between";
            }
        }
        if ("loading".equals(currentState)) {
            return "loading";
        }
        if ("playing".equals(currentState)) {
            return "playing";
        }
        return "idle";
    }

    private void syncAmbientPhaseOnMain() {
        AmbientConfig cfg = lastAmbientConfig;
        if (cfg == null || !cfg.enabled) {
            ambientBedEngine.setPhase("idle");
            return;
        }
        ambientBedEngine.setPhase(resolveEffectiveAmbientPhaseLockedOnMain());
    }

    private boolean isAmbientBedEnabled() {
        AmbientConfig cfg = lastAmbientConfig;
        return cfg != null && cfg.enabled;
    }

    private float resolveSpeechPlaybackVolume() {
        // Slight headroom when mixing speech alongside ambient bed avoids AudioFlinger/OEM DRC pumping.
        return isAmbientBedEnabled() ? 0.90f : 1.0f;
    }

    private void refreshSpeechMixerVolumesOnMain() {
        float vol = resolveSpeechPlaybackVolume();
        MediaPlayer player = mediaPlayer;
        if (player != null) {
            try {
                player.setVolume(vol, vol);
            } catch (Exception ignored) {
            }
        }
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.hasAmbientDuckFocus) {
            stream.volume = vol;
            AudioTrack track = stream.activeAudioTrack;
            if (track != null) {
                try {
                    track.setVolume(vol);
                } catch (Exception ignored) {
                }
            }
        }
    }

    private void applyAmbientConfig(AmbientConfig cfg) {
        mainHandler.post(() -> {
            lastAmbientConfig = cfg;
            refreshSpeechMixerVolumesOnMain();
            String effectivePhase = resolveEffectiveAmbientPhaseLockedOnMain();
            ambientBedEngine.updateConfig(
                cfg.enabled,
                cfg.preset,
                cfg.variation,
                cfg.speakingVolume,
                cfg.pauseVolume,
                cfg.crossfadeMs,
                effectivePhase,
                cfg.musicSource,
                cfg.localFolderUri
            );
        });
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        ambientBedEngine.setContext(getApplicationContext());
        createNotificationChannel();
        initMediaSession();
        initWakeLocks();
        String pTitle = pendingSessionTitle;
        String pSubtitle = pendingSessionSubtitle;
        String pState = pendingSessionState;
        if (pTitle != null && !pTitle.isEmpty()) currentTitle = pTitle;
        if (pSubtitle != null && !pSubtitle.isEmpty()) currentSubtitle = pSubtitle;
        if ("loading".equals(pState)) {
            currentState = "loading";
            stoppedByUserFlag = false;
            acquireWakeLocks();
            ensureForeground();
            updateMediaSessionMetadataAndState();
            updateNotification();
        }
        AmbientConfig cfg = lastAmbientConfig;
        if (cfg != null) {
            applyAmbientConfig(cfg);
        }
        if (sleepTimerEndElapsedMs > 0L) {
            long remainingMs = sleepTimerEndElapsedMs - SystemClock.elapsedRealtime();
            if (remainingMs <= 0L) {
                triggerSleepTimerExpiredOnMain();
            } else {
                scheduleSleepTimerOnMain(remainingMs);
            }
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_PLAY.equals(action)) {
            handleNativePlayAction();
        } else if (ACTION_PAUSE.equals(action)) {
            pausedByTransientAudioFocus = false;
            pauseInternal(true, true);
        } else if (ACTION_PREVIOUS.equals(action)) {
            handleNativeSkipAction(-1);
        } else if (ACTION_NEXT.equals(action)) {
            handleNativeSkipAction(1);
        } else if (ACTION_STOP.equals(action)) {
            stoppedByUserFlag = true;
            queueFinishedFlag = false;
            notifyMediaAction("stop");
            stopPlaybackAndService(true);
        } else if (ACTION_SLEEP_TIMER_EXPIRE.equals(action)) {
            triggerSleepTimerExpiredOnMain();
        } else {
            ensureForeground();
        }
        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        persistOfflineQueuePosition(true);
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        persistOfflineQueuePosition(true);
        queueEpoch.incrementAndGet();
        cancelPendingOfflineGap();
        mainHandler.removeCallbacks(progressRunnable);
        mainHandler.removeCallbacks(waitingNextChunkWatchdog);
        mainHandler.removeCallbacks(sleepTimerRunnable);
        cancelServiceSleepTimerAlarm(getApplicationContext());
        ambientBedEngine.stopImmediately();
        clearStreamSessions();
        releasePlayerAndTempFile();
        clearSingleQueuedFile();
        clearStagedQueueFile();
        streamNetExecutor.shutdownNow();
        streamPlayExecutor.shutdownNow();
        ioExecutor.shutdownNow();
        abandonAudioFocus();
        releaseWakeLocks();
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
                mediaSession.release();
            } catch (Exception ignored) {
            }
            mediaSession = null;
        }
        foregroundStarted = false;
        publishSnapshotOnMain();
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    public PlaybackSnapshot captureLiveSnapshot() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            publishSnapshotOnMain();
            return lastSnapshot;
        }
        final AtomicReference<PlaybackSnapshot> ref = new AtomicReference<>(lastSnapshot);
        final CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try {
                publishSnapshotOnMain();
                ref.set(lastSnapshot);
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(450, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        return ref.get();
    }

    private void publishSnapshotOnMain() {
        long posMs = 0L;
        PcmStreamSession stream = activeStreamSession;
        MediaPlayer player = mediaPlayer;
        if (stream != null && !stream.cancelled) {
            posMs = stream.getCurrentPositionMs();
            long streamDurMs = stream.getDurationMs();
            if (streamDurMs > 0) {
                lastDurationMs = streamDurMs;
            }
        } else if (player != null) {
            if (mediaPlayerPrepared) {
                try {
                    if (player.isPlaying() && "loading".equals(currentState)) {
                        currentState = "playing";
                        mainHandler.removeCallbacks(progressRunnable);
                        mainHandler.postDelayed(progressRunnable, 900);
                    }
                    posMs = Math.max(0L, player.getCurrentPosition());
                    int durMs = player.getDuration();
                    if (durMs > 0) {
                        lastDurationMs = durMs;
                    }
                } catch (Exception ignored) {
                }
            } else {
                posMs = Math.max(0L, pendingPrepareStartTimeMs);
            }
        }
        boolean durationFinal = isCurrentDurationFinal();
        lastSnapshot = new PlaybackSnapshot(
            currentState,
            currentPlaybackId,
            queueSessionId,
            queueCurrentIndex,
            posMs / 1000.0,
            lastDurationMs / 1000.0,
            queueFinishedFlag,
            stoppedByUserFlag,
            lastPlaybackErrorMessage,
            lastEndedPlaybackId,
            durationFinal
        );
        String nextNotified = currentState != null ? currentState : "idle";
        syncAmbientPhaseOnMain();
        if (!nextNotified.equals(lastNotifiedState)) {
            lastNotifiedState = nextNotified;
            Listener activeListener = listener;
            if (activeListener != null) {
                activeListener.onPlaybackStateChanged(nextNotified);
            }
        }
    }

    public void updateSessionState(String title, String subtitle, String state) {
        mainHandler.post(() -> {
            String nextState = state != null ? state.trim() : "";
            boolean isNativePlaying = isMediaPlayerPlaying();
            if (isNativePlaying && "playing".equals(currentState) && "loading".equals(nextState)) {
                // Ignore stale JS "loading" downgrade while native MediaPlayer is already actively playing
                // (e.g. pre-queued online chunk transitioned while JS was suspended or catching up).
                if (title != null && !title.trim().isEmpty()) {
                    currentTitle = title.trim();
                }
                ensureForeground();
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
                return;
            }
            if (title != null && !title.trim().isEmpty()) {
                currentTitle = title.trim();
            }
            if (subtitle != null && !subtitle.trim().isEmpty()) {
                currentSubtitle = subtitle.trim();
            }
            if (!nextState.isEmpty()) {
                currentState = nextState;
            }
            if ("loading".equals(currentState) || "playing".equals(currentState)) {
                acquireWakeLocks();
                if ("playing".equals(currentState)) {
                    lastEndedPlaybackId = "";
                    mainHandler.removeCallbacks(waitingNextChunkWatchdog);
                } else if (!lastEndedPlaybackId.isEmpty()) {
                    mainHandler.removeCallbacks(waitingNextChunkWatchdog);
                    mainHandler.postDelayed(waitingNextChunkWatchdog, WAITING_NEXT_CHUNK_TIMEOUT_MS);
                }
            } else {
                lastEndedPlaybackId = "";
                mainHandler.removeCallbacks(waitingNextChunkWatchdog);
                releaseWakeLocks();
            }
            ensureForeground();
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
            if ("playing".equals(currentState) && isNativePlaying) {
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.post(progressRunnable);
            }
        });
    }

    public StreamStartOutcome startTtsStreamSync(
        String playbackId,
        String url,
        Map<String, String> headers,
        String bodyJson,
        String title,
        String subtitle,
        int startTimeMs
    ) {
        return startTtsStreamSync(playbackId, url, headers, bodyJson, title, subtitle, startTimeMs, 0);
    }

    public StreamStartOutcome startTtsStreamSync(
        String playbackId,
        String url,
        Map<String, String> headers,
        String bodyJson,
        String title,
        String subtitle,
        int startTimeMs,
        int transitionPauseMs
    ) {
        return startTtsStreamSync(
            playbackId,
            url,
            headers,
            bodyJson,
            "gemini",
            "",
            "",
            title,
            subtitle,
            startTimeMs,
            transitionPauseMs
        );
    }

    public StreamStartOutcome startTtsStreamSync(
        String playbackId,
        String url,
        Map<String, String> headers,
        String bodyJson,
        String engine,
        String edgeSsml,
        String edgeTurnsJson,
        String title,
        String subtitle,
        int startTimeMs,
        int transitionPauseMs
    ) {
        final PcmStreamSession session = new PcmStreamSession(
            playbackId,
            "",
            title,
            subtitle,
            url,
            headers,
            bodyJson,
            engine,
            edgeSsml,
            edgeTurnsJson,
            startTimeMs,
            transitionPauseMs
        );
        session.volume = resolveSpeechPlaybackVolume();
        session.preGapActive = transitionPauseMs > 0 && startTimeMs <= 0;
        speechPcmLeveler.reset();
        mainHandler.post(() -> {
            clearOfflineQueueState();
            clearSingleQueuedFile();
            clearStreamSessions();
            releasePlayerAndTempFile();
            pausedByTransientAudioFocus = false;
            stoppedByUserFlag = false;
            queueFinishedFlag = false;
            lastPlaybackErrorMessage = "";
            lastEndedPlaybackId = "";
            lastDurationMs = 0L;
            lastKnownQueuePosMs = 0L;
            mainHandler.removeCallbacks(waitingNextChunkWatchdog);
            if (title != null && !title.trim().isEmpty()) {
                currentTitle = title.trim();
            }
            if (subtitle != null && !subtitle.trim().isEmpty()) {
                currentSubtitle = subtitle.trim();
            }
            currentPlaybackId = playbackId;
            currentFilePath = "";
            currentState = "loading";
            activeStreamSession = session;
            ensureForeground();
            acquireWakeLocks();
            requestAudioFocus();
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
        });

        startStreamNetworkReader(session);
        startStreamAudioTrackPlayer(session);

        try {
            session.firstAudioOrErrorLatch.await(95, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
            session.cancelAndRelease(streamNetExecutor);
            return new StreamStartOutcome(false, true, 0, "", "", "Interrupted");
        }

        if (session.cancelled) {
            return new StreamStartOutcome(false, true, session.httpStatus, session.retryAfterHeader, session.errorResponseBody, session.errorMessage);
        }
        if (session.firstAudioReceived) {
            return new StreamStartOutcome(true, false, 200, "", "", "");
        }
        // Keep foreground session + ambient bed active in "loading" state so retries, key rotation,
        // fallback models, and copyright rewrites happen under continuous music coverage;
        // JS calls stopSession() if the error is ultimately fatal.
        mainHandler.post(() -> {
            if (activeStreamSession == session) {
                activeStreamSession = null;
                session.cancelAndRelease(streamNetExecutor);
                if (!"paused".equals(currentState) && !"idle".equals(currentState)) {
                    currentState = "loading";
                    lastEndedPlaybackId = playbackId;
                    acquireWakeLocks();
                    mainHandler.removeCallbacks(waitingNextChunkWatchdog);
                    mainHandler.postDelayed(waitingNextChunkWatchdog, WAITING_NEXT_CHUNK_TIMEOUT_MS);
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    publishSnapshotOnMain();
                }
            }
        });
        return new StreamStartOutcome(
            false,
            false,
            session.httpStatus,
            session.retryAfterHeader,
            session.errorResponseBody,
            session.errorMessage
        );
    }

    public StreamStartOutcome queueNextTtsStreamSync(
        String playbackId,
        String afterPlaybackId,
        String url,
        Map<String, String> headers,
        String bodyJson,
        String title,
        String subtitle
    ) {
        return queueNextTtsStreamSync(
            playbackId,
            afterPlaybackId,
            url,
            headers,
            bodyJson,
            title,
            subtitle,
            0
        );
    }

    public StreamStartOutcome queueNextTtsStreamSync(
        String playbackId,
        String afterPlaybackId,
        String url,
        Map<String, String> headers,
        String bodyJson,
        String title,
        String subtitle,
        int transitionPauseMs
    ) {
        return queueNextTtsStreamSync(
            playbackId,
            afterPlaybackId,
            url,
            headers,
            bodyJson,
            "gemini",
            "",
            "",
            title,
            subtitle,
            transitionPauseMs
        );
    }

    public StreamStartOutcome queueNextTtsStreamSync(
        String playbackId,
        String afterPlaybackId,
        String url,
        Map<String, String> headers,
        String bodyJson,
        String engine,
        String edgeSsml,
        String edgeTurnsJson,
        String title,
        String subtitle,
        int transitionPauseMs
    ) {
        if (playbackId == null || playbackId.isEmpty() || afterPlaybackId == null || afterPlaybackId.isEmpty()) {
            return new StreamStartOutcome(false, true, 0, "", "", "Missing playbackId");
        }
        final PcmStreamSession session = new PcmStreamSession(
            playbackId,
            afterPlaybackId,
            title,
            subtitle,
            url,
            headers,
            bodyJson,
            engine,
            edgeSsml,
            edgeTurnsJson,
            0,
            transitionPauseMs
        );
        session.volume = resolveSpeechPlaybackVolume();
        final AtomicReference<Boolean> acceptedRef = new AtomicReference<>(false);
        final CountDownLatch acceptLatch = new CountDownLatch(1);
        Runnable registerTask = () -> {
            try {
                if (
                    !isOfflineQueueActive() &&
                    afterPlaybackId.equals(currentPlaybackId) &&
                    ("playing".equals(currentState) || "paused".equals(currentState) || "loading".equals(currentState))
                ) {
                    if (queuedStreamSession != null) {
                        queuedStreamSession.cancelAndRelease(streamNetExecutor);
                    }
                    queuedStreamSession = session;
                    acceptedRef.set(true);
                }
            } finally {
                acceptLatch.countDown();
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            registerTask.run();
        } else {
            mainHandler.post(registerTask);
            try {
                acceptLatch.await(450, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                return new StreamStartOutcome(false, true, 0, "", "", "Interrupted");
            }
        }
        if (!Boolean.TRUE.equals(acceptedRef.get())) {
            return new StreamStartOutcome(false, true, 0, "", "", "Target stream no longer active");
        }

        startStreamNetworkReader(session);
        try {
            session.firstAudioOrErrorLatch.await(95, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
            cancelStreamById(playbackId);
            return new StreamStartOutcome(false, true, 0, "", "", "Interrupted");
        }
        if (session.cancelled) {
            return new StreamStartOutcome(false, true, session.httpStatus, session.retryAfterHeader, session.errorResponseBody, session.errorMessage);
        }
        if (session.firstAudioReceived) {
            return new StreamStartOutcome(true, false, 200, "", "", "");
        }
        cancelStreamById(playbackId);
        return new StreamStartOutcome(
            false,
            false,
            session.httpStatus,
            session.retryAfterHeader,
            session.errorResponseBody,
            session.errorMessage
        );
    }

    public void cancelStreamById(@Nullable String playbackId) {
        if (playbackId == null || playbackId.isEmpty()) return;
        Runnable task = () -> {
            PcmStreamSession active = activeStreamSession;
            if (active != null && playbackId.equals(active.playbackId)) {
                activeStreamSession = null;
                active.cancelAndRelease(streamNetExecutor);
            }
            PcmStreamSession queued = queuedStreamSession;
            if (queued != null && playbackId.equals(queued.playbackId)) {
                queuedStreamSession = null;
                queued.cancelAndRelease(streamNetExecutor);
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private void clearStreamSessions() {
        PcmStreamSession active = activeStreamSession;
        activeStreamSession = null;
        if (active != null) {
            active.cancelAndRelease(streamNetExecutor);
        }
        PcmStreamSession queued = queuedStreamSession;
        queuedStreamSession = null;
        if (queued != null) {
            queued.cancelAndRelease(streamNetExecutor);
        }
    }

    private void startStreamNetworkReader(PcmStreamSession session) {
        if ("edge".equals(session.engine)) {
            startEdgeStreamNetworkReader(session);
            return;
        }
        streamNetExecutor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL endpoint = new URL(session.url);
                conn = (HttpURLConnection) endpoint.openConnection();
                session.activeConnection = conn;
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(18_000);
                conn.setReadTimeout(90_000);
                conn.setRequestProperty("Accept", "text/event-stream");
                conn.setRequestProperty("Content-Type", "application/json");
                if (session.headers != null) {
                    for (Map.Entry<String, String> entry : session.headers.entrySet()) {
                        if (entry.getKey() != null && entry.getValue() != null) {
                            conn.setRequestProperty(entry.getKey(), entry.getValue());
                        }
                    }
                }
                byte[] bodyBytes = session.bodyJson.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(bodyBytes.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bodyBytes);
                    out.flush();
                }

                if (session.cancelled) return;
                int status = conn.getResponseCode();
                session.httpStatus = status;
                if (status < 200 || status >= 300) {
                    String retryAfter = conn.getHeaderField("Retry-After");
                    if (retryAfter != null) {
                        session.retryAfterHeader = retryAfter.trim();
                    }
                    String errBody = readBoundedStream(conn.getErrorStream(), 64 * 1024);
                    session.errorResponseBody = errBody;
                    session.errorMessage = "Gemini TTS trả về HTTP " + status + ".";
                    return;
                }

                try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8),
                    8192
                )) {
                    StringBuilder eventData = new StringBuilder();
                    String line;
                    while (!session.cancelled && (line = reader.readLine()) != null) {
                        if (line.isEmpty()) {
                            if (eventData.length() > 0) {
                                boolean shouldStop = processStreamSsePayload(session, eventData.toString().trim());
                                eventData.setLength(0);
                                if (shouldStop) break;
                            }
                            continue;
                        }
                        if (line.startsWith(":")) continue;
                        if (line.startsWith("data:")) {
                            if (eventData.length() > 0) eventData.append('\n');
                            eventData.append(line.substring(5).trim());
                        }
                    }
                    if (!session.cancelled && eventData.length() > 0) {
                        processStreamSsePayload(session, eventData.toString().trim());
                    }
                }
                if (!session.cancelled && session.errorMessage.isEmpty()) {
                    if (session.firstAudioReceived) {
                        session.networkCompleted = true;
                    } else {
                        session.errorMessage = "Gemini TTS stream kết thúc nhưng không có dữ liệu âm thanh.";
                    }
                }
            } catch (Exception error) {
                if (!session.cancelled && session.errorMessage.isEmpty()) {
                    session.errorMessage = error.getMessage() != null
                        ? error.getMessage()
                        : "Không thể kết nối luồng âm thanh Gemini TTS.";
                }
            } finally {
                session.activeConnection = null;
                if (conn != null) {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                }
                synchronized (session.lock) {
                    session.lock.notifyAll();
                }
                session.firstAudioOrErrorLatch.countDown();
            }
        });
    }

    private void startEdgeStreamNetworkReader(PcmStreamSession session) {
        final EdgeTtsClient.CancelHandle cancelHandle = new EdgeTtsClient.CancelHandle();
        session.activeEdgeCancelHandle = cancelHandle;
        streamNetExecutor.execute(() -> {
            Mp3PcmStreamDecoder decoder = null;
            try {
                if (session.cancelled) {
                    cancelHandle.cancel();
                    return;
                }
                List<EdgeTtsClient.TurnSpec> turns = EdgeTtsClient.parseTurnsJson(session.edgeTurnsJson);
                decoder = new Mp3PcmStreamDecoder(STREAM_SAMPLE_RATE, pcm -> {
                    if (session.cancelled || pcm == null || pcm.length == 0) return;
                    boolean isFirst;
                    synchronized (session.lock) {
                        isFirst = !session.firstAudioReceived;
                        if (isFirst) {
                            applyPcm16FadeInInPlace(pcm, 192);
                            session.firstAudioReceived = true;
                        }
                        session.blocks.add(pcm);
                        session.totalReceivedBytes += pcm.length;
                        session.lock.notifyAll();
                    }
                    if (isFirst) {
                        session.firstAudioOrErrorLatch.countDown();
                        mainHandler.post(() -> onStreamFirstAudioOnMain(session));
                    }
                });
                final Mp3PcmStreamDecoder activeDecoder = decoder;
                EdgeTtsClient.synthesizeOrStream(
                    session.edgeSsml,
                    turns,
                    cancelHandle,
                    mp3Chunk -> {
                        if (session.cancelled) {
                            cancelHandle.cancel();
                            return;
                        }
                        activeDecoder.feed(mp3Chunk);
                    }
                );
                if (!session.cancelled) {
                    decoder.finish();
                    if (session.firstAudioReceived) {
                        session.httpStatus = 200;
                        session.networkCompleted = true;
                    } else {
                        session.httpStatus = 502;
                        session.errorMessage = "Edge TTS stream kết thúc nhưng không có dữ liệu âm thanh.";
                    }
                }
            } catch (Exception error) {
                if (!session.cancelled && session.errorMessage.isEmpty()) {
                    session.httpStatus = 502;
                    session.errorMessage = error.getMessage() != null
                        ? error.getMessage()
                        : "Không thể kết nối luồng âm thanh Edge TTS.";
                }
            } finally {
                session.activeEdgeCancelHandle = null;
                if (decoder != null) {
                    decoder.close();
                }
                synchronized (session.lock) {
                    session.lock.notifyAll();
                }
                session.firstAudioOrErrorLatch.countDown();
            }
        });
    }

    private boolean processStreamSsePayload(PcmStreamSession session, String rawPayload) {
        if (rawPayload == null || rawPayload.isEmpty()) return false;
        if ("[DONE]".equals(rawPayload)) {
            session.networkCompleted = true;
            synchronized (session.lock) {
                session.lock.notifyAll();
            }
            return true;
        }
        try {
            JSONObject json = new JSONObject(rawPayload);
            JSONObject errorObj = json.optJSONObject("error");
            String eventType = json.optString("event_type", "");
            if (errorObj != null || "error".equals(eventType)) {
                int errStatus = json.optInt("status", errorObj != null ? errorObj.optInt("code", 500) : 500);
                session.httpStatus = errStatus > 0 ? errStatus : 500;
                session.errorResponseBody = rawPayload;
                session.errorMessage = errorObj != null
                    ? errorObj.optString("message", "Lỗi luồng âm thanh Gemini TTS.")
                    : json.optString("message", "Lỗi luồng âm thanh Gemini TTS.");
                return true;
            }
            String audioB64 = "";
            JSONObject delta = json.optJSONObject("delta");
            if (delta != null) {
                if ("audio".equals(delta.optString("type"))) {
                    audioB64 = delta.optString("data", "");
                }
                if (audioB64.isEmpty()) {
                    JSONObject deltaInline = delta.optJSONObject("inline_data");
                    if (deltaInline == null) deltaInline = delta.optJSONObject("inlineData");
                    if (deltaInline != null) {
                        audioB64 = deltaInline.optString("data", "");
                    }
                }
            }
            if (audioB64.isEmpty()) {
                audioB64 = json.optString("audioData", "");
            }
            if (audioB64.isEmpty()) {
                JSONObject outAudio = json.optJSONObject("output_audio");
                if (outAudio != null) {
                    audioB64 = outAudio.optString("data", "");
                }
            }
            if (!audioB64.isEmpty()) {
                byte[] pcm = Base64.decode(audioB64, Base64.DEFAULT);
                if (pcm != null && pcm.length > 0) {
                    if (
                        !session.firstAudioReceived &&
                        pcm.length > 44 &&
                        pcm[0] == 'R' && pcm[1] == 'I' && pcm[2] == 'F' && pcm[3] == 'F' &&
                        pcm[8] == 'W' && pcm[9] == 'A' && pcm[10] == 'V' && pcm[11] == 'E'
                    ) {
                        int dataOffset = 44;
                        int pos = 12;
                        while (pos + 8 <= pcm.length) {
                            boolean isData = pcm[pos] == 'd' && pcm[pos + 1] == 'a' && pcm[pos + 2] == 't' && pcm[pos + 3] == 'a';
                            int chunkLen = (pcm[pos + 4] & 0xFF)
                                | ((pcm[pos + 5] & 0xFF) << 8)
                                | ((pcm[pos + 6] & 0xFF) << 16)
                                | ((pcm[pos + 7] & 0xFF) << 24);
                            if (isData) {
                                dataOffset = pos + 8;
                                break;
                            }
                            if (chunkLen < 0) break;
                            pos += 8 + chunkLen + (chunkLen % 2);
                        }
                        if (dataOffset < pcm.length) {
                            byte[] trimmed = new byte[pcm.length - dataOffset];
                            System.arraycopy(pcm, dataOffset, trimmed, 0, trimmed.length);
                            pcm = trimmed;
                        }
                    }
                    if (pcm.length > 0) {
                        boolean isFirst;
                        synchronized (session.lock) {
                            isFirst = !session.firstAudioReceived;
                            if (isFirst) {
                                applyPcm16FadeInInPlace(pcm, 192);
                                session.firstAudioReceived = true;
                            }
                            session.blocks.add(pcm);
                            session.totalReceivedBytes += pcm.length;
                            session.lock.notifyAll();
                        }
                        if (isFirst) {
                            session.firstAudioOrErrorLatch.countDown();
                            mainHandler.post(() -> onStreamFirstAudioOnMain(session));
                        }
                    }
                }
            }
            if ("interaction.completed".equals(eventType) || json.optBoolean("done", false)) {
                session.networkCompleted = true;
                synchronized (session.lock) {
                    session.lock.notifyAll();
                }
                return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private void onStreamFirstAudioOnMain(PcmStreamSession session) {
        if (session.cancelled || activeStreamSession != session) {
            return;
        }
        if (session.paused) {
            return;
        }
        currentState = "playing";
        lastPlaybackErrorMessage = "";
        acquireWakeLocks();
        updateMediaSessionMetadataAndState();
        updateNotification();
        publishSnapshotOnMain();
        emitLiveProgress(session.getCurrentPositionMs(), session.getDurationMs(), session.networkCompleted);
        mainHandler.removeCallbacks(progressRunnable);
        mainHandler.post(progressRunnable);
    }

    private void startStreamAudioTrackPlayer(PcmStreamSession session) {
        streamPlayExecutor.execute(() -> {
            AudioTrack track = null;
            try {
                session.firstAudioOrErrorLatch.await(95, TimeUnit.SECONDS);
                if (session.cancelled || !session.firstAudioReceived || activeStreamSession != session) {
                    return;
                }
                int minBuf = AudioTrack.getMinBufferSize(
                    STREAM_SAMPLE_RATE,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
                );
                int bufferBytes = Math.max(minBuf * 2, 16 * 1024);
                track = new AudioTrack.Builder()
                    .setAudioAttributes(
                        new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    .setAudioFormat(
                        new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(STREAM_SAMPLE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build()
                    )
                    .setBufferSizeInBytes(bufferBytes)
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build();
                session.activeAudioTrack = track;
                session.volume = session.hasAmbientDuckFocus ? 0.35f : resolveSpeechPlaybackVolume();
                track.setVolume(session.volume);
                if (!session.paused) {
                    track.play();
                }

                long readCursor = 0L;
                int blockIndex = 0;
                long blockBaseOffset = 0L;
                long effectivePreGapMs = 0L;
                if (session.initialSeekMs <= 0 && session.preGapMs > 0) {
                    if (!session.afterPlaybackId.isEmpty()) {
                        effectivePreGapMs = session.preGapMs;
                    } else {
                        long waitedMs = Math.max(0L, android.os.SystemClock.elapsedRealtime() - session.createdAtMs);
                        effectivePreGapMs = Math.max(0L, (long) session.preGapMs - waitedMs);
                    }
                }
                long preGapBytesRemaining = (effectivePreGapMs * 48L) & ~1L;
                long headOriginAfterFlush = 0L;
                long framesWrittenSinceFlush = 0L;
                final byte[] silenceScratch = new byte[2048];
                final byte[] leveledScratch = new byte[4096];

                while (!session.cancelled && activeStreamSession == session) {
                    byte[] nextSlice = null;
                    int sliceStart = 0;
                    int sliceLen = 0;
                    boolean donePlayback = false;
                    String midStreamError = null;

                    synchronized (session.lock) {
                        if (session.pendingSeekBytes >= 0) {
                            preGapBytesRemaining = 0L;
                            if (session.preGapActive) {
                                session.preGapActive = false;
                                mainHandler.post(this::syncAmbientPhaseOnMain);
                            }
                            long targetBytes = session.pendingSeekBytes & ~1L;
                            if (targetBytes > session.totalReceivedBytes && !session.networkCompleted) {
                                readCursor = session.totalReceivedBytes;
                                session.playedCursorBytes = readCursor;
                                blockIndex = session.blocks.size();
                                blockBaseOffset = session.totalReceivedBytes;
                                session.lock.wait(120L);
                                continue;
                            }
                            long clamped = Math.max(0L, Math.min(targetBytes, session.totalReceivedBytes)) & ~1L;
                            session.pendingSeekBytes = -1L;
                            readCursor = clamped;
                            session.playedCursorBytes = clamped;
                            speechPcmLeveler.reset();
                            blockIndex = 0;
                            blockBaseOffset = 0L;
                            while (blockIndex < session.blocks.size()) {
                                int len = session.blocks.get(blockIndex).length;
                                if (blockBaseOffset + len > readCursor) break;
                                blockBaseOffset += len;
                                blockIndex += 1;
                            }
                            try {
                                track.pause();
                                track.flush();
                                headOriginAfterFlush = ((long) track.getPlaybackHeadPosition()) & 0xFFFFFFFFL;
                                framesWrittenSinceFlush = 0L;
                                if (!session.paused) {
                                    track.play();
                                }
                            } catch (Exception ignored) {
                            }
                            continue;
                        }
                        if (session.paused) {
                            try {
                                if (track.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) {
                                    track.pause();
                                }
                            } catch (Exception ignored) {
                            }
                            session.lock.wait(300L);
                            continue;
                        }
                        try {
                            if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                                track.play();
                            }
                        } catch (Exception ignored) {
                        }
                        if (preGapBytesRemaining > 0L) {
                            if (!session.preGapActive) {
                                session.preGapActive = true;
                                mainHandler.post(this::syncAmbientPhaseOnMain);
                            }
                            nextSlice = silenceScratch;
                            sliceStart = 0;
                            sliceLen = (int) Math.min((long) silenceScratch.length, preGapBytesRemaining);
                        } else {
                            if (session.preGapActive) {
                                session.preGapActive = false;
                                mainHandler.post(this::syncAmbientPhaseOnMain);
                            }
                            if (readCursor < session.totalReceivedBytes && blockIndex < session.blocks.size()) {
                                byte[] currentBlock = session.blocks.get(blockIndex);
                                int offsetInBlock = (int) (readCursor - blockBaseOffset);
                                if (offsetInBlock >= currentBlock.length) {
                                    blockBaseOffset += currentBlock.length;
                                    blockIndex += 1;
                                    continue;
                                }
                                nextSlice = currentBlock;
                                sliceStart = offsetInBlock;
                                sliceLen = Math.min(4096, currentBlock.length - offsetInBlock);
                            } else if (session.networkCompleted) {
                                donePlayback = true;
                            } else if (!session.errorMessage.isEmpty()) {
                                midStreamError = session.errorMessage;
                            } else {
                                session.lock.wait(250L);
                            }
                        }
                    }

                    if (donePlayback) {
                        if (!session.cancelled && activeStreamSession == session) {
                            int lastPcmSample = 0;
                            synchronized (session.lock) {
                                if (!session.blocks.isEmpty()) {
                                    byte[] lastBlk = session.blocks.get(session.blocks.size() - 1);
                                    if (lastBlk.length >= 2) {
                                        int lo = lastBlk[lastBlk.length - 2] & 0xFF;
                                        int hi = lastBlk[lastBlk.length - 1];
                                        lastPcmSample = (short) ((hi << 8) | lo);
                                    }
                                }
                            }
                            if (lastPcmSample != 0) {
                                final int declickSamples = 96; // 4ms @ 24kHz
                                byte[] declickTail = new byte[declickSamples * 2];
                                for (int sIdx = 0; sIdx < declickSamples; sIdx += 1) {
                                    double gain = Math.max(0.0, 1.0 - (double) (sIdx + 1) / (double) declickSamples);
                                    short val = (short) Math.round(lastPcmSample * gain);
                                    declickTail[sIdx * 2] = (byte) (val & 0xFF);
                                    declickTail[sIdx * 2 + 1] = (byte) ((val >> 8) & 0xFF);
                                }
                                try {
                                    int writtenDeclick = track.write(declickTail, 0, declickTail.length);
                                    if (writtenDeclick > 0) {
                                        framesWrittenSinceFlush += (writtenDeclick / 2);
                                    }
                                } catch (Exception ignored) {
                                }
                            }
                            int padRemainingBytes = 5760; // 120ms zero-PCM @ 24kHz mono 16-bit
                            while (padRemainingBytes > 0 && !session.cancelled && activeStreamSession == session) {
                                int slicePad = Math.min(silenceScratch.length, padRemainingBytes);
                                try {
                                    int writtenPad = track.write(silenceScratch, 0, slicePad);
                                    if (writtenPad <= 0) break;
                                    framesWrittenSinceFlush += (writtenPad / 2);
                                    padRemainingBytes -= writtenPad;
                                } catch (Exception ignored) {
                                    break;
                                }
                            }
                        }
                        try {
                            track.stop();
                        } catch (Exception ignored) {
                        }
                        boolean resumedBySeek = false;
                        long maxDrainActiveMs = Math.max(600L, ((long) bufferBytes / 48L) + 450L);
                        long activeDrainElapsedMs = 0L;
                        long lastDrainTickMs = android.os.SystemClock.elapsedRealtime();
                        while (!session.cancelled && activeStreamSession == session) {
                            if (session.pendingSeekBytes >= 0L) {
                                resumedBySeek = true;
                                break;
                            }
                            long nowTickMs = android.os.SystemClock.elapsedRealtime();
                            long deltaMs = Math.max(0L, nowTickMs - lastDrainTickMs);
                            lastDrainTickMs = nowTickMs;

                            if (session.paused) {
                                try {
                                    if (track.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) {
                                        track.pause();
                                    }
                                } catch (Exception ignored) {
                                }
                                synchronized (session.lock) {
                                    session.lock.wait(150L);
                                }
                                continue;
                            }
                            try {
                                int st = track.getPlayState();
                                if (st != AudioTrack.PLAYSTATE_STOPPED && st != AudioTrack.PLAYSTATE_PLAYING) {
                                    track.play();
                                    track.stop();
                                }
                            } catch (Exception ignored) {
                            }

                            long currentHead = ((long) track.getPlaybackHeadPosition()) & 0xFFFFFFFFL;
                            long playedFramesSinceFlush = currentHead >= headOriginAfterFlush
                                ? (currentHead - headOriginAfterFlush)
                                : currentHead;
                            if (playedFramesSinceFlush >= framesWrittenSinceFlush) {
                                break;
                            }
                            activeDrainElapsedMs += deltaMs;
                            if (activeDrainElapsedMs >= maxDrainActiveMs) {
                                break;
                            }
                            Thread.sleep(15L);
                        }
                        if (resumedBySeek) {
                            continue;
                        }
                        if (!session.cancelled && activeStreamSession == session) {
                            mainHandler.post(() -> handleStreamPlaybackCompletedOnMain(session));
                        }
                        break;
                    }
                    if (midStreamError != null) {
                        final String errMsg = midStreamError;
                        mainHandler.post(() -> handleStreamPlaybackErrorOnMain(session, errMsg));
                        break;
                    }
                    if (nextSlice != null && sliceLen > 0) {
                        final byte[] writeBuffer;
                        final int writeOffset;
                        if (nextSlice == silenceScratch) {
                            writeBuffer = silenceScratch;
                            writeOffset = 0;
                        } else {
                            speechPcmLeveler.processPcm16LeInto(nextSlice, sliceStart, leveledScratch, sliceLen);
                            writeBuffer = leveledScratch;
                            writeOffset = 0;
                        }
                        int written = track.write(writeBuffer, writeOffset, sliceLen);
                        if (written > 0) {
                            framesWrittenSinceFlush += (written / 2);
                            if (nextSlice == silenceScratch) {
                                preGapBytesRemaining = Math.max(0L, preGapBytesRemaining - written);
                            } else {
                                readCursor += written;
                                session.playedCursorBytes = readCursor;
                            }
                        } else if (written < 0) {
                            mainHandler.post(() -> handleStreamPlaybackErrorOnMain(session, "Lỗi ghi AudioTrack (" + written + ")."));
                            break;
                        }
                    }
                }
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            } catch (Exception error) {
                if (!session.cancelled && activeStreamSession == session) {
                    String errMsg = error.getMessage() != null ? error.getMessage() : "Không thể phát luồng âm thanh nền.";
                    mainHandler.post(() -> handleStreamPlaybackErrorOnMain(session, errMsg));
                }
            } finally {
                session.activeAudioTrack = null;
                if (track != null) {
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
                if (activeStreamSession != session && queuedStreamSession != session) {
                    session.cancelAndRelease(streamNetExecutor);
                }
            }
        });
    }

    private void handleStreamPlaybackCompletedOnMain(PcmStreamSession finishedSession) {
        if (finishedSession.cancelled || activeStreamSession != finishedSession) {
            return;
        }
        mainHandler.removeCallbacks(progressRunnable);
        String finishedId = finishedSession.playbackId;
        activeStreamSession = null;
        finishedSession.cancelAndRelease(streamNetExecutor);

        PcmStreamSession nextStream = queuedStreamSession;
        if (
            nextStream != null &&
            !nextStream.cancelled &&
            (nextStream.afterPlaybackId.isEmpty() || nextStream.afterPlaybackId.equals(finishedId))
        ) {
            queuedStreamSession = null;
            if (!nextStream.title.isEmpty()) currentTitle = nextStream.title;
            if (!nextStream.subtitle.isEmpty()) currentSubtitle = nextStream.subtitle;
            currentPlaybackId = nextStream.playbackId;
            lastDurationMs = nextStream.getDurationMs();
            lastKnownQueuePosMs = 0L;
            lastEndedPlaybackId = "";
            mainHandler.removeCallbacks(waitingNextChunkWatchdog);
            currentState = nextStream.firstAudioReceived ? "playing" : "loading";
            nextStream.preGapActive = nextStream.initialSeekMs <= 0 && nextStream.preGapMs > 0;
            nextStream.volume = resolveSpeechPlaybackVolume();
            activeStreamSession = nextStream;
            acquireWakeLocks();
            ensureForeground();
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
            startStreamAudioTrackPlayer(nextStream);
            if ("playing".equals(currentState)) {
                mainHandler.post(progressRunnable);
            }
            Listener activeListener = listener;
            if (activeListener != null && !finishedId.isEmpty()) {
                activeListener.onPlaybackEnded(finishedId);
                activeListener.onQueuedAudioStarted(nextStream.playbackId, finishedId, nextStream.subtitle);
            }
            return;
        }

        handlePlaybackCompletedOnMain(finishedId);
    }

    private void handleStreamPlaybackErrorOnMain(PcmStreamSession failedSession, String errMessage) {
        if (failedSession.cancelled || activeStreamSession != failedSession) {
            return;
        }
        mainHandler.removeCallbacks(progressRunnable);
        String failedId = failedSession.playbackId;
        activeStreamSession = null;
        failedSession.cancelAndRelease(streamNetExecutor);
        lastPlaybackErrorMessage = errMessage != null ? errMessage : "Lỗi luồng phát âm thanh.";
        currentState = "loading";
        lastEndedPlaybackId = failedId != null ? failedId : "";
        acquireWakeLocks();
        mainHandler.removeCallbacks(waitingNextChunkWatchdog);
        mainHandler.postDelayed(waitingNextChunkWatchdog, WAITING_NEXT_CHUNK_TIMEOUT_MS);
        updateMediaSessionMetadataAndState();
        updateNotification();
        publishSnapshotOnMain();
        Listener activeListener = listener;
        if (activeListener != null && !failedId.isEmpty()) {
            activeListener.onPlaybackError(failedId, lastPlaybackErrorMessage);
        }
    }

    private static String readBoundedStream(@Nullable InputStream stream, int maxBytes) {
        if (stream == null) return "";
        try (InputStream in = stream) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int total = 0;
            int read;
            while (total < maxBytes && (read = in.read(chunk, 0, Math.min(chunk.length, maxBytes - total))) != -1) {
                buffer.write(chunk, 0, read);
                total += read;
            }
            return buffer.toString(StandardCharsets.UTF_8.name());
        } catch (Exception ignored) {
            return "";
        }
    }

    public void playFile(String playbackId, String filePath, String title, String subtitle) {
        playFile(playbackId, filePath, title, subtitle, 0);
    }

    public void playFile(String playbackId, String filePath, String title, String subtitle, int startTimeMs) {
        mainHandler.post(() -> {
            if (
                playbackId != null &&
                !playbackId.isEmpty() &&
                playbackId.equals(currentPlaybackId) &&
                ("playing".equals(currentState) || "loading".equals(currentState)) &&
                (mediaPlayer != null || activeStreamSession != null)
            ) {
                if (title != null && !title.trim().isEmpty()) {
                    currentTitle = title.trim();
                }
                if (subtitle != null && !subtitle.trim().isEmpty()) {
                    currentSubtitle = subtitle.trim();
                }
                deleteTempAudioFileIfOwned(filePath);
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
                return;
            }
            clearOfflineQueueState();
            clearSingleQueuedFile();
            clearStreamSessions();
            playFileInternal(playbackId, filePath, title, subtitle, startTimeMs, 0L);
        });
    }

    public void queueNextFile(
        String playbackId,
        String afterPlaybackId,
        String filePath,
        String title,
        String subtitle
    ) {
        mainHandler.post(() -> queueNextFileOnMain(playbackId, afterPlaybackId, filePath, title, subtitle));
    }

    public boolean queueNextFileSync(
        String playbackId,
        String afterPlaybackId,
        String filePath,
        String title,
        String subtitle
    ) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return queueNextFileOnMain(playbackId, afterPlaybackId, filePath, title, subtitle);
        }
        final AtomicReference<Boolean> resultRef = new AtomicReference<>(false);
        final CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try {
                resultRef.set(queueNextFileOnMain(playbackId, afterPlaybackId, filePath, title, subtitle));
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(450, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        return Boolean.TRUE.equals(resultRef.get());
    }

    private boolean queueNextFileOnMain(
        String playbackId,
        String afterPlaybackId,
        String filePath,
        String title,
        String subtitle
    ) {
        if (
            !isOfflineQueueActive() &&
            playbackId != null &&
            !playbackId.isEmpty() &&
            afterPlaybackId != null &&
            afterPlaybackId.equals(currentPlaybackId) &&
            ("playing".equals(currentState) || "paused".equals(currentState) || "loading".equals(currentState))
        ) {
            if (!singleQueuedFilePath.isEmpty() && !singleQueuedFilePath.equals(filePath)) {
                deleteTempAudioFileIfOwned(singleQueuedFilePath);
            }
            singleQueuedPlaybackId = playbackId;
            singleQueuedAfterPlaybackId = afterPlaybackId;
            singleQueuedFilePath = filePath != null ? filePath : "";
            singleQueuedTitle = title != null && !title.trim().isEmpty() ? title.trim() : currentTitle;
            singleQueuedSubtitle = subtitle != null && !subtitle.trim().isEmpty() ? subtitle.trim() : currentSubtitle;
            return true;
        }
        deleteTempAudioFileIfOwned(filePath);
        return false;
    }

    public void startOfflineQueue(
        String sessionId,
        String folderUri,
        String bookDir,
        String title,
        int startChunkIndex,
        int startTimeMs,
        List<OfflineQueueItem> items,
        String initialPlaybackId
    ) {
        mainHandler.post(() -> {
            final long epoch = queueEpoch.incrementAndGet();
            cancelPendingOfflineGap();
            clearSingleQueuedFile();
            clearStagedQueueFile();
            releasePlayerAndTempFile();

            queueSessionId = sessionId != null ? sessionId : UUID.randomUUID().toString();
            queueFolderUri = folderUri != null ? folderUri : "";
            queueBookDir = bookDir != null ? bookDir : "";
            queueItems.clear();
            if (items != null) {
                queueItems.addAll(items);
            }
            queueFinishedFlag = false;
            stoppedByUserFlag = false;
            pausedByTransientAudioFocus = false;
            lastEndedPlaybackId = "";
            mainHandler.removeCallbacks(waitingNextChunkWatchdog);

            if (title != null && !title.trim().isEmpty()) {
                currentTitle = title.trim();
            }

            if (queueItems.isEmpty() || startChunkIndex < 0 || startChunkIndex >= queueItems.size()) {
                String endedSessionId = queueSessionId;
                clearOfflineQueueState();
                currentState = "idle";
                queueFinishedFlag = true;
                releaseWakeLocks();
                abandonAudioFocus();
                updateMediaSessionMetadataAndState();
                publishSnapshotOnMain();
                Listener activeListener = listener;
                if (activeListener != null) {
                    activeListener.onQueueFinished(endedSessionId, Math.max(0, startChunkIndex - 1));
                }
                return;
            }

            queueCurrentIndex = startChunkIndex;
            lastKnownQueuePosMs = Math.max(0L, startTimeMs);
            currentPlaybackId = initialPlaybackId != null && !initialPlaybackId.isEmpty()
                ? initialPlaybackId
                : UUID.randomUUID().toString();
            currentState = "loading";
            ensureForeground();
            acquireWakeLocks();
            persistOfflineQueuePosition(false);

            loadAndPlayQueueIndex(startChunkIndex, startTimeMs, epoch, currentPlaybackId, false);
        });
    }

    public void updateOfflineQueueItems(String sessionId, List<OfflineQueueItem> items) {
        mainHandler.post(() -> {
            if (sessionId == null || !sessionId.equals(queueSessionId) || items == null) {
                return;
            }
            queueItems.clear();
            queueItems.addAll(items);
            if ("playing".equals(currentState) && queueCurrentIndex >= 0) {
                prestageNextOfflineChunk(queueCurrentIndex + 1, queueEpoch.get());
            }
        });
    }

    public void skipOfflineQueueTo(
        String sessionId,
        int targetIndex,
        int startTimeMs,
        String requestedPlaybackId
    ) {
        mainHandler.post(() -> {
            if (sessionId == null || !sessionId.equals(queueSessionId)) {
                return;
            }
            final long epoch = queueEpoch.incrementAndGet();
            cancelPendingOfflineGap();
            releasePlayerAndTempFile();
            if (targetIndex < 0 || targetIndex >= queueItems.size()) {
                clearOfflineQueueState();
                currentState = "idle";
                queueFinishedFlag = targetIndex >= queueItems.size();
                releaseWakeLocks();
                abandonAudioFocus();
                updateMediaSessionMetadataAndState();
                publishSnapshotOnMain();
                Listener activeListener = listener;
                if (activeListener != null && queueFinishedFlag) {
                    activeListener.onQueueFinished(sessionId, Math.max(0, queueItems.size() - 1));
                }
                return;
            }
            queueCurrentIndex = targetIndex;
            lastKnownQueuePosMs = Math.max(0L, startTimeMs);
            queueFinishedFlag = false;
            stoppedByUserFlag = false;
            pausedByTransientAudioFocus = false;
            String nextPlaybackId = requestedPlaybackId != null && !requestedPlaybackId.isEmpty()
                ? requestedPlaybackId
                : UUID.randomUUID().toString();
            currentPlaybackId = nextPlaybackId;
            currentState = "loading";
            ensureForeground();
            acquireWakeLocks();
            persistOfflineQueuePosition(false);
            loadAndPlayQueueIndex(targetIndex, startTimeMs, epoch, nextPlaybackId, true);
        });
    }

    private boolean isOfflineQueueActive() {
        return !queueSessionId.isEmpty() && !queueItems.isEmpty();
    }

    private void loadAndPlayQueueIndex(
        int targetIndex,
        int startTimeMs,
        long epoch,
        String playbackId,
        boolean emitQueueChunkStarted
    ) {
        if (queueEpoch.get() != epoch || targetIndex < 0 || targetIndex >= queueItems.size()) {
            return;
        }
        OfflineQueueItem item = queueItems.get(targetIndex);
        String resolvedSubtitle = !item.subtitle.isEmpty()
            ? item.subtitle
            : "Đoạn " + (item.index + 1) + "/" + queueItems.size();

        currentSubtitle = resolvedSubtitle;
        lastDurationMs = item.durationMs;
        currentPlaybackId = playbackId;

        if (item.filePath.isEmpty()) {
            currentState = "loading";
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
            Listener activeListener = listener;
            if (activeListener != null) {
                activeListener.onQueueNeedChunk(
                    queueSessionId,
                    playbackId,
                    item.index,
                    resolvedSubtitle,
                    "pending-chunk"
                );
            }
            return;
        }

        // Fast path: check pre-staged file prepared while previous chunk was playing
        if (
            stagedQueueIndex == targetIndex &&
            !stagedQueueFilePath.isEmpty() &&
            new File(stagedQueueFilePath).exists()
        ) {
            String readyPath = stagedQueueFilePath;
            stagedQueueIndex = -1;
            stagedQueueFilePath = "";
            stagingTargetIndex = -1;
            startQueueItemPlayback(
                item,
                readyPath,
                playbackId,
                startTimeMs,
                epoch,
                emitQueueChunkStarted
            );
            return;
        }

        currentState = "loading";
        updateMediaSessionMetadataAndState();
        updateNotification();
        publishSnapshotOnMain();

        final String reqSessionId = queueSessionId;
        final String reqFolderUri = queueFolderUri;
        final String reqBookDir = queueBookDir;
        ioExecutor.execute(() -> {
            try {
                if (queueEpoch.get() != epoch) return;
                Uri fileUri = resolveSafAudioFileUri(reqFolderUri, reqBookDir, item.filePath);
                if (fileUri == null) {
                    mainHandler.post(() -> {
                        if (queueEpoch.get() != epoch || !reqSessionId.equals(queueSessionId)) return;
                        currentState = "loading";
                        updateMediaSessionMetadataAndState();
                        updateNotification();
                        publishSnapshotOnMain();
                        Listener activeListener = listener;
                        if (activeListener != null) {
                            activeListener.onQueueNeedChunk(
                                reqSessionId,
                                playbackId,
                                item.index,
                                resolvedSubtitle,
                                "saf-file-missing"
                            );
                        }
                    });
                    return;
                }
                if (queueEpoch.get() != epoch) {
                    return;
                }
                final Uri finalFileUri = fileUri;
                mainHandler.post(() -> {
                    if (queueEpoch.get() != epoch || !reqSessionId.equals(queueSessionId)) {
                        return;
                    }
                    startQueueItemPlayback(
                        item,
                        finalFileUri,
                        playbackId,
                        startTimeMs,
                        epoch,
                        emitQueueChunkStarted
                    );
                });
            } catch (Exception error) {
                Log.w(TAG, "Failed to load offline SAF chunk " + item.filePath, error);
                mainHandler.post(() -> {
                    if (queueEpoch.get() != epoch || !reqSessionId.equals(queueSessionId)) return;
                    currentState = "loading";
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    publishSnapshotOnMain();
                    Listener activeListener = listener;
                    if (activeListener != null) {
                        activeListener.onQueueNeedChunk(
                            reqSessionId,
                            playbackId,
                            item.index,
                            resolvedSubtitle,
                            error.getMessage() != null ? error.getMessage() : "saf-read-error"
                        );
                    }
                });
            }
        });
    }

    private void startQueueItemPlayback(
        OfflineQueueItem item,
        String tempFilePath,
        String playbackId,
        int startTimeMs,
        long epoch,
        boolean emitQueueChunkStarted
    ) {
        if (queueEpoch.get() != epoch) {
            deleteTempAudioFileIfOwned(tempFilePath);
            return;
        }
        String resolvedSubtitle = !item.subtitle.isEmpty()
            ? item.subtitle
            : "Đoạn " + (item.index + 1) + "/" + queueItems.size();
        playFileInternal(playbackId, tempFilePath, currentTitle, resolvedSubtitle, startTimeMs, item.durationMs);
        onQueueItemPlaybackRequested(item, playbackId, resolvedSubtitle, epoch, emitQueueChunkStarted);
    }

    private void startQueueItemPlayback(
        OfflineQueueItem item,
        Uri fileUri,
        String playbackId,
        int startTimeMs,
        long epoch,
        boolean emitQueueChunkStarted
    ) {
        if (queueEpoch.get() != epoch) return;
        String resolvedSubtitle = !item.subtitle.isEmpty()
            ? item.subtitle
            : "Đoạn " + (item.index + 1) + "/" + queueItems.size();
        playContentUriInternal(playbackId, fileUri, currentTitle, resolvedSubtitle, startTimeMs, item.durationMs);
        onQueueItemPlaybackRequested(item, playbackId, resolvedSubtitle, epoch, emitQueueChunkStarted);
    }

    private void onQueueItemPlaybackRequested(
        OfflineQueueItem item,
        String playbackId,
        String resolvedSubtitle,
        long epoch,
        boolean emitQueueChunkStarted
    ) {
        if (emitQueueChunkStarted) {
            Listener activeListener = listener;
            if (activeListener != null) {
                activeListener.onQueueChunkStarted(
                    queueSessionId,
                    playbackId,
                    item.index,
                    resolvedSubtitle,
                    item.durationMs / 1000.0
                );
            }
        }
        prestageNextOfflineChunk(queueCurrentIndex + 1, epoch);
    }

    private void prestageNextOfflineChunk(int nextIndex, long epoch) {
        if (queueEpoch.get() != epoch || nextIndex < 0 || nextIndex >= queueItems.size()) {
            return;
        }
        OfflineQueueItem nextItem = queueItems.get(nextIndex);
        if (nextItem.filePath.isEmpty()) {
            return;
        }
        if (
            stagedQueueIndex == nextIndex &&
            !stagedQueueFilePath.isEmpty() &&
            new File(stagedQueueFilePath).exists()
        ) {
            return;
        }
        if (stagingTargetIndex == nextIndex) {
            return;
        }
        clearStagedQueueFile();
        stagingTargetIndex = nextIndex;
        final String reqFolderUri = queueFolderUri;
        final String reqBookDir = queueBookDir;
        ioExecutor.execute(() -> {
            File tempFile = null;
            try {
                if (queueEpoch.get() != epoch) return;
                Uri fileUri = resolveSafAudioFileUri(reqFolderUri, reqBookDir, nextItem.filePath);
                if (fileUri == null) return;
                tempFile = copyUriToCacheTempFile(fileUri, nextItem.filePath);
                if (queueEpoch.get() != epoch) {
                    deleteFileQuietly(tempFile);
                    return;
                }
                final File finalTempFile = tempFile;
                mainHandler.post(() -> {
                    if (
                        queueEpoch.get() != epoch ||
                        (nextIndex != queueCurrentIndex && nextIndex != queueCurrentIndex + 1) ||
                        !isOfflineQueueActive()
                    ) {
                        deleteFileQuietly(finalTempFile);
                        if (stagingTargetIndex == nextIndex) {
                            stagingTargetIndex = -1;
                        }
                        return;
                    }
                    clearStagedQueueFile();
                    stagedQueueIndex = nextIndex;
                    stagedQueueFilePath = finalTempFile.getAbsolutePath();
                    stagingTargetIndex = -1;
                });
            } catch (Exception ignored) {
                deleteFileQuietly(tempFile);
                mainHandler.post(() -> {
                    if (stagingTargetIndex == nextIndex) {
                        stagingTargetIndex = -1;
                    }
                });
            }
        });
    }

    private void playFileInternal(
        String playbackId,
        String filePath,
        String title,
        String subtitle,
        int startTimeMs,
        long knownDurationMs
    ) {
        playMediaSource(playbackId, filePath, null, title, subtitle, startTimeMs, knownDurationMs);
    }

    private void playContentUriInternal(
        String playbackId,
        Uri fileUri,
        String title,
        String subtitle,
        int startTimeMs,
        long knownDurationMs
    ) {
        playMediaSource(playbackId, null, fileUri, title, subtitle, startTimeMs, knownDurationMs);
    }

    private void playMediaSource(
        String playbackId,
        String filePath,
        Uri fileUri,
        String title,
        String subtitle,
        int startTimeMs,
        long knownDurationMs
    ) {
        if (title != null && !title.trim().isEmpty()) {
            currentTitle = title.trim();
        }
        if (subtitle != null && !subtitle.trim().isEmpty()) {
            currentSubtitle = subtitle.trim();
        }
        pausedByTransientAudioFocus = false;
        stoppedByUserFlag = false;
        queueFinishedFlag = false;
        lastPlaybackErrorMessage = "";
        lastEndedPlaybackId = "";
        mainHandler.removeCallbacks(waitingNextChunkWatchdog);
        currentState = "loading";
        ensureForeground();
        acquireWakeLocks();

        releasePlayerAndTempFile();
        mediaPlayerPrepared = false;
        pauseRequestedBeforePrepared = false;
        pendingPrepareStartTimeMs = Math.max(0, startTimeMs);
        currentPlaybackId = playbackId != null ? playbackId : "";
        currentFilePath = fileUri == null && filePath != null ? filePath : "";
        lastDurationMs = Math.max(0L, knownDurationMs);
        publishSnapshotOnMain();

        try {
            requestAudioFocus();
            MediaPlayer player = new MediaPlayer();
            player.setAudioAttributes(
                new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            );
            float initialVol = resolveSpeechPlaybackVolume();
            player.setVolume(initialVol, initialVol);
            attachSpeechDynamicsProcessor(player);
            player.setWakeMode(getApplicationContext(), PowerManager.PARTIAL_WAKE_LOCK);
            if (fileUri != null) {
                player.setDataSource(getApplicationContext(), fileUri);
            } else {
                player.setDataSource(currentFilePath);
            }
            player.setOnPreparedListener(prepared -> {
                if (mediaPlayer != prepared) {
                    try {
                        prepared.release();
                    } catch (Exception ignored) {
                    }
                    return;
                }
                mediaPlayerPrepared = true;
                int durationMs = Math.max(0, prepared.getDuration());
                if (durationMs > 0) {
                    lastDurationMs = durationMs;
                }
                int targetStartMs = Math.max(0, pendingPrepareStartTimeMs);
                pendingPrepareStartTimeMs = 0;
                if (targetStartMs > 0 && (durationMs <= 0 || targetStartMs < durationMs - 250)) {
                    try {
                        prepared.seekTo(targetStartMs);
                    } catch (Exception ignored) {
                    }
                }
                lastKnownQueuePosMs = targetStartMs;
                lastPlaybackErrorMessage = "";
                if (pauseRequestedBeforePrepared) {
                    pauseRequestedBeforePrepared = false;
                    currentState = "paused";
                    persistOfflineQueuePosition(false);
                    releaseWakeLocks();
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    publishSnapshotOnMain();
                    emitLiveProgress(targetStartMs, lastDurationMs);
                    return;
                }
                currentState = "playing";
                acquireWakeLocks();
                prepared.start();
                persistOfflineQueuePosition(false);
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
                emitLiveProgress(targetStartMs, lastDurationMs);
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.post(progressRunnable);
            });
            player.setOnCompletionListener(completed -> {
                if (mediaPlayer != completed) return;
                mainHandler.removeCallbacks(progressRunnable);
                acquireWakeLocks();
                String finishedId = currentPlaybackId;
                releasePlayerAndTempFile();
                mainHandler.post(() -> handlePlaybackCompletedOnMain(finishedId));
            });
            player.setOnErrorListener((mp, what, extra) -> {
                if (mediaPlayer != mp) return true;
                mainHandler.removeCallbacks(progressRunnable);
                String failedId = currentPlaybackId;
                releasePlayerAndTempFile();
                if (isOfflineQueueActive() && queueCurrentIndex >= 0 && queueCurrentIndex < queueItems.size()) {
                    currentState = "loading";
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    publishSnapshotOnMain();
                    Listener activeListener = listener;
                    if (activeListener != null) {
                        activeListener.onQueueNeedChunk(
                            queueSessionId,
                            failedId,
                            queueCurrentIndex,
                            currentSubtitle,
                            "media-player-error-" + what + "-" + extra
                        );
                    }
                    return true;
                }
                String errMessage = "Lỗi phát âm thanh nền (" + what + "/" + extra + ").";
                lastPlaybackErrorMessage = errMessage;
                currentState = "idle";
                releaseWakeLocks();
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
                Listener activeListener = listener;
                if (activeListener != null && !failedId.isEmpty()) {
                    activeListener.onPlaybackError(failedId, errMessage);
                }
                return true;
            });
            mediaPlayer = player;
            player.prepareAsync();
        } catch (Exception error) {
            Log.e(TAG, "Failed to start native reader playback", error);
            String failedId = currentPlaybackId;
            releasePlayerAndTempFile();
            if (isOfflineQueueActive() && queueCurrentIndex >= 0 && queueCurrentIndex < queueItems.size()) {
                currentState = "loading";
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
                Listener activeListener = listener;
                if (activeListener != null) {
                    activeListener.onQueueNeedChunk(
                        queueSessionId,
                        failedId,
                        queueCurrentIndex,
                        currentSubtitle,
                        error.getMessage() != null ? error.getMessage() : "media-prepare-error"
                    );
                }
                return;
            }
            String errMessage = error.getMessage() != null ? error.getMessage() : "Không thể phát âm thanh.";
            lastPlaybackErrorMessage = errMessage;
            currentState = "idle";
            releaseWakeLocks();
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
            Listener activeListener = listener;
            if (activeListener != null && !failedId.isEmpty()) {
                activeListener.onPlaybackError(failedId, errMessage);
            }
        }
    }

    private void handlePlaybackCompletedOnMain(String finishedId) {
        if (isOfflineQueueActive()) {
            OfflineQueueItem finishedItem = (queueCurrentIndex >= 0 && queueCurrentIndex < queueItems.size())
                ? queueItems.get(queueCurrentIndex)
                : null;
            int nextIndex = queueCurrentIndex + 1;
            if (nextIndex >= 0 && nextIndex < queueItems.size()) {
                long pauseMs = finishedItem != null
                    ? Math.max(0L, Math.min(10000L, finishedItem.pauseAfterMs))
                    : 500L;
                if (isAmbientBedEnabled() && pauseMs > 0L) {
                    if (pauseMs < 400L) {
                        pauseMs = 900L;
                    } else if (pauseMs < 800L) {
                        pauseMs = 3000L;
                    }
                }
                queueCurrentIndex = nextIndex;
                lastKnownQueuePosMs = 0L;
                persistOfflineQueuePosition(false);
                final long expectedEpoch = queueEpoch.get();
                final String nextPlaybackId = UUID.randomUUID().toString();
                acquireWakeLocks();
                if (pauseMs <= 0L) {
                    loadAndPlayQueueIndex(nextIndex, 0, expectedEpoch, nextPlaybackId, true);
                    return;
                }
                cancelPendingOfflineGap();
                offlineGapWaiting = true;
                syncAmbientPhaseOnMain();
                currentPlaybackId = nextPlaybackId;
                prestageNextOfflineChunk(nextIndex, expectedEpoch);
                pendingOfflineGapRunnable = () -> {
                    offlineGapWaiting = false;
                    syncAmbientPhaseOnMain();
                    pendingOfflineGapRunnable = null;
                    if (
                        queueEpoch.get() != expectedEpoch ||
                        !isOfflineQueueActive() ||
                        "paused".equals(currentState)
                    ) {
                        return;
                    }
                    loadAndPlayQueueIndex(nextIndex, 0, expectedEpoch, nextPlaybackId, true);
                };
                mainHandler.postDelayed(pendingOfflineGapRunnable, pauseMs);
                return;
            }
            String endedSessionId = queueSessionId;
            String finishedFolderUri = queueFolderUri;
            String finishedBookDir = queueBookDir;
            int lastIndex = Math.max(0, queueItems.size() - 1);
            saveOfflinePositionToPrefs(
                getApplicationContext(),
                finishedFolderUri,
                finishedBookDir,
                lastIndex,
                0.0,
                0.0,
                true,
                System.currentTimeMillis(),
                true
            );
            clearOfflineQueueState();
            currentState = "idle";
            currentPlaybackId = "";
            queueFinishedFlag = true;
            stoppedByUserFlag = false;
            abandonAudioFocus();
            releaseWakeLocks();
            updateMediaSessionMetadataAndState();
            publishSnapshotOnMain();
            Listener activeListener = listener;
            if (activeListener != null) {
                activeListener.onQueueFinished(endedSessionId, lastIndex);
            }
            stopForegroundAndSelf();
            return;
        }

        if (
            !singleQueuedFilePath.isEmpty() &&
            !singleQueuedPlaybackId.isEmpty() &&
            (singleQueuedAfterPlaybackId.isEmpty() || singleQueuedAfterPlaybackId.equals(finishedId)) &&
            new File(singleQueuedFilePath).exists()
        ) {
            String nextId = singleQueuedPlaybackId;
            String nextPath = singleQueuedFilePath;
            String nextTitle = singleQueuedTitle;
            String nextSubtitle = singleQueuedSubtitle;
            singleQueuedPlaybackId = "";
            singleQueuedAfterPlaybackId = "";
            singleQueuedFilePath = "";
            singleQueuedTitle = "";
            singleQueuedSubtitle = "";
            lastEndedPlaybackId = "";
            mainHandler.removeCallbacks(waitingNextChunkWatchdog);

            // Start the pre-queued next chunk BEFORE notifying JS so any immediate
            // getPlaybackState() call from JS already observes nextId.
            playFileInternal(nextId, nextPath, nextTitle, nextSubtitle, 0, 0L);
            Listener activeListener = listener;
            if (activeListener != null && !finishedId.isEmpty()) {
                activeListener.onPlaybackEnded(finishedId);
                activeListener.onQueuedAudioStarted(nextId, finishedId, nextSubtitle);
            }
            return;
        }

        // No pre-queued online chunk yet: keep the foreground mediaPlayback service
        // in 'loading' (STATE_BUFFERING, ongoing notification, wake/Wi-Fi locks held)
        // so Android does not throttle JS/network while fetching the next chunk with screen off.
        lastEndedPlaybackId = finishedId != null ? finishedId : "";
        currentState = "loading";
        currentSubtitle = "Đang chuẩn bị đoạn tiếp theo…";
        acquireWakeLocks();
        ensureForeground();
        updateMediaSessionMetadataAndState();
        updateNotification();
        publishSnapshotOnMain();
        mainHandler.removeCallbacks(waitingNextChunkWatchdog);
        mainHandler.postDelayed(waitingNextChunkWatchdog, WAITING_NEXT_CHUNK_TIMEOUT_MS);
        Listener activeListener = listener;
        if (activeListener != null && !finishedId.isEmpty()) {
            activeListener.onPlaybackEnded(finishedId);
        }
    }

    public void pausePlayback() {
        mainHandler.post(() -> {
            pausedByTransientAudioFocus = false;
            pauseInternal(false, true);
        });
    }

    public void pausePlaybackSync() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            pausedByTransientAudioFocus = false;
            pauseInternal(false, true);
            return;
        }
        final CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try {
                pausedByTransientAudioFocus = false;
                pauseInternal(false, true);
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(450, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
    }

    public void resumePlayback() {
        mainHandler.post(() -> resumeInternal(false));
    }

    public boolean resumePlaybackSync() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return resumeInternal(false);
        }
        final AtomicReference<Boolean> resultRef = new AtomicReference<>(false);
        final CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try {
                resultRef.set(resumeInternal(false));
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(450, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        return Boolean.TRUE.equals(resultRef.get());
    }

    public void seekPlayback(@Nullable String playbackId, int timeMs) {
        mainHandler.post(() -> {
            PcmStreamSession stream = activeStreamSession;
            if (stream != null && !stream.cancelled) {
                if (playbackId != null && !playbackId.isEmpty() && !playbackId.equals(stream.playbackId)) {
                    return;
                }
                long clampedMs = Math.max(0L, timeMs);
                synchronized (stream.lock) {
                    long maxMs = Math.max(0L, stream.totalReceivedBytes / 48L);
                    if (maxMs > 250L) {
                        clampedMs = Math.min(clampedMs, maxMs - 200L);
                    }
                    stream.pendingSeekBytes = (clampedMs * 48L) & ~1L;
                    stream.playedCursorBytes = stream.pendingSeekBytes;
                    stream.preGapActive = false;
                    stream.lock.notifyAll();
                }
                lastKnownQueuePosMs = clampedMs;
                syncAmbientPhaseOnMain();
                updateMediaSessionMetadataAndState();
                publishSnapshotOnMain();
                emitLiveProgress(clampedMs, stream.getDurationMs(), stream.networkCompleted);
                return;
            }
            MediaPlayer player = mediaPlayer;
            if (player == null) return;
            if (playbackId != null && !playbackId.isEmpty() && !playbackId.equals(currentPlaybackId)) {
                return;
            }
            if (!mediaPlayerPrepared) {
                pendingPrepareStartTimeMs = Math.max(0, timeMs);
                lastKnownQueuePosMs = pendingPrepareStartTimeMs;
                persistOfflineQueuePosition(false);
                updateMediaSessionMetadataAndState();
                publishSnapshotOnMain();
                emitLiveProgress(pendingPrepareStartTimeMs, lastDurationMs);
                return;
            }
            try {
                int durationMs = Math.max(0, player.getDuration());
                if (durationMs > 0) {
                    lastDurationMs = durationMs;
                }
                int clampedMs = Math.max(0, timeMs);
                if (durationMs > 250) {
                    clampedMs = Math.min(clampedMs, durationMs - 200);
                }
                player.seekTo(clampedMs);
                lastKnownQueuePosMs = clampedMs;
                persistOfflineQueuePosition(true);
                updateMediaSessionMetadataAndState();
                publishSnapshotOnMain();
                emitLiveProgress(clampedMs, durationMs > 0 ? durationMs : lastDurationMs);
            } catch (Exception error) {
                Log.w(TAG, "Failed to seek native playback", error);
            }
        });
    }

    public void stopPlaybackAndService() {
        stopPlaybackAndService(false);
    }

    private void stopPlaybackAndService(boolean stoppedByUser) {
        Runnable stopTask = () -> {
            persistOfflineQueuePosition(true);
            queueEpoch.incrementAndGet();
            cancelPendingOfflineGap();
            mainHandler.removeCallbacks(progressRunnable);
            mainHandler.removeCallbacks(waitingNextChunkWatchdog);
            ambientBedEngine.resetToIdle();
            clearOfflineQueueState();
            clearSingleQueuedFile();
            clearStagedQueueFile();
            clearStreamSessions();
            currentState = "idle";
            currentPlaybackId = "";
            lastEndedPlaybackId = "";
            lastPlaybackErrorMessage = "";
            pausedByTransientAudioFocus = false;
            queueFinishedFlag = false;
            stoppedByUserFlag = stoppedByUser;
            clearPendingSessionMetadata();
            speechPcmLeveler.reset();
            releasePlayerAndTempFile();
            abandonAudioFocus();
            releaseWakeLocks();
            updateMediaSessionMetadataAndState();
            publishSnapshotOnMain();
            stopForegroundAndSelf();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            stopTask.run();
        } else {
            mainHandler.post(stopTask);
        }
    }

    private void stopForegroundAndSelf() {
        foregroundStarted = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    private void handleNativePlayAction() {
        if (activeStreamSession != null && !activeStreamSession.cancelled && "paused".equals(currentState)) {
            resumeInternal(true);
            return;
        }
        if (mediaPlayer != null && "paused".equals(currentState)) {
            resumeInternal(true);
            return;
        }
        if (mediaPlayer == null && isOfflineQueueActive() && queueCurrentIndex >= 0 && queueCurrentIndex < queueItems.size()) {
            OfflineQueueItem item = queueItems.get(queueCurrentIndex);
            if (!item.filePath.isEmpty()) {
                final long epoch = queueEpoch.incrementAndGet();
                String nextPlaybackId = UUID.randomUUID().toString();
                loadAndPlayQueueIndex(queueCurrentIndex, 0, epoch, nextPlaybackId, true);
                notifyMediaAction("play");
                return;
            }
        }
        notifyMediaAction("play");
    }

    private void handleNativeSkipAction(int direction) {
        if (isOfflineQueueActive() && !queueItems.isEmpty()) {
            int nextIndex = queueCurrentIndex + direction;
            if (nextIndex >= 0 && nextIndex < queueItems.size()) {
                final long epoch = queueEpoch.incrementAndGet();
                cancelPendingOfflineGap();
                releasePlayerAndTempFile();
                queueCurrentIndex = nextIndex;
                String nextPlaybackId = UUID.randomUUID().toString();
                currentPlaybackId = nextPlaybackId;
                currentState = "loading";
                acquireWakeLocks();
                loadAndPlayQueueIndex(nextIndex, 0, epoch, nextPlaybackId, true);
                return;
            }
        }
        notifyMediaAction(direction > 0 ? "next" : "previous");
    }

    private void pauseInternal(boolean notifyJs, boolean clearTransientFlag) {
        if (clearTransientFlag) {
            pausedByTransientAudioFocus = false;
        }
        queueEpoch.incrementAndGet();
        cancelPendingOfflineGap();
        mainHandler.removeCallbacks(progressRunnable);
        long posMs = Math.max(0L, lastKnownQueuePosMs);
        long durMs = lastDurationMs;
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.cancelled) {
            stream.paused = true;
            synchronized (stream.lock) {
                stream.lock.notifyAll();
            }
            posMs = stream.getCurrentPositionMs();
            durMs = stream.getDurationMs();
            if (durMs > 0) {
                lastDurationMs = durMs;
            }
        } else if (mediaPlayer != null && !mediaPlayerPrepared) {
            pauseRequestedBeforePrepared = true;
            posMs = Math.max(posMs, pendingPrepareStartTimeMs);
        } else if (mediaPlayer != null && mediaPlayerPrepared) {
            try {
                posMs = Math.max(0L, mediaPlayer.getCurrentPosition());
                int playerDur = mediaPlayer.getDuration();
                if (playerDur > 0) {
                    durMs = playerDur;
                    lastDurationMs = playerDur;
                }
                if (mediaPlayer.isPlaying()) {
                    mediaPlayer.pause();
                }
            } catch (Exception ignored) {
            }
        }
        lastKnownQueuePosMs = posMs;
        lastEndedPlaybackId = "";
        mainHandler.removeCallbacks(waitingNextChunkWatchdog);
        currentState = "paused";
        persistOfflineQueuePosition(true);
        releaseWakeLocks();
        updateMediaSessionMetadataAndState();
        updateNotification();
        publishSnapshotOnMain();
        emitLiveProgress(posMs, durMs > 0L ? durMs : lastDurationMs);
        if (notifyJs) {
            notifyMediaAction("pause");
        }
    }

    private boolean resumeInternal(boolean notifyJs) {
        pausedByTransientAudioFocus = false;
        boolean resumed = false;
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.cancelled) {
            stream.paused = false;
            synchronized (stream.lock) {
                stream.lock.notifyAll();
            }
            requestAudioFocus();
            acquireWakeLocks();
            lastPlaybackErrorMessage = "";
            currentState = stream.firstAudioReceived ? "playing" : "loading";
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
            if ("playing".equals(currentState)) {
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.post(progressRunnable);
            }
            if (notifyJs) {
                notifyMediaAction("play");
            }
            return true;
        }
        if (mediaPlayer != null && !mediaPlayerPrepared) {
            pauseRequestedBeforePrepared = false;
            requestAudioFocus();
            acquireWakeLocks();
            lastPlaybackErrorMessage = "";
            currentState = "loading";
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
            if (notifyJs) {
                notifyMediaAction("play");
            }
            return true;
        }
        if (mediaPlayer != null && mediaPlayerPrepared) {
            try {
                requestAudioFocus();
                acquireWakeLocks();
                mediaPlayer.start();
                lastPlaybackErrorMessage = "";
                currentState = "playing";
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.post(progressRunnable);
                resumed = true;
            } catch (Exception error) {
                Log.e(TAG, "Failed to resume native playback", error);
                currentState = "idle";
                releaseWakeLocks();
                updateMediaSessionMetadataAndState();
                updateNotification();
                publishSnapshotOnMain();
            }
        } else if (
            mediaPlayer == null &&
            isOfflineQueueActive() &&
            queueCurrentIndex >= 0 &&
            queueCurrentIndex < queueItems.size()
        ) {
            final long epoch = queueEpoch.incrementAndGet();
            String nextPlaybackId = !currentPlaybackId.isEmpty()
                ? currentPlaybackId
                : UUID.randomUUID().toString();
            requestAudioFocus();
            acquireWakeLocks();
            lastPlaybackErrorMessage = "";
            currentState = "loading";
            loadAndPlayQueueIndex(
                queueCurrentIndex,
                (int) Math.max(0L, lastKnownQueuePosMs),
                epoch,
                nextPlaybackId,
                true
            );
            if (notifyJs) {
                notifyMediaAction("play");
            }
            return true;
        } else if ("paused".equals(currentState)) {
            currentState = "idle";
            releaseWakeLocks();
            updateMediaSessionMetadataAndState();
            updateNotification();
            publishSnapshotOnMain();
        }
        if (notifyJs && resumed) {
            notifyMediaAction("play");
        }
        return resumed;
    }

    private void cancelPendingOfflineGap() {
        offlineGapWaiting = false;
        if (pendingOfflineGapRunnable != null) {
            mainHandler.removeCallbacks(pendingOfflineGapRunnable);
            pendingOfflineGapRunnable = null;
        }
    }

    private static void applyPcm16FadeInInPlace(byte[] pcmBytes, int maxFadeSamples) {
        if (pcmBytes == null || pcmBytes.length < 4 || maxFadeSamples <= 1) return;
        int totalSamples = pcmBytes.length >> 1;
        int fadeCount = Math.min(totalSamples / 2, maxFadeSamples);
        for (int i = 0; i < fadeCount; i += 1) {
            int offset = i << 1;
            int low = pcmBytes[offset] & 0xFF;
            int high = pcmBytes[offset + 1];
            short sample = (short) ((high << 8) | low);
            int scaled = Math.round(sample * ((float) (i + 1) / fadeCount));
            if (scaled > 32767) scaled = 32767;
            else if (scaled < -32768) scaled = -32768;
            pcmBytes[offset] = (byte) (scaled & 0xFF);
            pcmBytes[offset + 1] = (byte) ((scaled >> 8) & 0xFF);
        }
    }

    private void notifyMediaAction(String action) {
        Listener activeListener = listener;
        if (activeListener != null) {
            activeListener.onMediaAction(action);
        }
    }

    private void clearOfflineQueueState() {
        cancelPendingOfflineGap();
        queueSessionId = "";
        queueFolderUri = "";
        queueBookDir = "";
        queueItems.clear();
        queueCurrentIndex = -1;
        clearStagedQueueFile();
    }

    private void clearStagedQueueFile() {
        if (!stagedQueueFilePath.isEmpty()) {
            deleteTempAudioFileIfOwned(stagedQueueFilePath);
            stagedQueueFilePath = "";
        }
        stagedQueueIndex = -1;
        stagingTargetIndex = -1;
    }

    private void clearSingleQueuedFile() {
        if (!singleQueuedFilePath.isEmpty()) {
            deleteTempAudioFileIfOwned(singleQueuedFilePath);
            singleQueuedFilePath = "";
        }
        singleQueuedPlaybackId = "";
        singleQueuedAfterPlaybackId = "";
        singleQueuedTitle = "";
        singleQueuedSubtitle = "";
    }

    @Nullable
    private Uri resolveSafAudioFileUri(String folderUriStr, String bookDir, String fileName) {
        if (
            folderUriStr == null ||
            folderUriStr.isEmpty() ||
            bookDir == null ||
            bookDir.isEmpty() ||
            fileName == null ||
            fileName.isEmpty()
        ) {
            return null;
        }
        synchronized (safMapLock) {
            if (folderUriStr.equals(safCachedFolderUri) && bookDir.equals(safCachedBookDir)) {
                Uri cached = safFileUris.get(fileName);
                if (cached != null) {
                    return cached;
                }
            }
            Map<String, Uri> refreshed = queryAudioBookFolderUris(folderUriStr, bookDir);
            safCachedFolderUri = folderUriStr;
            safCachedBookDir = bookDir;
            safFileUris = refreshed;
            return refreshed.get(fileName);
        }
    }

    private Map<String, Uri> queryAudioBookFolderUris(String folderUriStr, String bookDir) {
        Map<String, Uri> map = new HashMap<>();
        try {
            Uri treeUri = Uri.parse(folderUriStr);
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            String audioRootId = findChildDirectoryId(treeUri, rootDocId, "AudioBook");
            String bookDirId = audioRootId != null ? findChildDirectoryId(treeUri, audioRootId, bookDir) : null;
            if (bookDirId != null) {
                Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, bookDirId);
                String[] projection = {
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE
                };
                try (Cursor cursor = getContentResolver().query(childrenUri, projection, null, null, null)) {
                    if (cursor != null) {
                        int docIdIdx = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
                        int nameIdx = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                        int mimeIdx = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE);
                        while (cursor.moveToNext()) {
                            String name = cursor.getString(nameIdx);
                            String mime = cursor.getString(mimeIdx);
                            String docId = cursor.getString(docIdIdx);
                            if (
                                name != null &&
                                docId != null &&
                                !DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)
                            ) {
                                map.put(name, DocumentsContract.buildDocumentUriUsingTree(treeUri, docId));
                            }
                        }
                    }
                }
            }
            if (!map.isEmpty()) {
                return map;
            }
        } catch (Exception error) {
            Log.w(TAG, "DocumentsContract query failed for AudioBook folder, trying DocumentFile fallback", error);
        }

        try {
            DocumentFile root = DocumentFile.fromTreeUri(getApplicationContext(), Uri.parse(folderUriStr));
            DocumentFile audioRoot = findDocumentDirFlexible(root, "AudioBook");
            DocumentFile bookFolder = audioRoot != null ? findDocumentDirFlexible(audioRoot, bookDir) : null;
            if (bookFolder != null && bookFolder.isDirectory()) {
                DocumentFile[] files = bookFolder.listFiles();
                if (files != null) {
                    for (DocumentFile f : files) {
                        if (f.isFile() && f.getName() != null) {
                            map.put(f.getName(), f.getUri());
                        }
                    }
                }
            }
        } catch (Exception error) {
            Log.w(TAG, "DocumentFile fallback failed for AudioBook folder", error);
        }
        return map;
    }

    private static String normalizeDirKey(String raw) {
        if (raw == null) return "";
        return java.text.Normalizer.normalize(raw.trim(), java.text.Normalizer.Form.NFC)
            .toLowerCase(java.util.Locale.ROOT);
    }

    @Nullable
    private DocumentFile findDocumentDirFlexible(@Nullable DocumentFile parent, @Nullable String targetName) {
        if (parent == null || !parent.isDirectory() || targetName == null || targetName.trim().isEmpty()) {
            return null;
        }
        DocumentFile exact = parent.findFile(targetName);
        if (exact != null && exact.isDirectory()) return exact;
        String targetKey = normalizeDirKey(targetName);
        DocumentFile[] children = parent.listFiles();
        if (children != null) {
            for (DocumentFile child : children) {
                if (child == null || !child.isDirectory() || child.getName() == null) continue;
                if (targetKey.equals(normalizeDirKey(child.getName()))) {
                    return child;
                }
            }
        }
        return null;
    }

    @Nullable
    private String findChildDirectoryId(Uri treeUri, String parentDocId, String targetName) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] projection = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        String targetKey = normalizeDirKey(targetName);
        String normalizedFallbackId = null;
        try (Cursor cursor = getContentResolver().query(childrenUri, projection, null, null, null)) {
            if (cursor == null) return null;
            int docIdIdx = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
            int nameIdx = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
            int mimeIdx = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE);
            while (cursor.moveToNext()) {
                if (!DocumentsContract.Document.MIME_TYPE_DIR.equals(cursor.getString(mimeIdx))) {
                    continue;
                }
                String name = cursor.getString(nameIdx);
                String docId = cursor.getString(docIdIdx);
                if (targetName.equals(name)) {
                    return docId;
                }
                if (normalizedFallbackId == null && targetKey.equals(normalizeDirKey(name))) {
                    normalizedFallbackId = docId;
                }
            }
        }
        return normalizedFallbackId;
    }

    private File copyUriToCacheTempFile(Uri fileUri, String fileName) throws Exception {
        String extension = ".m4a";
        int dotIdx = fileName != null ? fileName.lastIndexOf('.') : -1;
        if (dotIdx >= 0) {
            String ext = fileName.substring(dotIdx).toLowerCase();
            if (ext.matches("\\.[a-z0-9]{1,8}")) {
                extension = ext;
            }
        }
        File tempFile = File.createTempFile("khosach-tts-", extension, getCacheDir());
        try (
            InputStream input = getContentResolver().openInputStream(fileUri);
            FileOutputStream output = new FileOutputStream(tempFile)
        ) {
            if (input == null) {
                throw new IllegalStateException("Cannot open SAF AudioBook chunk stream: " + fileName);
            }
            byte[] buffer = new byte[32 * 1024];
            int bytesRead;
            while ((bytesRead = input.read(buffer)) != -1) {
                output.write(buffer, 0, bytesRead);
            }
            output.flush();
            return tempFile;
        } catch (Exception error) {
            deleteFileQuietly(tempFile);
            throw error;
        }
    }

    private static void deleteTempAudioFileIfOwned(@Nullable String filePath) {
        if (filePath == null || filePath.isEmpty()) return;
        try {
            File file = new File(filePath);
            if (file.exists() && file.getName().startsWith("khosach-tts-")) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        } catch (Exception ignored) {
        }
    }

    private static void deleteFileQuietly(@Nullable File file) {
        if (file == null) return;
        try {
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        } catch (Exception ignored) {
        }
    }

    private void initMediaSession() {
        mediaSession = new MediaSession(this, "KhoSachReaderSession");
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                handleNativePlayAction();
            }

            @Override
            public void onPause() {
                pausedByTransientAudioFocus = false;
                pauseInternal(true, true);
            }

            @Override
            public void onSkipToNext() {
                handleNativeSkipAction(1);
            }

            @Override
            public void onSkipToPrevious() {
                handleNativeSkipAction(-1);
            }

            @Override
            public void onStop() {
                stoppedByUserFlag = true;
                queueFinishedFlag = false;
                notifyMediaAction("stop");
                stopPlaybackAndService(true);
            }
        });
        mediaSession.setActive(true);
        updateMediaSessionMetadataAndState();
    }

    private void updateMediaSessionMetadataAndState() {
        if (mediaSession == null) return;
        long posMs = Math.max(0L, pendingPrepareStartTimeMs > 0 ? pendingPrepareStartTimeMs : lastKnownQueuePosMs);
        PcmStreamSession stream = activeStreamSession;
        if (stream != null && !stream.cancelled) {
            posMs = stream.getCurrentPositionMs();
        } else if (mediaPlayer != null && mediaPlayerPrepared) {
            try {
                posMs = Math.max(0, mediaPlayer.getCurrentPosition());
            } catch (Exception ignored) {
            }
        } else if (mediaPlayer == null && !isOfflineQueueActive()) {
            posMs = 0L;
        }

        int playbackStateCode = PlaybackState.STATE_PAUSED;
        if ("playing".equals(currentState)) {
            playbackStateCode = PlaybackState.STATE_PLAYING;
        } else if ("loading".equals(currentState)) {
            playbackStateCode = PlaybackState.STATE_BUFFERING;
        } else if ("idle".equals(currentState)) {
            playbackStateCode = PlaybackState.STATE_STOPPED;
        }

        long actions = PlaybackState.ACTION_PLAY
            | PlaybackState.ACTION_PAUSE
            | PlaybackState.ACTION_PLAY_PAUSE
            | PlaybackState.ACTION_SKIP_TO_NEXT
            | PlaybackState.ACTION_SKIP_TO_PREVIOUS
            | PlaybackState.ACTION_STOP;

        PlaybackState state = new PlaybackState.Builder()
            .setActions(actions)
            .setState(playbackStateCode, posMs, "playing".equals(currentState) ? 1.0f : 0f)
            .build();
        mediaSession.setPlaybackState(state);

        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, currentSubtitle)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, "Kho sách");
        if (lastDurationMs > 0) {
            metadata.putLong(MediaMetadata.METADATA_KEY_DURATION, lastDurationMs);
        }
        mediaSession.setMetadata(metadata.build());
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) return;
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Trình đọc sách nền",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Điều khiển phát đọc sách khi tắt màn hình hoặc chạy nền");
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
    }

    private void ensureForeground() {
        Notification notification = buildNotification();
        if (!foregroundStarted) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                );
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundStarted = true;
        } else {
            updateNotification();
        }
    }

    private void updateNotification() {
        if (!foregroundStarted) return;
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager != null) {
            manager.notify(NOTIFICATION_ID, buildNotification());
        }
    }

    private Notification buildNotification() {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);

        int smallIcon = getApplicationInfo().icon != 0
            ? getApplicationInfo().icon
            : android.R.drawable.ic_media_play;

        boolean isActive = "playing".equals(currentState) || "loading".equals(currentState);

        PendingIntent prevIntent = createActionIntent(ACTION_PREVIOUS, 1);
        PendingIntent playPauseIntent = createActionIntent(isActive ? ACTION_PAUSE : ACTION_PLAY, 2);
        PendingIntent nextIntent = createActionIntent(ACTION_NEXT, 3);
        PendingIntent stopIntent = createActionIntent(ACTION_STOP, 4);

        PendingIntent contentIntent = null;
        Intent launchIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launchIntent != null) {
            launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            contentIntent = PendingIntent.getActivity(
                this,
                0,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
        }

        builder
            .setSmallIcon(smallIcon)
            .setContentTitle(currentTitle)
            .setContentText(currentSubtitle)
            .setOngoing(isActive)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC);

        if (contentIntent != null) {
            builder.setContentIntent(contentIntent);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_previous),
                "Trước",
                prevIntent
            ).build());
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(
                    this,
                    isActive ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play
                ),
                isActive ? "Tạm dừng" : "Đọc tiếp",
                playPauseIntent
            ).build());
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_next),
                "Sau",
                nextIntent
            ).build());
            builder.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
                "Dừng",
                stopIntent
            ).build());
        }

        if (mediaSession != null) {
            Notification.MediaStyle style = new Notification.MediaStyle()
                .setMediaSession(mediaSession.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2);
            builder.setStyle(style);
        }

        return builder.build();
    }

    private PendingIntent createActionIntent(String action, int requestCode) {
        Intent intent = new Intent(this, BackgroundReaderService.class);
        intent.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(this, requestCode, intent, flags);
    }

    private void attachSpeechDynamicsProcessor(MediaPlayer player) {
        releaseSpeechDynamicsProcessor();
        if (player == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            return;
        }
        try {
            int sessionId = player.getAudioSessionId();
            if (sessionId <= 0) return;
            DynamicsProcessing.Config config = new DynamicsProcessing.Config.Builder(
                DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
                1,
                false,
                0,
                true,
                1,
                false,
                0,
                true
            ).build();
            DynamicsProcessing.Mbc mbc = config.getChannelByChannelIndex(0).getMbc();
            mbc.setEnabled(true);
            DynamicsProcessing.MbcBand band = mbc.getBand(0);
            band.setEnabled(true);
            band.setCutoffFrequency(20000.0f);
            band.setAttackTime(35.0f);
            band.setReleaseTime(260.0f);
            band.setRatio(3.0f);
            band.setThreshold(-22.0f);
            band.setKneeWidth(10.0f);
            band.setNoiseGateThreshold(-55.0f);
            band.setExpanderRatio(1.0f);
            band.setPreGain(0.0f);
            band.setPostGain(2.0f);
            DynamicsProcessing.Limiter limiter = config.getChannelByChannelIndex(0).getLimiter();
            limiter.setEnabled(true);
            limiter.setLinkGroup(0);
            limiter.setAttackTime(2.0f);
            limiter.setReleaseTime(80.0f);
            limiter.setRatio(10.0f);
            limiter.setThreshold(-3.0f);
            limiter.setPostGain(0.0f);
            DynamicsProcessing dp = new DynamicsProcessing(0, sessionId, config);
            dp.setEnabled(true);
            speechDynamicsProcessing = dp;
        } catch (Throwable error) {
            Log.w(TAG, "DynamicsProcessing speech leveling unavailable on device", error);
            speechDynamicsProcessing = null;
        }
    }

    private void releaseSpeechDynamicsProcessor() {
        DynamicsProcessing dp = speechDynamicsProcessing;
        speechDynamicsProcessing = null;
        if (dp != null) {
            try {
                dp.setEnabled(false);
            } catch (Exception ignored) {
            }
            try {
                dp.release();
            } catch (Exception ignored) {
            }
        }
    }

    private void releasePlayerAndTempFile() {
        releaseSpeechDynamicsProcessor();
        boolean wasPrepared = mediaPlayerPrepared;
        mediaPlayerPrepared = false;
        pauseRequestedBeforePrepared = false;
        pendingPrepareStartTimeMs = 0;
        if (mediaPlayer != null) {
            try {
                if (wasPrepared && mediaPlayer.isPlaying()) {
                    mediaPlayer.stop();
                }
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.reset();
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.release();
            } catch (Exception ignored) {
            }
            mediaPlayer = null;
        }
        if (!currentFilePath.isEmpty()) {
            deleteTempAudioFileIfOwned(currentFilePath);
            currentFilePath = "";
        }
    }

    private void requestAudioFocus() {
        if (audioManager == null || hasAudioFocus) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener(audioFocusChangeListener)
                .build();
            int result = audioManager.requestAudioFocus(audioFocusRequest);
            hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        } else {
            @SuppressWarnings("deprecation")
            int result = audioManager.requestAudioFocus(
                audioFocusChangeListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN
            );
            hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null || !hasAudioFocus) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
            audioManager.abandonAudioFocusRequest(audioFocusRequest);
        } else {
            @SuppressWarnings("deprecation")
            int ignored = audioManager.abandonAudioFocus(audioFocusChangeListener);
        }
        hasAudioFocus = false;
    }

    private void initWakeLocks() {
        try {
            PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (powerManager != null) {
                wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "KhoSach:ReaderAudioWakeLock");
                wakeLock.setReferenceCounted(false);
            }
        } catch (Exception error) {
            Log.w(TAG, "Unable to initialize PowerManager wake lock", error);
        }
        try {
            WifiManager wifiManager = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifiManager != null) {
                int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                    : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                wifiLock = wifiManager.createWifiLock(mode, "KhoSach:ReaderWifiLock");
                wifiLock.setReferenceCounted(false);
            }
        } catch (Exception error) {
            Log.w(TAG, "Unable to initialize WifiLock", error);
        }
    }

    private void acquireWakeLocks() {
        lastWakeLockRenewAtMs = System.currentTimeMillis();
        try {
            if (wakeLock != null) {
                wakeLock.acquire(45 * 60 * 1000L);
            }
        } catch (Exception error) {
            Log.w(TAG, "Could not acquire wakeLock", error);
        }
        try {
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (Exception ignored) {
        }
    }

    private void releaseWakeLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {
        }
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Exception ignored) {
        }
    }
}
