// Рейтинговая система (Elo) для PvP-матчей Metro Memory.
// База 1500, K=24 (первые 10 матчей — калибровка с K=40).
// Серии побед/поражений усиливают дельту (+10% за шаг, кап +25%).
// Повторный соперник в течение 3 часов — эффект матча ×0.25 (анти-фарм).
// Бот-матчи рейтинг не трогают вовсе; матчи с админом «вне конкурса».
//
// Пер-игровые рейтинги: у каждой соревновательной игры свой Elo. «Память»
// хранит его исторически в колонках users.rating* (NULL/undefined gameType =
// память — поведение прежнее), остальные игры — в user_game_ratings
// (миграция 009). Общий рейтинг (бейдж в хедере, глобальный топ) —
// вычисляемое средневзвешенное по числу матчей значение пер-игровых.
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
//
// gameType — какая игра сыграла матч: 'memory'/undefined → колонки users
// (историческое хранение, поведение прежнее); остальное → user_game_ratings.
async function applyMatchInTx(tx, p1Id, p1Score, p2Id, p2Score, gameType) {
    if (!isCoreRating(gameType)) return applyPerGameMatchInTx(tx, gameType, p1Id, p1Score, p2Id, p2Score);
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
        const c = _eloCalc(pl.row, pl.opp, pl.score, pl.oppScore, farmApplied);
        // Пик обновляем готовым значением: скалярная MAX(a,b) в SQL —
        // диалект SQLite, MariaDB принимает только агрегатную MAX,
        // из-за чего весь UPDATE (и транзакция) падал с ошибкой синтаксиса
        await tx.run(
            `UPDATE users SET rating = ?, rating_games = rating_games + 1,
                rating_win_streak = ?, rating_loss_streak = ?,
                peak_rating = ?
             WHERE id = ?`,
            [c.newRating, c.newW, c.newL, c.newPeak, pl.row.id]
        );
        await tx.run(
            'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            [pl.row.id, pl.opp.id, c.realDelta, c.newRating, RESULT_LABEL[c.s], now]
        );
        out[String(pl.row.id)] = c.outRow;
    }
    return { farmApplied, players: out };
}

// Пер-игровой Elo (user_game_ratings): та же математика, другое хранилище.
// Строки участников создаются на первом рейтинговом матче (INSERT IGNORE
// сериализует два параллельных «первых матча» на одном игроке — затем оба
// читают строку под FOR UPDATE).
async function applyPerGameMatchInTx(tx, gameType, p1Id, p1Score, p2Id, p2Score) {
    if (!p1Id || !p2Id || p1Id === 'bot_cpu' || p2Id === 'bot_cpu') return null;
    // Админ-чек ДО создания строк: админ вне конкурса — строки per-game
    // рейтинга ему не нужны. Оба участника должны существовать в users
    const admRows = await tx.all('SELECT id, is_admin FROM users WHERE id IN (?, ?)', [p1Id, p2Id]);
    if (!admRows || admRows.length < 2) return null;
    if (admRows.some(r => Number(r.is_admin) === 1)) return { skipped: true };
    await tx.run('INSERT IGNORE INTO user_game_ratings (user_id, game_type) VALUES (?, ?)', [p1Id, gameType]);
    await tx.run('INSERT IGNORE INTO user_game_ratings (user_id, game_type) VALUES (?, ?)', [p2Id, gameType]);
    const sel = `SELECT g.user_id AS id, g.rating, g.rating_games,
            g.rating_win_streak AS wstreak, g.rating_loss_streak AS lstreak,
            g.peak_rating AS peak, u.is_admin
         FROM user_game_ratings g JOIN users u ON u.id = g.user_id
         WHERE (g.user_id = ? AND g.game_type = ?) OR (g.user_id = ? AND g.game_type = ?)
         ORDER BY g.user_id FOR UPDATE`;
    const rows = await tx.all(sel, [p1Id, gameType, p2Id, gameType]);
    const byId = {};
    (rows || []).forEach(r => { byId[String(r.id)] = r; });
    const P1 = byId[String(p1Id)], P2 = byId[String(p2Id)];
    if (!P1 || !P2) return null;
    // (админ отсеян выше, до создания строк)

    // Анти-фарм в рамках ОДНОЙ игры: фильтр по game_type (у core-пути записи
    // NULL — память; пер-игровые не должны усиливать анти-фарм друг друга)
    let farmApplied = false;
    try {
        const cutoff = Date.now() - FARM_WINDOW_MS;
        const farmRow = await tx.get(
            'SELECT id FROM rating_history WHERE created_at > ? AND game_type = ? AND ((user_id = ? AND opponent_id = ?) OR (user_id = ? AND opponent_id = ?)) LIMIT 1',
            [cutoff, gameType, P1.id, P2.id, P2.id, P1.id]
        );
        farmApplied = !!farmRow;
    } catch (e2) {
        logger.warn({ err: e2 }, 'per-game rating farm-check failed');
    }
    const players = [
        { row: P1, score: p1Score, oppScore: p2Score, opp: P2 },
        { row: P2, score: p2Score, oppScore: p1Score, opp: P1 },
    ];
    const out = {};
    const now = Date.now();
    for (const pl of players) {
        const c = _eloCalc(pl.row, pl.opp, pl.score, pl.oppScore, farmApplied);
        await tx.run(
            `UPDATE user_game_ratings SET rating = ?, rating_games = rating_games + 1,
                rating_win_streak = ?, rating_loss_streak = ?, peak_rating = ?, updated_at = ?
             WHERE user_id = ? AND game_type = ?`,
            [c.newRating, c.newW, c.newL, c.newPeak, now, pl.row.id, gameType]
        );
        await tx.run(
            'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at, game_type) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [pl.row.id, pl.opp.id, c.realDelta, c.newRating, RESULT_LABEL[c.s], now, gameType]
        );
        out[String(pl.row.id)] = c.outRow;
    }
    return { farmApplied, players: out };
}

// Чистая математика Elo для одного участника (без записи в хранилище) —
// общая для core-пути (users) и пер-игрового (user_game_ratings).
// Счёт соперника берём из явно переданного oppScore: pl.opp — строка БД,
// поля score у неё нет (раньше сравнение с undefined делало проигравшими ОБОИХ)
function _eloCalc(row, opp, score, oppScore, farmApplied) {
    const s = score > oppScore ? 1 : (score === oppScore ? 0.5 : 0);
    const win = s === 1, loss = s === 0;
    // Серия учитывается ПОСЛЕ текущего матча: победа при
    // серии 2 даёт ×1.1, при серии 3 — ×1.2, с 4-й — кап ×1.25
    const newW = win ? row.wstreak + 1 : 0;
    const newL = loss ? row.lstreak + 1 : 0;
    const streakLen = win ? newW : (loss ? newL : 0);
    const mult = (win || loss) ? _streakMult(streakLen) : 1;
    const K = _kFactor(row.rating_games);
    const exp = _expected(row.rating, opp.rating);
    let delta = Math.round(K * mult * (farmApplied ? FARM_MULT : 1) * (s - exp));
    // Победа/поражение не должны исчезать из-за округления
    if (delta === 0 && win) delta = 1;
    if (delta === 0 && loss) delta = -1;
    const newRating = Math.max(MIN_RATING, row.rating + delta);
    const realDelta = newRating - row.rating;
    const newPeak = Math.max(row.peak, newRating);
    const lg = getLeague(newRating);
    const outRow = {
        old: row.rating,
        new: newRating,
        delta: realDelta,
        winStreak: newW,
        leagueKey: lg.key,
        leagueEmoji: lg.emoji,
    };
    // Пересечение границы лиг — клиент покажет поздравление/понижение
    const oldLg = getLeague(row.rating);
    if (oldLg.key !== lg.key) {
        outRow.leagueChanged = {
            direction: newRating > row.rating ? 'up' : 'down',
            from: { key: oldLg.key, emoji: oldLg.emoji },
            to: { key: lg.key, emoji: lg.emoji },
        };
    }
    return { s, newW, newL, newRating, realDelta, newPeak, outRow };
}

// Рейтинг памяти (NULL gameType) живёт в users; остальные — per-game
function isCoreRating(gameType) {
    return !gameType || gameType === 'memory';
}

// Применяет результат PvP-матча к обоим игрокам атомарно (транзакция):
// обновляет rating/серии/peak и пишет две записи в rating_history.
// callback(err, result), где result = { farmApplied, players: { [id]: {...} } }
// или { skipped: true }, если матч нерейтинговый (админ/нет пользователя).
// gameType — опционально: игра матча (по умолчанию «Память»).
function applyMatch(p1Id, p1Score, p2Id, p2Score, callback, gameType) {
    db.transaction(tx => applyMatchInTx(tx, p1Id, p1Score, p2Id, p2Score, gameType))
        .then(res => callback(null, res))
        .catch(e3 => {
            logger.warn({ err: e3 }, 'rating applyMatch failed');
            callback(e3, null);
        });
}

// Абандон живого PvP-матча = поражение покидавшего (полный K, без фарм-множителя).
// Соперник ничего не получает — иначе согласованный дисконнект фармил бы рейтинг.
// gameType — опционально (совместимость: старые вызовы (…, callback) = память).
function applyAbandonLoss(leaverId, opponentId, a, b) {
    const gameType = typeof a === 'function' ? null : a;
    const callback = typeof a === 'function' ? a : b;
    if (!leaverId || leaverId === 'bot_cpu') return callback(null, null);
    if (!isCoreRating(gameType)) return applyPerGameAbandonLoss(leaverId, opponentId, gameType, callback);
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

// Пер-игровой абандон-луз: та же математика, хранилище — user_game_ratings
function applyPerGameAbandonLoss(leaverId, opponentId, gameType, callback) {
    db.transaction(async (tx) => {
        // Админ-чек ДО создания строк: админ вне конкурса — строку не создаём;
        // лузер должен существовать в users
        const admRows = await tx.all('SELECT id, is_admin FROM users WHERE id IN (?, ?)', [leaverId, opponentId || leaverId]);
        const L0 = (admRows || []).find(r => String(r.id) === String(leaverId));
        if (!L0 || admRows.some(r => Number(r.is_admin) === 1)) return { skipped: true };
        await tx.run('INSERT IGNORE INTO user_game_ratings (user_id, game_type) VALUES (?, ?)', [leaverId, gameType]);
        const sel = `SELECT g.user_id AS id, g.rating, g.rating_games,
                g.rating_loss_streak AS lstreak, u.is_admin
             FROM user_game_ratings g JOIN users u ON u.id = g.user_id
             WHERE g.user_id IN (?, ?) AND g.game_type = ?
             ORDER BY g.user_id FOR UPDATE`;
        const rows = await tx.all(sel, [leaverId, opponentId || leaverId, gameType]);
        const byId = {};
        (rows || []).forEach(r => { byId[String(r.id)] = r; });
        const L = byId[String(leaverId)];
        const O = opponentId ? byId[String(opponentId)] : null;
        // (админ отсеян выше, до создания строки)
        if (!L) return { skipped: true };
        const K = _kFactor(L.rating_games);
        const exp = O ? _expected(L.rating, O.rating) : 0.5;
        const newL = L.lstreak + 1;
        const delta = -Math.max(1, Math.round(K * _streakMult(newL) * exp));
        const newRating = Math.max(MIN_RATING, L.rating + delta);
        await tx.run(
            'UPDATE user_game_ratings SET rating = ?, rating_games = rating_games + 1, rating_win_streak = 0, rating_loss_streak = ?, updated_at = ? WHERE user_id = ? AND game_type = ?',
            [newRating, newL, Date.now(), L.id, gameType]
        );
        await tx.run(
            'INSERT INTO rating_history (user_id, opponent_id, delta, new_rating, result, created_at, game_type) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [L.id, O ? O.id : null, newRating - L.rating, newRating, 'abandon', Date.now(), gameType]
        );
        return {
            old: L.rating, new: newRating, delta: newRating - L.rating,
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
        logger.warn({ err: e2 }, 'per-game rating applyAbandonLoss failed');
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

// Рейтинг пользователя в КОНКРЕТНОЙ игре (оверлей перед матчем): память —
// users, остальные — user_game_ratings. Неигравший в игре — null.
function getPlayerRatingInGame(userId, gameType, callback) {
    if (!userId) return callback(null, null);
    if (isCoreRating(gameType)) return getRatingForUser(userId, callback);
    db.get(
        `SELECT g.rating, g.peak_rating AS peak, g.rating_games AS games, u.is_admin
         FROM user_game_ratings g JOIN users u ON u.id = g.user_id
         WHERE g.user_id = ? AND g.game_type = ?`,
        [userId, gameType],
        (err, row) => {
            if (err || !row || Number(row.is_admin) === 1) return callback(null, null);
            const lg = getLeague(row.rating);
            callback(null, { rating: row.rating, peak: row.peak, games: row.games, leagueKey: lg.key, leagueEmoji: lg.emoji });
        }
    );
}

// ОБЩИЙ рейтинг: средневзвешенное по числу матчей значение пер-игровых
// рейтингов (память — из users с весом rating_games; остальные — из
// user_game_ratings). Ни одной игры → база 1500. Для отображения в
// «статике глобальной» и иконки рейтинга (бейдж лиги в хедере).
function getOverallRating(userId, callback) {
    if (!userId) return callback(null, null);
    db.get(
        `SELECT u.is_admin,
                COALESCE(u.rating, ${BASE_RATING}) AS mem_rating,
                COALESCE(u.rating_games, 0) AS mem_games,
                (SELECT COALESCE(SUM(g.rating * g.rating_games), 0)
                    FROM user_game_ratings g WHERE g.user_id = u.id AND g.rating_games > 0) AS wsum,
                (SELECT COALESCE(SUM(g.rating_games), 0)
                    FROM user_game_ratings g WHERE g.user_id = u.id AND g.rating_games > 0) AS wcnt
         FROM users u WHERE u.id = ?`,
        [userId],
        (err, row) => {
            if (err || !row || Number(row.is_admin) === 1) return callback(null, null);
            const games = Number(row.mem_games) + Number(row.wcnt);
            const rating = games > 0
                ? Math.round((Number(row.mem_games) * Number(row.mem_rating) + Number(row.wsum)) / games)
                : BASE_RATING;
            const lg = getLeague(rating);
            callback(null, { rating, games, leagueKey: lg.key, leagueEmoji: lg.emoji });
        }
    );
}

// Пер-игровые рейтинги для профиля: память всегда (флагманская игра),
// остальные — только если пользователь в них играл
function getPerGameRatings(userId, callback) {
    if (!userId) return callback(null, []);
    db.get(
        `SELECT COALESCE(rating, ${BASE_RATING}) AS rating,
                COALESCE(peak_rating, ${BASE_RATING}) AS peak,
                COALESCE(rating_games, 0) AS games, is_admin
         FROM users WHERE id = ?`,
        [userId],
        (err, u) => {
            if (err || !u || Number(u.is_admin) === 1) return callback(null, []);
            db.all(
                `SELECT game_type, rating, peak_rating AS peak, rating_games AS games
                 FROM user_game_ratings WHERE user_id = ? AND rating_games > 0
                 ORDER BY rating_games DESC`,
                [userId],
                (e2, rows) => {
                    if (e2) return callback(e2, []);
                    const list = [{ gameType: 'memory', rating: Number(u.rating), peak: Number(u.peak), games: Number(u.games) }];
                    (rows || []).forEach(r => list.push({
                        gameType: r.game_type, rating: Number(r.rating), peak: Number(r.peak), games: Number(r.games)
                    }));
                    list.forEach(x => {
                        const lg = getLeague(x.rating);
                        x.leagueKey = lg.key;
                        x.leagueEmoji = lg.emoji;
                    });
                    callback(null, list);
                }
            );
        }
    );
}

// SQL-фрагменты ОБЩЕГО рейтинга для топов/поиска/бейджа: JOIN даёт агрегаты
// пер-игровых рейтингов, выражение — средневзвешенное по числу матчей.
// Алиасы параметризованы: один и тот же запрос нужен с разными алиасами
// (внешний users и подзапрос ранга в /me, /search).
function overallExpr(u = 'u', gr = 'gr') {
    return `CASE WHEN (COALESCE(${u}.rating_games, 0) + COALESCE(${gr}.wcnt, 0)) > 0
        THEN ROUND((COALESCE(${u}.rating_games, 0) * COALESCE(${u}.rating, 1500) + COALESCE(${gr}.wsum, 0))
             / (COALESCE(${u}.rating_games, 0) + COALESCE(${gr}.wcnt, 0)))
        ELSE 1500 END`;
}
function overallPeakExpr(u = 'u', gr = 'gr') {
    return `GREATEST(COALESCE(${u}.peak_rating, 1500), COALESCE(${gr}.maxpeak, 0))`;
}
function overallJoin(u = 'u', gr = 'gr') {
    return `LEFT JOIN (
        SELECT user_id, SUM(rating * rating_games) AS wsum, SUM(rating_games) AS wcnt,
               MAX(peak_rating) AS maxpeak
        FROM user_game_ratings WHERE rating_games > 0 GROUP BY user_id
    ) ${gr} ON ${gr}.user_id = ${u}.id`;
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
    getPlayerRatingInGame,
    getOverallRating,
    getPerGameRatings,
    overallExpr,
    overallPeakExpr,
    overallJoin,
    resetAllRatings,
};
