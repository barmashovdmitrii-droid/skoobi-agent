package org.skoobi.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.Context;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognizerIntent;
import android.text.InputType;
import android.view.View;
import android.widget.*;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Arrays;

public final class SkoobiActivity extends FormActivity {
    private static final int VOICE_QUESTION = 1;
    private LocalDictation localVoice;
    private static native byte[] gateway(byte[] request, short[] samples);

    static final class UserError extends Exception {
        UserError(String message) { super(message); }
    }

    static JSONObject call(JSONObject request) throws Exception {
        return call(request, null);
    }

    static JSONObject call(JSONObject request, short[] samples) throws Exception {
        System.loadLibrary("skoobi_android");
        byte[] bytes = request.toString().getBytes(StandardCharsets.UTF_8);
        try {
            byte[] reply = gateway(bytes, samples);
            if (reply == null) throw new UserError("Не удалось получить ответ от Скуби.");
            JSONObject result = new JSONObject(new String(reply, StandardCharsets.UTF_8));
            if (!result.getBoolean("ok")) throw new UserError(result.getString("error"));
            return result;
        } finally {
            Arrays.fill(bytes, (byte) 0);
        }
    }

    private static JSONObject request(String op, String kind, String url, String model, String key) throws Exception {
        JSONObject data = new JSONObject().put("op", op).put("kind", kind).put("url", url).put("model", model);
        if (!key.isEmpty()) data.put("key", key);
        return data;
    }

    // Retained only in memory. A recreated activity observes the same in-flight request.
    private static final class Screen {
        JSONObject profile;
        SkoobiActivity active;
        boolean settings, busy;
        String prompt = "", answer = "", notice = "";
        String draftKind, draftUrl, draftModel;
        boolean draftClear;
    }

    private Screen screen;
    private TextView status, answer;
    private EditText url, model, key, prompt;
    private Spinner provider;
    private CheckBox clear;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        screen = (Screen) getLastNonConfigurationInstance();
        try {
            System.loadLibrary("skoobi_android");
            if (screen == null || screen.profile == null) {
                screen = new Screen();
                screen.profile = ModelProfile.read(this);
                screen.settings = !screen.profile.has("model");
                if (saved != null) screen.prompt = saved.getString("question", "");
            }
        } catch (Exception | LinkageError failure) {
            TextView error = new TextView(this);
            int pad = dp(20);
            error.setPadding(pad, pad, pad, pad);
            error.setText("Не удалось открыть профиль или загрузить компоненты приложения.");
            setContentView(error);
            return;
        }
        screen.active = this;
        localVoice = new LocalDictation(this);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }
        render();
    }

    @Override public Object onRetainNonConfigurationInstance() {
        if (screen != null && screen.active == this) {
            if (screen.settings) {
                screen.draftKind = kind();
                screen.draftUrl = url.getText().toString();
                screen.draftModel = model.getText().toString();
                screen.draftClear = clear.isChecked();
            } else {
                screen.prompt = prompt.getText().toString();
            }
        }
        return screen;
    }

    @Override protected void onStop() {
        if (localVoice != null) localVoice.cancel();
        super.onStop();
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(requestCode, permissions, grants);
        if (localVoice != null) localVoice.permission(requestCode, grants);
    }

    @Override protected void onDestroy() {
        if (screen != null && screen.active == this) screen.active = null;
        super.onDestroy();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        // Oversized pastes cannot be sent to the gateway and can exceed Android's saved-state limit.
        if (prompt != null && !screen.settings && prompt.length() <= 32768) {
            out.putString("question", prompt.getText().toString());
        }
    }

    @Override public void onBackPressed() { goBack(); }

    private void goBack() {
        if (screen != null && screen.settings && !screen.busy && screen.profile != null && screen.profile.has("model")) {
            navigate(false);
        } else {
            finish();
        }
    }

    private void render() {
        page();
        label(screen.settings ? "Подключение модели" : "Скуби", 26);
        button("Мои заметки", () -> startActivity(new Intent(this, NotesActivity.class)));
        if (screen.settings) settings(); else conversation();
        status = label(screen.notice, 16);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        setBusy(screen.busy);
    }

    private String kind() { return provider.getSelectedItemPosition() == 1 ? "ollama" : "openai"; }

    private void settings() {
        String initial = screen.draftKind != null ? screen.draftKind : screen.profile.optString("kind", "openai");
        TextView caption = label("Сервис модели", 16);
        provider = new Spinner(this);
        provider.setId(View.generateViewId());
        caption.setLabelFor(provider.getId());
        ArrayAdapter<String> choices = new ArrayAdapter<>(this, android.R.layout.simple_spinner_item,
                new String[]{"OpenAI-совместимый", "Ollama"});
        choices.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item);
        provider.setAdapter(choices);
        provider.setSelection("ollama".equals(initial) ? 1 : 0);
        body.addView(provider);
        controls.add(provider);
        url = field("Адрес API", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        model = field("Модель", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        key = field("Ключ API", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        if (Build.VERSION.SDK_INT >= 26) key.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        clear = new CheckBox(this);
        clear.setText("Удалить сохранённый ключ");
        clear.setOnCheckedChangeListener((b, checked) -> {
            if (checked) key.setText("");
            key.setEnabled(!checked && !screen.busy);
        });
        controls.add(clear);
        body.addView(clear);
        fillProvider(initial);
        if (screen.draftKind != null) {
            url.setText(screen.draftUrl);
            model.setText(screen.draftModel);
            clear.setChecked(screen.draftClear);
        }
        provider.setOnItemSelectedListener(new AdapterView.OnItemSelectedListener() {
            String last = initial;
            public void onNothingSelected(AdapterView<?> parent) {}
            public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                String selected = kind();
                if (!selected.equals(last)) { last = selected; fillProvider(selected); }
            }
        });
        button("Сохранить настройки", this::save);
        if (screen.profile.has("model")) button("Вернуться к вопросу", () -> navigate(false));
    }

    private void fillProvider(String selected) {
        boolean same = selected.equals(screen.profile.optString("kind"));
        String defaultUrl = selected.equals("ollama") ? "http://127.0.0.1:11434/v1" : "https://api.openai.com/v1";
        url.setText(same ? screen.profile.optString("url") : defaultUrl);
        model.setText(same ? screen.profile.optString("model") : "");
        key.setText("");
        boolean hasKey = same && screen.profile.has("secret");
        key.setHint(hasKey ? "Пустое поле сохраняет ключ для прежнего сервера" : "Если требуется для доступа");
        clear.setChecked(false);
        clear.setVisibility(hasKey ? View.VISIBLE : View.GONE);
    }

    private void navigate(boolean settings) {
        if (screen.busy) return;
        if (!screen.settings) screen.prompt = prompt.getText().toString();
        else key.setText("");
        screen.settings = settings;
        screen.draftKind = null;
        screen.notice = "";
        render();
    }

    private void conversation() {
        prompt = field("Ваш вопрос", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        prompt.setMinLines(2);
        prompt.setText(screen.prompt);
        button("Задать вопрос", this::ask);
        button("Продиктовать новый вопрос", this::dictate);
        label("Ответ модели", 16);
        answer = label(screen.answer, 18);
        answer.setTextIsSelectable(true);
        button("Настройки модели", () -> navigate(true));
    }

    private void dictate() { localVoice.start(); }

    void voiceNotice(String notice) {
        screen.notice = notice;
        status.setText(notice);
    }

    void voiceDraft(String text) {
        screen.prompt = text;
        prompt.setText(text);
        prompt.setSelection(prompt.length());
        voiceNotice("Проверьте текст и нажмите «Задать вопрос».");
    }

    void systemDictation() {
        Intent recognition = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                .putExtra(RecognizerIntent.EXTRA_PROMPT, "Продиктуйте вопрос для Скуби");
        try {
            startActivityForResult(recognition, VOICE_QUESTION);
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            screen.notice = "Голосовой ввод недоступен на этом устройстве. Введите вопрос текстом.";
            status.setText(screen.notice);
        }
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != VOICE_QUESTION || resultCode != RESULT_OK ||
                screen == null || screen.settings || prompt == null) return;
        ArrayList<String> results = data == null ? null : data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
        screen.notice = "Речь не распознана. Попробуйте снова.";
        if (results != null) {
            for (String result : results) {
                if (result == null || result.trim().isEmpty()) continue;
                voiceDraft(result.trim());
                return;
            }
        }
        status.setText(screen.notice);
    }

    private void setBusy(boolean busy) {
        for (View item : controls) item.setEnabled(!busy);
        if (screen.settings) key.setEnabled(!busy && !clear.isChecked());
    }

    private interface Operation { JSONObject run() throws Exception; }

    private void perform(boolean saving, Operation operation) {
        if (screen.busy) return;
        Screen current = screen;
        current.busy = true;
        current.notice = saving ? "Сохраняю настройки…" : "Жду ответ модели…";
        status.setText(current.notice);
        setBusy(true);
        Handler main = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            JSONObject result = null;
            String failure = null;
            try { result = operation.run(); }
            catch (UserError e) { failure = e.getMessage(); }
            catch (GeneralSecurityException e) { failure = "Не удалось использовать сохранённый ключ. Введите ключ снова в настройках."; }
            catch (Exception | LinkageError e) { failure = "Не удалось завершить операцию. Проверьте настройки и повторите."; }
            JSONObject completed = result;
            String error = failure;
            main.post(() -> {
                current.busy = false;
                if (error == null && saving) {
                    current.profile = completed;
                    current.settings = false;
                    current.draftKind = null;
                    current.answer = "";
                } else if (error == null) {
                    current.answer = completed.optString("text");
                }
                current.notice = error != null ? error : (saving ? "Настройки сохранены." : "Ответ получен.");
                SkoobiActivity active = current.active;
                if (active == null) return;
                if (saving && error == null) {
                    active.key.setText("");
                    active.render();
                } else {
                    if (!saving) active.answer.setText(current.answer);
                    active.status.setText(current.notice);
                    active.setBusy(false);
                }
            });
        }, "skoobi-model").start();
    }

    private void save() {
        Context context = getApplicationContext();
        String k = kind(), endpoint = url.getText().toString().trim(), name = model.getText().toString().trim();
        String replacement = key.getText().toString();
        boolean remove = clear.isChecked();
        perform(true, () -> {
            JSONObject checked = call(request("validate", k, endpoint, name, replacement));
            return ModelProfile.save(context, k, checked, replacement, remove);
        });
    }

    private void ask() {
        String text = prompt.getText().toString().trim();
        if (text.isEmpty()) { status.setText("Введите вопрос."); return; }
        screen.prompt = text;
        screen.answer = "";
        answer.setText("");
        Context context = getApplicationContext();
        perform(false, () -> {
            JSONObject cfg = ModelProfile.read(context);
            String k = cfg.getString("kind"), endpoint = cfg.getString("url"), name = cfg.getString("model");
            JSONObject checked = call(request("validate", k, endpoint, name, ""));
            String secret = ModelProfile.secret(cfg, k, checked.getString("origin"));
            return call(request("ask", k, endpoint, name, secret).put("text", text));
        });
    }
}
