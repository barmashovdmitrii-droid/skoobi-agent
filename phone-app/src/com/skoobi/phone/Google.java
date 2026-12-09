package com.skoobi.phone;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.os.Environment;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.PKCS8EncodedKeySpec;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Google for Skoobi, set up by the owner from the app's card "Google", with no
 * computer. Skoobi has two separate ways into Google, and so has the card:
 *
 * - The calendar: a service account's key file and the calendar's address;
 *   Skoobi's calendar adapter takes nothing else. Skoobi then puts the owner's
 *   reminders into that calendar and reads it when asked.
 * - Sheets, Docs and Drive: the owner's own OAuth client (its ID and secret)
 *   and a sign-in in the phone's browser. Google sends the browser back to
 *   this app at 127.0.0.1; the app trades the code it brings for a refresh
 *   token and keeps it.
 *
 * Everything goes where Skoobi reads it: its .env and two files of mode 0600
 * in its instance folder, inside the app's own storage. Skoobi loads them when
 * it starts, so the service restarts it after a change. Neither the secret,
 * the token nor the key is ever logged or shown.
 *
 * When Skoobi may use Google is Skoobi's own rule. By default it is strict:
 * only for a message of the owner that asks for a Google action in so many
 * words, and only with the tables the owner listed in the card. Once the owner
 * says so in the card, every direct message of the owner comes with all of
 * Google's tools for whatever the account reaches
 * (agentConfig.googleStandingAccess of the owner's chat, as on the owner's
 * main Skoobi).
 *
 * The network runs on threads of the app's process, which the foreground
 * service keeps alive while the owner is in the browser. The screen reads the
 * outcome from the static fields.
 *
 * A build that can be debugged takes other addresses for Google from the state
 * file "google.lab" (lines auth=, token=, revoke=, api=, sheets=), to try the
 * whole path against a stand-in for Google, and then writes the sign-in page's
 * address to "google.lab.url"; a release build ignores the file.
 */
final class Google {
    static final String CARD = "Google";
    /** The most the card reads from a file the owner picked. */
    static final int MAX_FILE_BYTES = 256 * 1024;

    /** What the sign-in asks Google for: the owner's tables, documents and Drive. */
    private static final String[] SCOPES = {
        "https://www.googleapis.com/auth/drive",
        "https://www.googleapis.com/auth/spreadsheets",
        "https://www.googleapis.com/auth/documents",
    };
    /** What Skoobi's calendar adapter asks for; the check asks for the same. */
    private static final String CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";

    private static final String AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
    private static final String TOKEN = "https://oauth2.googleapis.com/token";
    private static final String REVOKE = "https://oauth2.googleapis.com/revoke";
    private static final String API = "https://www.googleapis.com";
    private static final String SHEETS = "https://sheets.googleapis.com";

    // Skoobi's settings, as its calendar-adapter and google-workspace-client read them.
    private static final String CAL_ON = "SKOOBI_GOOGLE_CALENDAR_ENABLED";
    private static final String CAL_ID = "SKOOBI_GOOGLE_CALENDAR_ID";
    private static final String CAL_KEY = "SKOOBI_GOOGLE_CALENDAR_KEY_FILE";
    private static final String CAL_ZONE = "SKOOBI_GOOGLE_CALENDAR_TIMEZONE";
    private static final String CAL_REMIND = "SKOOBI_GOOGLE_CALENDAR_REMINDER_MINUTES";
    private static final String WS_ON = "SKOOBI_GOOGLE_WORKSPACE_ENABLED";
    private static final String WS_CLIENT = "SKOOBI_GOOGLE_WORKSPACE_OAUTH_CLIENT_ID";
    private static final String WS_SECRET = "SKOOBI_GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET";
    private static final String WS_TOKEN_FILE = "SKOOBI_GOOGLE_WORKSPACE_REFRESH_TOKEN_FILE";
    private static final String WS_SCOPES = "SKOOBI_GOOGLE_WORKSPACE_SCOPES";
    private static final String WS_ALLOWED = "SKOOBI_GOOGLE_WORKSPACE_ALLOWED_RESOURCE_IDS";
    private static final String WS_DEFAULT = "SKOOBI_GOOGLE_WORKSPACE_DEFAULT_SPREADSHEET_ID";
    private static final String WS_NAMED = "SKOOBI_GOOGLE_WORKSPACE_NAMED_SHEET_TARGETS_JSON";

    /** Skoobi's instance folder as Ubuntu shows it to Skoobi. */
    private static final String INSTANCE = "/home/skoobi/.skoobi/instances/default/";
    private static final String KEY_NAME = "google-calendar-key.json";
    private static final String TOKEN_NAME = "google-refresh-token";
    /** Skoobi reads no key file longer than this. */
    private static final int MAX_KEY_BYTES = 64 * 1024;
    private static final long SIGN_IN_FOR_MS = 10 * 60 * 1000L;
    /** How long the browser still gets the closing page after the sign-in came. */
    private static final long PAGE_STAYS_MS = 2 * 60 * 1000L;
    private static final String PAGE_DONE = "Готово. Вернитесь в приложение Skoobi.";
    private static final String STALE = "Вход устарел или отозван. Войдите в Google заново";
    private static final String PAGE_NOT_OURS =
        "Эта страница — не ответ на вход из приложения Skoobi.";
    private static final int MAX_RESOURCES = 200;

    /** One calendar's address, as both Skoobi's adapter and its rules for a message take it. */
    private static final Pattern CALENDAR = Pattern.compile("[A-Za-z0-9._@#-]{1,256}");
    private static final Pattern CLIENT =
        Pattern.compile("[A-Za-z0-9._-]{8,200}\\.apps\\.googleusercontent\\.com");
    /** The ID of a table, a document or a folder, as Skoobi takes it. */
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{20,256}");
    private static final Pattern LINK = Pattern.compile(
        "/(spreadsheets|document|presentation|forms|file)/(?:u/\\d+/)?d/([A-Za-z0-9_-]{20,256})"
        + "|/folders/([A-Za-z0-9_-]{20,256})");

    /** What the last action on each half of the card came to, for the screen. */
    static volatile String calendarNote = "";
    static volatile String sheetsNote = "";
    static volatile String modeNote = "";
    /** The Google sign-in page to open, while a sign-in waits for the owner. */
    static volatile String signInUrl = "";
    /** Set by the screen once it has opened the browser for signInUrl. */
    static volatile boolean signInOpened;

    private static volatile boolean calendarBusy;
    private static volatile boolean sheetsBusy;
    private static volatile boolean modeBusy;
    private static int signInRun;
    private static ServerSocket signInServer;

    private Google() {
    }

    // ---- what the card shows -----------------------------------------------

    static final class State {
        /** The calendar is set up for Skoobi. */
        boolean calendar;
        String calendarId = "";
        /** The service account's address: the calendar has to be shared with it. */
        String calendarAccount = "";
        /** Skoobi has a sign-in to the owner's Google account. */
        boolean signedIn;
        /** That account's address, when Google told it. */
        String account = "";
        /** Google refused the saved sign-in at the last try: it has to be made again. */
        boolean stale;
        /** The sign-in came in a settings file: another Skoobi lives on the same one. */
        boolean shared;
        String clientId = "";
        boolean secretSaved;
        /** The owner let Skoobi use Google freely, not only when asked in so many words. */
        boolean everything;
        /** How many tables, documents and folders are in the list. */
        int listed;
    }

    static State state(Userland u) {
        State s = new State();
        s.calendarId = u.setting(CAL_ID);
        s.calendar = isOn(u.setting(CAL_ON)) && !s.calendarId.isEmpty() && keyFile(u).isFile();
        s.calendarAccount = u.readState("google.calendar.account");
        s.signedIn = isOn(u.setting(WS_ON)) && tokenFile(u).isFile();
        s.account = u.readState("google.account");
        s.stale = s.signedIn && !u.readState("google.stale").isEmpty();
        s.shared = s.signedIn && !u.readState("google.shared").isEmpty();
        s.clientId = u.setting(WS_CLIENT);
        s.secretSaved = !u.setting(WS_SECRET).isEmpty();
        s.everything = "on".equals(u.readState("google.everything"));
        String ids = u.setting(WS_ALLOWED);
        s.listed = ids.isEmpty() ? 0 : ids.split("[\\s,]+").length;
        return s;
    }

    static boolean calendarBusy() {
        return calendarBusy;
    }

    static boolean sheetsBusy() {
        return sheetsBusy;
    }

    static boolean modeBusy() {
        return modeBusy;
    }

    /** The list of tables as the owner wrote it. */
    static String resources(Userland u) {
        return u.readState("google.resources");
    }

    private static boolean isOn(String value) {
        return value.matches("(?i)1|true|yes|on");
    }

    private static File keyFile(Userland u) {
        return new File(u.instance(), KEY_NAME);
    }

    private static File tokenFile(Userland u) {
        return new File(u.instance(), TOKEN_NAME);
    }

    // ---- the calendar ------------------------------------------------------

    /**
     * Checks that a file is a service account's key Skoobi will take and
     * returns the account's address.
     */
    static String keyAccount(byte[] key) throws IOException {
        if (key.length == 0 || key.length > MAX_KEY_BYTES) {
            throw new IOException("файл ключа не того размера");
        }
        try {
            JSONObject json = new JSONObject(new String(key, StandardCharsets.UTF_8));
            String account = json.optString("client_email");
            if (!"service_account".equals(json.optString("type")) || account.isEmpty()
                    || account.length() > 512) {
                throw new IOException("это не ключ сервисного аккаунта Google");
            }
            privateKey(json.optString("private_key"));
            return account;
        } catch (JSONException | GeneralSecurityException | IllegalArgumentException e) {
            throw new IOException("это не ключ сервисного аккаунта Google");
        }
    }

    /**
     * The owner's "Save": the calendar's address and, when a new key file was
     * picked, the key; an exception says what is wrong with either. Skoobi is
     * restarted, and Google is asked behind the screen whether the calendar
     * answers.
     */
    static void saveCalendar(Context context, String id, byte[] key) throws IOException {
        if (calendarBusy) {
            throw new IOException("подождите, идёт проверка");
        }
        storeCalendar(new Userland(context), id, key, "", "");
        restart(context);
        checkCalendar(context);
    }

    private static void storeCalendar(Userland u, String id, byte[] key, String zone,
            String remind) throws IOException {
        id = id.trim();
        if (!CALENDAR.matcher(id).matches()) {
            throw new IOException("это не похоже на адрес календаря. У основного календаря это "
                + "ваша почта Gmail, у остальных — адрес вида …@group.calendar.google.com");
        }
        File file = keyFile(u);
        String account;
        if (key != null) {
            account = keyAccount(key);
            Userland.writePrivate(file, key);
        } else if (file.isFile()) {
            account = keyAccount(readFile(file, MAX_KEY_BYTES));
        } else {
            throw new IOException("сначала выберите файл ключа");
        }
        Map<String, String> set = new LinkedHashMap<>();
        set.put(CAL_KEY, INSTANCE + KEY_NAME);
        set.put(CAL_ID, id);
        set.put(CAL_ZONE, zone.matches("[A-Za-z0-9_+/-]{1,64}") ? zone
            : TimeZone.getDefault().getID());
        if (remind.matches("[0-9]{1,5}")) {
            set.put(CAL_REMIND, remind);
        }
        set.put(CAL_ON, "true");
        u.saveSettings(set, Collections.<String>emptyList());
        u.writeState("google.calendar.account", account);
        u.log("google: the calendar is set");
    }

    static void checkCalendar(final Context context) {
        if (calendarBusy) {
            return;
        }
        calendarBusy = true;
        calendarNote = "Проверяю…";
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    calendarNote = calendarAnswer(context, new Userland(context));
                } finally {
                    calendarBusy = false;
                }
            }
        }, "google-calendar").start();
    }

    static void removeCalendar(Context context) {
        if (calendarBusy) {
            return;
        }
        Userland u = new Userland(context);
        try {
            u.saveSettings(Collections.<String, String>emptyMap(),
                Arrays.asList(CAL_ON, CAL_ID, CAL_KEY, CAL_ZONE, CAL_REMIND));
            File key = keyFile(u);
            if (key.exists() && !key.delete()) {
                throw new IOException("файл ключа не удалился");
            }
            u.deleteState("google.calendar.account");
            u.log("google: the calendar is off");
            restart(context);
            calendarNote = "Календарь отключён, ключ удалён с устройства";
        } catch (IOException e) {
            calendarNote = "Не получилось: " + e.getMessage();
        }
    }

    /** Asks Google for one coming event with the saved key; the answer in the owner's words. */
    private static String calendarAnswer(Context context, Userland u) {
        String id = u.setting(CAL_ID);
        try {
            JSONObject key = new JSONObject(
                new String(readFile(keyFile(u), MAX_KEY_BYTES), StandardCharsets.UTF_8));
            String account = key.optString("client_email");
            String token = serviceToken(context, u, key);
            SimpleDateFormat utc = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
            utc.setTimeZone(TimeZone.getTimeZone("UTC"));
            Reply r = call(context, "GET", endpoint(context, u, "api", API)
                + "/calendar/v3/calendars/" + enc(id) + "/events?maxResults=1&singleEvents=true"
                + "&timeMin=" + enc(utc.format(new Date())), token, null);
            if (r.code == 200) {
                String role = r.json().optString("accessRole");
                if ("reader".equals(role) || "freeBusyReader".equals(role)) {
                    return "Календарь читается, но у сервисного аккаунта нет права вносить "
                        + "изменения: ставить напоминания Скуби не сможет. Дайте адресу "
                        + account + " право «Вносить изменения в мероприятия»";
                }
                return "✓ Календарь отвечает, проверено в " + time();
            }
            if (r.code == 404) {
                return "Google не видит календарь " + id + ". Проверьте адрес и откройте "
                    + "календарю доступ для " + account + ": в Google Календаре — «Настройки и "
                    + "общий доступ» → «Открыть доступ пользователям» → право «Вносить изменения "
                    + "в мероприятия»";
            }
            if (apiOff(r)) {
                return "В проекте Google Cloud, где создан ключ, не включён Google Calendar API. "
                    + "Включите его в консоли Google Cloud и проверьте ещё раз через пару минут";
            }
            return "Google ответил: " + trouble(r);
        } catch (IOException | JSONException | GeneralSecurityException e) {
            return "Не получилось проверить: " + e.getMessage();
        }
    }

    /** A short-lived access token for a service account: its key signs the request. */
    private static String serviceToken(Context context, Userland u, JSONObject key)
            throws IOException, GeneralSecurityException {
        String url = endpoint(context, u, "token", TOKEN);
        long now = System.currentTimeMillis() / 1000;
        String claims = ("{\"iss\":" + JSONObject.quote(key.optString("client_email"))
            + ",\"scope\":" + JSONObject.quote(CALENDAR_SCOPE)
            + ",\"aud\":" + JSONObject.quote(url)
            + ",\"iat\":" + now + ",\"exp\":" + (now + 600) + "}").replace("\\/", "/");
        String unsigned = b64("{\"alg\":\"RS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8))
            + "." + b64(claims.getBytes(StandardCharsets.UTF_8));
        Signature signature = Signature.getInstance("SHA256withRSA");
        signature.initSign(privateKey(key.optString("private_key")));
        signature.update(unsigned.getBytes(StandardCharsets.US_ASCII));
        Reply r = call(context, "POST", url, null, form(
            "grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion", unsigned + "." + b64(signature.sign())));
        String token = r.json().optString("access_token");
        if (r.code != 200 || token.isEmpty()) {
            throw new IOException("Google не принял ключ (" + trouble(r) + "). Возможно, ключ "
                + "удалён или отключён в Google Cloud, или на устройстве неверные дата и время");
        }
        return token;
    }

    private static PrivateKey privateKey(String pem) throws GeneralSecurityException {
        String body = pem.replace("-----BEGIN PRIVATE KEY-----", "")
            .replace("-----END PRIVATE KEY-----", "").replaceAll("\\s", "");
        if (body.isEmpty()) {
            throw new GeneralSecurityException("no private key");
        }
        return KeyFactory.getInstance("RSA").generatePrivate(
            new PKCS8EncodedKeySpec(Base64.getDecoder().decode(body)));
    }

    // ---- tables and documents ----------------------------------------------

    /**
     * Starts a sign-in to Google with the owner's OAuth client, dropping an
     * earlier one. An empty secret means the one saved before. The client is
     * written down only when the sign-in succeeds: until then Skoobi keeps
     * working with what it had.
     */
    static synchronized void startSignIn(final Context context, String clientId, String secret) {
        final Userland u = new Userland(context);
        final String client = clientId.trim();
        final String key = secret.trim().isEmpty() ? u.setting(WS_SECRET) : secret.trim();
        if (!CLIENT.matcher(client).matches()) {
            sheetsNote = "ID клиента выглядит как 1234567890-abc….apps.googleusercontent.com";
            return;
        }
        if (key.isEmpty() || key.matches(".*\\s.*")) {
            sheetsNote = "Вставьте секрет клиента (Client secret)";
            return;
        }
        stopSignIn();
        final int run = ++signInRun;
        signInUrl = "";
        signInOpened = false;
        sheetsNote = "Готовлю вход…";
        new Thread(new Runnable() {
            @Override
            public void run() {
                signIn(context, u, client, key, run);
            }
        }, "google-signin").start();
    }

    private static void signIn(Context context, Userland u, String client, String secret, int run) {
        ServerSocket server = null;
        try {
            // Google sends the browser back here: only this device can reach it.
            server = new ServerSocket(0, 8, InetAddress.getByAddress(new byte[] {127, 0, 0, 1}));
            synchronized (Google.class) {
                if (run != signInRun) {
                    return;
                }
                signInServer = server;
            }
            String redirect = "http://127.0.0.1:" + server.getLocalPort();
            String state = random(32);
            String verifier = random(64);
            String challenge = b64(MessageDigest.getInstance("SHA-256")
                .digest(verifier.getBytes(StandardCharsets.US_ASCII)));
            StringBuilder scopes = new StringBuilder();
            for (String scope : SCOPES) {
                scopes.append(scopes.length() == 0 ? "" : " ").append(scope);
            }
            signInUrl = endpoint(context, u, "auth", AUTH) + "?" + form(
                "client_id", client, "redirect_uri", redirect, "response_type", "code",
                "scope", scopes.toString(), "state", state, "code_challenge", challenge,
                "code_challenge_method", "S256", "access_type", "offline", "prompt", "consent");
            if (debuggable(context) && !u.readState("google.lab").isEmpty()) {
                u.writeState("google.lab.url", signInUrl); // a test can play the browser's part
            }
            sheetsNote = "Открыл браузер: войдите в Google, разрешите доступ и вернитесь сюда";
            String code = waitForCode(server, state, run);
            if (run != signInRun) {
                return; // the owner started another attempt, which took over
            }
            signInUrl = "";
            if (code == null) {
                sheetsNote = "Вход не закончен. Нажмите «Войти в Google» ещё раз";
                return;
            }
            keepPage(server, state);
            server = null; // keepPage closes it
            sheetsNote = "Получаю ключ от Google…";
            Reply r = call(context, "POST", endpoint(context, u, "token", TOKEN), null, form(
                "code", code, "client_id", client, "client_secret", secret,
                "redirect_uri", redirect, "grant_type", "authorization_code",
                "code_verifier", verifier));
            JSONObject answer = r.json();
            String refresh = answer.optString("refresh_token");
            if (r.code != 200 || refresh.isEmpty()) {
                sheetsNote = "Google не выдал ключ: " + trouble(r);
                return;
            }
            String granted = answer.optString("scope");
            storeSignIn(u, client, secret, refresh, granted);
            u.writeState("google.account", accountOf(context, u, answer.optString("access_token")));
            u.log("google: signed in");
            restart(context);
            sheetsNote = granted.contains("/auth/drive") || granted.contains("/auth/spreadsheets")
                ? "" : "На странице Google вы не отметили доступ к таблицам: Скуби их не откроет. "
                    + "Войдите ещё раз и отметьте все пункты";
        } catch (IOException | GeneralSecurityException e) {
            if (run == signInRun) {
                signInUrl = "";
                sheetsNote = "Не получилось: " + e.getMessage();
            }
        } finally {
            close(server);
        }
    }

    private static void storeSignIn(Userland u, String client, String secret, String refresh,
            String granted) throws IOException {
        if (refresh.isEmpty() || refresh.length() > 4096 || refresh.matches(".*\\s.*")) {
            throw new IOException("Google прислал ключ, который Скуби не примет");
        }
        Userland.writePrivate(tokenFile(u), refresh.getBytes(StandardCharsets.UTF_8));
        u.deleteState("google.stale");
        u.deleteState("google.shared"); // the import marks it again
        Map<String, String> set = new LinkedHashMap<>();
        set.put(WS_CLIENT, client);
        set.put(WS_SECRET, secret);
        set.put(WS_TOKEN_FILE, INSTANCE + TOKEN_NAME);
        set.put(WS_SCOPES, granted.trim().replaceAll("[\\s,]+", ","));
        set.put(WS_ON, "true");
        u.saveSettings(set, Collections.<String>emptyList());
    }

    /**
     * Waits for the browser to come back from Google with the code. Null when
     * the time ran out or another attempt took over; an exception when the
     * owner refused on Google's page.
     */
    private static String waitForCode(ServerSocket server, String state, int run)
            throws IOException {
        server.setSoTimeout(1000);
        long until = SystemClock.elapsedRealtime() + SIGN_IN_FOR_MS;
        while (SystemClock.elapsedRealtime() < until && run == signInRun) {
            Socket s;
            try {
                s = server.accept();
            } catch (SocketTimeoutException e) {
                continue;
            } catch (IOException e) {
                return null; // stopSignIn() closed the socket
            }
            try {
                s.setSoTimeout(5000);
                Map<String, String> query = query(requestTarget(s.getInputStream()));
                if (!state.equals(query.get("state"))) {
                    answer(s, "404 Not Found", PAGE_NOT_OURS);
                    continue;
                }
                String code = query.get("code");
                boolean refused = code == null || code.isEmpty();
                try {
                    answer(s, "200 OK", refused ? "Вход отменён. Вернитесь в приложение Skoobi."
                        : PAGE_DONE);
                } catch (IOException e) {
                    // the browser left early: what it brought is what matters
                }
                if (refused) {
                    throw new IOException("вы не разрешили доступ на странице Google");
                }
                return code;
            } catch (SocketTimeoutException e) {
                // a visitor that sent nothing: wait for the real one
            } finally {
                close(s);
            }
        }
        return null;
    }

    /**
     * A browser may load the page it was sent back to once more (a restored tab,
     * a second visit to Google's page). For a couple of minutes it still gets the
     * closing page instead of "this site can't be reached"; what such a visit
     * brings is not used. A new attempt closes the socket and ends this.
     */
    private static void keepPage(final ServerSocket server, final String state) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                long until = SystemClock.elapsedRealtime() + PAGE_STAYS_MS;
                try {
                    while (SystemClock.elapsedRealtime() < until) {
                        Socket s;
                        try {
                            s = server.accept();
                        } catch (SocketTimeoutException e) {
                            continue;
                        }
                        try {
                            s.setSoTimeout(5000);
                            boolean ours = state.equals(
                                query(requestTarget(s.getInputStream())).get("state"));
                            answer(s, ours ? "200 OK" : "404 Not Found",
                                ours ? PAGE_DONE : PAGE_NOT_OURS);
                        } catch (IOException e) {
                            // a visitor that sent nothing or left early
                        } finally {
                            close(s);
                        }
                    }
                } catch (IOException e) {
                    // closed by a new attempt
                } finally {
                    close(server);
                }
            }
        }, "google-signin-page").start();
    }

    /** The path and query of an HTTP request, read up to the end of its headers. */
    private static String requestTarget(InputStream in) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int b;
        int run = 0; // how much of "\r\n\r\n" has come
        while (run < 4 && head.size() < 16 * 1024 && (b = in.read()) >= 0) {
            head.write(b);
            run = b == "\r\n\r\n".charAt(run) ? run + 1 : b == '\r' ? 1 : 0;
        }
        String[] first = new String(head.toByteArray(), StandardCharsets.ISO_8859_1)
            .split("\r\n", 2)[0].split(" ");
        return first.length >= 2 && "GET".equals(first[0]) ? first[1] : "";
    }

    private static Map<String, String> query(String target) throws IOException {
        Map<String, String> out = new HashMap<>();
        int q = target.indexOf('?');
        if (q < 0 || !target.substring(0, q).equals("/")) {
            return out;
        }
        for (String pair : target.substring(q + 1).split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0) {
                try {
                    out.put(pair.substring(0, eq), URLDecoder.decode(pair.substring(eq + 1), "UTF-8"));
                } catch (IllegalArgumentException e) {
                    // a broken escape: not from Google
                }
            }
        }
        return out;
    }

    private static void answer(Socket s, String status, String text) throws IOException {
        byte[] page = ("<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" "
            + "content=\"width=device-width, initial-scale=1\"><title>Skoobi</title>"
            + "<body style=\"font: 18px sans-serif; margin: 2em\"><p>" + text + "</p>")
            .getBytes(StandardCharsets.UTF_8);
        OutputStream out = s.getOutputStream();
        out.write(("HTTP/1.1 " + status + "\r\nContent-Type: text/html; charset=utf-8\r\n"
            + "Content-Length: " + page.length + "\r\nCache-Control: no-store\r\n"
            + "Connection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
        out.write(page);
        out.flush();
        s.shutdownOutput();
    }

    private static synchronized void stopSignIn() {
        signInRun++;
        close(signInServer);
        signInServer = null;
    }

    static void checkSheets(final Context context) {
        if (sheetsBusy) {
            return;
        }
        sheetsBusy = true;
        sheetsNote = "Проверяю…";
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    sheetsNote = notStale(sheetsAnswer(context, new Userland(context)));
                } finally {
                    sheetsBusy = false;
                }
            }
        }, "google-sheets").start();
    }

    /** A stale sign-in is told by the card's state line: no need to say it twice. */
    private static String notStale(String answer) {
        return STALE.equals(answer) ? "" : answer;
    }

    /** Asks Google who is signed in and, when a table is listed, for its name. */
    private static String sheetsAnswer(Context context, Userland u) {
        try {
            String token = accessToken(context, u);
            Reply about = call(context, "GET", endpoint(context, u, "api", API)
                + "/drive/v3/about?fields=" + enc("user(emailAddress)"), token, null);
            if (about.code != 200) {
                return apiOff(about)
                    ? "Вход работает, но в проекте Google Cloud не включён Google Drive API. "
                        + "Включите его в консоли Google Cloud и проверьте ещё раз через пару минут"
                    : "Вход работает, но Google Диск ответил: " + trouble(about);
            }
            JSONObject user = about.json().optJSONObject("user");
            String account = user == null ? "" : user.optString("emailAddress");
            if (!account.isEmpty()) {
                u.writeState("google.account", account);
            }
            String table = u.setting(WS_DEFAULT);
            if (table.isEmpty()) {
                return "✓ Вход работает, проверено в " + time();
            }
            Reply sheet = call(context, "GET", endpoint(context, u, "sheets", SHEETS)
                + "/v4/spreadsheets/" + enc(table) + "?fields=" + enc("properties.title"), token, null);
            if (sheet.code == 200) {
                JSONObject properties = sheet.json().optJSONObject("properties");
                return "✓ Вход работает, таблица «"
                    + (properties == null ? "" : properties.optString("title"))
                    + "» открывается, проверено в " + time();
            }
            if (apiOff(sheet)) {
                return "Вход работает, но в проекте Google Cloud не включён Google Sheets API. "
                    + "Включите его в консоли Google Cloud и проверьте ещё раз через пару минут";
            }
            return sheet.code == 404 || sheet.code == 403
                ? "Вход работает, но первая таблица из списка не открывается: проверьте ссылку "
                    + "и что у этого аккаунта есть к ней доступ"
                : "Вход работает, но Google Таблицы ответили: " + trouble(sheet);
        } catch (IOException e) {
            String words = String.valueOf(e.getMessage());
            return !words.isEmpty() && Character.isUpperCase(words.charAt(0)) ? words
                : "Не получилось проверить: " + words;
        }
    }

    /**
     * A short-lived access token from the saved sign-in. What Google refuses
     * comes as a whole sentence for the owner, starting with a capital.
     */
    private static String accessToken(Context context, Userland u) throws IOException {
        String refresh = new String(readFile(tokenFile(u), 16 * 1024), StandardCharsets.UTF_8).trim();
        Reply r = call(context, "POST", endpoint(context, u, "token", TOKEN), null, form(
            "client_id", u.setting(WS_CLIENT), "client_secret", u.setting(WS_SECRET),
            "refresh_token", refresh, "grant_type", "refresh_token"));
        JSONObject answer = r.json();
        String token = answer.optString("access_token");
        if (r.code == 200 && !token.isEmpty()) {
            u.deleteState("google.stale");
            return token;
        }
        String error = answer.optString("error");
        if ("invalid_grant".equals(error)) {
            u.writeState("google.stale", "1"); // the card says so until a new sign-in
            throw new IOException(STALE);
        }
        if ("invalid_client".equals(error) || "unauthorized_client".equals(error)) {
            throw new IOException("Google не принял ID или секрет клиента. Проверьте их и "
                + "войдите заново");
        }
        throw new IOException("Google ответил: " + trouble(r));
    }

    private static String accountOf(Context context, Userland u, String token) {
        if (token.isEmpty()) {
            return "";
        }
        try {
            Reply r = call(context, "GET", endpoint(context, u, "api", API)
                + "/drive/v3/about?fields=" + enc("user(emailAddress)"), token, null);
            JSONObject user = r.json().optJSONObject("user");
            return r.code == 200 && user != null ? user.optString("emailAddress") : "";
        } catch (IOException e) {
            return "";
        }
    }

    /** Takes the sign-in away: from the device at once, from Google when it answers. */
    static void signOut(final Context context) {
        if (sheetsBusy) {
            return;
        }
        stopSignIn();
        sheetsBusy = true;
        sheetsNote = "Выхожу…";
        new Thread(new Runnable() {
            @Override
            public void run() {
                Userland u = new Userland(context);
                try {
                    File file = tokenFile(u);
                    String refresh = file.isFile()
                        ? new String(readFile(file, 16 * 1024), StandardCharsets.UTF_8).trim() : "";
                    u.saveSettings(Collections.<String, String>emptyMap(),
                        Arrays.asList(WS_ON, WS_TOKEN_FILE, WS_SCOPES));
                    if (file.exists() && !file.delete()) {
                        throw new IOException("файл входа не удалился");
                    }
                    boolean shared = !u.readState("google.shared").isEmpty();
                    u.deleteState("google.account");
                    u.deleteState("google.stale");
                    u.deleteState("google.shared");
                    u.log("google: signed out");
                    restart(context);
                    if (shared) {
                        // Revoking would take Google away from the Skoobi it came from.
                        sheetsNote = "Вы вышли: вход удалён с устройства. У Google он не отозван: "
                            + "им пользуется Скуби, с которого он перенесён";
                        return;
                    }
                    boolean revoked = false;
                    if (!refresh.isEmpty()) {
                        try {
                            revoked = call(context, "POST", endpoint(context, u, "revoke", REVOKE),
                                null, form("token", refresh)).code == 200;
                        } catch (IOException e) {
                            // told below
                        }
                    }
                    sheetsNote = revoked ? "Вы вышли: вход удалён с устройства и отозван у Google"
                        : "Вы вышли: вход удалён с устройства. Отозвать его у Google не получилось, "
                            + "это можно сделать на myaccount.google.com/permissions";
                } catch (IOException e) {
                    sheetsNote = "Не получилось: " + e.getMessage();
                } finally {
                    sheetsBusy = false;
                }
            }
        }, "google-sheets").start();
    }

    /**
     * The owner's list of tables, documents and folders Skoobi may work with:
     * links or IDs, one a line. The first table is the one Skoobi takes for
     * "my table". Skoobi reads the list before every answer, so it needs no
     * restart. Returns how many are in the list.
     */
    static int saveResources(Userland u, String text) throws IOException {
        Set<String> ids = new LinkedHashSet<>();
        String table = "";
        String untyped = "";
        int n = 0;
        for (String line : text.split("\n")) {
            line = line.trim();
            if (line.isEmpty()) {
                continue;
            }
            n++;
            Matcher link = LINK.matcher(line);
            String id;
            if (link.find()) {
                id = link.group(2) != null ? link.group(2) : link.group(3);
                if (table.isEmpty() && "spreadsheets".equals(link.group(1))) {
                    table = id;
                }
            } else if (ID.matcher(line).matches()) {
                id = line;
                untyped = untyped.isEmpty() ? id : untyped;
            } else {
                throw new IOException("строка " + n + " не похожа на ссылку Google или ID");
            }
            ids.add(id);
        }
        if (ids.size() > MAX_RESOURCES) {
            throw new IOException("в списке больше " + MAX_RESOURCES + " строк");
        }
        table = table.isEmpty() ? untyped : table;
        Map<String, String> set = new LinkedHashMap<>();
        List<String> drop = new ArrayList<>();
        if (ids.isEmpty()) {
            drop.add(WS_ALLOWED);
        } else {
            set.put(WS_ALLOWED, join(ids));
        }
        if (table.isEmpty()) {
            drop.add(WS_DEFAULT);
        } else {
            set.put(WS_DEFAULT, table);
        }
        u.saveSettings(set, drop);
        u.writeState("google.resources", text.trim());
        u.log("google: " + ids.size() + " in the list of tables");
        return ids.size();
    }

    /**
     * The owner's switch between Skoobi's strict rule and the whole account.
     * Strict: Skoobi gets Google's tools only for a message that asks for a
     * Google action in so many words, and opens only the listed tables.
     * Everything: every direct message of the owner comes with all of them,
     * for whatever the account reaches, as on the owner's main Skoobi. The
     * choice goes into Skoobi's database for the owner's chat, then Skoobi is
     * restarted.
     */
    static void switchEverything(final Context context, final boolean on) {
        if (modeBusy) {
            return;
        }
        modeBusy = true;
        modeNote = "Сохраняю…";
        new Thread(new Runnable() {
            @Override
            public void run() {
                Userland u = new Userland(context);
                try {
                    int code = u.googleAccess(on);
                    if (code != 0) {
                        throw new IOException("код " + code + ", подробности в журнале google.log");
                    }
                    u.writeState("google.everything", on ? "on" : "off");
                    u.log("google: " + (on ? "everything" : "the strict rule")
                        + ", chosen by the owner");
                    restart(context);
                    modeNote = "";
                } catch (IOException e) {
                    modeNote = "Не получилось: " + e.getMessage();
                } catch (InterruptedException e) {
                    modeNote = "Не получилось: прервано";
                } finally {
                    modeBusy = false;
                }
            }
        }, "google-mode").start();
    }

    // ---- settings from a file ----------------------------------------------

    /** True if the file is Skoobi's Google settings rather than a key. */
    static boolean isSettings(JSONObject file) {
        return file.has("skoobi_google");
    }

    /**
     * Takes Google settings carried over from another Skoobi in one file:
     * {"skoobi_google": 1, "calendar": {"id", "key": {the service account's
     * key}, "timezone", "reminder_minutes"}, "workspace": {"client_id",
     * "client_secret", "refresh_token", "scopes": [], "resources": [],
     * "named_sheet_targets": []}}. Each half is optional, and so is all but
     * the calendar's id and key and the client's id and secret; without a
     * refresh token the owner signs in here. The switch to the whole account
     * is not carried: the owner flips it in the card.
     */
    static void importSettings(final Context context, final JSONObject file) {
        if (calendarBusy || sheetsBusy) {
            return;
        }
        calendarBusy = true;
        sheetsBusy = true;
        calendarNote = "";
        sheetsNote = "Загружаю настройки…";
        new Thread(new Runnable() {
            @Override
            public void run() {
                Userland u = new Userland(context);
                boolean calendar = false;
                boolean sheets = false;
                try {
                    JSONObject cal = file.optJSONObject("calendar");
                    if (cal != null) {
                        JSONObject key = cal.optJSONObject("key");
                        if (key == null) {
                            throw new IOException("в файле нет ключа календаря");
                        }
                        storeCalendar(u, cal.optString("id"),
                            key.toString().getBytes(StandardCharsets.UTF_8),
                            cal.optString("timezone"), cal.optString("reminder_minutes"));
                        calendar = true;
                    }
                    JSONObject ws = file.optJSONObject("workspace");
                    String refresh = ws == null ? "" : ws.optString("refresh_token");
                    if (ws != null) {
                        storeWorkspace(u, ws, refresh);
                        sheets = true;
                    }
                    if (!calendar && !sheets) {
                        throw new IOException("в файле нет ни календаря, ни входа в Google");
                    }
                    restart(context);
                    calendarNote = calendar ? calendarAnswer(context, u) : "";
                    sheetsNote = !sheets ? "Загружен только календарь"
                        : refresh.isEmpty() ? "Клиент загружен. Нажмите «Войти в Google»"
                        : notStale(sheetsAnswer(context, u));
                } catch (IOException | JSONException e) {
                    sheetsNote = "Не получилось загрузить: " + e.getMessage();
                } finally {
                    calendarBusy = false;
                    sheetsBusy = false;
                }
            }
        }, "google-import").start();
    }

    /**
     * The same from adb, in a build that can be debugged only (see
     * ControlReceiver): loads the settings file with this name from the
     * device's Download folder and writes to the log how it went. The owner's
     * own way is the button in the card; this one is for tests and for a
     * device whose screen the owner cannot reach. The file stays where it is.
     */
    static void importFile(final Context context, final String name) {
        if (!debuggable(context)) {
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                Userland u = new Userland(context);
                try {
                    if (!name.matches("[A-Za-z0-9._-]{1,80}\\.json")) {
                        throw new IOException("имя файла не подходит");
                    }
                    File f = new File(Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_DOWNLOADS), name);
                    JSONObject json = new JSONObject(
                        new String(readFile(f, MAX_FILE_BYTES), StandardCharsets.UTF_8));
                    if (!isSettings(json)) {
                        throw new IOException("это не файл настроек Скуби");
                    }
                    if (calendarBusy || sheetsBusy) {
                        throw new IOException("карточка «Google» занята другим делом");
                    }
                    importSettings(context, json);
                    long until = SystemClock.elapsedRealtime() + 3 * 60 * 1000L;
                    while ((calendarBusy || sheetsBusy) && SystemClock.elapsedRealtime() < until) {
                        SystemClock.sleep(500);
                    }
                    u.log("google: import by command: calendar: "
                        + calendarNote.replace('\n', ' ') + " | sheets: "
                        + sheetsNote.replace('\n', ' '));
                } catch (IOException | JSONException | RuntimeException e) {
                    u.log("google: import by command failed: " + e.getMessage());
                }
            }
        }, "google-import-command").start();
    }

    private static void storeWorkspace(Userland u, JSONObject ws, String refresh)
            throws IOException, JSONException {
        String client = ws.optString("client_id").trim();
        String secret = ws.optString("client_secret").trim();
        if (!CLIENT.matcher(client).matches() || secret.isEmpty() || secret.matches(".*\\s.*")) {
            throw new IOException("в файле нет ID и секрета клиента");
        }
        if (refresh.isEmpty()) {
            Map<String, String> set = new LinkedHashMap<>();
            set.put(WS_CLIENT, client);
            set.put(WS_SECRET, secret);
            u.saveSettings(set, Collections.<String>emptyList());
        } else {
            JSONArray scopes = ws.optJSONArray("scopes");
            StringBuilder granted = new StringBuilder();
            for (int i = 0; scopes != null && i < scopes.length(); i++) {
                granted.append(' ').append(scopes.getString(i));
            }
            if (granted.length() == 0) {
                for (String scope : SCOPES) {
                    granted.append(' ').append(scope);
                }
            }
            storeSignIn(u, client, secret, refresh.trim(), granted.toString());
            // The other Skoobi keeps using this sign-in: signing out here must not revoke it.
            u.writeState("google.shared", "1");
            u.deleteState("google.account"); // the check asks Google whose it is
        }
        JSONArray resources = ws.optJSONArray("resources");
        if (resources != null) {
            StringBuilder text = new StringBuilder();
            for (int i = 0; i < resources.length(); i++) {
                text.append(resources.getString(i)).append('\n');
            }
            saveResources(u, text.toString());
        }
        JSONArray named = ws.optJSONArray("named_sheet_targets");
        if (named != null) {
            String json = named.toString().replace("\\/", "/");
            if (json.getBytes(StandardCharsets.UTF_8).length > 60 * 1024) {
                throw new IOException("слишком длинный список именованных таблиц");
            }
            Map<String, String> set = new LinkedHashMap<>();
            set.put(WS_NAMED, json);
            u.saveSettings(set, Collections.<String>emptyList());
        }
        u.log("google: settings loaded from a file");
    }

    // ---- the network -------------------------------------------------------

    private static final class Reply {
        final int code;
        final String body;

        Reply(int code, String body) {
            this.code = code;
            this.body = body;
        }

        JSONObject json() {
            try {
                return new JSONObject(body);
            } catch (JSONException e) {
                return new JSONObject();
            }
        }
    }

    /** What Google said went wrong, in its own words, with the HTTP code. */
    private static String trouble(Reply r) {
        JSONObject json = r.json();
        JSONObject error = json.optJSONObject("error");
        String words = error != null ? error.optString("message")
            : json.optString("error_description", json.optString("error"));
        return (words.isEmpty() ? "" : words + ", ") + "HTTP " + r.code;
    }

    /** Google's way of saying that the API is not switched on in the owner's project. */
    private static boolean apiOff(Reply r) {
        return r.code == 403 && (r.body.contains("accessNotConfigured")
            || r.body.contains("SERVICE_DISABLED") || r.body.contains("has not been used in project"));
    }

    private static Reply call(Context context, String method, String url, String bearer,
            String form) throws IOException {
        if (url.startsWith("http://")) {
            if (!debuggable(context)) {
                throw new IOException("адрес без https");
            }
            return plainCall(method, new URL(url), bearer, form);
        }
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(20 * 1000);
            c.setReadTimeout(30 * 1000);
            c.setRequestMethod(method);
            c.setRequestProperty("Accept", "application/json");
            if (bearer != null) {
                c.setRequestProperty("Authorization", "Bearer " + bearer);
            }
            if (form != null) {
                byte[] body = form.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                c.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = c.getOutputStream()) {
                    out.write(body);
                }
            }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            return new Reply(code, in == null ? "" : new String(read(in), StandardCharsets.UTF_8));
        } catch (UnknownHostException | ConnectException | SocketTimeoutException e) {
            throw new IOException("нет связи с Google, проверьте интернет");
        } finally {
            if (c != null) {
                c.disconnect();
            }
        }
    }

    /**
     * The same over plain HTTP, for the stand-in for Google in a build that
     * can be debugged: Android gives an app no plain HTTP of its own.
     */
    private static Reply plainCall(String method, URL url, String bearer, String form)
            throws IOException {
        byte[] body = form == null ? new byte[0] : form.getBytes(StandardCharsets.UTF_8);
        int port = url.getPort() < 0 ? 80 : url.getPort();
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress(url.getHost(), port), 10 * 1000);
            s.setSoTimeout(20 * 1000);
            StringBuilder head = new StringBuilder();
            head.append(method).append(' ').append(url.getFile().isEmpty() ? "/" : url.getFile())
                .append(" HTTP/1.0\r\nHost: ").append(url.getHost()).append(':').append(port)
                .append("\r\nAccept: application/json\r\nConnection: close\r\n");
            if (bearer != null) {
                head.append("Authorization: Bearer ").append(bearer).append("\r\n");
            }
            if (form != null) {
                head.append("Content-Type: application/x-www-form-urlencoded\r\n")
                    .append("Content-Length: ").append(body.length).append("\r\n");
            }
            head.append("\r\n");
            OutputStream out = s.getOutputStream();
            out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
            out.write(body);
            out.flush();
            String all = new String(read(s.getInputStream()), StandardCharsets.ISO_8859_1);
            int end = all.indexOf("\r\n\r\n");
            String[] status = all.split("\r\n", 2)[0].split(" ");
            if (end < 0 || status.length < 2 || !status[1].matches("[0-9]{3}")) {
                throw new IOException("непонятный ответ");
            }
            return new Reply(Integer.parseInt(status[1]), new String(
                all.substring(end + 4).getBytes(StandardCharsets.ISO_8859_1), StandardCharsets.UTF_8));
        }
    }

    private static boolean debuggable(Context context) {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    /** Google's address for one purpose; a build that can be debugged may be given another. */
    private static String endpoint(Context context, Userland u, String name, String real) {
        if (!debuggable(context)) {
            return real;
        }
        for (String line : u.readState("google.lab").split("\n")) {
            if (line.startsWith(name + "=")) {
                return line.substring(name.length() + 1).trim();
            }
        }
        return real;
    }

    private static void restart(Context context) {
        SkoobiService.start(context, SkoobiService.ACTION_RESTART);
    }

    // ---- small things ------------------------------------------------------

    private static String form(String... pairs) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i + 1 < pairs.length; i += 2) {
            sb.append(i == 0 ? "" : "&").append(enc(pairs[i])).append('=').append(enc(pairs[i + 1]));
        }
        return sb.toString();
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String b64(byte[] bytes) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static String random(int bytes) {
        byte[] b = new byte[bytes];
        new SecureRandom().nextBytes(b);
        return b64(b);
    }

    private static String join(Iterable<String> parts) {
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            sb.append(sb.length() == 0 ? "" : ",").append(part);
        }
        return sb.toString();
    }

    private static String time() {
        return new SimpleDateFormat("HH:mm", Locale.US).format(new Date());
    }

    private static byte[] readFile(File f, int max) throws IOException {
        if (!f.isFile() || f.length() > max) {
            throw new IOException("файл не читается");
        }
        try (InputStream in = new FileInputStream(f)) {
            return read(in);
        }
    }

    private static byte[] read(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0 && out.size() < 4 * 1024 * 1024) {
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }

    private static void close(java.io.Closeable c) {
        if (c != null) {
            try {
                c.close();
            } catch (IOException e) {
                // nothing to do about it
            }
        }
    }
}
