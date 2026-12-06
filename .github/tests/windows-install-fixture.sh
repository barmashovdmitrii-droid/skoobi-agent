#!/bin/bash
set -euo pipefail
[[ "$WSL_DISTRO_NAME" == Skoobi-CI && "$(id -u)" == 0 ]]
account=skoobici
home_dir="/home/$account"
instance="$home_dir/.skoobi/instances/default"
case "$1" in
  init)
    useradd --create-home --shell /bin/bash "$account"
    printf '%s ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/loginctl\n' "$account" > /etc/sudoers.d/skoobi-ci
    chmod 440 /etc/sudoers.d/skoobi-ci
    runuser -u "$account" -- mkdir -p "$home_dir/.local/bin"
    # The verified upstream installer requires a login for --no-start.
    # Simulate only that query; a prompt or any model invocation must fail.
    cat > "$home_dir/.local/bin/codex" <<'STUB'
#!/bin/sh
[ "$#" -eq 2 ] && [ "$1" = login ] && [ "$2" = status ]
STUB
    chmod 755 "$home_dir/.local/bin/codex"
    ;;
  prepared)
    test -f "$home_dir/.skoobi/app/skoobi-agent/dist/service.js"
    test -x "$home_dir/.local/bin/skoobi"
    grep -Fxq 'SKOOBI_CODEX_MODEL=gpt-6.2-sol' "$instance/.env"
    grep -Fxq 'SKOOBI_CODEX_REASONING_EFFORT=xhigh' "$instance/.env"
    test -f "$home_dir/.config/systemd/user/skoobi-default.service"
    touch "$instance/windows-install-test"
    ;;
  removed)
    test ! -e "$home_dir/.skoobi/app/skoobi-agent"
    test ! -e "$home_dir/.local/bin/skoobi"
    test ! -e "$home_dir/.config/systemd/user/skoobi-default.service"
    test -f "$instance/.env" && test -f "$instance/windows-install-test"
    ;;
  *) exit 2 ;;
esac
