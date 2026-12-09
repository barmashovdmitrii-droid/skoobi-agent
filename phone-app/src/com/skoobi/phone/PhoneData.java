package com.skoobi.phone;

import android.app.ActivityManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.Resources;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.StatFs;
import android.provider.ContactsContract;
import android.provider.ContactsContract.CommonDataKinds.Email;
import android.provider.ContactsContract.CommonDataKinds.Phone;
import android.provider.ContactsContract.CommonDataKinds.StructuredName;
import android.provider.MediaStore;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.text.Collator;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * The owner's own things on the phone that Skoobi may have besides the screen:
 * files and photos, and contacts. Each is Android's to give, and the owner
 * gives it in the app's card "Файлы, фото и контакты".
 *
 * Files need no command. With the permission Android lets every program of
 * this app into the phone's shared folder, Ubuntu's programs among them, and
 * enter.sh shows that folder to Ubuntu as /sdcard. Photos and contacts are
 * lists Android keeps, so "phone photos" and "phone contacts" read them here.
 * What Skoobi saves into the folder Android has to be asked to list: index().
 */
final class PhoneData {
    static final String CARD = "Файлы, фото и контакты";
    /** The phone's shared folder as Ubuntu sees it (enter.sh). */
    static final String SHARED = "/sdcard";

    static final String READ_CONTACTS = "android.permission.READ_CONTACTS";
    static final String READ_STORAGE = "android.permission.READ_EXTERNAL_STORAGE";
    static final String WRITE_STORAGE = "android.permission.WRITE_EXTERNAL_STORAGE";

    /** Contacts shown for a search unless everyone is asked for. */
    private static final int CONTACTS_SHOWN = 50;
    private static final int PHOTOS_MAX = 200;

    /** A file changed this recently may still be being written. */
    private static final long SETTLED_MS = 5000L;
    /** How long "phone photos" waits for Android to read the files Skoobi saved. */
    private static final long INDEX_WAIT_MS = 4000L;
    private static final int INDEX_AT_ONCE = 200;
    /** Files Android was asked to read, each with the time it was last changed then. */
    private static final Map<String, Long> ASKED = new HashMap<>();

    private PhoneData() {
    }

    static boolean isSamsung() {
        return "samsung".equalsIgnoreCase(Build.MANUFACTURER);
    }

    /** Device information available from Android even when its screen is locked. */
    static void describeDevice(Context context, StringBuilder out) {
        out.append("phone: ").append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
            .append(", Android ").append(Build.VERSION.RELEASE).append('\n');
        String oneUi = oneUiVersion();
        if (!oneUi.isEmpty()) {
            out.append("One UI: ").append(oneUi).append('\n');
        }
        if (!Build.VERSION.SECURITY_PATCH.isEmpty()) {
            out.append("Android security patch: ").append(Build.VERSION.SECURITY_PATCH).append('\n');
        }
        ActivityManager am = context.getSystemService(ActivityManager.class);
        if (am != null) {
            ActivityManager.MemoryInfo memory = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(memory);
            out.append("RAM reported by Android: ").append(gib(memory.totalMem)).append('\n');
        }
        StatFs storage = new StatFs(context.getFilesDir().getPath());
        out.append("internal data partition: ").append(gib(storage.getAvailableBytes()))
            .append(" free of ").append(gib(storage.getTotalBytes())).append('\n');
    }

    private static String gib(long bytes) {
        return String.format(Locale.ROOT, "%.1f GiB", bytes / 1073741824.0);
    }

    private static String oneUiVersion() {
        if (!isSamsung()) {
            return "";
        }
        Process getprop = null;
        try {
            getprop = new ProcessBuilder("/system/bin/getprop", "ro.build.version.oneui").start();
            if (getprop.waitFor(500, TimeUnit.MILLISECONDS) && getprop.exitValue() == 0) {
                try (BufferedReader in = new BufferedReader(new InputStreamReader(
                        getprop.getInputStream(), StandardCharsets.UTF_8))) {
                    String raw = in.readLine();
                    if (raw != null && raw.matches("[1-9][0-9]{4,5}")) {
                        int version = Integer.parseInt(raw);
                        int patch = version % 100;
                        return version / 10000 + "." + version / 100 % 100
                            + (patch == 0 ? "" : "." + patch);
                    }
                }
            }
        } catch (IOException | SecurityException e) {
            // A firmware can withhold this optional property from apps.
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            if (getprop != null) {
                getprop.destroy();
            }
        }
        return "";
    }

    /**
     * True when the owner let Skoobi into the phone's shared folder: "all
     * files access" since Android 11, the storage permission before it.
     */
    static boolean filesAllowed(Context context) {
        if (Build.VERSION.SDK_INT >= 30) {
            return Environment.isExternalStorageManager();
        }
        return context.checkSelfPermission(WRITE_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean contactsAllowed(Context context) {
        return context.checkSelfPermission(READ_CONTACTS) == PackageManager.PERMISSION_GRANTED;
    }

    // ---- contacts --------------------------------------------------------

    /** One person of the phone book as the owner sees them: the entries of all accounts joined. */
    private static final class Person {
        String name = "";
        /** Digits of a number to the number as written, with its kind: one line per number. */
        final Map<String, String> phones = new LinkedHashMap<>();
        final List<String> emails = new ArrayList<>();

        /** True when the word is in the name or an e-mail, or its digits are in a number. */
        boolean has(String word) {
            if (name.toLowerCase(Locale.ROOT).contains(word)) {
                return true;
            }
            for (String email : emails) {
                if (email.toLowerCase(Locale.ROOT).contains(word)) {
                    return true;
                }
            }
            String digits = digits(word);
            if (digits.length() < 3 || digits.length() * 2 < word.length()) {
                return false; // a word, not a number
            }
            // 8 701 … and +7 701 … are one number: the last ten digits tell.
            String tail = digits.length() > 10 ? digits.substring(digits.length() - 10) : digits;
            for (String number : phones.keySet()) {
                if (number.contains(tail)) {
                    return true;
                }
            }
            return false;
        }

        String line() {
            StringBuilder out = new StringBuilder(name.isEmpty() ? "(no name)" : name);
            String between = ": ";
            for (String phone : phones.values()) {
                out.append(between).append(phone);
                between = ", ";
            }
            for (String email : emails) {
                out.append(between).append(email);
                between = ", ";
            }
            return out.toString();
        }
    }

    private static String digits(String s) {
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c >= '0' && c <= '9') {
                out.append(c);
            }
        }
        return out.toString();
    }

    /**
     * What "phone contacts" prints. Without a text and without `all` only how
     * many there are: the whole phone book is not something to print by the way.
     */
    static String contacts(Context context, String text, boolean all) {
        List<Person> people = people(context);
        String wanted = text.trim().toLowerCase(Locale.ROOT);
        if (wanted.isEmpty() && !all) {
            return "contacts: " + people.size() + "\n"
                + "phone contacts TEXT finds those whose name, number or e-mail has TEXT; "
                + "phone contacts --all lists everyone.\n";
        }
        List<Person> found = new ArrayList<>();
        String[] words = wanted.isEmpty() ? new String[0] : wanted.split("\\s+");
        for (Person person : people) {
            boolean fits = true;
            for (String word : words) {
                fits &= person.has(word);
            }
            if (fits) {
                found.add(person);
            }
        }
        if (found.isEmpty()) {
            return wanted.isEmpty() ? "contacts: 0\n" : "";
        }
        final Collator order = Collator.getInstance();
        Collections.sort(found, new Comparator<Person>() {
            @Override
            public int compare(Person a, Person b) {
                if (a.name.isEmpty() != b.name.isEmpty()) {
                    return a.name.isEmpty() ? 1 : -1;
                }
                return order.compare(a.name, b.name);
            }
        });
        int shown = all ? found.size() : Math.min(found.size(), CONTACTS_SHOWN);
        StringBuilder out = new StringBuilder();
        out.append(wanted.isEmpty() ? people.size() + " contacts:\n"
            : found.size() + " of " + people.size() + " contacts:\n");
        for (int i = 0; i < shown; i++) {
            out.append(found.get(i).line()).append('\n');
        }
        if (shown < found.size()) {
            out.append("… and ").append(found.size() - shown)
                .append(" more; a longer TEXT narrows it, --all shows them all\n");
        }
        return out.toString();
    }

    /** Everyone in the phone book: names, numbers and e-mails. */
    private static List<Person> people(Context context) {
        Map<Long, Person> byId = new LinkedHashMap<>();
        Resources resources = context.getResources();
        String[] columns = {ContactsContract.Data.CONTACT_ID, ContactsContract.Data.DISPLAY_NAME,
            ContactsContract.Data.MIMETYPE, ContactsContract.Data.DATA1,
            ContactsContract.Data.DATA2, ContactsContract.Data.DATA3};
        String[] kinds = {StructuredName.CONTENT_ITEM_TYPE, Phone.CONTENT_ITEM_TYPE,
            Email.CONTENT_ITEM_TYPE};
        try (Cursor c = context.getContentResolver().query(ContactsContract.Data.CONTENT_URI,
                columns, ContactsContract.Data.MIMETYPE + " IN (?, ?, ?)", kinds, null)) {
            while (c != null && c.moveToNext()) {
                long id = c.getLong(0);
                Person person = byId.get(id);
                if (person == null) {
                    person = new Person();
                    byId.put(id, person);
                }
                String name = c.getString(1);
                if (person.name.isEmpty() && name != null) {
                    person.name = name.trim();
                }
                String kind = c.getString(2);
                String value = c.getString(3);
                if (value == null || value.trim().isEmpty()) {
                    continue;
                }
                value = value.trim();
                if (Phone.CONTENT_ITEM_TYPE.equals(kind)) {
                    String digits = digits(value);
                    String key = digits.isEmpty() ? value : digits;
                    if (!person.phones.containsKey(key)) {
                        CharSequence label = Phone.getTypeLabel(resources, c.getInt(4),
                            c.getString(5));
                        person.phones.put(key, label == null || label.length() == 0 ? value
                            : value + " (" + label + ")");
                    }
                } else if (Email.CONTENT_ITEM_TYPE.equals(kind) && !person.emails.contains(value)) {
                    person.emails.add(value);
                }
            }
        }
        return new ArrayList<>(byId.values());
    }

    // ---- what Skoobi saved -----------------------------------------------

    /**
     * Has Android read the files Skoobi saved into the shared folder. A file
     * made in the folder itself, the way Ubuntu's programs make it, Android
     * lists as unfinished: without a size or a date, and the gallery and the
     * other apps do not show it until the phone tidies its list on some idle
     * night. So the app asks for its own unfinished files that have stopped
     * changing, each once: the service every minute, "phone photos" before it
     * lists. Returns how many files it asked for, having waited up to `waitMs`
     * for Android to read them.
     */
    static int index(Context context, long waitMs) {
        if (Build.VERSION.SDK_INT < 30 || !filesAllowed(context)) {
            return 0; // before Android 11 the folder's files are not listed by themselves
        }
        List<String> paths = new ArrayList<>();
        Bundle query = new Bundle();
        query.putString(ContentResolver.QUERY_ARG_SQL_SELECTION, "is_pending=1");
        query.putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE);
        String own = context.getPackageName();
        long now = System.currentTimeMillis();
        synchronized (ASKED) {
            if (ASKED.size() > 5000) {
                ASKED.clear();
            }
            try (Cursor c = context.getContentResolver().query(
                    MediaStore.Files.getContentUri("external"),
                    new String[] {"_data", "owner_package_name"}, query, null)) {
                while (c != null && paths.size() < INDEX_AT_ONCE && c.moveToNext()) {
                    String path = c.getString(0);
                    if (path == null || !own.equals(c.getString(1))) {
                        continue; // another app's file is that app's to finish
                    }
                    File file = new File(path);
                    if (file.getName().startsWith(".pending-") || !file.isFile()) {
                        continue;
                    }
                    long changed = file.lastModified();
                    Long asked = ASKED.get(path);
                    if (Math.abs(now - changed) < SETTLED_MS
                            || asked != null && asked == changed) {
                        continue;
                    }
                    ASKED.put(path, changed);
                    paths.add(path);
                }
            }
        }
        if (paths.isEmpty()) {
            return 0;
        }
        final CountDownLatch read = new CountDownLatch(paths.size());
        MediaScannerConnection.scanFile(context.getApplicationContext(),
            paths.toArray(new String[0]), null,
            new MediaScannerConnection.OnScanCompletedListener() {
                @Override
                public void onScanCompleted(String path, Uri uri) {
                    read.countDown();
                }
            });
        if (waitMs > 0) {
            try {
                read.await(waitMs, TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        return paths.size();
    }

    // ---- photos ----------------------------------------------------------

    /**
     * What "phone photos" prints: the newest photos and videos Android knows
     * of, each with its file as Ubuntu sees it. `text` keeps those with it in
     * the path. An empty answer means there are none. Android's list is what
     * the gallery shows: another app's unfinished file is not in it.
     */
    static String photos(Context context, int count, String text) {
        try {
            index(context, INDEX_WAIT_MS); // what Skoobi has just saved is in the list too
        } catch (RuntimeException e) {
            // the list is still worth printing
        }
        count = Math.max(1, Math.min(count, PHOTOS_MAX));
        String wanted = text.trim().toLowerCase(Locale.ROOT);
        String root = Environment.getExternalStorageDirectory().getPath();
        String[] columns = {"_data", "media_type", "date_added", "date_modified", "datetaken",
            "_size", "width", "height", "duration"};
        StringBuilder out = new StringBuilder();
        SimpleDateFormat when = new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.ROOT);
        int total = 0;
        int listed = 0;
        try (Cursor c = context.getContentResolver().query(
                MediaStore.Files.getContentUri("external"), columns,
                "media_type IN (1, 3)", null, "date_added DESC, _id DESC")) {
            while (c != null && c.moveToNext()) {
                String path = c.getString(0);
                if (path == null
                        || !wanted.isEmpty() && !path.toLowerCase(Locale.ROOT).contains(wanted)) {
                    continue;
                }
                total++;
                if (listed >= count) {
                    continue;
                }
                listed++;
                long taken = c.isNull(4) ? 0 : c.getLong(4);
                long changed = c.isNull(3) ? 0 : c.getLong(3);
                long bytes = c.isNull(5) ? 0 : c.getLong(5);
                if (changed <= 0 || bytes <= 0) { // Android has not read the file yet
                    File file = new File(path);
                    changed = changed > 0 ? changed : file.lastModified() / 1000;
                    changed = changed > 0 ? changed : c.getLong(2);
                    bytes = bytes > 0 ? bytes : file.length();
                }
                out.append(when.format(new Date(taken > 0 ? taken : changed * 1000L)))
                    .append("  ")
                    .append(path.startsWith(root + "/") ? SHARED + path.substring(root.length())
                        : path);
                if (c.getInt(1) == 3) {
                    long seconds = (c.isNull(8) ? 0 : c.getLong(8)) / 1000;
                    out.append("  video ").append(seconds / 60).append(':')
                        .append(String.format(Locale.ROOT, "%02d", seconds % 60));
                }
                if (!c.isNull(6) && !c.isNull(7) && c.getInt(6) > 0) {
                    out.append("  ").append(c.getInt(6)).append('x').append(c.getInt(7));
                }
                out.append("  ").append(size(bytes)).append('\n');
            }
        }
        if (listed == 0) {
            return "";
        }
        return "the newest " + listed + " of " + total + " photos and videos"
            + (wanted.isEmpty() ? "" : " with \"" + text.trim() + "\" in the path") + ":\n" + out;
    }

    private static String size(long bytes) {
        if (bytes >= 10L * 1024 * 1024) {
            return bytes / (1024 * 1024) + " MB";
        }
        if (bytes >= 1024 * 1024) {
            return String.format(Locale.ROOT, "%.1f MB", bytes / (1024.0 * 1024.0));
        }
        return Math.max(1, bytes / 1024) + " KB";
    }
}
