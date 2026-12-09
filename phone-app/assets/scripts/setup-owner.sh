#!/bin/bash
# Makes the Telegram user who paired in the app the owner of this Skoobi, once:
# `skoobi owner init`, then the owner's chat gets the mode an app needs. Codex
# has no sandbox to use inside an Android app, so the owner's chat runs in
# dedicated-host mode (agentConfig.fullAccess), as on the Rokid station; the
# app's own Android sandbox is the boundary. Guests stay off.
#
# Skoobi creates its database on its first start, so the app runs this while
# Skoobi runs and restarts Skoobi after it. `skoobi owner init` is idempotent,
# so a retry after a failed try is safe.
#   setup-owner.sh <numeric telegram user id>
set -euo pipefail
ID="${1:-}"
case "$ID" in
  '' | *[!0-9]*) echo "usage: setup-owner.sh <numeric telegram user id>" >&2; exit 2 ;;
esac
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
[ -s /opt/skoobi/owner-prompt.txt ] || { echo "no /opt/skoobi/owner-prompt.txt" >&2; exit 1; }
DB="$HOME/.skoobi/instances/default/store/messages.db"

skoobi owner init "$ID"

# What Skoobi is told about where it runs: owner-prompt.txt, which the app
# copies in beside this script.
sqlite3 "$DB" <<SQL
.timeout 10000
UPDATE registered_groups
SET agent_config = json_set(
  CASE WHEN json_valid(agent_config) THEN agent_config ELSE '{}' END,
  '\$.fullAccess', json('true'),
  '\$.systemPrompt', trim(CAST(readfile('/opt/skoobi/owner-prompt.txt') AS TEXT), char(10)))
WHERE is_main = 1 AND (jid = 'tg:$ID' OR jid LIKE 'tg:%:$ID');
SELECT 'owner chats with full access: ' || count(*)
FROM registered_groups
WHERE is_main = 1 AND json_extract(agent_config, '\$.fullAccess') = 1
  AND length(json_extract(agent_config, '\$.systemPrompt')) > 100;
SQL
echo "OWNER_DONE"
