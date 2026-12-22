'use strict';

// Политика Redis (этап 1.3 стабилизации): флаг REDIS_REQUIRED разбирается
// в conf.js и сознательно НЕ завязан на NODE_ENV (на боевом сервере
// production-режим не включается). Гейт старта живёт в server.js и в
// createSessionStore (app.js); здесь фиксируем контракт конфигурации.

const ORIGINAL = process.env.REDIS_REQUIRED;

function freshConf() {
    jest.resetModules();
    return require('../../conf');
}

afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.REDIS_REQUIRED;
    else process.env.REDIS_REQUIRED = ORIGINAL;
});

describe('redis policy flag', () => {
    test('default: Redis is optional', () => {
        delete process.env.REDIS_REQUIRED;
        expect(freshConf().redis.required).toBe(false);
    });

    test('REDIS_REQUIRED=true is honored regardless of NODE_ENV', () => {
        process.env.REDIS_REQUIRED = 'true';
        process.env.NODE_ENV = 'test';
        expect(freshConf().redis.required).toBe(true);
    });

    test('values other than exact "true" keep Redis optional', () => {
        process.env.REDIS_REQUIRED = '1';
        expect(freshConf().redis.required).toBe(false);
        process.env.REDIS_REQUIRED = 'TRUE';
        expect(freshConf().redis.required).toBe(false);
    });
});
