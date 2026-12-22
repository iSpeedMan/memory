#!/bin/sh
# Проверка восстановимости бэкапа Metro Memory (этап 3 стабилизации).
# Разворачивает свежий (или указанный) дамп во временную базу memorydb_verify
# и сверяет с боевой: архив распаковывается целиком, число таблиц, записей
# schema_migrations и строк users совпадают. Битый/неполный дамп — ненулевой
# код выхода и запись в журнал. Временная база удаляется при любом исходе.
#
# Использование: verify-restore.sh [файл.sql.gz]   (без аргумента — свежий дамп)
# Установка: cp scripts/verify-restore.sh /usr/local/bin/ && chmod +x /usr/local/bin/verify-restore.sh
# Запускать от root: доступ к mysql — тот же, что у memory-backup.sh.
set -u

REAL_DB="${DB_NAME:-memorydb}"
VERIFY_DB="memorydb_verify"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/memory}"
LOG="${LOG:-/var/log/memory-verify.log}"
STAMP=$(date +%Y-%m-%d_%H:%M:%S)

log() { echo "[$STAMP] $*" >> "$LOG"; }

# Дамп: из аргумента или самый свежий
DUMP="${1:-}"
if [ -z "$DUMP" ]; then
  DUMP=$(ls -1t "$BACKUP_DIR"/memorydb-*.sql.gz 2>/dev/null | head -n 1)
fi
if [ -z "$DUMP" ] || [ ! -s "$DUMP" ]; then
  log "FAILED: дамп не найден ($BACKUP_DIR)"
  exit 1
fi

# Распаковка в отдельный файл: gunzip в пайпе с mysql спрятал бы битый архив
# (mysql мог бы успеть импортировать усечённый префикс без ошибки)
SQL=$(mktemp /tmp/verify-restore.XXXXXXX)
trap 'rm -f "$SQL"' EXIT
if ! gunzip -c "$DUMP" > "$SQL" 2>/dev/null; then
  log "FAILED: gzip-архив повреждён: $DUMP"
  exit 1
fi

# Временная база с нуля
if ! mysql -e "DROP DATABASE IF EXISTS $VERIFY_DB; CREATE DATABASE $VERIFY_DB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;" 2>/dev/null; then
  log "FAILED: не удалось создать базу $VERIFY_DB"
  exit 1
fi

if ! mysql "$VERIFY_DB" < "$SQL" 2>/dev/null; then
  log "FAILED: импорт дампа упал: $DUMP"
  mysql -e "DROP DATABASE IF EXISTS $VERIFY_DB;" 2>/dev/null
  exit 1
fi

count_tables() { mysql -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$1';" 2>/dev/null; }
REAL_TABLES=$(count_tables "$REAL_DB")
VERIFY_TABLES=$(count_tables "$VERIFY_DB")
REAL_MIGR=$(mysql -N -e "SELECT COUNT(*) FROM $REAL_DB.schema_migrations;" 2>/dev/null)
VERIFY_MIGR=$(mysql -N -e "SELECT COUNT(*) FROM $VERIFY_DB.schema_migrations;" 2>/dev/null)
REAL_USERS=$(mysql -N -e "SELECT COUNT(*) FROM $REAL_DB.users;" 2>/dev/null)
VERIFY_USERS=$(mysql -N -e "SELECT COUNT(*) FROM $VERIFY_DB.users;" 2>/dev/null)

mysql -e "DROP DATABASE IF EXISTS $VERIFY_DB;" 2>/dev/null

if [ -z "$VERIFY_TABLES" ] || [ "$REAL_TABLES" != "$VERIFY_TABLES" ] \
   || [ -z "$VERIFY_MIGR" ] || [ "$REAL_MIGR" != "$VERIFY_MIGR" ] \
   || [ -z "$VERIFY_USERS" ] || [ "$VERIFY_USERS" = "0" ] || [ "$REAL_USERS" != "$VERIFY_USERS" ]; then
  log "FAILED: $DUMP tables=$VERIFY_TABLES/$REAL_TABLES migrations=$VERIFY_MIGR/$REAL_MIGR users=$VERIFY_USERS/$REAL_USERS"
  exit 1
fi

log "ok -> $DUMP tables=$VERIFY_TABLES migrations=$VERIFY_MIGR users=$VERIFY_USERS"
