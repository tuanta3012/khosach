package com.khosach.ebookfolderpicker;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.MediaPlayer;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;
import androidx.annotation.Nullable;
import java.io.File;

public class BackgroundReaderService extends Service {
    private static final String TAG = "BackgroundReaderService";
    private static final String CHANNEL_ID = "khosach_reader_playback";
    private static final int NOTIFICATION_ID = 4108;

    public static final String ACTION_PLAY = "com.khosach.ebookfolderpicker.ACTION_PLAY";
    public static final String ACTION_PAUSE = "com.khosach.ebookfolderpicker.ACTION_PAUSE";
    public static final String ACTION_PREVIOUS = "com.khosach.ebookfolderpicker.ACTION_PREVIOUS";
    public static final String ACTION_NEXT = "com.khosach.ebookfolderpicker.ACTION_NEXT";
    public static final String ACTION_STOP = "com.khosach.ebookfolderpicker.ACTION_STOP";

    public interface Listener {
        void onPlaybackProgress(String playbackId, double currentTimeSec, double durationSec);
        void onPlaybackEnded(String playbackId);
        void onPlaybackError(String playbackId, String message);
        void onMediaAction(String action);
    }

    private static volatile BackgroundReaderService instance;
    private static volatile Listener listener;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private MediaPlayer mediaPlayer;
    private MediaSession mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private boolean hasAudioFocus = false;
    private boolean foregroundStarted = false;

    private String currentPlaybackId = "";
    private String currentFilePath = "";
    private String currentTitle = "Kho sách";
    private String currentSubtitle = "Đang đọc sách";
    private String currentState = "idle"; // idle | loading | playing | paused
    private long lastDurationMs = 0L;

    private final AudioManager.OnAudioFocusChangeListener audioFocusChangeListener = focusChange -> {
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            if ("playing".equals(currentState)) {
                pauseInternal(true);
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            if (mediaPlayer != null) {
                try {
                    mediaPlayer.setVolume(0.35f, 0.35f);
                } catch (Exception ignored) {
                }
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
            if (mediaPlayer != null) {
                try {
                    mediaPlayer.setVolume(1.0f, 1.0f);
                } catch (Exception ignored) {
                }
            }
        }
    };

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            MediaPlayer player = mediaPlayer;
            if (player != null && "playing".equals(currentState)) {
                try {
                    if (player.isPlaying()) {
                        int posMs = Math.max(0, player.getCurrentPosition());
                        int durMs = Math.max(0, player.getDuration());
                        if (durMs > 0) {
                            lastDurationMs = durMs;
                        }
                        Listener activeListener = listener;
                        if (activeListener != null && !currentPlaybackId.isEmpty()) {
                            activeListener.onPlaybackProgress(
                                currentPlaybackId,
                                posMs / 1000.0,
                                (durMs > 0 ? durMs : lastDurationMs) / 1000.0
                            );
                        }
                    }
                } catch (Exception ignored) {
                }
                mainHandler.postDelayed(this, 900);
            }
        }
    };

    public static void setListener(@Nullable Listener nextListener) {
        listener = nextListener;
    }

    @Nullable
    public static BackgroundReaderService getInstance() {
        return instance;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createNotificationChannel();
        initMediaSession();
        initWakeLocks();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_PLAY.equals(action)) {
            if (mediaPlayer != null && "paused".equals(currentState)) {
                resumeInternal(true);
            } else {
                notifyMediaAction("play");
            }
        } else if (ACTION_PAUSE.equals(action)) {
            if ("playing".equals(currentState)) {
                pauseInternal(true);
            } else {
                notifyMediaAction("pause");
            }
        } else if (ACTION_PREVIOUS.equals(action)) {
            notifyMediaAction("previous");
        } else if (ACTION_NEXT.equals(action)) {
            notifyMediaAction("next");
        } else if (ACTION_STOP.equals(action)) {
            notifyMediaAction("stop");
            stopPlaybackAndService();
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
    public void onDestroy() {
        mainHandler.removeCallbacks(progressRunnable);
        releasePlayerAndTempFile();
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
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    public void updateSessionState(String title, String subtitle, String state) {
        mainHandler.post(() -> {
            if (title != null && !title.trim().isEmpty()) {
                currentTitle = title.trim();
            }
            if (subtitle != null && !subtitle.trim().isEmpty()) {
                currentSubtitle = subtitle.trim();
            }
            if (state != null && !state.trim().isEmpty()) {
                currentState = state.trim();
            }
            if ("loading".equals(currentState) || "playing".equals(currentState)) {
                acquireWakeLocks();
            } else {
                releaseWakeLocks();
            }
            ensureForeground();
            updateMediaSessionMetadataAndState();
            updateNotification();
        });
    }

    public void playFile(String playbackId, String filePath, String title, String subtitle) {
        playFile(playbackId, filePath, title, subtitle, 0);
    }

    public void playFile(String playbackId, String filePath, String title, String subtitle, int startTimeMs) {
        mainHandler.post(() -> {
            if (title != null && !title.trim().isEmpty()) {
                currentTitle = title.trim();
            }
            if (subtitle != null && !subtitle.trim().isEmpty()) {
                currentSubtitle = subtitle.trim();
            }
            currentState = "loading";
            ensureForeground();
            acquireWakeLocks();

            releasePlayerAndTempFile();
            currentPlaybackId = playbackId != null ? playbackId : "";
            currentFilePath = filePath != null ? filePath : "";
            lastDurationMs = 0L;

            try {
                requestAudioFocus();
                MediaPlayer player = new MediaPlayer();
                player.setAudioAttributes(
                    new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                );
                player.setWakeMode(getApplicationContext(), PowerManager.PARTIAL_WAKE_LOCK);
                player.setDataSource(currentFilePath);
                player.setOnPreparedListener(prepared -> {
                    if (mediaPlayer != prepared) {
                        try {
                            prepared.release();
                        } catch (Exception ignored) {
                        }
                        return;
                    }
                    int durationMs = Math.max(0, prepared.getDuration());
                    lastDurationMs = durationMs;
                    if (startTimeMs > 0 && (durationMs <= 0 || startTimeMs < durationMs - 250)) {
                        try {
                            prepared.seekTo(startTimeMs);
                        } catch (Exception ignored) {
                        }
                    }
                    currentState = "playing";
                    prepared.start();
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    mainHandler.removeCallbacks(progressRunnable);
                    mainHandler.post(progressRunnable);
                });
                player.setOnCompletionListener(completed -> {
                    if (mediaPlayer != completed) return;
                    mainHandler.removeCallbacks(progressRunnable);
                    String finishedId = currentPlaybackId;
                    releasePlayerAndTempFile();
                    currentState = "loading";
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    Listener activeListener = listener;
                    if (activeListener != null && !finishedId.isEmpty()) {
                        activeListener.onPlaybackEnded(finishedId);
                    }
                });
                player.setOnErrorListener((mp, what, extra) -> {
                    mainHandler.removeCallbacks(progressRunnable);
                    String failedId = currentPlaybackId;
                    releasePlayerAndTempFile();
                    currentState = "paused";
                    releaseWakeLocks();
                    updateMediaSessionMetadataAndState();
                    updateNotification();
                    Listener activeListener = listener;
                    if (activeListener != null && !failedId.isEmpty()) {
                        activeListener.onPlaybackError(
                            failedId,
                            "Lỗi phát âm thanh nền (" + what + "/" + extra + ")."
                        );
                    }
                    return true;
                });
                mediaPlayer = player;
                player.prepareAsync();
            } catch (Exception error) {
                Log.e(TAG, "Failed to start native reader playback", error);
                String failedId = currentPlaybackId;
                releasePlayerAndTempFile();
                currentState = "paused";
                releaseWakeLocks();
                updateMediaSessionMetadataAndState();
                updateNotification();
                Listener activeListener = listener;
                if (activeListener != null && !failedId.isEmpty()) {
                    activeListener.onPlaybackError(
                        failedId,
                        error.getMessage() != null ? error.getMessage() : "Không thể phát âm thanh."
                    );
                }
            }
        });
    }

    public void pausePlayback() {
        mainHandler.post(() -> pauseInternal(false));
    }

    public void resumePlayback() {
        mainHandler.post(() -> resumeInternal(false));
    }

    public void stopPlaybackAndService() {
        mainHandler.post(() -> {
            mainHandler.removeCallbacks(progressRunnable);
            currentState = "idle";
            currentPlaybackId = "";
            releasePlayerAndTempFile();
            abandonAudioFocus();
            releaseWakeLocks();
            updateMediaSessionMetadataAndState();
            foregroundStarted = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
            stopSelf();
        });
    }

    private void pauseInternal(boolean notifyJs) {
        mainHandler.removeCallbacks(progressRunnable);
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) {
                    mediaPlayer.pause();
                }
            } catch (Exception ignored) {
            }
        }
        currentState = "paused";
        releaseWakeLocks();
        updateMediaSessionMetadataAndState();
        updateNotification();
        if (notifyJs) {
            notifyMediaAction("pause");
        }
    }

    private void resumeInternal(boolean notifyJs) {
        if (mediaPlayer != null) {
            try {
                requestAudioFocus();
                acquireWakeLocks();
                mediaPlayer.start();
                currentState = "playing";
                updateMediaSessionMetadataAndState();
                updateNotification();
                mainHandler.removeCallbacks(progressRunnable);
                mainHandler.post(progressRunnable);
            } catch (Exception error) {
                Log.e(TAG, "Failed to resume native playback", error);
            }
        }
        if (notifyJs) {
            notifyMediaAction("play");
        }
    }

    private void notifyMediaAction(String action) {
        Listener activeListener = listener;
        if (activeListener != null) {
            activeListener.onMediaAction(action);
        }
    }

    private void initMediaSession() {
        mediaSession = new MediaSession(this, "KhoSachReaderSession");
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                if (mediaPlayer != null && "paused".equals(currentState)) {
                    resumeInternal(true);
                } else {
                    notifyMediaAction("play");
                }
            }

            @Override
            public void onPause() {
                if ("playing".equals(currentState)) {
                    pauseInternal(true);
                } else {
                    notifyMediaAction("pause");
                }
            }

            @Override
            public void onSkipToNext() {
                notifyMediaAction("next");
            }

            @Override
            public void onSkipToPrevious() {
                notifyMediaAction("previous");
            }

            @Override
            public void onStop() {
                notifyMediaAction("stop");
                stopPlaybackAndService();
            }
        });
        mediaSession.setActive(true);
        updateMediaSessionMetadataAndState();
    }

    private void updateMediaSessionMetadataAndState() {
        if (mediaSession == null) return;
        long posMs = 0L;
        if (mediaPlayer != null) {
            try {
                posMs = Math.max(0, mediaPlayer.getCurrentPosition());
            } catch (Exception ignored) {
            }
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

    private void releasePlayerAndTempFile() {
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) {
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
            try {
                File oldFile = new File(currentFilePath);
                if (oldFile.exists() && oldFile.getName().startsWith("khosach-tts-")) {
                    //noinspection ResultOfMethodCallIgnored
                    oldFile.delete();
                }
            } catch (Exception ignored) {
            }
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
        try {
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(30 * 60 * 1000L);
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
