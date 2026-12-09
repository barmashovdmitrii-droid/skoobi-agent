package com.skoobi.phone;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Starts the service after boot, after an app update, and on the
 * com.skoobi.phone.CHECK broadcast (a "check now" anyone may send: it only
 * starts Skoobi if it should run and does not).
 *
 * On Rokid Station the boot start comes from MEDIA_MOUNTED: the firmware drops
 * BOOT_COMPLETED for apps missing from its allowlist.
 */
public final class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        Log.i(Userland.TAG, "trigger: " + intent.getAction());
        if (new Userland(context).held()) {
            return; // the owner stopped Skoobi; only START or the app's button brings it back
        }
        SkoobiService.start(context, SkoobiService.ACTION_CHECK);
    }
}
