# Скуби для Android

Клиент для ARM64 сохраняет настройки сервера модели и заметки на телефоне. Русскую диктовку обрабатывает GigaAM v3 E2E-CTC локально. Для ответа на набранный или продиктованный вопрос нужен доступ к выбранному серверу модели.

1. Откройте подписанный APK на телефоне. Если Android попросит, разрешите установку из приложения, через которое открыли файл. Для обновления установите APK поверх предыдущей версии Rust-клиента (`org.skoobi.app`). [Скачать Rust-клиент 2.8.0 · 41,2 МБ](https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/v2.8.0/Skoobi-Android-arm64.apk)
2. Настройте подключение к модели. В чате нажмите **Продиктовать новый вопрос**. При первом запуске выберите **Скачать**. Модель занимает около 215 МиБ, приложение проверяет её SHA-256. Затем Android запросит доступ к микрофону.
3. Произнесите вопрос и нажмите **Готово**. Проверьте текст и нажмите **Задать вопрос**. Диктовка работает без интернета после загрузки модели. Для другой речи доступна кнопка **Другой язык** с системным распознаванием.

Для GigaAM нужен Android 7 или новее. На Android 6 клиент использует системную диктовку, если она установлена.

## Skoobi Phone для Telegram

Skoobi Phone (`com.skoobi.phone`) запускает Telegram-бота на телефоне с Android 8 или новее и процессором ARM64. Установите 0.7.12 поверх 0.7.11 и откройте приложение с подключением к интернету. После загрузки моделей GigaAM и голос Оксаны работают прямо на телефоне. [Скачать Skoobi Phone 0.7.12](https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/v2.9.0/skoobi-phone-0.7.12-release.apk)

## Сборка

Сборка использует Rust с целью `aarch64-linux-android`, JDK, платформу Android SDK 37, Build Tools 37.0.0 и Android NDK. Укажите пути в `JAVA_HOME`, `ANDROID_HOME` и `ANDROID_NDK_HOME`. Сборочный скрипт проверяет контрольные суммы ONNX Runtime и компонентов модели.

```sh
rustup target add aarch64-linux-android
cargo test --locked --manifest-path mobile/Cargo.toml
python3 mobile/android/build-apk.py Skoobi-Android-arm64.apk \
  --keystore /path/to/release.p12 --alias release \
  --password-file /path/to/private-password-file
```

Android принимает обновления с тем же сертификатом подписи. Путь к ключу и закрытый файл пароля указывает владелец сборки.
