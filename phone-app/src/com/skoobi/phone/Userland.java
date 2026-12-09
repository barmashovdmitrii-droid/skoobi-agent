package com.skoobi.phone;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.AssetManager;
import android.os.Build;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Ubuntu inside the app: proot from the APK's assets, an Ubuntu Base root file
 * system in the app's own files folder, and Skoobi installed in it. All of it
 * runs as the app itself: no adb, no root.
 *
 * proot, its loader and its libraries come as native libraries of the APK
 * (lib*.so), the one place Android lets apps start programs from.
 *
 * Layout of the files folder:
 *   proot/lib/  libtalloc.so.2, a link to libtalloc.so among the native libraries
 *   bin/        the scripts, from the APK
 *   fake-proc/  stand-ins for /proc files Android hides from apps
 *   rootfs/     Ubuntu; Skoobi lives in rootfs/home/skoobi
 *   state/      one marker file per finished install step, abilities.level,
 *               and the setup's state: bot, pair-code, owner-pending,
 *               token.pending, name.pending
 *   logs/       app.log, setup.log, install.log, abilities.log, upgrade.log,
 *               skoobi.log
 *   status.txt  what the app is doing, for the screen
 *   hold        present while the owner has stopped Skoobi
 */
final class Userland {
    static final String TAG = "SkoobiPhone";

    /** Ubuntu Base 24.04 for arm64, 30 MB, checked against this SHA-256. */
    private static final String UBUNTU_URL =
        "https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/"
        + "ubuntu-base-24.04.5-base-arm64.tar.gz";
    private static final String UBUNTU_SHA256 =
        "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2";

    /** The name a new install of Skoobi gives itself; the owner may pick another in setup. */
    private static final String ASSISTANT_NAME = "Scooby";

    /**
     * What a Skoobi set up by this app has beyond the bare install: the
     * programs of abilities-root.sh, the voice, memory and search of abilities.sh, and
     * the Skoobi version install-skoobi.sh names. Raise it when those scripts
     * learn something new or owner-prompt.txt tells Skoobi something new; every
     * install then runs them again.
     */
    private static final int ABILITIES_LEVEL = 6;

    private static final long STEP_TIMEOUT_MS = 90 * 60 * 1000L;
    private static final Pattern VERSION = Pattern.compile("\"version\"\\s*:\\s*\"([^\"]+)\"");
    private static final long SKOOBI_LOG_MAX = 10L * 1024 * 1024;
    private static final long APP_LOG_MAX = 2L * 1024 * 1024;

    /** Reports progress to the owner (the notification and the app's screen). */
    interface Progress {
        void say(String text);
    }

    private final Context context;
    final File files;
    final File rootfs;
    final File home;
    final File logs;
    private final File prootDir;
    private final File binDir;
    private final File tmp;
    private final File fakeProc;
    private final File stateDir;

    Userland(Context context) {
        this.context = context.getApplicationContext();
        files = this.context.getFilesDir();
        rootfs = new File(files, "rootfs");
        home = new File(rootfs, "home/skoobi");
        logs = new File(files, "logs");
        prootDir = new File(files, "proot");
        binDir = new File(files, "bin");
        tmp = new File(files, "tmp");
        fakeProc = new File(files, "fake-proc");
        stateDir = new File(files, "state");
    }

    // ---- install ---------------------------------------------------------

    /**
     * Copies the scripts out of the APK and links proot's library, once per
     * app version: each update moves the native library folder.
     */
    void prepareRuntime() throws IOException {
        File stampFile = new File(prootDir, ".version");
        String stamp = versionStamp();
        if (stamp.equals(readSmall(stampFile).trim())) {
            return;
        }
        deleteTree(prootDir);
        deleteTree(binDir);
        File lib = new File(prootDir, "lib");
        mkdirs(lib);
        try {
            Os.symlink(new File(nativeDir(), "libtalloc.so").getPath(),
                new File(lib, "libtalloc.so.2").getPath());
        } catch (ErrnoException e) {
            throw new IOException("symlink libtalloc.so.2: " + e.getMessage());
        }
        copyAssets("scripts", binDir);
        writeFakeProc();
        mkdirs(tmp);
        mkdirs(logs);
        mkdirs(stateDir);
        File oldSignInLog = new File(logs, "signin.log");
        if (oldSignInLog.exists() && !oldSignInLog.delete()) {
            log("could not remove legacy sign-in output");
        }
        writeSmall(stampFile, stamp + "\n");
        log("runtime ready: " + stamp);
        String memory = memoryNote();
        if (!memory.isEmpty()) {
            log("Память по смыслу: " + memory);
        }
    }

    boolean installed() {
        return marker("skoobi").exists();
    }

    /** The active bundle is selected only after Ubuntu can run it. */
    String nodeVersion() {
        File node = new File(rootfs, "opt/skoobi/node");
        if (!new File(node, "bin/node").isFile() || !new File(node, "bin/npm").isFile()) {
            return "";
        }
        String version = readSmall(new File(node, ".skoobi-version")).trim();
        return version.matches("26\\.\\d+\\.\\d+") ? version : "";
    }

    boolean nodeRuntimeReady() {
        return !nodeVersion().isEmpty();
    }

    /** The installer has verified the Codex CLI, even if Skoobi is still being installed. */
    boolean canStartCodexLogin() {
        return nodeRuntimeReady()
            && new File(home, ".local/share/skoobi-kit/codex-ready").isFile()
            && new File(home, ".local/bin/codex").isFile();
    }

    /** A failed migration may be retried in the background of a healthy old install. */
    boolean canRunPreviousNode() {
        try {
            return run(false, "node-check", 30 * 1000L, null, "/bin/bash",
                "/opt/skoobi/install-skoobi.sh", "check-runtime") == 0;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        } catch (IOException e) {
            log("could not verify the previous Node runtime: " + e.getMessage());
            return false;
        }
    }

    /**
     * Runs whatever install steps are not done yet: Ubuntu, then packages and
     * Node.js, then Codex and Skoobi. Each step is marked done only when it
     * finishes, so after a failure the next call picks up from that step.
     */
    void install(Progress progress) throws IOException, InterruptedException {
        if (!marker("rootfs").exists()) {
            installRootfs(progress);
            touch(marker("rootfs"));
        }
        if (!marker("setup").exists()) {
            progress.say("Ставлю пакеты Ubuntu, это может занять несколько минут");
            copyIntoRootfs("setup.sh", "opt/skoobi/setup.sh");
            int code = run(true, "setup", STEP_TIMEOUT_MS, progress, "/bin/bash",
                "/opt/skoobi/setup.sh", String.valueOf(Os.getuid()),
                String.valueOf(Os.getgid()), TimeZone.getDefault().getID());
            if (code != 0) {
                throw new IOException("пакеты не встали (код " + code + "), подробности в logs/setup.log");
            }
            touch(marker("setup"));
        }
        boolean existing = installed();
        if (!existing || !nodeRuntimeReady()) {
            progress.say(existing ? "Перевожу установленный Скуби на Node.js 26"
                : "Подготавливаю Node.js и Codex для Скуби");
            copyIntoRootfs("node-runtime.sh", "opt/skoobi/node-runtime.sh");
            copyIntoRootfs("node-profile.sh", "etc/profile.d/skoobi-node.sh");
            copyIntoRootfs("install-skoobi.sh", "opt/skoobi/install-skoobi.sh");
            int code = run(false, "install", STEP_TIMEOUT_MS, progress, "/bin/bash",
                "/opt/skoobi/install-skoobi.sh", existing ? "migrate-node" : "install", ASSISTANT_NAME);
            if (code != 0) {
                throw new IOException("не удалось подготовить Скуби и Node.js (код " + code
                    + "), подробности в logs/install.log");
            }
            if (!nodeRuntimeReady()) {
                throw new IOException("Node.js 26 не активирован, подробности в logs/install.log");
            }
            if (!existing) {
                touch(marker("skoobi"));
            }
        }
    }

    // ---- abilities -------------------------------------------------------

    /** True once this Skoobi has everything this version of the app sets up. */
    boolean abilitiesDone() {
        return String.valueOf(ABILITIES_LEVEL).equals(readState("abilities.level"));
    }

    /**
     * What abilities.sh wrote about memory by meaning on this device: "local-e5"
     * or "off", then the milliseconds of a search after a pause, or why it is
     * off ("memory", "storage", "failed"). Empty words before it was tried.
     */
    private String[] memoryChoice() {
        String[] w = readSmall(new File(home, ".local/share/skoobi-kit/memory.choice"))
            .trim().split("\\s+");
        return w.length >= 2 ? w : new String[] {"", ""};
    }

    /** True when memory by meaning is set up here, on or switched off by the owner. */
    boolean memoryInstalled() {
        return "local-e5".equals(memoryChoice()[0]);
    }

    /** True while Skoobi searches its memory by meaning. */
    boolean memoryOn() {
        return memoryInstalled() && "local-e5".equals(envValue("SKOOBI_MEMORY_SEMANTIC"));
    }

    /**
     * The owner's switch. Skoobi reads the setting before every answer, so it
     * needs no restart; abilities.sh leaves a setting it did not write alone.
     */
    void switchMemory(boolean on) throws IOException {
        setEnv("SKOOBI_MEMORY_SEMANTIC", on ? "local-e5" : "off");
        log("memory by meaning: switched " + (on ? "on" : "off") + " by the owner");
    }

    /** How long a search by meaning takes here after a pause, as "1,5 с". */
    String memorySeconds() {
        return seconds(memoryChoice()[1]);
    }

    /**
     * The state of memory by meaning on this device in a few words for the
     * owner; "" before it was tried. The device decides it: the search has to
     * answer within the time Skoobi gives it.
     */
    String memoryNote() {
        String[] w = memoryChoice();
        if (w[0].isEmpty()) {
            return "";
        }
        String words = " Скуби ищет в памяти по словам";
        if (memoryInstalled()) {
            return memoryOn() ? "включена, поиск занимает до " + seconds(w[1])
                : "выключена вами." + words;
        }
        if ("memory".equals(w[1])) {
            return "выключена, ей нужно 4 ГБ оперативной памяти." + words;
        }
        if ("storage".equals(w[1])) {
            return "выключена, ей нужно 1,5 ГБ свободного места." + words;
        }
        if ("failed".equals(w[1])) {
            return "не установилась." + words;
        }
        return "выключена, это устройство ищет слишком медленно (" + seconds(w[1]) + ")."
            + words;
    }

    /** "1549" milliseconds as "1,5 с". */
    private static String seconds(String ms) {
        try {
            long tenths = Math.round(Long.parseLong(ms) / 100.0);
            return tenths / 10 + "," + tenths % 10 + " с";
        } catch (NumberFormatException e) {
            return "? с";
        }
    }

    /**
     * Brings an installed Skoobi up to what this app sets up, while Skoobi
     * runs: the programs for voice and documents, voice messages in and voice
     * answers out, memory by meaning, web search, and Skoobi's own update.
     * Returns once all of it
     * is there; Skoobi then has to be restarted to pick it up. Every part
     * skips what is already done, so after a failure or an interruption the
     * next call goes on from there.
     */
    void installAbilities(Progress progress) throws IOException, InterruptedException {
        copyIntoRootfs("abilities-root.sh", "opt/skoobi/abilities-root.sh");
        copyIntoRootfs("abilities.sh", "opt/skoobi/abilities.sh");
        copyIntoRootfs("install-skoobi.sh", "opt/skoobi/install-skoobi.sh");
        copyIntoRootfs(ownerPromptAsset(), "opt/skoobi/owner-prompt.txt");
        ability(true, "abilities", progress, "программы для голоса и документов",
            "/opt/skoobi/abilities-root.sh");
        // The speech installers are provided by the new agent on both fresh
        // installs and upgrades from 0.7.11. Run them once, after the upgrade.
        String before = skoobiVersion();
        ability(false, "upgrade", progress, "обновление Скуби",
            "/opt/skoobi/install-skoobi.sh", "upgrade");
        String after = skoobiVersion();
        if (!after.equals(before)) {
            log("Skoobi " + before + " -> " + after);
        }
        ability(false, "abilities", progress, "голос, память и поиск", "/opt/skoobi/abilities.sh");
        writeState("abilities.level", String.valueOf(ABILITIES_LEVEL));
    }

    private void ability(boolean root, String name, Progress progress, String what,
            String script, String... args) throws IOException, InterruptedException {
        String[] command = new String[args.length + 2];
        command[0] = "/bin/bash";
        command[1] = script;
        System.arraycopy(args, 0, command, 2, args.length);
        int code = run(root, name, STEP_TIMEOUT_MS, progress, command);
        if (code != 0) {
            throw new IOException(what + " (код " + code + "), подробности в logs/" + name + ".log");
        }
    }

    /**
     * The text that tells Skoobi where it runs and what tools it has; setup-owner.sh
     * and abilities.sh put it into the owner's chat from /opt/skoobi/owner-prompt.txt.
     * A Rokid Station gets its own text, about the station and its "station"
     * command: the phone's text there would take those away from Skoobi.
     */
    private static String ownerPromptAsset() {
        return onRokidStation() ? "owner-prompt-station.txt" : "owner-prompt.txt";
    }

    /** True on a Rokid Station, the box Rokid's glasses plug into (its model is "RG-station2"). */
    static boolean onRokidStation() {
        return "rokid".equalsIgnoreCase(Build.MANUFACTURER) && Build.MODEL != null
            && Build.MODEL.toLowerCase(Locale.ROOT).startsWith("rg-station");
    }

    /** The installed Skoobi's version, from its package.json; "" if it cannot be read. */
    String skoobiVersion() {
        Matcher m = VERSION.matcher(
            readSmall(new File(home, ".skoobi/app/skoobi-agent/package.json")));
        return m.find() ? m.group(1) : "";
    }

    private void installRootfs(Progress progress) throws IOException {
        File tarball = new File(tmp, "ubuntu-base.tar.gz");
        if (!tarball.exists()) {
            download(UBUNTU_URL, tarball, UBUNTU_SHA256, progress);
        }
        progress.say("Распаковываю Ubuntu");
        File staging = new File(files, "rootfs.new");
        deleteTree(staging);
        deleteTree(rootfs); // left from an unfinished install
        long started = System.currentTimeMillis();
        try (InputStream in = new FileInputStream(tarball)) {
            Tar.extractGz(in, staging);
        }
        if (!staging.renameTo(rootfs)) {
            throw new IOException("cannot rename " + staging);
        }
        if (!tarball.delete()) {
            log("could not delete " + tarball);
        }
        log("Ubuntu unpacked in " + (System.currentTimeMillis() - started) / 1000 + " s");
    }

    private void download(String url, File dest, String sha256, Progress progress)
            throws IOException {
        mkdirs(dest.getParentFile());
        File part = new File(dest.getPath() + ".part");
        IOException last = null;
        for (int attempt = 1; attempt <= 3; attempt++) {
            try {
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(30 * 1000);
                c.setReadTimeout(60 * 1000);
                try {
                    int code = c.getResponseCode();
                    if (code != HttpURLConnection.HTTP_OK) {
                        throw new IOException("HTTP " + code + " for " + url);
                    }
                    long total = c.getContentLengthLong();
                    try (InputStream in = c.getInputStream();
                         OutputStream out = new FileOutputStream(part)) {
                        byte[] buf = new byte[1 << 16];
                        long done = 0;
                        long nextReport = 0;
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            out.write(buf, 0, n);
                            md.update(buf, 0, n);
                            done += n;
                            if (done >= nextReport) {
                                progress.say("Скачиваю Ubuntu: " + mb(done)
                                    + (total > 0 ? " из " + mb(total) : "") + " МБ");
                                nextReport = done + 5L * 1024 * 1024;
                            }
                        }
                    }
                } finally {
                    c.disconnect();
                }
                String got = hex(md.digest());
                if (!got.equals(sha256)) {
                    throw new IOException("архив Ubuntu не совпал по контрольной сумме");
                }
                if (!part.renameTo(dest)) {
                    throw new IOException("cannot rename " + part);
                }
                return;
            } catch (NoSuchAlgorithmException e) {
                throw new IOException(e);
            } catch (IOException e) {
                last = e;
                part.delete();
                log("download, attempt " + attempt + ": " + e);
                try {
                    Thread.sleep(5000L * attempt);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("interrupted");
                }
            }
        }
        throw last;
    }

    /** True once Skoobi has a Telegram token in its .env and Codex is signed in. */
    boolean ready() {
        return hasValue(env(), "TELEGRAM_BOT_TOKEN") && signedIn();
    }

    File instance() {
        return new File(home, ".skoobi/instances/default");
    }

    private File env() {
        return new File(instance(), ".env");
    }

    // ---- setup state -----------------------------------------------------

    /** A token is saved: in Skoobi's .env, or waiting for Skoobi to be installed. */
    boolean hasToken() {
        return !token().isEmpty();
    }

    boolean signedIn() {
        return new File(home, ".codex/auth.json").isFile();
    }

    /** Skoobi has an owner (`skoobi owner init` wrote it to the .env). */
    boolean ownerSet() {
        return hasValue(env(), "OWNER_TELEGRAM_USER_IDS");
    }

    /** The bot token; never log or show it. */
    String token() {
        String pending = readState("token.pending").trim();
        return pending.isEmpty() ? envValue("TELEGRAM_BOT_TOKEN") : pending;
    }

    void saveToken(String token) throws IOException {
        synchronized (ENV_LOCK) {
            if (env().isFile()) {
                setEnvLocked("TELEGRAM_BOT_TOKEN", token);
                deleteState("token.pending");
            } else {
                writeSmall(new File(stateDir, "token.pending"), token + "\n");
            }
        }
    }

    void saveName(String name) throws IOException {
        if (env().isFile()) {
            setEnv("ASSISTANT_NAME", name);
        } else {
            writeState("name.pending", name);
        }
    }

    /** Moves a token and a name saved during the install into Skoobi's .env. */
    void applyPendingSetup() throws IOException {
        if (!env().isFile()) {
            return;
        }
        synchronized (ENV_LOCK) {
            String token = readState("token.pending");
            if (!token.isEmpty()) {
                setEnvLocked("TELEGRAM_BOT_TOKEN", token);
                deleteState("token.pending");
            }
        }
        String name = readState("name.pending").trim();
        if (!name.isEmpty()) {
            setEnv("ASSISTANT_NAME", name);
            deleteState("name.pending");
        }
    }

    /** The Telegram user id that paired in the app and is not Skoobi's owner yet, else "". */
    String pendingOwner() {
        String id = readState("owner-pending").split("\n", 2)[0].trim();
        return id.matches("[0-9]{1,20}") ? id : "";
    }

    String pendingOwnerName() {
        String[] lines = readState("owner-pending").split("\n");
        return lines.length > 1 ? lines[1].trim() : "";
    }

    void setPendingOwner(long id, String who) {
        writeState("owner-pending", id + "\n" + who.replace('\n', ' '));
    }

    void clearPendingOwner() {
        deleteState("owner-pending");
    }

    /**
     * Makes a Telegram user Skoobi's owner (setup-owner.sh). Skoobi must have
     * started once: it creates its database then. Returns the script's exit code.
     */
    int setupOwner(String id) throws IOException, InterruptedException {
        copyIntoRootfs("setup-owner.sh", "opt/skoobi/setup-owner.sh");
        copyIntoRootfs(ownerPromptAsset(), "opt/skoobi/owner-prompt.txt");
        return run(false, "owner", 3 * 60 * 1000L, null, "/bin/bash",
            "/opt/skoobi/setup-owner.sh", id);
    }

    String readState(String name) {
        return readSmall(new File(stateDir, name)).trim();
    }

    void writeState(String name, String value) {
        try {
            writeSmall(new File(stateDir, name), value + "\n");
        } catch (IOException e) {
            log("could not write state " + name + ": " + e.getMessage());
        }
    }

    void deleteState(String name) {
        File f = new File(stateDir, name);
        if (f.exists() && !f.delete()) {
            log("could not delete state " + name);
        }
    }

    /** A value from Skoobi's .env, without its quotes; "" if missing. */
    private String envValue(String key) {
        for (String line : readSmall(env()).split("\n")) {
            if (line.startsWith(key + "=")) {
                String value = line.substring(key.length() + 1).trim();
                if (value.length() >= 2 && (value.startsWith("\"") || value.startsWith("'"))) {
                    value = value.substring(1, value.length() - 1);
                }
                return value.trim();
            }
        }
        return "";
    }

    /** One writer of the .env at a time: each reads all of it and puts it back whole. */
    private static final Object ENV_LOCK = new Object();

    /** Sets KEY="value" in Skoobi's .env (the way Skoobi writes it), keeping the rest. */
    private void setEnv(String key, String value) throws IOException {
        synchronized (ENV_LOCK) {
            setEnvLocked(key, value);
        }
    }

    private void setEnvLocked(String key, String value) throws IOException {
        File env = env();
        String content = new String(Files.readAllBytes(env.toPath()), StandardCharsets.UTF_8);
        String entry = key + "=\"" + value.replaceAll("[\"\\\\$`\\r\\n]", "") + "\"";
        StringBuilder out = new StringBuilder();
        boolean found = false;
        for (String line : content.split("\n")) {
            if (line.startsWith(key + "=")) {
                if (!found) {
                    out.append(entry).append('\n');
                    found = true;
                }
                continue;
            }
            out.append(line).append('\n');
        }
        if (!found) {
            out.append(entry).append('\n');
        }
        replaceEnv(out.toString());
    }

    private void replaceEnv(String content) throws IOException {
        File env = env();
        File temp = new File(env.getParentFile(), ".env.app-new");
        try (OutputStream o = new FileOutputStream(temp)) {
            o.write(content.getBytes(StandardCharsets.UTF_8));
        }
        chmod(temp, 0600);
        if (!temp.renameTo(env)) {
            throw new IOException("cannot replace " + env);
        }
    }

    /** A value from Skoobi's .env, without its quotes; "" if missing. */
    String setting(String key) {
        return envValue(key);
    }

    /**
     * Changes Skoobi's .env in one go: every key of set gets its value, every
     * key of drop goes, the rest stays. A value that is JSON keeps its quotes
     * and is written between single ones, the way Skoobi's own setup writes
     * such values: Skoobi takes what stands between the first quote of a line
     * and the last.
     */
    void saveSettings(Map<String, String> set, Collection<String> drop) throws IOException {
        synchronized (ENV_LOCK) {
            saveSettingsLocked(set, drop);
        }
    }

    private void saveSettingsLocked(Map<String, String> set, Collection<String> drop)
            throws IOException {
        File env = env();
        if (!env.isFile()) {
            throw new IOException("Скуби ещё не установлен");
        }
        String content = new String(Files.readAllBytes(env.toPath()), StandardCharsets.UTF_8);
        Map<String, String> entries = new HashMap<>();
        for (Map.Entry<String, String> e : set.entrySet()) {
            String value = e.getValue().replaceAll("[\\r\\n]", "");
            entries.put(e.getKey(), value.startsWith("[") || value.startsWith("{")
                ? e.getKey() + "='" + value + "'"
                : e.getKey() + "=\"" + value.replaceAll("[\"\\\\$`]", "") + "\"");
        }
        StringBuilder out = new StringBuilder();
        for (String line : content.split("\n")) {
            int eq = line.indexOf('=');
            String key = eq > 0 ? line.substring(0, eq) : "";
            if (drop.contains(key)) {
                continue;
            }
            if (entries.containsKey(key)) {
                String entry = entries.remove(key);
                if (entry != null) {
                    out.append(entry).append('\n');
                }
                entries.put(key, null); // a second line with the same key goes
                continue;
            }
            out.append(line).append('\n');
        }
        for (String key : set.keySet()) { // in the caller's order
            String entry = entries.get(key);
            if (entry != null) {
                out.append(entry).append('\n');
            }
        }
        replaceEnv(out.toString());
    }

    /**
     * Writes a file only this app (and Skoobi inside it) can read: mode 0600,
     * one name, put in place whole. Skoobi refuses a key or a token file that
     * is anything else.
     */
    static void writePrivate(File f, byte[] data) throws IOException {
        mkdirs(f.getParentFile());
        File temp = new File(f.getParentFile(), "." + f.getName() + ".new");
        if (temp.exists() && !temp.delete()) {
            throw new IOException("cannot replace " + temp);
        }
        try (OutputStream out = new FileOutputStream(temp)) {
            chmod(temp, 0600);
            out.write(data);
        }
        if (!temp.renameTo(f)) {
            throw new IOException("cannot replace " + f);
        }
    }

    /**
     * Gives the owner's chat the whole of Google or takes it back
     * (google-access.sh). Returns the script's exit code; Skoobi has to be
     * restarted to see the change.
     */
    int googleAccess(boolean everything) throws IOException, InterruptedException {
        copyIntoRootfs("google-access.sh", "opt/skoobi/google-access.sh");
        return run(false, "google", 3 * 60 * 1000L, null, "/bin/bash",
            "/opt/skoobi/google-access.sh", everything ? "on" : "off");
    }

    // ---- run -------------------------------------------------------------

    /** Starts Skoobi's run loop in Ubuntu; it runs until stopRunLoop(). */
    Process startSkoobi() throws IOException {
        copyIntoRootfs("run-skoobi-app.sh", "opt/skoobi/run-skoobi-app.sh");
        copyIntoRootfs("station", "usr/local/bin/station");
        copyIntoRootfs("phone", "usr/local/bin/phone");
        File log = new File(logs, "skoobi.log");
        rotate(log, SKOOBI_LOG_MAX);
        appendLine(log, "=== the app starts Skoobi " + now());
        return start(false, log, prootPidFile(), "/bin/bash", "/opt/skoobi/run-skoobi-app.sh");
    }

    /** The pid of Skoobi's run loop if it runs (from its pid file), else 0. */
    int runLoopPid() {
        int pid = parsePid(readSmall(new File(home, "run-skoobi.pid")));
        if (pid <= 0) {
            return 0;
        }
        return readSmall(new File("/proc/" + pid + "/cmdline")).contains("run-skoobi-app.sh")
            ? pid : 0;
    }

    /** Asks the run loop to stop Skoobi gracefully; true if a run loop was there. */
    boolean stopRunLoop() {
        int pid = runLoopPid();
        if (pid <= 0) {
            return false;
        }
        android.os.Process.sendSignal(pid, OsConstants.SIGTERM);
        return true;
    }

    /** proot of the running Skoobi, from the pid file enter.sh writes, else 0. */
    int prootPid() {
        int pid = parsePid(readSmall(prootPidFile()));
        if (pid <= 0) {
            return 0;
        }
        return readSmall(new File("/proc/" + pid + "/cmdline")).contains("libproot.so") ? pid : 0;
    }

    private File prootPidFile() {
        return new File(tmp, "proot.pid");
    }

    /**
     * Kills a process, every process it traces (proot) and all their
     * descendants. Only the app's own processes are visible to it anyway.
     */
    static void killTree(int root) {
        Map<Integer, List<Integer>> children = new HashMap<>();
        Map<Integer, Integer> tracer = new HashMap<>();
        File[] procs = new File("/proc").listFiles();
        if (procs != null) {
            for (File dir : procs) {
                int pid = parsePid(dir.getName());
                if (pid <= 0) {
                    continue;
                }
                String stat = readSmall(new File(dir, "stat"));
                int close = stat.lastIndexOf(')');
                if (close < 0 || close + 2 >= stat.length()) {
                    continue;
                }
                String[] fields = stat.substring(close + 2).split(" ");
                if (fields.length < 2) {
                    continue;
                }
                int ppid = parsePid(fields[1]);
                List<Integer> list = children.get(ppid);
                if (list == null) {
                    list = new ArrayList<>();
                    children.put(ppid, list);
                }
                list.add(pid);
                for (String line : readSmall(new File(dir, "status")).split("\n")) {
                    if (line.startsWith("TracerPid:")) {
                        tracer.put(pid, parsePid(line.substring(10).trim()));
                    }
                }
            }
        }
        Set<Integer> doomed = new LinkedHashSet<>();
        Deque<Integer> todo = new ArrayDeque<>();
        todo.add(root);
        for (Map.Entry<Integer, Integer> e : tracer.entrySet()) {
            if (e.getValue() == root) {
                todo.add(e.getKey());
            }
        }
        while (!todo.isEmpty()) {
            int pid = todo.poll();
            if (pid == android.os.Process.myPid() || !doomed.add(pid)) {
                continue;
            }
            List<Integer> kids = children.get(pid);
            if (kids != null) {
                todo.addAll(kids);
            }
        }
        List<Integer> order = new ArrayList<>(doomed);
        Collections.reverse(order); // the traced processes first, proot last
        for (int pid : order) {
            android.os.Process.sendSignal(pid, OsConstants.SIGKILL);
        }
    }

    /** Starts the login in Ubuntu with a pipe so codes and OAuth URLs stay out of logs. */
    Process startSignInCommand(String... command) throws IOException {
        File pidFile = new File(tmp, "signin.pid");
        int previous = signInPid();
        if (previous > 0) {
            killTree(previous);
        }
        if (pidFile.exists() && !pidFile.delete()) {
            throw new IOException("cannot remove stale sign-in pid");
        }
        return start(false, null, pidFile, command);
    }

    /** Check the command as well as the pid file because Android can reuse pids. */
    int signInPid() {
        int pid = parsePid(readSmall(new File(tmp, "signin.pid")));
        if (pid <= 0) {
            return 0;
        }
        String command = readSmall(new File("/proc/" + pid + "/cmdline"));
        return command.contains("libproot.so")
            && (command.contains("\0codex\0login\0") || command.contains("exec codex login")) ? pid : 0;
    }

    /**
     * Runs a step in Ubuntu, its output added to logs/<name>.log; returns its
     * exit code, -1 on timeout. A line the step prints as "@@ text" goes to
     * progress as it appears. If the calling thread is interrupted, the step
     * is killed.
     */
    private int run(boolean root, String name, long timeoutMs, Progress progress,
            String... command) throws IOException, InterruptedException {
        File log = new File(logs, name + ".log");
        File pidFile = new File(tmp, name + ".pid");
        rotate(log, APP_LOG_MAX);
        appendLine(log, "=== " + name + " " + now());
        long from = log.length();
        Process p = start(root, log, pidFile, command);
        long deadline = System.nanoTime() + timeoutMs * 1000000L;
        String said = "";
        try {
            while (!p.waitFor(2, TimeUnit.SECONDS)) {
                if (System.nanoTime() > deadline) {
                    kill(p, pidFile);
                    return -1;
                }
                if (progress != null) {
                    String note = lastNote(log, from);
                    if (!note.isEmpty() && !note.equals(said)) {
                        said = note;
                        progress.say(note);
                    }
                }
            }
        } catch (InterruptedException e) {
            kill(p, pidFile);
            throw e;
        }
        return p.exitValue();
    }

    /**
     * For whoever works on the app, in a build that can be debugged: runs a
     * script in Ubuntu the way the app runs everything there. adb's run-as is
     * not the same: it has the app's user but not the app's view of the phone,
     * and sees no shared folder. Output goes to logs/lab.log, then "[exit N]".
     */
    void lab(String script) {
        String end;
        try {
            end = "[exit " + run(false, "lab", 10 * 60 * 1000L, null, "/bin/bash", script) + "]";
        } catch (IOException | InterruptedException e) {
            end = "[failed: " + e.getMessage() + "]";
        }
        try {
            appendLine(new File(logs, "lab.log"), end);
        } catch (IOException e) {
            log("lab: " + e.getMessage());
        }
    }

    private static void kill(Process p, File pidFile) {
        int pid = parsePid(readSmall(pidFile));
        if (pid > 0) {
            killTree(pid);
        }
        p.destroyForcibly();
    }

    /** The newest "@@ text" line a step wrote to its log after byte `from`, else "". */
    private static String lastNote(File log, long from) {
        try (RandomAccessFile r = new RandomAccessFile(log, "r")) {
            long len = r.length();
            long start = Math.max(from, len - 16384);
            if (start >= len) {
                return "";
            }
            byte[] buf = new byte[(int) (len - start)];
            r.seek(start);
            r.readFully(buf);
            String text = "\n" + new String(buf, StandardCharsets.UTF_8);
            int at = text.lastIndexOf("\n@@ ");
            if (at < 0) {
                return "";
            }
            int end = text.indexOf('\n', at + 1);
            if (end < 0) {
                return ""; // the line is still being written
            }
            return text.substring(at + 4, end).trim();
        } catch (IOException e) {
            return "";
        }
    }

    private Process start(boolean root, File log, File pidFile, String... command)
            throws IOException {
        List<String> args = new ArrayList<>();
        args.add("/system/bin/sh");
        args.add(new File(binDir, "enter.sh").getPath());
        if (root) {
            args.add("--root");
        }
        Collections.addAll(args, command);
        ProcessBuilder pb = new ProcessBuilder(args);
        pb.directory(files);
        pb.redirectInput(new File("/dev/null"));
        pb.redirectErrorStream(true);
        if (log != null) {
            pb.redirectOutput(ProcessBuilder.Redirect.appendTo(log));
        }
        Map<String, String> env = pb.environment();
        env.put("SKOOBI_FILES", files.getPath());
        env.put("SKOOBI_NATIVE", nativeDir());
        env.put("SKOOBI_PIDFILE", pidFile.getPath());
        return pb.start();
    }

    // ---- hold and status -------------------------------------------------

    boolean held() {
        return new File(files, "hold").exists();
    }

    void setHold(boolean on) {
        File hold = new File(files, "hold");
        if (on) {
            touch(hold);
        } else if (hold.exists() && !hold.delete()) {
            log("could not delete " + hold);
        }
    }

    void writeStatus(String text) {
        try {
            writeSmall(new File(files, "status.txt"), now() + "\n" + text + "\n");
        } catch (IOException e) {
            Log.w(TAG, "status: " + e);
        }
    }

    String status() {
        String s = readSmall(new File(files, "status.txt")).trim();
        return s.isEmpty() ? "Скуби ещё не запускался" : s;
    }

    /** The newest lines of the log that matters now: install while installing, else Skoobi's. */
    String currentLogTail(int bytes) {
        File log;
        if (!marker("setup").exists()) {
            log = new File(logs, "setup.log");
        } else if (!installed() || !nodeRuntimeReady()) {
            log = new File(logs, "install.log");
        } else {
            log = new File(logs, "skoobi.log");
            // While new abilities are being installed, their log is the news.
            for (String name : new String[] {"abilities.log", "upgrade.log"}) {
                File step = new File(logs, name);
                if (!abilitiesDone()
                        && System.currentTimeMillis() - step.lastModified() < 60 * 1000L) {
                    log = step;
                }
            }
        }
        return log.getName() + ":\n" + tail(log, bytes);
    }

    String appLogTail(int bytes) {
        return tail(new File(logs, "app.log"), bytes);
    }

    void log(String line) {
        Log.i(TAG, line);
        try {
            mkdirs(logs);
            File f = new File(logs, "app.log");
            rotate(f, APP_LOG_MAX);
            appendLine(f, now() + " " + line);
        } catch (IOException e) {
            Log.w(TAG, "app.log: " + e);
        }
    }

    // ---- helpers ---------------------------------------------------------

    private String nativeDir() {
        return context.getApplicationInfo().nativeLibraryDir;
    }

    private File marker(String step) {
        return new File(stateDir, step + ".done");
    }

    @SuppressWarnings("deprecation") // versionCode: minSdk is 26
    private String versionStamp() {
        try {
            PackageInfo info = context.getPackageManager()
                .getPackageInfo(context.getPackageName(), 0);
            return info.versionCode + "/" + info.lastUpdateTime;
        } catch (PackageManager.NameNotFoundException e) {
            return "unknown";
        }
    }

    private void copyAssets(String path, File dest) throws IOException {
        AssetManager assets = context.getAssets();
        String[] names = assets.list(path);
        if (names != null && names.length > 0) {
            mkdirs(dest);
            for (String name : names) {
                copyAssets(path + "/" + name, new File(dest, name));
            }
            return;
        }
        try (InputStream in = assets.open(path); OutputStream out = new FileOutputStream(dest)) {
            copy(in, out);
        }
        chmod(dest, 0700);
    }

    /** Copies one of the scripts into Ubuntu, replacing the old copy at once. */
    private void copyIntoRootfs(String script, String path) throws IOException {
        File dest = new File(rootfs, path);
        mkdirs(dest.getParentFile());
        File temp = new File(dest.getParentFile(), "." + dest.getName() + ".new");
        try (InputStream in = new FileInputStream(new File(binDir, script));
             OutputStream out = new FileOutputStream(temp)) {
            copy(in, out);
        }
        chmod(temp, 0755);
        if (!temp.renameTo(dest)) {
            throw new IOException("cannot replace " + dest);
        }
    }

    /**
     * Stand-ins for /proc files that Android does not let apps read; enter.sh
     * binds one over the real file only when the real one cannot be read.
     */
    private void writeFakeProc() throws IOException {
        int cpus = Math.max(1, Runtime.getRuntime().availableProcessors());
        StringBuilder stat = new StringBuilder();
        stat.append("cpu  ").append(1957 * cpus).append(" 0 ").append(2877 * cpus).append(' ')
            .append(93280 * cpus).append(" 262 342 254 87 0 0\n");
        for (int i = 0; i < cpus; i++) {
            stat.append("cpu").append(i).append(" 1957 0 2877 93280 33 43 32 11 0 0\n");
        }
        stat.append("intr 63361 0 0 0 0 0 0 0 0 0 0\n")
            .append("ctxt 38014093\n")
            .append("btime ").append(System.currentTimeMillis() / 1000).append('\n')
            .append("processes 26442\n")
            .append("procs_running 1\n")
            .append("procs_blocked 0\n")
            .append("softirq 75663 0 5903 6 25375 10774 0 243 11685 0 21677\n");
        writeSmall(new File(fakeProc, "stat"), stat.toString());
        writeSmall(new File(fakeProc, "loadavg"), "0.12 0.07 0.02 2/165 765\n");
        writeSmall(new File(fakeProc, "uptime"), "124.08 932.80\n");
        writeSmall(new File(fakeProc, "version"), "Linux version "
            + System.getProperty("os.version") + " (skoobi@android) #1 SMP PREEMPT\n");
        writeSmall(new File(fakeProc, "vmstat"),
            "nr_free_pages 136776\nnr_inactive_anon 1220\nnr_active_anon 33014\n"
            + "nr_inactive_file 70376\nnr_active_file 14322\nnr_unevictable 0\n"
            + "nr_mlock 0\nnr_anon_pages 33884\nnr_mapped 17541\nnr_file_pages 85748\n"
            + "nr_dirty 7\nnr_writeback 0\nnr_shmem 1039\npgpgin 285466\npgpgout 166436\n"
            + "pswpin 0\npswpout 0\npgfault 1214561\npgmajfault 1240\n");
        writeSmall(new File(fakeProc, "sys/kernel/cap_last_cap"), "40\n");
        writeSmall(new File(fakeProc, "sys/fs/inotify/max_user_watches"), "8192\n");
        writeSmall(new File(fakeProc, "sys/crypto/fips_enabled"), "0\n");
    }

    /** Deletes a file or a folder tree without ever following a symlink. */
    static void deleteTree(File f) {
        StructStat st;
        try {
            st = Os.lstat(f.getPath());
        } catch (ErrnoException e) {
            return;
        }
        if (OsConstants.S_ISDIR(st.st_mode)) {
            try {
                Os.chmod(f.getPath(), 0700);
            } catch (ErrnoException ignored) {
                // try anyway
            }
            String[] names = f.list();
            if (names != null) {
                for (String name : names) {
                    deleteTree(new File(f, name));
                }
            }
        }
        if (!f.delete()) {
            Log.w(TAG, "could not delete " + f);
        }
    }

    private static boolean hasValue(File env, String key) {
        try (BufferedReader r = new BufferedReader(
                new InputStreamReader(new FileInputStream(env), StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) {
                if (line.startsWith(key + "=")) {
                    String value = line.substring(key.length() + 1).trim();
                    if (value.length() >= 2 && (value.startsWith("\"") || value.startsWith("'"))) {
                        value = value.substring(1, value.length() - 1).trim();
                    }
                    return !value.isEmpty();
                }
            }
        } catch (IOException e) {
            return false;
        }
        return false;
    }

    private static String tail(File f, int bytes) {
        if (!f.isFile()) {
            return "(пока пусто)";
        }
        try (RandomAccessFile r = new RandomAccessFile(f, "r")) {
            long len = r.length();
            long from = Math.max(0, len - bytes);
            byte[] buf = new byte[(int) (len - from)];
            r.seek(from);
            r.readFully(buf);
            String s = new String(buf, StandardCharsets.UTF_8);
            if (from > 0) {
                int nl = s.indexOf('\n');
                s = nl >= 0 ? s.substring(nl + 1) : s;
            }
            // Never show anything shaped like a Telegram bot token.
            return s.replaceAll("[0-9]{8,10}:[A-Za-z0-9_-]{30,}", "***");
        } catch (IOException e) {
            return "(не читается: " + e.getMessage() + ")";
        }
    }

    private static void rotate(File f, long max) {
        if (f.length() > max) {
            File old = new File(f.getPath() + ".1");
            old.delete();
            if (!f.renameTo(old)) {
                Log.w(TAG, "could not rotate " + f);
            }
        }
    }

    private static void appendLine(File f, String line) throws IOException {
        try (OutputStream out = new FileOutputStream(f, true)) {
            out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
        }
    }

    static String readSmall(File f) {
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[8192];
            StringBuilder sb = new StringBuilder();
            int n;
            while ((n = in.read(buf)) > 0 && sb.length() < 65536) {
                sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
            }
            return sb.toString();
        } catch (IOException e) {
            return "";
        }
    }

    private static void writeSmall(File f, String text) throws IOException {
        mkdirs(f.getParentFile());
        File temp = new File(f.getParentFile(), "." + f.getName() + ".new");
        try (OutputStream out = new FileOutputStream(temp)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
        if (!temp.renameTo(f)) {
            throw new IOException("cannot replace " + f);
        }
    }

    private void touch(File f) {
        try {
            writeSmall(f, now() + "\n");
        } catch (IOException e) {
            log("could not write " + f + ": " + e);
        }
    }

    private static void mkdirs(File dir) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("cannot create " + dir);
        }
    }

    private static void chmod(File f, int mode) throws IOException {
        try {
            Os.chmod(f.getPath(), mode);
        } catch (ErrnoException e) {
            throw new IOException("chmod " + f + ": " + e.getMessage());
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[1 << 16];
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
        }
    }

    static int parsePid(String s) {
        try {
            return Integer.parseInt(s.trim());
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder();
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    private static String mb(long bytes) {
        return String.valueOf(bytes / (1024 * 1024));
    }

    static String now() {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US);
        f.setTimeZone(TimeZone.getDefault());
        return f.format(new Date());
    }
}
