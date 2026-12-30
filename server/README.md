# ZIPPY server (work in progress, not live)

Order on the new server: `move/backup.sh`, `move/restore.sh` (must say IDENTICAL), then `supabase/setup.sql`,
`01-localities-and-roles.sql`, `02-history.sql`. Never run 01 or 02 on the live Supabase project: ZIPPY v2.7 does not know these rules.
`test-access.sql` checks the access rules on a test copy and undoes everything it does.

- Organisation > locality > location. A person with no locality sees the whole organisation.
- Bookkeepers can do what admins do in their locality, except: change a saved amount, currency, type, date, count, rate or starting cash;
  delete or restore a line; make or change an admin. They can always add new lines and counts.
- `history` keeps every add, change and delete with who, when, before and after. It cannot be edited.
- Old emails and passwords work: tested by restoring accounts into the same login service (GoTrue) and signing in.
