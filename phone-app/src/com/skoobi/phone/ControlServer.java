package com.skoobi.phone;

import android.app.KeyguardManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Point;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Answers the "phone" command that Skoobi runs in the app's Ubuntu: takes a
 * command line over a local socket, has ControlService carry it out and sends
 * back the text to print. "phone contacts" and "phone photos" need no
 * ControlService: PhoneData reads those lists, each under its own permission.
 *
 * The socket has a name instead of a file (Linux calls that abstract), so
 * proot has no path to translate. Every program on the phone could find that
 * name, so each caller is asked who it is: only this app's own user id gets an
 * answer, and Ubuntu's programs run under it.
 *
 * Request, one line: {"argv": ["tap", "540", "1200"], "confirm": false}
 * Reply, one line:   {"code": 0, "out": "...", "file": "<base64>"}
 */
final class ControlServer {
    static final String SOCKET = "com.skoobi.phone.control";

    private static final int OK = 0;
    private static final int FAILED = 1;
    private static final int USAGE = 2;
    private static final int OFF = 3;
    private static final int LOCKED = 4;
    private static final int CONFIRM = 6;
    private static final int PAUSED = 7;

    private static final int LIST_LIMIT = 300;
    private static final long CONTROL_RECONNECT_MS = 3000;
    private static final long SCREEN_WAKE_MS = 1500;
    private static final long SETTLE_TOUCH_MS = 800;
    private static final long SETTLE_TEXT_MS = 300;
    private static final long SETTLE_LINK_MS = 2000;
    private static final long LINK_VISIBLE_MS = 700;
    private static final long APP_VISIBLE_MS = 400;
    private static final long OPEN_POLL_MS = 150;
    /** How long an app may take to come to the front after it was started. */
    private static final long OPEN_WAIT_MS = 8000;
    /** The same where the phone says it will not let Skoobi open apps. */
    private static final long OPEN_WAIT_REFUSED_MS = 3000;
    /** The same while the screen is off: only an app that turns it on itself shows up then. */
    private static final long OPEN_WAIT_OFF_MS = 1500;
    /** A window without content that holds the front this long is a hidden one, not a passing one. */
    private static final long HIDDEN_FRONT_MS = 1500;
    private static final String SETTINGS_APP = "com.android.settings";
    private static final String SAMSUNG_UPDATE_PANEL =
        "com.samsung.settings.SOFTWARE_UPDATE_SETTINGS_FOR_ALL";
    private static final Set<String> SCREEN_COMMANDS = new HashSet<>(Arrays.asList(
        "screen", "tap", "long", "swipe", "scroll", "type", "key",
        "open", "updates", "view", "shot", "wait"));

    /**
     * Windows where a tap gives an app a permission or installs one, and this
     * app's own screen, where a tap can stop Skoobi. Skoobi touches them only
     * with PHONE_CONFIRM=1, which its instructions keep for the owner's
     * explicit request.
     */
    private static final Set<String> GUARDED = new HashSet<>(Arrays.asList(
        "com.android.permissioncontroller", "com.google.android.permissioncontroller",
        "com.android.packageinstaller", "com.google.android.packageinstaller",
        "com.miui.packageinstaller", "com.miui.securitycenter", "com.lbe.security.miui",
        "com.skoobi.phone"));

    /** What phone screen adds under a window it could only name. */
    private static final String HIDDEN_NOTE = "(Android keeps the hidden window's content from "
        + "apps like Skoobi: such windows ask the owner to allow something or to choose, like a "
        + "permission or the default app. phone shot shows what it says: tell the owner. Touch "
        + "it only on the owner's explicit request in the chat, with PHONE_CONFIRM=1; "
        + "phone key back closes it without an answer.)\n";

    /** How the owner lets Skoobi open apps on a Xiaomi phone. */
    private static final String XIAOMI_HOW = "On Xiaomi, Redmi and POCO an app that is not on "
        + "the screen opens other apps only with the permission "
        + Xiaomi.OPEN_FROM_BACKGROUND_NAME + " (before HyperOS 2: "
        + Xiaomi.OPEN_FROM_BACKGROUND_OLD_NAME + "). Only the owner can give it: the Skoobi app "
        + "on this phone, the card \"Управление телефоном\", the button \"Разрешить открывать "
        + "приложения\". Tell the owner so.";

    private static final String HELP = ""
        + "phone: use the Android phone Skoobi lives in, the way a person would.\n"
        + "Works while the owner keeps \"Управление телефоном\" switched on in the Skoobi app.\n"
        + "\n"
        + "  phone status                  installed Android, security patch, storage, control and lock\n"
        + "                                device information is available even with the screen locked\n"
        + "  phone screen [--all] [--full] what is on the screen: numbered elements, each with\n"
        + "                                its text, the point to tap and marks like [tap edit on]\n"
        + "                                --all adds the status bar, navigation bar and keyboard\n"
        + "                                --full does not shorten long texts\n"
        + "  phone tap X Y | #N | TEXT     tap a point, element #N of the newest list, or the\n"
        + "                                element with that text\n"
        + "  phone long X Y | #N | TEXT    press and hold\n"
        + "  phone swipe X1 Y1 X2 Y2 [MS]  move a finger from one point to another\n"
        + "  phone scroll down|up|left|right   move on through a list or a page\n"
        + "  phone type TEXT [--append] [--enter]\n"
        + "                                put text into the field that has focus (tap it first)\n"
        + "  phone key back|home|recents|notifications|quick-settings|enter|power|lock\n"
        + "  phone open NAME|PACKAGE       start an app and verify it came to the front\n"
        + "                                phone apps lists apps; Settings is com.android.settings\n"
        + "  phone updates                 request Samsung's software update panel and show the screen\n"
        + "  phone view LINK               open a link: https://… tel:… geo:… market://…\n"
        + "  phone shot [FILE] [--png]     save a picture of the screen (JPEG unless --png)\n"
        + "  phone wake                    turn the screen on\n"
        + "  phone wait [SECONDS]          pause, then show the screen\n"
        + "  phone screen-release          release the display after a UI task\n"
        + "  phone contacts [TEXT] [--all] the owner's contacts: how many there are; with TEXT\n"
        + "                                those whose name, number or e-mail has it; --all\n"
        + "                                lists everyone\n"
        + "  phone photos [N] [TEXT]       the newest N photos and videos (10 unless told) with\n"
        + "                                their files, as the gallery has them; TEXT keeps\n"
        + "                                those with it in the path\n"
        + "\n"
        + "tap, long, swipe, scroll, type, key, open, view and wait print the new screen\n"
        + "afterwards; -q leaves that out. Points are screen pixels, (0,0) is the top left\n"
        + "corner. \"--\" ends the options: phone type -- -q\n"
        + "Use the screen returned by the preceding command when it is still current.\n"
        + "\n"
        + "A phone locked with a PIN is not unlocked from here. Windows that grant\n"
        + "permissions or install apps, password fields and the Skoobi app itself take\n"
        + "input only as PHONE_CONFIRM=1 phone …, and only on the owner's explicit request.\n"
        + "Android hides some of those windows from Skoobi: phone screen then names the\n"
        + "window as hidden, and phone shot shows it.\n"
        + "\n"
        + "open can wake a sleeping screen when Android is already unlocked. It succeeds once\n"
        + "the requested app is in front. If key home lands\n"
        + "in the launcher's app list or search, key back leaves it.\n"
        + "Screen commands keep the display on during UI work. Run phone screen-release\n"
        + "at the end of the task. If phone reports PAUSED, tell the owner to resume on\n"
        + "the phone and wait for the owner before continuing.\n"
        + "\n"
        + "The phone's own files are in /sdcard: photos in /sdcard/DCIM and /sdcard/Pictures,\n"
        + "downloads in /sdcard/Download. A file saved there shows in the gallery and in the\n"
        + "other apps within a minute or two. Files and contacts are the owner's to allow, in\n"
        + "the Skoobi app, the card \"Файлы, фото и контакты\"; they work with control of\n"
        + "the phone switched off too. phone status tells what is allowed.\n";

    private static final String ALLOW_HOW = "Only the owner can allow it: in the Skoobi app on "
        + "this phone, the card \"" + PhoneData.CARD + "\".";
    private static final String CONTROL_DISCONNECTED = "The service is enabled in Android but "
        + "temporarily disconnected. Wait a few seconds and check phone status again. If it "
        + "stays disconnected, ask the owner to check \"Skoobi: управление телефоном\" in Android's "
        + "accessibility settings.";

    private static Thread thread;
    private static final Object ONE_AT_A_TIME = new Object();

    private final Context context;
    private final Userland userland;

    private ControlServer(Context context) {
        this.context = context.getApplicationContext();
        this.userland = new Userland(this.context);
    }

    /** Starts listening, once per process of the app. */
    static synchronized void start(Context context) {
        if (thread != null && thread.isAlive()) {
            return;
        }
        final ControlServer server = new ControlServer(context);
        thread = new Thread(new Runnable() {
            @Override
            public void run() {
                server.listen();
            }
        }, "skoobi-phone");
        thread.setDaemon(true);
        thread.start();
    }

    private void listen() {
        LocalServerSocket socket;
        try {
            socket = new LocalServerSocket(SOCKET);
        } catch (IOException e) {
            userland.log("phone control: cannot listen: " + e.getMessage());
            return;
        }
        while (true) {
            final LocalSocket client;
            try {
                client = socket.accept();
            } catch (IOException e) {
                Log.w(Userland.TAG, "phone control: accept: " + e);
                SystemClock.sleep(1000);
                continue;
            }
            new Thread(new Runnable() {
                @Override
                public void run() {
                    serve(client);
                }
            }, "skoobi-phone-call").start();
        }
    }

    private void serve(LocalSocket client) {
        try {
            if (client.getPeerCredentials().getUid() != android.os.Process.myUid()) {
                Log.w(Userland.TAG, "phone control: a stranger was turned away");
                return;
            }
            client.setSoTimeout(15 * 1000);
            String line = readLine(client.getInputStream());
            Reply reply;
            try {
                JSONObject request = new JSONObject(line);
                JSONArray array = request.optJSONArray("argv");
                String[] argv = new String[array == null ? 0 : array.length()];
                for (int i = 0; i < argv.length; i++) {
                    argv[i] = array.getString(i);
                }
                synchronized (ONE_AT_A_TIME) {
                    reply = run(argv, request.optBoolean("confirm", false));
                }
            } catch (JSONException e) {
                reply = new Reply(USAGE, "phone: the request was not understood\n");
            } catch (InterruptedException e) {
                reply = new Reply(FAILED, "phone: interrupted\n");
            } catch (RuntimeException e) {
                Log.w(Userland.TAG, "phone control", e);
                reply = new Reply(FAILED, "phone: " + e + "\n");
            }
            JSONObject answer = new JSONObject();
            try {
                answer.put("code", reply.code);
                answer.put("out", reply.out);
                if (reply.file != null) {
                    answer.put("file", Base64.encodeToString(reply.file, Base64.NO_WRAP));
                }
            } catch (JSONException e) {
                return;
            }
            OutputStream out = client.getOutputStream();
            out.write((answer + "\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        } catch (IOException e) {
            Log.w(Userland.TAG, "phone control: " + e);
        } finally {
            try {
                client.close();
            } catch (IOException ignored) {
                // closed already
            }
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) >= 0 && c != '\n') {
            if (line.size() > 256 * 1024) {
                throw new IOException("the request is too long");
            }
            line.write(c);
        }
        return new String(line.toByteArray(), StandardCharsets.UTF_8);
    }

    private static final class Reply {
        final int code;
        final String out;
        byte[] file;

        Reply(int code, String out) {
            this.code = code;
            this.out = out;
        }
    }

    // ---- commands --------------------------------------------------------

    private Reply run(String[] argv, boolean confirm) throws InterruptedException {
        List<String> args = new ArrayList<>();
        boolean quiet = false;
        boolean all = false;
        boolean full = false;
        boolean append = false;
        boolean enter = false;
        boolean png = false;
        boolean options = true;
        for (String arg : argv) {
            if (!options) {
                args.add(arg);
            } else if (arg.equals("--")) {
                options = false;
            } else if (arg.equals("-q") || arg.equals("--quiet")) {
                quiet = true;
            } else if (arg.equals("--all")) {
                all = true;
            } else if (arg.equals("--full")) {
                full = true;
            } else if (arg.equals("--append")) {
                append = true;
            } else if (arg.equals("--enter")) {
                enter = true;
            } else if (arg.equals("--png")) {
                png = true;
            } else {
                args.add(arg);
            }
        }
        String command = args.isEmpty() ? "help" : args.remove(0);
        if (command.equals("help") || command.equals("--help") || command.equals("-h")) {
            return new Reply(OK, HELP);
        }
        if (command.equals("contacts")) {
            userland.log("phone: contacts");
            return contacts(join(args), all);
        }
        if (command.equals("photos")) {
            userland.log("phone: photos");
            return photos(args);
        }
        ControlService service = ControlService.get();
        if (command.equals("status")) {
            return new Reply(OK, status(service));
        }
        if (command.equals("screen-release")) {
            if (service != null) {
                service.endVisibleSession();
            }
            return new Reply(OK, "phone: display released\n");
        }
        if (service == null && ControlService.enabledInSettings(context)) {
            // Wait for Android to reconnect before dispatching the command once.
            long until = SystemClock.uptimeMillis() + CONTROL_RECONNECT_MS;
            do {
                SystemClock.sleep(150);
                service = ControlService.get();
            } while (service == null && SystemClock.uptimeMillis() < until);
        }
        if (service == null) {
            return controlUnavailable();
        }
        if ((SCREEN_COMMANDS.contains(command) || command.equals("wake")) && userland.held()) {
            return new Reply(OFF, "phone: Skoobi was stopped by the owner.\n");
        }
        if (SCREEN_COMMANDS.contains(command)) {
            Reply refusal = prepareVisibleSession(service);
            if (refusal != null) {
                return refusal;
            }
        } else if (command.equals("wake") && screenPaused(service)) {
            return pausedPhone();
        }
        userland.log("phone: " + command);
        if (SCREEN_COMMANDS.contains(command) && !command.equals("screen")
                && !command.equals("shot") && !command.equals("wait")) {
            service.note();
        }
        switch (command) {
            case "screen":
                return new Reply(OK, screen(service, all, full));
            case "tap":
            case "long":
                return touch(service, command.equals("long"), args, confirm, quiet);
            case "swipe":
                return swipe(service, args, confirm, quiet);
            case "scroll":
                return scroll(service, args, confirm, quiet);
            case "type":
                return type(service, args, append, enter, confirm, quiet);
            case "key":
                return key(service, args, confirm, quiet);
            case "open":
                return open(service, join(args), quiet);
            case "updates":
                return args.isEmpty() ? openUpdates(service, quiet)
                    : new Reply(USAGE, "usage: phone updates\n");
            case "apps":
                return new Reply(OK, apps());
            case "view":
                return view(service, join(args), quiet);
            case "shot":
                return shot(service, png);
            case "wake":
                service.wake();
                SystemClock.sleep(700);
                return new Reply(service.screenOn() ? OK : FAILED, service.screenOn()
                    ? "the screen is on" + (service.lockScreen() ? ", the lock screen is up\n" : "\n")
                    : "phone: Android did not turn the screen on\n");
            case "wait":
                return pause(service, args, quiet);
            default:
                return new Reply(USAGE, "phone: no such command: " + command
                    + ". See: phone help\n");
        }
    }

    private Reply controlUnavailable() {
        if (ControlService.enabledInSettings(context)) {
            return new Reply(OFF, "phone: " + CONTROL_DISCONNECTED + "\n");
        }
        return new Reply(OFF, "phone: control of the phone is switched off. Only the owner can "
            + "switch it on: in the Skoobi app on this phone, the card \"Управление телефоном\", "
            + "then the switch \"Skoobi: управление телефоном\" in Android's accessibility settings.\n");
    }

    private static boolean screenPaused(ControlService service) {
        return service.visibleSessionState() == ControlService.VisibleSessionState.PAUSED;
    }

    private static Reply pausedPhone() {
        return new Reply(PAUSED, "phone: PAUSED by the owner. Stop the screen task. "
            + "Ask the owner to unlock the phone and tap «Продолжить управление» "
            + "in the Skoobi notification or app before continuing.\n");
    }

    private Reply prepareVisibleSession(ControlService service) {
        if (screenPaused(service)) {
            return pausedPhone();
        }
        if (!service.screenOn()) {
            service.wake();
            long until = SystemClock.uptimeMillis() + SCREEN_WAKE_MS;
            while (!service.screenOn() && !screenPaused(service)
                    && SystemClock.uptimeMillis() < until) {
                SystemClock.sleep(100);
            }
        }
        Reply blocked = launchUnavailable(service);
        if (blocked != null) {
            return blocked;
        }
        if (service.startOrRefreshVisibleSession()) {
            return null;
        }
        blocked = launchUnavailable(service);
        if (blocked != null) {
            return blocked;
        }
        return new Reply(FAILED, "phone: Android could not keep the display on. "
            + "Ask the owner to check «Включение экрана» in Skoobi.\n");
    }

    private String status(ControlService service) {
        StringBuilder out = new StringBuilder();
        PhoneData.describeDevice(context, out);
        BatteryManager battery = context.getSystemService(BatteryManager.class);
        if (battery != null) {
            out.append("battery: ")
                .append(battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY))
                .append('%').append(battery.isCharging() ? ", charging" : "").append('\n');
        }
        if (service != null) {
            out.append("control: on\n");
        } else if (ControlService.enabledInSettings(context)) {
            out.append("control: disconnected. ").append(CONTROL_DISCONNECTED).append('\n');
        } else {
            out.append("control: off. Only the owner can switch it on: in the Skoobi app on this "
                + "phone, the card \"Управление телефоном\".\n");
        }
        screenStatus(service, out);
        if (service != null && Boolean.FALSE.equals(
                Xiaomi.allowed(context, Xiaomi.OPEN_FROM_BACKGROUND))) {
            out.append("open and view: not allowed by this phone yet. ").append(XIAOMI_HOW)
                .append('\n');
        }
        out.append("files: ").append(PhoneData.filesAllowed(context)
            ? "allowed, the phone's own files are in " + PhoneData.SHARED
            : "not allowed. " + ALLOW_HOW).append('\n');
        out.append("contacts: ").append(PhoneData.contactsAllowed(context)
            ? "allowed (phone contacts)" : "not allowed. " + ALLOW_HOW).append('\n');
        return out.toString();
    }

    private void screenStatus(ControlService service, StringBuilder out) {
        PowerManager power = context.getSystemService(PowerManager.class);
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        boolean on = power.isInteractive();
        boolean locked = keyguard.isDeviceLocked();
        boolean lockScreen = keyguard.isKeyguardLocked();
        out.append("screen: ");
        if (service != null) {
            Point size = service.screenSize();
            out.append(size.x).append('x').append(size.y).append(", ");
        }
        out.append(on ? "on" : "off")
            .append(locked ? ", locked (the owner must unlock it on the phone)"
                : lockScreen ? ", lock screen up (dismiss it on the phone)" : ", unlocked")
            .append('\n');
        if (service == null || locked || lockScreen || !on) {
            return;
        }
        String front = service.frontPackage();
        String hidden = service.hiddenFront();
        if (hidden != null) {
            out.append("in front: ").append(hidden.isEmpty() ? "a window" : "\"" + hidden + "\"")
                .append(", hidden: Android does not let Skoobi read it (phone shot shows it)\n");
        } else if (!front.isEmpty()) {
            String label = service.appLabel(front);
            out.append("in front: ").append(label.isEmpty() ? front : label + " (" + front + ")")
                .append('\n');
        }
    }

    private Reply contacts(String text, boolean all) {
        if (!PhoneData.contactsAllowed(context)) {
            return new Reply(OFF, "phone: the owner has not let Skoobi into the contacts. "
                + ALLOW_HOW + "\n");
        }
        String found = PhoneData.contacts(context, text, all);
        if (found.isEmpty()) {
            return new Reply(FAILED, "phone: no contact has \"" + text.trim()
                + "\" in the name, a number or an e-mail\n");
        }
        return new Reply(OK, found);
    }

    private Reply photos(List<String> args) {
        if (!PhoneData.filesAllowed(context)) {
            return new Reply(OFF, "phone: the owner has not let Skoobi into the phone's files "
                + "and photos. " + ALLOW_HOW + "\n");
        }
        int count = 10;
        if (!args.isEmpty() && isInt(args.get(0))) {
            count = Integer.parseInt(args.remove(0));
        }
        String text = join(args);
        String found = PhoneData.photos(context, count, text);
        if (found.isEmpty()) {
            return new Reply(FAILED, text.trim().isEmpty()
                ? "phone: there are no photos or videos on this phone\n"
                : "phone: no photo or video has \"" + text.trim() + "\" in its path\n");
        }
        return new Reply(OK, found);
    }

    private String screen(ControlService service, boolean all, boolean full) {
        ControlService.Screen screen = service.read(all, full, LIST_LIMIT);
        Point size = service.screenSize();
        boolean on = service.screenOn();
        StringBuilder out = new StringBuilder();
        out.append("screen ").append(size.x).append('x').append(size.y);
        if (!on) {
            out.append(", off (phone wake turns it on)");
        } else if (service.locked()) {
            out.append(", locked with a PIN");
        } else if (service.lockScreen()) {
            out.append(", lock screen");
        }
        if (screen.keyboard) {
            out.append(", keyboard is up");
        }
        out.append('\n').append(screen.text);
        if (screen.hidden > 0) {
            out.append(HIDDEN_NOTE);
        }
        if (screen.changing > 0) {
            out.append("(the screen is still changing: an app is opening or closing. "
                + "phone wait 2 shows it again.)\n");
        }
        if (on && screen.hidden == 0 && screen.changing == 0 && screen.elements.isEmpty()) {
            out.append("(nothing to read here: a game, a video or a picture; "
                + "phone shot saves what it looks like)\n");
        }
        if (screen.skipped > 0) {
            out.append("… and ").append(screen.skipped)
                .append(" more elements; scroll, or open a narrower screen\n");
        }
        return out.toString();
    }

    /** The reply after something was done: what, then the screen it left. */
    private Reply done(ControlService service, String what, boolean quiet, long settleMs) {
        // Quiet or not, the next command must not meet a screen that still moves.
        SystemClock.sleep(settleMs);
        if (screenPaused(service)) {
            return pausedPhone();
        }
        if (quiet) {
            return new Reply(OK, what + "\n");
        }
        return new Reply(OK, what + "\n" + screen(service, false, false));
    }

    /** Null if input at this point may go ahead, else the refusal. */
    private Reply guard(ControlService service, String pkg, boolean confirm) {
        if (screenPaused(service)) {
            return pausedPhone();
        }
        if (service.locked()) {
            return lockedPhone();
        }
        if ((pkg.isEmpty() || pkg.equals(ControlService.CHANGING)) && !service.screenOn()) {
            return new Reply(FAILED, "phone: the screen is off: phone wake turns it on\n");
        }
        if (pkg.equals(ControlService.CHANGING)) {
            return new Reply(FAILED, "phone: the screen is still changing at this place: an app "
                + "is opening or closing. phone wait 2, then look at the screen again.\n");
        }
        if (!confirm && pkg.isEmpty()) {
            return new Reply(CONFIRM, "phone: Android does not let Skoobi read the window at "
                + "this place, so a touch there is a touch blind. Android hides windows that "
                + "ask the owner to allow something or to choose (a permission, the default "
                + "app). phone shot shows what it says: tell the owner. Go on only on the "
                + "owner's explicit request in the chat, with PHONE_CONFIRM=1 before the "
                + "command; phone key back closes such a window without an answer.\n");
        }
        if (!confirm && GUARDED.contains(pkg)) {
            return new Reply(CONFIRM, "phone: this window (" + pkg + ") "
                + (pkg.equals(context.getPackageName())
                    ? "is the Skoobi app itself, where a tap can stop Skoobi"
                    : "grants permissions or installs apps")
                + ". Go on only on the owner's explicit request in the chat, "
                + "with PHONE_CONFIRM=1 before the command.\n");
        }
        return null;
    }

    private static Reply lockedPhone() {
        return new Reply(LOCKED, "phone: the phone is locked. Ask the owner to unlock it on the "
            + "phone and leave the screen on, then repeat the request. phone status can still "
            + "read the installed software and lock state.\n");
    }

    private Reply touch(ControlService service, boolean hold, List<String> args, boolean confirm,
            boolean quiet) throws InterruptedException {
        Point size = service.screenSize();
        int x;
        int y;
        String target;
        if (args.size() == 2 && isInt(args.get(0)) && isInt(args.get(1))) {
            x = Integer.parseInt(args.get(0));
            y = Integer.parseInt(args.get(1));
            target = "(" + x + "," + y + ")";
        } else if (args.size() == 1 && args.get(0).matches("#[0-9]{1,4}")) {
            ControlService.Element element =
                service.element(Integer.parseInt(args.get(0).substring(1)));
            if (element == null) {
                return new Reply(FAILED, "phone: the newest list has no " + args.get(0)
                    + ". Run phone screen first.\n");
            }
            // Where the element is now: the screen may have moved since the list.
            android.graphics.Rect bounds = new android.graphics.Rect(element.bounds);
            if (element.node.refresh()) {
                element.node.getBoundsInScreen(bounds);
                if (!bounds.intersect(0, 0, size.x, size.y) || bounds.isEmpty()) {
                    return new Reply(FAILED, "phone: " + args.get(0)
                        + " is no longer on the screen. Run phone screen again.\n");
                }
            } else {
                return new Reply(FAILED, "phone: " + args.get(0)
                    + " is gone: the screen has changed. Run phone screen again.\n");
            }
            x = bounds.centerX();
            y = bounds.centerY();
            target = args.get(0) + " " + element.line;
        } else if (!args.isEmpty()) {
            String query = join(args);
            ControlService.Screen screen = service.read(false, false, LIST_LIMIT);
            int[] count = {0};
            ControlService.Element element = ControlService.find(screen.elements, query, count);
            if (element == null) {
                return new Reply(FAILED, "phone: nothing on the screen says \"" + query
                    + "\". Here is the screen:\n" + screen(service, false, false));
            }
            x = element.bounds.centerX();
            y = element.bounds.centerY();
            target = element.line + (count[0] > 1 ? " (the first of " + count[0]
                + " that match; use #N to pick another)" : "");
        } else {
            return new Reply(USAGE, "usage: phone " + (hold ? "long" : "tap")
                + " X Y | #N | TEXT\n");
        }
        if (x < 0 || y < 0 || x >= size.x || y >= size.y) {
            return new Reply(USAGE, "phone: (" + x + "," + y + ") is off the screen, which is "
                + size.x + "x" + size.y + "\n");
        }
        Reply refusal = guard(service, service.packageAt(x, y), confirm);
        if (refusal != null) {
            return refusal;
        }
        boolean ok = hold ? service.hold(x, y) : service.tap(x, y);
        if (!ok) {
            return new Reply(FAILED, "phone: Android did not carry out the touch\n");
        }
        return done(service, (hold ? "held " : "tapped ") + target, quiet, SETTLE_TOUCH_MS);
    }

    private Reply swipe(ControlService service, List<String> args, boolean confirm, boolean quiet)
            throws InterruptedException {
        if (args.size() < 4 || args.size() > 5) {
            return new Reply(USAGE, "usage: phone swipe X1 Y1 X2 Y2 [MS]\n");
        }
        for (String arg : args) {
            if (!isInt(arg)) {
                return new Reply(USAGE, "usage: phone swipe X1 Y1 X2 Y2 [MS]\n");
            }
        }
        Point size = service.screenSize();
        int[] p = new int[4];
        for (int i = 0; i < 4; i++) {
            p[i] = Integer.parseInt(args.get(i));
            int max = i % 2 == 0 ? size.x : size.y;
            if (p[i] < 0 || p[i] >= max) {
                return new Reply(USAGE, "phone: " + p[i] + " is off the screen, which is "
                    + size.x + "x" + size.y + "\n");
            }
        }
        long ms = args.size() == 5 ? Long.parseLong(args.get(4)) : 300;
        ms = Math.max(50, Math.min(ms, 10000));
        Reply refusal = guard(service, service.packageAt(p[0], p[1]), confirm);
        if (refusal != null) {
            return refusal;
        }
        if (!service.swipe(p[0], p[1], p[2], p[3], ms)) {
            return new Reply(FAILED, "phone: Android did not carry out the swipe\n");
        }
        return done(service, "swiped", quiet, SETTLE_TOUCH_MS);
    }

    /** "down" shows what is further down, as a person scrolling would say. */
    private Reply scroll(ControlService service, List<String> args, boolean confirm, boolean quiet)
            throws InterruptedException {
        String way = args.size() == 1 ? args.get(0) : "";
        Point size = service.screenSize();
        int cx = size.x / 2;
        int cy = size.y / 2;
        int dx = size.x * 3 / 10;
        int dy = size.y / 4;
        int[] p;
        switch (way) {
            case "down":
                p = new int[] {cx, cy + dy, cx, cy - dy};
                break;
            case "up":
                p = new int[] {cx, cy - dy, cx, cy + dy};
                break;
            case "right":
                p = new int[] {cx + dx, cy, cx - dx, cy};
                break;
            case "left":
                p = new int[] {cx - dx, cy, cx + dx, cy};
                break;
            default:
                return new Reply(USAGE, "usage: phone scroll down|up|left|right\n");
        }
        Reply refusal = guard(service, service.packageAt(p[0], p[1]), confirm);
        if (refusal != null) {
            return refusal;
        }
        if (!service.swipe(p[0], p[1], p[2], p[3], 350)) {
            return new Reply(FAILED, "phone: Android did not carry out the scroll\n");
        }
        return done(service, "scrolled " + way, quiet, SETTLE_TOUCH_MS);
    }

    private Reply type(ControlService service, List<String> args, boolean append, boolean enter,
            boolean confirm, boolean quiet) {
        if (args.isEmpty() && !enter) {
            return new Reply(USAGE, "usage: phone type TEXT [--append] [--enter]\n");
        }
        String text = join(args);
        AccessibilityNodeInfo field = service.inputField();
        String pkg = field == null || field.getPackageName() == null ? service.settledFrontApp()
            : field.getPackageName().toString();
        Reply refusal = guard(service, pkg, confirm);
        if (refusal != null) {
            return refusal;
        }
        if (field != null && field.isPassword() && !confirm) {
            return new Reply(CONFIRM, "phone: this is a password field. Skoobi does not type "
                + "passwords, PINs or codes; go on only on the owner's explicit request in the "
                + "chat, with PHONE_CONFIRM=1 before the command.\n");
        }
        if (!text.isEmpty()) {
            String problem = service.type(field, text, append);
            if (problem != null) {
                return new Reply(FAILED, "phone: " + problem + "\n");
            }
        }
        String what = text.isEmpty() ? "" : "typed " + text.length() + " characters";
        if (enter) {
            SystemClock.sleep(200);
            if (screenPaused(service)) {
                return pausedPhone();
            }
            // The field may be a new object after its text changed.
            AccessibilityNodeInfo now = service.inputField();
            if (!service.enter(now != null ? now : field)) {
                return new Reply(FAILED, "phone: " + (what.isEmpty() ? "" : what + ", but ")
                    + "this field does not take Enter; tap its search or send button instead\n");
            }
            what = what.isEmpty() ? "pressed Enter" : what + " and pressed Enter";
        }
        return done(service, what, quiet, enter ? SETTLE_TOUCH_MS : SETTLE_TEXT_MS);
    }

    private Reply key(ControlService service, List<String> args, boolean confirm, boolean quiet) {
        String name = args.size() == 1 ? args.get(0) : "";
        int action;
        switch (name) {
            case "back":
                action = ControlService.GLOBAL_ACTION_BACK;
                break;
            case "home":
                action = ControlService.GLOBAL_ACTION_HOME;
                break;
            case "recents":
                action = ControlService.GLOBAL_ACTION_RECENTS;
                break;
            case "notifications":
                action = ControlService.GLOBAL_ACTION_NOTIFICATIONS;
                break;
            case "quick-settings":
                action = ControlService.GLOBAL_ACTION_QUICK_SETTINGS;
                break;
            case "power":
                action = ControlService.GLOBAL_ACTION_POWER_DIALOG;
                break;
            case "lock":
                if (Build.VERSION.SDK_INT < 28) {
                    return new Reply(FAILED, "phone: locking needs Android 9 or newer\n");
                }
                action = ControlService.GLOBAL_ACTION_LOCK_SCREEN;
                break;
            case "enter":
                return type(service, new ArrayList<String>(), false, true, confirm, quiet);
            default:
                return new Reply(USAGE, "usage: phone key back|home|recents|notifications|"
                    + "quick-settings|enter|power|lock\n");
        }
        if (!service.performGlobalAction(action)) {
            return new Reply(FAILED, "phone: Android did not press " + name + "\n");
        }
        return done(service, "pressed " + name, quiet || name.equals("lock"), SETTLE_TOUCH_MS);
    }

    private List<ResolveInfo> launchers() {
        Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> found = context.getPackageManager().queryIntentActivities(main, 0);
        return found == null ? Collections.<ResolveInfo>emptyList() : found;
    }

    private String apps() {
        final PackageManager pm = context.getPackageManager();
        List<String> lines = new ArrayList<>();
        for (ResolveInfo info : launchers()) {
            lines.add(ControlService.clean(info.loadLabel(pm), false) + "  —  "
                + info.activityInfo.packageName);
        }
        Collections.sort(lines, new Comparator<String>() {
            @Override
            public int compare(String a, String b) {
                return a.compareToIgnoreCase(b);
            }
        });
        StringBuilder out = new StringBuilder();
        for (String line : lines) {
            out.append(line).append('\n');
        }
        return out.length() == 0 ? "(no apps are visible to Skoobi)\n" : out.toString();
    }

    private Reply open(ControlService service, String name, boolean quiet) {
        if (name.isEmpty()) {
            return new Reply(USAGE, "usage: phone open NAME|PACKAGE\n");
        }
        if (service.locked()) {
            return lockedPhone();
        }
        PackageManager pm = context.getPackageManager();
        String q = name.toLowerCase(Locale.ROOT);
        ResolveInfo best = null;
        int bestRank = 100;
        int ties = 0;
        for (ResolveInfo info : launchers()) {
            String label = String.valueOf(info.loadLabel(pm)).toLowerCase(Locale.ROOT);
            int rank = info.activityInfo.packageName.equals(name) ? 0 : label.equals(q) ? 1
                : label.startsWith(q) ? 2 : label.contains(q) ? 3 : 100;
            if (rank < bestRank) {
                best = info;
                bestRank = rank;
                ties = 1;
            } else if (rank == bestRank && rank < 100) {
                ties++;
            }
        }
        if (best == null) {
            return new Reply(FAILED, "phone: no app is called \"" + name
                + "\". phone apps lists them.\n");
        }
        if (ties > 1 && bestRank >= 2) {
            return new Reply(FAILED, "phone: " + ties + " apps match \"" + name
                + "\". Give the whole name or the package; phone apps lists them.\n");
        }
        String pkg = best.activityInfo.packageName;
        Intent launch = pm.getLaunchIntentForPackage(pkg);
        if (launch == null) {
            launch = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                .setClassName(pkg, best.activityInfo.name);
        }
        String label = ControlService.clean(best.loadLabel(pm), false) + " (" + pkg + ")";
        return launchApp(service, launch, pkg, label, quiet, "tap the app's icon");
    }

    private Reply openUpdates(ControlService service, boolean quiet) {
        if (!PhoneData.isSamsung()) {
            return new Reply(FAILED, "phone: this update shortcut is for Samsung phones. "
                + "Open the update section in this phone's settings.\n");
        }
        Intent intent = new Intent(SAMSUNG_UPDATE_PANEL).setPackage(SETTINGS_APP);
        ResolveInfo info = context.getPackageManager().resolveActivity(intent,
            PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY);
        if (info == null || info.activityInfo == null || !info.activityInfo.exported
                || (info.activityInfo.applicationInfo.flags & ApplicationInfo.FLAG_SYSTEM) == 0
                || info.activityInfo.permission != null) {
            return new Reply(FAILED, "phone: the public Samsung update panel is unavailable. "
                + "Use phone open com.android.settings and look for «Обновление ПО».\n");
        }
        Reply reply = launchApp(service, intent, SETTINGS_APP, "Samsung Settings", quiet,
            "open Settings and choose «Обновление ПО»");
        if (reply.code != OK) {
            return reply;
        }
        return new Reply(OK, "Requested the Software update page. Read its contents before "
            + "reporting update availability or installation.\n" + reply.out);
    }

    private Reply launchApp(ControlService service, Intent launch, String pkg, String label,
            boolean quiet, String byHand) {
        Reply blocked = launchUnavailable(service);
        if (blocked != null) {
            return blocked;
        }
        if (!service.screenOn()) {
            service.wake();
            long until = SystemClock.uptimeMillis() + SCREEN_WAKE_MS;
            while (!service.screenOn() && !service.lockScreen()
                    && SystemClock.uptimeMillis() < until) {
                SystemClock.sleep(100);
            }
        }
        service.settle();
        blocked = launchUnavailable(service);
        if (blocked != null) {
            return blocked;
        }
        if (!service.screenOn()) {
            return new Reply(FAILED, "phone: Android did not turn the screen on. Ask the owner "
                + "to wake it on the phone, then retry.\n");
        }
        try {
            service.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (RuntimeException e) {
            return new Reply(FAILED, "phone: Android did not start " + pkg + ": " + e + "\n");
        }
        if (waitForApp(service, pkg)) {
            if (quiet) {
                service.settle();
            }
            String currentScreen = quiet ? "" : screen(service, false, false);
            if (launchUnavailable(service) == null && appInFront(service, pkg)) {
                return new Reply(OK, "opened " + label + ". Confirmed in front.\n" + currentScreen);
            }
        }
        blocked = launchUnavailable(service);
        return blocked != null ? blocked : notOpened(service, label, byHand);
    }

    private Reply launchUnavailable(ControlService service) {
        if (ControlService.get() != service) {
            return controlUnavailable();
        }
        if (screenPaused(service)) {
            return pausedPhone();
        }
        if (service.locked()) {
            return lockedPhone();
        }
        return service.lockScreen() ? new Reply(LOCKED, "phone: the lock screen is up. Ask the "
            + "owner to dismiss it on the phone, then repeat the request.\n") : null;
    }

    private static boolean appInFront(ControlService service, String pkg) {
        return service.screenOn() && !service.lockScreen() && pkg.equals(service.frontPackage());
    }

    /** Wait for the requested app to stay in front long enough to finish drawing. */
    private boolean waitForApp(ControlService service, String pkg) {
        long wait = launchWait();
        long start = SystemClock.uptimeMillis();
        long visibleSince = 0;
        do {
            if (launchUnavailable(service) != null) {
                return false;
            }
            long now = SystemClock.uptimeMillis();
            if (appInFront(service, pkg)) {
                visibleSince = visibleSince == 0 ? now : visibleSince;
                if (now - visibleSince >= APP_VISIBLE_MS) {
                    return true;
                }
            } else {
                visibleSince = 0;
            }
            SystemClock.sleep(OPEN_POLL_MS);
        } while (visibleSince != 0 || SystemClock.uptimeMillis() - start
            < (service.screenOn() ? wait : Math.min(wait, OPEN_WAIT_OFF_MS)));
        return false;
    }

    private long launchWait() {
        return Boolean.FALSE.equals(Xiaomi.allowed(context, Xiaomi.OPEN_FROM_BACKGROUND))
            ? OPEN_WAIT_REFUSED_MS : OPEN_WAIT_MS;
    }

    /**
     * A link can redirect to a different app or bring up a chooser. Where pkg
     * is empty, the app is unknown or was in front already and a new window
     * is the sign that Android handled the link.
     */
    private boolean arrived(ControlService service, String front, String mark, String pkg) {
        long wait = launchWait();
        long start = SystemClock.uptimeMillis();
        long hiddenSince = 0;
        boolean there = false;
        do {
            SystemClock.sleep(OPEN_POLL_MS);
            String now = service.frontPackage();
            if (!now.isEmpty()) {
                hiddenSince = 0;
                there = pkg.isEmpty() ? !service.frontMark().equals(mark)
                    : now.equals(pkg) || !now.equals(front);
            } else if (service.hiddenFrontNow() == null) {
                // Nothing to read in front: the window before is giving way and
                // its place is not taken yet. The answer waits.
                hiddenSince = 0;
            } else {
                // A window that never gave its content has the front: one
                // Android hides. If it stays, that is what came up.
                long at = SystemClock.uptimeMillis();
                hiddenSince = hiddenSince == 0 ? at : hiddenSince;
                there = at - hiddenSince >= HIDDEN_FRONT_MS;
            }
        } while (!there && SystemClock.uptimeMillis() - start
            < (service.screenOn() ? wait : Math.min(wait, OPEN_WAIT_OFF_MS)));
        if (there) {
            // Time for the app to draw its first screen.
            long left = SETTLE_LINK_MS - (SystemClock.uptimeMillis() - start);
            SystemClock.sleep(Math.max(left, LINK_VISIBLE_MS));
        }
        return there;
    }

    /** The reply when a start changed nothing on the screen. */
    private Reply notOpened(ControlService service, String what, String byHand) {
        StringBuilder out = new StringBuilder("phone: ");
        Boolean allowed = Xiaomi.allowed(context, Xiaomi.OPEN_FROM_BACKGROUND);
        if (!service.screenOn() || service.lockScreen()) {
            out.append("asked Android to open ").append(what).append(", but ")
                .append(service.screenOn() ? "the lock screen is up: swipe up to open it"
                    : "the screen is off: phone wake turns it on")
                .append(", then try again.");
        } else if (Boolean.FALSE.equals(allowed)) {
            out.append("this phone did not let Skoobi open ").append(what).append(". ")
                .append(XIAOMI_HOW);
        } else {
            out.append("asked Android to open ").append(what).append(", but could not confirm "
                + "it came to the front. phone wait 3 shows the current screen.");
            if (Xiaomi.HERE) {
                out.append(" If not: ").append(XIAOMI_HOW);
            }
        }
        if (service.screenOn() && !service.lockScreen()) {
            out.append(" Until then get there the way a person would: phone key home, then ")
                .append(byHand).append('.');
        }
        return new Reply(FAILED, out.append("\nThe screen as it is:\n")
            .append(screen(service, false, false)).toString());
    }

    private Reply view(ControlService service, String link, boolean quiet) {
        if (link.isEmpty() || !link.matches("[a-zA-Z][a-zA-Z0-9+.-]*:.*")) {
            return new Reply(USAGE, "usage: phone view LINK   (https://… tel:… geo:… market://…)\n");
        }
        if (service.locked()) {
            return lockedPhone();
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(link))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        // The app the link goes to, where Android tells; "" where it does not.
        String pkg = "";
        try {
            ResolveInfo handler = context.getPackageManager().resolveActivity(intent,
                PackageManager.MATCH_DEFAULT_ONLY);
            if (handler != null && handler.activityInfo != null) {
                pkg = handler.activityInfo.packageName;
            }
        } catch (RuntimeException e) {
            // the screen alone will have to tell
        }
        service.settle();
        String front = service.frontPackage();
        String mark = service.frontMark();
        try {
            service.startActivity(intent);
        } catch (ActivityNotFoundException e) {
            return new Reply(FAILED, "phone: no app on this phone opens such links\n");
        } catch (RuntimeException e) {
            return new Reply(FAILED, "phone: Android did not open the link: " + e + "\n");
        }
        boolean sameApp = !pkg.isEmpty() && pkg.equals(front);
        if (sameApp && !Boolean.FALSE.equals(
                Xiaomi.allowed(context, Xiaomi.OPEN_FROM_BACKGROUND))) {
            // The app in front may show the link in the window it has: then
            // nothing on the screen tells a start from a refusal.
            return done(service, "opened the link", quiet, SETTLE_LINK_MS);
        }
        if (!arrived(service, front, mark, sameApp ? "" : pkg)) {
            return notOpened(service, "the link", "open the browser and type the address");
        }
        return done(service, "opened the link", quiet, 0);
    }

    private Reply shot(ControlService service, boolean png) throws InterruptedException {
        String[] why = {""};
        byte[] picture = service.shot(png, why);
        if (picture == null) {
            return new Reply(FAILED, "phone: no picture of the screen: " + why[0] + "\n");
        }
        Point size = service.screenSize();
        Reply reply = new Reply(OK, size.x + "x" + size.y + ", "
            + (png ? "PNG" : "JPEG") + ", " + picture.length / 1024 + " KB\n");
        reply.file = picture;
        return reply;
    }

    private Reply pause(ControlService service, List<String> args, boolean quiet) {
        double seconds = 1;
        if (args.size() == 1) {
            try {
                seconds = Double.parseDouble(args.get(0));
            } catch (NumberFormatException e) {
                return new Reply(USAGE, "usage: phone wait [SECONDS]\n");
            }
        } else if (!args.isEmpty()) {
            return new Reply(USAGE, "usage: phone wait [SECONDS]\n");
        }
        long ms = (long) (Math.max(0, Math.min(seconds, 20)) * 1000);
        SystemClock.sleep(ms);
        return done(service, "waited " + ms / 1000.0 + " s", quiet, 0);
    }

    private static boolean isInt(String s) {
        return s.matches("[0-9]{1,5}");
    }

    private static String join(List<String> args) {
        StringBuilder out = new StringBuilder();
        for (String arg : args) {
            if (out.length() > 0) {
                out.append(' ');
            }
            out.append(arg);
        }
        return out.toString();
    }
}
