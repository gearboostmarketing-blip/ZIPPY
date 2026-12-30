#!/bin/bash
# First start only: gives the login and data services their own passwords.
set -e
psql -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB" -v api="$API_PASSWORD" -v auth="$AUTH_PASSWORD" <<'SQL'
alter role zippy_api password :'api';
alter role supabase_auth_admin password :'auth';
SQL
