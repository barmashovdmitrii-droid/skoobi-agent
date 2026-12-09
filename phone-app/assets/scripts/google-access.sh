#!/bin/bash
# The owner's choice in the app's card "Google": may Skoobi, in the owner's
# chat, work with everything the Google account reaches ("on"), or only with
# the tables the owner listed in the card ("off")? "on" is what Skoobi calls
# standing access (agentConfig.googleStandingAccess): every direct message of
# the owner gets the whole Google toolset; a message that carries somebody
# else's text gets it read-only. "off" leaves Skoobi's rule of a grant per
# message, read from the owner's wording and the list.
#
# Skoobi loads its chats when it starts, so the app restarts it afterwards.
#   google-access.sh on|off
set -euo pipefail
case "${1:-}" in
  on | off) ;;
  *) echo "usage: google-access.sh on|off" >&2; exit 2 ;;
esac
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
DB="$HOME/.skoobi/instances/default/store/messages.db"
[ -f "$DB" ] || { echo "no $DB: Skoobi has not started yet" >&2; exit 1; }

if [ "$1" = on ]; then
  sqlite3 "$DB" <<SQL
.timeout 10000
UPDATE registered_groups
SET agent_config = json_set(
  CASE WHEN json_valid(agent_config) THEN agent_config ELSE '{}' END,
  '\$.googleStandingAccess', json('true'))
WHERE is_main = 1;
SQL
else
  sqlite3 "$DB" <<SQL
.timeout 10000
UPDATE registered_groups
SET agent_config = json_remove(agent_config, '\$.googleStandingAccess')
WHERE is_main = 1 AND json_valid(agent_config);
SQL
fi
main="$(sqlite3 "$DB" "SELECT count(*) FROM registered_groups WHERE is_main = 1;")"
with="$(sqlite3 "$DB" "SELECT count(*) FROM registered_groups WHERE is_main = 1 AND json_extract(agent_config, '\$.googleStandingAccess') = 1;")"
echo "owner chats: $main, with the whole of Google: $with"
[ "$main" -gt 0 ] || { echo "no owner chat yet" >&2; exit 1; }
if [ "$1" = on ]; then [ "$with" = "$main" ]; else [ "$with" = 0 ]; fi
echo "GOOGLE_ACCESS_DONE"
