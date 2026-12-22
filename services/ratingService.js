// Рейтинговая система (Elo) для PvP-матчей Metro Memory.
// База 1500, K=24 (первые 10 матчей — калибровка с K=40).
// Серии побед/поражений усиливают дельту (+10% за шаг, кап +25%).
// Повторный соперник в течение 3 часов — эффект матча ×0.25 (анти-фарм).
// Бот-матчи рейтинг не трогают вовсе; матчи с админом «вне конкурса».
'use strict';

const db = require('../db');
const logger = require('../utils/logger');

const BASE_RATING = 1500;
const MIN_RATING = 100;
const K_BASE = 24;
const K_PLACEMENT = 40;
const PLACEMENT_GAMES = 10;
const FARM_WINDOW_MS = 3 * 60 * 60 * 1000; // 3 часа
const FARM_MULT = 0.25;
const STREAK_STEP = 0.10;
const STREAK_CAP = 0.25;

// Лестница лиг: шаг 100 очков, старт (1500) — «Диспетчер».
// Названия локализуются на клиенте по ключу (league_*).
const LEAGUES = [
    { key: 'league_passenger',      emoji: '🎫', min: -Infinity, max: 1099 },
    { key: 'league_conductor',      emoji: '🎟️', min: 1100, max: 1199 },
    { key: 'league_trainee',        emoji: '🧹', min: 1200, max: 1299 },
    { key: 'league_assistant',      emoji: '🚉', min: 1300, max: 1399 },
    { key: 'league_driver',         emoji: '🚇', min: 1400, max: 1499 },
    { key: 'league_dispatcher',     emoji: '🎛️', min: 1500, max: 1599 },
    { key: 'league_station_master', emoji: '🏢', min: 1600, max: 1699 },
    { key: 'league_director',       emoji: '🏛️', min: 1700, max: 1799 },
    { key: 'league_legend',         emoji: '👑', min: 1800, max: Infinity },
];

function getLeague(rating) {
    const r = Number(rating) || BASE_RATING;
    return LEAGUES.find(l => r >= l.min && r <= l.max) || LEAGUES[0];
}

// Ожидаемый результат: 1 — уверенная победа, 0.5 — равный соперник
function _expected(my, opp) {
    return 1 / (1 + Math.pow(10, (opp - my) / 400));
}

// Множитель серии: 1-я игра серии ×1.0, далее +10% за шаг, максимум ×1.25
function _streakMult(len) {
    if (len <= 1) return 1;
    return 1 + Math.min(STREAK_CAP, STREAK_STEP * (len - 1));
}

function _kFactor(games) {
    return games < PLACEMENT_GAMES ? K_PLACEMENT : K_BASE;
}

const RESULT_LABEL = { 1: 'win', 0.5: 'draw', 0: 'loss' };

// Ядро Elo на ПЕРЕДАННОЙ транзакции: applyMatch оборачивает его в
// db.transaction, а общий финиш матча (gameHistory.addGameResult) зовёт
// напрямую — тогда история матча, награды, Elo, серии и лидерборд фиксируются
// одним коммитом (аудит P2: согласованность завершения матча).
// Возвращает null (участник не найден), { skipped: true } (админ — вне конкурса)
// или { farmApplied, players: { [id]: {...} } }.
async function applyMatchInTx(tx, p1Id, p1Score, p2Id, p2Score) {
    if (!p1Id || !p2Id || p1Id === 'bot_cpu' || p2Id === 'bot_cpu') return null;
    const sel = `SELECT id, username, is_admin,
            COALESCE(rating, ${BASE_RATING}) AS rating,
            COALESCE(rating_games, 0) AS rating_games,
            COALESCE(rating_win_streak, 0) AS wstreak,
            COALESCE(rating_loss_streak, 0) AS lstreak,
            COALESCE(peak_rating, ${BASE_RATING}) AS peak
         FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE`;
    // FOR UPDATE блокирует строки участников до коммита, параллельный матч
    // с тем же игроком ждёт и считает дельту от УЖЕ обновлённого рейтинга.
    // Раньше оба матча читали старое значение вне транзакции, и последний
    // записавший затирал дельту первого (потерянное обновление). ORDER BY id
    // фиксирует порядок блокировки — два параллельных матча не могут
    // мёртвлоковаться.
    const rows = await tx.all(sel, [p1Id, p2Id]);
    const byId = {};
    (rows || []).forEach(r => { byId[String(r.id)] = r; });
    const P1 = byId[String(p1Id)], P2 = byId[String(p2Id)];
    if (!P1 || !P2) return null;
    // Админ-аккаунт вне конкурса: матч с ним не меняет рейтинг никому
    if (Number(P1.is_admin) === 1 || Number(P2.is_admin) === 1) {
        return { skipped: true };
    }

    // Анти-фарм: эта же пара уже играла рейтинговый матч за последние 3 часа.
    // Проверка внутри транзакции — история согласована с блокированными
    // рейтингами. Сбой проверки (как и раньше) не срывает матч: просто без
    // фарм-множителя.
    let farmApplied = false;
    try {
        const cutoff = Date.now() - FARM_WINDOW_MS;
        const farmRow = await tx.get(
            'SELECT id FROM rating_history WHERE created_at > ? AND ((user_id = ? AND opponent_id = ?) OR (user_id = ? AND opponent_id = ?)) LIMIT 1',
            [cutoff, P1.id, P2.id, P2.id, P1.id]
        );
        farmApplied = !!farmRow;
    } catch (e2) {
        logger.warn({ err: e2 }, 'rating farm-check failed');
    }
    const players = [
        { row: P1, score: p1Score, oppScore: p2Score, opp: P2 },
        { row: P2, score: p2Score, oppScore: p1Score, opp: P1 },
    ];
    const out = {};
    const now = Date.now();
    for (const pl of players) {
        // Счёт соперника берём из явно переданного oppScore:
        // pl.opp — строка users из БД, поля score у неё нет
        // (раньше сравнение с undefined делало проигравшими ОБОИХ)
        const s = pl.score > pl.oppScore ? 1 : (pl.score === pl.oppScore ? 0.5 : 0);
        const win = s === 1, loss = s === 0;
        // Серия учитывается ПОСЛЕ текущего матча: победа при
        // серии 2 даёт ×1.1, при серии 3 — ×1.2, с 4-й — кап ×1.25
        const newW = win ? pl.row.wstreak + 1 : 0;
        const newL = loss ? pl.row.lstreak + 1 : 0;
        const streakLen = win ? newW : (loss ? newL : 0);
        const mult = (win || loss) ? _streakMult(streakLen) : 1;
        const K = _kFactor(pl.row.rating_games);
        const exp = _expected(pl.row.rating, pl.opp.rating);
        let delta = Math.round(K * mult * (farmApplied ? FARM_MULT : 1) * (s - exp));
        // Победа/поражение не должны исчезать из-за округления
        if (delta === 0 && win) delta = 1;
        if (delta === 0 && loss) delta = -1;
        const newRating = Math.max(MIN_RATING, pl.row.rating + delta);
        const realDelta = newRating - pl.row.rating;
        // Пик обновляем готовым значением: скалярная MAX(a,b) в SQL —
        // диалект SQLite, MariaDB принимает только агрегатную MAX,
        // из-за чего весь UPDATE (и транзакция) падал с ошибкой синтаксиса
        const newPeak = Math.max(pl.row.peak, newRating);
        await tx.run(
            `UPDATE users SET rating = ?, rating_games = rating_games + 1,
                rating_win_streak = ?, rating_loss_streak = ?,
                peak_rating = ?
             WHERE id = ?`,
            [newRating, newW, newL, newPeak, pl.row.id]
        );
        await tx.run(
            'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            [pl.row.id, pl.opp.id, realDelta, newRating, RESULT_LABEL[s], now]
        );
        const lg = getLeague(newRating);
        const outRow = {
            old: pl.row.rating,
            new: newRating,
            delta: realDelta,
            winStreak: newW,
            leagueKey: lg.key,
            leagueEmoji: lg.emoji,
        };
        // Пересечение границы лиг — клиент покажет поздравление/понижение
        const oldLg = getLeague(pl.row.rating);
        if (oldLg.key !== lg.key) {
            outRow.leagueChanged = {
                direction: newRating > pl.row.rating ? 'up' : 'down',
                from: { key: oldLg.key, emoji: oldLg.emoji },
                to: { key: lg.key, emoji: lg.emoji },
            };
        }
        out[String(pl.row.id)] = outRow;
    }
    return { farmApplied, players: out };
}

// Применяет результат PvP-матча к обоим игрокам атомарно (транзакция):
// обновляет rating/серии/peak и пишет две записи в rating_history.
// callback(err, result), где result = { farmApplied, players: { [id]: {...} } }
// или { skipped: true }, если матч нерейтинговый (админ/нет пользователя).
function applyMatch(p1Id, p1Score, p2Id, p2Score, callback) {
    db.transaction(tx => applyMatchInTx(tx, p1Id, p1Score, p2Id, p2Score))
        .then(res => callback(null, res))
        .catch(e3 => {
            logger.warn({ err: e3 }, 'rating applyMatch failed');
            callback(e3, null);
        });
}

// Абандон живого PvP-матча = поражение покидавшего (полный K, без фарм-множителя).
// Соперник ничего не получает — иначе согласованный дисконнект фармил бы рейтинг.
function applyAbandonLoss(leaverId, opponentId, callback) {
    if (!leaverId || leaverId === 'bot_cpu') return callback(null, null);
    const sel = `SELECT id, is_admin,
            COALESCE(rating, ${BASE_RATING}) AS rating,
            COALESCE(rating_games, 0) AS rating_games,
            COALESCE(rating_loss_streak, 0) AS lstreak
         FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE`;
    // Та же схема, что и applyMatch (этап 2.5): чтение под FOR UPDATE внутри
    // транзакции, порядок блокировки по возрастанию id — параллельный матч
    // или абандон с тем же участником видит обновлённый рейтинг
    db.transaction(async (tx) => {
        const rows = await tx.all(sel, [leaverId, opponentId || leaverId]);
        const byId = {};
        (rows || []).forEach(r => { byId[String(r.id)] = r; });
        const L = byId[String(leaverId)];
        const O = opponentId ? byId[String(opponentId)] : null;
        if (!L || Number(L.is_admin) === 1 || (O && Number(O.is_admin) === 1)) {
            return { skipped: true };
        }
        const K = _kFactor(L.rating_games);
        const exp = O ? _expected(L.rating, O.rating) : 0.5;
        const newL = L.lstreak + 1;
        const delta = -Math.max(1, Math.round(K * _streakMult(newL) * exp));
        const newRating = Math.max(MIN_RATING, L.rating + delta);
        await tx.run(
            'UPDATE users SET rating = ?, rating_games = rating_games + 1, rating_win_streak = 0, rating_loss_streak = ? WHERE id = ?',
            [newRating, newL, L.id]
        );
        await tx.run(
            'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            [L.id, O ? O.id : null, newRating - L.rating, newRating, 'abandon', Date.now()]
        );
        return {
            old: L.rating, new: newRating, delta: newRating - L.rating,
            // Лига могла смениться вниз — клиент покажет тост
            leagueChanged: (() => {
                const oldLg = getLeague(L.rating);
                const newLg = getLeague(newRating);
                if (oldLg.key === newLg.key) return null;
                return {
                    direction: 'down',
                    from: { key: oldLg.key, emoji: oldLg.emoji },
                    to: { key: newLg.key, emoji: newLg.emoji },
                };
            })(),
        };
    }).then(res => callback(null, res)).catch(e2 => {
        logger.warn({ err: e2 }, 'rating applyAbandonLoss failed');
        callback(e2, null);
    });
}

// Рейтинг конкретного пользователя (null для админа — он вне рейтинга)
function getRatingForUser(userId, callback) {
    if (!userId) return callback(null, null);
    db.get(
        `SELECT COALESCE(rating, ${BASE_RATING}) AS rating,
                COALESCE(peak_rating, ${BASE_RATING}) AS peak,
                COALESCE(rating_games, 0) AS games, is_admin
         FROM users WHERE id = ?`,
        [userId],
        (err, row) => {
            if (err || !row || Number(row.is_admin) === 1) return callback(null, null);
            const lg = getLeague(row.rating);
            callback(null, { rating: row.rating, peak: row.peak, games: row.games, leagueKey: lg.key, leagueEmoji: lg.emoji });
        }
    );
}

// Полный сброс: рейтинг всех игроков (кроме админа) становится 1500,
// серии и счётчик калибровки обнуляются. peak_rating остаётся личным рекордом.
function resetAllRatings(callback) {
    db.transaction(async (tx) => {
        await tx.run(
            'UPDATE users SET rating = ?, rating_games = 0, rating_win_streak = 0, rating_loss_streak = 0 WHERE is_admin = 0',
            [BASE_RATING]
        );
        return true;
    }).then(() => callback(null)).catch(err => callback(err));
}

module.exports = {
    BASE_RATING,
    MIN_RATING,
    K_BASE,
    K_PLACEMENT,
    PLACEMENT_GAMES,
    FARM_WINDOW_MS,
    FARM_MULT,
    STREAK_STEP,
    STREAK_CAP,
    LEAGUES,
    getLeague,
    applyMatch,
    applyMatchInTx,
    applyAbandonLoss,
    getRatingForUser,
    resetAllRatings,
};
