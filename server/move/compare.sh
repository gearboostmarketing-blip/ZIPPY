#!/usr/bin/env bash
# compare.sh <backup folder> <database URL>   Every line, total, safe count, login and photo must match.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
B="${1:?backup folder}"; DB="${2:?database URL}"
NEW="$(mktemp)"; trap 'rm -f "$NEW"' EXIT
fingerprint "$DB" > "$NEW"
if ! diff "$B/fingerprint.txt" "$NEW"; then die "NOT identical. Lines with < are the original, lines with > are the copy. Do not switch."; fi
pg psql "$DB" -X -qAt -c "select distinct data->>'photoPath' from public.records where coalesce(data->>'photoPath','')<>''" | while IFS= read -r p; do
  [ -s "$B/photos/$p" ] || die "Photo missing: $p"; done
echo "IDENTICAL. $(grep '^rows|records|' "$NEW" | cut -d'|' -f3) records, $(grep -c '^money|' "$NEW") monthly totals, $(grep -c '^safe count|' "$NEW") safe counts and every photo match."
