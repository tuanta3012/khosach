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
    private boolean lightsOutActive = false;
    private boolean hasSavedWindowState = false;
    private int savedStatusBarColor = Color.TRANSPARENT;
    private int savedNavigationBarColor = Color.TRANSPARENT;
    private int savedSystemUiVisibility = 0;
    private int savedDisplayCutoutMode = 0;
    private boolean savedStatusBarContrastEnforced = false;
    private boolean savedNavigationBarContrastEnforced = false;
    private boolean savedLightStatusBars = false;
    private boolean savedLightNavigationBars = false;
    private Drawable savedDecorBackground = null;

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

    @SuppressWarnings("deprecation")
    private void captureWindowStateIfNeeded(Activity activity) {
        if (hasSavedWindowState) return;
        Window window = activity.getWindow();
        View decorView = window.getDecorView();
        WindowManager.LayoutParams params = window.getAttributes();

        savedStatusBarColor = window.getStatusBarColor();
        savedNavigationBarColor = window.getNavigationBarColor();
        savedSystemUiVisibility = decorView.getSystemUiVisibility();
        savedDecorBackground = decorView.getBackground();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            savedDisplayCutoutMode = params.layoutInDisplayCutoutMode;
        }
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

        WindowCompat.setDecorFitsSystemWindows(window, false);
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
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
        ViewCompat.requestApplyInsets(decorView);
    }

    @SuppressWarnings("deprecation")
    private void restoreWindowState(Activity activity) {
        Window window = activity.getWindow();
        View decorView = window.getDecorView();
        WindowManager.LayoutParams params = window.getAttributes();

        WindowCompat.setDecorFitsSystemWindows(window, true);
        if (hasSavedWindowState) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                decorView.setSystemUiVisibility(savedSystemUiVisibility);
            }
            decorView.setBackground(savedDecorBackground);
            window.setStatusBarColor(savedStatusBarColor);
            window.setNavigationBarColor(savedNavigationBarColor);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                params.layoutInDisplayCutoutMode = savedDisplayCutoutMode;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(savedStatusBarContrastEnforced);
                window.setNavigationBarContrastEnforced(savedNavigationBarContrastEnforced);
            }
        }
        params.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
        window.setAttributes(params);

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
        if (controller != null) {
            controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_DEFAULT);
            if (hasSavedWindowState) {
                controller.setAppearanceLightStatusBars(savedLightStatusBars);
                controller.setAppearanceLightNavigationBars(savedLightNavigationBars);
            }
            controller.show(WindowInsetsCompat.Type.systemBars());
        }
        decorView.requestLayout();
        ViewCompat.requestApplyInsets(decorView);
        final View contentView = activity.findViewById(android.R.id.content);
        if (contentView != null) {
            contentView.requestLayout();
            ViewCompat.requestApplyInsets(contentView);
        }
        decorView.post(() -> {
            if (activity.isFinishing() || lightsOutActive) return;
            WindowCompat.setDecorFitsSystemWindows(window, true);
            decorView.requestLayout();
            ViewCompat.requestApplyInsets(decorView);
            if (contentView != null) {
                contentView.requestLayout();
                ViewCompat.requestApplyInsets(contentView);
            }
        });
        hasSavedWindowState = false;
        savedDecorBackground = null;
    }
}
