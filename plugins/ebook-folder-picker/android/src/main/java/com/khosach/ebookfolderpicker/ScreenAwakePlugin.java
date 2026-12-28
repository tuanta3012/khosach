package com.khosach.ebookfolderpicker;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ScreenAwake")
public class ScreenAwakePlugin extends Plugin {
    private static final int DEFAULT_STATUS_BAR_COLOR = Color.parseColor("#110F0D");

    private boolean lightsOutActive = false;
    private boolean hasSavedWindowState = false;
    private int savedStatusBarColor = DEFAULT_STATUS_BAR_COLOR;
    private int savedNavigationBarColor = Color.TRANSPARENT;
    private boolean savedStatusBarContrastEnforced = false;
    private boolean savedNavigationBarContrastEnforced = false;
    private boolean savedLightStatusBars = false;
    private boolean savedLightNavigationBars = false;
    private Drawable savedDecorBackground = null;
    private Runnable pendingRestoreInsetsRunnable = null;

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (!lightsOutActive) return;
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) return;
        activity.runOnUiThread(() -> {
            if (lightsOutActive && !activity.isFinishing()) {
                applyLightsOutWindowState(activity);
            }
        });
    }

    @PluginMethod
    public void setEnabled(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("Missing required enabled value.");
            return;
        }

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Android activity is unavailable.");
            return;
        }

        activity.runOnUiThread(() -> {
            if (activity.isFinishing()) {
                call.reject("Android activity is finishing.");
                return;
            }

            if (enabled) {
                activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setBrightness(PluginCall call) {
        Double rawBrightness = call.getDouble("brightness");
        if (rawBrightness == null) {
            call.reject("Missing required brightness value.");
            return;
        }

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Android activity is unavailable.");
            return;
        }

        final float targetBrightness = rawBrightness < 0
            ? WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            : Math.max(0.0f, Math.min(1.0f, rawBrightness.floatValue()));

        activity.runOnUiThread(() -> {
            if (activity.isFinishing()) {
                call.reject("Android activity is finishing.");
                return;
            }

            WindowManager.LayoutParams params = activity.getWindow().getAttributes();
            params.screenBrightness = targetBrightness;
            activity.getWindow().setAttributes(params);
            if (targetBrightness >= 0.0f && targetBrightness <= 0.01f) {
                activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setLightsOut(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("Missing required enabled value.");
            return;
        }

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Android activity is unavailable.");
            return;
        }

        activity.runOnUiThread(() -> {
            if (activity.isFinishing()) {
                call.reject("Android activity is finishing.");
                return;
            }

            cancelPendingRestore(activity.getWindow().getDecorView());
            if (enabled) {
                captureWindowStateIfNeeded(activity);
                lightsOutActive = true;
                applyLightsOutWindowState(activity);
            } else {
                lightsOutActive = false;
                restoreWindowState(activity);
            }
            call.resolve();
        });
    }

    @PluginMethod
    @SuppressWarnings("deprecation")
    public void setSystemBars(PluginCall call) {
        final String rawStatusColor = call.getString("statusBarColor");
        final String rawNavColor = call.getString("navigationBarColor");
        final Boolean lightStatusBars = call.getBoolean("lightStatusBars");
        final Boolean lightNavigationBars = call.getBoolean("lightNavigationBars");

        final Integer parsedStatusColor;
        final Integer parsedNavColor;
        try {
            parsedStatusColor = parseSystemBarColor(rawStatusColor);
            parsedNavColor = parseSystemBarColor(rawNavColor);
        } catch (IllegalArgumentException ex) {
            call.reject("Invalid system bar color provided.");
            return;
        }

        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Android activity is unavailable.");
            return;
        }

        activity.runOnUiThread(() -> {
            if (activity.isFinishing()) {
                call.reject("Android activity is finishing.");
                return;
            }

            if (lightsOutActive) {
                hasSavedWindowState = true;
                if (parsedStatusColor != null) {
                    savedStatusBarColor = parsedStatusColor;
                }
                if (parsedNavColor != null) {
                    savedNavigationBarColor = parsedNavColor;
                }
                if (lightStatusBars != null) {
                    savedLightStatusBars = lightStatusBars;
                }
                if (lightNavigationBars != null) {
                    savedLightNavigationBars = lightNavigationBars;
                }
                savedStatusBarContrastEnforced = false;
                savedNavigationBarContrastEnforced = false;
                call.resolve();
                return;
            }

            Window window = activity.getWindow();
            View decorView = window.getDecorView();

            window.clearFlags(
                WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                    | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION
            );
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);

            if (parsedStatusColor != null) {
                window.setStatusBarColor(parsedStatusColor);
            }
            if (parsedNavColor != null) {
                window.setNavigationBarColor(parsedNavColor);
                if (parsedNavColor != Color.TRANSPARENT) {
                    decorView.setBackgroundColor(parsedNavColor);
                }
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(false);
                window.setNavigationBarContrastEnforced(false);
            }

            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                if (lightStatusBars != null) {
                    controller.setAppearanceLightStatusBars(lightStatusBars);
                }
                if (lightNavigationBars != null) {
                    controller.setAppearanceLightNavigationBars(lightNavigationBars);
                }
            }

            call.resolve();
        });
    }

    private Integer parseSystemBarColor(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return null;
        }
        String normalized = raw.trim();
        if ("transparent".equalsIgnoreCase(normalized)) {
            return Color.TRANSPARENT;
        }
        return Color.parseColor(normalized);
    }

    private void cancelPendingRestore(View decorView) {
        if (pendingRestoreInsetsRunnable != null) {
            decorView.removeCallbacks(pendingRestoreInsetsRunnable);
            pendingRestoreInsetsRunnable = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void captureWindowStateIfNeeded(Activity activity) {
        if (hasSavedWindowState || lightsOutActive) return;
        Window window = activity.getWindow();
        View decorView = window.getDecorView();

        int currentStatusBarColor = window.getStatusBarColor();
        savedStatusBarColor = currentStatusBarColor == Color.BLACK
            ? DEFAULT_STATUS_BAR_COLOR
            : currentStatusBarColor;
        savedNavigationBarColor = window.getNavigationBarColor();
        savedDecorBackground = decorView.getBackground();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            savedStatusBarContrastEnforced = window.isStatusBarContrastEnforced();
            savedNavigationBarContrastEnforced = window.isNavigationBarContrastEnforced();
        }
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
        if (controller != null) {
            savedLightStatusBars = controller.isAppearanceLightStatusBars();
            savedLightNavigationBars = controller.isAppearanceLightNavigationBars();
        }
        hasSavedWindowState = true;
    }

    @SuppressWarnings("deprecation")
    private void applyLightsOutWindowState(Activity activity) {
        Window window = activity.getWindow();
        View decorView = window.getDecorView();

        // Giữ nguyên decorFitsSystemWindows và layoutInDisplayCutoutMode để WebView không bị
        // trượt lên vùng tai thỏ hoặc làm lệch env(safe-area-inset-top) khi bật lại đèn.
        window.clearFlags(
            WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION
        );
        window.addFlags(
            WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS
                | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        );
        window.setStatusBarColor(Color.BLACK);
        window.setNavigationBarColor(Color.BLACK);
        decorView.setBackgroundColor(Color.BLACK);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }

        WindowManager.LayoutParams params = window.getAttributes();
        params.screenBrightness = 0.0f;
        window.setAttributes(params);

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
        if (controller != null) {
            controller.setSystemBarsBehavior(
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            );
            controller.setAppearanceLightStatusBars(false);
            controller.setAppearanceLightNavigationBars(false);
            controller.hide(WindowInsetsCompat.Type.systemBars());
        }
    }

    private void reapplyInsets(Activity activity, View decorView) {
        if (activity.isFinishing() || lightsOutActive) return;
        decorView.requestLayout();
        ViewCompat.requestApplyInsets(decorView);
        final View contentView = activity.findViewById(android.R.id.content);
        if (contentView != null) {
            contentView.requestLayout();
            ViewCompat.requestApplyInsets(contentView);
        }
    }

    @SuppressWarnings("deprecation")
    private void restoreWindowState(Activity activity) {
        Window window = activity.getWindow();
        View decorView = window.getDecorView();
        WindowManager.LayoutParams params = window.getAttributes();

        window.clearFlags(
            WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION
        );
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);

        if (hasSavedWindowState) {
            decorView.setBackground(savedDecorBackground);
            window.setStatusBarColor(
                savedStatusBarColor == Color.BLACK ? DEFAULT_STATUS_BAR_COLOR : savedStatusBarColor
            );
            window.setNavigationBarColor(savedNavigationBarColor);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(savedStatusBarContrastEnforced);
                window.setNavigationBarContrastEnforced(savedNavigationBarContrastEnforced);
            }
        } else {
            window.setStatusBarColor(DEFAULT_STATUS_BAR_COLOR);
        }
        params.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
        window.setAttributes(params);

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
        if (controller != null) {
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_DEFAULT);
            if (hasSavedWindowState) {
                controller.setAppearanceLightStatusBars(savedLightStatusBars);
                controller.setAppearanceLightNavigationBars(savedLightNavigationBars);
            } else {
                controller.setAppearanceLightStatusBars(false);
            }
            controller.show(WindowInsetsCompat.Type.systemBars());
        }

        reapplyInsets(activity, decorView);
        decorView.post(() -> reapplyInsets(activity, decorView));
        pendingRestoreInsetsRunnable = () -> {
            pendingRestoreInsetsRunnable = null;
            reapplyInsets(activity, decorView);
        };
        decorView.postDelayed(pendingRestoreInsetsRunnable, 250L);

        hasSavedWindowState = false;
        savedDecorBackground = null;
    }
}
