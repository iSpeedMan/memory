'use strict';

// Логаут (аудит 4, P2 + аудит 5, P1):
//   1) отзыв сессии пишется в revoked_sessions ДО destroy — если destroy в
//      Redis упадёт, украденная копия cookie всё равно отклоняется
//      sessionRevocation-мидлварой;
//   2) ошибка destroy — fail-closed: 503, cookie НЕ чистится, успех не
//      рапортуется; НО при успешном отзыве в БД WS-сокеты сессии гасятся
//      сразу — соединение не должно переживать собственный logout;
//   3) успешный destroy — как раньше: clearCookie + disconnectSession.
// Обработчик извлекается из стека роутера (как в adminDeleteUser.test.js).

jest.mock('../../db', () => ({ run: jest.fn(), get: jest.fn(), all: jest.fn(), type: 'mysql' }));
jest.mock('../../websocket/state/connections', () => ({ disconnectSession: jest.fn() }));

const db = require('../../db');
const { disconnectSession } = require('../../websocket/state/connections');
const router = require('../../routes/auth');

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
    res.clearCookie = jest.fn(() => res);
    return res;
}

const handleLogout = findHandler('/logout', 'post');

beforeEach(() => {
    db.run.mockImplementation((sql, params, cb) => cb(null));
});

afterEach(() => {
    jest.clearAllMocks();
});

describe('POST /logout', () => {
    test('успех: отзыв в БД, destroy, clearCookie, точечный disconnect сессии', () => {
        const session = { userId: 7, destroy: jest.fn(cb => cb(null)) };
        const res = makeRes();

        handleLogout({ session, sessionID: 'sess-xyz-1' }, res);

        // Отзыв зафиксирован в БД ДО destroy (порядок важен)
        expect(db.run).toHaveBeenCalledTimes(1);
        expect(db.run.mock.calls[0][0]).toMatch(/revoked_sessions/);
        expect(session.destroy).toHaveBeenCalledTimes(1);
        expect(res.clearCookie).toHaveBeenCalledWith('connect.sid');
        expect(disconnectSession).toHaveBeenCalledWith(7, 'sess-xyz-1');
        expect(res.json).toHaveBeenCalledWith({ success: true });
        expect(res.status).not.toHaveBeenCalled();
    });

    test('destroy упал при успешном отзыве: 503, cookie не чистится, НО сокеты сессии гасятся', () => {
        const session = { userId: 7, destroy: jest.fn(cb => cb(new Error('store down'))) };
        const res = makeRes();

        handleLogout({ session, sessionID: 'sess-xyz-2' }, res);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
        expect(res.clearCookie).not.toHaveBeenCalled();
        // Аудит 5, P1: отзыв в БД прошёл — WS-соединение не должно переживать
        // logout, даже когда стор не смог уничтожить сессию
        expect(disconnectSession).toHaveBeenCalledWith(7, 'sess-xyz-2');
        // Отзыв в БД при этом всё равно зафиксирован: сессия мертва для
        // последующих запросов, даже оставаясь в сторе
        expect(db.run).toHaveBeenCalledTimes(1);
    });

    test('destroy упал И отзыв в БД не прошёл: 503, сокеты НЕ трогаются (сессия ещё жива)', () => {
        db.run.mockImplementation((sql, params, cb) => cb(new Error('db down')));
        const session = { userId: 7, destroy: jest.fn(cb => cb(new Error('store down'))) };
        const res = makeRes();

        handleLogout({ session, sessionID: 'sess-xyz-5' }, res);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.clearCookie).not.toHaveBeenCalled();
        // Отзыв не зафиксирован — сессия формально ещё валидна, гасить
        // сокеты и «успех» нельзя
        expect(disconnectSession).not.toHaveBeenCalled();
        expect(res.json).not.toHaveBeenCalledWith({ success: true });
    });

    test('сбой записи отзыва в БД не ломает логаут (defense-in-depth, не первичный механизм)', () => {
        db.run.mockImplementation((sql, params, cb) => cb(new Error('db down')));
        const session = { userId: 7, destroy: jest.fn(cb => cb(null)) };
        const res = makeRes();

        handleLogout({ session, sessionID: 'sess-xyz-3' }, res);

        expect(res.clearCookie).toHaveBeenCalledWith('connect.sid');
        expect(res.json).toHaveBeenCalledWith({ success: true });
    });

    test('анонимный логаут: destroy + clearCookie без отзыва и disconnect', () => {
        const session = { destroy: jest.fn(cb => cb(null)) };
        const res = makeRes();

        handleLogout({ session, sessionID: 'anon-sess' }, res);

        expect(res.json).toHaveBeenCalledWith({ success: true });
        expect(disconnectSession).not.toHaveBeenCalled();
        // Отзыв анонимной сессии бессмыслен, но безвреден — не пишем
        expect(db.run).not.toHaveBeenCalled();
    });

    test('стор сессий недоступен (req.session нет): 503 fail-closed без обращения к БД', () => {
        // Redis лежит до того, что express-session не смог даже прочитать
        // сессию: destroy звать не на чем, успех рапортовать нельзя
        const res = makeRes();

        handleLogout({ session: undefined, sessionID: 'sess-xyz-4' }, res);

        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(String) }));
        expect(res.clearCookie).not.toHaveBeenCalled();
        expect(db.run).not.toHaveBeenCalled();
        expect(disconnectSession).not.toHaveBeenCalled();
    });
});
