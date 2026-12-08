package org.skoobi.app;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

/** The notebook has no provider settings and can be opened before model setup. */
public final class NotesActivity extends FormActivity {
    private static final class State {
        NotesActivity active;
        boolean busy;
        String draft = "", query = "", notice = "";
        JSONArray notes = new JSONArray();
    }

    private State state;
    private EditText draft, query;
    private TextView status;
    private LinearLayout results;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        state = (State) getLastNonConfigurationInstance();
        boolean first = state == null;
        if (first) state = new State();
        state.active = this;
        page();
        label("Мои заметки", 26);
        draft = field("Текст заметки", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        draft.setMinLines(2);
        draft.setText(state.draft);
        button("Сохранить заметку", () -> run(true));
        query = field("Поиск по тексту", InputType.TYPE_CLASS_TEXT);
        query.setText(state.query);
        button("Найти", () -> run(false));
        status = label("", 16);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        results = new LinearLayout(this);
        results.setOrientation(LinearLayout.VERTICAL);
        body.addView(results);
        button("Назад", this::finish);
        update();
        if (first) run(false);
    }

    @Override public Object onRetainNonConfigurationInstance() {
        state.draft = draft.getText().toString();
        state.query = query.getText().toString();
        return state;
    }

    @Override protected void onDestroy() {
        if (state.active == this) state.active = null;
        super.onDestroy();
    }

    private void update() {
        for (View view : controls) view.setEnabled(!state.busy);
        status.setText(state.notice);
        results.removeAllViews();
        for (int i = 0; i < state.notes.length(); ++i) {
            TextView entry = new TextView(this);
            entry.setText(state.notes.optString(i));
            entry.setTextSize(18);
            entry.setPadding(0, dp(6), 0, dp(6));
            entry.setTextIsSelectable(true);
            results.addView(entry);
        }
    }

    private void run(boolean save) {
        if (state.busy) return;
        State current = state;
        String text = (save ? draft : query).getText().toString();
        String directory = getNoBackupFilesDir().getAbsolutePath();
        current.busy = true;
        for (View view : controls) view.setEnabled(false);
        Handler main = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            JSONObject reply = null;
            String error = null;
            try {
                JSONObject request = new JSONObject().put("op", save ? "note_save" : "note_search")
                        .put("directory", directory).put("text", text);
                reply = SkoobiActivity.call(request);
            } catch (SkoobiActivity.UserError e) { error = e.getMessage(); }
            catch (Exception | LinkageError e) { error = "Не удалось открыть заметки на устройстве."; }
            JSONObject completed = reply;
            String failure = error;
            main.post(() -> {
                current.busy = false;
                if (failure == null) {
                    current.notes = completed.optJSONArray("notes");
                    String count = completed.optBoolean("more") ? "Показаны последние 30. Уточните поиск."
                            : current.notes.length() == 0 ? (text.trim().isEmpty() ? "Заметок пока нет." : "Совпадений нет.")
                            : "Найдено заметок: " + current.notes.length() + ".";
                    current.notice = save ? "Заметка сохранена. " + count : count;
                    if (save) { current.query = ""; current.draft = ""; }
                } else current.notice = failure;
                NotesActivity active = current.active;
                if (active == null) return;
                if (save && failure == null) {
                    active.query.setText("");
                    active.draft.setText("");
                }
                active.update();
            });
        }, "skoobi-notes").start();
    }
}
