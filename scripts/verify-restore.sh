#!/bin/sh
# Проверка восстановимости бэкапа Metro Memory (этап 3 стабилизации, аудит 5).
#
# Два режима:
#   1) директория бэкапа scripts/backup.js (backup-*/ с database.sql и
#      manifest.json) — ПОЛНАЯ проверка: структура БД, содержимое критичных
#      таблиц против снимка из manifest (снимок сделан в момент дампа — нет
#      гонки с живым трафиком), целостность копии uploads по sha256 из manifest;
#   2) голый дамп .sql.gz (cron-дампы /var/backups/memory) — структурная
#      проверка: состав таблиц, имена миграций, users.
#
# Разворачивает дамп во временную базу memorydb_verify_<секунды>_<PID> и
# сверяет с боевой. Битый/неполный дамп — ненулевой код выхода и запись в
# журнал. Временная база и файлы удаляются при любом исходе (trap).
#
# Использование:
#   verify-restore.sh [файл.sql.gz | каталог-бэкапа]
#   (без аргумента — свежий backup-*/ из BACKUP_DIR, при его отсутствии —
#   свежий memorydb-*.sql.gz)
# Установка: cp scripts/verify-restore.sh /usr/local/bin/ && chmod +x /usr/local/bin/verify-restore.sh
# Запускать от root: доступ к mysql — тот же, что у memory-backup.sh.
set -u

REAL_DB="${DB_NAME:-memorydb}"
# Аудит 8 (аудитора), P2: имя временной базы уникально для запуска (секунды +
# PID) — DROP в cleanup может упасть только на СВОЮ базу этого запуска и
# никогда не заденет существующую базу пользователя, даже если кто-то когда-то
# создал базу с «постоянным» именем верификатора.
VERIFY_DB="memorydb_verify_$(date +%s)_$$"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/memory}"
# Каталог бэкапов приложения (scripts/backup.js): по умолчанию <репозиторий>/backups
# (скрипт лежит в <репозиторий>/scripts). При установке в /usr/local/bin задаётся
# явно: VERIFY_APP_BACKUP_DIR=/var/www/memory/backups
SCRIPT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)
APP_BACKUP_DIR="${VERIFY_APP_BACKUP_DIR:-${SCRIPT_DIR:-}/../backups}"
CRITICAL_TABLES="${CRITICAL_TABLES:-users game_history leaderboard rating_history user_quests user_card_stats}"
LOG="${LOG:-/var/log/memory-verify.log}"
STAMP=$(date +%Y-%m-%d_%H:%M:%S)
TMP_SQL=""
TMP_MANIFEST=""

log() { echo "[$STAMP] $*" >> "$LOG"; }
cleanup() {
    [ -n "$TMP_SQL" ] && rm -f "$TMP_SQL"
    [ -n "$TMP_MANIFEST" ] && rm -f "$TMP_MANIFEST" "$TMP_MANIFEST.files"
    mysql -e "DROP DATABASE IF EXISTS $VERIFY_DB;" 2>/dev/null
}
trap cleanup EXIT INT TERM

fail() {
    log "FAILED: $*"
    exit 1
}

# ---------- выбор источника ----------
ARG="${1:-}"
MODE=""
if [ -n "$ARG" ] && [ -d "$ARG" ]; then
    MODE="dir"; BACKUP_ROOT="$ARG"
elif [ -n "$ARG" ] && [ -f "$ARG" ]; then
    MODE="dump"; DUMP="$ARG"
else
    # Без аргумента: приоритет — свежий бэкап приложения (полная проверка),
    # затем свежий backup-* из BACKUP_DIR, затем свежий .sql.gz cron-дампов
    for CAND_BASE in "$APP_BACKUP_DIR" "$BACKUP_DIR"; do
        CAND=$(ls -1dt "$CAND_BASE"/backup-* 2>/dev/null | head -n 1)
        if [ -n "$CAND" ] && [ -f "$CAND/database.sql" ] && [ -f "$CAND/manifest.json" ]; then
            MODE="dir"; BACKUP_ROOT="$CAND"
            break
        fi
    done
    if [ "$MODE" != "dir" ]; then
        MODE="dump"
        DUMP=$(ls -1t "$BACKUP_DIR"/memorydb-*.sql.gz 2>/dev/null | head -n 1)
    fi
fi

if [ "$MODE" = "dir" ]; then
    SQL="$BACKUP_ROOT/database.sql"
    MANIFEST="$BACKUP_ROOT/manifest.json"
    LABEL="$BACKUP_ROOT"
    [ -s "$SQL" ] || fail "в каталоге бэкапа нет database.sql: $BACKUP_ROOT"
    [ -s "$MANIFEST" ] || fail "в каталоге бэкапа нет manifest.json: $BACKUP_ROOT"
else
    if [ -z "${DUMP:-}" ] || [ ! -s "$DUMP" ]; then
        fail "дамп не найден ($BACKUP_DIR)"
    fi
    LABEL="$DUMP"
    # Распаковка в отдельный файл: gunzip в пайпе с mysql спрятал бы битый
    # архив (mysql успел бы импортировать усечённый префикс без ошибки)
    TMP_SQL=$(mktemp /tmp/verify-restore.XXXXXXX)
    if ! gunzip -c "$DUMP" > "$TMP_SQL" 2>/dev/null; then
        fail "gzip-архив повреждён: $DUMP"
    fi
    SQL="$TMP_SQL"
fi

# ---------- восстановление во временную базу ----------
# Имя уже уникально (см. выше): DROP нужен только для ре-ранна в рамках того
# же PID, что невозможно, — оставляем CREATE без предварительного DROP.
if ! mysql -e "CREATE DATABASE $VERIFY_DB CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;" 2>/dev/null; then
    fail "не удалось создать базу $VERIFY_DB"
fi
if ! mysql "$VERIFY_DB" < "$SQL" 2>/dev/null; then
    fail "импорт дампа упал: $LABEL"
fi

# ---------- структурные проверки (оба режима) ----------
# Состав таблиц и имена миграций сверяем ХЕШАМИ ОТСОРТИРОВАННЫХ СПИСКОВ,
# а не только количеством: пропавшая таблица при совпавшем суммарном числе
# не пройдёт.
table_list_hash() { mysql -N -e "SELECT table_name FROM information_schema.tables WHERE table_schema='$1' ORDER BY table_name;" 2>/dev/null | sha256sum | cut -d' ' -f1; }
migr_list_hash() { mysql -N -e "SELECT name FROM $1.schema_migrations ORDER BY name;" 2>/dev/null | sha256sum | cut -d' ' -f1; }
row_count() { mysql -N -e "SELECT COUNT(*) FROM $1.$2;" 2>/dev/null; }

REAL_TABLES=$(table_list_hash "$REAL_DB")
VERIFY_TABLES=$(table_list_hash "$VERIFY_DB")
REAL_MIGR=$(migr_list_hash "$REAL_DB")
VERIFY_MIGR=$(migr_list_hash "$VERIFY_DB")
REAL_USERS=$(row_count "$REAL_DB" users)
VERIFY_USERS=$(row_count "$VERIFY_DB" users)

if [ -z "$VERIFY_TABLES" ] || [ "$REAL_TABLES" != "$VERIFY_TABLES" ]; then
    fail "$LABEL (состав таблиц: $VERIFY_TABLES/$REAL_TABLES)"
fi
if [ -z "$VERIFY_MIGR" ] || [ "$REAL_MIGR" != "$VERIFY_MIGR" ]; then
    fail "$LABEL (миграции: $VERIFY_MIGR/$REAL_MIGR)"
fi
if [ -z "$VERIFY_USERS" ] || [ "$VERIFY_USERS" = "0" ]; then
    fail "$LABEL (users: пусто или 0 — дамп неполный)"
fi
# Аудит 8: равенство счётчика users с живой базой было ложным срабатыванием —
# живая база легитимно уходит вперёд между бэкапом и проверкой (новые
# регистрации за день). Дрейф данных — предупреждение; строгими остаются
# структурные проверки: состав таблиц и имена миграций сверяются ХЕШАМИ
# СПИСКОВ (см. выше), а не количеством.
if [ "$REAL_USERS" != "$VERIFY_USERS" ]; then
    log "WARN: $LABEL (users: в дампе $VERIFY_USERS, в живой базе $REAL_USERS — ожидаемый дрейф данных)"
fi

# ---------- режим директории: сверка с manifest ----------
if [ "$MODE" = "dir" ]; then
    # manifest.json разбирается node'ом в плоские строки с табами:
    #   TBL<TAB>таблица<TAB>строки<TAB>checksum
    #   MIG<TAB>имя_миграции
    #   FILE<TAB>путь<TAB>sha256
    #   UPCOUNT<TAB>число
    TMP_MANIFEST=$(mktemp /tmp/verify-manifest.XXXXXXX)
    if ! node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const dbm = m.database || {};
const hasSnapshot = dbm.tables && Object.keys(dbm.tables).length > 0;
console.log("HASDB\t" + (hasSnapshot ? "1" : "0"));
for (const t of Object.keys(dbm.tables || {})) {
    const i = dbm.tables[t];
    console.log("TBL\t" + t + "\t" + (i.rows === null || i.rows === undefined ? "" : i.rows) +
        "\t" + (i.checksum === null || i.checksum === undefined ? "" : i.checksum));
}
for (const n of dbm.schemaMigrations || []) console.log("MIG\t" + n);
if (m.uploads) {
    for (const f of m.uploads.files || []) console.log("FILE\t" + f.path + "\t" + f.sha256);
    console.log("UPCOUNT\t" + (m.uploads.count === undefined ? (m.uploads.files || []).length : m.uploads.count));
}
' "$MANIFEST" > "$TMP_MANIFEST" 2>/dev/null; then
        fail "manifest.json не читается: $MANIFEST"
    fi

    # Старые manifest (до аудита 5) без снимка БД: сверяем только структуру
    # и uploads, содержимое таблиц сверить не с чем
    if [ "$(awk -F'\t' '$1 == "HASDB" { print $2 }' "$TMP_MANIFEST")" != "1" ]; then
        log "WARN: $LABEL (manifest без снимка данных — устаревший формат, сверка содержимого пропущена)"
        log "ok -> $LABEL tables_ok migrations_ok users=$VERIFY_USERS legacy_manifest"
        exit 0
    fi

    # Миграции: список восстановленной базы = списку из manifest
    MIG_EXPECT=$(awk -F'\t' '$1 == "MIG" { print $2 }' "$TMP_MANIFEST" | sort | sha256sum | cut -d' ' -f1)
    MIG_ACTUAL=$(mysql -N -e "SELECT name FROM $VERIFY_DB.schema_migrations ORDER BY name;" 2>/dev/null | sort | sha256sum | cut -d' ' -f1)
    if [ "$MIG_EXPECT" != "$MIG_ACTUAL" ]; then
        fail "$LABEL (миграции в дампе не совпадают с manifest)"
    fi

    # Критичные таблицы: строки и контрольные суммы против снимка
    for TBL in $CRITICAL_TABLES; do
        EXPECT_ROWS=$(awk -F'\t' -v t="$TBL" '$1 == "TBL" && $2 == t { print $3 }' "$TMP_MANIFEST")
        if [ -z "$EXPECT_ROWS" ]; then
            # Данных нет в снимке (сбой диагностики при бэкапе) — не молчим
            log "WARN: $LABEL (в manifest нет данных по $TBL — сверка содержимого пропущена)"
            continue
        fi
        ACTUAL_ROWS=$(row_count "$VERIFY_DB" "$TBL")
        if [ -z "$ACTUAL_ROWS" ]; then
            fail "$LABEL (таблица $TBL отсутствует в восстановленной базе)"
        fi
        if [ "$ACTUAL_ROWS" != "$EXPECT_ROWS" ]; then
            fail "$LABEL ($TBL: строк $ACTUAL_ROWS, в manifest — $EXPECT_ROWS)"
        fi
        EXPECT_SUM=$(awk -F'\t' -v t="$TBL" '$1 == "TBL" && $2 == t { print $4 }' "$TMP_MANIFEST")
        if [ -n "$EXPECT_SUM" ]; then
            ACTUAL_SUM=$(mysql -N -e "CHECKSUM TABLE \`$VERIFY_DB\`.\`$TBL\`;" 2>/dev/null | awk '{print $NF}')
            if [ "$ACTUAL_SUM" != "$EXPECT_SUM" ]; then
                fail "$LABEL ($TBL: контрольная сумма содержимого не совпала: $ACTUAL_SUM != $EXPECT_SUM)"
            fi
        fi
    done

    # Загруженные файлы: sha256 каждой копии против manifest + общее число
    UPCOUNT=$(awk -F'\t' '$1 == "UPCOUNT" { print $2 }' "$TMP_MANIFEST")
    if [ -n "$UPCOUNT" ]; then
        UPLOADS_DIR="$BACKUP_ROOT/uploads"
        [ -d "$UPLOADS_DIR" ] || fail "$LABEL (в manifest есть uploads, каталога нет)"
        DISK_COUNT=$(find "$UPLOADS_DIR" -type f 2>/dev/null | wc -l)
        if [ "$DISK_COUNT" != "$UPCOUNT" ]; then
            fail "$LABEL (uploads: файлов на диске $DISK_COUNT, в manifest — $UPCOUNT)"
        fi
        awk -F'\t' '$1 == "FILE" { print $2 "\t" $3 }' "$TMP_MANIFEST" > "$TMP_MANIFEST.files"
        BAD=""
        while IFS="$(printf '\t')" read -r REL SUM; do
            ACT=$(sha256sum "$UPLOADS_DIR/$REL" 2>/dev/null | cut -d' ' -f1)
            if [ -z "$ACT" ] || [ "$ACT" != "$SUM" ]; then
                BAD="$BAD $REL"
            fi
        done < "$TMP_MANIFEST.files"
        rm -f "$TMP_MANIFEST.files"
        if [ -n "$BAD" ]; then
            fail "$LABEL (uploads: контрольные суммы не совпали:$BAD)"
        fi
    fi

    log "ok -> $LABEL tables_ok migrations_ok users=$VERIFY_USERS critical_data_ok uploads=${UPCOUNT:-0}"
else
    log "ok -> $LABEL tables_ok migrations_ok users=$VERIFY_USERS"
fi

exit 0
