'use strict';

// Состояние WS-соединений (аудит 4/5): комнаты сессий, распределённое
// отключение, онлайн-счётчик, точечная доставка пользователю и
// Redis-кэши server info / объявлений с фолбэком на БД. redis и conf
// мокнуты — управляем доступностью Redis из теста.

jest.mock('../../services/redis', () => ({
    isAvailable: false,
    get: jest.fn(),
    setEx: jest.fn(() => Promise.resolve())
}));
jest.mock('../../conf', () => ({ maxConnections: 100, heartbeatTimeoutMs: 5000 }));

const redis = require('../../services/redis');
const {
    connectedSockets,
    setIo,
    getIo,
    sessionRoom,
    getOnlineCount,
    emitToUser,
    disconnectUser,
    disconnectSession,
    getUserSocketCount,
    broadcastServerInfo,
    broadcastAnnouncements,
    getServerInfoCache,
    getAnnouncementsCache,
    setServerInfoCache,
    setAnnouncementsCache,
    loadServerInfoCache,
    loadAnnouncementsCache
} = require('../../websocket/state/connections');

const crypto = require('crypto');

function makeIo() {
    const calls = { toRooms: [], emitted: [], inRooms: [], disconnectAll: [] };
    return {
        calls,
        emit: (event, payload) => calls.emitted.push([event, payload]),
        to: room => {
            calls.toRooms.push(room);
            return { emit: (event, payload) => calls.emitted.push([room, event, payload]) };
        },
        in: room => {
            calls.inRooms.push(room);
            return { disconnectSockets: force => calls.disconnectAll.push([room, force]) };
        },
        sockets: { sockets: new Map() }
    };
}

beforeEach(() => {
    connectedSockets.clear();
    redis.isAvailable = false;
    redis.get.mockReset();
    redis.setEx.mockClear();
    redis.setEx.mockImplementation(() => Promise.resolve());
});

afterEach(() => {
    setIo(null);
});

describe('онлайн-состояние: счётчики и точечная доставка', () => {
    test('setIo/getIo — доступ к текущему io', () => {
        const io = makeIo();
        setIo(io);
        expect(getIo()).toBe(io);
    });

    test('getOnlineCount считает УНИКАЛЬНЫХ пользователей, не сокеты', () => {
        connectedSockets.set('s1', { userId: 1, sessionId: 'a', lastPing: 1 });
        connectedSockets.set('s2', { userId: 1, sessionId: 'b', lastPing: 2 });
        connectedSockets.set('s3', { userId: 2, sessionId: 'c', lastPing: 3 });
        expect(getOnlineCount()).toBe(2);
    });

    test('getUserSocketCount считает сокеты пользователя', () => {
        connectedSockets.set('s1', { userId: 5, sessionId: 'a', lastPing: 1 });
        connectedSockets.set('s2', { userId: 5, sessionId: 'b', lastPing: 2 });
        connectedSockets.set('s3', { userId: 6, sessionId: 'c', lastPing: 3 });
        expect(getUserSocketCount(5)).toBe(2);
        expect(getUserSocketCount(6)).toBe(1);
        expect(getUserSocketCount(7)).toBe(0);
    });

    test('emitToUser доставляет в комнату user_<id>; без io — молча', () => {
        const io = makeIo();
        setIo(io);
        emitToUser(9, 'coinsUpdate', { coins: 5 });
        expect(io.calls.toRooms).toEqual(['user_9']);
        expect(io.calls.emitted[0]).toEqual(['user_9', 'coinsUpdate', { coins: 5 }]);

        setIo(null);
        expect(() => emitToUser(9, 'x', {})).not.toThrow();
    });

    test('disconnectUser закрывает комнату пользователя с force=true', () => {
        const io = makeIo();
        setIo(io);
        disconnectUser(42);
        expect(io.calls.inRooms).toEqual(['user_42']);
        expect(io.calls.disconnectAll).toEqual([['user_42', true]]);
    });
});

describe('комнаты сессий', () => {
    test('sessionRoom — производный хеш без сырого sessionId', () => {
        const room = sessionRoom('sess_Q');
        expect(room).toBe('sess_' + crypto.createHash('sha256').update('sess_Q').digest('hex').slice(0, 16));
        expect(room).not.toContain('sess_Q');
        expect(sessionRoom(null)).toBeNull();
    });

    test('disconnectSession: комната через adapter + локальный свип Map', () => {
        const io = makeIo();
        io.sockets.sockets.set('s1', { disconnect: jest.fn() });
        setIo(io);
        connectedSockets.set('s1', { userId: 7, sessionId: 'sess_A', lastPing: 1 });
        connectedSockets.set('s2', { userId: 8, sessionId: 'sess_B', lastPing: 1 });

        const closed = disconnectSession(7, 'sess_A');

        expect(io.calls.inRooms).toEqual([sessionRoom('sess_A')]);
        expect(io.calls.disconnectAll).toEqual([[sessionRoom('sess_A'), true]]);
        expect(closed).toBe(1);
        expect(io.sockets.sockets.get('s1').disconnect).toHaveBeenCalledWith(true);
        expect(connectedSockets.has('s1')).toBe(false);
        expect(connectedSockets.has('s2')).toBe(true);
    });

    test('disconnectSession без io или sessionId — no-op', () => {
        setIo(null);
        expect(disconnectSession(1, 'sess_X')).toBe(0);
        const io = makeIo();
        setIo(io);
        expect(disconnectSession(1, null)).toBe(0);
        expect(io.calls.inRooms).toEqual([]);
    });
});

describe('Redis-кэши server info / объявлений', () => {
    test('broadcastServerInfo: кэш, рассылка, запись в Redis; сбой Redis не роняет', async () => {
        const io = makeIo();
        setIo(io);
        redis.isAvailable = true;
        redis.setEx.mockImplementation(() => Promise.reject(new Error('redis down')));

        broadcastServerInfo('инфо', '42');

        expect(getServerInfoCache()).toEqual({ info: 'инфо', ts: '42', loaded: true });
        expect(io.calls.emitted).toContainEqual(['serverInfoUpdate', { info: 'инфо', ts: '42' }]);
        expect(redis.setEx).toHaveBeenCalledWith(
            'metro:server:info', 86400, JSON.stringify({ info: 'инфо', ts: '42' })
        );
        // Отложенный reject не должен выстрелить unhandled rejection
        await new Promise(resolve => setImmediate(resolve));
    });

    test('broadcastAnnouncements: то же для списка объявлений', async () => {
        const io = makeIo();
        setIo(io);
        redis.isAvailable = true;

        broadcastAnnouncements([{ id: 1, text: 'привет' }]);

        expect(getAnnouncementsCache()).toEqual([{ id: 1, text: 'привет' }]);
        expect(io.calls.emitted).toContainEqual(['announcementsUpdate', { announcements: [{ id: 1, text: 'привет' }] }]);
        expect(redis.setEx).toHaveBeenCalledWith('metro:server:announcements', 86400, JSON.stringify([{ id: 1, text: 'привет' }]));
        await new Promise(resolve => setImmediate(resolve));
    });

    test('broadcast без io — только кэш и Redis, без падения', () => {
        setIo(null);
        redis.isAvailable = false;
        expect(() => broadcastServerInfo('x', '1')).not.toThrow();
        expect(() => broadcastAnnouncements([])).not.toThrow();
    });
});

describe('загрузка кэшей при старте', () => {
    // Модуль держит кэши на уровне файла — сбрасываем между тестами
    beforeEach(() => {
        setServerInfoCache({ info: '', ts: '0', loaded: false });
        setAnnouncementsCache([]);
    });

    test('loadServerInfoCache: Redis первичен, БД не трогается', async () => {
        redis.isAvailable = true;
        redis.get.mockResolvedValue(JSON.stringify({ info: 'из redis', ts: '7' }));
        const db = { all: jest.fn() };

        await loadServerInfoCache(db);

        expect(getServerInfoCache()).toEqual({ info: 'из redis', ts: '7', loaded: true });
        expect(db.all).not.toHaveBeenCalled();
    });

    test('loadServerInfoCache: битый JSON в Redis — фолбэк на БД', async () => {
        redis.isAvailable = true;
        redis.get.mockResolvedValue('{broken');
        const db = { all: jest.fn((sql, params, cb) => cb(null, [
            { key: 'server_info', value: 'из бд' },
            { key: 'server_info_ts', value: '9' }
        ])) };

        await loadServerInfoCache(db);

        expect(getServerInfoCache()).toEqual({ info: 'из бд', ts: '9', loaded: true });
        expect(db.all).toHaveBeenCalledTimes(1);
    });

    test('loadServerInfoCache: Redis доступен, но ключа нет — фолбэк на БД', async () => {
        redis.isAvailable = true;
        redis.get.mockResolvedValue(null);
        const db = { all: jest.fn((sql, params, cb) => cb(null, [
            { key: 'server_info', value: 'из бд' },
            { key: 'server_info_ts', value: '3' }
        ])) };

        await loadServerInfoCache(db);

        expect(getServerInfoCache()).toEqual({ info: 'из бд', ts: '3', loaded: true });
    });

    test('loadServerInfoCache: Redis недоступен — БД; ошибка БД — кэш не ломается', async () => {
        redis.isAvailable = false;
        const db = { all: jest.fn((sql, params, cb) => cb(new Error('db down'))) };

        await loadServerInfoCache(db);

        expect(getServerInfoCache().loaded).toBe(false);
    });

    test('loadAnnouncementsCache: Redis доступен, ключа нет — фолбэк на БД', async () => {
        redis.isAvailable = true;
        redis.get.mockResolvedValue(null);
        const db = { all: jest.fn((sql, params, cb) => cb(null, [{ id: 8 }])) };

        await loadAnnouncementsCache(db);

        expect(getAnnouncementsCache()).toEqual([{ id: 8 }]);
    });

    test('loadAnnouncementsCache: все три источника по приоритету', async () => {
        redis.isAvailable = true;
        redis.get.mockResolvedValue(JSON.stringify([{ id: 5 }]));
        await loadAnnouncementsCache({ all: jest.fn() });
        expect(getAnnouncementsCache()).toEqual([{ id: 5 }]);

        redis.get.mockResolvedValue('не-json');
        const db = { all: jest.fn((sql, params, cb) => cb(null, [{ id: 6 }])) };
        await loadAnnouncementsCache(db);
        expect(getAnnouncementsCache()).toEqual([{ id: 6 }]);

        db.all.mockImplementation((sql, params, cb) => cb(new Error('db down')));
        await loadAnnouncementsCache(db);
        expect(getAnnouncementsCache()).toEqual([{ id: 6 }]); // прежний кэш сохранён
    });
});
