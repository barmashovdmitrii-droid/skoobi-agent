package com.skoobi.phone;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Typeface;
import android.net.Uri;
import android.text.InputType;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * The card "Google" of the app's screen: the calendar, the sign-in for tables
 * and documents, the list of tables Skoobi may open, and settings from a file.
 * What the buttons do is in Google; this is only the screen. The card shows
 * once Skoobi is set up: before that there is nothing to connect Google to.
 */
final class GoogleCard implements View.OnClickListener {
    static final int REQUEST_FILE = 4;

    private static final String NEEDED = "Всё делается один раз в консоли Google Cloud "
        + "(console.cloud.google.com), с телефона или с компьютера.\n\n"
        + "1. Создайте проект или выберите свой.\n"
        + "2. В «APIs & Services → Library» включите Google Calendar API, Google Sheets API, "
        + "Google Docs API и Google Drive API.\n\n"
        + "Календарь\n"
        + "3. «IAM & Admin → Service Accounts → Create service account». Роли ему не нужны.\n"
        + "4. Откройте созданный аккаунт: «Keys → Add key → Create new key → JSON». Скачается "
        + "файл ключа, его и выберите в карточке.\n"
        + "5. В Google Календаре откройте «Настройки и общий доступ» нужного календаря и в "
        + "«Открыть доступ пользователям или группам» добавьте адрес сервисного аккаунта с "
        + "правом «Вносить изменения в мероприятия». Адрес покажет карточка.\n"
        + "6. Адрес календаря — там же, «Интеграция календаря → Идентификатор календаря». "
        + "У основного календаря это ваша почта.\n\n"
        + "Таблицы и документы\n"
        + "7. «APIs & Services → OAuth consent screen»: тип «External», своё название, в «Test "
        + "users» добавьте свою почту.\n"
        + "8. «APIs & Services → Credentials → Create credentials → OAuth client ID», тип "
        + "«Desktop app». Скопируйте Client ID и Client secret в карточку.\n"
        + "9. Нажмите «Войти в Google». На предупреждении «Приложение не проверено» выберите "
        + "«Дополнительно → Перейти…»: это ваш собственный клиент.\n\n"
        + "Пока экран согласия в режиме «Testing», Google отзывает такой вход через 7 дней. "
        + "Чтобы не входить заново, опубликуйте приложение кнопкой «Publish app».";

    final LinearLayout card;
    private final MainActivity screen;
    private final Userland userland;

    private final Button needed;
    private final EditText calendarField;
    private final Button pickKey;
    private final Button saveCalendar;
    private final TextView calendarState;
    private final Button copyAccount;
    private final Button checkCalendar;
    private final Button removeCalendar;

    private final EditText clientField;
    private final EditText secretField;
    private final Button signIn;
    private final TextView sheetsState;
    private final TextView listHelp;
    private final EditText listField;
    private final Button saveList;
    private final Button checkSheets;
    private final Button signOut;
    private final TextView modeHelp;
    private final TextView modeState;
    private final Button mode;
    private final Button loadFile;

    /** A key file the owner picked and has not saved yet. */
    private byte[] pickedKey;
    private String pickedAccount = "";
    /** Settings from a file are being taken in: the fields are filled again after it. */
    private boolean loading;
    private String account = "";

    GoogleCard(MainActivity screen, Userland userland) {
        this.screen = screen;
        this.userland = userland;
        card = screen.card(Google.CARD);
        card.addView(screen.text("По желанию. Скуби сможет по вашей просьбе из Telegram смотреть "
            + "ваш календарь и ставить в него напоминания, читать и вести ваши таблицы и "
            + "документы Google. Ключи и вход хранятся только в этом устройстве. Отключить "
            + "можно в любой момент.", 14));
        needed = button("Что для этого нужно");
        screen.addButtons(card, needed);

        card.addView(screen.point("Календарь. Нужны файл ключа сервисного аккаунта Google "
            + "(.json) и адрес календаря; у основного календаря это ваша почта Gmail."));
        calendarField = field("Адрес календаря", InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        card.addView(calendarField);
        pickKey = button("Выбрать файл ключа");
        saveCalendar = button("Сохранить");
        screen.addButtons(card, pickKey, saveCalendar);
        calendarState = screen.text("", 15);
        card.addView(calendarState);
        copyAccount = button("Скопировать адрес аккаунта");
        screen.addButtons(card, copyAccount);
        checkCalendar = button("Проверить");
        removeCalendar = button("Отключить");
        screen.addButtons(card, checkCalendar, removeCalendar);

        card.addView(screen.point("Таблицы и документы. Нужен клиент OAuth из Google Cloud типа "
            + "«Компьютерное приложение» (Desktop app): вставьте его ID и секрет и нажмите "
            + "«Войти в Google». Откроется браузер: войдите в свой аккаунт и разрешите доступ."));
        clientField = field("ID клиента (Client ID)", InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        card.addView(clientField);
        secretField = field("", InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_VARIATION_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        secretField.setTypeface(Typeface.DEFAULT); // a password field would take a typewriter face
        card.addView(secretField);
        signIn = button("Войти в Google");
        screen.addButtons(card, signIn);
        sheetsState = screen.text("", 15);
        card.addView(sheetsState);
        listHelp = screen.point("Что Скуби можно открывать: вставьте ссылки на таблицы, "
            + "документы и папки, по одной в строке.");
        card.addView(listHelp);
        listField = field("Ссылки, по одной в строке", InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_MULTI_LINE
            | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        listField.setSingleLine(false);
        listField.setMinLines(2);
        listField.setMaxLines(8);
        card.addView(listField);
        saveList = button("Сохранить список");
        screen.addButtons(card, saveList);
        checkSheets = button("Проверить");
        signOut = button("Выйти");
        screen.addButtons(card, checkSheets, signOut);

        modeHelp = screen.point("Насколько свободно. В строгом режиме Скуби берётся за Google, "
            + "только когда вы прямо попросили об этом в сообщении («покажи события в календаре "
            + "на неделю», «прочитай таблицу <ссылка>, диапазон A1:C10»), и открывает только "
            + "то, что в списке. Можно разрешить всё: тогда Скуби сам пользуется календарём и "
            + "любыми таблицами, документами и файлами аккаунта, когда это нужно для ответа, — "
            + "так работает Скуби на компьютере.");
        card.addView(modeHelp);
        modeState = screen.text("", 15);
        card.addView(modeState);
        mode = button("Разрешить всё");
        screen.addButtons(card, mode);

        card.addView(screen.point("Если Google уже подключён к вашему Скуби на компьютере, "
            + "настройки можно перенести оттуда одним файлом."));
        loadFile = button("Загрузить настройки из файла");
        screen.addButtons(card, loadFile);
        fill();
    }

    private Button button(String label) {
        Button b = screen.button(label);
        b.setOnClickListener(this);
        return b;
    }

    private EditText field(String hint, int type) {
        EditText e = new EditText(screen);
        e.setHint(hint);
        e.setSingleLine(true);
        e.setInputType(type);
        return e;
    }

    /** Puts what is saved into the fields; the secret is never shown. */
    private void fill() {
        Google.State s = Google.state(userland);
        calendarField.setText(s.calendarId);
        clientField.setText(s.clientId);
        listField.setText(Google.resources(userland));
    }

    // ---- actions -----------------------------------------------------------

    @Override
    public void onClick(View v) {
        if (v == needed) {
            new AlertDialog.Builder(screen).setTitle("Что нужно для Google").setMessage(NEEDED)
                .setPositiveButton("Понятно", null).show();
        } else if (v == pickKey || v == loadFile) {
            pick();
        } else if (v == saveCalendar) {
            saveCalendar();
        } else if (v == copyAccount) {
            screen.copy(account, "Адрес скопирован");
        } else if (v == checkCalendar) {
            Google.checkCalendar(screen);
        } else if (v == removeCalendar) {
            confirm("Отключить календарь? Ключ будет удалён с этого устройства.", "Отключить",
                new Runnable() {
                    @Override
                    public void run() {
                        Google.removeCalendar(screen);
                        pickedKey = null;
                        pickedAccount = "";
                        update(true);
                    }
                });
        } else if (v == signIn) {
            Google.startSignIn(screen, clientField.getText().toString(),
                secretField.getText().toString());
        } else if (v == saveList) {
            try {
                int n = Google.saveResources(userland, listField.getText().toString());
                Google.sheetsNote = n == 0 ? "Список пуст" : "Список сохранён: " + n;
            } catch (IOException e) {
                Google.sheetsNote = "Список не сохранён: " + e.getMessage();
            }
        } else if (v == mode) {
            switchEverything();
        } else if (v == checkSheets) {
            Google.checkSheets(screen);
        } else if (v == signOut) {
            confirm(Google.state(userland).shared
                ? "Выйти из Google? Вход будет удалён с этого устройства. У Google он останется: "
                    + "он перенесён с другого Скуби и нужен ему. Список таблиц и клиент останутся."
                : "Выйти из Google? Вход будет удалён с этого устройства и отозван у Google. "
                    + "Список таблиц и клиент останутся.", "Выйти", new Runnable() {
                    @Override
                    public void run() {
                        Google.signOut(screen);
                        update(true);
                    }
                });
        }
        update(true);
    }

    private void saveCalendar() {
        try {
            Google.saveCalendar(screen, calendarField.getText().toString(), pickedKey);
            pickedKey = null;
            pickedAccount = "";
        } catch (IOException e) {
            Google.calendarNote = "Не получилось: " + e.getMessage();
        }
    }

    private void switchEverything() {
        if (Google.state(userland).everything) {
            Google.switchEverything(screen, false);
            return;
        }
        confirm("Скуби сможет сам, без прямой просьбы, смотреть календарь, открывать и менять "
            + "любые таблицы, документы и файлы этого аккаунта Google, а не только те, что в "
            + "списке. Разрешить?", "Разрешить",
            new Runnable() {
                @Override
                public void run() {
                    Google.switchEverything(screen, true);
                    update(true);
                }
            });
    }

    private void confirm(String question, String yes, final Runnable then) {
        new AlertDialog.Builder(screen).setMessage(question)
            .setPositiveButton(yes, new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface dialog, int which) {
                    then.run();
                }
            })
            .setNegativeButton("Отмена", null).show();
    }

    /** Lets the owner pick a file: a key for the calendar or settings from another Skoobi. */
    private void pick() {
        Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        try {
            screen.startActivityForResult(pick, REQUEST_FILE);
        } catch (ActivityNotFoundException e) {
            try {
                screen.startActivityForResult(pick.setAction(Intent.ACTION_GET_CONTENT), REQUEST_FILE);
            } catch (ActivityNotFoundException e2) {
                screen.toast("На этом устройстве нечем выбрать файл");
            }
        }
    }

    /** The owner came back from picking a file. */
    void picked(int result, Intent data) {
        final Uri uri = data == null ? null : data.getData();
        if (result != Activity.RESULT_OK || uri == null) {
            return;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                byte[] file = null;
                try (InputStream in = screen.getContentResolver().openInputStream(uri)) {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while (in != null && (n = in.read(buf)) > 0
                            && out.size() <= Google.MAX_FILE_BYTES) {
                        out.write(buf, 0, n);
                    }
                    file = out.size() > Google.MAX_FILE_BYTES ? null : out.toByteArray();
                } catch (IOException | RuntimeException e) {
                    // told below
                }
                final byte[] read = file;
                screen.runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        took(read);
                    }
                });
            }
        }, "google-file").start();
    }

    private void took(byte[] file) {
        JSONObject json = null;
        try {
            json = file == null ? null : new JSONObject(new String(file, StandardCharsets.UTF_8));
        } catch (JSONException e) {
            // told below
        }
        if (json == null) {
            Google.calendarNote = "Этот файл не подошёл: нужен ключ сервисного аккаунта (.json) "
                + "или файл настроек Скуби";
        } else if (Google.isSettings(json)) {
            loading = true;
            Google.importSettings(screen, json);
        } else {
            try {
                pickedAccount = Google.keyAccount(file);
                pickedKey = file;
                Google.calendarNote = "";
            } catch (IOException e) {
                Google.calendarNote = "Этот файл не подошёл: " + e.getMessage();
            }
        }
        update(true);
    }

    // ---- screen ------------------------------------------------------------

    /** Called with every refresh of the screen; ready once Skoobi is set up. */
    void update(boolean ready) {
        card.setVisibility(ready ? View.VISIBLE : View.GONE);
        if (!ready) {
            return;
        }
        Google.State s = Google.state(userland);
        boolean calendarBusy = Google.calendarBusy();
        boolean sheetsBusy = Google.sheetsBusy();
        if (loading && !calendarBusy && !sheetsBusy) {
            loading = false;
            fill();
        }
        account = s.calendarAccount;

        String calendar = s.calendar
            ? "Настроен: календарь " + s.calendarId + ". Доступ к нему должен быть открыт "
                + "адресу " + s.calendarAccount + " с правом вносить изменения."
            : "Не подключён.";
        if (pickedKey != null) {
            calendar += " Выбран ключ " + pickedAccount + ": "
                + (s.calendar ? "" : "впишите адрес календаря и ") + "нажмите «Сохранить».";
        }
        set(calendarState, lines(calendar, Google.calendarNote));
        pickKey.setEnabled(!calendarBusy);
        saveCalendar.setEnabled(!calendarBusy);
        checkCalendar.setEnabled(!calendarBusy);
        removeCalendar.setEnabled(!calendarBusy);
        show(s.calendar && !s.calendarAccount.isEmpty(), copyAccount);
        show(s.calendar, checkCalendar, removeCalendar);

        secretField.setHint(s.secretSaved ? "Секрет клиента сохранён" : "Секрет клиента (Client secret)");
        signIn.setText(s.signedIn ? "Войти заново" : "Войти в Google");
        signIn.setEnabled(!sheetsBusy);
        String who = s.account.isEmpty() ? "" : ": " + s.account;
        set(sheetsState, lines(!s.signedIn ? "Вход не выполнен."
            : s.stale ? "Вход устарел или отозван" + who + ". Войдите в Google заново."
            : "✓ Вход выполнен" + who + (s.shared ? " (перенесён с другого Скуби)." : "."),
            Google.sheetsNote));
        show(s.signedIn, listHelp, listField, saveList, checkSheets, signOut);
        checkSheets.setEnabled(!sheetsBusy);
        signOut.setEnabled(!sheetsBusy);
        saveList.setEnabled(!sheetsBusy);

        show(s.calendar || s.signedIn, modeHelp, modeState, mode);
        mode.setText(s.everything ? "Вернуть строгий режим" : "Разрешить всё");
        mode.setEnabled(!Google.modeBusy());
        set(modeState, lines(s.everything
            ? "✓ Сейчас разрешено всё: Скуби сам пользуется вашим Google."
            : "Сейчас строгий режим"
                + (!s.signedIn ? "."
                    : s.listed == 0 ? ": список пуст, ваши таблицы Скуби не откроет."
                    : ": в списке " + s.listed + "."), Google.modeNote));
        loadFile.setEnabled(!calendarBusy && !sheetsBusy);

        String url = Google.signInUrl;
        if (!url.isEmpty() && !Google.signInOpened) {
            Google.signInOpened = true;
            screen.openSignIn(url);
        }
    }

    private static String lines(String first, String second) {
        return second.isEmpty() ? first : first + "\n" + second;
    }

    /** Leaves a text that did not change alone: the owner may be selecting in it. */
    private static void set(TextView view, String text) {
        if (!text.contentEquals(view.getText())) {
            view.setText(text);
        }
    }

    private static void show(boolean on, View... views) {
        for (View v : views) {
            // A button sits in a row of its own: the row goes with it.
            View target = v instanceof Button ? (View) v.getParent() : v;
            target.setVisibility(on ? View.VISIBLE : View.GONE);
        }
    }
}
