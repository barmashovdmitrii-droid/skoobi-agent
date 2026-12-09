package com.skoobi.phone;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/**
 * The few Telegram Bot API calls the app makes itself, before Skoobi runs:
 * checking a token (getMe) and pairing the owner (getUpdates). Messages of the
 * exceptions are meant for the owner's screen and never contain the token.
 */
final class Telegram {
    /** A bot token as BotFather gives it: the bot's id, a colon, a secret. */
    static final Pattern TOKEN = Pattern.compile("[0-9]{5,12}:[A-Za-z0-9_-]{30,}");

    private Telegram() {
    }

    /** The bot's username for a token. */
    static String botUsername(String token) throws IOException {
        JSONObject result = call(token, "getMe", "", 0).optJSONObject("result");
        String name = result == null ? "" : result.optString("username");
        if (name.isEmpty()) {
            throw new IOException("Telegram не назвал имя бота");
        }
        return name;
    }

    /** Messages to the bot after offset, waiting up to waitSeconds for one. */
    static JSONArray updates(String token, long offset, int waitSeconds) throws IOException {
        JSONArray result = call(token, "getUpdates", "offset=" + offset + "&timeout=" + waitSeconds
            + "&allowed_updates=%5B%22message%22%5D", waitSeconds).optJSONArray("result");
        return result == null ? new JSONArray() : result;
    }

    private static JSONObject call(String token, String method, String query, int waitSeconds)
            throws IOException {
        HttpURLConnection c = null;
        try {
            URL url = new URL("https://api.telegram.org/bot" + token + "/" + method
                + (query.isEmpty() ? "" : "?" + query));
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(20 * 1000);
            c.setReadTimeout((waitSeconds + 20) * 1000);
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = in == null ? "" : read(in);
            JSONObject answer;
            try {
                answer = new JSONObject(body);
            } catch (JSONException e) {
                throw new IOException("Telegram ответил непонятно (HTTP " + code + ")");
            }
            if (!answer.optBoolean("ok")) {
                throw new IOException(explain(code, answer.optString("description")));
            }
            return answer;
        } catch (UnknownHostException | ConnectException | SocketTimeoutException e) {
            throw new IOException("нет связи с Telegram, проверьте интернет");
        } catch (IOException e) {
            throw new IOException(String.valueOf(e.getMessage()).replace(token, "***"));
        } finally {
            if (c != null) {
                c.disconnect();
            }
        }
    }

    private static String explain(int code, String description) {
        if (code == 401 || code == 404) {
            return "Telegram не принял токен. Скопируйте его у @BotFather целиком";
        }
        if (code == 409) {
            return "этого бота уже слушает другая программа. Остановите её или создайте нового бота";
        }
        return "Telegram: " + description + " (HTTP " + code + ")";
    }

    private static String read(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0 && out.size() < 4 * 1024 * 1024) {
            out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }
}
