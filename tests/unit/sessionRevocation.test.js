'use strict';

// Отзыв сессий (этап 2.4): middleware сравнивает sess_ver, зафиксированный в
// сессии при логине, с users.sess_ver. Расхождение (сброс/смена пароля) или
// отсутствие строки пользователя -> destroy + 401. Сбой БД сессии не рвёт.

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

    test('db error does not revoke the session', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(new Error('db down')));
        const next = jest.fn();
        const session = { userId: 5, sessVer: 0, destroy: jest.fn() };

        sessionRevocation(makeReq(session), makeRes(), next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(session.destroy).not.toHaveBeenCalled();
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
