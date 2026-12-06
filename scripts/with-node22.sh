#!/usr/bin/env bash
set -euo pipefail

# Keep the historical script name for maintenance jobs. Respect the LTS
# selected by the caller so npm, builds and child processes use the same Node.
case "$(node --version 2>/dev/null)" in
  v22.*|v26.*) exec "$@" ;;
esac

for node_dir in /opt/homebrew/opt/node@26/bin /usr/local/opt/node@26/bin /opt/homebrew/opt/node@22/bin /usr/local/opt/node@22/bin; do
  if [[ -x "$node_dir/node" ]]; then
    export PATH="$node_dir:$PATH"
    exec "$@"
  fi
done

if command -v node >/dev/null 2>&1; then
  node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
  if [[ "$node_major" =~ ^[0-9]+$ ]] && ((node_major >= 22)); then
    exec "$@"
  fi
fi

echo "with-node22: Node.js 22 or newer was not found in Homebrew LTS locations or PATH" >&2
exit 127
