#!/usr/bin/env bash
# restore.sh <backup folder> <new database URL>   Puts a backup into an EMPTY database, then proves it is identical.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
B="${1:?backup folder}"; DB="${2:?new database URL}"
(cd "$B" && sha256sum -c --quiet SHA256SUMS) || die "The backup files are damaged."
[ "$(pg psql "$DB" -X -qAt -c "select to_regclass('public.records') is null")" = t ] || die "That database already has ZIPPY data. Nothing was changed."
pg psql "$DB" -X -q -v ON_ERROR_STOP=1 < "$HERE/prepare.sql"
pg pg_restore --no-owner --no-privileges --exit-on-error -f - < "$B/zippy.dump" | grep -vE '^(CREATE SCHEMA public;|SET transaction_timeout)' > "$B/.restore.sql"
# Logins first (people point to them), then everything else. One transaction: all of it or none of it.
{ echo 'begin;'; grep -vE '^SET transaction_timeout' "$B/logins.sql"; cat "$B/.restore.sql"; echo 'commit;'; } | pg psql "$DB" -X -q -v ON_ERROR_STOP=1 >/dev/null
rm -f "$B/.restore.sql"
bash "$HERE/compare.sh" "$B" "$DB"
