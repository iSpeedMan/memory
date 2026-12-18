const { getFriends } = require('./friendsService');
const redis = require('./redis');

let _emitToUser = null;
// Fallback-хранилище (когда Redis недоступен). При наличии Redis флаги
// «игрок в игре» живут в Redis-множестве и видны всем инстансам.
const inGameUsers = new Set();
const REDIS_KEY = 'metro:ingame';

function init(emitToUser) {
    _emitToUser = emitToUser;
}

function _notify(userId, inGame) {
    if (!_emitToUser) return;
    getFriends(userId, (err, friends) => {
        if (err || !friends) return;
        friends.forEach(f => {
            _emitToUser(f.friend_id, inGame ? 'friendInGame' : 'friendLeftGame', { userId });
        });
    });
}

async function setUserInGame(userId, inGame) {
    if (redis.isAvailable) {
        try {
            const member = String(userId);
            const was = await redis.sIsMember(REDIS_KEY, member);
            if ((inGame && was) || (!inGame && !was)) return;
            if (inGame) await redis.sAdd(REDIS_KEY, member);
            else await redis.sRem(REDIS_KEY, member);
            _notify(userId, inGame);
            return;
        } catch (_) {
            // Redis недоступен — используем локальное множество
        }
    }
    const wasInGame = inGameUsers.has(userId);
    if (inGame === wasInGame) return;
    if (inGame) inGameUsers.add(userId);
    else inGameUsers.delete(userId);
    _notify(userId, inGame);
}

function isUserInGame(userId) {
    // Синхронная локальная оценка: при активном Redis это может быть
    // неточно для другого инстанса, поэтому основной сценарий —
    // awaiting isUserInGameAsync().
    return inGameUsers.has(userId);
}

async function isUserInGameAsync(userId) {
    if (redis.isAvailable) {
        try {
            return await redis.sIsMember(REDIS_KEY, String(userId));
        } catch (_) {}
    }
    return inGameUsers.has(userId);
}

module.exports = { init, setUserInGame, isUserInGame, isUserInGameAsync };
