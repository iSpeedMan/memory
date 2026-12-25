const conf = require('../conf');
const crypto = require('crypto');

function escHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * SHA-256 идентификатора HTTP-сессии (аудит 4, P2). Один источник для трёх
 * потребителей: строка в revoked_sessions (логаут + middleware), имя
 * WS-комнаты сессии и свёртка в middleware. Сырой sessionID не хранится ни
 * в БД, ни в именах комнат — только производный хеш.
 * Без идентификатора возвращает null — вызывающий код трактует это как
 * «отзыв/привязка невозможны», а не «хеш пустой строки».
 */
function hashSessionId(sessionId) {
    if (!sessionId) return null;
    return crypto.createHash('sha256').update(String(sessionId)).digest('hex');
}

/**
 * Дата (YYYY-MM-DD) в часовом поясе приложения (APP_TIMEZONE, по умолчанию —
 * системный). Используется для daily-бонусов, чтобы «новый день» наступал
 * в местную полночь, а не в UTC.
 *
 * Собираем строку из частей (formatToParts), а не форматируем целиком:
 * на системах с урезанной ICU локаль en-CA может отсутствовать и молча
 * отдать американский формат 'MM/DD/YYYY'.
 */
function localDateString(date = new Date(), timeZone = conf.tz) {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(date);
        const get = type => (parts.find(p => p.type === type) || {}).value;
        const y = get('year'), m = get('month'), d = get('day');
        const result = (y && m && d) ? `${y}-${m}-${d}` : '';
        if (/^\d{4}-\d{2}-\d{2}$/.test(result)) return result;
    } catch (_) {}
    return new Date().toISOString().slice(0, 10);
}

/**
 * Приблизительная проверка «серого» (приватного) IP: loopback, RFC1918,
 * link-local (IPv4 + IPv6). Используется для Swagger-доступа по умолчанию.
 */
function isPrivateIp(rawIp) {
    if (!rawIp) return false;
    const ip = String(rawIp).replace(/^::ffff:/, '').toLowerCase();
    if (ip === '::1' || ip === 'localhost') return true;
    if (/^127\./.test(ip)) return true;
    if (/^10\./.test(ip)) return true;
    if (/^192\.168\./.test(ip)) return true;
    if (/^169\.254\./.test(ip)) return true;
    const m = ip.match(/^172\.(\d+)\./);
    if (m) { const second = Number(m[1]); return second >= 16 && second <= 31; }
    // IPv6: unique local (fc00::/7) и link-local (fe80::/10)
    return ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80');
}

function cleanRoomData(room) {
    if (!room) return null;
    const data = {
        id: room.id,
        name: room.name,
        creatorName: room.creatorName,
        creatorAvatar: room.creatorAvatar,
        creatorNameColor: room.players?.[0]?.nameColor || null,
        creatorFrameClass: room.players?.[0]?.frameClass || null,
        creatorTitleLabel: room.players?.[0]?.titleLabel || null,
        creatorTitleColor: room.players?.[0]?.titleColor || null,
        category: room.category,
        status: room.status,
        isPrivate: room.isPrivate || false,
        // Тип игры (контракт docs/GAME_MODULE.md): клиент маршрутизирует
        // игровой экран по нему; комнаты до внедрения — 'memory'
        gameType: room.gameType || 'memory',
        gridSize: room.gridSize || 6,
        totalPairs: room.totalPairs || 18,
        players: room.players.map(p => ({
            name: p.name, avatar: p.avatar, id: p.id, score: p.score,
            matchColor: p.matchColor  || null,
            frameClass: p.frameClass  || null,
            titleLabel: p.titleLabel  || null,
            titleColor: p.titleColor  || null,
            nameColor: p.nameColor    || null,
            mineSymbol: p.mineSymbol || '💣',
        }))
    };
    if (room.categoryEmojis) data.categoryEmojis = room.categoryEmojis;
    return data;
}

module.exports = { escHtml, cleanRoomData, localDateString, isPrivateIp, hashSessionId };
