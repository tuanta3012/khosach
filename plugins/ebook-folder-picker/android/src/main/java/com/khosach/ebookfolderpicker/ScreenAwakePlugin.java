package com.khosach.ebookfolderpicker;

import android.app.Activity;
import android.view.WindowManager;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ScreenAwake")
public class ScreenAwakePlugin extends Plugin {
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
}

