'use strict';

// Глобальная подготовка прогона jest (выполняется один раз до всех тестов):
// 1) гарантируем существование тестовой базы memorydb_test;
// 2) создаём/обновляем структуру таблиц силами самого db.js;
// 3) чистим данные прошлых прогонов.

const { applyTestEnv } = require('./testEnv');

module.exports = async function globalSetup() {
    applyTestEnv();

    const mysql = require('mysql2/promise');
    const conf = require('../conf');

    // База может ещё не существовать — создаём подключением без указания БД.
    const bootstrap = await mysql.createConnection({
        host: conf.mysql.host,
        port: conf.mysql.port,
        user: conf.mysql.user,
        password: conf.mysql.password
    });
    await bootstrap.query(
        'CREATE DATABASE IF NOT EXISTS `memorydb_test` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'
    );
    await bootstrap.end();

    // db.js при require сам поднимает пул и создаёт таблицы (idempotent).
    const db = require('../db');
    await db.waitForReady();
    // Ждём применения версионированных миграций: если миграция сломана,
    // прогон тестов падает здесь, а не загадочными ошибками в тестах.
    await require('../db/migrator').schedule(db);

    // Структуру не трогаем, только данные прошлых прогонов.
    // schema_migrations не чистим: это журнал схемы, а не тестовые данные.
    const tables = await new Promise((resolve, reject) => {
        db.all('SHOW TABLES', [], (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
    for (const row of tables) {
        const name = Object.values(row)[0];
        if (name === 'schema_migrations') continue;
        await new Promise((resolve, reject) => {
            db.run(`DELETE FROM \`${name}\``, [], (err) => (err ? reject(err) : resolve()));
        });
    }
    await db.end();
};
