'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.MEMORY_DB_TYPE   = 'sqlite';
process.env.SQLITE_FILENAME  = ':memory:';
process.env.NODE_ENV         = 'test';
process.env.SESSION_SECRET   = 'test-secret-for-jest-sessions-not-for-production';
process.env.REDIS_URL        = '';
process.env.PORT             = '0';
// Сессии (SQLite-стор в тестах) пишем во временную директорию,
// а не в корень приложения.
const testDataDir = path.join(os.tmpdir(), `memory-test-${process.pid}`);
process.env.PERSISTENT_DATA_DIR = testDataDir;
try {
    fs.mkdirSync(path.join(testDataDir, 'sessions'), { recursive: true });
} catch (_) {}
