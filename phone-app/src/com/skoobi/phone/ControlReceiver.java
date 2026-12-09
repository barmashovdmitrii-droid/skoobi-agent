package com.skoobi.phone;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.util.Log;

/**
 * Start, stop and restart from outside the app (com.skoobi.phone.START / STOP
 * / RESTART), for the owner's tools such as adb. The manifest lets only
 * senders holding DUMP use it, so other apps cannot stop Skoobi. STOP holds
 * Skoobi off until START or the start button in the app, across reboots;
 * RESTART stops a running Skoobi and starts it again, and leaves a held one
 * off.
 *
 * A build that can be debugged also takes com.skoobi.phone.LAB with the extra
 * "script", a file in Ubuntu's /tmp: the app runs it in Ubuntu (Userland.lab).
 * Such a build already gives adb the app's files through run-as, so this opens
 * nothing new; a release build ignores it. The same goes for
 * com.skoobi.phone.GOOGLE_IMPORT with the extra "name": the app loads the
 * Google settings file with that name from the Download folder, as the button
 * in the card "Google" does (Google.importFile).
 */
public final class ControlReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        Log.i(Userland.TAG, "control: " + action);
        if ("com.skoobi.phone.STOP".equals(action)) {
            SkoobiService.start(context, SkoobiService.ACTION_STOP);
        } else if ("com.skoobi.phone.START".equals(action)) {
            SkoobiService.start(context, SkoobiService.ACTION_START);
        } else if ("com.skoobi.phone.RESTART".equals(action)) {
            SkoobiService.start(context, SkoobiService.ACTION_RESTART);
        } else if ((context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0) {
            return; // the rest is for a build that can be debugged
        } else if ("com.skoobi.phone.GOOGLE_IMPORT".equals(action)) {
            Google.importFile(context.getApplicationContext(),
                String.valueOf(intent.getStringExtra("name")));
        } else if ("com.skoobi.phone.LAB".equals(action)) {
            final String script = String.valueOf(intent.getStringExtra("script"));
            if (!script.matches("/tmp/[A-Za-z0-9._-]+")) {
                return;
            }
            final Userland userland = new Userland(context.getApplicationContext());
            new Thread(new Runnable() {
                @Override
                public void run() {
                    userland.lab(script);
                }
            }, "skoobi-lab").start();
        }
    }
}
