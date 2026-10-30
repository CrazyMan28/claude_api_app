package com.crazyman28.forge;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.PowerManager;

import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** JS bridge for the background notification service (window.forge.mobile.notifications). */
@CapacitorPlugin(
        name = "ForgeNotify",
        permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class ForgeNotifyPlugin extends Plugin {

    @Override
    public void load() {
        ForgeNotifyService.createChannels(getContext());
    }

    private String permission() {
        if (NotificationManagerCompat.from(getContext()).areNotificationsEnabled()) return "granted";
        if (Build.VERSION.SDK_INT >= 33) {
            PermissionState s = getPermissionState("notifications");
            if (s == PermissionState.PROMPT || s == PermissionState.PROMPT_WITH_RATIONALE) return "prompt";
        }
        return "denied";
    }

    /** Save this phone's pairing for the service and start it. */
    @PluginMethod
    public void start(PluginCall call) {
        String base = call.getString("base");
        String token = call.getString("token");
        if (base == null || token == null || !base.startsWith("http")) {
            call.reject("base and token are required");
            return;
        }
        SharedPreferences p = getContext().getSharedPreferences(ForgeNotifyService.PREFS, Context.MODE_PRIVATE);
        boolean changed = !base.equals(p.getString("base", null)) || !token.equals(p.getString("token", null));
        SharedPreferences.Editor e = p.edit().putString("base", base).putString("token", token);
        if (changed) e.putLong("seq", 0);
        e.apply();
        ForgeNotifyService.start(getContext());
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().getSharedPreferences(ForgeNotifyService.PREFS, Context.MODE_PRIVATE).edit().clear().apply();
        getContext().stopService(new Intent(getContext(), ForgeNotifyService.class));
        NotificationManagerCompat.from(getContext()).cancelAll();
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = new JSObject();
        r.put("permission", permission());
        r.put("running", ForgeNotifyService.running);
        r.put("configured", ForgeNotifyService.configured(getContext()));
        r.put("lastError", ForgeNotifyService.lastError);
        r.put("lastPollAt", ForgeNotifyService.lastPollAt);
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        r.put("batteryOptimized", pm != null && !pm.isIgnoringBatteryOptimizations(getContext().getPackageName()));
        call.resolve(r);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && !"granted".equals(permission())) {
            requestPermissionForAlias("notifications", call, "afterPermission");
            return;
        }
        JSObject r = new JSObject();
        r.put("permission", permission());
        call.resolve(r);
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        JSObject r = new JSObject();
        r.put("permission", permission());
        call.resolve(r);
    }
}
