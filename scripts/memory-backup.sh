#!/bin/sh
# Независимый от приложения слой бэкапов базы Metro Memory:
# gzip-дамп mysqldump + ротация (по умолчанию хранить 14 копий) + свой журнал.
#
# Установка на хосте:
#   cp scripts/memory-backup.sh /usr/local/bin/ && chmod +x /usr/local/bin/memory-backup.sh
#   crontab -e (от root):  40 2 * * * /usr/local/bin/memory-backup.sh daily
#
# Использование: memory-backup.sh [метка] — метка добавляется к имени файла
# (например: memorydb-20261221-024000-daily.sql.gz).
#
# Настройка через окружение (значения по умолчанию подходят стандартной установке):
#   DB_NAME=memorydb  BACKUP_DIR=/var/backups/memory  KEEP_COUNT=14  LOG=/var/log/memory-backup.log

DB_NAME="${DB_NAME:-memorydb}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/memory}"
KEEP_COUNT="${KEEP_COUNT:-14}"
LOG="${LOG:-/var/log/memory-backup.log}"

mkdir -p "$BACKUP_DIR"

LABEL="$1"
STAMP=$(date +%Y%m%d-%H%M%S)
NAME="memorydb-${STAMP}"
[ -n "$LABEL" ] && NAME="${NAME}-${LABEL}"
OUT="${BACKUP_DIR}/${NAME}.sql.gz"
NOW=$(date +%Y-%m-%d_%H:%M:%S)

echo "[$NOW] start label=${LABEL:-auto}" >> "$LOG"
mysqldump --single-transaction --routines --triggers "$DB_NAME" 2>/dev/null | gzip > "$OUT"
RC=$?
if [ $RC -eq 0 ] && [ -s "$OUT" ]; then
  SIZE=$(du -h "$OUT" | cut -f1)
  echo "[$NOW] ok -> $OUT ($SIZE)" >> "$LOG"
else
  echo "[$NOW] FAILED rc=$RC -> $OUT" >> "$LOG"
  rm -f "$OUT"
fi

# Ротация дампов: оставляем последние KEEP_COUNT
ls -1t "${BACKUP_DIR}"/memorydb-*.sql.gz 2>/dev/null | tail -n +$((KEEP_COUNT + 1)) | xargs -r rm -f

# Подрезаем собственный журнал, чтобы не рос бесконечно
tail -n 200 "$LOG" > "${LOG}.tmp" 2>/dev/null && mv "${LOG}.tmp" "$LOG"
