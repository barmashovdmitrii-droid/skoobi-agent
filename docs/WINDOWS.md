# Установка Скуби на Windows 11 x64

[English](WINDOWS.en.md) · Русский

Скуби работает в Ubuntu 24.04 под WSL 2. Вы общаетесь с ним в Telegram. После входа в Windows Планировщик запускает Ubuntu, а пользовательская служба systemd поднимает бота. Ноутбуку нужны интернет и включённая виртуализация.

## 1. Подготовьте Windows

Если устанавливаете WSL впервые, выполните команду в **PowerShell от имени администратора**.

```powershell
wsl --install --no-distribution
```

Перезагрузите Windows с применением ожидающих обновлений. Все следующие шаги выполняйте в обычном **64-разрядном PowerShell** под своей учётной записью. Если WSL уже используется, проверьте `wsl --version` и `wsl --list --verbose`. Для отдельного дистрибутива с именем `Skoobi` нужен современный WSL с поддержкой `--name`. Обновить WSL можно командой `wsl --update`. [Инструкция Microsoft](https://learn.microsoft.com/windows/wsl/install)

## 2. Скачайте и запустите установщик

PowerShell скачает установщик из релиза v2.7.1, проверит SHA-256 архива и запустит установку. Скуби работает на Node.js 26 LTS внутри Ubuntu. Новая установка использует модель `gpt-6.2-sol` с уровнем рассуждения `xhigh`.

```powershell
$ErrorActionPreference = 'Stop'
$release = 'https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/v2.7.1'
$dir = Join-Path $env:LOCALAPPDATA 'Skoobi\windows-setup'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$archive = 'skoobi-windows-x64.zip'
$zip = Join-Path $dir $archive
$metadata = Invoke-RestMethod 'https://api.github.com/repos/barmashovdmitrii-droid/skoobi-agent/releases/tags/v2.7.1'
$asset = @($metadata.assets | Where-Object { $_.name -ceq $archive })
if ($asset.Count -ne 1 -or $asset[0].digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'В данных релиза GitHub нет SHA-256 архива.' }
$expected = $asset[0].digest.Substring(7)
Invoke-WebRequest -UseBasicParsing -Uri "$release/$archive" -OutFile $zip
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) {
    throw 'Windows installer SHA-256 mismatch'
}
Expand-Archive -LiteralPath $zip -DestinationPath $dir -Force
Set-Location -LiteralPath $dir
Unblock-File -LiteralPath .\install.ps1
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1
```

При ручной загрузке выберите `skoobi-windows-x64.zip` и соседний файл `.sha256`. После проверки архива распакуйте его, откройте PowerShell в папке с `install.ps1` и выполните две последние команды из блока. [Релиз v2.7.1](https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/tag/v2.7.1)

При первом запуске создаётся отдельная Ubuntu с именем `Skoobi`. Выберите обычное имя пользователя Linux и пароль. Когда увидите приглашение Ubuntu, введите `exit`, чтобы установщик продолжил. Пароль Linux понадобится для установки пакетов через `sudo`. Скуби и задача входа работают с обычными правами.

Установщик проверяет Bubblewrap и systemd, устанавливает недостающие зависимости и предлагает войти в Codex **внутри Ubuntu**. Откройте показанную ссылку в браузере Windows. Создайте бота командой `/newbot` в BotFather и введите токен в скрытое поле установщика. Перед запуском Скуби проверит токен через Telegram. [BotFather](https://t.me/BotFather)

Если хотите использовать уже подготовленную Ubuntu 24.04 под WSL 2, добавьте к команде запуска `-Distribution Ubuntu-24.04`; для выбора существующей обычной учётной записи добавьте `-LinuxUser имя`. Используйте эти же параметры при дальнейших запусках. Повторный запуск обнаруживает зарегистрированный дистрибутив.

**Если токена пока нет**, вместо последней команды в блоке выше выполните первую команду ниже. Она соберёт приложение после входа в Codex и оставит бота остановленным. Когда получите токен, вернитесь в этот же каталог для активации.

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Prepare
# Позже, из того же каталога
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Activate
```

## 3. Привяжите личный чат и проверьте ответ

Отправьте боту `/chatid` **в личном чате**. Чтобы привязать этот чат, сначала откройте Ubuntu из PowerShell.

```powershell
wsl -d Skoobi --cd '~'
```

В Ubuntu выполните команды ниже. Замените пример на полный идентификатор из ответа бота. При конфликте с уже привязанным владельцем команда остановится.

```bash
export PATH="$HOME/.local/bin:$PATH"
skoobi owner init tg:123456789
skoobi restart
skoobi doctor
```

Ожидаемый результат — `overall: ready`. В привязанном чате команда `/engine` показывает модель и уровень рассуждения. Отправьте `/ping`, затем обычный вопрос. Первый ответ проверяет связь с Telegram, второй — также вход в Codex. Перезагрузите Windows, войдите под той же учётной записью и повторите обе проверки без открытого окна Ubuntu. Пока ноутбук спит, бот не отвечает.

## Состояние, обновление и удаление

Состояние установки можно посмотреть в PowerShell.

```powershell
Set-Location (Join-Path $env:LOCALAPPDATA 'Skoobi\windows-setup')
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Status
```

Вы увидите состояние задачи Планировщика, дистрибутив и пользователя WSL, состояние `skoobi-default.service` и результат `skoobi doctor`. В Ubuntu команда `skoobi logs` показывает журнал службы. Задача входа удерживает WSL открытым после закрытия терминала и действует также при питании от батареи. Установка включает `loginctl enable-linger` только для выбранного Linux-пользователя. [systemd в WSL](https://learn.microsoft.com/windows/wsl/systemd)

Код находится в `~/.skoobi/app/skoobi-agent`, настройки, привязка владельца и история — в `~/.skoobi/instances/default`. Перед обновлением остановите службу командой `systemctl --user stop skoobi-default` и сохраните приватную копию каталога экземпляра. Для обновления используйте проверенный установщик нужного релиза по [инструкции для Ubuntu](INSTALL.md#common-operations). Он сначала собирает версию отдельно. При обычном обновлении сохраняются настройки и задача входа в Windows.

Режим `Uninstall` удаляет приложение, службу и задачу входа. Ubuntu и каталог экземпляра сохраняются.

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Uninstall
```

## Если установка остановилась

- **`HCS_E_SERVICE_NOT_AVAILABLE` или отсутствует `vmcompute`.** Примените ожидающие обновления Windows и перезагрузитесь. Проверьте `Get-Service vmcompute`, виртуализацию и реальный запуск `wsl -d Skoobi --exec /bin/true`. Затем повторите установку. [Диагностика WSL](https://learn.microsoft.com/windows/wsl/troubleshooting)
- **Ubuntu не скачивается через WSL.** Возьмите образ Ubuntu 24.04 amd64 `.wsl` и его `SHA256SUMS` из одного официального выпуска Ubuntu. Сравните `Get-FileHash -Algorithm SHA256` с записью для точного имени файла. После совпадения выполните `wsl --install --from-file "C:\path\ubuntu.wsl" --name Skoobi --version 2 --no-launch`, откройте `wsl -d Skoobi`, создайте пользователя и введите `exit`. Установщик переиспользует этот дистрибутив. [Образы и установка Ubuntu для WSL](https://ubuntu.com/wsl/docs/latest/howto/install-ubuntu-wsl2/)
- **Ошибка systemd.** В выбранной Ubuntu проверьте `cat /proc/1/comm`. Если вывод отличается от `systemd`, сохраните существующие параметры `/etc/wsl.conf` и задайте `systemd=true` в секции `[boot]`. Закройте работу в этой Ubuntu и выполните из PowerShell `wsl --terminate Skoobi`. Повторите установку. [Настройка systemd](https://learn.microsoft.com/windows/wsl/systemd)
- **Codex или Telegram не готовы.** Проверьте `codex login status` в Ubuntu под пользователем службы. Для экземпляра, подготовленного без токена, используйте `-Mode Activate`. После привязки владельца проверьте `skoobi doctor` и ответ на обычный вопрос.
- **Проверка Bubblewrap завершилась ошибкой.** Проверьте установку пакета `bubblewrap` и политику пространств имён пользователя в Ubuntu. До успешной проверки установка останавливается.

## Голос и рабочий стол

Для голосовых установите в Ubuntu `ffmpeg` и `python3-venv`. Для локального распознавания нужны Linux-версия `whisper-cli` и многоязычная модель. Укажите их абсолютные Linux-пути в `WHISPER_BIN` и `WHISPER_MODEL` в файле `.env` экземпляра. Для CPU установите `WHISPER_NO_GPU=true`.

Для озвучивания через Edge создайте отдельное окружение в Ubuntu.

```bash
bash "$HOME/.skoobi/app/skoobi-agent/scripts/setup-edge-tts.sh" \
  --venv "$HOME/.local/share/skoobi-windows/edge-tts"
```

В `.env` экземпляра установите `TTS_PROVIDER=edge` и пропишите напечатанные скриптом `EDGE_TTS_BIN` и `EDGE_TTS_SCRIPT`. Для выбора голоса задайте `voice.edgeVoice` в `config/instance.json` экземпляра, сохранив остальные ключи. Например, `ru-RU-DmitryNeural`. Текст для синтеза передаётся службе Microsoft. После `skoobi restart` отправьте короткое голосовое и отдельно попросите голосовой ответ.

Снимки экрана, клики и ввод с клавиатуры на рабочем столе Windows проверялись в отдельном прототипе. Публичный установщик сохраняет стандартную изоляцию Скуби.
