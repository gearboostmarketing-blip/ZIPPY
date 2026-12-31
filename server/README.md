# ZIPPY server

One address for phones and computers. `new-droplet.sh` builds the server, `zippy.sh` runs it.

## Set up (once)
1. DigitalOcean > Create Droplet: Ubuntu 24.04, 2 GB / 1 CPU, your SSH key, weekly or daily backups on.
   Under Advanced options > Add initialization scripts, paste all of `server/new-droplet.sh`.
2. In the domain's DNS add an **A record**: name `zippy`, value = the droplet's IP address.
3. Wait about five minutes, then `ssh jared@THE-IP` and `tail -1 /var/log/zippy-setup.log`. It should say ZIPPY SETUP FINISHED.
4. `cd /opt/zippy && ./server/zippy.sh move`. It asks for the Supabase database password and secret key. It must say IDENTICAL. This only reads from Supabase. It can be repeated as a rehearsal.
5. Zoho: `./server/zippy.sh zoho`, and in the Zoho API console add the redirect address `https://ADDRESS/functions/v1/zoho/callback`.

## Switching for real
Every phone says "All sent", each computer saves a backup file, nobody adds anything, run `move` again, then everyone uses the new address.
Keep Supabase untouched for two months.

## Every day
`./server/zippy.sh` : `update`, `backup`, `status`, `logs`, `password <email>`. Copies are made nightly in `data/backups` (30 days kept).

## Rules
Never run `00` to `03` on the live Supabase project: ZIPPY v2.7 does not know these rules. `test-access.sql` checks access on a test copy and undoes everything.
- Organisation > locality > location. A person with no locality sees the whole organisation.
- Bookkeepers can do what admins do, except change a saved amount, currency, type, date, count, rate or starting cash; delete or restore a line; make or change an admin.
- `history` keeps every add, change and delete with who, when, before and after. It cannot be edited.

## Email
Reminders and Zoho changes go out through one Google account (Gmail's own API; DigitalOcean blocks ordinary mail ports). Everything is off until a person turns it on under Settings, Emails.
1. In the Google Cloud project: turn on the Gmail API, and add `https://<address>/functions/v1/mail/callback` to the web client's authorised redirect addresses.
2. `./server/zippy.sh google` and paste the client ID and secret.
3. In ZIPPY: Settings, Emails, Connect Google.
The sender checks every 15 minutes (`server/app/mail.mjs`). Zoho is read at most about once an hour for it.
