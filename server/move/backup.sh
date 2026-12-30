#!/usr/bin/env bash
# Makes a full copy of ZIPPY from Supabase. Only reads; it never changes the live data.
set -euo pipefail; umask 077
source "$(dirname "$0")/lib.sh"
if [ -z "${ZIPPY_DB_URL:-}" ]; then echo "In Supabase: Connect (top bar) > Session pooler. Copy the string and put your database password where it says [YOUR-PASSWORD]."; read -rsp "Supabase connection string (nothing shows as you paste): " ZIPPY_DB_URL; echo; fi
if [ -z "${ZIPPY_URL:-}" ]; then read -rp "Supabase project URL [Enter for https://fkulyscyluzjqgcumyrn.supabase.co]: " ZIPPY_URL; ZIPPY_URL="${ZIPPY_URL:-https://fkulyscyluzjqgcumyrn.supabase.co}"; fi
if [ -z "${ZIPPY_SERVICE_KEY:-}" ]; then echo "In Supabase: Project Settings > API Keys > service_role (or secret key)."; read -rsp "Supabase service key (nothing shows as you paste): " ZIPPY_SERVICE_KEY; echo; fi
ZIPPY_URL="${ZIPPY_URL%/}"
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
