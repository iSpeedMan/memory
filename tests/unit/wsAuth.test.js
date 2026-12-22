'use strict';

// Авторизация WebSocket-хендшейка (аудит 3, P1): проверка сессии вынесена
// в io.use()-middleware ДО регистрации игровых обработчиков. Контракт:
// ok → пропустить; revoked/unauthorized → отклонить; сбой БД → отклонить
// (fail-closed — соединение не начинает жить без подтверждения сессии).

jest.mock('../../db', () => ({ get: jest.fn() }));
const db = require('../../db');
const { authenticateHandshake } = require('../../websocket/auth');

function makeSocket(session) {
    return {
        request: {
            session,
            sessionID: 'sess_abc123'
        }
    };
}

afterEach(() => jest.clearAllMocks());

describe('authenticateHandshake (WS handshake auth)', () => {
    test('valid session: ok с userId, sessVer и sessionId', done => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 3 }));
        authenticateHandshake(makeSocket({ userId: 7, sessVer: 3 }), (err, auth) => {
            expect(err).toBeNull();
            expect(auth).toEqual({
                ok: true, userId: 7, sessVer: 3, sessionId: 'sess_abc123'
            });
            done();
        });
    });

    test('без сессии — unauthorized, обращений к БД нет', done => {
        authenticateHandshake(makeSocket(null), (err, auth) => {
            expect(auth).toEqual({ ok: false, reason: 'unauthorized' });
            expect(db.get).not.toHaveBeenCalled();
            done();
        });
    });

    test('сессия без userId — unauthorized', done => {
        authenticateHandshake(makeSocket({}), (err, auth) => {
            expect(auth).toEqual({ ok: false, reason: 'unauthorized' });
            done();
        });
    });

    test('устаревшая версия сессии — revoked', done => {
        // Пароль сброшен после логина: sess_ver в БД выше версии сессии
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 5 }));
        authenticateHandshake(makeSocket({ userId: 7, sessVer: 2 }), (err, auth) => {
            expect(auth).toEqual({ ok: false, reason: 'revoked' });
            done();
        });
    });

    test('пользователь удалён — revoked (независимо от версии)', done => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, null));
        authenticateHandshake(makeSocket({ userId: 999, sessVer: 0 }), (err, auth) => {
            expect(auth).toEqual({ ok: false, reason: 'revoked' });
            done();
        });
    });

    test('сбой БД — ошибка в колбэк: соединение отклоняется (fail-closed)', done => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(new Error('db down')));
        authenticateHandshake(makeSocket({ userId: 7, sessVer: 3 }), (err, auth) => {
            expect(err).toBeTruthy();
            expect(auth).toBeUndefined();
            done();
        });
    });

    test('legacy-сессия без sessVer валидна при sess_ver = 0', done => {
        // Совместимость с сессиями, созданными до появления поля
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { sess_ver: 0 }));
        authenticateHandshake(makeSocket({ userId: 7 }), (err, auth) => {
            expect(auth.ok).toBe(true);
            expect(auth.sessVer).toBe(0);
            done();
        });
    });
});
