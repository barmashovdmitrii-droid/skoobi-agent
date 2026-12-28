# Installation

The managed installation is the recommended path for a persistent personal
instance. It keeps application code and private runtime state in separate
directories and installs a user service.

On **Windows 11 x64**, start with the PowerShell guide. It covers WSL 2,
Ubuntu 24.04, startup at Windows sign-in, diagnostics and removal.
[Windows setup in English](WINDOWS.en.md) · [Установка на русском](WINDOWS.md)

## Requirements

- macOS, Ubuntu/Debian with a systemd user session, or Windows 11 x64 with Ubuntu 24.04 on WSL 2
- Node.js 26 LTS and npm for new installations. Existing installations can also use Node.js 22 LTS.
- Git, curl, `sqlite3`, and ripgrep (`rg`)
- native build tools
- Linux only: Bubblewrap (`bwrap`) and `socat`
- an authenticated local Codex CLI
- a Telegram bot token, unless you only use [the chat on this device](#chat-on-this-device-without-telegram)

## Five-minute managed setup

The interactive work takes about five minutes. The initial npm installation and
build may take longer.

### 1. Install prerequisites

#### macOS

Install Node.js 26 LTS and Homebrew, then run the commands below. [Download Node.js 26.14.0 LTS for macOS](https://nodejs.org/dist/v26.14.0/node-v26.14.0.pkg) · [Homebrew](https://brew.sh/)

```bash
xcode-select -p >/dev/null 2>&1 || xcode-select --install
brew install git sqlite ripgrep ffmpeg python

mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
```

If macOS opens the Command Line Tools installer, wait for it to finish before
continuing.

#### Ubuntu or Debian

These commands target an Ubuntu or Debian installation with a working systemd
user session:

```bash
sudo apt-get update
sudo apt-get install -y \
  ca-certificates curl git sqlite3 ripgrep bubblewrap socat \
  build-essential python3 ffmpeg

(
  set -eu
  NODE_SOURCE_DIR="$(mktemp -d)"
  trap 'rm -rf -- "$NODE_SOURCE_DIR"' EXIT
  chmod 700 "$NODE_SOURCE_DIR"
  curl -fsSL https://deb.nodesource.com/setup_26.x \
    -o "$NODE_SOURCE_DIR/setup.sh"
  sudo -E bash "$NODE_SOURCE_DIR/setup.sh"
  sudo apt-get install -y nodejs
)

mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
```

Verify the runtime before continuing:

```bash
node --version
npm --version
rg --version
sqlite3 --version
```

`node --version` must report version 22 or newer.

A user service normally stops when that user has no login session. For a
personal bot that must remain online after SSH logout and start after reboot,
check the current setting:

```bash
loginctl show-user "$USER" -p Linger
```

If it reports `Linger=no`, review the host policy and enable lingering
explicitly:

```bash
sudo loginctl enable-linger "$USER"
```

The Skoobi installer reports this condition but does not change the host's
lingering policy automatically.

### 2. Install and authenticate Codex CLI

Install Codex under the same user account that will run Skoobi:

```bash
npm install --global --prefix "$HOME/.local" @openai/codex
codex login
codex login status
```

`codex login` opens an official browser sign-in flow. The managed installer
requires a successful `codex login status` for its default provider. New
instances use `gpt-6.2-sol` with `xhigh` reasoning. After linking your owner
chat, use `/engine` in Telegram to see the configured model and reasoning
effort. To override either value, set `SKOOBI_CODEX_MODEL` or
`SKOOBI_CODEX_REASONING_EFFORT` in the instance’s `.env` and restart Skoobi.

### 3. Create the Telegram bot

1. Open [@BotFather](https://t.me/BotFather).
2. Send `/newbot`.
3. Choose the display name and unique bot username.
4. Copy the generated token and store it securely.

The token controls the bot. Never commit it, paste it into an issue, or put it
directly in a shell command.

### Chat on this device, without Telegram

Skoobi has its own chat that needs no messenger account. It keeps its own
history and memory, separate from the Telegram chat, and can run next to
Telegram or instead of it.

To install without a bot token, skip step 3 and start the installer from step 4
with the chat turned on:

```bash
SKOOBI_LOCAL_CHAT_ENABLED=true bash install.sh
```

For an existing installation:

```bash
skoobi chat enable
skoobi restart
```

Then talk to Skoobi in a browser window or in the terminal:

```bash
skoobi chat window             # open the chat window
skoobi chat                    # open the chat
skoobi chat "What is new?"     # one message, one answer
```

The chat listens on `127.0.0.1` only, port 3120 by default
(`skoobi chat enable --port <port>`). A random key in the instance `.env`
protects it: whoever can read that file is treated as the owner, so keep it
private. The terminal client reads the key by itself.

`skoobi chat window` signs the browser in with a link that works once, so later
the address `http://127.0.0.1:3120` opens the chat without the command. The
window shows the history, takes files, stops a question, and lets you see and
correct what Skoobi remembers. Chrome and Edge can install it as an app from the
address bar. Everyone who uses the same browser profile can read the chat.
`skoobi chat disable` turns the chat off and keeps its history.

Other apps on this device can use the same HTTP API. See
[LOCAL_CHAT.md](LOCAL_CHAT.md).

### 4. Verify and run the pinned installer

Download both assets from the tagged release:

```bash
VERSION=v2.11.0
curl -fLO "https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/$VERSION/install.sh"
curl -fLO "https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/$VERSION/install.sh.sha256"
```

Verify the checksum on macOS:

```bash
shasum -a 256 -c install.sh.sha256
```

Or verify it on Ubuntu/Debian:

```bash
sha256sum -c install.sh.sha256
```

Only after verification succeeds, run:

```bash
bash install.sh
```

The release workflow embeds the exact tagged commit into `install.sh`. The
installer aborts if the remote tag no longer resolves to that commit, even when
the downloaded script's checksum is valid.

The installer asks for:

- the assistant name, with `Skoobi` as the default;
- the Telegram bot token, using hidden terminal input.

It also checks the required tools and Codex login before activating the new
release. The Telegram token must have the expected Bot API format and pass a
live `getMe` authentication check before the managed service can start.

For an unattended install, read the token without exposing it in shell history,
export it only for the installer, and use `--yes`:

```bash
read -r -s SKOOBI_TELEGRAM_BOT_TOKEN
printf '\n'
export SKOOBI_TELEGRAM_BOT_TOKEN
SKOOBI_ASSISTANT_NAME=Skoobi bash install.sh --yes
unset SKOOBI_TELEGRAM_BOT_TOKEN
```

The default provider is Codex. Set `SKOOBI_INSTALL_PROVIDER` explicitly to
`codex`, `claude`, or `openai` only when selecting or changing the managed
provider profile.

### 5. Initialize the first owner

The Telegram token identifies the bot, not its human owner. Skoobi therefore
does not trust the first account that happens to message a new bot.

Open a private chat with the bot and send:

```text
/chatid
```

The bot returns a value such as:

```text
Chat ID: tg:123456789
```

Copy the complete `tg:` value and run:

```bash
skoobi owner init tg:123456789
skoobi restart
```

Use the exact private ID returned by `/chatid`. Do not substitute a Telegram
username or a group ID. `skoobi owner init` records one owner allowlist entry
and one main Telegram registration. It refuses to overwrite a different or
ambiguous existing owner.

### 6. Verify end to end

Send:

```text
/ping
```

The bot should report that the assistant is online. This verifies Telegram
connectivity. Next, send a normal message to verify an actual Codex-backed
assistant response.

Run the local checks:

```bash
skoobi doctor
skoobi status
```

A ready installation ends the doctor output with:

```text
overall: ready
```

If it reports `overall: needs attention`, fix the named problem before enabling
optional integrations.

## Installed paths and service

With the default prefix and instance name, the installer creates:

| Purpose                | Path or service                     |
| ---------------------- | ----------------------------------- |
| Application checkout   | `~/.skoobi/app/skoobi-agent/`       |
| Private instance state | `~/.skoobi/instances/default/`      |
| Instance configuration | `~/.skoobi/instances/default/.env`  |
| Logs                   | `~/.skoobi/instances/default/logs/` |
| CLI link               | `~/.local/bin/skoobi`               |
| macOS service          | `com.skoobi.default`                |
| Linux user service     | `skoobi-default.service`            |

The installer creates `~/.local/bin` when needed, but it does not edit
`.zshrc`, `.bashrc`, `.profile`, or any other shell startup file. The current
Quick Start exports the path for the active terminal only. Add it to your
preferred shell profile yourself if you want it to persist.

A normal installer rerun preserves the existing instance `.env`. Use
`--reconfigure` only when you intentionally want the installer to update that
configuration. During reconfiguration, the existing provider, custom
OpenAI-compatible base URL, and pinned Codex executable are preserved unless
`SKOOBI_INSTALL_PROVIDER` explicitly selects a different profile.

## Common operations

Check readiness, service state, and recent logs:

```bash
skoobi doctor
skoobi status
skoobi logs
```

On Linux, `skoobi logs` reads the last 80 entries for the managed user service
from the systemd journal. The equivalent direct command for the default
instance is:

```bash
journalctl --user -u skoobi-default -n 80 --no-pager
```

Restart the default instance:

```bash
skoobi restart
```

For a normal upgrade, download and checksum-verify the new release's
`install.sh` and `install.sh.sha256` assets exactly as described in step 4,
then run:

```bash
bash install.sh
```

The installer preserves the existing instance `.env` unless you explicitly
pass `--reconfigure`. An upgrade from `2.0.0-rc.2` or `2.0.0-rc.3` to `2.0.0`
uses this normal path and does not need `--reconfigure`.

The low-level updater is available for advanced, commit-pinned maintenance:

```bash
skoobi update \
  --ref refs/tags/<version> \
  --expected-commit <40-character-commit-id>
```

Both values are required. The updater never selects a moving default branch
implicitly. It refuses a dirty application checkout or a ref that does not
resolve to the exact supplied commit, builds in a private staging directory,
and does not replace the active release unless the build succeeds.
If `--no-start` is supplied, an existing managed service is stopped before
the release swap and deliberately left stopped.

### Upgrading from 2.1.x to 2.2.0

Use the normal checksum-verified release installer and keep the normal private
instance backup. The update adds durable media intake and bounded operation
tracing without changing the selected speech model. Existing structured memory
and optional accounting records are retained.

Local semantic search requires [explicit model setup](local-memory-search.md).
The [artifact verification pilot](../evals/task-continuity/artifact-acceptance/README.md)
requires separate host contracts and checker tools; an ordinary full-access run
cannot self-certify isolation. These optional setups are not performed silently
by the service or installer.

### Upgrading from 2.0.0 to 2.1.1

Use the normal checksum-verified release installer. Existing instance data
and optional accounting records are preserved. Structured memory adds new
database tables; project cards start accumulating as the assistant uses the
new tools. Existing notes are not automatically rewritten into structured
facts. Keep the normal private instance backup before upgrading.

### Upgrading from 2.0.0-rc.1

A normal verified installer run preserves the existing instance `.env`. The
rc.1 Codex profile therefore keeps owner live mode disabled and does not gain
the new owner-route flags automatically.

For an rc.1 installation that uses the default Codex profile, download and
verify the stable `v2.0.0` `install.sh` and `install.sh.sha256` assets exactly
as shown in step 4 above. Then run the verified installer explicitly:

```bash
bash install.sh --reconfigure
```

When prompted, enter the existing assistant name if you customized it. A
nonempty Telegram token is retained. The installer creates an owner-only
backup of the old `.env`, reapplies the managed sandbox/Codex profile, keeps
guest live mode disabled, and writes the current owner-route flags.

Next, send `/chatid` in the private bot chat and use the exact returned value:

```bash
skoobi owner init tg:123456789
skoobi restart
skoobi doctor
```

Owner initialization is idempotent for an already compatible registration. If
it reports that an existing main registration is not owner-ready, Skoobi leaves
that row and the `.env` unchanged. Do not delete or silently rewrite it; back
up the instance and review that legacy registration explicitly before retrying.

This migration recipe intentionally selects the managed Codex profile. If the
rc.1 installation uses Claude, an OpenAI-compatible endpoint, or custom runtime
settings, do not apply this Codex reconfiguration blindly. Preserve the
configuration, review the `2.0.0` keys in `.env.example`, and enable only the
provider route you intend to use.

Use `--force --yes` only when you explicitly want an owner-only backup of
tracked, untracked, ignored, and symlinked application changes followed by
replacement of the active release. Git submodules and FIFO, socket, or device
files are refused because a normal owner backup cannot safely represent them.

Uninstall service and application files while preserving instance data:

```bash
skoobi uninstall
```

To remove instance data as well:

```bash
skoobi uninstall --purge
```

The purge path requires an exact interactive confirmation phrase. It removes
the selected instance and managed `.env` backups belonging to that instance;
other instances and their backups remain untouched. Back up any conversations,
memory, or databases you want to keep first.

## Existing and legacy managed installations

An installation created by an older public release may retain a different local
application directory name. The installer never guesses or silently selects
one. Preserve a verified legacy checkout explicitly by passing its single
directory basename:

```bash
bash install.sh --migrate-legacy <directory-name>
```

The named directory must be a direct child of the managed app directory, a
clean real Git checkout without ignored files or Git submodules, and use the
canonical public HTTPS origin. Its code is not executed by the installer.

If a verified canonical public installation predates the managed marker, adopt
it once with:

```bash
bash install.sh --adopt-managed
```

Neither migration option accepts an unrelated repository.

## Source installation

Source mode is intended for development. Install and authenticate the same
prerequisites described above, then build:

```bash
git clone https://github.com/barmashovdmitrii-droid/skoobi-agent.git
cd skoobi-agent
npm ci
npm ci --prefix agent/runner
npm run build
```

Create private state outside the checkout:

```bash
APP_DIR="$PWD"
DEV_PREFIX="$HOME/.skoobi-dev"
STATE_ROOT="$DEV_PREFIX/instances/default"
umask 077

install -d -m 700 \
  "$DEV_PREFIX" \
  "$DEV_PREFIX/instances" \
  "$STATE_ROOT" \
  "$STATE_ROOT/groups" \
  "$STATE_ROOT/store" \
  "$STATE_ROOT/logs" \
  "$STATE_ROOT/data"
install -m 600 .env.example "$STATE_ROOT/.env"
```

Edit `$STATE_ROOT/.env` and set `TELEGRAM_BOT_TOKEN`. Keep the Codex defaults
unless you are deliberately configuring another provider. Start the service in
the foreground:

```bash
(cd "$STATE_ROOT" && node "$APP_DIR/dist/service.js")
```

In a second terminal, send `/chatid` to the bot and initialize the owner with
the exact returned value:

```bash
APP_DIR="/absolute/path/to/skoobi-agent"
node "$APP_DIR/bin/skoobi.js" owner init tg:123456789 \
  --prefix "$HOME/.skoobi-dev"
```

Stop and restart the foreground service after owner initialization. Source mode
does not create a persistent user service; use the managed installer for that.

Never place an instance inside a directory containing unrelated credentials or
private project data.

## Troubleshooting

### `skoobi: command not found`

The installer does not edit shell profiles. Enable the CLI in the current
terminal:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Then retry `skoobi doctor`. Add the same export to your chosen shell profile if
you want it in future terminals.

### The installer reports a missing Linux sandbox dependency

Install the required runtime tools:

```bash
sudo apt-get update
sudo apt-get install -y bubblewrap socat ripgrep
```

### Codex is missing or not authenticated

```bash
export PATH="$HOME/.local/bin:$PATH"
codex --version
codex login
codex login status
```

Rerun the installer after authentication.

### The bot does not answer `/chatid` or `/ping`

Check the service and sanitized logs:

```bash
skoobi status
skoobi logs
```

If the token was skipped, rerun the same verified installer explicitly:

```bash
bash install.sh --reconfigure
skoobi restart
```

The token prompt is hidden. If a nonempty but incorrect token is already stored,
replace `TELEGRAM_BOT_TOKEN` in
`~/.skoobi/instances/default/.env`, keep the file private, and run
`skoobi restart`. Do not print the token while troubleshooting.

### Owner initialization says the database is not initialized

The service must start once before the owner can be registered:

```bash
skoobi restart
skoobi status
```

Send `/chatid` again and retry `skoobi owner init` with the exact private
`tg:` value.

### `/ping` works but normal messages fail

Telegram is connected, but the model path is not healthy. Run:

```bash
codex login status
skoobi doctor
skoobi logs
```

Do not enable guest access or optional integrations to work around a failed
owner route.

### Linux user service is unavailable

The managed Linux service requires a functioning systemd user session. On a
different init system, install with `--no-service` and start the service
manually from the instance directory:

```bash
(cd "$HOME/.skoobi/instances/default" && \
  node "$HOME/.skoobi/app/skoobi-agent/dist/service.js")
```

This foreground process must remain running.


## Local voice recognition

On Apple Silicon with macOS 14 or later and on x86-64 or ARM64 Linux with glibc 2.28 or later (including WSL 2), install FFmpeg and Python 3.8 or later. A standard service installation downloads the verified GigaAM models once, about 550 MiB per user. Pass `--with-voice` to require a successful voice setup or `--without-voice` to skip the download.

For an existing installation, run `python3 scripts/install-gigaam.py` in the app directory. The script verifies SHA-256 digests and runs the native recognizer before activation. Run it with `--check` to verify the installed files. The same script supports native 64-bit Windows with Python and FFmpeg. Telegram, WhatsApp and audio from videos use the local helper. Russian speech uses GigaAM v3 E2E-CTC. GigaAM Multilingual handles Kazakh and mixed speech. A configured Whisper installation remains available for other languages.

## Local spoken replies

New installations use the Russian Silero voice Oksana for Telegram voice replies on macOS 12 or later and glibc-based Linux with x86-64 or ARM64 CPUs, including Ubuntu on Windows 11 with WSL 2. Install Python 3 and FFmpeg alongside the other system requirements. During installation Skoobi downloads the 92 MB model, a CPU runtime and Russian pronunciation dictionaries. Once installed, speech synthesis works offline.

To add Oksana to an existing installation, run these commands in its application directory.

```bash
python3 scripts/install-oksana.py
python3 scripts/install-oksana.py --check
```

Set `TTS_PROVIDER=silero` in the instance’s `.env`, run `skoobi restart`, then ask for a voice reply in Telegram. Updates preserve an explicitly selected provider. Use `--without-voice` for a new installation if you want to skip the voice downloads.
