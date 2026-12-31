#!/usr/bin/env bash
# ZIPPY server helper. Run it from the zippy folder:  ./server/zippy.sh <command>
set -euo pipefail
cd "$(dirname "$0")"; ENVF=../data/.env
dc(){ docker compose --env-file "$ENVF" "$@"; }
die(){ echo "STOPPED: $*" >&2; exit 1; }
sql(){ dc exec -T db psql -U postgres -d zippy -X -q -v ON_ERROR_STOP=1 "$@"; }
rules(){ echo "Applying ZIPPY's rules to the database..."; for f in ../supabase/setup.sql 01-localities-and-roles.sql 02-history.sql 03-photos.sql; do sql < "$f" 2>&1 | grep -v NOTICE || [ "${PIPESTATUS[0]}" = 0 ] || die "$f failed."; done; }
has_data(){ [ "$(sql -At -c "select to_regclass('public.records') is not null")" = t ]; }
wait_logins(){ for _ in $(seq 60); do [ "$(sql -At -c "select to_regclass('auth.identities') is not null" 2>/dev/null)" = t ] && return; sleep 2; done; die "The login service did not start. See: ./server/zippy.sh logs auth"; }
health(){ for _ in $(seq 30); do dc exec -T app node -e 'fetch("http://127.0.0.1:8080/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' 2>/dev/null && { echo "ZIPPY is up."; return; }; sleep 2; done; die "ZIPPY did not come up. See: ./server/zippy.sh logs app"; }
case "${1:-help}" in
  setup)   # setup <address>
    D="${2:?Give the web address, for example: ./server/zippy.sh setup zippy.example.org}"; [[ "$D" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || die "That doesn't look like a web address."
    [ -f "$ENVF" ] && die "Already set up. To change the address, edit data/.env and run: ./server/zippy.sh update"
    mkdir -p ../data/{db,photos,caddy,backups}; chmod 700 ../data ../data/backups; umask 077; r(){ openssl rand -hex 24; }
    printf 'DOMAIN=%s\nDB_PASSWORD=%s\nAPI_PASSWORD=%s\nAUTH_PASSWORD=%s\nJWT_SECRET=%s\nZOHO_CLIENT_ID=\nZOHO_CLIENT_SECRET=\n' "$D" "$(r)" "$(r)" "$(r)" "$(r)" > "$ENVF"
    chown 1000:1000 ../data/photos 2>/dev/null || sudo chown 1000:1000 ../data/photos
    dc pull -q; dc up -d db auth; wait_logins; echo "Ready. The database is empty: next run  ./server/zippy.sh move" ;;
  move|restore) # restore <folder>: put back a copy that was already made.  move: copy everything from Supabase and prove it is identical
    [ -f "$ENVF" ] || die "Run setup first."; dc up -d db auth; wait_logins
    export PG_RUN="docker compose --env-file $ENVF exec -T db"
    # Since 30 December 2026 this server holds the real books, and the record of what was sent to Zoho. Copying Supabase over it would lose both.
    if [ "$1" = move ] && [ "${2:-}" != --overwrite-the-real-books ]; then echo "Stopped. This is the real ZIPPY now, so the old data can't be copied over it. Nothing was changed."; exit 1; fi
    if [ "$1" = move ]; then B="$(cd .. && pwd)/data/move/$(date +%Y-%m-%d_%H%M%S)"; mkdir -p "$B"; bash move/backup.sh "$B"; else B="$(cd "${2:?Give the folder}" && pwd)"; [ -f "$B/SHA256SUMS" ] || die "That copy isn't complete."; fi
    if has_data; then echo "This server already has ZIPPY data. Going on replaces it with that copy."; read -rp "Type REPLACE to go on: " a; [ "$a" = REPLACE ] || die "Nothing was changed."
      dc up -d backup; dc exec -T backup bash /nightly.sh once || die "Could not back up what is here, so nothing was changed."; dc stop app rest >/dev/null
      sql -c "begin; drop schema public cascade; create schema public; grant usage on schema public to anon, authenticated, service_role; delete from auth.users; commit;"; fi
    bash move/restore.sh "$B" "postgresql:///zippy?host=/var/run/postgresql&user=postgres"
    rules; cp -R "$B/photos/." ../data/photos/; sudo chown -R 1000:1000 ../data/photos 2>/dev/null || chown -R 1000:1000 ../data/photos
    dc up -d; health; echo; echo "Done. Open https://$(grep ^DOMAIN= "$ENVF" | cut -d= -f2) and sign in with your usual email and password." ;;
  update)  # get the newest ZIPPY
    [ -f "$ENVF" ] || die "Run setup first."; dc up -d db backup; dc exec -T backup bash /nightly.sh once || die "The backup failed, so nothing was updated."
    git -C .. pull --ff-only; dc pull -q; if has_data; then rules; fi; dc up -d --force-recreate app caddy; dc up -d; health ;;
  zoho)    # save the Zoho app's keys
    read -rp "Zoho Client ID: " i; read -rsp "Zoho Client Secret (nothing shows as you paste): " s; echo; [[ "$i$s" =~ ^[A-Za-z0-9._-]+$ ]] || die "Those don't look right."
    sed -i "s|^ZOHO_CLIENT_ID=.*|ZOHO_CLIENT_ID=$i|; s|^ZOHO_CLIENT_SECRET=.*|ZOHO_CLIENT_SECRET=$s|" "$ENVF"; dc up -d app; health ;;
  google)  # save the Google app's keys, so ZIPPY can send email
    read -rp "Google Client ID: " i; read -rsp "Google Client Secret (nothing shows as you paste): " s; echo; [[ "$i" == *.apps.googleusercontent.com && "$i$s" =~ ^[A-Za-z0-9._-]+$ && -n "$s" ]] || die "Those don't look right. Nothing was changed."
    sed -i '/^GOOGLE_CLIENT_/d' "$ENVF"; printf 'GOOGLE_CLIENT_ID=%s\nGOOGLE_CLIENT_SECRET=%s\n' "$i" "$s" >> "$ENVF"; dc up -d app; health ;;
  password) # password <email>: set a new password for someone
    E="${2:?Give their email}"; read -rsp "New password, 8 characters or more (nothing shows): " p; echo; [ ${#p} -ge 8 ] || die "Too short."
    N="$(printf '%s' "$p" | dc exec -T db bash -c 'IFS= read -r p || true; psql -U postgres -d zippy -X -qAt -v e="$0" -v p="$p" <<<"with u as (update auth.users set encrypted_password=extensions.crypt(:'"'p'"',extensions.gen_salt('"'bf'"',10)), updated_at=now() where lower(email)=lower(:'"'e'"') returning id) select count(*) from u"' "$E")"
    [ "$N" = 1 ] && echo "Password changed." || die "Nobody here has that email." ;;
  backup)  dc up -d backup; dc exec -T backup bash /nightly.sh once ;;
  status)  dc ps; echo; df -h / | tail -1; free -h | head -2; ls -lt ../data/backups 2>/dev/null | head -4 ;;
  logs)    dc logs --tail 80 "${2:-app}" ;;
  *) echo "Commands: setup <address> | move | update | zoho | google | password <email> | backup | status | logs [app|auth|rest|db|caddy|backup]" ;;
esac
