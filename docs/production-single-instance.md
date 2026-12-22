# Single-instance production deployment

This application can run as one Node.js process with MySQL/MariaDB as its
primary database and a mounted persistent volume for uploaded files and backups.
The actual host and volume mount must be configured outside this repository.

## Host requirements

- Run exactly one application replica/process. Game rooms and some rate-limit
  state are in memory and are not shared between app instances.
- Attach a writable persistent volume and mount it before starting the process.
  Set `PERSISTENT_DATA_DIR` to that existing absolute mount path. Startup fails if
  the directory is missing or not writable.
- Install Node.js 20+ and a MySQL-compatible dump client (`mysqldump`, or set
  `MYSQLDUMP_BIN` to the installed executable, such as `mariadb-dump`).
- Build with `npm run build` and start with `node server.js`.

The application creates these directories below `PERSISTENT_DATA_DIR`:

- `uploads/` — images served at `/uploads/...`
- `backups/` — database dumps, uploaded files, and manifest

Do not point `PERSISTENT_DATA_DIR` at an ordinary container directory. The
directory must be backed by the host's persistent-volume service.

## Required production settings

Set these in the host's environment or secrets manager. Never put credentials in
the repository:

```text
NODE_ENV=production
BASE_URL=https://your-domain.example
MYSQL_HOST=...
MYSQL_PORT=3306
MYSQL_USER=...
MYSQL_PASSWORD=...
MYSQL_DATABASE=...
PERSISTENT_DATA_DIR=/absolute/path/to/mounted-volume
SESSION_SECRET=<random value of at least 32 bytes>
FIRST_ADMIN_PASSWORD=<at least 12 characters>
BCRYPT_ROUNDS=12
```

Optional backup settings:

```text
BACKUP_INTERVAL_HOURS=24
BACKUP_RETENTION_DAYS=14
# BACKUP_DIR=backups
# MYSQLDUMP_BIN=mysqldump
```

The server schedules the first automatic backup one minute after startup, then
uses `BACKUP_INTERVAL_HOURS`; after a failure it retries within an hour. Failures
and completions appear in application logs. A manual backup can be created with
`npm run backup`.

### Extra safety layer: cron + shell dump (optional)

For protection against application-level failures, add an independent host-level
layer using `scripts/memory-backup.sh` (gzip dump + rotation + its own log). It
does not depend on the application process:

```sh
cp scripts/memory-backup.sh /usr/local/bin/ && chmod +x /usr/local/bin/memory-backup.sh
# crontab -e (root):
40 2 * * * /usr/local/bin/memory-backup.sh daily
```

Tune it with environment variables: `DB_NAME`, `BACKUP_DIR`, `KEEP_COUNT`, `LOG`.

## Database schema and migrations

On startup the application creates the base schema (`db.js`, idempotent
`CREATE TABLE IF NOT EXISTS` plus missing-column upgrades) and then applies
versioned migrations from `migrations/NNN_*.sql`. Applied migrations are
journaled in the `schema_migrations` table; an existing database marks the
baseline migration automatically on the first start with the migrator.

A failed migration blocks startup: the startup gate in `server.js` refuses to
open the port until the schema is current, and supervise-daemon restarts the
service so the failed migration is retried on every restart until it is fixed.
Every migration statement must be idempotent (`IF NOT EXISTS` / guards), because
a partially applied file is re-run in full. An unavailable or empty migrations
directory and an edited already-applied file (checksum mismatch) also fail the
run — they never count as "schema is current".

Foreign keys with `ON DELETE CASCADE` cover the live references to `users`
(`leaderboard`, `user_inventory`, `user_quests`, `friends`, `direct_messages`).
Historical tables (`rating_history`, `game_history`, `user_card_stats`)
intentionally have no foreign keys.

`/ready` must return HTTP 200 before traffic is considered healthy. It checks
the MySQL schema, that all migrations are applied (`migrations: ok`), and — when
Redis is required — that Redis is reachable; any of these failing yields
HTTP 503.

Redis is **required by default in production** (`NODE_ENV=production`): the
server refuses to start without a reachable Redis unless the operator sets
`REDIS_REQUIRED=false` explicitly, and `conf.js` rejects a production config
that requires Redis without `REDIS_URL`. Outside production Redis stays
optional and the explicit `REDIS_REQUIRED=true` flag enables the same gate.

## Restore outline

Stop the application before restoring upload files. Preserve the
current volume contents first. For a backup containing `database.sql`,
restore it into the already-created MySQL database with the host's MySQL client
(for the cron-layer `.sql.gz` dumps: `gunzip -c <file>.sql.gz | mysql <db>`).
Then restore the backup's `uploads/`
directory to `$PERSISTENT_DATA_DIR/uploads/`. Restart the application and check
`/ready` and a known uploaded image before reopening traffic.

The backup folder is on the same persistent volume as uploads. It
survives ordinary process restarts and app releases, but it is not protection
against loss of that volume or its host. Configure the host's volume snapshots or
an offsite copy if recovery from provider or disk failure is required.
