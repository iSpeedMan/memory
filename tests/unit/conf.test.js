'use strict';

// conf: комбинации флагов обязательности Redis (аудит 5, P2).
// socketio.redisRequired наследует redisRequired по умолчанию; явные флаги
// переопределяют НЕЗАВИСИМО — включая «экзотический» случай аудитора:
// REDIS_REQUIRED=false + SOCKETIO_REDIS_REQUIRED=true (сессии опциональны,
// но adapter обязателен). Каждый кейс — чистая загрузка модуля с явным env.

// Ключи, которыми манипулируют тесты; восстанавливаем в исходное состояние
const TOUCHED = [
    'NODE_ENV', 'REDIS_REQUIRED', 'SOCKETIO_REDIS_REQUIRED', 'REDIS_URL',
    'PERSISTENT_DATA_DIR', 'BASE_URL', 'SESSION_SECRET', 'MYSQL_HOST',
    'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE', 'FIRST_ADMIN_PASSWORD',
    'BACKUP_DIR', 'BCRYPT_ROUNDS', 'PORT'
];
const SAVED = {};
beforeAll(() => {
    for (const key of TOUCHED) SAVED[key] = process.env[key];
});
afterAll(() => {
    for (const key of TOUCHED) {
        if (SAVED[key] === undefined) delete process.env[key];
        else process.env[key] = SAVED[key];
    }
});

function loadConf(envPatch) {
    jest.resetModules();
    for (const key of TOUCHED) delete process.env[key];
    Object.assign(process.env, envPatch);
    return require('../../conf');
}

// Полный production-набор: conf.js в production требует MySQL, SESSION_SECRET,
// REDIS_URL (при required), PERSISTENT_DATA_DIR, BASE_URL, пароль первого админа
const PROD_ENV = {
    NODE_ENV: 'production',
    MYSQL_HOST: '127.0.0.1', MYSQL_USER: 'u', MYSQL_PASSWORD: 'p', MYSQL_DATABASE: 'db',
    SESSION_SECRET: 'x'.repeat(40),
    PERSISTENT_DATA_DIR: '/var/data/memory',
    BASE_URL: 'https://memory.local',
    FIRST_ADMIN_PASSWORD: 'long-enough-password',
    REDIS_URL: 'redis://127.0.0.1:6379'
};

describe('conf: socketio.redisRequired — наследование и независимые переопределения', () => {
    test('вне production без флагов — оба требования выключены', () => {
        const conf = loadConf({ NODE_ENV: 'test' });
        expect(conf.redis.required).toBe(false);
        expect(conf.socketio.redisRequired).toBe(false);
    });

    test('REDIS_REQUIRED=true включает и socketio (наследование по умолчанию)', () => {
        const conf = loadConf({ NODE_ENV: 'test', REDIS_REQUIRED: 'true' });
        expect(conf.redis.required).toBe(true);
        expect(conf.socketio.redisRequired).toBe(true);
    });

    test('REDIS_REQUIRED=true + SOCKETIO_REDIS_REQUIRED=false — adapter не обязателен', () => {
        const conf = loadConf({ NODE_ENV: 'test', REDIS_REQUIRED: 'true', SOCKETIO_REDIS_REQUIRED: 'false' });
        expect(conf.redis.required).toBe(true);
        expect(conf.socketio.redisRequired).toBe(false);
    });

    test('REDIS_REQUIRED=false + SOCKETIO_REDIS_REQUIRED=true — флаги независимы (кейс аудитора)', () => {
        const conf = loadConf({ NODE_ENV: 'test', REDIS_REQUIRED: 'false', SOCKETIO_REDIS_REQUIRED: 'true' });
        expect(conf.redis.required).toBe(false);
        expect(conf.socketio.redisRequired).toBe(true);
    });

    test('production без явных флагов: Redis и adapter обязательны по умолчанию', () => {
        const conf = loadConf(PROD_ENV);
        expect(conf.isProduction).toBe(true);
        expect(conf.redis.required).toBe(true);
        expect(conf.socketio.redisRequired).toBe(true);
    });

    test('production: REDIS_REQUIRED=false не отключает явно запрошенный adapter', () => {
        const conf = loadConf({ ...PROD_ENV, REDIS_REQUIRED: 'false', SOCKETIO_REDIS_REQUIRED: 'true' });
        expect(conf.redis.required).toBe(false);
        expect(conf.socketio.redisRequired).toBe(true);
    });
});
