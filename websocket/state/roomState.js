const crypto = require('crypto');
const db = require('../../db');
const { createRoom: _createRoom, deleteRoom, markRoomsDirty, broadcastRoomsList, getAllRooms } = require('../../services/roomManager');
const { cleanChatHistory } = require('../chatHandlers');
const { getUserPvpStats } = require('../../services/gameHistory');
const friendNotifier = require('../../services/friendNotifier');
const ratingService = require('../../services/ratingService');

const UNICODE_POOL = [...new Set([
    '🍕','🍔','🌮','🍣','🍜','🍩','🎂','🍦','🍓','🍉','🥑','🌽',
    '🐶','🐱','🐭','🦊','🐻','🦁','🐯','🐸','🦋','🦄','🐉','🦅',
    '⚽','🏀','🎮','🎸','🏆','🎯','🎲','🏊','🏂','🎪','🎠','🎡',
    '🚗','✈️','🚀','🚂','🛸','🚁','⛵','🚲','🛹','🚜','🏎️','🛰️',
    '💻','📱','⌚','💎','📷','🔭','🔬','💡','🔮','🧩','🗝️','⚙️',
    '💯','🔥','❤️','✨','🌈','⭐','💫','🌟','🌊','🌸','🍀','🌙',
    '🦩','🦝','🦦','🦔','🦥','🦕','🦖','🦜','🦚','🦈','🐠','🐙',
    '🍋','🍊','🍇','🍒','🥝','🍑','🥭','🌶️','🧄','🫐','🥥','🍄',
    '🎀','🎁','🎈','🎉','🪄','🎻','🥁','🎺','🎷','🪕','🎹','🎤',
    '🏰','🏯','🗽','🗿','🏛️','⛺','🏔️','🌋','⛰️','🏝️','🌅','🎑',
    '🧲','🧸','🪆','🎭','🎨','🖼️','🏺','🗺️','🧭','🔑','🪬','🏵️',
])];

const VALID_GRID_SIZES = [4, 6, 8];
const VALID_DIFFICULTIES = ['easy', 'medium', 'hard', 'grandmaster'];
const MAX_ROOM_ID_LEN = 60;
const MAX_ROOMS = 200;
const REJOIN_TIMEOUT = 10 * 60 * 1000;
const JOIN_COOLDOWN_MS = 2000;
const SPECTATE_COOLDOWN_MS = 3000;
const CREATE_ROOM_COOLDOWN_MS = 10000;

const rejoinableRooms = new Map();
const botRoomCreating = new Set();

const cooldownCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [k, info] of rejoinableRooms) {
        if (now - (info.addedAt || 0) > REJOIN_TIMEOUT * 2) {
            if (info.timer) clearTimeout(info.timer);
            rejoinableRooms.delete(k);
        }
    }
}, 60 * 1000);
// Не держим event loop (иначе «висит» Jest и тестовый воркер не завершается)
if (typeof cooldownCleanupInterval.unref === 'function') cooldownCleanupInterval.unref();

function clearCooldownCleanup() {
    clearInterval(cooldownCleanupInterval);
}

function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function generateDeck(totalPairs) {
    const values = [];
    for (let i = 1; i <= totalPairs; i++) values.push(i, i);
    return shuffleArray(values);
}

function pickUnicodeEmojis(count) {
    return shuffleArray(UNICODE_POOL).slice(0, count);
}

function generateRoomId(prefix) {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function validateCategory(safeCategory, callback) {
    if (safeCategory === 'unicode') return callback(true, null);
    db.get('SELECT id, emojis FROM categories WHERE key_name = ?', [safeCategory], (err, row) => {
        if (!err && row) {
            const arr = (row.emojis || '').split(',').map(e => e.trim()).filter(Boolean);
            const isImg = arr.length > 0 && arr[0].startsWith('/uploads/');
            callback(true, isImg ? arr : null);
        } else {
            callback(false, null);
        }
    });
}

function getCategoryEmojis(safeCategory, callback) {
    if (safeCategory === 'unicode') return callback(null);
    db.get('SELECT emojis FROM categories WHERE key_name = ?', [safeCategory], (err, row) => {
        if (!err && row && row.emojis) {
            const arr = row.emojis.split(',').map(e => e.trim()).filter(Boolean);
            const isImg = arr.length > 0 && arr[0].startsWith('/uploads/');
            callback(isImg ? arr : null);
        } else {
            callback(null);
        }
    });
}

// Статистика для оверлея перед матчем. gameType — опционально (совместимость:
// (userId, cb) = память): рейтинг и PvP-статистика берутся в разрезе ИГРЫ,
// которая сейчас начинается — у сапёра своя лестница, у памяти своя.
function getPlayerStats(userId, gameTypeOrCb, maybeCb) {
    const gameType = typeof gameTypeOrCb === 'function' ? null : gameTypeOrCb;
    const callback = typeof gameTypeOrCb === 'function' ? gameTypeOrCb : maybeCb;
    if (!userId || userId === 'bot_cpu') return callback({ total: 0, wins: 0, winRate: 0, streak: 0 });
    const withLeague = (base) => {
        // Лига для оверлея считается от рейтинга ИГРЫ; админ вне рейтинга
        if (base.rating != null) {
            const lg = ratingService.getLeague(base.rating);
            base.leagueKey = lg.key;
            base.leagueEmoji = lg.emoji;
        }
        callback(base);
    };
    if (gameType && gameType !== 'memory') {
        // Пер-игровой рейтинг; PvP-статистика — тоже в разрезе игры
        ratingService.getPlayerRatingInGame(userId, gameType, (_, r) => {
            getUserPvpStats(userId, gameType, (e1, pvp) => {
                const total = (pvp && pvp.total) ? Number(pvp.total) : 0;
                const wins = (pvp && pvp.wins) ? Number(pvp.wins) : 0;
                withLeague({
                    total, wins,
                    winRate: total > 0 ? Math.round(wins / total * 100) : 0,
                    streak: 0,
                    rating: r ? r.rating : null,
                });
            });
        });
        return;
    }
    getUserPvpStats(userId, (err, stats) => {
        const total = (stats && stats.total) ? Number(stats.total) : 0;
        const wins = (stats && stats.wins) ? Number(stats.wins) : 0;
        const base = { total, wins, winRate: total > 0 ? Math.round(wins / total * 100) : 0, streak: 0 };
        db.get('SELECT COALESCE(win_streak, 0) AS streak, COALESCE(rating, 1500) AS rating, is_admin FROM users WHERE id = ?', [userId], (err2, row) => {
            if (!err2 && row) {
                base.streak = Number(row.streak) || 0;
                if (Number(row.is_admin) !== 1) base.rating = Number(row.rating) || 1500;
            }
            withLeague(base);
        });
    });
}

function isUserInAnyRoom(userId) {
    if (rejoinableRooms.has(userId)) return true;
    for (const room of Object.values(getAllRooms())) {
        if (room.players.some(p => p.id === userId)) return true;
    }
    return false;
}

function clearRejoinTimer(userId) {
    const info = rejoinableRooms.get(userId);
    if (info && info.timer) clearTimeout(info.timer);
    rejoinableRooms.delete(userId);
}

function getRejoinInfo(userId) {
    return rejoinableRooms.get(userId);
}

function closeRoom(io, roomId, reason = 'opponent_left', leaverId = null) {
    const room = require('../../services/roomManager').getRoom(roomId);
    const deleted = deleteRoom(roomId);
    if (deleted) {
        // Абандон живого PvP-матча = поражение покидавшего (рейтинг).
        // Соперник ничего не получает — иначе согласованный дисконнект
        // позволял бы фармить рейтинг. Рестарт/краш сервера сюда не попадает:
        // leaverId передают только явные пути выхода из игры.
        // Аудит WS-sweep (P2): при room.finishing матч УЖЕ доигран и его
        // результат летит в БД (возможно, отложенно через durable-журнал) —
        // Elo посчитается реальным исходом. Абандон-луз поверх дал бы
        // двойную мутацию рейтинга (победа + поражение одновременно).
        if (leaverId && room && room.status === 'playing' && !room.isBotMatch && !room.finishing) {
            const opponent = room.players.find(p => p.id !== leaverId && !p.isBot);
            if (opponent) {
                // Elo абандона — в рейтинг ИГРЫ комнаты (пер-игровые рейтинги)
                require('../../services/ratingService').applyAbandonLoss(leaverId, opponent.id, room.gameType, (err) => {
                    if (err) {
                        const logger = require('../../utils/logger');
                        logger.warn({ err, leaverId }, 'abandon rating loss failed');
                    } else {
                        require('../../services/leaderboardService').invalidateLeaderboard(io);
                    }
                });
            }
        }
        io.to(roomId).emit('roomClosed', reason);
        cleanChatHistory(roomId);
        markRoomsDirty();
        broadcastRoomsList(io);
        if (room) {
            room.players.filter(p => !p.isBot).forEach(p => {
                friendNotifier.setUserInGame(p.id, false);
                // Комната закрыта — запись ребджойна больше не нужна,
                // иначе отключившийся игрок останется заблокирован для новых игр
                clearRejoinTimer(p.id);
            });
        }
    }
}

module.exports = {
    UNICODE_POOL, VALID_GRID_SIZES, VALID_DIFFICULTIES,
    MAX_ROOM_ID_LEN, MAX_ROOMS, REJOIN_TIMEOUT,
    JOIN_COOLDOWN_MS, SPECTATE_COOLDOWN_MS, CREATE_ROOM_COOLDOWN_MS,
    rejoinableRooms, botRoomCreating,
    clearCooldownCleanup,
    shuffleArray, generateDeck, pickUnicodeEmojis,
    generateRoomId, validateCategory, getCategoryEmojis, getPlayerStats,
    isUserInAnyRoom, clearRejoinTimer, getRejoinInfo, closeRoom,
};
