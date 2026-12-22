'use strict';

// Политика Redis (этап 1.3, обновлено аудитом 3): REDIS_REQUIRED=true делает
// Redis обязательным в любом окружении; в production Redis обязателен ПО
// УМОЛЧАНИЮ (сессии и rate-limit обязаны жить в Redis), явное
// REDIS_REQUIRED=false — осознанный отказ. Гейт старта живёт в server.js и
// в createSessionStore (app.js); здесь фиксируем контракт конфигурации.

const ORIGINAL_REQUIRED = process.env.REDIS_REQUIRED;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

// Полный production-набор: conf.js в production валидирует обязательные
// переменные и падает без них (это проверяет productionConfig.test.js).
const PROD_ENV = {
    NODE_ENV: 'production',
    BASE_URL: 'https://memory.example.invalid',
    SESSION_SECRET: 'test-only-session-secret-'.padEnd(40, 'x'),
    MYSQL_HOST: 'mysql.example.invalid',
    MYSQL_USER: 'metro_test',
    MYSQL_PASSWORD: 'test-only-password',
    MYSQL_DATABASE: 'metro_test',
    FIRST_ADMIN_PASSWORD: 'test-only-admin-password',
    BCRYPT_ROUNDS: '12',
    PERSISTENT_DATA_DIR: require('os').tmpdir(),
    REDIS_URL: 'redis://127.0.0.1:6379/0'
};

function freshConf(envOverrides = {}) {
    jest.resetModules();
    for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    return require('../../conf');
}

afterEach(() => {
    if (ORIGINAL_REQUIRED === undefined) delete process.env.REDIS_REQUIRED;
    else process.env.REDIS_REQUIRED = ORIGINAL_REQUIRED;
    if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
    jest.resetModules();
});

describe('redis policy flag', () => {
    test('default (не production): Redis опционален', () => {
        delete process.env.NODE_ENV;
        delete process.env.REDIS_REQUIRED;
        expect(freshConf().redis.required).toBe(false);
    });

    test('REDIS_REQUIRED=true учитывается в любом окружении', () => {
        process.env.NODE_ENV = 'test';
        process.env.REDIS_REQUIRED = 'true';
        expect(freshConf().redis.required).toBe(true);
    });

    test('production: Redis обязателен по умолчанию (аудит 3, P2)', () => {
        const conf = freshConf({ ...PROD_ENV, REDIS_REQUIRED: undefined });
        expect(conf.redis.required).toBe(true);
    });

    test('production: REDIS_REQUIRED=false — явный отказ от обязательности', () => {
        const conf = freshConf({ ...PROD_ENV, REDIS_REQUIRED: 'false' });
        expect(conf.redis.required).toBe(false);
    });

    test('значения кроме точного "true" вне production не включают режим', () => {
        process.env.NODE_ENV = 'test';
        process.env.REDIS_REQUIRED = '1';
        expect(freshConf().redis.required).toBe(false);
        process.env.REDIS_REQUIRED = 'TRUE';
        expect(freshConf().redis.required).toBe(false);
    });

    test('production без REDIS_URL при обязательном Redis — ошибка конфигурации', () => {
        expect(() => freshConf({ ...PROD_ENV, REDIS_URL: undefined }))
            .toThrow(/REDIS_URL must be configured in production/);
    });
});
