package com.khosach.ebookfolderpicker;

import android.Manifest;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.webkit.WebView;
import androidx.core.content.ContextCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

@CapacitorPlugin(
    name = "BackgroundReaderAudio",
    permissions = {
        @Permission(
            strings = { Manifest.permission.POST_NOTIFICATIONS },
            alias = "notifications"
        )
    }
)
public class BackgroundReaderAudioPlugin extends Plugin {
    private static final long WEBVIEW_PAUSE_GRACE_MS = 3_000L;
    private static final String ACTION_SLEEP_TIMER_ALARM = "com.khosach.ebookfolderpicker.ACTION_SLEEP_TIMER_ALARM";
    private static final int SLEEP_TIMER_PLUGIN_REQUEST_CODE = 4111;
    private static final long SLEEP_TIMER_FALLBACK_EXIT_DELAY_MS = 4_500L;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService streamExecutor = Executors.newCachedThreadPool();
    private final ExecutorService packExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicLong playbackGeneration = new AtomicLong(0);
    private volatile boolean notificationPromptAttempted = false;
    private volatile boolean isUiPaused = false;
    private volatile boolean webViewBackgroundKeepAliveActive = false;
    private volatile long lastBackgroundResumePulseMs = 0L;
    private volatile long webViewGraceUntilElapsedMs = 0L;
    private volatile long sleepTimerSessionToken = 0L;
    private volatile long sleepTimerLastExpiredToken = -1L;
    private final Runnable releaseWebViewKeepAliveRunnable = () -> syncWebViewBackgroundKeepAlive(false);
    private final Runnable sleepTimerFallbackExitRunnable = () -> {
        Activity activity = getActivity();
        if (activity != null && !activity.isFinishing() && !BackgroundReaderService.isSleepTimerActive()) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    activity.finishAndRemoveTask();
                } else {
                    activity.finishAffinity();
                }
            } catch (Exception ignored) {
                try {
                    activity.finish();
                } catch (Exception ignored2) {
                }
            }
        }
    };
    private final BroadcastReceiver sleepTimerAlarmReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && ACTION_SLEEP_TIMER_ALARM.equals(intent.getAction())) {
                BackgroundReaderService service = BackgroundReaderService.getInstance();
                if (service != null) {
                    service.triggerSleepTimerExpiredOnMain();
                } else {
                    handleNativeSleepTimerExpired();
                }
            }
        }
    };
    private boolean sleepTimerReceiverRegistered = false;

    @Override
    public void load() {
        super.load();
        if (!sleepTimerReceiverRegistered) {
            try {
                IntentFilter filter = new IntentFilter(ACTION_SLEEP_TIMER_ALARM);
                ContextCompat.registerReceiver(
                    getContext().getApplicationContext(),
                    sleepTimerAlarmReceiver,
                    filter,
                    ContextCompat.RECEIVER_NOT_EXPORTED
                );
                sleepTimerReceiverRegistered = true;
            } catch (Exception ignored) {
            }
        }
        BackgroundReaderService.setListener(new BackgroundReaderService.Listener() {
            @Override
            public void onPlaybackProgress(
                String playbackId,
                double currentTimeSec,
                double durationSec,
                String queueSessionId,
                int chunkIndex,
                String subtitle,
                String state,
                boolean durationFinal
            ) {
                if (isUiPaused && BackgroundReaderService.isAnyBackgroundPlaybackActive()) {
                    long now = System.currentTimeMillis();
                    if (now - lastBackgroundResumePulseMs >= 10_000L) {
                        lastBackgroundResumePulseMs = now;
                        syncWebViewBackgroundKeepAlive(true);
                    }
                }
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                payload.put("currentTime", currentTimeSec);
                payload.put("duration", durationSec);
                payload.put("durationFinal", durationFinal);
                if (queueSessionId != null && !queueSessionId.isEmpty()) {
                    payload.put("queueSessionId", queueSessionId);
                }
                if (chunkIndex >= 0) {
                    payload.put("chunkIndex", chunkIndex);
                }
                if (subtitle != null && !subtitle.isEmpty()) {
                    payload.put("subtitle", subtitle);
                }
                if (state != null && !state.isEmpty()) {
                    payload.put("state", state);
                }
                notifyListeners("playbackProgress", payload);
            }

            @Override
            public void onPlaybackEnded(String playbackId) {
                syncWebViewBackgroundKeepAlive(true);
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                notifyListeners("playbackEnded", payload);
            }

            @Override
            public void onPlaybackError(String playbackId, String message) {
                syncWebViewBackgroundKeepAlive(true);
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                payload.put("message", message);
                notifyListeners("playbackError", payload);
            }

            @Override
            public void onMediaAction(String action) {
                if (isUiPaused || "pause".equals(action) || "stop".equals(action)) {
                    extendWebViewBackgroundGrace();
                }
                JSObject payload = new JSObject();
                payload.put("action", action);
                notifyListeners("mediaAction", payload);
            }

            @Override
            public void onQueueChunkStarted(
                String queueSessionId,
                String playbackId,
                int chunkIndex,
                String subtitle,
                double durationSec
            ) {
                syncWebViewBackgroundKeepAlive(true);
                JSObject payload = new JSObject();
                payload.put("queueSessionId", queueSessionId);
                payload.put("playbackId", playbackId);
                payload.put("chunkIndex", chunkIndex);
                payload.put("subtitle", subtitle);
                payload.put("duration", durationSec);
                notifyListeners("queueChunkStarted", payload);
            }

            @Override
            public void onQueueNeedChunk(
                String queueSessionId,
                String playbackId,
                int chunkIndex,
                String subtitle,
                String reason
            ) {
                syncWebViewBackgroundKeepAlive(true);
                JSObject payload = new JSObject();
                payload.put("queueSessionId", queueSessionId);
                payload.put("playbackId", playbackId);
                payload.put("chunkIndex", chunkIndex);
                payload.put("subtitle", subtitle);
                payload.put("reason", reason != null ? reason : "");
                notifyListeners("queueNeedChunk", payload);
            }

            @Override
            public void onQueueFinished(String queueSessionId, int lastChunkIndex) {
                extendWebViewBackgroundGrace();
                JSObject payload = new JSObject();
                payload.put("queueSessionId", queueSessionId);
                payload.put("lastChunkIndex", lastChunkIndex);
                notifyListeners("queueFinished", payload);
            }

            @Override
            public void onQueuedAudioStarted(String playbackId, String afterPlaybackId, String subtitle) {
                syncWebViewBackgroundKeepAlive(true);
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                payload.put("afterPlaybackId", afterPlaybackId);
                payload.put("subtitle", subtitle);
                notifyListeners("queuedAudioStarted", payload);
            }

            @Override
            public void onPlaybackStateChanged(String state) {
                boolean active = "playing".equals(state) || "loading".equals(state);
                if (active) {
                    webViewGraceUntilElapsedMs = 0L;
                    mainHandler.removeCallbacks(releaseWebViewKeepAliveRunnable);
                    syncWebViewBackgroundKeepAlive(false);
                } else if ("paused".equals(state) || isUiPaused) {
                    extendWebViewBackgroundGrace();
                } else {
                    syncWebViewBackgroundKeepAlive(false);
                }
            }

            @Override
            public void onSleepTimerExpired() {
                handleNativeSleepTimerExpired();
            }
        });
    }

    @PluginMethod
    public void startSession(PluginCall call) {
        String title = call.getString("title", "Kho sách");
        String subtitle = call.getString("subtitle", "Đang chuẩn bị trình đọc sách");
        String state = call.getString("state", "loading");
        BackgroundReaderService.setPendingSessionMetadata(title, subtitle, state);
        requestNotificationPermissionIfNeeded();
        ensureServiceStarted();
        final long requestGen = playbackGeneration.incrementAndGet();
        BackgroundReaderService serviceNow = BackgroundReaderService.getInstance();
        if (serviceNow != null) {
            serviceNow.updateSessionState(title, subtitle, state);
            call.resolve();
            return;
        }
        executor.execute(() -> {
            BackgroundReaderService service = waitForServiceInstance();
            if (service != null && playbackGeneration.get() == requestGen) {
                service.updateSessionState(title, subtitle, state);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void updateMetadata(PluginCall call) {
        String title = call.getString("title");
        String subtitle = call.getString("subtitle");
        String state = call.getString("state");
        BackgroundReaderService.setPendingSessionMetadata(title, subtitle, state);
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.updateSessionState(title, subtitle, state);
        }
        call.resolve();
    }

    @PluginMethod
    public void playAudio(PluginCall call) {
        String requestedPlaybackId = call.getString("playbackId");
        String base64Audio = call.getString("base64");
        String mimeType = call.getString("mimeType", "audio/wav");
        String title = call.getString("title", "Kho sách");
        String subtitle = call.getString("subtitle", "Đang phát");
        Double startTimeSecObj = call.getDouble("startTimeSec", 0.0);
        int startTimeMs = startTimeSecObj != null && startTimeSecObj > 0.05
            ? (int) Math.round(startTimeSecObj * 1000.0)
            : 0;
        if (base64Audio == null || base64Audio.isEmpty()) {
            call.reject("Thiếu dữ liệu âm thanh.");
            return;
        }

        requestNotificationPermissionIfNeeded();
        ensureServiceStarted();
        final long requestGen = playbackGeneration.incrementAndGet();
        final String playbackId = requestedPlaybackId != null && !requestedPlaybackId.trim().isEmpty()
            ? requestedPlaybackId.trim()
            : UUID.randomUUID().toString();

        executor.execute(() -> {
            File tempFile = null;
            try {
                if (playbackGeneration.get() != requestGen) {
                    call.reject("Đã hủy phát đoạn âm thanh cũ.");
                    return;
                }
                byte[] audioBytes = Base64.decode(base64Audio, Base64.DEFAULT);
                String extension = extensionForMimeType(mimeType);
                tempFile = File.createTempFile("khosach-tts-", extension, getContext().getCacheDir());
                try (FileOutputStream out = new FileOutputStream(tempFile)) {
                    out.write(audioBytes);
                    out.flush();
                }

                if (playbackGeneration.get() != requestGen) {
                    deleteFileQuietly(tempFile);
                    call.reject("Đã hủy phát đoạn âm thanh cũ.");
                    return;
                }

                BackgroundReaderService service = waitForServiceInstance();
                if (service == null) {
                    throw new IllegalStateException("Không thể khởi động trình phát nền.");
                }
                if (playbackGeneration.get() != requestGen) {
                    deleteFileQuietly(tempFile);
                    call.reject("Đã hủy phát đoạn âm thanh cũ.");
                    return;
                }
                service.playFile(playbackId, tempFile.getAbsolutePath(), title, subtitle, startTimeMs);

                JSObject result = new JSObject();
                result.put("playbackId", playbackId);
                call.resolve(result);
            } catch (Exception error) {
                deleteFileQuietly(tempFile);
                call.reject("Không thể phát âm thanh nền.", error);
            }
        });
    }

    @PluginMethod
    public void queueNextAudio(PluginCall call) {
        String playbackId = call.getString("playbackId");
        String afterPlaybackId = call.getString("afterPlaybackId");
        String base64Audio = call.getString("base64");
        String mimeType = call.getString("mimeType", "audio/wav");
        String title = call.getString("title", "Kho sách");
        String subtitle = call.getString("subtitle", "Đang phát");

        if (
            playbackId == null ||
            playbackId.trim().isEmpty() ||
            afterPlaybackId == null ||
            afterPlaybackId.trim().isEmpty() ||
            base64Audio == null ||
            base64Audio.isEmpty()
        ) {
            JSObject res = new JSObject();
            res.put("queued", false);
            call.resolve(res);
            return;
        }

        final long expectedGen = playbackGeneration.get();
        executor.execute(() -> {
            File tempFile = null;
            try {
                if (playbackGeneration.get() != expectedGen) {
                    JSObject res = new JSObject();
                    res.put("queued", false);
                    call.resolve(res);
                    return;
                }
                BackgroundReaderService service = BackgroundReaderService.getInstance();
                if (service == null) {
                    JSObject res = new JSObject();
                    res.put("queued", false);
                    call.resolve(res);
                    return;
                }
                byte[] audioBytes = Base64.decode(base64Audio, Base64.DEFAULT);
                String extension = extensionForMimeType(mimeType);
                tempFile = File.createTempFile("khosach-tts-", extension, getContext().getCacheDir());
                try (FileOutputStream out = new FileOutputStream(tempFile)) {
                    out.write(audioBytes);
                    out.flush();
                }

                if (playbackGeneration.get() != expectedGen) {
                    deleteFileQuietly(tempFile);
                    JSObject res = new JSObject();
                    res.put("queued", false);
                    call.resolve(res);
                    return;
                }

                boolean queued = service.queueNextFileSync(
                    playbackId.trim(),
                    afterPlaybackId.trim(),
                    tempFile.getAbsolutePath(),
                    title,
                    subtitle
                );

                JSObject res = new JSObject();
                res.put("queued", queued);
                call.resolve(res);
            } catch (Exception error) {
                deleteFileQuietly(tempFile);
                JSObject res = new JSObject();
                res.put("queued", false);
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void startTtsStream(PluginCall call) {
        String requestedPlaybackId = call.getString("playbackId");
        String engine = "edge".equals(call.getString("engine", "gemini")) ? "edge" : "gemini";
        String url = call.getString("url", "");
        String body = call.getString("body", "");
        String edgeSsml = call.getString("edgeSsml", "");
        JSArray edgeTurnsArr = call.getArray("edgeTurns");
        String edgeTurnsJson = edgeTurnsArr != null ? edgeTurnsArr.toString() : "";
        JSObject rawHeaders = call.getObject("headers");
        String title = call.getString("title", "Kho sách");
        String subtitle = call.getString("subtitle", "Đang phát");
        Double startTimeSecObj = call.getDouble("startTimeSec", 0.0);
        int startTimeMs = startTimeSecObj != null && startTimeSecObj > 0.05
            ? (int) Math.round(startTimeSecObj * 1000.0)
            : 0;
        Integer transitionPauseObj = call.getInt("transitionPauseMs", 0);
        final int transitionPauseMs = transitionPauseObj != null
            ? Math.max(0, Math.min(10000, transitionPauseObj))
            : 0;

        boolean validEdge = "edge".equals(engine) && edgeSsml != null && !edgeSsml.trim().isEmpty();
        boolean validGemini = "gemini".equals(engine) && url != null && !url.trim().isEmpty() && body != null && !body.isEmpty();
        if (!validEdge && !validGemini) {
            call.reject("Thiếu thông tin kết nối luồng âm thanh.");
            return;
        }

        requestNotificationPermissionIfNeeded();
        ensureServiceStarted();
        final long requestGen = playbackGeneration.incrementAndGet();
        final String playbackId = requestedPlaybackId != null && !requestedPlaybackId.trim().isEmpty()
            ? requestedPlaybackId.trim()
            : UUID.randomUUID().toString();
        final Map<String, String> headersMap = parseStringHeaders(rawHeaders);
        final String cleanUrl = url != null ? url.trim() : "";
        final String cleanBody = body != null ? body : "";
        final String cleanEdgeSsml = edgeSsml != null ? edgeSsml : "";

        streamExecutor.execute(() -> {
            try {
                if (playbackGeneration.get() != requestGen) {
                    call.resolve(buildStreamOutcomeResult(playbackId, false, true, 0, "", "", "Đã hủy yêu cầu cũ."));
                    return;
                }
                BackgroundReaderService service = waitForServiceInstance();
                if (service == null) {
                    call.reject("Không thể khởi động trình phát nền.");
                    return;
                }
                if (playbackGeneration.get() != requestGen) {
                    call.resolve(buildStreamOutcomeResult(playbackId, false, true, 0, "", "", "Đã hủy yêu cầu cũ."));
                    return;
                }
                BackgroundReaderService.StreamStartOutcome outcome = service.startTtsStreamSync(
                    playbackId,
                    cleanUrl,
                    headersMap,
                    cleanBody,
                    engine,
                    cleanEdgeSsml,
                    edgeTurnsJson,
                    title,
                    subtitle,
                    startTimeMs,
                    transitionPauseMs
                );
                call.resolve(buildStreamOutcomeResult(
                    playbackId,
                    outcome.started,
                    outcome.aborted,
                    outcome.httpStatus,
                    outcome.retryAfterHeader,
                    outcome.errorResponseBody,
                    outcome.errorMessage
                ));
            } catch (Exception error) {
                call.reject("Không thể phát luồng âm thanh nền.", error);
            }
        });
    }

    @PluginMethod
    public void queueNextTtsStream(PluginCall call) {
        String playbackId = call.getString("playbackId");
        String afterPlaybackId = call.getString("afterPlaybackId");
        String engine = "edge".equals(call.getString("engine", "gemini")) ? "edge" : "gemini";
        String url = call.getString("url", "");
        String body = call.getString("body", "");
        String edgeSsml = call.getString("edgeSsml", "");
        JSArray edgeTurnsArr = call.getArray("edgeTurns");
        String edgeTurnsJson = edgeTurnsArr != null ? edgeTurnsArr.toString() : "";
        JSObject rawHeaders = call.getObject("headers");
        String title = call.getString("title", "Kho sách");
        String subtitle = call.getString("subtitle", "Đang phát");

        boolean validEdge = "edge".equals(engine) && edgeSsml != null && !edgeSsml.trim().isEmpty();
        boolean validGemini = "gemini".equals(engine) && url != null && !url.trim().isEmpty() && body != null && !body.isEmpty();
        if (
            playbackId == null ||
            playbackId.trim().isEmpty() ||
            afterPlaybackId == null ||
            afterPlaybackId.trim().isEmpty() ||
            (!validEdge && !validGemini)
        ) {
            JSObject res = buildStreamOutcomeResult(
                playbackId != null ? playbackId.trim() : "",
                false,
                true,
                0,
                "",
                "",
                "Thiếu tham số hàng đợi stream."
            );
            res.put("queued", false);
            call.resolve(res);
            return;
        }

        final long expectedGen = playbackGeneration.get();
        final String cleanPlaybackId = playbackId.trim();
        final String cleanAfterId = afterPlaybackId.trim();
        final String cleanUrl = url != null ? url.trim() : "";
        final String cleanBody = body != null ? body : "";
        final String cleanEdgeSsml = edgeSsml != null ? edgeSsml : "";
        final Map<String, String> headersMap = parseStringHeaders(rawHeaders);
        Integer transitionPauseObj = call.getInt("transitionPauseMs", 0);
        final int transitionPauseMs = transitionPauseObj != null
            ? Math.max(0, Math.min(10000, transitionPauseObj))
            : 0;

        streamExecutor.execute(() -> {
            try {
                if (playbackGeneration.get() != expectedGen) {
                    JSObject res = buildStreamOutcomeResult(cleanPlaybackId, false, true, 0, "", "", "Đã hủy hàng đợi cũ.");
                    res.put("queued", false);
                    call.resolve(res);
                    return;
                }
                BackgroundReaderService service = BackgroundReaderService.getInstance();
                if (service == null) {
                    JSObject res = buildStreamOutcomeResult(cleanPlaybackId, false, true, 0, "", "", "Trình phát nền chưa sẵn sàng.");
                    res.put("queued", false);
                    call.resolve(res);
                    return;
                }
                BackgroundReaderService.StreamStartOutcome outcome = service.queueNextTtsStreamSync(
                    cleanPlaybackId,
                    cleanAfterId,
                    cleanUrl,
                    headersMap,
                    cleanBody,
                    engine,
                    cleanEdgeSsml,
                    edgeTurnsJson,
                    title,
                    subtitle,
                    transitionPauseMs
                );
                JSObject res = buildStreamOutcomeResult(
                    cleanPlaybackId,
                    outcome.started,
                    outcome.aborted,
                    outcome.httpStatus,
                    outcome.retryAfterHeader,
                    outcome.errorResponseBody,
                    outcome.errorMessage
                );
                res.put("queued", outcome.started);
                call.resolve(res);
            } catch (Exception error) {
                JSObject res = buildStreamOutcomeResult(
                    cleanPlaybackId,
                    false,
                    false,
                    0,
                    "",
                    "",
                    error.getMessage() != null ? error.getMessage() : "Không thể nạp trước luồng âm thanh."
                );
                res.put("queued", false);
                call.resolve(res);
            }
        });
    }

    @PluginMethod
    public void cancelTtsStream(PluginCall call) {
        String playbackId = call.getString("playbackId");
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null && playbackId != null && !playbackId.trim().isEmpty()) {
            service.cancelStreamById(playbackId.trim());
        }
        call.resolve();
    }

    @PluginMethod
    public void playOfflineQueue(PluginCall call) {
        String requestedSessionId = call.getString("queueSessionId");
        String requestedInitialPlaybackId = call.getString("initialPlaybackId");
        String folderUri = call.getString("folderUri", "");
        String bookDir = call.getString("bookDir", "");
        String title = call.getString("title", "Kho sách");
        Integer startChunkIndexObj = call.getInt("startChunkIndex", 0);
        int startChunkIndex = startChunkIndexObj != null ? startChunkIndexObj : 0;
        Double startTimeSecObj = call.getDouble("startTimeSec", 0.0);
        int startTimeMs = startTimeSecObj != null && startTimeSecObj > 0.05
            ? (int) Math.round(startTimeSecObj * 1000.0)
            : 0;
        JSArray rawItems = call.getArray("items");

        if (folderUri == null || folderUri.isEmpty() || bookDir == null || bookDir.isEmpty() || rawItems == null) {
            call.reject("Thiếu thông tin danh sách phát AudioBook offline.");
            return;
        }

        final String queueSessionId = requestedSessionId != null && !requestedSessionId.trim().isEmpty()
            ? requestedSessionId.trim()
            : UUID.randomUUID().toString();
        final String initialPlaybackId = requestedInitialPlaybackId != null && !requestedInitialPlaybackId.trim().isEmpty()
            ? requestedInitialPlaybackId.trim()
            : UUID.randomUUID().toString();
        final List<BackgroundReaderService.OfflineQueueItem> parsedItems = parseOfflineQueueItems(rawItems);

        requestNotificationPermissionIfNeeded();
        ensureServiceStarted();
        final long requestGen = playbackGeneration.incrementAndGet();

        executor.execute(() -> {
            try {
                if (playbackGeneration.get() != requestGen) {
                    call.reject("Đã hủy hàng đợi AudioBook cũ.");
                    return;
                }
                BackgroundReaderService service = waitForServiceInstance();
                if (service == null) {
                    throw new IllegalStateException("Không thể khởi động trình phát nền.");
                }
                if (playbackGeneration.get() != requestGen) {
                    call.reject("Đã hủy hàng đợi AudioBook cũ.");
                    return;
                }
                service.startOfflineQueue(
                    queueSessionId,
                    folderUri,
                    bookDir,
                    title,
                    startChunkIndex,
                    startTimeMs,
                    parsedItems,
                    initialPlaybackId
                );

                JSObject result = new JSObject();
                result.put("queueSessionId", queueSessionId);
                result.put("playbackId", initialPlaybackId);
                result.put("chunkIndex", startChunkIndex);
                call.resolve(result);
            } catch (Exception error) {
                call.reject("Không thể phát hàng đợi AudioBook offline.", error);
            }
        });
    }

    @PluginMethod
    public void updateOfflineQueue(PluginCall call) {
        String queueSessionId = call.getString("queueSessionId");
        JSArray rawItems = call.getArray("items");
        if (queueSessionId == null || queueSessionId.trim().isEmpty() || rawItems == null) {
            JSObject result = new JSObject();
            result.put("updated", false);
            call.resolve(result);
            return;
        }

        final String sessionId = queueSessionId.trim();
        final List<BackgroundReaderService.OfflineQueueItem> parsedItems = parseOfflineQueueItems(rawItems);
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.updateOfflineQueueItems(sessionId, parsedItems);
        }
        JSObject result = new JSObject();
        result.put("updated", service != null);
        call.resolve(result);
    }

    @PluginMethod
    public void skipOfflineQueueTo(PluginCall call) {
        String queueSessionId = call.getString("queueSessionId");
        Integer targetIndexObj = call.getInt("chunkIndex", 0);
        int targetIndex = targetIndexObj != null ? targetIndexObj : 0;
        Double startTimeSecObj = call.getDouble("startTimeSec", 0.0);
        int startTimeMs = startTimeSecObj != null && startTimeSecObj > 0.05
            ? (int) Math.round(startTimeSecObj * 1000.0)
            : 0;

        if (queueSessionId == null || queueSessionId.trim().isEmpty()) {
            call.reject("Thiếu mã phiên hàng đợi offline.");
            return;
        }

        final String sessionId = queueSessionId.trim();
        final String requestedPlaybackId = UUID.randomUUID().toString();
        requestNotificationPermissionIfNeeded();
        ensureServiceStarted();
        final long requestGen = playbackGeneration.incrementAndGet();

        executor.execute(() -> {
            try {
                if (playbackGeneration.get() != requestGen) {
                    call.reject("Đã hủy thao tác chuyển đoạn.");
                    return;
                }
                BackgroundReaderService service = waitForServiceInstance();
                if (service == null) {
                    throw new IllegalStateException("Không thể khởi động trình phát nền.");
                }
                if (playbackGeneration.get() != requestGen) {
                    call.reject("Đã hủy thao tác chuyển đoạn.");
                    return;
                }
                service.skipOfflineQueueTo(sessionId, targetIndex, startTimeMs, requestedPlaybackId);
                JSObject result = new JSObject();
                result.put("queueSessionId", sessionId);
                result.put("playbackId", requestedPlaybackId);
                result.put("chunkIndex", targetIndex);
                call.resolve(result);
            } catch (Exception error) {
                call.reject("Không thể chuyển đoạn trong hàng đợi offline.", error);
            }
        });
    }

    @PluginMethod
    public void getPlaybackState(PluginCall call) {
        executor.execute(() -> {
            BackgroundReaderService.PlaybackSnapshot snapshot = BackgroundReaderService.readLatestPlaybackSnapshot();
            JSObject result = new JSObject();
            result.put("state", snapshot.state);
            result.put("playbackId", snapshot.playbackId);
            result.put("queueSessionId", snapshot.queueSessionId);
            result.put("chunkIndex", snapshot.chunkIndex);
            result.put("currentTime", snapshot.currentTimeSec);
            result.put("duration", snapshot.durationSec);
            result.put("durationFinal", snapshot.durationFinal);
            result.put("queueFinished", snapshot.queueFinished);
            result.put("stoppedByUser", snapshot.stoppedByUser);
            if (snapshot.errorMessage != null && !snapshot.errorMessage.isEmpty()) {
                result.put("errorMessage", snapshot.errorMessage);
            }
            if (snapshot.endedPlaybackId != null && !snapshot.endedPlaybackId.isEmpty()) {
                result.put("endedPlaybackId", snapshot.endedPlaybackId);
            }
            call.resolve(result);
        });
    }

    @PluginMethod
    public void pauseAudio(PluginCall call) {
        playbackGeneration.incrementAndGet();
        BackgroundReaderService.clearPendingSessionMetadata();
        executor.execute(() -> {
            BackgroundReaderService service = BackgroundReaderService.getInstance();
            if (service != null) {
                service.pausePlaybackSync();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void resumeAudio(PluginCall call) {
        executor.execute(() -> {
            BackgroundReaderService service = BackgroundReaderService.getInstance();
            if (service == null) {
                JSObject res = new JSObject();
                res.put("resumed", false);
                res.put("state", "idle");
                call.resolve(res);
                return;
            }
            boolean resumed = service.resumePlaybackSync();
            BackgroundReaderService.PlaybackSnapshot snapshot = BackgroundReaderService.readLatestPlaybackSnapshot();
            JSObject res = new JSObject();
            res.put("resumed", resumed);
            res.put("state", snapshot.state);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        String playbackId = call.getString("playbackId");
        Double timeSecObj = call.getDouble("timeSec", 0.0);
        int timeMs = timeSecObj != null && timeSecObj > 0
            ? (int) Math.round(timeSecObj * 1000.0)
            : 0;
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.seekPlayback(playbackId, timeMs);
        }
        call.resolve();
    }

    @PluginMethod
    public void setAmbientBed(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        String preset = call.getString("preset", "vov_piano");
        Integer variationObj = call.getInt("variation", 0);
        Double speakingVolObj = call.getDouble("speakingVolume", 0.07);
        Double pauseVolObj = call.getDouble("pauseVolume", 0.20);
        Integer crossfadeMsObj = call.getInt("crossfadeMs", 1400);
        String playbackPhase = call.getString("playbackPhase", "idle");
        String musicSource = call.getString("musicSource", "synth");
        String localFolderUri = call.getString("localFolderUri", "");
        BackgroundReaderService.updateStaticAmbientConfig(
            enabled,
            preset,
            variationObj != null ? variationObj : 0,
            speakingVolObj != null ? speakingVolObj.floatValue() : 0.07f,
            pauseVolObj != null ? pauseVolObj.floatValue() : 0.20f,
            crossfadeMsObj != null ? crossfadeMsObj : 1400,
            playbackPhase,
            musicSource,
            localFolderUri
        );
        call.resolve();
    }

    @PluginMethod
    public void skipAmbientTrack(PluginCall call) {
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.skipAmbientTrack();
        }
        call.resolve();
    }

    @PluginMethod
    public void ensureDefaultAmbientPack(PluginCall call) {
        final Context appCtx = getContext().getApplicationContext();
        final String downloadUrl = call.getString("downloadUrl", DefaultAmbientPackManager.DEFAULT_PACK_ZIP_URL);
        packExecutor.execute(() -> {
            DefaultAmbientPackManager.PackEnsureOutcome outcome =
                DefaultAmbientPackManager.ensureDefaultPack(appCtx, downloadUrl);
            if (outcome.ready && outcome.downloaded) {
                BackgroundReaderService.notifyDefaultAmbientPackReady();
            }
            JSObject res = new JSObject();
            res.put("ready", outcome.ready);
            res.put("downloaded", outcome.downloaded);
            res.put("trackCount", outcome.trackCount);
            if (!outcome.errorMessage.isEmpty()) {
                res.put("error", outcome.errorMessage);
            }
            call.resolve(res);
        });
    }

    @PluginMethod
    public void stopSession(PluginCall call) {
        playbackGeneration.incrementAndGet();
        BackgroundReaderService.clearPendingSessionMetadata();
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.stopPlaybackAndService();
        } else {
            Context context = getContext();
            context.stopService(new Intent(context, BackgroundReaderService.class));
        }
        call.resolve();
    }

    @PluginMethod
    public void getLastOfflinePosition(PluginCall call) {
        String folderUri = call.getString("folderUri", "");
        String bookDir = call.getString("bookDir", "");
        BackgroundReaderService.PersistedOfflinePosition saved =
            BackgroundReaderService.readOfflinePositionFromPrefs(getContext(), folderUri, bookDir);
        JSObject result = new JSObject();
        result.put("exists", saved.exists);
        if (saved.exists) {
            result.put("chunkIndex", saved.chunkIndex);
            result.put("timeSec", saved.timeSec);
            if (saved.durationSec > 0.0) {
                result.put("durationSec", saved.durationSec);
            }
            result.put("completed", saved.completed);
            result.put("updatedAt", saved.updatedAt);
        }
        call.resolve(result);
    }

    @PluginMethod
    public void getAllOfflinePositions(PluginCall call) {
        executor.execute(() -> {
            List<BackgroundReaderService.PersistedOfflinePositionEntry> entries =
                BackgroundReaderService.readAllOfflinePositionsFromPrefs(getContext());
            JSArray positions = new JSArray();
            for (BackgroundReaderService.PersistedOfflinePositionEntry entry : entries) {
                JSObject obj = new JSObject();
                obj.put("folderUri", entry.folderUri);
                obj.put("bookDir", entry.bookDir);
                obj.put("chunkIndex", entry.chunkIndex);
                obj.put("timeSec", entry.timeSec);
                if (entry.durationSec > 0.0) {
                    obj.put("durationSec", entry.durationSec);
                }
                obj.put("completed", entry.completed);
                obj.put("updatedAt", entry.updatedAt);
                positions.put(obj);
            }
            JSObject result = new JSObject();
            result.put("positions", positions);
            call.resolve(result);
        });
    }

    @PluginMethod
    public void clearLastOfflinePosition(PluginCall call) {
        String folderUri = call.getString("folderUri", "");
        String bookDir = call.getString("bookDir", "");
        BackgroundReaderService.clearOfflinePositionInPrefs(getContext(), folderUri, bookDir);
        call.resolve();
    }

    @PluginMethod
    public void startAudioBookDownloadNotification(PluginCall call) {
        requestNotificationPermissionIfNeeded();
        updateAudioBookDownloadNotification(call);
    }

    @PluginMethod
    public void updateAudioBookDownloadNotification(PluginCall call) {
        String title = call.getString("title", "AudioBook");
        Integer completed = call.getInt("completedChunks", 0);
        Integer total = call.getInt("totalChunks", 0);
        Integer percent = call.getInt("percent", 0);
        Integer chunkIndex = call.getInt("currentChunkIndex", -1);
        Integer chunkPercent = call.getInt("currentChunkPercent", 0);
        AudioBookDownloadService.update(
            getContext(),
            title,
            completed != null ? completed : 0,
            total != null ? total : 0,
            percent != null ? percent : 0,
            chunkIndex != null ? chunkIndex : -1,
            chunkPercent != null ? chunkPercent : 0
        );
        call.resolve();
    }

    @PluginMethod
    public void stopAudioBookDownloadNotification(PluginCall call) {
        AudioBookDownloadService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void setSleepTimer(PluginCall call) {
        long durationMs = call.getLong("durationMs", 0L);
        long targetEndTimeMs = call.getLong("targetEndTimeMs", 0L);
        if (durationMs <= 0L && targetEndTimeMs > 0L) {
            durationMs = Math.max(1000L, targetEndTimeMs - System.currentTimeMillis());
        }
        if (durationMs <= 0L) {
            call.reject("durationMs must be positive");
            return;
        }
        if (targetEndTimeMs <= 0L) {
            targetEndTimeMs = System.currentTimeMillis() + durationMs;
        }
        sleepTimerSessionToken += 1L;
        mainHandler.removeCallbacks(sleepTimerFallbackExitRunnable);
        BackgroundReaderService.setSleepTimerStatic(getContext(), durationMs, targetEndTimeMs);
        schedulePluginSleepTimerAlarm(durationMs);

        JSObject res = new JSObject();
        res.put("active", true);
        res.put("targetEndTimeMs", targetEndTimeMs);
        call.resolve(res);
    }

    @PluginMethod
    public void cancelSleepTimer(PluginCall call) {
        sleepTimerSessionToken += 1L;
        mainHandler.removeCallbacks(sleepTimerFallbackExitRunnable);
        cancelPluginSleepTimerAlarm();
        BackgroundReaderService.cancelSleepTimerStatic(getContext());

        JSObject res = new JSObject();
        res.put("active", false);
        call.resolve(res);
    }

    @PluginMethod
    public void getSleepTimerState(PluginCall call) {
        JSObject res = new JSObject();
        boolean active = BackgroundReaderService.isSleepTimerActive();
        res.put("active", active);
        res.put("targetEndTimeMs", active ? BackgroundReaderService.getSleepTimerTargetWallMs() : 0L);
        call.resolve(res);
    }

    private PendingIntent buildPluginSleepTimerPendingIntent() {
        Context appContext = getContext().getApplicationContext();
        Intent intent = new Intent(ACTION_SLEEP_TIMER_ALARM);
        intent.setPackage(appContext.getPackageName());
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(appContext, SLEEP_TIMER_PLUGIN_REQUEST_CODE, intent, flags);
    }

    private void schedulePluginSleepTimerAlarm(long durationMs) {
        try {
            Context appContext = getContext().getApplicationContext();
            AlarmManager alarmManager = (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
            if (alarmManager == null) return;
            long triggerAtElapsed = SystemClock.elapsedRealtime() + Math.max(1000L, durationMs);
            PendingIntent pi = buildPluginSleepTimerPendingIntent();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (alarmManager.canScheduleExactAlarms()) {
                    alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi);
                } else {
                    alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi);
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi);
            } else {
                alarmManager.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAtElapsed, pi);
            }
        } catch (SecurityException se) {
            try {
                Context appContext = getContext().getApplicationContext();
                AlarmManager alarmManager = (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
                if (alarmManager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    long triggerAtElapsed = SystemClock.elapsedRealtime() + Math.max(1000L, durationMs);
                    alarmManager.setAndAllowWhileIdle(
                        AlarmManager.ELAPSED_REALTIME_WAKEUP,
                        triggerAtElapsed,
                        buildPluginSleepTimerPendingIntent()
                    );
                }
            } catch (Exception ignored) {
            }
        } catch (Exception ignored) {
        }
    }

    private void cancelPluginSleepTimerAlarm() {
        try {
            Context appContext = getContext().getApplicationContext();
            AlarmManager alarmManager = (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                alarmManager.cancel(buildPluginSleepTimerPendingIntent());
            }
        } catch (Exception ignored) {
        }
    }

    private void handleNativeSleepTimerExpired() {
        long token = sleepTimerSessionToken;
        if (sleepTimerLastExpiredToken == token) {
            return;
        }
        sleepTimerLastExpiredToken = token;
        cancelPluginSleepTimerAlarm();
        BackgroundReaderService.cancelSleepTimerStatic(getContext());

        extendWebViewBackgroundGrace();
        syncWebViewBackgroundKeepAlive(true);

        JSObject payload = new JSObject();
        payload.put("expiredAt", System.currentTimeMillis());
        notifyListeners("sleepTimerExpired", payload);

        mainHandler.removeCallbacks(sleepTimerFallbackExitRunnable);
        mainHandler.postDelayed(sleepTimerFallbackExitRunnable, SLEEP_TIMER_FALLBACK_EXIT_DELAY_MS);
    }

    @PermissionCallback
    private void notificationsPermsCallback(PluginCall call) {
        if (call != null && getPermissionState("notifications") == PermissionState.GRANTED) {
            BackgroundReaderService service = BackgroundReaderService.getInstance();
            if (service != null) {
                service.updateSessionState(null, null, null);
            }
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (notificationPromptAttempted) return;
        notificationPromptAttempted = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                try {
                    if (getActivity() != null) {
                        getActivity().runOnUiThread(() -> {
                            try {
                                getActivity().requestPermissions(
                                    new String[] { Manifest.permission.POST_NOTIFICATIONS },
                                    4109
                                );
                            } catch (Exception ignored) {
                            }
                        });
                    }
                } catch (Exception ignored) {
                }
            }
        }
    }

    private void ensureServiceStarted() {
        Context context = getContext();
        Intent intent = new Intent(context, BackgroundReaderService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ContextCompat.startForegroundService(context, intent);
        } else {
            context.startService(intent);
        }
    }

    private BackgroundReaderService waitForServiceInstance() {
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        for (int attempt = 0; service == null && attempt < 40; attempt++) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
                break;
            }
            service = BackgroundReaderService.getInstance();
        }
        return service;
    }

    private static List<BackgroundReaderService.OfflineQueueItem> parseOfflineQueueItems(JSArray rawItems) {
        List<BackgroundReaderService.OfflineQueueItem> parsed = new ArrayList<>();
        if (rawItems == null) {
            return parsed;
        }
        for (int i = 0; i < rawItems.length(); i++) {
            JSONObject obj = rawItems.optJSONObject(i);
            if (obj == null) continue;
            int index = obj.optInt("index", i);
            String filePath = obj.optString("filePath", "");
            String subtitle = obj.optString("subtitle", "");
            long durationMs = obj.optLong("durationMs", 0L);
            int pauseAfterMs = obj.has("pauseAfterMs") ? obj.optInt("pauseAfterMs", 500) : 500;
            parsed.add(new BackgroundReaderService.OfflineQueueItem(index, filePath, subtitle, durationMs, pauseAfterMs));
        }
        return parsed;
    }

    private static void deleteFileQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private static String extensionForMimeType(String mimeType) {
        if (mimeType == null) return ".wav";
        String lower = mimeType.toLowerCase();
        if (lower.contains("mpeg") || lower.contains("mp3")) return ".mp3";
        if (lower.contains("ogg")) return ".ogg";
        if (lower.contains("aac") || lower.contains("mp4") || lower.contains("m4a")) return ".m4a";
        if (lower.contains("flac")) return ".flac";
        return ".wav";
    }

    private static Map<String, String> parseStringHeaders(@androidx.annotation.Nullable JSObject rawHeaders) {
        Map<String, String> headers = new HashMap<>();
        if (rawHeaders == null) return headers;
        Iterator<String> keys = rawHeaders.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (key == null || key.trim().isEmpty()) continue;
            String value = rawHeaders.optString(key, "");
            if (!value.isEmpty()) {
                headers.put(key.trim(), value);
            }
        }
        return headers;
    }

    private static JSObject buildStreamOutcomeResult(
        String playbackId,
        boolean started,
        boolean aborted,
        int status,
        String retryAfterHeader,
        String responseBody,
        String errorMessage
    ) {
        JSObject res = new JSObject();
        res.put("playbackId", playbackId);
        res.put("started", started);
        res.put("aborted", aborted);
        if (status > 0) {
            res.put("status", status);
        }
        if (retryAfterHeader != null && !retryAfterHeader.isEmpty()) {
            res.put("retryAfterHeader", retryAfterHeader);
        }
        if (responseBody != null && !responseBody.isEmpty()) {
            res.put("responseBody", responseBody);
        }
        if (errorMessage != null && !errorMessage.isEmpty()) {
            res.put("errorMessage", errorMessage);
        }
        return res;
    }

    private boolean isWebViewKeepAliveNeeded() {
        return BackgroundReaderService.isAnyBackgroundPlaybackActive()
            || SystemClock.elapsedRealtime() < webViewGraceUntilElapsedMs;
    }

    private void extendWebViewBackgroundGrace() {
        webViewGraceUntilElapsedMs = SystemClock.elapsedRealtime() + WEBVIEW_PAUSE_GRACE_MS;
        mainHandler.removeCallbacks(releaseWebViewKeepAliveRunnable);
        mainHandler.postDelayed(releaseWebViewKeepAliveRunnable, WEBVIEW_PAUSE_GRACE_MS + 150L);
        syncWebViewBackgroundKeepAlive(true);
    }

    private void syncWebViewBackgroundKeepAlive(boolean forceResumeIfActive) {
        boolean needed = isWebViewKeepAliveNeeded();
        if (!needed && !webViewBackgroundKeepAliveActive) {
            return;
        }
        if (needed && webViewBackgroundKeepAliveActive && !forceResumeIfActive) {
            return;
        }
        Bridge currentBridge = getBridge();
        if (currentBridge == null) {
            return;
        }
        WebView webView = currentBridge.getWebView();
        if (webView == null) {
            return;
        }
        webView.post(() -> {
            boolean keepImportant = isWebViewKeepAliveNeeded();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    webView.setRendererPriorityPolicy(
                        keepImportant ? WebView.RENDERER_PRIORITY_IMPORTANT : WebView.RENDERER_PRIORITY_BOUND,
                        !keepImportant
                    );
                } catch (Exception ignored) {
                }
            }
            if (keepImportant && (isUiPaused || forceResumeIfActive)) {
                try {
                    webView.onResume();
                    webView.resumeTimers();
                } catch (Exception ignored) {
                }
            }
            webViewBackgroundKeepAliveActive = keepImportant;
        });
    }

    @Override
    protected void handleOnStart() {
        super.handleOnStart();
        isUiPaused = false;
        syncWebViewBackgroundKeepAlive(false);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        isUiPaused = false;
        syncWebViewBackgroundKeepAlive(false);
    }

    @Override
    protected void handleOnPause() {
        isUiPaused = true;
        super.handleOnPause();
        if (isWebViewKeepAliveNeeded()) {
            lastBackgroundResumePulseMs = System.currentTimeMillis();
            syncWebViewBackgroundKeepAlive(true);
        }
    }

    @Override
    protected void handleOnStop() {
        isUiPaused = true;
        super.handleOnStop();
        if (isWebViewKeepAliveNeeded()) {
            lastBackgroundResumePulseMs = System.currentTimeMillis();
            syncWebViewBackgroundKeepAlive(true);
        }
    }

    @Override
    protected void handleOnDestroy() {
        isUiPaused = true;
        webViewGraceUntilElapsedMs = 0L;
        webViewBackgroundKeepAliveActive = false;
        mainHandler.removeCallbacks(releaseWebViewKeepAliveRunnable);
        mainHandler.removeCallbacks(sleepTimerFallbackExitRunnable);
        if (sleepTimerReceiverRegistered) {
            try {
                getContext().getApplicationContext().unregisterReceiver(sleepTimerAlarmReceiver);
            } catch (Exception ignored) {
            }
            sleepTimerReceiverRegistered = false;
        }
        BackgroundReaderService.setListener(null);
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.stopPlaybackAndService();
        }
        executor.shutdownNow();
        streamExecutor.shutdownNow();
        packExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
