'use strict';

// /ready при отказе Redis (аудит 3, P3): при REDIS_REQUIRED=true падение
// Redis после старта — это деградация, которую мониторинг обязан видеть
// по 503 (сессии и rate-limit в этот момент неработоспособны). Состояние
// Redis-менеджера переводим напрямую: синглтон общий с app.js, живой
// сервис Redis на сервере не трогаем.
const request = require('supertest');
const redis = require('../../services/redis');
const conf = require('../../conf');
const adapterState = require('../../websocket/adapterState');

let app;
const origRequired = conf.redis.required;

beforeAll(async () => {
    // Дожидаемся миграций в этом процессе: /ready считает статус прогонов
    const db = require('../../db');
    await require('../../db/migrator').schedule(db);
    ({ app } = require('../../app'));
});

afterAll(() => {
    conf.redis.required = origRequired;
    redis._available = false;
    redis._client = null;
});

describe('GET /ready — отказ Redis (аудит 3, P3)', () => {
    test('required=true, Redis умер после старта → 503 "down (required)"', async () => {
        conf.redis.required = true;
        redis._client = {};        // имитируем подключённый клиент
        redis._available = true;
        const ok = await request(app).get('/ready');
        expect(ok.status).toBe(200);
        expect(ok.body.redis).toBe('connected');

        redis._available = false;  // отказ уже после старта
        const down = await request(app).get('/ready');
        expect(down.status).toBe(503);
        expect(down.body.status).toBe('not_ready');
        expect(down.body.redis).toBe('down (required)');
        expect(down.body.migrations).toBe('ok');
        expect(down.body.database).toBe('ready');
    });

    test('required=false: недоступный Redis не мешает готовности', async () => {
        conf.redis.required = false;
        redis._client = null;
        redis._available = false;
        const res = await request(app).get('/ready');
        expect(res.status).toBe(200);
        expect(res.body.redis).toBe('disabled');
    });
});

// Socket.IO Redis-adapter (аудит 4, P2): при REDIS_REQUIRED=true провал
// инициализации adapter — деградация (события не ходят между инстансами),
// которую мониторинг видит по 503, хотя основной Redis-клиент здоров
describe('GET /ready — Socket.IO Redis adapter', () => {
    // /ready гейтится по conf.socketio.redisRequired (аудит 5): флаг
    // наследует REDIS_REQUIRED при старте, тесты переключают его явно
    beforeEach(() => {
        conf.socketio.redisRequired = conf.redis.required;
    });
    afterEach(() => {
        conf.socketio.redisRequired = false;
    });

    test('socketio required=true, adapter не инициализировался → 503 с redis_adapter: down', async () => {
        conf.redis.required = true;
        conf.socketio.redisRequired = true;
        redis._client = {};
        redis._available = true;
        adapterState.setReady(false);

        const res = await request(app).get('/ready');
        expect(res.status).toBe(503);
        expect(res.body.redis).toBe('connected'); // основной Redis здоров
        expect(res.body.redis_adapter).toBe('down');
    });

    test('socketio required=true, adapter инициализировался → 200', async () => {
        conf.socketio.redisRequired = true;
        redis._client = {};
        redis._available = true;
        adapterState.setReady(true);
        const res = await request(app).get('/ready');
        expect(res.status).toBe(200);
        expect(res.body.redis_adapter).toBe('ok');
    });

    test('socketio required=true, adapter вообще не настраивался (null) → 503 (аудит 5, P2)', async () => {
        // Строгая проверка: null («не настраивался») при обязательном adapter —
        // НЕ готовность; раньше null !== false пропускало этот кейс
        conf.redis.required = false;
        conf.socketio.redisRequired = true;
        redis._client = null;
        redis._available = false;
        adapterState._resetForTest();

        const res = await request(app).get('/ready');
        expect(res.status).toBe(503);
        expect(res.body.redis_adapter).toBe('disabled');
        adapterState.setReady(true); // вернуть рабочее состояние для других тестов
    });

    test('аудит 6, P2: required=false + socketio=true, Redis потерян → 503, даже если adapter был инициализирован', async () => {
        // Сценарий аудита: основной publisher потерян, subscriber ещё жив
        // (adapterState остаётся true), REDIS_REQUIRED=false — старая формула
        // давала 200. Adapter и store живут на одних клиентах: живой Redis
        // обязателен для readiness независимо от того, каким флагом он
        // «обязателен».
        conf.redis.required = false;
        conf.socketio.redisRequired = true;
        redis._client = null;
        redis._available = false;
        adapterState.setReady(true);

        const res = await request(app).get('/ready');
        expect(res.status).toBe(503);
        expect(res.body.redis).toBe('down (required)');
        // Поле отражает результат ИНИЦИАЛИЗАЦИИ adapter, а не живость Redis —
        // общую картину показывает итоговый статус 503
        expect(res.body.redis_adapter).toBe('ok');
    });

    test('required=false: провал adapter не отменяет готовность одиночного инстанса', async () => {
        conf.redis.required = false;
        conf.socketio.redisRequired = false;
        adapterState.setReady(false);
        const res = await request(app).get('/ready');
        expect(res.status).toBe(200);
        expect(res.body.redis_adapter).toBe('down');
    });
});

// Durable-журнал финишей (аудит 5, P1/P2): degraded-состояние (сбой чтения
// при старте или записи при работе) означает ослабленную гарантию
// сохранности результатов — /ready обязан показывать 503, а не 200
describe('GET /ready — durable-журнал финишей', () => {
    const finishJournal = require('../../services/finishJournal');

    afterEach(() => {
        finishJournal._forceStateForTest({ fileBroken: false, recoverFailed: false });
    });

    test('журнал в состоянии degraded → 503 с finish_journal: degraded', async () => {
        conf.redis.required = false;
        conf.socketio.redisRequired = false;
        adapterState.setReady(true);

        finishJournal._forceStateForTest({ fileBroken: true, recoverFailed: false });
        const degraded = await request(app).get('/ready');
        expect(degraded.status).toBe(503);
        expect(degraded.body.finish_journal).toBe('degraded');

        // recoverFailed (ошибка чтения при старте) — тот же гейт
        finishJournal._forceStateForTest({ fileBroken: false, recoverFailed: true });
        const stuck = await request(app).get('/ready');
        expect(stuck.status).toBe(503);
        expect(stuck.body.finish_journal).toBe('degraded');

        finishJournal._forceStateForTest({ fileBroken: false, recoverFailed: false });
        const ok = await request(app).get('/ready');
        expect(ok.status).toBe(200);
        expect(ok.body.finish_journal).toBe('ok');
    });
});
