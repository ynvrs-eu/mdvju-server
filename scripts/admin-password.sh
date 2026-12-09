#!/usr/bin/env bash
# Sets a new password for the admin web UI (/admin, on when ADMIN_UI=on),
# or the first one, and signs out every admin session. For a forgotten
# password, or to set it without typing it into a browser first.
#
#   scripts/admin-password.sh
#
# It asks for the password twice, without echo; it never goes on a
# command line. Run it on the server's host: it writes secrets/admin.json
# from a one-off container of the server image (or $SECRETS_DIR on the
# host), and a running server picks it up on the next request.
# See scripts/devices-lib.sh.
set -euo pipefail
. "$(dirname "$0")/devices-lib.sh"

case "${1:-}" in
  -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac

read -rsp "New admin password (at least 12 characters): " pw; echo
read -rsp "Again: " again; echo
if [ "$pw" != "$again" ]; then
  echo "The two passwords differ; nothing changed." >&2
  exit 1
fi
printf '%s\n' "$pw" | devices_cli admin-password
