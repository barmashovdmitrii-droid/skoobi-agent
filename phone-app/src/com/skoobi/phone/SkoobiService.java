package com.skoobi.phone;

import android.app.ActivityManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.system.OsConstants;
import android.util.Log;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

/**
 * Installs Skoobi inside the app on first run, then keeps it running.
 *
 * A foreground service: Android keeps it alive and shows its notification.
 * It holds a partial wake lock, or the CPU would sleep with the screen off and
 * Skoobi would freeze. Skoobi runs as child processes of the app (proot and
 * Ubuntu under it); if the app's process dies, Android ends them with it, and
 * the service starts them again when it comes back (START_STICKY, the boot
 * receiver and the watchdog job).
 *
 * What Skoobi can do beyond the bare install (voice, memory, search,
 * documents, its own updates: Userland.installAbilities) is installed by a
 * second thread while Skoobi already runs, and Skoobi is restarted once when
 * that is done.
 *
 * It also starts ControlServer, which answers Skoobi's "phone" command, and
 * restarts Skoobi when the owner changed its Google settings in the app.
 */
public final class SkoobiService extends Service {
    static final String ACTION_CHECK = "com.skoobi.phone.action.CHECK";
    static final String ACTION_START = "com.skoobi.phone.action.START";
    static final String ACTION_STOP = "com.skoobi.phone.action.STOP";
    /** Skoobi's settings changed (the Google card): it reads them when it starts. */
    static final String ACTION_RESTART = "com.skoobi.phone.action.RESTART";

    private static final String ACTION_PAUSE_SCREEN = "com.skoobi.phone.action.PAUSE_SCREEN";
    private static final String ACTION_RESUME_SCREEN = "com.skoobi.phone.action.RESUME_SCREEN";
    private static final String CHANNEL_ID = "skoobi";
    private static final int NOTIFICATION_ID = 1;
    private static final long CHECK_EVERY_MS = 60 * 1000L;
    private static final long STOP_WAIT_MS = 30 * 1000L;
    private static final long FIRST_RETRY_MS = 30 * 1000L;
    private static final long MAX_RETRY_MS = 30 * 60 * 1000L;
    private static final long OWNER_AFTER_MS = 15 * 1000L;
    private static final long STARTING_MS = 30 * 1000L;
    private static final long ABILITIES_FIRST_RETRY_MS = 5 * 60 * 1000L;
    private static final long ABILITIES_MAX_RETRY_MS = 2 * 60 * 60 * 1000L;

    private static volatile SkoobiService instance;
    private Userland userland;
    private PowerManager.WakeLock wakeLock;
    private Thread worker;
    private volatile boolean running;
    private volatile String notificationText = "Проверяю Скуби…";

    // The abilities install: its own thread, so that Skoobi is looked after
    // meanwhile. The thread sets the flag and the retry time; the worker reads them.
    private volatile Thread abilities;
    private volatile boolean abilitiesInstalled;
    private volatile long abilitiesRetryAt;
    private volatile long abilitiesRetryMs = ABILITIES_FIRST_RETRY_MS;
    private volatile String abilitiesNote = "";
    private volatile boolean restartAsked;

    private final Object wake = new Object();
    private boolean wakeUp;

    // Touched only by the worker thread.
    private Process child;
    private long childStartedAt;
    private int quickExits;
    private int ownerTries;
    private Boolean lastForeground;

    /** Starts the service with an action; false if Android refused. */
    static boolean start(Context context, String action) {
        Intent intent = new Intent(context, SkoobiService.class).setAction(action);
        try {
            ComponentName started = context.startForegroundService(intent);
            if (started == null) {
                Log.w(Userland.TAG, "service not started: " + action);
                return false;
            }
            return true;
        } catch (RuntimeException e) {
            Log.w(Userland.TAG, "service refused: " + e);
            return false;
        }
    }

    static void visibleSessionChanged(Context context) {
        SkoobiService service = instance;
        if (service != null && service.running) {
            context.getSystemService(NotificationManager.class).notify(
                NOTIFICATION_ID, service.notification(service.shown()));
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        userland = new Userland(this);
        instance = this;
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel(CHANNEL_ID, "Skoobi", NotificationManager.IMPORTANCE_LOW));
        PowerManager pm = getSystemService(PowerManager.class);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "SkoobiPhone:skoobi");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
        WatchdogJob.schedule(this);
        ControlServer.start(this); // answers Skoobi's "phone" command
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        goForeground(); // answers startForegroundService() in time
        String action = intent == null ? "restart" : String.valueOf(intent.getAction());
        if (ACTION_STOP.equals(action)) {
            userland.setHold(true);
            releaseScreen();
        } else if (ACTION_START.equals(action)) {
            userland.setHold(false);
        } else if (ACTION_RESTART.equals(action)) {
            restartAsked = true;
        } else if (ACTION_PAUSE_SCREEN.equals(action) || ACTION_RESUME_SCREEN.equals(action)) {
            ControlService control = ControlService.get();
            if (control != null) {
                if (ACTION_PAUSE_SCREEN.equals(action)) {
                    if (control.visibleSessionState() == ControlService.VisibleSessionState.ACTIVE) {
                        control.pauseVisibleSession();
                    }
                } else {
                    control.resumeVisibleSession();
                }
            }
        }
        userland.log("service: " + action);
        if (worker == null || !worker.isAlive()) {
            running = true;
            worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    loop();
                }
            }, "skoobi");
            worker.start();
        } else {
            wake();
        }
        return START_STICKY;
    }

    private void loop() {
        long retryMs = FIRST_RETRY_MS;
        long nodeRetryAt = 0;
        while (running) {
            noteForeground();
            if (userland.held()) {
                stopAbilities();
                stopSkoobi("the owner stopped it");
                try {
                    userland.prepareRuntime(); // an update moved the app's libraries
                } catch (IOException e) {
                    userland.log("runtime: " + e.getMessage());
                }
                say("Скуби остановлен. Запустить — кнопкой в приложении Skoobi");
                running = false;
                stopForeground(true);
                stopSelf();
                return;
            }

            boolean migrating = false;
            try {
                userland.prepareRuntime();
                boolean existing = userland.installed();
                migrating = existing && !userland.nodeRuntimeReady()
                    && SystemClock.elapsedRealtime() >= nodeRetryAt;
                if (!existing || migrating) {
                    if (migrating) {
                        stopAbilities();
                        stopSkoobi("switching to Node.js 26");
                    } else {
                        say("Устанавливаю Скуби внутрь приложения");
                    }
                    userland.install(new Userland.Progress() {
                        @Override
                        public void say(String text) {
                            SkoobiService.this.say(text);
                        }
                    });
                    userland.log("install finished");
                    if (nodeRetryAt != 0) {
                        note("");
                        nodeRetryAt = 0;
                    }
                }
                if (nodeRetryAt == 0) {
                    retryMs = FIRST_RETRY_MS;
                }
            } catch (Exception e) {
                long pause = retryMs;
                retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
                String retry = ". Повторю через " + Math.max(1, pause / 60000) + " мин";
                if (migrating && userland.canRunPreviousNode()) {
                    nodeRetryAt = SystemClock.elapsedRealtime() + pause;
                    note("Переход на Node.js 26 пока отложен: " + e.getMessage() + retry);
                } else {
                    say("Установка прервалась (" + time() + "): " + e.getMessage() + retry);
                    waitForWake(pause);
                    continue;
                }
            }

            try {
                userland.applyPendingSetup(); // a token or name saved during the install
            } catch (IOException e) {
                userland.log("could not apply the setup: " + e.getMessage());
            }
            if (userland.nodeRuntimeReady()) {
                startAbilities();
            }
            if (abilitiesInstalled) {
                abilitiesInstalled = false;
                if (child != null && child.isAlive()) {
                    userland.log("restarting Skoobi with its new abilities");
                    stopSkoobi("new abilities are installed");
                }
            }
            if (restartAsked) {
                restartAsked = false;
                if (child != null && child.isAlive()) {
                    userland.log("restarting Skoobi with its new settings");
                    stopSkoobi("its settings changed");
                }
            }
            if (!userland.ready()) {
                say("Скуби установлен. Откройте приложение Skoobi и закончите настройку");
                waitForWake(CHECK_EVERY_MS);
                continue;
            }
            // Pairing polls the bot itself, so Skoobi waits for an owner; once
            // one has paired, Skoobi starts and then takes that owner.
            String newOwner = userland.ownerSet() ? "" : userland.pendingOwner();
            if (!userland.ownerSet() && newOwner.isEmpty()) {
                stopSkoobi("no owner yet");
                say("Осталось назначить владельца: откройте приложение Skoobi");
                waitForWake(CHECK_EVERY_MS);
                continue;
            }

            if (child != null && !child.isAlive()) {
                long ran = SystemClock.elapsedRealtime() - childStartedAt;
                userland.log("Skoobi's userland ended after " + ran / 1000 + " s, exit "
                    + child.exitValue());
                child = null;
                quickExits = ran < 2 * 60 * 1000L ? quickExits + 1 : 0;
                if (quickExits > 0) {
                    long pause = Math.min(10 * 1000L << Math.min(quickExits - 1, 5), 5 * 60 * 1000L);
                    say("Скуби остановился, перезапущу через " + pause / 1000 + " с");
                    waitForWake(pause);
                    continue; // checks the hold again first
                }
            }
            if (child == null) {
                startSkoobi();
            } else if (!newOwner.isEmpty()) {
                if (SystemClock.elapsedRealtime() - childStartedAt >= OWNER_AFTER_MS) {
                    makeOwner(newOwner);
                }
            } else if (SystemClock.elapsedRealtime() - childStartedAt >= STARTING_MS) {
                say("Скуби работает, проверено в " + time());
            } // else the line about the start stays up
            indexSaved();
            waitForWake(newOwner.isEmpty() ? CHECK_EVERY_MS : OWNER_AFTER_MS);
        }
        stopAbilities();
        stopSkoobi("the service stops");
    }

    /**
     * Starts the abilities install unless Skoobi has them all, the install
     * runs already, or it failed a short while ago.
     */
    private void startAbilities() {
        Thread running = abilities;
        if (userland.abilitiesDone() || (running != null && running.isAlive())
                || SystemClock.elapsedRealtime() < abilitiesRetryAt) {
            return;
        }
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                installAbilities();
            }
        }, "skoobi-abilities");
        abilities = t;
        t.start();
    }

    private void installAbilities() {
        userland.log("abilities: installing");
        try {
            userland.installAbilities(new Userland.Progress() {
                @Override
                public void say(String text) {
                    note("Новые умения ставятся в фоне. " + text);
                }
            });
            userland.log("abilities: installed");
            String memory = userland.memoryNote();
            if (!memory.isEmpty()) {
                userland.log("Память по смыслу: " + memory);
            }
            abilitiesRetryMs = ABILITIES_FIRST_RETRY_MS;
            note("");
            abilitiesInstalled = true;
            wake();
        } catch (InterruptedException e) {
            userland.log("abilities: stopped, to go on later");
            note("");
        } catch (Exception e) {
            long pause = abilitiesRetryMs;
            abilitiesRetryAt = SystemClock.elapsedRealtime() + pause;
            abilitiesRetryMs = Math.min(pause * 2, ABILITIES_MAX_RETRY_MS);
            note("Новые умения пока не встали: " + e.getMessage()
                + ". Повторю через " + Math.max(1, pause / 60000) + " мин");
        }
    }

    /** Stops the abilities install; what it finished stays, the rest is done next time. */
    private void stopAbilities() {
        Thread t = abilities;
        if (t != null && t.isAlive()) {
            t.interrupt();
            try {
                t.join(10 * 1000L);
            } catch (InterruptedException ignored) {
                // leave it: the step is being killed
            }
        }
    }

    /** The last trouble indexSaved() wrote down: the same one is not written every minute. */
    private String indexTrouble = "";

    /**
     * Lets the gallery and the other apps see the files Skoobi saved into the
     * phone's folder: PhoneData.index tells why Android has to be asked.
     */
    private void indexSaved() {
        try {
            int asked = PhoneData.index(this, 0);
            if (asked > 0) {
                userland.log("files: asked Android to list " + asked + " that Skoobi saved");
            }
            indexTrouble = "";
        } catch (RuntimeException e) {
            String trouble = String.valueOf(e);
            if (!trouble.equals(indexTrouble)) {
                indexTrouble = trouble;
                userland.log("files: Android did not list what Skoobi saved: " + trouble);
            }
        }
    }

    /**
     * Makes the paired Telegram user Skoobi's owner, then restarts Skoobi so it
     * loads its owner. Skoobi creates its database on its first start, so the
     * first tries may come too early; the loop calls this again.
     */
    private void makeOwner(String id) {
        say("Назначаю вас владельцем Скуби…");
        int code;
        try {
            code = userland.setupOwner(id);
        } catch (Exception e) {
            userland.log("setup-owner: " + e);
            code = -2;
        }
        if (code == 0 && userland.ownerSet()) {
            userland.clearPendingOwner();
            ownerTries = 0;
            userland.log("owner set; restarting Skoobi to load it");
            stopSkoobi("the owner is set");
            startSkoobi();
            say("Готово: Скуби работает. Напишите своему боту в Telegram");
            return;
        }
        ownerTries++;
        userland.log("setup-owner exit " + code + ", try " + ownerTries);
        say(ownerTries < 8 ? "Назначаю вас владельцем… Скуби ещё создаёт свою базу"
            : "Не получается назначить владельца, подробности в журнале owner.log. Пробую ещё");
    }

    private void startSkoobi() {
        int stray = userland.runLoopPid();
        if (stray > 0) {
            // A run loop this service did not start: left from an earlier
            // process of the app. Never two Skoobis on one bot token.
            userland.log("stopping a run loop left from before, pid " + stray);
            android.os.Process.sendSignal(stray, OsConstants.SIGTERM);
            long until = SystemClock.elapsedRealtime() + STOP_WAIT_MS;
            while (userland.runLoopPid() == stray && SystemClock.elapsedRealtime() < until) {
                SystemClock.sleep(500);
            }
            if (userland.runLoopPid() == stray) {
                Userland.killTree(stray);
            }
        }
        try {
            child = userland.startSkoobi();
            childStartedAt = SystemClock.elapsedRealtime();
            final Process watched = child;
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        watched.waitFor();
                    } catch (InterruptedException ignored) {
                        return;
                    }
                    wake();
                }
            }, "skoobi-wait").start();
            say("Скуби запущен в " + time() + ", подключится к Telegram примерно через полминуты");
        } catch (Exception e) {
            child = null;
            say("Не получилось запустить Скуби (" + time() + "): " + e.getMessage());
        }
    }

    /** Stops Skoobi gracefully (TERM to its run loop), by force after 30 s. */
    private void stopSkoobi(String why) {
        releaseScreen();
        if (child == null) {
            return;
        }
        if (child.isAlive()) {
            userland.log("stopping Skoobi: " + why);
            userland.stopRunLoop();
            boolean ended = false;
            try {
                ended = child.waitFor(STOP_WAIT_MS, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                // force below
            }
            if (!ended) {
                userland.log("Skoobi did not stop in time; killing it");
                int proot = userland.prootPid();
                if (proot > 0) {
                    Userland.killTree(proot);
                }
                child.destroyForcibly();
            }
        }
        child = null;
    }

    private void wake() {
        synchronized (wake) {
            wakeUp = true;
            wake.notifyAll();
        }
    }

    private void waitForWake(long ms) {
        long until = SystemClock.elapsedRealtime() + ms;
        synchronized (wake) {
            while (running && !wakeUp) {
                long left = until - SystemClock.elapsedRealtime();
                if (left <= 0) {
                    break;
                }
                try {
                    wake.wait(left);
                } catch (InterruptedException e) {
                    return;
                }
            }
            wakeUp = false;
        }
    }

    private synchronized void say(String text) {
        if (!text.equals(notificationText) && !text.startsWith("Скуби работает, проверено")) {
            userland.log(text);
        }
        notificationText = text;
        show();
    }

    /** What the abilities install is doing, shown under the main line; "" clears it. */
    private synchronized void note(String text) {
        if (!text.isEmpty() && !text.equals(abilitiesNote)) {
            userland.log("abilities: " + text);
        }
        abilitiesNote = text;
        show();
    }

    private void show() {
        String text = shown();
        userland.writeStatus(text);
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(text));
    }

    private String shown() {
        String note = abilitiesNote;
        return note.isEmpty() ? notificationText : notificationText + "\n" + note;
    }

    private void goForeground() {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification(shown()),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, notification(shown()));
        }
    }

    /** Logs whether Android keeps the service in the foreground (it may refuse). */
    @SuppressWarnings("deprecation") // still lists the caller's own services
    private void noteForeground() {
        boolean foreground = false;
        ActivityManager am = getSystemService(ActivityManager.class);
        for (ActivityManager.RunningServiceInfo info : am.getRunningServices(100)) {
            if (getPackageName().equals(info.service.getPackageName())
                    && SkoobiService.class.getName().equals(info.service.getClassName())) {
                foreground = info.foreground;
            }
        }
        if (lastForeground == null || foreground != lastForeground) {
            userland.log(foreground ? "running as a foreground service"
                : "running as a background service: Android refused the foreground");
            lastForeground = foreground;
        }
        if (!foreground) {
            goForeground(); // ask again: the refusal may be over
            askStarter();
        }
    }

    /**
     * On Rokid Station the firmware restricts the app's background work each
     * time it is installed or the station starts, and then Android refuses the
     * service the foreground and may stop it. Only the Skoobi Starter app can
     * lift that, through the station's own adb; its "check" broadcast makes it
     * do so now rather than at its next check, minutes later, and it then asks
     * this service to check again. On other devices no such app is installed
     * and the broadcast goes nowhere.
     */
    private void askStarter() {
        Intent check = new Intent("com.skoobi.rokid.starter.CHECK")
            .setClassName("com.skoobi.rokid.starter", "com.skoobi.rokid.starter.BootReceiver");
        try {
            sendBroadcast(check);
        } catch (RuntimeException e) {
            Log.w(Userland.TAG, "could not ask the starter: " + e);
        }
    }

    private static void releaseScreen() {
        ControlService control = ControlService.get();
        if (control != null) {
            control.endVisibleSession();
        }
    }

    private Notification notification(String text) {
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_skoobi)
            .setContentTitle("Skoobi")
            .setContentText(text)
            .setStyle(new Notification.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setOngoing(true);
        ControlService control = ControlService.get();
        if (control != null) {
            ControlService.VisibleSessionState state = control.visibleSessionState();
            if (state == ControlService.VisibleSessionState.ACTIVE) {
                builder.setContentTitle("Скуби работает с экраном");
                builder.addAction(screenAction(ACTION_PAUSE_SCREEN, "Пауза", 1));
            } else if (state == ControlService.VisibleSessionState.PAUSED) {
                builder.setContentTitle("Управление экраном на паузе");
                builder.addAction(screenAction(ACTION_RESUME_SCREEN, "Продолжить управление", 2));
            }
        }
        return builder.build();
    }

    private Notification.Action screenAction(String action, String label, int request) {
        PendingIntent pending = PendingIntent.getService(this, request,
            new Intent(this, SkoobiService.class).setAction(action), PendingIntent.FLAG_IMMUTABLE);
        Notification.Action.Builder button = new Notification.Action.Builder(
            (android.graphics.drawable.Icon) null, label, pending);
        if (Build.VERSION.SDK_INT >= 31) {
            button.setAuthenticationRequired(true);
        }
        return button.build();
    }

    private static String time() {
        return new SimpleDateFormat("HH:mm", Locale.US).format(new Date());
    }

    @Override
    public void onDestroy() {
        running = false;
        if (instance == this) {
            instance = null;
        }
        releaseScreen();
        Thread t = abilities;
        if (t != null) {
            t.interrupt(); // its step in Ubuntu is killed; the next start goes on from it
        }
        wake(); // the worker wakes up, sees running == false, stops Skoobi and ends
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
