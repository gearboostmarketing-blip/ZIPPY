#!/usr/bin/env bash
# Makes a full copy of ZIPPY from Supabase. Only reads; it never changes the live data.
set -euo pipefail; umask 077
source "$(dirname "$0")/lib.sh"
# ZIPPY's own Supabase project. The address isn't secret; the password and key are asked for and never saved.
ZIPPY_URL="${ZIPPY_URL:-https://fkulyscyluzjqgcumyrn.supabase.co}"; ZIPPY_URL="${ZIPPY_URL%/}"
DB_AT="${ZIPPY_DB_AT:-postgres.fkulyscyluzjqgcumyrn@aws-0-ap-south-1.pooler.supabase.com:5432/postgres}"
ask(){ local v; read -rsp "$1 (nothing shows as you paste, then press Enter): " v || die "No answer."; echo >&2; printf '%s' "$v" | tr -d '[:space:]'; }
while [ -z "${ZIPPY_DB_URL:-}" ]; do
  P="$(ask "1 of 2. Supabase database password")"; [ -n "$P" ] || continue
  E="$(printf '%s' "$P" | python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.stdin.read(),safe=""))')"
  U="postgresql://${DB_AT%%@*}:$E@${DB_AT#*@}"
  if M="$(pg psql "$U" -X -qAtc 'select 1' </dev/null 2>&1)"; then ZIPPY_DB_URL="$U"; echo "Password works."; else echo "That didn't work: $(printf '%s' "$M" | tail -1 | cut -c1-160)"; fi
done
while [ -z "${ZIPPY_SERVICE_KEY:-}" ]; do
  K="$(ask "2 of 2. Supabase secret key")"; [ -n "$K" ] || continue
  C="$(printf 'apikey: %s\nAuthorization: Bearer %s\n' "$K" "$K" | curl -s -o /dev/null -w '%{http_code}' -H @- "$ZIPPY_URL/storage/v1/bucket/receipts" || true)"
  if [ "$C" = 200 ]; then ZIPPY_SERVICE_KEY="$K"; echo "Key works."; else echo "That key didn't work (answer $C). Use the secret key, not the publishable one."; fi
done
OUT="${1:-$HOME/zippy-backups/$(date +%Y-%m-%d_%H%M%S)}"; mkdir -p "$OUT/photos"
fingerprint "$ZIPPY_DB_URL" > "$OUT/fingerprint.txt"
echo "Copying the database..."
pg pg_dump "$ZIPPY_DB_URL" -Fc --no-owner --no-privileges --schema=public > "$OUT/zippy.dump"
pg pg_dump "$ZIPPY_DB_URL" --data-only --column-inserts --no-owner --no-privileges -t auth.users -t auth.identities > "$OUT/logins.sql"
echo "Copying the receipt photos..."
pg psql "$ZIPPY_DB_URL" -X -qAt -F $'\t' -c "select name, metadata->>'size', trim(both '\"' from metadata->>'eTag') from storage.objects where bucket_id='receipts' order by name" > "$OUT/photos.tsv"
HDR="$(mktemp)"; trap 'rm -f "$HDR"' EXIT
printf 'apikey: %s\nAuthorization: Bearer %s\n' "$ZIPPY_SERVICE_KEY" "$ZIPPY_SERVICE_KEY" > "$HDR"
n=0
while IFS=$'\t' read -r name size etag; do
  [ -n "$name" ] || continue
  case "/$name/" in *"/../"*|//*) die "Unsafe photo name: $name" ;; esac
  mkdir -p "$OUT/photos/$(dirname "$name")"
  curl -fsS --retry 3 -H "@$HDR" -o "$OUT/photos/$name" "$ZIPPY_URL/storage/v1/object/receipts/$name" </dev/null || die "Could not download $name"
  [ "$(wc -c < "$OUT/photos/$name" | tr -d ' ')" = "$size" ] || die "Photo is the wrong size: $name"
  if [[ "$etag" =~ ^[0-9a-f]{32}$ ]]; then [ "$(md5sum "$OUT/photos/$name" | cut -d' ' -f1)" = "$etag" ] || die "Photo does not match the original: $name"; fi
  n=$((n+1))
done < "$OUT/photos.tsv"
# If anyone saved something while this ran, the copy could be half old and half new, so refuse it.
fingerprint "$ZIPPY_DB_URL" | cmp -s - "$OUT/fingerprint.txt" || die "Someone changed ZIPPY during the backup. Run it again."
(cd "$OUT" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
echo "Backup complete: $n photos, saved in $OUT"
