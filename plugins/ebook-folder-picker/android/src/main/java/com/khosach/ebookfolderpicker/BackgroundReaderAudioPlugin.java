package com.khosach.ebookfolderpicker;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Base64;
import androidx.core.content.ContextCompat;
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
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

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
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile boolean notificationPromptAttempted = false;

    @Override
    public void load() {
        super.load();
        BackgroundReaderService.setListener(new BackgroundReaderService.Listener() {
            @Override
            public void onPlaybackProgress(String playbackId, double currentTimeSec, double durationSec) {
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                payload.put("currentTime", currentTimeSec);
                payload.put("duration", durationSec);
                notifyListeners("playbackProgress", payload);
            }

            @Override
            public void onPlaybackEnded(String playbackId) {
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                notifyListeners("playbackEnded", payload);
            }

            @Override
            public void onPlaybackError(String playbackId, String message) {
                JSObject payload = new JSObject();
                payload.put("playbackId", playbackId);
                payload.put("message", message);
                notifyListeners("playbackError", payload);
            }

            @Override
            public void onMediaAction(String action) {
                JSObject payload = new JSObject();
                payload.put("action", action);
                notifyListeners("mediaAction", payload);
            }
        });
    }

    @PluginMethod
    public void startSession(PluginCall call) {
        String title = call.getString("title", "Kho sách");
        String subtitle = call.getString("subtitle", "Đang chuẩn bị trình đọc sách");
        String state = call.getString("state", "loading");
        requestNotificationPermissionIfNeeded();
        ensureServiceStarted();
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.updateSessionState(title, subtitle, state);
        }
        call.resolve();
    }

    @PluginMethod
    public void updateMetadata(PluginCall call) {
        String title = call.getString("title");
        String subtitle = call.getString("subtitle");
        String state = call.getString("state");
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.updateSessionState(title, subtitle, state);
        }
        call.resolve();
    }

    @PluginMethod
    public void playAudio(PluginCall call) {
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

        executor.execute(() -> {
            File tempFile = null;
            try {
                byte[] audioBytes = Base64.decode(base64Audio, Base64.DEFAULT);
                String extension = extensionForMimeType(mimeType);
                tempFile = File.createTempFile("khosach-tts-", extension, getContext().getCacheDir());
                try (FileOutputStream out = new FileOutputStream(tempFile)) {
                    out.write(audioBytes);
                    out.flush();
                }

                String playbackId = UUID.randomUUID().toString();
                BackgroundReaderService service = waitForServiceInstance();
                if (service == null) {
                    throw new IllegalStateException("Không thể khởi động trình phát nền.");
                }
                service.playFile(playbackId, tempFile.getAbsolutePath(), title, subtitle, startTimeMs);

                JSObject result = new JSObject();
                result.put("playbackId", playbackId);
                call.resolve(result);
            } catch (Exception error) {
                if (tempFile != null && tempFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tempFile.delete();
                }
                call.reject("Không thể phát âm thanh nền.", error);
            }
        });
    }

    @PluginMethod
    public void pauseAudio(PluginCall call) {
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.pausePlayback();
        }
        call.resolve();
    }

    @PluginMethod
    public void resumeAudio(PluginCall call) {
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.resumePlayback();
        }
        call.resolve();
    }

    @PluginMethod
    public void stopSession(PluginCall call) {
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.stopPlaybackAndService();
        } else {
            Context context = getContext();
            context.stopService(new Intent(context, BackgroundReaderService.class));
        }
        call.resolve();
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

    private static String extensionForMimeType(String mimeType) {
        if (mimeType == null) return ".wav";
        String lower = mimeType.toLowerCase();
        if (lower.contains("mpeg") || lower.contains("mp3")) return ".mp3";
        if (lower.contains("ogg")) return ".ogg";
        if (lower.contains("aac") || lower.contains("mp4") || lower.contains("m4a")) return ".m4a";
        if (lower.contains("flac")) return ".flac";
        return ".wav";
    }

    @Override
    protected void handleOnDestroy() {
        BackgroundReaderService.setListener(null);
        BackgroundReaderService service = BackgroundReaderService.getInstance();
        if (service != null) {
            service.stopPlaybackAndService();
        }
        executor.shutdownNow();
        super.handleOnDestroy();
    }
}
