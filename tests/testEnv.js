'use strict';

// Общая настройка окружения для тестов.
// Реквизиты MySQL берём из .env проекта (как это делает server.js через
// dotenv), но базу принудительно переключаем на тестовую копию — тесты
// никогда не должны трогать боевые данные в memorydb.

const path = require('path');

require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

function applyTestEnv() {
    process.env.NODE_ENV = 'test';
    // Отдельная тестовая база: структура создаётся db.js при первом require,
    // данные чистятся в tests/globalSetup.js и tests/afterEnv.js.
    process.env.MYSQL_DATABASE = 'memorydb_test';
    // Redis и слушающий порт в тестах не нужны; маленький пул — чтобы
    // пулы прошлых тестовых файлов не исчерпали max_connections MySQL.
    process.env.REDIS_URL = '';
    // Боевой .env может требовать Redis (REDIS_REQUIRED=true) — в тестах
    // политика Redis не проверяется, принудительно «опционально».
    process.env.REDIS_REQUIRED = '';
    process.env.PORT = '0';
    process.env.MYSQL_CONNECTION_LIMIT = '2';
    process.env.SESSION_SECRET =
        process.env.SESSION_SECRET || 'test-secret-for-jest-sessions-not-for-production';
}

module.exports = { applyTestEnv };
