const redis = require('../../services/redis');
const conf = require('../../conf');
const { hashSessionId } = require('../../utils/helpers');

const connectedSockets = new Map();
let _io = null;
const MAX_CONNECTED_SOCKETS = conf.maxConnections;
const HEARTBEAT_TIMEOUT = conf.heartbeatTimeoutMs;

const REDIS_SERVER_INFO_KEY  = 'metro:server:info';
const REDIS_ANNOUNCEMENTS_KEY = 'metro:server:announcements';
const REDIS_CACHE_TTL = 86400; // 24 часа

/**
 * Имя WS-комнаты конкретной HTTP-сессии (аудит 4, P2). Сокет вступает в неё
 * в хендшейке, поэтому logout может отключать сессию РАСПРЕДЕЛЁННО:
 * io.in(room).disconnectSockets уходит через Redis-adapter на все инстансы,
 * в отличие от перебора локального Map. В имени — SHA-256 от sessionID:
 * сырой идентификатор сессии не светится в именах комнат.
 */
function sessionRoom(sessionId) {
    // Полный SHA-256 (аудит 6, P3): срез 16 символов (64 бита) оставлял
    // теоретические коллизии имён комнат при очень большом числе сессий.
    // Полный хеш исключает вопрос, не удорожая сравнение строк.
    const hash = hashSessionId(sessionId);
    return hash ? `sess_${hash}` : null;
}

function setIo(io) { _io = io; }
function getIo() { return _io; }

function getOnlineCount() {
    const unique = new Set([...connectedSockets.values()].map(v => v.userId));
    return unique.size;
}

function emitToUser(userId, event, data) {
    if (_io) _io.to(`user_${userId}`).emit(event, data);
}

// Принудительное закрытие всех открытых WebSocket-соединений пользователя
// (смена/сброс пароля, удаление аккаунта). HTTP-сессии со старой версией
// отзывает middleware, но открытые WS-сокеты живут независимо от HTTP-сессии —
// их закрываем напрямую. Клиент переподключится автоматически: свежий
// хендшейк прочитает актуальную sess_ver из стора и пройдёт проверку при
// коннекте (а при удалении аккаунта — будет отклонён: строки в БД больше нет).
function disconnectUser(userId) {
    if (_io) _io.in(`user_${userId}`).disconnectSockets(true);
}

// Точечный отзыв: закрыть сокеты ОДНОЙ HTTP-сессии пользователя (logout).
// Смена пароля убивает все устройства (disconnectUser), выход из аккаунта —
// только конкретную сессию: сокеты других устройств остаются валидными.
// sessionId привязывается к сокету в хендшейке (websocket/auth.js).
//
// Распределённый сценарий (аудит 4, P2): сокеты сессии могут жить на разных
// инстансах, поэтому основной механизм — комната сессии и
// io.in(...).disconnectSockets, который Redis-adapter доставляет всем
// инстансам. Локальный перебор Map оставлен подстраховкой для сокетов,
// не успевших вступить в комнату (гонка между хендшейком и logout).
function disconnectSession(userId, sessionId) {
    if (!_io || !sessionId) return 0;
    const room = sessionRoom(sessionId);
    if (room) _io.in(room).disconnectSockets(true);
    let closed = 0;
    for (const [socketId, info] of connectedSockets) {
        if (info.userId === userId && info.sessionId === sessionId) {
            const sock = _io.sockets.sockets.get(socketId);
            if (sock) { sock.disconnect(true); closed++; }
            connectedSockets.delete(socketId);
        }
    }
    return closed;
}

function getUserSocketCount(userId) {
    let count = 0;
    for (const info of connectedSockets.values()) {
        if (info.userId === userId) count++;
    }
    return count;
}

let _serverInfoCache = { info: '', ts: '0', loaded: false };
let _announcementsCache = [];

/**
 * Рассылает server info всем и сохраняет в Redis для общего доступа между инстансами.
 */
function broadcastServerInfo(info, ts) {
    _serverInfoCache = { info: info || '', ts: ts || '0', loaded: true };
    if (_io) _io.emit('serverInfoUpdate', { info: info || '', ts: ts || '0' });
    if (redis.isAvailable) {
        redis.setEx(
            REDIS_SERVER_INFO_KEY,
            REDIS_CACHE_TTL,
            JSON.stringify({ info: info || '', ts: ts || '0' })
        ).catch(() => {});
    }
}

/**
 * Рассылает объявления всем и сохраняет в Redis.
 */
function broadcastAnnouncements(list) {
    _announcementsCache = list || [];
    if (_io) _io.emit('announcementsUpdate', { announcements: _announcementsCache });
    if (redis.isAvailable) {
        redis.setEx(
            REDIS_ANNOUNCEMENTS_KEY,
            REDIS_CACHE_TTL,
            JSON.stringify(_announcementsCache)
        ).catch(() => {});
    }
}

function getServerInfoCache() { return _serverInfoCache; }
function getAnnouncementsCache() { return _announcementsCache; }
function setServerInfoCache(val) { _serverInfoCache = val; }
function setAnnouncementsCache(val) { _announcementsCache = val; }

/**
 * Загружает server info при старте: сначала Redis, потом БД.
 */
async function loadServerInfoCache(db) {
    if (redis.isAvailable) {
        const raw = await redis.get(REDIS_SERVER_INFO_KEY);
        if (raw) {
            try {
                const data = JSON.parse(raw);
                setServerInfoCache({ info: data.info || '', ts: data.ts || '0', loaded: true });
                return;
            } catch (_) {}
        }
    }
    db.all('SELECT key, value FROM server_settings WHERE key IN (?, ?)', ['server_info', 'server_info_ts'], (err, rows) => {
        if (!err && rows) {
            const map = {};
            rows.forEach(r => { map[r.key] = r.value; });
            setServerInfoCache({ info: map.server_info || '', ts: map.server_info_ts || '0', loaded: true });
        }
    });
}

/**
 * Загружает объявления при старте: сначала Redis, потом БД.
 */
async function loadAnnouncementsCache(db) {
    if (redis.isAvailable) {
        const raw = await redis.get(REDIS_ANNOUNCEMENTS_KEY);
        if (raw) {
            try {
                setAnnouncementsCache(JSON.parse(raw));
                return;
            } catch (_) {}
        }
    }
    db.all('SELECT id, text, created_at, updated_at FROM server_announcements ORDER BY created_at DESC', [], (err, rows) => {
        if (!err && rows) setAnnouncementsCache(rows);
    });
}

module.exports = {
    connectedSockets,
    MAX_CONNECTED_SOCKETS,
    HEARTBEAT_TIMEOUT,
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
};
