'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '../..');
const persistentDir = path.join(require('os').tmpdir(), 'metro-memory-data');
const productionEnv = {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    MYSQL_HOST: 'mysql.example.invalid',
    MYSQL_USER: 'metro_test',
    MYSQL_PASSWORD: 'test-only-password',
    MYSQL_DATABASE: 'metro_test',
    BASE_URL: 'https://memory.example.invalid',
    SESSION_SECRET: 'test-only-session-secret-'.padEnd(40, 'x'),
    FIRST_ADMIN_PASSWORD: 'test-only-admin-password',
    BCRYPT_ROUNDS: '12',
    PERSISTENT_DATA_DIR: persistentDir,
    // Redis в production обязателен по умолчанию (аудит 3) — без REDIS_URL
    // conf.js откажется загружаться (проверяется отдельным тестом ниже)
    REDIS_URL: 'redis://127.0.0.1:6379/0'
};

function loadConf(overrides = {}) {
    return spawnSync(
        process.execPath,
        ['-e', `const c=require('./conf'); console.log(JSON.stringify({ dbType: c.dbType, storage: c.storage }));`],
        {
            cwd: projectRoot,
            env: { ...productionEnv, ...overrides },
            encoding: 'utf8'
        }
    );
}

describe('production deployment configuration', () => {
    test('project is MySQL-only: dbType is always mysql', () => {
        const result = loadConf({});
        expect(result.status).toBe(0);
        const parsed = JSON.parse(result.stdout.trim());
        expect(parsed.dbType).toBe('mysql');
    });

    test('requires MySQL credentials in production', () => {
        const result = loadConf({ MYSQL_HOST: '' });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('MYSQL_HOST must be configured for production MySQL');
    });

    test('requires an absolute persistent-volume mount path', () => {
        const result = loadConf({ PERSISTENT_DATA_DIR: 'var/lib/metro-memory' });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('PERSISTENT_DATA_DIR must be an absolute');
    });

    test('places uploads and backups beneath the persistent volume', () => {
        const result = loadConf({ BACKUP_DIR: 'daily-backups' });
        expect(result.status).toBe(0);
        const parsed = JSON.parse(result.stdout.trim());
        expect(parsed.storage.uploadsDir).toBe(path.join(persistentDir, 'uploads'));
        expect(parsed.storage.backupDir).toBe(path.join(persistentDir, 'daily-backups'));
        // SQLite-сессии удалены — никаких session-путей быть не должно.
        expect(parsed.storage.sessionsDir).toBeUndefined();
        expect(parsed.storage.sessionDbPath).toBeUndefined();
    });

    test('rejects a backup directory outside the mounted volume', () => {
        const result = loadConf({ BACKUP_DIR: '../outside-backups' });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('BACKUP_DIR must be inside PERSISTENT_DATA_DIR');
    });

    test('rejects production config without REDIS_URL while Redis is required', () => {
        // Redis обязателен в production по умолчанию; явное REDIS_REQUIRED=false
        // — единственный осознанный способ запуститься без Redis
        const result = loadConf({ REDIS_URL: '' });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('REDIS_URL must be configured in production');
    });

    test('REDIS_REQUIRED=false allows production without REDIS_URL', () => {
        const result = loadConf({ REDIS_URL: '', REDIS_REQUIRED: 'false' });
        expect(result.status).toBe(0);
    });
});