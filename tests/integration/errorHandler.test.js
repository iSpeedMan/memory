'use strict';

// Drill 2 (аудит 5): при недоступном Redis запрос с session-cookie падает ещё
// в middleware express-session (ошибка чтения сессии) и доходит до глобального
// обработчика как «неожиданный» 500. Это временная неготовность инфраструктуры:
// мониторинг должен видеть 503 (сигнал ретрая), а не 500 (сигнал бага).
// Обработчик подключаем к мини-приложению напрямую (синглтон redis общий
// с app.js; живой Redis на сервере не трогаем — состояние через _available).
const express = require('express');
const request = require('supertest');
const redis = require('../../services/redis');
const { errorHandler } = require('../../app');

function makeProbeApp() {
    const probe = express();
    probe.get('/api/_drill-boom', () => { throw new Error('boom-drill'); });
    probe.use(errorHandler);
    return probe;
}

afterAll(() => {
    redis._available = false;
    redis._client = null;
});

describe('глобальный обработчик ошибок: недоступный Redis → 503 для session-cookie', () => {
    test('без session-cookie — общий 500 (чужие баги не маскируем)', async () => {
        redis._available = false;
        const res = await request(makeProbeApp()).get('/api/_drill-boom');
        expect(res.status).toBe(500);
        expect(res.body.error).toBeTruthy();
    });

    test('с session-cookie при живом Redis — 500', async () => {
        redis._available = true;
        redis._client = {};
        const res = await request(makeProbeApp()).get('/api/_drill-boom')
            .set('Cookie', 'connect.sid=s%3Adrill-test-sid');
        expect(res.status).toBe(500);
    });

    test('с session-cookie при недоступном Redis — 503 (fail-closed, сигнал ретрая)', async () => {
        redis._available = false;
        const res = await request(makeProbeApp()).get('/api/_drill-boom')
            .set('Cookie', 'connect.sid=s%3Adrill-test-sid');
        expect(res.status).toBe(503);
        expect(res.body.error).toBeTruthy();
    });

    test('клиентский статус (4xx) не перекрывается', async () => {
        redis._available = false;
        const probe = express();
        probe.get('/api/_drill-boom4xx', (req, res, next) => {
            const err = new Error('bad request');
            err.status = 400;
            next(err);
        });
        probe.use(errorHandler);
        const res = await request(probe).get('/api/_drill-boom4xx')
            .set('Cookie', 'connect.sid=s%3Adrill-test-sid');
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('bad request');
    });

    // Drill 2F (аудит 5): живой, но read-only Redis (мастер после failover).
    // redis.isAvailable=true — старая эвристика по cookie не срабатывала,
    // клиент получал общий 500. Ошибка store, помеченная обёрткой
    // session-middleware, обязана давать 503 независимо от состояния redis.
    test('store-ошибка с маркером isSessionStoreFailure → 503 даже при живом redis', async () => {
        redis._available = true;
        redis._client = {};
        const probe = express();
        probe.get('/api/_drill-readonly', (req, res, next) => {
            const err = new Error("READONLY You can't write against a read only replica.");
            err.isSessionStoreFailure = true; // ставит обёртка session-middleware
            next(err);
        });
        probe.use(errorHandler);
        const res = await request(probe).get('/api/_drill-readonly')
            .set('Cookie', 'connect.sid=s%3Adrill-test-sid');
        expect(res.status).toBe(503);
        expect(res.body.error).toBeTruthy();
        // Маркер не утекает в тело ответа
        expect(JSON.stringify(res.body)).not.toMatch(/isSessionStoreFailure/);
    });
});
