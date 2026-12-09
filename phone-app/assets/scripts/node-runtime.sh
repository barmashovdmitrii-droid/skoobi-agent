#!/bin/bash
# Sourced by the phone installer inside its Ubuntu arm64 environment.

NODE_VERSION=26.14.0
NODE_ARCHIVE="node-v$NODE_VERSION-linux-arm64"
# SHA-256 from Node.js's v26.14.0 SHASUMS256.txt, for the Linux arm64 tarball.
NODE_SHA256=99064162db575e6a4cf77a6c34ea278b41d535808078766ec6ebd833915e872b
NODE_BASE=/opt/skoobi
NODE_HOME="$NODE_BASE/$NODE_ARCHIVE"

check_node_runtime() {
  local node_home="$1"
  [ "$("$node_home/bin/node" --version)" = "v$NODE_VERSION" ] &&
    PATH="$node_home/bin:$PATH" "$node_home/bin/npm" --version
}

prepare_node_runtime() {
  if [ ! -d "$NODE_HOME" ]; then
    note "Скачиваю Node.js $NODE_VERSION для телефона"
    (
      stage="$(mktemp -d "$NODE_BASE/.node-stage.XXXXXXXX")"
      trap 'rm -rf -- "$stage"' EXIT
      curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 \
        --output "$stage/node.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_ARCHIVE.tar.xz"
      printf '%s  %s\n' "$NODE_SHA256" "$stage/node.tar.xz" | sha256sum --check --status
      tar -xJf "$stage/node.tar.xz" -C "$stage"
      check_node_runtime "$stage/$NODE_ARCHIVE"
      printf '%s\n' "$NODE_VERSION" > "$stage/$NODE_ARCHIVE/.skoobi-version"
      mv -T -- "$stage/$NODE_ARCHIVE" "$NODE_HOME"
    )
  fi
  check_node_runtime "$NODE_HOME"
  export PATH="$NODE_HOME/bin:$PATH"
}

activate_node_runtime() (
  # The service selects this link, so Node 22 remains untouched until the
  # replacement Node and the agent installed with it have been checked.
  stage="$(mktemp -d "$NODE_BASE/.node-link.XXXXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  ln -s "$NODE_ARCHIVE" "$stage/node"
  mv -Tf -- "$stage/node" "$NODE_BASE/node"
)
