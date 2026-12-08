#!/usr/bin/env bash
set -euo pipefail
umask 077
# Use Linux tools even when WSL inherits a Windows Node/Codex installation.
export PATH="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
die() { printf 'Skoobi: %s\n' "$*" >&2; exit 1; }

mode="${1:-}"
case "$mode" in Install|Activate|Prepare|Status|Uninstall) ;; *) die 'Unknown setup mode.' ;; esac
[[ "$(id -u)" != 0 ]] || die 'Run as a regular Ubuntu user.'
. /etc/os-release
[[ "$ID/$VERSION_ID/$(uname -m)" == ubuntu/24.04/x86_64 ]] || die 'Expected Ubuntu 24.04 x86_64.'
[[ "$(cat /proc/1/comm)" == systemd ]] || die 'Enable systemd in /etc/wsl.conf, then terminate and reopen this distribution.'
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
cache="$HOME/.local/share/skoobi-windows"
cli="$HOME/.local/bin/skoobi"
app="$HOME/.skoobi/app/skoobi-agent"
unit=skoobi-default.service
script_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
source "$script_dir/node-runtime.sh"
installed=""
if [[ -f "$app/package.json" ]]; then
  installed="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$app/package.json")"
  read -r installed_node _ < <(wsl_node_pin "v$installed")
  installed_bin="$cache/node-v$installed_node-linux-x64/bin"
  if [[ -x "$installed_bin/node" ]]; then export PATH="$installed_bin:$PATH"; fi
fi
if [[ "$mode" == Status || "$mode" == Uninstall ]] && [[ -x "$cli" && ! "$cli" -ef "$app/bin/skoobi.js" ]]; then
  die 'The CLI does not point to this managed application. Review the path before continuing.'
fi
if [[ "$mode" == Status ]]; then
  [[ -x "$cli" ]] || die 'Application is not installed for this user.'
  status=0
  "$cli" status || status=1
  "$cli" doctor || status=1
  exit "$status"
fi
if [[ "$mode" == Uninstall ]]; then
  if [[ -x "$cli" ]]; then "$cli" uninstall
  elif [[ -e "$app" || -e "$HOME/.config/systemd/user/$unit" ]]; then
    die 'CLI is missing from an incomplete installation. Review the installation before removing its logon task.'
  fi
  exit 0
fi

read -r tag digest extra < "$script_dir/release.txt"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ && "$digest" =~ ^[a-f0-9]{64}$ && -z "$extra" ]] ||
  die 'Invalid Windows package release pin.'
if [[ -f "$script_dir/../install.sh" && -f "$script_dir/../../package.json" ]]; then
  source_version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$script_dir/../../package.json")"
  [[ "$tag" == "v$source_version" ]] ||
    die "Use the Windows ZIP for this source version at https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/tag/v$source_version"
fi
instance="$HOME/.skoobi/instances/default"
if [[ "$mode" == Activate && ! -f "$instance/.env" ]]; then die 'Prepare or install the instance first.'; fi
if [[ -n "$installed" ]]; then
  release_version="${tag#v}"
  # In Debian ordering a prerelease sorts before its final version with '~'.
  if dpkg --compare-versions "${installed/-/~}" gt "${release_version/-/~}"; then
    die "The installed version $installed is newer than $tag. Use its matching installer."
  fi
fi

packages=(ca-certificates curl git sqlite3 ripgrep bubblewrap socat build-essential python3 ffmpeg xz-utils dbus-user-session)
missing=()
for package in "${packages[@]}"; do
  if [[ "$(dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null || true)" != installed ]]; then
    missing+=("$package")
  fi
done
if (( ${#missing[@]} )); then
  sudo apt-get update
  sudo apt-get install -y "${missing[@]}"
fi
mkdir -p -- "$cache" "$HOME/.local/bin"
stage="$(mktemp -d "$cache/setup.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT

base="https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/$tag"
fetch_https_file "$base/install.sh" "$stage/install.sh"
fetch_https_file "$base/install.sh.sha256" "$stage/install.sh.sha256"
[[ "$(cat "$stage/install.sh.sha256")" == "$digest  install.sh" ]] || {
  printf 'Skoobi: published checksum does not match this Windows package.\n' >&2
  exit 65
}
(cd "$stage" && sha256sum --check install.sh.sha256) || {
  printf 'Skoobi: Linux installer checksum mismatch.\n' >&2
  exit 65
}

bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid --unshare-net --die-with-parent /bin/true ||
  die 'Bubblewrap cannot start an isolated process. Check Ubuntu user-namespace/AppArmor policy before continuing.'
if [[ "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || true)" != yes ]]; then
  sudo loginctl enable-linger "$(id -un)"
fi
for ((i=0; i<15; i++)); do
  if systemctl --user show-environment >/dev/null 2>&1; then break; fi
  sleep 1
done
systemctl --user show-environment >/dev/null || die 'The systemd user manager is unavailable.'

if [[ "$mode" == Prepare ]] && { systemctl --user is-active --quiet "$unit" || systemctl --user is-enabled --quiet "$unit"; }; then
  die 'This instance is already active or enabled. Prepare is for a stopped, unconfigured installation.'
fi

prepare_wsl_node "$tag" "$cache" "$stage"
node --version
if ! command -v codex >/dev/null; then
  npm install --global --prefix "$HOME/.local" @openai/codex@0.174.0
fi
if ! codex login status >/dev/null 2>&1; then
  printf 'Sign in to Codex for this Ubuntu user. Open the displayed URL in your Windows browser.\n'
  codex login
  codex login status
fi

case "$mode" in
  Install) bash "$stage/install.sh" ;;
  Prepare) bash "$stage/install.sh" --yes --no-start ;;
  Activate) bash "$stage/install.sh" --reconfigure ;;
esac
