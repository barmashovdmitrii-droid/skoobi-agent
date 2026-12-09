package com.skoobi.phone;

import android.content.Context;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * First-run setup, done by the owner from the app's screen, with no computer:
 *
 * - The bot: the owner creates one with @BotFather and pastes its token; the
 *   app checks it with Telegram and writes it to Skoobi's .env.
 * - The owner: Skoobi does not trust whoever writes to a new bot first. The
 *   app makes a one-time code and a link t.me/<bot>?start=<code>; the owner
 *   opens it and presses Start, and the app, polling the bot itself before
 *   Skoobi ever runs, takes the Telegram user who sent that exact code. The
 *   service then makes that user Skoobi's owner (setup-owner.sh).
 * - ChatGPT: `codex login` in Ubuntu, in the phone's browser (it comes back to
 *   codex at 127.0.0.1:1455 on the phone itself) or with a one-time code typed
 *   on any device.
 *
 * Pairing and sign-in run on their own threads in the app's process, which the
 * foreground service keeps alive while the owner is in Telegram or the browser.
 * The screen reads their state from the static fields.
 */
final class Setup {
    private static final long PAIR_FOR_MS = 30 * 60 * 1000L;
    private static final long SIGN_IN_FOR_MS = 20 * 60 * 1000L;
    private static final Pattern ANSI = Pattern.compile("\u001B\\[[0-9;]*m");
    private static final Pattern BROWSER_URL =
        Pattern.compile("https://auth\\.openai\\.com/oauth/authorize\\S+");
    private static final Pattern DEVICE_URL =
        Pattern.compile("https://auth\\.openai\\.com/codex/device(?=\\s|$)");
    private static final Pattern DEVICE_CODE = Pattern.compile("\\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\\b");
    static volatile String pairStatus = "";
    static volatile SignInState signInState = new SignInState(false, "", "", "");

    private static Thread pairing;
    private static Thread signInWorker;
    private static boolean cancelRequested;
    private static boolean signInOpened;

    static final class SignInState {
        final boolean active;
        final String status;
        final String url;
        final String code;

        SignInState(boolean active, String status, String url, String code) {
            this.active = active;
            this.status = status;
            this.url = url;
            this.code = code;
        }
    }

    private Setup() {
    }

    // ---- the bot -----------------------------------------------------------

    /** Checks a token with Telegram and saves it with the assistant's name; returns the bot's username. */
    static String saveBot(Userland u, String token, String name) throws IOException {
        token = checkedBotToken(token);
        String username = Telegram.botUsername(token);
        synchronized (Setup.class) {
            if (u.ownerSet() || !u.pendingOwner().isEmpty()) {
                throw new IOException("владелец уже привязан. Обновите токен текущего бота");
            }
            u.saveToken(token);
            u.writeState("bot", username);
            u.deleteState("pair-code"); // a code for the old bot is no use for the new one
            if (!name.trim().isEmpty()) {
                u.saveName(name.trim());
            }
            u.log("bot set: @" + username);
        }
        return username;
    }

    /** Changes only the credential for the linked bot, even if the old token was revoked. */
    static void updateBotToken(Userland u, String token) throws IOException {
        token = checkedBotToken(token);
        String previous = u.token();
        int separator = previous.indexOf(':');
        if (separator <= 0 || !token.startsWith(previous.substring(0, separator + 1))) {
            throw new IOException("вставьте новый токен того же бота из @BotFather");
        }
        String username = Telegram.botUsername(token);
        u.saveToken(token);
        u.writeState("bot", username);
        u.log("bot token updated");
    }

    private static String checkedBotToken(String token) throws IOException {
        token = token.trim();
        if (!Telegram.TOKEN.matcher(token).matches()) {
            throw new IOException("это не похоже на токен бота: он выглядит как 123456789:AAH…");
        }
        return token;
    }

    // ---- the owner ---------------------------------------------------------

    /** The link the owner opens to pair; empty while the bot is unknown. */
    static String pairLink(Userland u) {
        String bot = u.readState("bot");
        if (bot.isEmpty()) {
            return "";
        }
        String code = u.readState("pair-code");
        if (code.isEmpty()) {
            code = randomCode();
            u.writeState("pair-code", code);
        }
        return "https://t.me/" + bot + "?start=" + code;
    }

    static synchronized void startPairing(final Context context) {
        if (pairing != null && pairing.isAlive()) {
            return;
        }
        final Userland u = new Userland(context);
        pairStatus = "Жду, когда вы нажмёте Start в боте…";
        pairing = new Thread(new Runnable() {
            @Override
            public void run() {
                pair(context, u);
            }
        }, "pairing");
        pairing.start();
    }

    private static void pair(Context context, Userland u) {
        String token = u.token();
        String code = u.readState("pair-code");
        if (token.isEmpty() || code.isEmpty()) {
            pairStatus = "Сначала сохраните бота (шаг 1)";
            return;
        }
        long offset = 0;
        long until = SystemClock.elapsedRealtime() + PAIR_FOR_MS;
        while (SystemClock.elapsedRealtime() < until && !u.ownerSet() && u.pendingOwner().isEmpty()
                && code.equals(u.readState("pair-code"))) {
            try {
                JSONArray updates = Telegram.updates(token, offset, 25);
                for (int i = 0; i < updates.length(); i++) {
                    JSONObject update = updates.getJSONObject(i);
                    offset = Math.max(offset, update.optLong("update_id") + 1);
                    JSONObject message = update.optJSONObject("message");
                    JSONObject chat = message == null ? null : message.optJSONObject("chat");
                    JSONObject from = message == null ? null : message.optJSONObject("from");
                    if (chat == null || from == null || !"private".equals(chat.optString("type"))
                            || !("/start " + code).equals(message.optString("text").trim())) {
                        continue;
                    }
                    String who = (from.optString("first_name") + " " + from.optString("last_name")).trim();
                    String user = from.optString("username");
                    synchronized (Setup.class) {
                        if (!token.equals(u.token()) || !code.equals(u.readState("pair-code"))) {
                            return; // the owner picked a different bot while this request was in flight
                        }
                        u.setPendingOwner(from.optLong("id"), who + (user.isEmpty() ? "" : " (@" + user + ")"));
                    }
                    Telegram.updates(token, offset, 0); // confirms them: Skoobi will not see them again
                    u.log("owner paired");
                    pairStatus = "";
                    SkoobiService.start(context, SkoobiService.ACTION_CHECK);
                    return;
                }
                pairStatus = "Жду, когда вы нажмёте Start в боте…";
            } catch (IOException | JSONException e) {
                pairStatus = "Не получается связаться с ботом: " + e.getMessage() + ". Пробую ещё раз…";
                SystemClock.sleep(10 * 1000L);
            }
        }
        if (!u.ownerSet() && u.pendingOwner().isEmpty() && code.equals(u.readState("pair-code"))) {
            pairStatus = "Время ожидания вышло. Нажмите кнопку ещё раз";
        }
    }

    private static String randomCode() {
        String letters = "abcdefghijkmnpqrstuvwxyz23456789";
        SecureRandom random = new SecureRandom();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 12; i++) {
            sb.append(letters.charAt(random.nextInt(letters.length())));
        }
        return sb.toString();
    }

    // ---- ChatGPT -----------------------------------------------------------

    static synchronized void startSignIn(Context context, boolean withCode) {
        if (signInWorker != null) {
            return;
        }
        Context app = context.getApplicationContext();
        Userland u = new Userland(app);
        if (u.signedIn() || !u.canStartCodexLogin()) {
            return;
        }
        cancelRequested = false;
        signInOpened = false;
        signInState = new SignInState(true, withCode ? "Запрашиваю код устройства…"
            : "Готовлю страницу входа…", "", "");
        signInWorker = new Thread(new Runnable() {
            @Override
            public void run() {
                signIn(app, u, withCode);
            }
        }, "signin");
        signInWorker.start();
    }

    static synchronized void cancelSignIn() {
        if (signInWorker != null) {
            cancelRequested = true;
            signInState = new SignInState(true, "Отменяю вход…", "", "");
            signInWorker.interrupt();
        }
    }

    /** The code flow stays in Skoobi until the owner opens the page. */
    static synchronized boolean takeBrowserSignIn(SignInState state) {
        if (state != signInState || state.url.isEmpty() || !state.code.isEmpty() || signInOpened) {
            return false;
        }
        signInOpened = true;
        return true;
    }

    private static void signIn(Context context, Userland u, boolean withCode) {
        Process p = null;
        String status = "";
        try {
            p = withCode ? u.startSignInCommand("codex", "login", "--device-auth")
                : u.startSignInCommand("codex", "login");
            status = waitForSignIn(p, withCode);
        } catch (IOException e) {
            status = "Не удалось запустить вход. Попробуйте ещё раз.";
        } catch (InterruptedException e) {
            status = "Вход отменён.";
        } finally {
            if (p != null && p.isAlive()) {
                int pid = u.signInPid();
                if (pid > 0) {
                    Userland.killTree(pid);
                }
                p.destroyForcibly();
            }
            boolean signedIn = u.signedIn();
            synchronized (Setup.class) {
                String message = signedIn ? "" : cancelRequested ? "Вход отменён." : status;
                signInState = new SignInState(false, message, "", "");
                signInWorker = null;
            }
            if (signedIn) {
                u.log("signed in to ChatGPT");
                SkoobiService.start(context, SkoobiService.ACTION_CHECK);
            }
        }
    }

    private static String waitForSignIn(Process p, boolean withCode)
            throws IOException, InterruptedException {
        long until = SystemClock.elapsedRealtime() + SIGN_IN_FOR_MS;
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        boolean linkReady = false;
        try (InputStream stream = p.getInputStream()) {
            while (SystemClock.elapsedRealtime() < until) {
                int available = Math.min(stream.available(), buffer.length);
                if (available > 0) {
                    int read = stream.read(buffer, 0, available);
                    if (read < 0) {
                        break;
                    }
                    if (!linkReady && output.size() < 32768) {
                        output.write(buffer, 0, read);
                        linkReady = publishSignInLink(output, withCode);
                    }
                } else if (!p.isAlive()) {
                    break;
                }
                Thread.sleep(250);
            }
        }
        if (SystemClock.elapsedRealtime() >= until) {
            return "Время ожидания истекло. Начните вход заново.";
        }
        return withCode && !linkReady
            ? "Не удалось получить код. Попробуйте ещё раз или войдите через браузер."
            : "Вход не завершён. Попробуйте ещё раз.";
    }

    private static synchronized boolean publishSignInLink(ByteArrayOutputStream output, boolean withCode) {
        if (cancelRequested) {
            return false;
        }
        String out = ANSI.matcher(new String(output.toByteArray(), StandardCharsets.UTF_8)).replaceAll("");
        // A pipe read can stop inside an OAuth URL or device code. Parse only complete lines.
        int end = out.lastIndexOf('\n') + 1;
        Matcher url = (withCode ? DEVICE_URL : BROWSER_URL).matcher(out).region(0, end);
        Matcher code = DEVICE_CODE.matcher(out);
        if (!url.find() || (withCode && !code.region(url.end(), end).find())) {
            return false;
        }
        String status = withCode
            ? "Скопируйте код из Скуби. На странице OpenAI войдите в ChatGPT и вставьте этот код."
            : "Войдите в ChatGPT в браузере и вернитесь в Скуби.";
        signInState = new SignInState(true, status, url.group(), withCode ? code.group() : "");
        return true;
    }
}
