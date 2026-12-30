# Shared helpers. Uses Postgres 17 tools: the ones installed here, or the official Docker image.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PG_IMAGE="${PG_IMAGE:-postgres:17}"
if [ "${LOCAL_PG:-0}" = 1 ]; then pg(){ "$@"; }
elif [ -n "${PG_RUN:-}" ]; then pg(){ $PG_RUN "$@"; }
else pg(){ docker run --rm -i --network host "$PG_IMAGE" "$@"; }; fi
fingerprint(){ pg psql "$1" -X -qAt -v ON_ERROR_STOP=1 < "$HERE/fingerprint.sql"; }
die(){ echo "STOPPED: $*" >&2; exit 1; }
