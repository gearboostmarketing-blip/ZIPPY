#!/bin/bash
# A full copy every night: the database and the photos. Keeps 30 days. "once" makes one right now.
set -uo pipefail; umask 077
make_copy(){ local n; n="zippy-$(date +%Y-%m-%d_%H%M)"
  if pg_dump -h "${DB_HOST:-db}" -U postgres -Fc zippy > "/backups/.$n.part" && [ -s "/backups/.$n.part" ] && pg_restore -l "/backups/.$n.part" >/dev/null && tar -C /photos -czf "/backups/.$n.photos.part" .; then
    mv "/backups/.$n.part" "/backups/$n.dump"; mv "/backups/.$n.photos.part" "/backups/$n.photos.tar.gz"; find /backups -name 'zippy-*' -mtime +30 -delete; echo "Backup made: $n"
  else rm -f /backups/.zippy-*.part; echo "BACKUP FAILED" >&2; return 1; fi; }
[ "${1:-}" = once ] && { make_copy; exit $?; }
while true; do [ -n "$(find /backups -name 'zippy-*.dump' -mmin -1380 2>/dev/null | head -1)" ] || make_copy; sleep 1800; done
