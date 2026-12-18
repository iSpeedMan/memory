#!/usr/bin/env node
/**
 * Одноразовая миграция данных SQLite -> MySQL/MariaDB.
 *
 * Использование (переменные окружения должны указывать на MySQL):
 *   MEMORY_DB_TYPE=mysql MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=... \
 *     node scripts/migrate-sqlite-to-mysql.js [SQLITE_FILE]
 *
 * Скрипт:
 *   1) требует схему, которую создаёт/обновляет db.js (включая leaderboard.user_id);
 *   2) очищает таблицы MySQL (TRUNCATE) и копирует все данные из SQLite с сохранением id;
 *   3) восстанавливает AUTO_INCREMENT;
 *   4) заполняет leaderboard.user_id по username (новая связь на users);
 *   5) сверяет количество строк и печатает отчёт.
 *
 * Исходный SQLite-файл не изменяется. Повторный запуск безопасен (TRUNCATE).
 */
'use strict';

require('dotenv').config();

const conf = require('../conf');
const db = require('../db');

if (conf.dbType !== 'mysql') {
    console.error('ERROR: set MEMORY_DB_TYPE=mysql (and MYSQL_* vars) for migration');
    process.exit(1);
}

const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const sqliteFile = path.resolve(__dirname, '..', process.argv[2] || conf.sqlite.filename);

const TABLES = [
    'users',
    'categories',
    'shop_items',
    'server_settings',
    'server_announcements',
    'announcement_claims',
    'leaderboard',
    'user_card_stats',
    'game_history',
    'user_achievements',
    'friends',
    'direct_messages',
    'user_categories',
    'user_inventory',
    'user_quests',
];

function sqliteAll(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function mysqlRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) return reject(err);
            resolve(this);
        });
    });
}

function mysqlAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function mysqlGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
}

async function copyTable(sqlite, table) {
    const sqliteCols = (await sqliteAll(sqlite, `PRAGMA table_info(${table})`)).map(c => c.name);
    if (!sqliteCols.length) throw new Error(`sqlite table ${table} not found`);

    const mysqlCols = (await mysqlAll(`SHOW COLUMNS FROM \`${table}\``)).map(c => c.Field);
    // Копируем пересечение колонок (общая схема совпадает; пересечение — страховка)
    const cols = sqliteCols.filter(c => mysqlCols.includes(c));

    const rows = await sqliteAll(sqlite, `SELECT * FROM ${table}`);
    if (!rows.length) return 0;

    const placeholders = cols.map(() => '?').join(', ');
    const insertSql = `INSERT INTO \`${table}\` (${cols.map(c => `\`${c}\``).join(', ')}) VALUES (${placeholders})`;

    const CHUNK = 200;
    for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        for (const row of chunk) {
            await mysqlRun(insertSql, cols.map(c => row[c] === undefined ? null : row[c]));
        }
    }

    // Восстанавливаем AUTO_INCREMENT (только для таблиц с суррогатным id)
    if (cols.includes('id')) {
        const maxRow = await mysqlGet(`SELECT MAX(id) AS maxId FROM \`${table}\``);
        const nextId = (maxRow && maxRow.maxId ? Number(maxRow.maxId) : 0) + 1;
        await mysqlRun(`ALTER TABLE \`${table}\` AUTO_INCREMENT = ${nextId}`);
    }

    return rows.length;
}

async function main() {
    console.log(`[migrate] sqlite source: ${sqliteFile}`);
    await db.waitForReady();
    console.log('[migrate] mysql schema ready');

    const sqlite = new sqlite3.Database(sqliteFile, sqlite3.OPEN_READONLY);

    for (const table of TABLES) {
        await mysqlRun(`TRUNCATE TABLE \`${table}\``);
    }
    console.log('[migrate] mysql tables truncated');

    const counts = [];
    for (const table of TABLES) {
        const copied = await copyTable(sqlite, table);
        counts.push({ table, copied });
    }

    // Связь leaderboard -> users: заполняем user_id по username
    const backfill = await mysqlRun(
        `UPDATE leaderboard l
         LEFT JOIN users u ON u.username = l.username
         SET l.user_id = u.id
         WHERE l.user_id IS NULL`
    );
    console.log(`[migrate] leaderboard.user_id backfilled: ${backfill.changes} rows`);

    // Отчёт: сверка количества строк
    console.log('\n[migrate] verification (sqlite -> mysql):');
    let mismatch = false;
    for (const { table, copied } of counts) {
        const sqliteCount = (await sqliteAll(sqlite, `SELECT COUNT(*) AS c FROM ${table}`))[0].c;
        const mysqlRow = await mysqlGet(`SELECT COUNT(*) AS c FROM \`${table}\``);
        const mysqlCount = mysqlRow ? Number(mysqlRow.c) : -1;
        const ok = Number(sqliteCount) === mysqlCount;
        if (!ok) mismatch = true;
        console.log(`  ${ok ? 'OK ' : 'ERR'} ${table.padEnd(24)} sqlite=${sqliteCount} mysql=${mysqlCount} copied=${copied}`);
    }

    sqlite.close();
    await db.end();

    if (mismatch) {
        console.error('\n[migrate] MISMATCH detected — check errors above');
        process.exit(1);
    }
    console.log('\n[migrate] done');
}

main().catch(async err => {
    console.error('[migrate] failed:', err.message);
    try { await db.end(); } catch (_) {}
    process.exit(1);
});
