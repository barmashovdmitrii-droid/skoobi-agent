package com.skoobi.phone;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.GestureDescription;
import android.accessibilityservice.InputMethod;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.hardware.HardwareBuffer;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.Display;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;

/**
 * Skoobi's hands and eyes on this phone: an accessibility service. While the
 * owner keeps it switched on (Settings, Accessibility), Skoobi can read what is
 * on the screen, tap, swipe, type and press Back or Home, the way a person
 * would. Android itself makes the owner switch it on by hand and lets them
 * switch it off at any moment; without it the app can touch nothing outside
 * itself.
 *
 * Skoobi reaches it through the "phone" command in the app's Ubuntu, which
 * talks to ControlServer; this class only does what it is asked.
 */
public final class ControlService extends AccessibilityService {
    private static final int MAX_NODES = 6000;
    private static final int MAX_DEPTH = 80;
    private static final int TEXT_SHORT = 160;
    private static final int TEXT_FULL = 4000;
    /** After this long without content a window that never gave any counts as hidden. */
    private static final long HIDDEN_AFTER_MS = 1500;
    /** How long to wait for a window that gave its content before and gives none now. */
    private static final long CHANGING_MAX_MS = 4000;
    private static final long SETTLE_STEP_MS = 250;
    private static final long VISIBLE_IDLE_MS = TimeUnit.MINUTES.toMillis(2);
    private static final String VISIBLE_BADGE_TITLE = "SkoobiVisibleSession";
    private static final int READABLE_MAX = 256;
    /** packageAt() and frontApp() for a window that gave its content before and gives none now. */
    static final String CHANGING = "~";
    private static final String LOCAL_CHECK_CLICK = "com.skoobi.phone.LOCAL_CHECK_CLICK";

    private static volatile ControlService instance;
    // The owner's pause survives Android reconnecting the accessibility service.
    private static volatile boolean visiblePaused;

    private final Handler main = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock visibleWakeLock;
    // The window manager owns this view on the main looper.
    private View visibleBadge;
    private long visibleUntil;
    private boolean screenOffRegistered;
    private final Runnable visibleExpiry = new Runnable() {
        @Override
        public void run() {
            visibleSessionState();
        }
    };
    private final BroadcastReceiver screenOff = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) {
                pauseOnScreenOff();
            }
        }
    };
    /**
     * The windows that have given their content at least once, by id. A
     * window gives none in two cases that look the same at one glance:
     * Android hides it from this service for good, or it is opening,
     * closing or giving way to another and will be gone or back in a
     * moment. One that was read before is of the second kind.
     */
    private final LinkedHashSet<Integer> readable = new LinkedHashSet<>();
    /** The elements of the newest list, for "#N". */
    private List<Element> last = Collections.emptyList();

    /** The service currently connected by Android. */
    static ControlService get() {
        return instance;
    }

    /** Android can temporarily disconnect the service while keeping the owner's choice. */
    static boolean enabledInSettings(Context context) {
        String enabled = Settings.Secure.getString(context.getContentResolver(),
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (enabled == null) {
            return false;
        }
        ComponentName service = new ComponentName(context, ControlService.class);
        for (String name : enabled.split(":")) {
            if (service.equals(ComponentName.unflattenFromString(name))) {
                return true;
            }
        }
        return false;
    }

    /** Give Android an identifiable, harmless target for a local accessibility round trip. */
    static void prepareLocalCheck(View button) {
        button.setId(R.id.phone_control_check);
        button.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override
            public boolean performAccessibilityAction(View host, int action, Bundle arguments) {
                if (action == AccessibilityNodeInfo.ACTION_CLICK && arguments != null
                        && arguments.getBoolean(LOCAL_CHECK_CLICK)) {
                    // The framework reached the test button. Do not call its listener again.
                    return host.hasWindowFocus() && host.isShown() && host.isEnabled();
                }
                return super.performAccessibilityAction(host, action, arguments);
            }
        });
    }

    /** Runs on a worker thread. Read the app window and exercise an accessibility action in it. */
    static String checkLocalControl(Context context) {
        ControlService service = get();
        if (service == null) {
            return enabledInSettings(context)
                ? "Служба подключается. Повторите проверку через несколько секунд."
                : "Включите управление Скуби в специальных возможностях Android.";
        }
        if (!service.screenOn() || service.lockScreen()) {
            return "Разблокируйте телефон, откройте Скуби и повторите проверку.";
        }
        try {
            service.fresh();
            AccessibilityNodeInfo root = service.getRootInActiveWindow();
            if (root == null || !context.getPackageName().equals(String.valueOf(root.getPackageName()))) {
                return "Откройте Скуби и повторите проверку.";
            }
            String buttonId = context.getResources().getResourceName(R.id.phone_control_check);
            List<AccessibilityNodeInfo> buttons = root.findAccessibilityNodeInfosByViewId(buttonId);
            if (buttons.size() != 1 || !buttons.get(0).isVisibleToUser()) {
                return "Покажите кнопку проверки на экране Скуби и повторите.";
            }
            Bundle arguments = new Bundle();
            arguments.putBoolean(LOCAL_CHECK_CLICK, true);
            if (service == get() && buttons.get(0).performAction(
                    AccessibilityNodeInfo.ACTION_CLICK, arguments)) {
                return "Проверка пройдена. Скуби прочитал окно и выполнил пробное нажатие.";
            }
        } catch (RuntimeException e) {
            // A window or the accessibility connection can disappear during the check.
        }
        return "Android не подтвердил пробное нажатие. Повторите проверку в Скуби.";
    }

    @Override
    protected void onServiceConnected() {
        watchScreenOff();
        instance = this;
        if (visiblePaused) {
            notifyVisibleSessionChanged();
        }
        new Userland(this).log("phone control: connected");
        ControlServer.start(this);
    }

    @Override
    public boolean onUnbind(Intent intent) {
        boolean wasCurrent = instance == this;
        disconnectVisibleSession();
        if (wasCurrent) {
            new Userland(this).log("phone control: disconnected");
        }
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        disconnectVisibleSession();
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // The screen is read when Skoobi asks, not followed all the time.
    }

    @Override
    public void onInterrupt() {
    }

    // ---- the screen ------------------------------------------------------

    /** One line of the screen's list: an element and the point to tap it at. */
    static final class Element {
        final AccessibilityNodeInfo node;
        final Rect bounds;
        /** Its text, or what stands for it, for "tap by text". */
        final String label;
        final String other;
        final String line;
        final boolean pressable;

        Element(AccessibilityNodeInfo node, Rect bounds, String label, String other,
                String line, boolean pressable) {
            this.node = node;
            this.bounds = bounds;
            this.label = label;
            this.other = other;
            this.line = line;
            this.pressable = pressable;
        }
    }

    /** What is on the screen, as a list for Skoobi to read. */
    static final class Screen {
        final List<Element> elements = new ArrayList<>();
        final StringBuilder text = new StringBuilder();
        boolean keyboard;
        int skipped;
        int visited;
        /** Windows Android shows on the screen but not to this service. */
        int hidden;
        /** Windows that gave their content before and give none now. */
        int changing;
    }

    Point screenSize() {
        Point size = new Point();
        Display display = getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        if (display != null) {
            display.getRealSize(size);
        }
        return size;
    }

    /**
     * Forgets what the framework remembers of the screen. This service asks
     * for few events (every change on the screen would wake the app
     * otherwise), so that copy is not kept up to date: a text that changed
     * inside a window would be read as it was before.
     */
    private void fresh() {
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                clearCache();
            } else {
                // Sending the settings again empties the copy as a side effect.
                AccessibilityServiceInfo info = getServiceInfo();
                if (info != null) {
                    setServiceInfo(info);
                }
            }
        } catch (RuntimeException e) {
            // Reading goes on with what there is.
        }
    }

    /**
     * Reads the windows on the screen, the topmost first. The status bar, the
     * navigation bar and the keyboard's keys are left out unless all is set:
     * they are the same on every screen. Remembers the elements for "#N".
     */
    Screen read(boolean all, boolean full, int limit) {
        List<AccessibilityWindowInfo> windows = settledWindows();
        if (windows == null) {
            // A transition can finish just after the last poll, so check again.
            fresh();
            try {
                windows = getWindows();
            } catch (RuntimeException e) {
                windows = Collections.emptyList();
            }
        }
        boolean on = screenOn();
        Screen screen = new Screen();
        Point size = screenSize();
        Set<AccessibilityNodeInfo> used = new HashSet<>();
        boolean any = false;
        for (AccessibilityWindowInfo window : windows) {
            int type = window.getType();
            if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                screen.keyboard = true;
                if (!all) {
                    continue;
                }
            } else if (type != AccessibilityWindowInfo.TYPE_APPLICATION
                    && type != AccessibilityWindowInfo.TYPE_SYSTEM) {
                continue;
            }
            Rect bounds = new Rect();
            window.getBoundsInScreen(bounds);
            long area = (long) bounds.width() * bounds.height();
            if (!all && type == AccessibilityWindowInfo.TYPE_SYSTEM && !window.isActive()
                    && area * 100 < (long) size.x * size.y * 15) {
                continue; // a bar at an edge of the screen
            }
            AccessibilityNodeInfo root = rootOf(window, true);
            if (root == null) {
                // With the screen off the windows under it give nothing either.
                if (type != AccessibilityWindowInfo.TYPE_INPUT_METHOD && on) {
                    // The window is there, a picture shows it, but nothing of
                    // what is in it reaches this service. Silence here would
                    // read as "nothing is on the screen".
                    any = true;
                    boolean changing = wasReadable(window);
                    if (changing) {
                        screen.changing++;
                    } else {
                        screen.hidden++;
                    }
                    CharSequence title = window.getTitle();
                    String name = title == null ? "" : clean(title, false);
                    screen.text.append("== ").append(name.isEmpty() ? "a window" : "\"" + name + "\"")
                        .append(window.isActive() ? ", in front" : "")
                        .append(changing ? ", changing: it shows nothing yet\n"
                            : ", hidden: Android does not let Skoobi read it\n");
                }
                continue;
            }
            any = true;
            screen.text.append("== ").append(windowName(window, root));
            if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
                screen.text.append(", keyboard");
            } else if (window.isActive()) {
                screen.text.append(", in front");
            }
            screen.text.append('\n');
            walk(root, 0, screen, used, size, full, limit);
        }
        if (!any) {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root != null) {
                screen.text.append("== ").append(root.getPackageName()).append('\n');
                walk(root, 0, screen, used, size, full, limit);
            }
        }
        synchronized (this) {
            last = screen.elements;
        }
        return screen;
    }

    private String windowName(AccessibilityWindowInfo window, AccessibilityNodeInfo root) {
        String pkg = String.valueOf(root.getPackageName());
        CharSequence title = window.getTitle();
        String name = title == null ? "" : clean(title, false);
        if (name.isEmpty()) {
            name = appLabel(pkg);
        }
        return name.isEmpty() || name.equals(pkg) ? pkg : "\"" + name + "\" (" + pkg + ")";
    }

    /** The name the owner knows an app by; "" for one this app may not see. */
    String appLabel(String pkg) {
        try {
            PackageManager pm = getPackageManager();
            return String.valueOf(pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)));
        } catch (PackageManager.NameNotFoundException | RuntimeException e) {
            return "";
        }
    }

    private void walk(AccessibilityNodeInfo node, int depth, Screen screen,
            Set<AccessibilityNodeInfo> used, Point size, boolean full, int limit) {
        if (node == null || depth > MAX_DEPTH || ++screen.visited > MAX_NODES) {
            return;
        }
        if (!node.isVisibleToUser()) {
            return; // and so is everything inside it
        }
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        boolean onScreen = bounds.intersect(0, 0, size.x, size.y) && !bounds.isEmpty();

        boolean password = node.isPassword();
        boolean edit = node.isEditable();
        String text = password ? "" : clean(node.getText(), full);
        String desc = clean(node.getContentDescription(), full);
        String hint = "";
        if (edit) {
            hint = clean(node.getHintText(), false);
            if (node.isShowingHintText()) {
                text = "";
            }
        }
        boolean press = node.isClickable() || node.isLongClickable() || node.isCheckable();
        boolean scroll = node.isScrollable();
        String label = !text.isEmpty() ? text : desc;
        if (press && !edit && label.isEmpty()) {
            // A row or a card that is pressed as a whole: named by what is in it.
            StringBuilder inner = new StringBuilder();
            inside(node, 0, inner, used, new int[] {0});
            label = inner.toString();
        }
        boolean worth = press || edit || scroll || (!label.isEmpty() && !used.contains(node));
        if (onScreen && worth) {
            if (screen.elements.size() >= limit) {
                screen.skipped++;
            } else {
                StringBuilder line = new StringBuilder(shortClass(node.getClassName()));
                if (!label.isEmpty()) {
                    line.append(" \"").append(label).append('"');
                }
                if (!text.isEmpty() && !desc.isEmpty() && !desc.equals(text)) {
                    line.append(" (").append(desc).append(')');
                }
                boolean hinted = edit && text.isEmpty() && !hint.isEmpty() && !hint.equals(label);
                if (hinted) {
                    line.append(" hint \"").append(hint).append('"');
                }
                if (label.isEmpty() && !hinted) {
                    String id = node.getViewIdResourceName();
                    if (id != null) {
                        line.append(" id=").append(id.substring(id.indexOf('/') + 1));
                    }
                }
                line.append(" (").append(bounds.centerX()).append(',').append(bounds.centerY())
                    .append(')');
                StringBuilder flags = new StringBuilder();
                flag(flags, node.isClickable(), "tap");
                flag(flags, node.isLongClickable(), "hold");
                flag(flags, edit, "edit");
                flag(flags, password, "password");
                if (node.isCheckable()) {
                    flag(flags, true, node.isChecked() ? "on" : "off");
                }
                flag(flags, node.isSelected(), "selected");
                flag(flags, scroll, "scroll");
                flag(flags, node.isFocused(), "focus");
                flag(flags, !node.isEnabled(), "disabled");
                if (flags.length() > 0) {
                    line.append(" [").append(flags).append(']');
                }
                Element element = new Element(node, bounds, label,
                    !desc.isEmpty() ? desc : hint, line.toString(), press || edit);
                screen.elements.add(element);
                screen.text.append('#').append(screen.elements.size()).append(' ')
                    .append(element.line).append('\n');
            }
        }
        int children = node.getChildCount();
        for (int i = 0; i < children; i++) {
            walk(node.getChild(i), depth + 1, screen, used, size, full, limit);
        }
    }

    /**
     * Gathers the texts inside a pressable element that has none of its own,
     * and marks them used so they are not listed a second time. Stops at
     * elements that are pressed on their own.
     */
    private void inside(AccessibilityNodeInfo node, int depth, StringBuilder out,
            Set<AccessibilityNodeInfo> used, int[] seen) {
        int children = node.getChildCount();
        for (int i = 0; i < children && depth < 8 && seen[0] < 80 && out.length() < 200; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            seen[0]++;
            if (child == null || !child.isVisibleToUser() || child.isClickable()
                    || child.isCheckable() || child.isEditable()) {
                continue;
            }
            String text = child.isPassword() ? "" : clean(child.getText(), false);
            if (text.isEmpty()) {
                text = clean(child.getContentDescription(), false);
            }
            if (!text.isEmpty()) {
                if (out.length() > 0) {
                    out.append(" · ");
                }
                out.append(text);
                used.add(child);
            }
            inside(child, depth + 1, out, used, seen);
        }
    }

    private static void flag(StringBuilder flags, boolean on, String name) {
        if (on) {
            if (flags.length() > 0) {
                flags.append(' ');
            }
            flags.append(name);
        }
    }

    private static String shortClass(CharSequence name) {
        if (name == null) {
            return "View";
        }
        String s = name.toString();
        return s.substring(s.lastIndexOf('.') + 1);
    }

    /** One line of text: no line breaks, no runs of spaces, not too long. */
    static String clean(CharSequence value, boolean full) {
        if (value == null) {
            return "";
        }
        String s = value.toString().replaceAll("\\s+", " ").replace('"', '\'').trim();
        int max = full ? TEXT_FULL : TEXT_SHORT;
        return s.length() > max ? s.substring(0, max) + "…" : s;
    }

    /** Element N of the newest list (1-based), or null. */
    synchronized Element element(int n) {
        return n >= 1 && n <= last.size() ? last.get(n - 1) : null;
    }

    /**
     * The element whose text is the query, or begins with it, or has it
     * inside, in that order; null if there is none. count gets how many
     * matched as well as the one returned.
     */
    static Element find(List<Element> elements, String query, int[] count) {
        String q = query.toLowerCase(Locale.ROOT).trim();
        Element best = null;
        int bestRank = Integer.MAX_VALUE;
        count[0] = 0;
        for (Element e : elements) {
            int rank = Math.min(rank(e.label, q), rank(e.other, q) + 1);
            if (rank >= 100) {
                continue;
            }
            if (!e.pressable) {
                rank += 10; // a caption next to a button with the same words
            }
            if (rank < bestRank) {
                best = e;
                bestRank = rank;
                count[0] = 1;
            } else if (rank == bestRank) {
                count[0]++;
            }
        }
        return best;
    }

    private static int rank(String text, String q) {
        String t = text.toLowerCase(Locale.ROOT);
        if (t.isEmpty() || q.isEmpty()) {
            return 100;
        }
        return t.equals(q) ? 0 : t.startsWith(q) ? 2 : t.contains(q) ? 4 : 100;
    }

    /**
     * What is in a window; null for one whose content Android keeps from this
     * service. Since Android 14 that is how it treats the windows that ask
     * the owner for a permission or for a choice like the default browser:
     * only a service declared as a tool for people with disabilities reads
     * them, and this one is not.
     */
    private AccessibilityNodeInfo rootOf(AccessibilityWindowInfo window, boolean prefetch) {
        AccessibilityNodeInfo root;
        try {
            // Visibility and package checks need the root alone.
            root = !prefetch && Build.VERSION.SDK_INT >= 33 ? window.getRoot(0) : window.getRoot();
        } catch (RuntimeException e) {
            root = null;
        }
        if (root != null) {
            synchronized (readable) {
                // Taken out and put back, so the windows still in use stay the newest.
                readable.remove(window.getId());
                readable.add(window.getId());
                if (readable.size() > READABLE_MAX) {
                    java.util.Iterator<Integer> oldest = readable.iterator();
                    oldest.next();
                    oldest.remove();
                }
            }
        }
        return root;
    }

    private boolean wasReadable(AccessibilityWindowInfo window) {
        synchronized (readable) {
            return readable.contains(window.getId());
        }
    }

    /** Whether read() lists the window: apps' windows, and the system's when in front or large. */
    private static boolean listed(AccessibilityWindowInfo window, Point size) {
        int type = window.getType();
        if (type == AccessibilityWindowInfo.TYPE_APPLICATION) {
            return true;
        }
        if (type != AccessibilityWindowInfo.TYPE_SYSTEM) {
            return false;
        }
        if (window.isActive()) {
            return true;
        }
        Rect bounds = new Rect();
        window.getBoundsInScreen(bounds);
        return (long) bounds.width() * bounds.height() * 100 >= (long) size.x * size.y * 15;
    }

    /**
     * Remembers the windows that can be read now. Called before anything
     * that changes the screen, so a window that then gives way is known as
     * one that was read, not taken for one Android hides.
     */
    void note() {
        fresh();
        try {
            for (AccessibilityWindowInfo window : getWindows()) {
                rootOf(window, false);
            }
        } catch (RuntimeException e) {
            // nothing to remember
        }
    }

    /**
     * Waits while a window on the screen gives no content. One that gave it
     * before gets CHANGING_MAX_MS to finish what it is doing; one that never
     * did is taken for a hidden window after HIDDEN_AFTER_MS.
     */
    void settle() {
        settledWindows();
    }

    /** Returns the window list only if its final poll found a stable, readable screen. */
    private List<AccessibilityWindowInfo> settledWindows() {
        if (!screenOn()) {
            return null;
        }
        long start = SystemClock.uptimeMillis();
        while (true) {
            boolean hidden = false;
            boolean changing = false;
            fresh();
            List<AccessibilityWindowInfo> windows;
            try {
                Point size = screenSize();
                windows = getWindows();
                if (windows.isEmpty()) {
                    return null; // this Android gives no list of windows to judge by
                }
                boolean front = false;
                for (AccessibilityWindowInfo window : windows) {
                    front |= window.isActive();
                    if (listed(window, size) && rootOf(window, false) == null) {
                        if (wasReadable(window)) {
                            changing = true;
                        } else {
                            hidden = true;
                        }
                    }
                }
                // No window in front at all: one is on its way.
                changing |= !front;
            } catch (RuntimeException e) {
                return null;
            }
            if (!hidden && !changing) {
                return windows;
            }
            long waited = SystemClock.uptimeMillis() - start;
            if (waited >= CHANGING_MAX_MS || !changing && waited >= HIDDEN_AFTER_MS) {
                return null;
            }
            SystemClock.sleep(SETTLE_STEP_MS);
        }
    }

    /** The app of a window; "" for one Android hides, CHANGING for one that only gives nothing now. */
    private String appOf(AccessibilityWindowInfo window) {
        AccessibilityNodeInfo root = rootOf(window, false);
        if (root != null && root.getPackageName() != null) {
            return root.getPackageName().toString();
        }
        return wasReadable(window) ? CHANGING : "";
    }

    /**
     * The package of the topmost window at a point of the screen, once the
     * screen has settled. "" when that window is one Android hides: a touch
     * there would be a touch blind, and the caller treats it as one that
     * needs the owner's word. CHANGING when the window is still on its way
     * in or out.
     */
    String packageAt(int x, int y) {
        settle();
        try {
            Rect bounds = new Rect();
            for (AccessibilityWindowInfo window : getWindows()) {
                if (window.getType() == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY
                        && VISIBLE_BADGE_TITLE.equals(String.valueOf(window.getTitle()))) {
                    continue; // Our status badge is click-through.
                }
                window.getBoundsInScreen(bounds);
                if (bounds.contains(x, y)) {
                    return appOf(window);
                }
            }
        } catch (RuntimeException e) {
            // falls through to the window in front
        }
        return frontApp();
    }

    /** The app of the window in front, with the two marks packageAt() has. */
    private String frontApp() {
        try {
            for (AccessibilityWindowInfo window : getWindows()) {
                if (window.isActive()) {
                    return appOf(window);
                }
            }
        } catch (RuntimeException e) {
            // the plain way is left
        }
        String front = frontPackage();
        return front.isEmpty() ? CHANGING : front;
    }

    /** frontApp() once the screen has settled: where text typed now would go. */
    String settledFrontApp() {
        settle();
        return frontApp();
    }

    /** The package of the window in front; "" for one Skoobi cannot read. */
    String frontPackage() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        return root == null || root.getPackageName() == null ? ""
            : root.getPackageName().toString();
    }

    /** hiddenFrontNow() once the screen has settled. */
    String hiddenFront() {
        settle();
        return screenOn() ? hiddenFrontNow() : null;
    }

    /**
     * The title of the window in front when it gives no content and never
     * did ("" if it has no title); null for any other window in front.
     */
    String hiddenFrontNow() {
        fresh();
        try {
            for (AccessibilityWindowInfo window : getWindows()) {
                if (window.isActive()) {
                    if (rootOf(window, false) != null || wasReadable(window)) {
                        return null;
                    }
                    CharSequence title = window.getTitle();
                    return title == null ? "" : clean(title, false);
                }
            }
        } catch (RuntimeException e) {
            // nothing is known about the window in front
        }
        return null;
    }

    /**
     * A mark of what is in front: the windows of apps on the screen and the
     * app that has the active one. It changes when an app comes up or a window
     * opens, and stays as it is when nothing happened.
     */
    String frontMark() {
        fresh();
        StringBuilder mark = new StringBuilder();
        try {
            for (AccessibilityWindowInfo window : getWindows()) {
                if (window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION) {
                    rootOf(window, false); // remembered, if it can be read
                    mark.append(window.getId()).append(window.isActive() ? "* " : " ");
                }
            }
        } catch (RuntimeException e) {
            // the app in front alone will have to do
        }
        return mark.append(frontPackage()).toString();
    }

    // ---- touch -----------------------------------------------------------

    boolean tap(int x, int y) throws InterruptedException {
        Path path = new Path();
        path.moveTo(x, y);
        return gesture(path, 60);
    }

    boolean hold(int x, int y) throws InterruptedException {
        Path path = new Path();
        path.moveTo(x, y);
        return gesture(path, ViewConfiguration.getLongPressTimeout() + 300L);
    }

    boolean swipe(int x1, int y1, int x2, int y2, long ms) throws InterruptedException {
        Path path = new Path();
        path.moveTo(x1, y1);
        path.lineTo(x2, y2);
        return gesture(path, ms);
    }

    /** Draws one finger along a path; true once Android has played it to the end. */
    private boolean gesture(Path path, long ms) throws InterruptedException {
        GestureDescription gesture = new GestureDescription.Builder()
            .addStroke(new GestureDescription.StrokeDescription(path, 0, Math.max(1, ms)))
            .build();
        final CountDownLatch done = new CountDownLatch(1);
        final boolean[] completed = {false};
        boolean accepted = dispatchGesture(gesture, new GestureResultCallback() {
            @Override
            public void onCompleted(GestureDescription description) {
                completed[0] = true;
                done.countDown();
            }

            @Override
            public void onCancelled(GestureDescription description) {
                done.countDown();
            }
        }, main);
        if (!accepted) {
            return false;
        }
        done.await(ms + 5000, TimeUnit.MILLISECONDS);
        return completed[0];
    }

    // ---- text ------------------------------------------------------------

    /** The field the keyboard would type into, or null. */
    AccessibilityNodeInfo inputField() {
        fresh();
        AccessibilityNodeInfo node = findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (node != null) {
            return node;
        }
        AccessibilityNodeInfo root = getRootInActiveWindow();
        return root == null ? null : root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
    }

    /**
     * Puts text into the field that has focus: in place of what is there, or
     * after it. Null when done, else what went wrong.
     */
    String type(AccessibilityNodeInfo field, String text, boolean append) {
        if (field != null) {
            String value = text;
            if (append && !field.isShowingHintText() && field.getText() != null) {
                value = field.getText() + text;
            }
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value);
            if (field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
                return null;
            }
        }
        // A field that does not take text whole: type through the keyboard's
        // own connection to it (Android 13 and newer).
        if (Build.VERSION.SDK_INT >= 33) {
            InputMethod keyboard = getInputMethod();
            InputMethod.AccessibilityInputConnection connection =
                keyboard == null ? null : keyboard.getCurrentInputConnection();
            if (connection != null) {
                if (!append) {
                    connection.performContextMenuAction(android.R.id.selectAll);
                }
                connection.commitText(text, 1, null);
                return null;
            }
        }
        return field == null ? "no field has focus: tap a text field first"
            : "this field does not take text";
    }

    /** Presses the keyboard's Enter (Search, Send, Go) in the focused field. */
    boolean enter(AccessibilityNodeInfo field) {
        if (field != null && Build.VERSION.SDK_INT >= 30 && field.performAction(
                AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId())) {
            return true;
        }
        if (Build.VERSION.SDK_INT >= 33) {
            InputMethod keyboard = getInputMethod();
            InputMethod.AccessibilityInputConnection connection =
                keyboard == null ? null : keyboard.getCurrentInputConnection();
            if (connection != null) {
                long now = SystemClock.uptimeMillis();
                connection.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN,
                    KeyEvent.KEYCODE_ENTER, 0));
                connection.sendKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP,
                    KeyEvent.KEYCODE_ENTER, 0));
                return true;
            }
        }
        return false;
    }

    // ---- the phone itself ------------------------------------------------

    boolean screenOn() {
        return getSystemService(PowerManager.class).isInteractive();
    }

    /** Locked, and only a PIN, a pattern or a password opens it. */
    boolean locked() {
        return getSystemService(KeyguardManager.class).isDeviceLocked();
    }

    /** The lock screen is up, with or without a PIN behind it. */
    boolean lockScreen() {
        return getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    enum VisibleSessionState {
        IDLE, ACTIVE, PAUSED
    }

    synchronized VisibleSessionState visibleSessionState() {
        if (instance == this && visibleUntil != 0) {
            if (SystemClock.elapsedRealtime() >= visibleUntil) {
                endVisibleSession();
            } else if (!screenOn() || lockScreen()) {
                pauseVisibleSession();
            }
        }
        if (visiblePaused) {
            return VisibleSessionState.PAUSED;
        }
        return visibleUntil == 0 ? VisibleSessionState.IDLE : VisibleSessionState.ACTIVE;
    }

    synchronized boolean startOrRefreshVisibleSession() {
        VisibleSessionState state = visibleSessionState();
        if (state == VisibleSessionState.PAUSED || !holdVisibleScreen()) {
            return false;
        }
        if (state == VisibleSessionState.IDLE) {
            notifyVisibleSessionChanged();
        }
        return true;
    }

    /** Only an explicit owner action on an already unlocked display can resume. */
    synchronized boolean resumeVisibleSession() {
        VisibleSessionState state = visibleSessionState();
        if (!holdVisibleScreen()) {
            return false;
        }
        visiblePaused = false;
        if (state != VisibleSessionState.ACTIVE) {
            notifyVisibleSessionChanged();
        }
        return true;
    }

    synchronized void pauseVisibleSession() {
        if (instance != this || visiblePaused) {
            return;
        }
        visiblePaused = true;
        releaseVisibleScreen();
        notifyVisibleSessionChanged();
    }

    /** Ending a session releases the display but leaves a latched owner pause intact. */
    synchronized void endVisibleSession() {
        if (visibleUntil == 0) {
            return;
        }
        if (instance == this && SystemClock.elapsedRealtime() < visibleUntil
                && (!screenOn() || lockScreen())) {
            pauseVisibleSession();
            return;
        }
        releaseVisibleScreen();
        notifyVisibleSessionChanged();
    }

    private synchronized void pauseOnScreenOff() {
        if (visibleUntil != 0) {
            if (SystemClock.elapsedRealtime() < visibleUntil) {
                pauseVisibleSession();
            } else {
                endVisibleSession();
            }
        }
    }

    @SuppressWarnings("deprecation") // fallback for devices that cannot show the status badge
    private boolean holdVisibleScreen() {
        if (instance != this || !screenOffRegistered || !screenOn() || lockScreen()) {
            return false;
        }
        try {
            if (visibleWakeLock == null) {
                PowerManager pm = getSystemService(PowerManager.class);
                visibleWakeLock = pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK,
                    "SkoobiPhone:visible");
                visibleWakeLock.setReferenceCounted(false);
            }
            visibleWakeLock.acquire(VISIBLE_IDLE_MS);
        } catch (RuntimeException e) {
            Log.w(Userland.TAG, "visible screen hold failed", e);
        }
        visibleUntil = SystemClock.elapsedRealtime() + VISIBLE_IDLE_MS;
        main.removeCallbacks(visibleExpiry);
        main.postDelayed(visibleExpiry, VISIBLE_IDLE_MS);
        return true;
    }

    private void releaseVisibleScreen() {
        visibleUntil = 0;
        main.removeCallbacks(visibleExpiry);
        if (visibleWakeLock != null && visibleWakeLock.isHeld()) {
            visibleWakeLock.release();
        }
    }

    private synchronized void watchScreenOff() {
        if (screenOffRegistered) {
            return;
        }
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(screenOff, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(screenOff, filter);
            }
            screenOffRegistered = true;
        } catch (RuntimeException e) {
            Log.w(Userland.TAG, "screen-off observation unavailable", e);
        }
    }

    private synchronized void disconnectVisibleSession() {
        boolean wasCurrent = instance == this;
        if (wasCurrent) {
            if (visibleUntil > SystemClock.elapsedRealtime() && (!screenOn() || lockScreen())) {
                visiblePaused = true;
            }
            instance = null;
        }
        releaseVisibleScreen();
        removeVisibleBadge();
        if (screenOffRegistered) {
            unregisterReceiver(screenOff);
            screenOffRegistered = false;
        }
        if (wasCurrent) {
            notifyVisibleSessionChanged();
        }
    }

    private void notifyVisibleSessionChanged() {
        main.post(new Runnable() {
            @Override
            public void run() {
                updateVisibleBadge();
                SkoobiService.visibleSessionChanged(getApplicationContext());
            }
        });
    }

    private void updateVisibleBadge() {
        if (instance != this || visibleSessionState() != VisibleSessionState.ACTIVE) {
            removeVisibleBadge();
            return;
        }
        if (visibleBadge != null) {
            return;
        }
        float density = getResources().getDisplayMetrics().density;
        int horizontal = Math.round(8 * density);
        int vertical = Math.round(3 * density);
        TextView badge = new TextView(this);
        badge.setText("Скуби");
        badge.setTextSize(12);
        badge.setTextColor(Color.WHITE);
        badge.setPadding(horizontal, vertical, horizontal, vertical);
        badge.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        GradientDrawable background = new GradientDrawable();
        background.setColor(0xd02b3740);
        background.setCornerRadius(horizontal);
        badge.setBackground(background);

        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
            PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.END;
        params.x = horizontal;
        params.y = horizontal;
        params.setTitle(VISIBLE_BADGE_TITLE);
        try {
            getSystemService(WindowManager.class).addView(badge, params);
            visibleBadge = badge;
        } catch (RuntimeException e) {
            Log.w(Userland.TAG, "visible session badge unavailable", e);
        }
    }

    private void removeVisibleBadge() {
        if (visibleBadge != null) {
            View badge = visibleBadge;
            visibleBadge = null;
            try {
                getSystemService(WindowManager.class).removeViewImmediate(badge);
            } catch (IllegalArgumentException ignored) {
                // Android can already have removed the accessibility window on disconnect.
            }
        }
    }

    @SuppressWarnings("deprecation") // the one way an app has to turn the screen on
    synchronized void wake() {
        PowerManager pm = getSystemService(PowerManager.class);
        if (instance != this || pm.isInteractive() || visibleSessionState() != VisibleSessionState.IDLE) {
            return;
        }
        try {
            PowerManager.WakeLock lock = pm.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK
                | PowerManager.ACQUIRE_CAUSES_WAKEUP, "SkoobiPhone:screen");
            lock.acquire(3000);
        } catch (RuntimeException e) {
            Log.w(Userland.TAG, "wake: " + e);
        }
    }

    /**
     * A picture of the screen as JPEG, or as PNG; null if Android gave none
     * (it gives one a second at the most, and none before Android 11). why
     * gets the reason.
     */
    byte[] shot(final boolean png, final String[] why) throws InterruptedException {
        if (Build.VERSION.SDK_INT < 30) {
            why[0] = "pictures of the screen need Android 11 or newer";
            return null;
        }
        final CountDownLatch done = new CountDownLatch(1);
        final byte[][] result = {null};
        Executor direct = new Executor() {
            @Override
            public void execute(Runnable command) {
                command.run();
            }
        };
        takeScreenshot(Display.DEFAULT_DISPLAY, direct, new TakeScreenshotCallback() {
            @Override
            public void onSuccess(ScreenshotResult screenshot) {
                try {
                    HardwareBuffer buffer = screenshot.getHardwareBuffer();
                    Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, screenshot.getColorSpace());
                    Bitmap bitmap = hardware == null ? null
                        : hardware.copy(Bitmap.Config.ARGB_8888, false);
                    buffer.close();
                    if (bitmap != null) {
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        bitmap.compress(png ? Bitmap.CompressFormat.PNG
                            : Bitmap.CompressFormat.JPEG, 85, out);
                        result[0] = out.toByteArray();
                    }
                } catch (RuntimeException e) {
                    why[0] = String.valueOf(e);
                } finally {
                    done.countDown();
                }
            }

            @Override
            public void onFailure(int errorCode) {
                why[0] = errorCode == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT
                    ? "too soon after the last picture, wait a second"
                    : "Android refused (code " + errorCode + ")";
                done.countDown();
            }
        });
        if (!done.await(10, TimeUnit.SECONDS)) {
            why[0] = "no picture in 10 seconds";
        }
        return result[0];
    }
}
