# Install Skoobi on Windows 11 x64

English · [Русский](WINDOWS.md)

Skoobi runs in Ubuntu 24.04 on the Windows Subsystem for Linux (WSL 2). You talk to it in Telegram. When you sign in to Windows, Task Scheduler starts Ubuntu and a systemd user service starts the bot. Your PC needs an internet connection and hardware virtualization enabled.

## 1. Prepare Windows

If this is your first WSL installation, open **PowerShell as administrator** and run this command.

```powershell
wsl --install --no-distribution
```

Restart Windows and apply any pending updates. For the remaining steps, open a regular **64-bit PowerShell** window under the Windows account you will use with Skoobi.

If you already use WSL, run `wsl --version` and `wsl --list --verbose`. The installer creates a distribution named `Skoobi` and needs a version of WSL that supports `--name`. Use `wsl --update` if needed. [Microsoft’s WSL installation guide](https://learn.microsoft.com/windows/wsl/install)

## 2. Download and run the installer

PowerShell downloads the Windows installer from release v2.7.1, verifies its SHA-256 checksum and starts setup. Skoobi runs on Linux Node.js 26 LTS inside Ubuntu. New installations use `gpt-6.2-sol` with `xhigh` reasoning.

**If you don’t have a Telegram bot token yet**, run the block only through `Unblock-File`. Then use the `Prepare` command below in place of the final line.

```powershell
$ErrorActionPreference = 'Stop'
$release = 'https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/v2.7.1'
$dir = Join-Path $env:LOCALAPPDATA 'Skoobi\windows-setup'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$archive = 'skoobi-windows-x64.zip'
$zip = Join-Path $dir $archive
$metadata = Invoke-RestMethod 'https://api.github.com/repos/barmashovdmitrii-droid/skoobi-agent/releases/tags/v2.7.1'
$asset = @($metadata.assets | Where-Object { $_.name -ceq $archive })
if ($asset.Count -ne 1 -or $asset[0].digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'Missing ZIP digest in the GitHub release.' }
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

For a manual download, choose `skoobi-windows-x64.zip` and the accompanying `.sha256` file. After verifying the archive, extract it, open PowerShell in the directory containing `install.ps1` and run the final two lines of the block. [Release v2.7.1](https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/tag/v2.7.1)

**Using an existing Ubuntu installation.** To reuse an Ubuntu 24.04 distribution running under WSL 2, append `-Distribution Ubuntu-24.04` to the installer command. To select a specific Linux account, also pass `-LinuxUser yourname`. Use the registered distribution name and a regular Linux user. Pass the same options on later runs so the installer finds that instance again.

**First run.** By default, the installer creates a separate Ubuntu distribution named `Skoobi`. Choose a Linux username and password when prompted. Once you see the Ubuntu shell prompt, type `exit` so setup can continue. Use the Linux password when `sudo` asks to install packages. Skoobi and its Windows logon task run with standard user privileges.

The installer checks Bubblewrap and systemd, installs missing dependencies and prompts you to sign in to Codex **inside Ubuntu**. Open the displayed sign-in URL in your Windows browser. For a new Telegram bot, send `/newbot` to BotFather. Enter the token at the installer’s hidden prompt. Skoobi checks it with Telegram before starting the service. [BotFather on Telegram](https://t.me/BotFather)

**Prepare now and activate later.** After you sign in to Codex, `Prepare` builds the application and leaves the bot stopped. Once you have a token, return to the same installer directory and run `Activate`.

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Prepare
# Later, from the same directory
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Activate
```

## 3. Link your private Telegram chat and test a reply

Send `/chatid` to your bot **in a private chat**. Then open Ubuntu from PowerShell.

```powershell
wsl -d Skoobi --cd '~'
```

If you selected another distribution or Linux user, use that name with `wsl -d` and that account with `-u`. Run the commands below **inside Ubuntu**, replacing `tg:123456789` with the complete `tg:` identifier from the bot’s reply. If a different owner is already registered, Skoobi stops the registration.

```bash
export PATH="$HOME/.local/bin:$PATH"
skoobi owner init tg:123456789
skoobi restart
skoobi doctor
```

Look for `overall: ready`. In your linked owner chat, `/engine` shows the configured model and reasoning effort. Send `/ping` to check Telegram connectivity, then ask an ordinary question to test a Codex-backed reply. To check automatic startup, restart Windows, sign in to the same account and send both messages again with the Ubuntu terminal closed. The PC must be awake to reply.

## Check status, update or uninstall

Run the status check from PowerShell.

```powershell
Set-Location (Join-Path $env:LOCALAPPDATA 'Skoobi\windows-setup')
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Status
```

The report shows the Windows logon task, the WSL distribution and user, the status of `skoobi-default.service` and the output of `skoobi doctor`. Inside Ubuntu, `skoobi logs` shows the service journal. The logon task keeps WSL running after you close the terminal and also works on battery power. Setup enables `loginctl enable-linger` for the selected Linux user. [Using systemd with WSL](https://learn.microsoft.com/windows/wsl/systemd)

Application code lives in `~/.skoobi/app/skoobi-agent`. Settings, owner registration and chat history live in `~/.skoobi/instances/default`. Before updating, run `systemctl --user stop skoobi-default` in Ubuntu and make a private backup of the instance directory. Follow the Ubuntu update instructions to download and verify the installer for your chosen release. It builds the new version in a separate directory. A normal update preserves the settings and the Windows logon task. [Ubuntu update instructions](INSTALL.md#common-operations)

To uninstall, run this command in PowerShell from the installer directory. It removes the application, the service and the Windows logon task. It preserves Ubuntu and your instance directory.

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\install.ps1 -Mode Uninstall
```

## Troubleshooting

- **`HCS_E_SERVICE_NOT_AVAILABLE` or missing `vmcompute`.** Apply pending Windows updates and restart. Check `Get-Service vmcompute` and verify that hardware virtualization is enabled. Run `wsl -d Skoobi --exec /bin/true` to confirm Ubuntu can actually boot, then rerun setup. [Microsoft’s WSL troubleshooting guide](https://learn.microsoft.com/windows/wsl/troubleshooting)
- **WSL cannot download Ubuntu.** Download the Ubuntu 24.04 amd64 `.wsl` image and `SHA256SUMS` from the same official Ubuntu release. Compare the result of `Get-FileHash -Algorithm SHA256` for the image with the entry for its exact filename. If they match, run `wsl --install --from-file "C:\path\ubuntu.wsl" --name Skoobi --version 2 --no-launch` with the actual image path. Open `wsl -d Skoobi`, create your user and type `exit`. The installer will reuse this distribution. [Ubuntu’s WSL installation guide](https://ubuntu.com/wsl/docs/latest/howto/install-ubuntu-wsl2/)
- **systemd is unavailable.** In the selected Ubuntu distribution, run `cat /proc/1/comm`. If the output differs from `systemd`, set `systemd=true` under `[boot]` in `/etc/wsl.conf`, preserving the other settings. Save your work in that distribution, run `wsl --terminate Skoobi` in PowerShell and rerun setup. [Configure systemd in WSL](https://learn.microsoft.com/windows/wsl/systemd)
- **Codex or Telegram is not ready.** Run `codex login status` in Ubuntu as the Linux user that runs Skoobi. For an instance prepared without a token, run the installer with `-Mode Activate` in PowerShell. After linking the owner chat, run `skoobi doctor` and send the bot an ordinary question.
- **The Bubblewrap check fails.** Check that Ubuntu has the `bubblewrap` package installed and that its user namespace policy allows Bubblewrap to run. The sandbox check must pass before installation can continue.

## Voice messages and the Windows desktop

For voice messages, install `ffmpeg` and `python3-venv` in Ubuntu. For local transcription, install the Linux version of `whisper-cli` and a multilingual Whisper model. Set `WHISPER_BIN` and `WHISPER_MODEL` to their absolute Linux paths in the instance’s `.env` file. For CPU transcription, set `WHISPER_NO_GPU=true`.

For spoken replies using Edge, create a separate Python environment in Ubuntu.

```bash
bash "$HOME/.skoobi/app/skoobi-agent/scripts/setup-edge-tts.sh" \
  --venv "$HOME/.local/share/skoobi-windows/edge-tts"
```

In the instance’s `.env`, set `TTS_PROVIDER=edge` and use the `EDGE_TTS_BIN` and `EDGE_TTS_SCRIPT` values printed by the setup script. To choose a voice, set `voice.edgeVoice` in the instance’s `config/instance.json`, preserving the other keys. One Russian voice is `ru-RU-DmitryNeural`. Edge sends the text to Microsoft’s speech service for synthesis. Run `skoobi restart`, send a short voice message to test transcription, then ask for a spoken reply to test synthesis.

Windows screenshots, mouse clicks and keyboard input were tested in a separate prototype. The public installer uses Skoobi’s standard sandbox.
