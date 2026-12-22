'use strict';

// Отзыв сессий (этап 2.4, обновлено аудитом 3 и 4): middleware сравнивает
// sess_ver, зафиксированный в сессии при логине, с users.sess_ver,
// и проверяет список явного отзыва конкретных сессий (revoked_sessions —
// аудит 4, P2: логаут пишет хеш sessionID туда ДО destroy, поэтому сессия
// мертва даже если destroy в Redis упал). Расхождение версии, отсутствие
// строки пользователя или явный отзыв -> destroy + 401. Сбой БД —
// fail-closed: 503, запрос не пропускается.

jest.mock('../../db', () => ({ get: jest.fn(), run: jest.fn() }));
const db = require('../../db');
const { sessionRevocation, revokeSession, pruneRevokedSessions } = require('../../middleware/sessionRevocation');
const { hashSessionId } = require('../../utils/helpers');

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

    test('явный отзыв сессии (revoked_sessions) отклоняет её независимо от версии', () => {
        // Аудит 4, P2: логаут пишет хеш sessionID в revoked_sessions ДО
        // destroy; если destroy упал, украденная копия cookie получает 401 здесь
        db.get.mockImplementationOnce((sql, params, cb) =>
            cb(null, { sess_ver: 2, revoked_hash: hashSessionId('sess-xyz') }));
        const session = { userId: 5, sessVer: 2, destroy: jest.fn(cb => cb()) };
        const res = makeRes();
        const next = jest.fn();

        sessionRevocation({ ...makeReq(session), sessionID: 'sess-xyz' }, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(session.destroy).toHaveBeenCalledTimes(1);
        expect(res.status).toHaveBeenCalledWith(401);
    });

    test('запрос включает ревок-лист тем же обращением к БД (LEFT JOIN, хеш вместо id)', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 2 }));
        const next = jest.fn();
        sessionRevocation({ ...makeReq({ userId: 5, sessVer: 2 }), sessionID: 'sess-xyz' }, makeRes(), next);

        const sql = db.get.mock.calls[0][0];
        expect(sql).toMatch(/revoked_sessions/);
        expect(sql).toMatch(/LEFT JOIN/);
        // В параметрах — SHA-256, а не сырой идентификатор сессии
        expect(db.get.mock.calls[0][1][0]).toBe(hashSessionId('sess-xyz'));
        expect(next).toHaveBeenCalledTimes(1);
    });
});

// revokeSession / pruneRevokedSessions (аудит 4, P2): запись отзыва логаутом
// и чистка просроченных строк (cookie живёт 24 ч, отзыв старше 48 ч не нужен)
describe('revokeSession и чистка списка отзыва', () => {
    test('revokeSession пишет SHA-256 и время отзыва', () => {
        db.run.mockImplementation((sql, params, cb) => cb(null));
        const cb = jest.fn();
        revokeSession('sess-abc', cb);
        expect(db.run).toHaveBeenCalledTimes(1);
        expect(db.run.mock.calls[0][0]).toMatch(/INSERT IGNORE INTO revoked_sessions/);
        expect(db.run.mock.calls[0][1][0]).toBe(hashSessionId('sess-abc'));
        expect(cb).toHaveBeenCalledWith(null);
    });

    test('revokeSession без sessionId — no-op без запроса', () => {
        const cb = jest.fn();
        revokeSession(null, cb);
        expect(db.run).not.toHaveBeenCalled();
        expect(cb).toHaveBeenCalledTimes(1);
    });

    test('revokeSession без колбэка — fire-and-forget, ветка без cb покрыта', () => {
        db.run.mockImplementation((sql, params, cb) => cb(null));
        expect(() => revokeSession('sess-nocb')).not.toThrow();
        expect(db.run).toHaveBeenCalledTimes(1);
    });

    test('revokeSession без sessionId и без колбэка — тихий no-op', () => {
        expect(() => revokeSession(null)).not.toThrow();
        expect(db.run).not.toHaveBeenCalled();
    });

    test('pruneRevokedSessions удаляет отзывы старше 48 ч и гасит ошибку', async () => {
        db.run.mockImplementation((sql, params, cb) => cb(null));
        await pruneRevokedSessions();
        expect(db.run).toHaveBeenCalledTimes(1);
        expect(db.run.mock.calls[0][0]).toMatch(/DELETE FROM revoked_sessions/);
        expect(db.run.mock.calls[0][1][0]).toBeLessThan(Date.now() - 47 * 60 * 60 * 1000);

        db.run.mockClear();
        db.run.mockImplementation((sql, params, cb) => cb(new Error('db down')));
        await expect(pruneRevokedSessions()).resolves.toBeUndefined();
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

// disconnectSession (аудит 3, P1 — logout, распределённость — аудит 4, P2):
// закрывает сокеты КОНКРЕТНОЙ HTTP-сессии. Основной механизм — комната
// сессии: io.in(sess_...).disconnectSockets уходит через Redis-adapter на все
// инстансы (сокеты одной сессии могут жить на разных процессах). Локальный
// перебор Map — подстраховка для сокетов, не успевших вступить в комнату.
// Смена пароля убивает все устройства пользователя (revokeUserSessions выше),
// выход из аккаунта — лишь устройства, вошедшие в этой сессии.
describe('disconnectSession закрывает сессию распределённо и локально', () => {
    const { setIo, connectedSockets, disconnectSession, sessionRoom } = require('../../websocket/state/connections');
    const crypto = require('crypto');

    afterEach(() => {
        connectedSockets.clear();
        setIo(null);
    });

    test('имя комнаты сессии — производный хеш, сырой sessionId не светится', () => {
        const room = sessionRoom('sess_A');
        expect(room).toBe('sess_' + crypto.createHash('sha256').update('sess_A').digest('hex').slice(0, 16));
        expect(room).not.toContain('sess_A');
        expect(sessionRoom(null)).toBeNull();
    });

    test('disconnectSockets уходит в комнату сессии; локальный перебор добивает остальное', () => {
        const roomCalls = [];
        const disconnected = [];
        const makeSock = id => ({ disconnect: () => disconnected.push(id) });
        setIo({
            in: room => { roomCalls.push(room); return { disconnectSockets: close => roomCalls.push(['close', close]) }; },
            sockets: {
                sockets: new Map([['s1', makeSock('s1')], ['s2', makeSock('s2')], ['s3', makeSock('s3')]])
            }
        });
        connectedSockets.set('s1', { userId: 42, sessionId: 'sess_A', lastPing: Date.now() });
        connectedSockets.set('s2', { userId: 42, sessionId: 'sess_B', lastPing: Date.now() }); // другой вход того же юзера
        connectedSockets.set('s3', { userId: 43, sessionId: 'sess_A', lastPing: Date.now() }); // тот же вход другого юзера

        const closed = disconnectSession(42, 'sess_A');

        // Распределённое отключение: ровно комната ЭТОЙ сессии, force = true
        expect(roomCalls).toEqual([
            sessionRoom('sess_A'),
            ['close', true]
        ]);
        // Локальная подстраховка: только сокеты этой сессии этого юзера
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
