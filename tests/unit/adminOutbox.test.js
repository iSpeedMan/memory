'use strict';

// Админ-эндпоинты transactional outbox (аудит 4, P3): мониторинг dead-letter
// и ручная повторная постановка. Реальная тестовая БД, обработчики
// извлекаются из стека роутера (после isAdmin — как в adminDeleteUser.test.js).

const db = require('../../db');
const router = require('../../routes/admin/outbox');

// kick мокнут: в тесте не должен запускаться реальный processPending,
// мутирующий строки, которые проверяют ассерты
jest.mock('../../services/outboxService', () => ({ kick: jest.fn() }));
const { kick } = require('../../services/outboxService');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
}
const getP = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});

function findHandler(path, method) {
    for (const layer of router.stack) {
        if (layer.route && layer.route.path === path && layer.route.methods[method]) {
            const steps = layer.route.stack;
            return steps[steps.length - 1].handle;
        }
    }
    throw new Error(`route ${method} ${path} not found`);
}

function makeRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
}

function waitForResponded(res, timeoutMs = 5000) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            if (res.status.mock.calls.length || res.json.mock.calls.length) return resolve();
            if (Date.now() - started > timeoutMs) return reject(new Error('handler did not respond'));
            setTimeout(tick, 10);
        };
        tick();
    });
}

const handleList = findHandler('/outbox', 'get');
const handleRequeue = findHandler('/outbox/:id/requeue', 'post');
const handleRequeueAll = findHandler('/outbox/requeue-all', 'post');

function makeReq(overrides = {}) {
    return { params: {}, ...overrides, headers: {} };
}

let deadId;

beforeAll(async () => {
    // Dead-letter строка: обработана с ошибкой после исчерпания попыток
    deadId = (await run(
        "INSERT INTO event_outbox (type, payload, created_at, attempts, processed_at, last_error) VALUES ('match_completed', ?, ?, 5, ?, 'FK error')",
        [JSON.stringify({ gameId: null, events: [] }), Date.now(), Date.now()]
    )).lastID;
    // Обычная успешная строка — не должна попасть в dead-список
    await run(
        "INSERT INTO event_outbox (type, payload, created_at, attempts, quests_done, ach_done, processed_at) VALUES ('match_completed', ?, ?, 1, 1, 1, ?)",
        [JSON.stringify({ gameId: null, events: [] }), Date.now(), Date.now()]
    );
    // Необработанная строка — в счётчик pending
    await run(
        "INSERT INTO event_outbox (type, payload, created_at) VALUES ('match_completed', ?, ?)",
        [JSON.stringify({ gameId: null, events: [] }), Date.now()]
    );
});

afterAll(async () => {
    await run('DELETE FROM event_outbox');
});

describe('GET /api/admin/outbox', () => {
    test('показывает pending-счётчик и только dead-letter строки', async () => {
        const res = makeRes();
        handleList(makeReq(), res);
        await waitForResponded(res);

        expect(res.status).not.toHaveBeenCalled();
        const body = res.json.mock.calls[0][0];
        expect(body.pending).toBe(1);
        expect(body.dead).toHaveLength(1);
        expect(body.dead[0].id).toBe(deadId);
        expect(body.dead[0].last_error).toBe('FK error');
        expect(body.dead[0].attempts).toBe(5);
    });
});

describe('POST /api/admin/outbox/:id/requeue', () => {
    test('возвращает dead-letter строку в очередь и запускает воркера', async () => {
        const res = makeRes();
        handleRequeue(makeReq({ params: { id: String(deadId) } }), res);
        await waitForResponded(res);

        expect(res.json).toHaveBeenCalledWith({ requeued: 1 });
        // Воркер получил мгновенный толчок (аудит 3, P2-4 — как после финиша)
        expect(kick).toHaveBeenCalledTimes(1);
        const row = await getP('SELECT attempts, processed_at, last_error, locked_until FROM event_outbox WHERE id = ?', [deadId]);
        expect(Number(row.attempts)).toBe(0);
        expect(row.processed_at).toBeNull();
        expect(row.last_error).toBeNull();
        expect(row.locked_until).toBeNull();
    });

    test('успешную/необработанную строку не трогает', async () => {
        const res = makeRes();
        handleRequeue(makeReq({ params: { id: '999999' } }), res);
        await waitForResponded(res);
        expect(res.json).toHaveBeenCalledWith({ requeued: 0 });
    });

    test('кривой id — 400', async () => {
        const res = makeRes();
        handleRequeue(makeReq({ params: { id: 'abc' } }), res);
        await waitForResponded(res);
        expect(res.status).toHaveBeenCalledWith(400);
    });
});

describe('POST /api/admin/outbox/requeue-all', () => {
    test('переставляет все dead-letter строки разом', async () => {
        // Своя dead-строка: предыдущий тест вернул deadId в очередь,
        // состояние списка не должно зависеть от порядка тестов
        await run(
            "INSERT INTO event_outbox (type, payload, created_at, attempts, processed_at, last_error) VALUES ('match_completed', ?, ?, 5, ?, 'bulk test error')",
            [JSON.stringify({ gameId: null, events: [] }), Date.now(), Date.now()]
        );
        const res = makeRes();
        handleRequeueAll(makeReq(), res);
        await waitForResponded(res);

        const body = res.json.mock.calls[0][0];
        expect(body.requeued).toBeGreaterThanOrEqual(1);
        const left = await getP('SELECT COUNT(*) AS c FROM event_outbox WHERE processed_at IS NOT NULL AND last_error IS NOT NULL');
        expect(Number(left.c)).toBe(0);
    });
});
