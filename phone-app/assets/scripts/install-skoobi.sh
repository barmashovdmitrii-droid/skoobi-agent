#!/bin/bash
# Installs or updates Codex CLI and Skoobi Agent in the app's Ubuntu, as the
# skoobi user:
# - no systemd here: --no-service, the app itself runs Skoobi;
# - no bwrap: Android gives apps no user namespaces, so the installer's
#   requirement checks are skipped. Guests are off in a standard install, and
#   the owner's chat runs without the sandbox; a guest run would fail rather
#   than run unsandboxed.
# The Telegram token and the Codex sign-in come later, from the owner.
#   install-skoobi.sh install [assistant name]   a new Skoobi
#   install-skoobi.sh migrate-node              rebuild an installed Skoobi for Node 26
#   install-skoobi.sh upgrade                    an older Skoobi to this version;
#                                                nothing to do when it is current
# An upgrade builds the new version beside the running one and swaps the two
# folders at the end, so Skoobi keeps answering meanwhile; the app restarts it
# afterwards. The .env, the database and the owner stay as they are.
set -euo pipefail
VERSION=v2.9.0
# SHA-256 of that release's install.sh: what runs here is the file the release
# was published with, not whatever the download returned.
INSTALLER_SHA256=bd627502a362eb6c1229f3b01b9f497accfbd4fa9dc6a4f973ebeb8d6c566a0a
RELEASES=https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download

MODE="${1:-install}"
NAME="${2:-Scooby}"
APP="$HOME/.skoobi/app/skoobi-agent"
CODEX_READY="$HOME/.local/share/skoobi-kit/codex-ready"
log() { printf '\n=== %s [%s]\n' "$1" "$(date '+%H:%M:%S')"; }
# A line the app shows to the owner while this runs.
note() { printf '@@ %s\n' "$1"; }
export PATH="$HOME/.local/bin:$PATH"
. /opt/skoobi/node-runtime.sh

installed_version() {
  [ -f "$APP/package.json" ] || return 0
  node -p "require('$APP/package.json').version" 2>/dev/null || true
}

fetch_installer() {
  log "skoobi installer $VERSION"
  mkdir -p "$HOME/skoobi-install"
  cd "$HOME/skoobi-install"
  rm -f install.sh
  curl -fL --retry 3 --retry-delay 5 -o install.sh "$RELEASES/$VERSION/install.sh"
  echo "$INSTALLER_SHA256  install.sh" | sha256sum -c -
}

# Skoobi's installer refuses to replace an app folder that holds a file git
# ignores, other than what a build makes (node_modules, dist): it takes such a
# file for the owner's own. Python's compiled copies of a script it imported
# (__pycache__) are such files, and only a cache: they go before the installer
# looks. What else it would refuse is named in the log.
clear_python_caches() {
  local dir left
  find "$APP" \( -name node_modules -o -name .git \) -prune -o \
      -type d -name __pycache__ -prune -print0 2>/dev/null |
    while IFS= read -r -d '' dir; do
      rm -rf -- "$dir"
      echo "removed ${dir#"$APP"/}"
    done || true
  left="$(git -C "$APP" ls-files --others --ignored --exclude-standard 2>/dev/null |
    grep -v -E '(^|/)(node_modules|dist|coverage|\.vite)/|\.tsbuildinfo$|(^|/)\.DS_Store$|^\.husky/_/' |
    head -10 || true)"
  if [ -n "$left" ]; then
    echo "files in the app folder that the installer may refuse to replace:"
    printf '%s\n' "$left"
  fi
}

prepare_codex() {
  if [ -f "$CODEX_READY" ] && codex --version; then
    return
  fi
  rm -f "$CODEX_READY"
  log "codex cli"
  note "Ставлю Codex"
  mkdir -p "$HOME/.local/bin"
  npm install --global --prefix "$HOME/.local" @openai/codex
  codex --version
  mkdir -p "$(dirname "$CODEX_READY")"
  touch "$CODEX_READY"
}

install_agent() {
  fetch_installer
  SKOOBI_INSTALLER_SKIP_REQUIREMENTS=1 SKOOBI_ASSISTANT_NAME="$NAME" \
    bash install.sh --yes --no-service --without-voice "$@"
}

verify_agent() (
  cd "$APP" && [ -f dist/service.js ] &&
  node -e '
    if (require("./package.json").dependencies?.["better-sqlite3"]) {
      const Database = require("better-sqlite3");
      const database = new Database(":memory:");
      database.prepare("SELECT 1").get();
      database.close();
    }
  '
)

case "$MODE" in
  install)
    prepare_node_runtime
    # Login can start as soon as Codex is ready, while a fresh agent builds.
    activate_node_runtime
    prepare_codex
    grep -q '.local/bin' "$HOME/.bashrc" 2>/dev/null ||
      echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"

    log "install"
    note "Ставлю Скуби ${VERSION#v}"
    install_agent
    verify_agent
    log "INSTALL_DONE"
    ;;
  migrate-node)
    prepare_node_runtime
    prepare_codex
    have="$(installed_version)"
    want="${VERSION#v}"
    if [ -z "$have" ]; then
      echo "Skoobi is not installed in $APP" >&2
      exit 1
    fi
    install_ref=(--ref "refs/tags/$VERSION")
    if [ "$(printf '%s\n%s\n' "$have" "$want" | sort -V | tail -1)" = "$have" ]; then
      # A successful build may have landed before an interrupted activation.
      if verify_agent 2>/dev/null; then
        activate_node_runtime
        log "NODE_MIGRATION_DONE"
        exit 0
      fi
      if [ "$have" != "$want" ]; then
        # Keep a newer agent, using its exact published commit.
        [[ "$have" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
        commit="$(git -C "$APP" rev-parse --verify 'HEAD^{commit}')"
        install_ref=(--ref "refs/tags/v$have" --expected-commit "$commit")
      fi
    fi
    clear_python_caches
    note "Пересобираю Скуби и его зависимости для Node.js $NODE_VERSION"
    install_agent "${install_ref[@]}"
    verify_agent
    activate_node_runtime
    log "NODE_MIGRATION_DONE"
    ;;
  check-runtime)
    verify_agent
    ;;
  upgrade)
    have="$(installed_version)"
    want="${VERSION#v}"
    if [ -z "$have" ]; then
      echo "Skoobi is not installed in $APP" >&2
      exit 1
    fi
    if [ "$have" = "$want" ] ||
        [ "$(printf '%s\n%s\n' "$have" "$want" | sort -V | tail -1)" = "$have" ]; then
      log "Skoobi $have is current"
      log "UPGRADE_NOT_NEEDED"
      exit 0
    fi
    fetch_installer
    clear_python_caches
    log "upgrade $have -> $want"
    note "Обновляю Скуби с $have до $want, он пока отвечает как обычно"
    SKOOBI_INSTALLER_SKIP_REQUIREMENTS=1 bash install.sh --yes --no-service --without-voice
    now="$(installed_version)"
    [ "$now" = "$want" ] || { echo "after the upgrade Skoobi is $now, not $want" >&2; exit 1; }
    log "UPGRADE_DONE"
    ;;
  *)
    echo "usage: install-skoobi.sh install [assistant name] | migrate-node | check-runtime | upgrade" >&2
    exit 2
    ;;
esac
