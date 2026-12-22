'use strict';

// Удаление пользователя администратором (аудит 3, P2): транзакция обязана
// чистить и rating_history — единственную историческую таблицу без FK-cascade
// (остальные ссылки на users покрывает ON DELETE CASCADE). После COMMIT
// открытые WS-сокеты удалённого пользователя закрываются (disconnectUser);
// при откате транзакции disconnect не выполняется.
//
// Интеграционный тест: реальная тестовая БД, реальная цепочка middleware
// (isAdmin берёт is_admin из БД), обработчик извлекается из стека роутера.

const db = require('../../db');
const router = require('../../routes/admin/users');
const { setIo } = require('../../websocket/state/connections');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
}
const getP = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});

// Обработчик последнего слоя маршрута (после isAdmin)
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

// Обработчик регистрирует db.get-колбэк и возвращается до его исполнения —
// ждём фактического ответа (status или json), а не только завершения вызова.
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

const ADMIN = 'del_admin_u';
const VICTIM = 'del_victim_u';
const OPPONENT = 'del_opponent_u';

let adminId, victimId, opponentId;
const handleDelete = findHandler('/users/:id', 'delete');

beforeAll(async () => {
    adminId = (await run("INSERT INTO users (username, password, is_admin) VALUES (?, 'x', 1)", [ADMIN])).lastID;
    victimId = (await run("INSERT INTO users (username, password) VALUES (?, 'x')", [VICTIM])).lastID;
    opponentId = (await run("INSERT INTO users (username, password) VALUES (?, 'x')", [OPPONENT])).lastID;
    // Рейтинговые записи ОБЕИХ сторон одного матча — удаляются вместе
    await run(
        'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at) VALUES (?, ?, 24, 124, ?, ?)',
        [victimId, opponentId, 'win', Date.now()]
    );
    await run(
        'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at) VALUES (?, ?, -18, 82, ?, ?)',
        [opponentId, victimId, 'loss', Date.now()]
    );
});

afterEach(() => setIo(null));

describe('DELETE /api/admin/users/:id', () => {
    test('успешное удаление: транзакция чистит rating_history, WS-сокеты закрываются после COMMIT', async () => {
        const disconnectCalls = [];
        setIo({
            in: room => ({ disconnectSockets: close => disconnectCalls.push([room, close]) })
        });

        const res = makeRes();
        const done = handleDelete(
            { session: { userId: adminId }, params: { id: String(victimId) }, headers: {} },
            res
        );
        await waitForResponded(res);
        await done;

        expect(res.status).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith({ success: true });

        // Пользователь удалён, рейтинговая история обеих сторон исчезла
        expect(await getP('SELECT id FROM users WHERE id = ?', [victimId])).toBeNull();
        const rhLeft = await getP(
            'SELECT COUNT(*) AS c FROM rating_history WHERE user_id IN (?, ?) OR opponent_id = ?',
            [victimId, opponentId, victimId]
        );
        expect(rhLeft.c).toBe(0);
        // Сокеты закрыты строго после COMMIT, закрытие принудительное
        expect(disconnectCalls).toEqual([[`user_${victimId}`, true]]);
    });

    test('самоудаление запрещено (400)', async () => {
        const res = makeRes();
        handleDelete(
            { session: { userId: adminId }, params: { id: String(adminId) }, headers: {} },
            res
        );
        await waitForResponded(res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).not.toHaveBeenCalledWith({ success: true });
    });

    test('несуществующий пользователь — 404, disconnect не вызывается', async () => {
        const disconnectCalls = [];
        setIo({
            in: room => ({ disconnectSockets: close => disconnectCalls.push([room, close]) })
        });

        const res = makeRes();
        handleDelete(
            { session: { userId: adminId }, params: { id: '999999' }, headers: {} },
            res
        );
        await waitForResponded(res);
        expect(res.status).toHaveBeenCalledWith(404);
        expect(disconnectCalls).toEqual([]);
    });
});
