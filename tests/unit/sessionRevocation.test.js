'use strict';

// Отзыв сессий (этап 2.4, обновлено аудитом 3): middleware сравнивает sess_ver,
// зафиксированный в сессии при логине, с users.sess_ver. Расхождение (сброс/
// смена пароля) или отсутствие строки пользователя -> destroy + 401. Сбой БД —
// fail-closed: 503, запрос не пропускается.

jest.mock('../../db', () => ({ get: jest.fn() }));
const db = require('../../db');
const { sessionRevocation } = require('../../middleware/sessionRevocation');

function makeReq(session) {
    return { session, headers: {} };
}

function makeRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
}

afterEach(() => {
    jest.clearAllMocks();
});

describe('sessionRevocation middleware', () => {
    test('anonymous request passes through without DB lookup', () => {
        const next = jest.fn();
        sessionRevocation(makeReq({}), makeRes(), next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(db.get).not.toHaveBeenCalled();
    });

    test('matching version passes through', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 2 }));
        const next = jest.fn();
        sessionRevocation(makeReq({ userId: 5, sessVer: 2 }), makeRes(), next);
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('legacy session without sessVer stays valid while sess_ver = 0', () => {
        // Сессии, созданные до появления поля: undefined -> 0, пользователь 0 —
        // выкатка не должна разлогинить существующих пользователей
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 0 }));
        const next = jest.fn();
        sessionRevocation(makeReq({ userId: 5 }), makeRes(), next);
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('stale version destroys session and returns 401', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 3 }));
        const session = { userId: 5, sessVer: 1, destroy: jest.fn(cb => cb()) };
        const res = makeRes();
        const next = jest.fn();

        sessionRevocation(makeReq(session), res, next);

        expect(session.destroy).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
    });

    test('deleted user (no row) destroys session', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, null));
        const session = { userId: 999, sessVer: 0, destroy: jest.fn(cb => cb()) };
        const res = makeRes();

        sessionRevocation(makeReq(session), res, jest.fn());

        expect(session.destroy).toHaveBeenCalledTimes(1);
        expect(res.status).toHaveBeenCalledWith(401);
    });

    test('db error fails closed: 503, запрос не пропускается', () => {
        // Аудит 3, P2: «не удалось проверить» ≠ «сессия валидна». Отзыв сессий
        // должен работать предсказуемо: при недоступности БД защищённый запрос
        // отклоняется с 503 (сбой сервера), а не продолжается (fail-open).
        db.get.mockImplementationOnce((sql, params, cb) => cb(new Error('db down')));
        const next = jest.fn();
        const res = makeRes();
        const session = { userId: 5, sessVer: 0, destroy: jest.fn() };

        sessionRevocation(makeReq(session), res, next);

        expect(next).not.toHaveBeenCalled();
        expect(session.destroy).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
    });
});

// revokeUserSessions: принудительное закрытие открытых WS-сокетов пользователя
// после смены/сброса пароля. HTTP-сессии отзывает middleware (тесты выше),
// открытые WS-соединения от сессии не зависят — их закрывает io напрямую.
describe('revokeUserSessions disconnects WS sockets', () => {
    const { setIo } = require('../../websocket/state/connections');
    const { revokeUserSessions } = require('../../middleware/sessionRevocation');

    afterEach(() => setIo(null));

    test('closes every socket in the user_<id> room', () => {
        const calls = [];
        setIo({ in: room => ({ disconnectSockets: close => calls.push([room, close]) }) });
        revokeUserSessions(42);
        expect(calls).toEqual([['user_42', true]]);
    });

    test('without io instance it is a quiet no-op', () => {
        setIo(null);
        expect(() => revokeUserSessions(1)).not.toThrow();
    });
});

// disconnectSession (аудит 3, P1 — logout): закрывает только сокеты КОНКРЕТНОЙ
// HTTP-сессии. Смена пароля убивает все устройства пользователя (revokeUserSessions
// выше), выход из аккаунта — лишь устройства, вошедшие в этой сессии.
describe('disconnectSession закрывает только сокеты данной сессии', () => {
    const { setIo, connectedSockets, disconnectSession } = require('../../websocket/state/connections');

    afterEach(() => {
        connectedSockets.clear();
        setIo(null);
    });

    test('совпадающие userId+sessionId закрываются, остальные живут', () => {
        const disconnected = [];
        const makeSock = id => ({ disconnect: () => disconnected.push(id) });
        setIo({
            sockets: {
                sockets: new Map([['s1', makeSock('s1')], ['s2', makeSock('s2')], ['s3', makeSock('s3')]])
            }
        });
        connectedSockets.set('s1', { userId: 42, sessionId: 'sess_A', lastPing: Date.now() });
        connectedSockets.set('s2', { userId: 42, sessionId: 'sess_B', lastPing: Date.now() }); // другой вход того же юзера
        connectedSockets.set('s3', { userId: 43, sessionId: 'sess_A', lastPing: Date.now() }); // тот же вход другого юзера

        const closed = disconnectSession(42, 'sess_A');

        expect(closed).toBe(1);
        expect(disconnected).toEqual(['s1']);
        expect(connectedSockets.has('s1')).toBe(false);
        expect(connectedSockets.has('s2')).toBe(true);
        expect(connectedSockets.has('s3')).toBe(true);
    });

    test('без io или без sessionId — no-op', () => {
        setIo(null);
        expect(disconnectSession(1, 'sess_X')).toBe(0);
        expect(disconnectSession(1, null)).toBe(0);
    });
});
