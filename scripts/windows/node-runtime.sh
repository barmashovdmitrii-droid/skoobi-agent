#!/usr/bin/env bash
# Sourced by the WSL bootstrap after its operating-system and user checks.

fetch_https_file() {
  curl --proto '=https' --proto-redir '=https' --fail --silent --show-error --location --retry 3 --output "$2" "$1"
}

wsl_node_pin() {
  # A source checkout can install its last published release. The older
  # SQLite driver in the 2.6 series requires its original Node distribution.
  case "$1" in
    v2.6.*) printf '%s %s\n' 22.23.5 cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8 ;;
    *)      printf '%s %s\n' 26.14.0 9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1 ;;
  esac
}

prepare_wsl_node() {
  local tag="$1" cache="$2" stage="$3" link tool
  local node_version node_sha
  read -r node_version node_sha < <(wsl_node_pin "$tag")
  local node_name="node-v$node_version-linux-x64"
  local node_home="$cache/$node_name"

  # Resolve Node inside Ubuntu. Keep the selected bin directory first when the
  # Linux installer records the absolute executable in the systemd unit.
  if [[ ! -d "$node_home" ]] && command -v npm >/dev/null &&
      node -e 'process.exit(process.versions.node.split(".")[0] === process.argv[1] && process.release.lts ? 0 : 1)' "${node_version%%.*}" 2>/dev/null; then
    return 0
  fi
  if [[ ! -d "$node_home" ]]; then
    fetch_https_file "https://nodejs.org/dist/v$node_version/$node_name.tar.xz" "$stage/node.tar.xz"
    (cd "$stage" && printf '%s  node.tar.xz\n' "$node_sha" | sha256sum --check --status)
    tar -xJf "$stage/node.tar.xz" -C "$stage"
    mv -T -- "$stage/$node_name" "$node_home" || [[ -d "$node_home" ]]
  fi
  if [[ ! -x "$node_home/bin/npm" || "$("$node_home/bin/node" --version)" != "v$node_version" ]]; then
    printf 'Skoobi: cached Linux Node %s is incomplete.\n' "$node_version" >&2
    return 1
  fi
  export PATH="$node_home/bin:$PATH"
  for tool in node npm npx; do
    link="$HOME/.local/bin/$tool"
    # Only replace links created by the previous Skoobi Windows installer.
    if [[ "$node_version" != 22.23.5 && -L "$link" && "$(readlink -- "$link")" == "$cache/node-v22.23.5-linux-x64/bin/$tool" ]]; then
      ln -s -- "$node_home/bin/$tool" "$stage/link-$tool"
      mv -Tf -- "$stage/link-$tool" "$link"
    elif [[ ! -e "$link" && ! -L "$link" ]]; then
      ln -s -- "$node_home/bin/$tool" "$link" || [[ -e "$link" || -L "$link" ]]
    fi
  done
}
