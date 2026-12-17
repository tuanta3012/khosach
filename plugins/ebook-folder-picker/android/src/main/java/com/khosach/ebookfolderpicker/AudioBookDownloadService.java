package com.khosach.ebookfolderpicker;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;

public class AudioBookDownloadService extends Service {
    private static final String CHANNEL_ID = "khosach_audiobook_download";
    private static final int NOTIFICATION_ID = 4110;
    private static final String ACTION_START = "com.khosach.ebookfolderpicker.AUDIOBOOK_DOWNLOAD_START";

    private static volatile AudioBookDownloadService instance;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private String bookTitle = "AudioBook";
    private int completedChunks;
    private int totalChunks;
    private int overallPercent;
    private int currentChunkIndex = -1;
    private int currentChunkPercent;
    private PowerManager.WakeLock wakeLock;
    private boolean foregroundStarted;

    public static void startOrUpdate(
        Context context,
        String title,
        int completed,
        int total,
        int percent,
        int chunkIndex,
        int chunkPercent
    ) {
        AudioBookDownloadService service = instance;
        if (service != null) {
            service.updateProgress(title, completed, total, percent, chunkIndex, chunkPercent);
            return;
        }

        Intent intent = new Intent(context, AudioBookDownloadService.class);
        intent.setAction(ACTION_START);
        putProgress(intent, title, completed, total, percent, chunkIndex, chunkPercent);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ContextCompat.startForegroundService(context, intent);
        } else {
            context.startService(intent);
        }
    }

    public static void update(
        Context context,
        String title,
        int completed,
        int total,
        int percent,
        int chunkIndex,
        int chunkPercent
    ) {
        startOrUpdate(context, title, completed, total, percent, chunkIndex, chunkPercent);
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, AudioBookDownloadService.class));
    }

    private static void putProgress(
        Intent intent,
        String title,
        int completed,
        int total,
        int percent,
        int chunkIndex,
        int chunkPercent
    ) {
        intent.putExtra("title", title);
        intent.putExtra("completed", completed);
        intent.putExtra("total", total);
        intent.putExtra("percent", percent);
        intent.putExtra("chunkIndex", chunkIndex);
        intent.putExtra("chunkPercent", chunkPercent);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            applyProgress(intent);
        }
        ensureForeground();
        updateNotification();
        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacksAndMessages(null);
        releaseWakeLock();
        foregroundStarted = false;
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    private void applyProgress(Intent intent) {
        String title = intent.getStringExtra("title");
        if (title != null && !title.trim().isEmpty()) {
            bookTitle = title.trim();
        }
        completedChunks = Math.max(0, intent.getIntExtra("completed", 0));
        totalChunks = Math.max(0, intent.getIntExtra("total", 0));
        overallPercent = clampPercent(intent.getIntExtra("percent", 0));
        currentChunkIndex = intent.getIntExtra("chunkIndex", -1);
        currentChunkPercent = clampPercent(intent.getIntExtra("chunkPercent", 0));
    }

    private void updateProgress(
        String title,
        int completed,
        int total,
        int percent,
        int chunkIndex,
        int chunkPercent
    ) {
        mainHandler.post(() -> {
            bookTitle = title != null && !title.trim().isEmpty() ? title.trim() : bookTitle;
            completedChunks = Math.max(0, completed);
            totalChunks = Math.max(0, total);
            overallPercent = clampPercent(percent);
            currentChunkIndex = chunkIndex;
            currentChunkPercent = clampPercent(chunkPercent);
            ensureForeground();
            updateNotification();
        });
    }

    private void ensureForeground() {
        if (foregroundStarted) return;
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        foregroundStarted = true;
        acquireWakeLock();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL_ID,
            "Tải AudioBook",
            NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Tiến trình tải sách nói ngoại tuyến");
        channel.setShowBadge(false);
        manager.createNotificationChannel(channel);
    }

    private void updateNotification() {
        if (!foregroundStarted) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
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
            : android.R.drawable.stat_sys_download;
        String content = "Đã tải " + completedChunks + "/" + totalChunks + " đoạn · " + overallPercent + "%";
        String chunkInfo = currentChunkIndex >= 0 && currentChunkIndex < totalChunks
            ? "Đoạn " + (currentChunkIndex + 1) + "/" + totalChunks + " · ~" + currentChunkPercent + "%"
            : "Đang chuẩn bị AudioBook";

        Intent launchIntent = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent contentIntent = null;
        if (launchIntent != null) {
            launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            contentIntent = PendingIntent.getActivity(
                this,
                4110,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
        }

        builder
            .setSmallIcon(smallIcon)
            .setContentTitle("Đang tải AudioBook · " + bookTitle)
            .setContentText(content)
            .setSubText(chunkInfo)
            .setProgress(100, overallPercent, false)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC);
        if (contentIntent != null) {
            builder.setContentIntent(contentIntent);
        }
        return builder.build();
    }

    private void acquireWakeLock() {
        PowerManager manager = getSystemService(PowerManager.class);
        if (manager == null || (wakeLock != null && wakeLock.isHeld())) return;
        wakeLock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "KhoSach:AudioBookDownload");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire(6L * 60L * 60L * 1000L);
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        wakeLock = null;
    }

    private static int clampPercent(int percent) {
        return Math.max(0, Math.min(100, percent));
    }
}
