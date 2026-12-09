package com.skoobi.phone;

import android.app.Activity;
import android.app.AppOpsManager;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;

/**
 * The app's one screen. Until Skoobi is set up it walks the owner through
 * setup (see Setup): the bot, the owner, ChatGPT and background work. Then it
 * shows what Skoobi is doing, start and stop buttons and the newest log lines.
 * Android permission statuses stay visible after initial setup. The card
 * about Google (GoogleCard) appears once Skoobi is set up.
 * Opening it also makes sure the service runs: it installs Skoobi on first run.
 */
public final class MainActivity extends Activity implements View.OnClickListener {
    private static final long REFRESH_MS = 2000;
    private static final String TURN_SCREEN_ON_SETTINGS = "android.settings.TURN_SCREEN_ON_SETTINGS";
    private static final String TURN_SCREEN_ON_OP = "android:turn_screen_on";
    private static final int REQUEST_FILES = 2;
    private static final int REQUEST_CONTACTS = 3;
    /** An answer this soon was Android's own: it showed the owner no window. */
    private static final long NOT_ASKED_MS = 400;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private Userland userland;
    private TextView statusView;
    private TextView runtimeState;
    private TextView logView;
    private Button botFather;
    private Button startButton;
    private Button stopButton;

    private LinearLayout setupBox;
    private LinearLayout botForm;
    private TextView botInstructions;
    private EditText tokenField;
    private EditText nameField;
    private Button saveBot;
    private Button cancelBotEdit;
    private Button changeBot;
    private TextView botState;
    private Button openBot;
    private Button copyLink;
    private TextView ownerState;
    private Button signInBrowser;
    private Button signInCode;
    private Button cancelSignIn;
    private Button reopenSignIn;
    private Button copyDeviceLink;
    private Button copyDeviceCode;
    private TextView codeView;
    private TextView chatgptState;
    private Button notificationSettings;
    private TextView notificationState;
    private Button allowBackground;
    private TextView backgroundState;
    private Button allowAutostart;
    private TextView autostartState;
    private Button stopSleep;
    private TextView sleepState;
    private TextView controlHelp;
    private Button controlSwitch;
    private Button controlUnlock;
    private TextView controlState;
    private Button resumeScreen;
    private Button controlTest;
    private TextView controlTestState;
    private TextView controlTestHelp;
    private Button wakeSettings;
    private TextView wakeState;
    private TextView openAppsHelp;
    private Button openAppsAllow;
    private TextView openAppsState;
    private Button filesSwitch;
    private TextView filesState;
    private Button contactsSwitch;
    private TextView contactsState;
    private GoogleCard google;
    private LinearLayout memoryCard;
    private TextView memoryHelp;
    private Button memorySwitch;
    private TextView memoryState;

    private boolean controlCheckRunning;
    /** When Android was last asked for a permission in its own window. */
    private long askedAt;
    private boolean savingBot;
    private boolean editingBot;
    private String botError = "";

    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
            update();
            handler.postDelayed(this, REFRESH_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        userland = new Userland(this);

        LinearLayout root = column();
        int pad = dp(16);
        root.setPadding(pad, pad, pad, pad);
        ScrollView page = new ScrollView(this);
        page.addView(root);

        root.addView(text("Скуби в этом устройстве", 22));
        statusView = text("", 16);
        statusView.setPadding(0, dp(8), 0, dp(4));
        root.addView(statusView);
        runtimeState = text("", 14);
        root.addView(runtimeState);

        // Keep the bot's token editable after first-run setup is hidden.
        LinearLayout bot = card("1. Бот в Telegram");
        botInstructions = text("Создайте своего бота: откройте в Telegram @BotFather, отправьте ему /newbot "
            + "и придумайте имя. Он пришлёт токен — длинную строку вида 123456789:AAH… Скопируйте "
            + "её и вставьте сюда. Токен остаётся только в этом устройстве.", 14);
        bot.addView(botInstructions);
        botFather = button("Открыть BotFather");
        addButtons(bot, botFather);
        botForm = column();
        tokenField = new EditText(this);
        tokenField.setHint("Токен бота");
        tokenField.setSingleLine(true);
        tokenField.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
            | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        tokenField.setSaveEnabled(false);
        tokenField.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        nameField = new EditText(this);
        nameField.setHint("Имя помощника (необязательно)");
        nameField.setSingleLine(true);
        saveBot = button("Сохранить");
        cancelBotEdit = button("Отмена");
        botForm.addView(tokenField);
        botForm.addView(nameField);
        addButtons(botForm, saveBot, cancelBotEdit);
        bot.addView(botForm);
        botState = text("", 15);
        bot.addView(botState);
        changeBot = button("Сменить бота");
        addButtons(bot, changeBot);
        root.addView(bot);

        setupBox = column();
        root.addView(setupBox);

        LinearLayout owner = card("2. Владелец");
        owner.addView(text("Скуби слушается только своего владельца. Нажмите «Открыть бота»: Telegram "
            + "откроет вашего бота, нажмите в нём «Start» («Запустить»). Если Telegram на другом "
            + "устройстве, скопируйте ссылку и откройте её там.", 14));
        openBot = button("Открыть бота");
        copyLink = button("Скопировать ссылку");
        addButtons(owner, openBot, copyLink);
        ownerState = text("", 15);
        owner.addView(ownerState);
        setupBox.addView(owner);

        LinearLayout chatgpt = card("3. Вход в ChatGPT");
        chatgpt.addView(text("Подключите свой аккаунт ChatGPT. Для входа с другого устройства "
            + "выберите «Войти по коду». Скуби покажет код и даст ссылку на страницу OpenAI.", 14));
        signInBrowser = button("Войти через браузер");
        signInCode = button("Войти по коду");
        addButtons(chatgpt, signInBrowser, signInCode);
        chatgptState = text("", 15);
        chatgpt.addView(chatgptState);
        codeView = text("", 28);
        codeView.setTypeface(Typeface.MONOSPACE);
        codeView.setTextIsSelectable(true);
        chatgpt.addView(codeView);
        reopenSignIn = button("Открыть страницу входа");
        copyDeviceCode = button("Скопировать код");
        addButtons(chatgpt, reopenSignIn);
        copyDeviceLink = button("Скопировать ссылку");
        addButtons(chatgpt, copyDeviceCode, copyDeviceLink);
        cancelSignIn = button("Отменить вход");
        addButtons(chatgpt, cancelSignIn);
        setupBox.addView(chatgpt);

        LinearLayout work = card("Фоновая работа и уведомления");
        notificationState = text("", 15);
        work.addView(notificationState);
        notificationSettings = button("Настройки уведомлений");
        addButtons(work, notificationSettings);
        backgroundState = text("", 15);
        work.addView(backgroundState);
        allowBackground = button("Разрешить работу в фоне");
        addButtons(work, allowBackground);
        if (Xiaomi.HERE) {
            autostartState = text("", 15);
            work.addView(autostartState);
            allowAutostart = button("Включить автозапуск");
            addButtons(work, allowAutostart);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            sleepState = text("", 15);
            work.addView(sleepState);
            stopSleep = button("Выключить спячку");
            addButtons(work, stopSleep);
        }
        root.addView(work);
        LinearLayout control = card("Управление телефоном");
        control.addView(text("По желанию. Скуби сможет сам пользоваться этим телефоном по вашей "
            + "просьбе из Telegram: видеть, что на экране, нажимать, листать, вводить текст, "
            + "открывать приложения. Он увидит всё, что видно на экране, поэтому включайте "
            + "только на своём устройстве. Выключить можно в любой момент.", 14));
        controlHelp = point("Кнопка «Включить» откроет специальные возможности Android. "
            + "Найдите там «Skoobi: управление телефоном» (на некоторых телефонах — в разделе "
            + "«Установленные приложения» или «Скачанные приложения») и включите переключатель."
            + (Build.VERSION.SDK_INT >= 33 ? " Если Android пишет, что настройка ограничена: "
                + "нажмите «О приложении», затем ⋮ в правом верхнем углу и «Разрешить "
                + "ограниченные настройки», и вернитесь сюда." : ""));
        control.addView(controlHelp);
        controlSwitch = button("Включить");
        controlUnlock = button("О приложении");
        addButtons(control, controlSwitch, controlUnlock);
        controlState = text("", 15);
        control.addView(controlState);
        resumeScreen = button("Продолжить управление");
        addButtons(control, resumeScreen);
        controlTest = button("Проверить управление");
        ControlService.prepareLocalCheck(controlTest);
        addButtons(control, controlTest);
        controlTestState = text("", 15);
        control.addView(controlTestState);
        controlTestHelp = point("Для проверки через Telegram оставьте телефон разблокированным "
            + "и напишите своему боту «Открой настройки телефона».");
        control.addView(controlTestHelp);
        if (Build.VERSION.SDK_INT >= 34 && wakeScreenSettings().resolveActivity(getPackageManager()) != null) {
            wakeState = text("", 15);
            control.addView(wakeState);
            wakeSettings = button("Настроить включение экрана");
            addButtons(control, wakeSettings);
        }
        if (Xiaomi.HERE) {
            // Without this Xiaomi drops, without a word, every app or link
            // Skoobi opens: an app in the background may not start another.
            openAppsHelp = point("На Xiaomi, Redmi и POCO нужно ещё одно разрешение, иначе "
                + "Скуби не сможет сам открыть приложение или ссылку. Нажмите кнопку, выберите "
                + "«Другие разрешения» и разрешите " + Xiaomi.OPEN_FROM_BACKGROUND_NAME
                + " (в старых версиях — " + Xiaomi.OPEN_FROM_BACKGROUND_OLD_NAME + ").");
            control.addView(openAppsHelp);
            openAppsAllow = button("Разрешить открывать приложения");
            addButtons(control, openAppsAllow);
            openAppsState = text("", 15);
            control.addView(openAppsState);
        }
        root.addView(control);

        LinearLayout data = card(PhoneData.CARD);
        data.addView(text("По желанию. Скуби сможет по вашей просьбе из Telegram находить и "
            + "присылать ваши файлы и фото, сохранять файлы в телефон и искать номера в "
            + "контактах. Файлы в общей памяти телефона он сможет читать, менять и удалять, "
            + "поэтому разрешайте только на своём устройстве. Запретить можно в любой момент.",
            14));
        data.addView(point(Build.VERSION.SDK_INT >= 30
            ? "Файлы и фото: нажмите кнопку и на странице «Доступ ко всем файлам» включите "
                + "переключатель (на разных телефонах названия немного отличаются)."
            : "Файлы и фото: нажмите кнопку и ответьте «Разрешить»."));
        filesSwitch = button("Разрешить доступ к файлам");
        addButtons(data, filesSwitch);
        filesState = text("", 15);
        data.addView(filesState);
        data.addView(point("Контакты: нажмите кнопку и ответьте «Разрешить». Скуби сможет "
            + "искать в контактах, но не менять их."));
        contactsSwitch = button("Разрешить доступ к контактам");
        addButtons(data, contactsSwitch);
        contactsState = text("", 15);
        data.addView(contactsState);
        root.addView(data);

        google = new GoogleCard(this, userland);
        root.addView(google.card);

        memoryCard = card("Память по смыслу");
        memoryHelp = text("", 14);
        memoryCard.addView(memoryHelp);
        memorySwitch = button("Выключить");
        addButtons(memoryCard, memorySwitch);
        memoryState = text("", 15);
        memoryCard.addView(memoryState);
        root.addView(memoryCard);

        LinearLayout controls = row();
        controls.setPadding(0, dp(12), 0, 0);
        startButton = button("Запустить");
        stopButton = button("Остановить");
        addButtons(controls, startButton, stopButton);
        root.addView(controls);

        TextView logTitle = text("Журнал", 14);
        logTitle.setPadding(0, dp(12), 0, 0);
        root.addView(logTitle);
        logView = text("", 11);
        logView.setTypeface(Typeface.MONOSPACE);
        logView.setTextIsSelectable(true);
        root.addView(logView);

        setContentView(page);
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(
                "android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 1);
        }
        SkoobiService.start(this, SkoobiService.ACTION_CHECK);
    }

    // ---- actions ---------------------------------------------------------

    @Override
    public void onClick(View v) {
        if (v == botFather) {
            openTelegram("https://t.me/BotFather");
        } else if (v == saveBot) {
            saveBot();
        } else if (v == changeBot) {
            editingBot = true;
            botError = "";
            update();
        } else if (v == cancelBotEdit) {
            tokenField.setText("");
            nameField.setText("");
            editingBot = false;
            botError = "";
            update();
        } else if (v == openBot) {
            pair(true);
        } else if (v == copyLink) {
            pair(false);
        } else if (v == signInBrowser) {
            Setup.startSignIn(this, false);
            update();
        } else if (v == signInCode) {
            Setup.startSignIn(this, true);
            update();
        } else if (v == cancelSignIn) {
            Setup.cancelSignIn();
            update();
        } else if (v == reopenSignIn) {
            Setup.SignInState signIn = Setup.signInState;
            if (!signIn.url.isEmpty()) {
                if (!signIn.code.isEmpty()) {
                    copySignInCode(signIn.code);
                }
                openSignIn(signIn.url);
            }
        } else if (v == copyDeviceLink) {
            Setup.SignInState signIn = Setup.signInState;
            if (!signIn.url.isEmpty() && !signIn.code.isEmpty()) {
                copy(signIn.url, "Ссылка для входа скопирована");
            }
        } else if (v == copyDeviceCode) {
            String code = Setup.signInState.code;
            if (!code.isEmpty()) {
                copySignInCode(code);
            }
        } else if (v == notificationSettings) {
            openNotificationSettings();
        } else if (v == allowBackground) {
            askBackground();
        } else if (v == allowAutostart) {
            openAutostart();
        } else if (v == stopSleep) {
            openAppSettings();
        } else if (v == controlSwitch) {
            switchControl();
        } else if (v == controlUnlock) {
            openAppDetails();
        } else if (v == resumeScreen) {
            ControlService service = ControlService.get();
            if (service != null && service.resumeVisibleSession()) {
                toast("Управление возобновлено");
            }
            update();
        } else if (v == wakeSettings) {
            openWakeScreenSettings();
        } else if (v == controlTest) {
            testControl();
        } else if (v == openAppsAllow) {
            openXiaomiPermissions();
        } else if (v == filesSwitch) {
            switchFiles();
        } else if (v == contactsSwitch) {
            switchContacts();
        } else if (v == memorySwitch) {
            switchMemory();
        } else if (v == startButton) {
            SkoobiService.start(this, SkoobiService.ACTION_START);
        } else if (v == stopButton) {
            SkoobiService.start(this, SkoobiService.ACTION_STOP);
        }
    }

    private void saveBot() {
        if (savingBot) {
            return;
        }
        final String token = tokenField.getText().toString();
        final String name = nameField.getText().toString();
        final boolean replacingToken = userland.ownerSet() || !userland.pendingOwner().isEmpty();
        savingBot = true;
        botError = "Проверяю токен…";
        update();
        new Thread(new Runnable() {
            @Override
            public void run() {
                String error = null;
                try {
                    if (replacingToken) {
                        Setup.updateBotToken(userland, token);
                    } else {
                        Setup.saveBot(userland, token, name);
                    }
                } catch (IOException e) {
                    error = "Не получилось: " + e.getMessage();
                }
                final String result = error;
                handler.post(new Runnable() {
                    @Override
                    public void run() {
                        savedBot(result, replacingToken);
                    }
                });
            }
        }, "save-bot").start();
    }

    private void savedBot(String error, boolean replacingToken) {
        savingBot = false;
        botError = error == null ? "" : error;
        if (error == null) {
            tokenField.setText("");
            nameField.setText("");
            editingBot = false;
            boolean requested = SkoobiService.start(this, replacingToken
                ? SkoobiService.ACTION_RESTART : SkoobiService.ACTION_CHECK);
            if (replacingToken) {
                if (requested) {
                    toast("Токен обновлён");
                } else {
                    botError = "Токен обновлён. Нажмите «Запустить».";
                }
            }
        }
        update();
    }

    private void pair(boolean openTelegram) {
        String link = Setup.pairLink(userland);
        if (link.isEmpty()) {
            toast("Сначала сохраните бота");
            return;
        }
        Setup.startPairing(this);
        if (openTelegram) {
            openTelegram(link);
        } else {
            copy(link, "Ссылка скопирована");
        }
        update();
    }

    private void open(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (ActivityNotFoundException e) {
            copy(url, "Не нашлось приложения для ссылки, она скопирована");
        }
    }

    /**
     * Opens a sign-in page (ChatGPT, Google) in Chrome when the phone has it. The
     * default browser on Xiaomi phones (Mi Browser) first shows a full-screen
     * ad that does not always let go, so the page never appears. Without
     * Chrome the default browser takes the link.
     */
    void openSignIn(String url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))
                .setPackage("com.android.chrome"));
            return;
        } catch (ActivityNotFoundException e) {
            // no Chrome here: the default browser will do
        }
        open(url);
    }

    /**
     * Opens a t.me link straight in the Telegram app when there is one. On some
     * phones (Xiaomi) an https t.me link goes to the browser, which only shows a
     * "Start bot" page. Without Telegram the browser takes the link as before.
     */
    private void openTelegram(String link) {
        Uri web = Uri.parse(link);
        String domain = web.getLastPathSegment();
        String start = web.getQueryParameter("start");
        if (domain != null) {
            String tg = "tg://resolve?domain=" + domain + (start == null ? "" : "&start=" + start);
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(tg)));
                return;
            } catch (ActivityNotFoundException e) {
                // no Telegram app on this phone: the browser will do
            }
        }
        open(link);
    }

    void copy(String text, String message) {
        getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Skoobi", text));
        toast(message);
    }

    private void copySignInCode(String code) {
        ClipData clip = ClipData.newPlainText("Skoobi", code);
        PersistableBundle extras = new PersistableBundle();
        extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
        clip.getDescription().setExtras(extras);
        getSystemService(ClipboardManager.class).setPrimaryClip(clip);
        toast("Код скопирован");
    }

    void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }

    private boolean backgroundAllowed() {
        return getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getPackageName());
    }

    private void openNotificationSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
        } catch (ActivityNotFoundException e) {
            openAppDetails();
        }
    }

    private Intent wakeScreenSettings() {
        Intent appSettings = new Intent(TURN_SCREEN_ON_SETTINGS,
            Uri.fromParts("package", getPackageName(), null));
        return appSettings.resolveActivity(getPackageManager()) != null
            ? appSettings : new Intent(TURN_SCREEN_ON_SETTINGS);
    }

    private void openWakeScreenSettings() {
        try {
            startActivity(wakeScreenSettings());
        } catch (ActivityNotFoundException | SecurityException e) {
            toast("Откройте «Особый доступ» → «Включение экрана» в настройках Android");
        }
    }

    private String wakeScreenStatus() {
        try {
            int mode = getSystemService(AppOpsManager.class).unsafeCheckOpNoThrow(
                TURN_SCREEN_ON_OP, android.os.Process.myUid(), getPackageName());
            boolean allowed = mode == AppOpsManager.MODE_ALLOWED
                || (mode == AppOpsManager.MODE_DEFAULT
                    && checkSelfPermission("android.permission.TURN_SCREEN_ON")
                        == PackageManager.PERMISSION_GRANTED);
            return allowed ? "✓ Включение экрана разрешено"
                : "Включение экрана по команде требует разрешения Android";
        } catch (IllegalArgumentException | SecurityException e) {
            return "Проверьте разрешение на включение экрана в настройках Android";
        }
    }

    private void testControl() {
        if (controlCheckRunning) {
            return;
        }
        controlCheckRunning = true;
        controlTestState.setText("Проверяю управление…");
        controlTestState.setVisibility(View.VISIBLE);
        new Thread(new Runnable() {
            @Override
            public void run() {
                final String result = ControlService.checkLocalControl(getApplicationContext());
                handler.post(new Runnable() {
                    @Override
                    public void run() {
                        controlCheckRunning = false;
                        if (!isDestroyed()) {
                            controlTestState.setText(result);
                            update();
                        }
                    }
                });
            }
        }, "phone-control-check").start();
    }

    private void askBackground() {
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + getPackageName())));
        } catch (RuntimeException e) {
            startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
    }

    /** Android 11 and newer may put an app nobody opens to sleep, and stop it. */
    private boolean sleepExempt() {
        return Build.VERSION.SDK_INT < 30 || getPackageManager().isAutoRevokeWhitelisted();
    }

    /** Xiaomi's list of apps allowed to start by themselves. */
    private void openAutostart() {
        try {
            startActivity(new Intent().setComponent(new ComponentName("com.miui.securitycenter",
                "com.miui.permcenter.autostart.AutoStartManagementActivity")));
        } catch (RuntimeException e) {
            // another MIUI: the app's own settings page may have the switch
            openAppSettings();
        }
    }

    /**
     * Xiaomi's page of this app's permissions; its row "Другие разрешения"
     * leads to the switches Android itself does not have.
     */
    private void openXiaomiPermissions() {
        try {
            startActivity(new Intent("miui.intent.action.APP_PERM_EDITOR")
                .setPackage("com.miui.securitycenter")
                .putExtra("extra_pkgname", getPackageName()));
        } catch (RuntimeException e) {
            // another MIUI: the app's own settings page leads there too
            openAppDetails();
        }
    }

    /** The app's settings page, where the sleep switch is. */
    private boolean openAppSettings() {
        Uri pkg = Uri.fromParts("package", getPackageName(), null);
        if (Build.VERSION.SDK_INT == 30) {
            // Android 11 keeps the switch on the app's permissions page
            try {
                startActivity(new Intent("android.intent.action.AUTO_REVOKE_PERMISSIONS", pkg));
                return true;
            } catch (RuntimeException e) {
                // fall through to the app's settings page
            }
        }
        return openAppDetails();
    }

    /** Android's page about this app. */
    private boolean openAppDetails() {
        try {
            startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", getPackageName(), null)));
            return true;
        } catch (RuntimeException e) {
            toast("Не получилось открыть настройки приложения");
            return false;
        }
    }

    /**
     * Control of the phone is Android's to give: the owner switches it on in
     * the accessibility settings, so "on" only opens them. Off is the
     * service's own to do, at once.
     */
    private void switchControl() {
        ControlService service = ControlService.get();
        if (service != null) {
            service.disableSelf();
            toast("Управление телефоном выключено");
            update();
            return;
        }
        try {
            startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        } catch (RuntimeException e) {
            toast("Не получилось открыть специальные возможности");
        }
    }

    /**
     * Files are Android's to give. Since Android 11 the owner flips a switch
     * on a settings page, and the same page takes it back; before that Android
     * asks in a window of its own.
     */
    private void switchFiles() {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.fromParts("package", getPackageName(), null)));
            } catch (RuntimeException e) {
                try {
                    // no page for one app on this phone: the list of all apps has the switch
                    startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                } catch (RuntimeException e2) {
                    openAppDetails();
                }
            }
        } else if (PhoneData.filesAllowed(this)) {
            openPermissions("Чтобы запретить: «Разрешения» → «Память»");
        } else {
            ask(REQUEST_FILES, PhoneData.WRITE_STORAGE, PhoneData.READ_STORAGE);
        }
    }

    private void switchContacts() {
        if (PhoneData.contactsAllowed(this)) {
            openPermissions("Чтобы запретить: «Разрешения» → «Контакты»");
        } else {
            ask(REQUEST_CONTACTS, PhoneData.READ_CONTACTS);
        }
    }

    private void ask(int request, String... permissions) {
        askedAt = SystemClock.elapsedRealtime();
        requestPermissions(permissions, request);
    }

    /**
     * After two refusals Android answers "no" by itself and shows the owner
     * nothing; the app's settings page is the way then.
     */
    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        if (request != REQUEST_FILES && request != REQUEST_CONTACTS) {
            return;
        }
        boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (!granted && SystemClock.elapsedRealtime() - askedAt < NOT_ASKED_MS) {
            openPermissions(request == REQUEST_CONTACTS
                ? "Откройте «Разрешения» → «Контакты» и разрешите"
                : "Откройте «Разрешения» → «Память» и разрешите");
        }
        update();
    }

    /** The owner came back from picking a file for the Google card. */
    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == GoogleCard.REQUEST_FILE) {
            google.picked(result, data);
        }
    }

    /** Android's page about this app, with a word on where to go from there. */
    private void openPermissions(String hint) {
        if (openAppDetails()) {
            Toast.makeText(this, hint, Toast.LENGTH_LONG).show();
        }
    }

    private void switchMemory() {
        boolean on = !userland.memoryOn();
        try {
            userland.switchMemory(on);
            toast(on ? "Память по смыслу включена" : "Память по смыслу выключена");
        } catch (IOException e) {
            toast("Не получилось: " + e.getMessage());
        }
        update();
    }

    // ---- screen ----------------------------------------------------------

    @Override
    protected void onResume() {
        super.onResume();
        handler.post(refresh);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(refresh);
        super.onPause();
    }

    private void update() {
        String currentStatus = userland.status();
        statusView.setText(currentStatus);
        String nodeVersion = userland.nodeVersion();
        runtimeState.setVisibility(nodeVersion.isEmpty() ? View.GONE : View.VISIBLE);
        runtimeState.setText(nodeVersion.isEmpty() ? "" : "Встроенная среда · Node.js " + nodeVersion);
        boolean installed = userland.installed();
        boolean hasToken = userland.hasToken();
        boolean signedIn = userland.signedIn();
        boolean ownerSet = userland.ownerSet();
        boolean allowed = backgroundAllowed();
        Boolean autostart = Xiaomi.HERE ? Xiaomi.allowed(this, Xiaomi.AUTOSTART) : Boolean.TRUE;
        boolean sleepOk = sleepExempt();
        boolean done = installed && hasToken && signedIn && ownerSet && userland.ready();
        setupBox.setVisibility(done ? View.GONE : View.VISIBLE);

        boolean notifications = getSystemService(NotificationManager.class).areNotificationsEnabled();
        notificationState.setText(notifications ? "✓ Уведомления разрешены" : "Уведомления отключены");
        notificationSettings.setVisibility(notifications ? View.GONE : View.VISIBLE);
        allowBackground.setVisibility(allowed ? View.GONE : View.VISIBLE);
        backgroundState.setText(allowed ? "✓ Фоновая работа без оптимизации батареи"
            : Xiaomi.HERE ? "Для фоновой работы выберите «Нет ограничений»"
            : "Оптимизация батареи может останавливать Скуби");
        if (allowAutostart != null) {
            allowAutostart.setVisibility(Boolean.TRUE.equals(autostart) ? View.GONE : View.VISIBLE);
            autostartState.setText(Boolean.TRUE.equals(autostart) ? "✓ Автозапуск включён"
                : autostart == null ? "В списке автозапуска проверьте переключатель Skoobi"
                : "Автозапуск выключен");
        }
        if (stopSleep != null) {
            stopSleep.setVisibility(sleepOk ? View.GONE : View.VISIBLE);
            sleepState.setText(sleepOk ? "✓ Разрешения сохраняются при простое"
                : "В сведениях о Skoobi выключите управление неиспользуемыми приложениями "
                    + "или автоматический отзыв разрешений");
        }
        ControlService controlService = ControlService.get();
        boolean control = controlService != null;
        ControlService.VisibleSessionState screenSession = control ? controlService.visibleSessionState()
            : ControlService.VisibleSessionState.IDLE;
        boolean paused = screenSession == ControlService.VisibleSessionState.PAUSED;
        boolean controlEnabled = control || ControlService.enabledInSettings(this);
        controlHelp.setVisibility(controlEnabled ? View.GONE : View.VISIBLE);
        controlUnlock.setVisibility(controlEnabled || Build.VERSION.SDK_INT < 33
            ? View.GONE : View.VISIBLE);
        controlSwitch.setText(control ? "Выключить" : controlEnabled ? "Открыть настройки" : "Включить");
        controlState.setText(paused ? "Управление экраном на паузе"
            : screenSession == ControlService.VisibleSessionState.ACTIVE ? "Скуби работает с экраном"
            : control ? "✓ Готово к управлению"
            : controlEnabled ? "Служба включена в Android. Ожидаем подключения."
            : "Управление выключено");
        resumeScreen.setVisibility(paused ? View.VISIBLE : View.GONE);
        controlTest.setVisibility(control ? View.VISIBLE : View.GONE);
        controlTestState.setVisibility(control && controlTestState.length() > 0
            ? View.VISIBLE : View.GONE);
        if (!control) {
            controlTestState.setText("");
        }
        controlTestHelp.setVisibility(control ? View.VISIBLE : View.GONE);
        if (wakeState != null) {
            wakeState.setText(wakeScreenStatus());
        }
        if (openAppsAllow != null) {
            // Asked for once control is on: before that it would be one more
            // permission for something the owner has not chosen yet.
            Boolean openApps = Xiaomi.allowed(this, Xiaomi.OPEN_FROM_BACKGROUND);
            boolean ask = control && !Boolean.TRUE.equals(openApps);
            openAppsHelp.setVisibility(ask ? View.VISIBLE : View.GONE);
            openAppsAllow.setVisibility(ask ? View.VISIBLE : View.GONE);
            openAppsState.setVisibility(control ? View.VISIBLE : View.GONE);
            openAppsState.setText(Boolean.TRUE.equals(openApps)
                ? "✓ Скуби может открывать приложения и ссылки"
                : openApps == null ? "Проверьте, что это разрешение у Skoobi включено"
                : "Пока не разрешено: открыть приложение или ссылку Скуби не сможет");
        }
        boolean files = PhoneData.filesAllowed(this);
        filesSwitch.setText(files ? "Настройки доступа к файлам" : "Разрешить доступ к файлам");
        filesState.setText(files ? "✓ Разрешено: Скуби видит файлы и фото телефона"
            : "Доступ к файлам и фото выключен");
        boolean contacts = PhoneData.contactsAllowed(this);
        contactsSwitch.setText(contacts ? "Настройки доступа к контактам"
            : "Разрешить доступ к контактам");
        contactsState.setText(contacts ? "✓ Разрешено: Скуби может искать в контактах"
            : "Чтение контактов выключено");
        String memory = userland.memoryNote();
        boolean memoryInstalled = userland.memoryInstalled();
        boolean memoryOn = userland.memoryOn();
        memoryCard.setVisibility(memory.isEmpty() ? View.GONE : View.VISIBLE);
        memoryHelp.setText("Скуби находит в своей памяти нужное, даже если вы спросили "
            + "другими словами. Поиск идёт на самом устройстве"
            + (memoryInstalled ? " и после паузы занимает до " + userland.memorySeconds()
                + " на сообщение. Если ответы стали слишком медленными, выключите: Скуби "
                + "будет искать по словам." : "."));
        memorySwitch.setVisibility(memoryInstalled ? View.VISIBLE : View.GONE);
        memorySwitch.setText(memoryOn ? "Выключить" : "Включить");
        memoryState.setText(memory.isEmpty() ? "" : (memoryOn ? "✓ " : "")
            + Character.toUpperCase(memory.charAt(0)) + memory.substring(1));
        google.update(done);

        String bot = userland.readState("bot");
        String pending = userland.pendingOwner();
        boolean botLinked = ownerSet || !pending.isEmpty();
        boolean showBotForm = !hasToken || editingBot;
        botForm.setVisibility(showBotForm ? View.VISIBLE : View.GONE);
        botInstructions.setVisibility(showBotForm && !botLinked ? View.VISIBLE : View.GONE);
        botFather.setVisibility(showBotForm ? View.VISIBLE : View.GONE);
        tokenField.setHint(botLinked ? "Новый токен того же бота" : "Токен бота");
        tokenField.setEnabled(!savingBot);
        nameField.setVisibility(botLinked ? View.GONE : View.VISIBLE);
        saveBot.setText(botLinked ? "Сохранить токен" : "Сохранить");
        saveBot.setEnabled(!savingBot);
        cancelBotEdit.setVisibility(hasToken && editingBot ? View.VISIBLE : View.GONE);
        cancelBotEdit.setEnabled(!savingBot);
        changeBot.setText(botLinked ? "Обновить токен" : "Сменить бота");
        changeBot.setVisibility(hasToken && !editingBot ? View.VISIBLE : View.GONE);
        botState.setText(!botError.isEmpty() ? botError
            : hasToken ? "✓ Бот" + (bot.isEmpty() ? "" : " @" + bot) + " сохранён" : "");

        if (!done) {
            boolean canPair = hasToken && !botLinked && !editingBot && !savingBot;
            openBot.setEnabled(canPair);
            copyLink.setEnabled(canPair);
            ownerState.setText(ownerSet ? "✓ Владелец назначен"
                : !pending.isEmpty() ? "✓ Владелец: " + userland.pendingOwnerName()
                    + ". Скуби запомнит вас, когда запустится"
                : !hasToken ? "Сначала сохраните бота"
                : Setup.pairStatus.isEmpty() ? "Ещё не назначен" : Setup.pairStatus);

            Setup.SignInState signIn = Setup.signInState;
            boolean canSignIn = userland.canStartCodexLogin();
            boolean canStart = canSignIn && !signedIn && !signIn.active;
            signInBrowser.setEnabled(canStart);
            signInCode.setEnabled(canStart);
            cancelSignIn.setVisibility(signIn.active && !signedIn ? View.VISIBLE : View.GONE);
            String stage = currentStatus.substring(currentStatus.indexOf('\n') + 1);
            chatgptState.setText(signedIn ? "✓ Вход выполнен"
                : !canSignIn ? "Вход станет доступен после подготовки Codex.\n" + stage
                : signIn.status);
            boolean canOpenSignIn = !signedIn && !signIn.url.isEmpty();
            boolean hasDeviceCode = canOpenSignIn && !signIn.code.isEmpty();
            reopenSignIn.setText(hasDeviceCode ? "Скопировать код и открыть OpenAI"
                : "Открыть страницу входа");
            reopenSignIn.setVisibility(canOpenSignIn ? View.VISIBLE : View.GONE);
            copyDeviceLink.setVisibility(hasDeviceCode ? View.VISIBLE : View.GONE);
            String code = hasDeviceCode ? signIn.code : "";
            if (!code.contentEquals(codeView.getText())) {
                codeView.setText(code);
            }
            codeView.setVisibility(hasDeviceCode ? View.VISIBLE : View.GONE);
            copyDeviceCode.setVisibility(hasDeviceCode ? View.VISIBLE : View.GONE);
            if (canOpenSignIn && Setup.takeBrowserSignIn(signIn)) {
                openSignIn(signIn.url);
            }
        }

        logView.setText(userland.appLogTail(2000) + "\n" + userland.currentLogTail(4000));
    }

    // ---- views -----------------------------------------------------------

    private LinearLayout column() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    private LinearLayout row() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.HORIZONTAL);
        return l;
    }

    LinearLayout card(String title) {
        LinearLayout c = column();
        int pad = dp(12);
        c.setPadding(pad, pad, pad, pad);
        GradientDrawable frame = new GradientDrawable();
        frame.setCornerRadius(dp(10));
        frame.setStroke(dp(1), 0x40808080);
        c.setBackground(frame);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        c.setLayoutParams(lp);
        TextView heading = text(title, 18);
        heading.setTypeface(Typeface.DEFAULT_BOLD);
        heading.setPadding(0, 0, 0, dp(6));
        c.addView(heading);
        return c;
    }

    TextView text(String s, int sp) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        return t;
    }

    /** One point of a card's list, set apart from the one above. */
    TextView point(String s) {
        TextView t = text("• " + s, 14);
        t.setPadding(0, dp(10), 0, 0);
        return t;
    }

    Button button(String label) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setOnClickListener(this);
        return b;
    }

    /** Adds buttons side by side, sharing the width. */
    void addButtons(LinearLayout parent, Button... buttons) {
        LinearLayout r = row();
        for (Button b : buttons) {
            r.addView(b, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        }
        // Full width even inside a horizontal parent, where the default would
        // wrap the content and squeeze the labels onto two lines.
        parent.addView(r, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    }

    private int dp(int value) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value,
            getResources().getDisplayMetrics());
    }
}
