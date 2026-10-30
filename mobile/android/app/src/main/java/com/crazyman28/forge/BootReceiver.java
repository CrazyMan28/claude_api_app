package com.crazyman28.forge;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Restarts the background notification connection after a reboot or an app update (if paired). */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) return;
        if (!ForgeNotifyService.configured(context)) return;
        try {
            ForgeNotifyService.start(context);
        } catch (RuntimeException e) {
            // Android may refuse background starts in some states; the app restarts it when opened
        }
    }
}
