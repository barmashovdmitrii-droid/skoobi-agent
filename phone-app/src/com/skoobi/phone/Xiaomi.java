package com.skoobi.phone;

import android.app.AppOpsManager;
import android.content.Context;
import android.os.Build;

import java.lang.reflect.Method;
import java.util.HashSet;
import java.util.Set;

/**
 * The switches MIUI and HyperOS add on top of Android's own permissions.
 * There is no public API for them: Xiaomi keeps each as an app op of its own,
 * read here through the hidden AppOpsManager.checkOpNoThrow(int, int, String).
 */
final class Xiaomi {
    /** Redmi and POCO phones name Xiaomi as their maker too. */
    static final boolean HERE = "xiaomi".equalsIgnoreCase(Build.MANUFACTURER);
    /** The app may start by itself, after a reboot too. */
    static final int AUTOSTART = 10008;
    /** The app may open a window while nothing of its own is on the screen. */
    static final int OPEN_FROM_BACKGROUND = 10021;
    /** What the phone calls OPEN_FROM_BACKGROUND, for the owner to find it. */
    static final String OPEN_FROM_BACKGROUND_NAME =
        "«Открывать новые окна, когда запущено в фоновом режиме»";
    /** Its name before HyperOS 2. */
    static final String OPEN_FROM_BACKGROUND_OLD_NAME =
        "«Отображать всплывающие окна, когда запущено в фоновом режиме»";

    private static Method checkOp;
    private static boolean noMethod;
    private static final Set<Integer> unknown = new HashSet<>();

    private Xiaomi() {
    }

    /** True or false; null on other phones and where the phone does not tell. */
    static synchronized Boolean allowed(Context context, int op) {
        if (!HERE || noMethod || unknown.contains(op)) {
            return null;
        }
        try {
            if (checkOp == null) {
                checkOp = AppOpsManager.class.getMethod("checkOpNoThrow",
                    int.class, int.class, String.class);
            }
        } catch (ReflectiveOperationException | RuntimeException e) {
            noMethod = true; // the hidden API is closed here
            return null;
        }
        try {
            int mode = (Integer) checkOp.invoke(context.getSystemService(AppOpsManager.class),
                op, android.os.Process.myUid(), context.getPackageName());
            if (mode == AppOpsManager.MODE_ALLOWED) {
                return true;
            }
            if (mode == AppOpsManager.MODE_IGNORED || mode == AppOpsManager.MODE_ERRORED) {
                return false;
            }
        } catch (ReflectiveOperationException | RuntimeException e) {
            unknown.add(op); // this system has no such op
        }
        return null;
    }
}
