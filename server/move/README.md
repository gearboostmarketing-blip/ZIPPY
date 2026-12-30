# ZIPPY: moving off Supabase without losing anything

These scripts only READ the live Supabase data. Nothing here changes or deletes it.

| File | What it does |
|---|---|
| `backup.sh` | Copies every record, person, login, Zoho link and receipt photo, and checks each photo against the original |
| `restore.sh` | Loads a backup into an empty database, all or nothing, then runs the comparison |
| `compare.sh` | Compares the copy with the original, line by line and total by total. Says IDENTICAL or stops |

The backup holds real financial data and login records. Keep it on the server; never put it in GitHub.

## What moves, and what does not

- Moves exactly: orgs, locations, people, invites, all log lines, safe counts, exchange rates, deleted lines, Zoho report links, logins with their passwords, receipt photos.
- Not compared: the Zoho sign-in token (it changes by itself). It is in the backup, but plan to reconnect Zoho once.
- Not in Supabase at all: Zoho category matching, the default payer and similar settings live only on each computer.
  In ZIPPY use Settings -> Save backup file on each computer before the switch.
- Waiting expenses live only on that phone until they send. Every phone must say "All sent" before the switch.

## Run a backup (on the new server, needs Docker)

    bash backup.sh

It asks for three things, all from the Supabase dashboard for the ZIPPY project:
1. Connection string: Connect -> Session pooler, with your database password filled in.
2. Project URL.
3. Service (secret) key, from the API keys page.

Paste them only into the terminal, never into a chat.
Finishes with "Backup complete" and the folder name. If someone saves in ZIPPY during the backup, it stops and asks you to run it again.

## Switch day, in order

1. Everyone stops entering. Every phone says "All sent"; every computer has synced.
2. Save a backup file from ZIPPY on each computer.
3. `bash backup.sh`
4. `bash restore.sh <backup folder> <new database address>` must end with IDENTICAL.
5. Only then point the app at the new server. Leave Supabase untouched for at least two months as the fallback.

Tested on made-up data: 162 records and 26 photos came across identical, sign-in passwords still matched, and the scripts
stopped on a changed amount, a damaged photo, and a database that already had data in it.
Still to test: Docker mode and a real run against the live project.
