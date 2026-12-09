#!/bin/bash
# One-time setup of the app's Ubuntu, run as (fake) root through
# enter.sh --root: DNS, apt under proot, the packages Skoobi needs, and
# the skoobi user. The skoobi user gets the app's own uid, which proot runs
# as, so its files are its own.
#   setup.sh <uid> <gid> <time zone>
set -euo pipefail
uid="$1"
gid="$2"
tz="${3:-UTC}"
export DEBIAN_FRONTEND=noninteractive
log() { printf '\n=== %s [%s]\n' "$1" "$(date '+%H:%M:%S')"; }

log "base config"
rm -f /etc/resolv.conf
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' > /etc/resolv.conf
printf '127.0.0.1 localhost\n::1 localhost ip6-localhost\n' > /etc/hosts
# apt drops to the _apt user to download; proot cannot switch users.
echo 'APT::Sandbox::User "root";' > /etc/apt/apt.conf.d/01-proot

log "apt packages"
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git sqlite3 ripgrep socat build-essential python3 \
  xz-utils gnupg procps less tzdata adb

log "time zone $tz"
# The phone's own time zone, as Android reports it to the app.
if [ -f "/usr/share/zoneinfo/$tz" ]; then
  ln -sf "/usr/share/zoneinfo/$tz" /etc/localtime
  echo "$tz" > /etc/timezone
fi

log "user skoobi ($uid:$gid)"
grep -q '^skoobi:' /etc/group || echo "skoobi:x:$gid:" >> /etc/group
grep -q '^skoobi:' /etc/passwd ||
  echo "skoobi:x:$uid:$gid:Skoobi:/home/skoobi:/bin/bash" >> /etc/passwd
mkdir -p /home/skoobi

log "SETUP_DONE"
