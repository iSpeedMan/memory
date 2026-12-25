const db = require('../db');
const logger = require('../utils/logger');
const coinsService = require('./coinsService');
const ratingService = require('./ratingService');
const outboxService = require('./outboxService');

// data.rewards — необязательный массив наград [{ userId, amount, reason }],
// начисляемых в той же транзакции, что и запись матча (этап 2.3): краш или
// ошибка между INSERT и начислением больше не теряет награду, а реф
// «game_<id матча>» в журнале coin_awards исключает повторное начисление.
//
// data.rating — необязательный блок { p1Id, p1Score, p2Id, p2Score } для PvP:
// Elo считается В ТОЙ ЖЕ транзакции (аудит P2 — согласованность финиша).
// Раньше финиш состоял из трёх независимых транзакций (история+награды →
// Elo → серии), и сбой между ними оставлял «рейтинг без истории» или
// «историю без наград». Теперь сбой любого шага откатывает всё разом.
//
// data.leaderboard — необязательный массив [{ userId, score }]: строки
// лидерборда пишутся в той же транзакции (раньше — рассыпанные INSERT'ы
// мимо транзакции).
//
// data.outboxEvents — необязательный массив побочных эффектов матча
// [{ userId, quest: { isWinner, maxCombo }, check: {...} }]: публикуется
// событием match_completed в event_outbox В ЭТОЙ ЖЕ транзакции (аудит 3,
// P2-4). Воркер outboxService доводит квесты/достижения после коммита —
// сбой БД в окне «матч записан, квесты ещё нет» больше не теряет прогресс.
//
// data.finishKey — необязательный exactly-once ключ финиша (аудит 4, P1,
// уникальность — миграция 006). Durable-журнал может повторить попытку
// записи ПОСЛЕ того, как транзакция уже закоммитилась (краш процесса между
// коммитом и снятием строки с журнала). Без ключа это означало бы второй
// матч, повторное начисление монет и Elo; с ключом повтор находит
// существующую игру и возвращает её id без каких-либо начислений.
//
// callback(err, { gameId, coins, ratings, streaks, duplicate? }).
function addGameResult(data, callback) {
    const { player1Id, player2Id, player1Name, player2Name, player1Score, player2Score,
            category, isBotGame, botDifficulty, failedFlips, maxCombo, gridSize,
            rewards, rating, leaderboard, outboxEvents, finishKey } = data;
    // Тип игры — шов смены игры (миграция 008): модуль, сыгравший матч.
    // NULL/undefined трактуются как 'memory' (исторические записи без типа).
    const gameType = data.gameType || 'memory';
    let winnerId = null;
    if (player1Score > player2Score) {
        winnerId = player1Id;
    } else if (!isBotGame && player2Score > player1Score) {
        winnerId = player2Id;
    }

    // Начисления по возрастанию userId: тот же порядок блокировок строк users,
    // что и в Elo (ratingService) — два параллельных финиша не мёртвлокуются
    const sortedRewards = (rewards || []).slice().sort((x, y) => Number(x.userId) - Number(y.userId));

    db.transaction(async (tx) => {
        // Exactly-once (аудит 4, P1): финиш с таким ключом уже записан —
        // это повтор из durable-журнала после краша. Ничего не начисляем
        const dup = finishKey
            ? await tx.get('SELECT id FROM game_history WHERE finish_key = ?', [finishKey])
            : null;
        if (dup) return { gameId: dup.id, coins: [], ratings: null, streaks: {}, duplicate: true };
        const res = await tx.run(
            `INSERT INTO game_history
                (player1_id, player2_id, player1_name, player2_name,
                 player1_score, player2_score, winner_id, category, is_bot_game, bot_difficulty,
                 failed_flips, max_combo, grid_size, finish_key, game_type)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [player1Id, player2Id || null, player1Name, player2Name,
             player1Score, player2Score, winnerId, category, isBotGame ? 1 : 0, botDifficulty || null,
             failedFlips || 0, maxCombo || 0, gridSize || 6, finishKey || null, gameType]
        );
        const gameId = res.lastID;
        const coins = [];
        for (const rw of sortedRewards) {
            const award = await coinsService.awardInTx(tx, rw.userId, rw.amount, rw.reason, 'game_' + gameId);
            if (award.awarded) {
                coins.push({ userId: rw.userId, balance: award.balance, delta: rw.amount, reason: rw.reason || 'game' });
            }
        }
        // Elo в той же транзакции: skipped (админ) и null (нет игрока) —
        // не ошибка, просто без рейтинговых дельт. gameType — какая игра
        // сыграла: память пишет в users, остальные — в user_game_ratings
        let ratings;
        if (rating && rating.p1Id && rating.p2Id) {
            const elo = await ratingService.applyMatchInTx(
                tx, rating.p1Id, rating.p1Score, rating.p2Id, rating.p2Score, gameType
            );
            if (elo && elo.players) ratings = elo.players;
        }
        // Серии побед — тоже в общей транзакции (только для PvP-блока rating:
        // бот-матчи серию не трогают, как и раньше)
        const streaks = rating
            ? await updateWinStreaksInTx(tx, rating.p1Id, rating.p1Score, rating.p2Id, rating.p2Score)
            : {};
        // Лидерборд: строка на игрока на матч. INSERT..SELECT подтягивает
        // username и молча пропускает несуществующих пользователей — FK-безопасно
        for (const lb of (leaderboard || [])) {
            await tx.run(
                'INSERT INTO leaderboard (user_id, username, category, score) SELECT id, username, ?, ? FROM users WHERE id = ?',
                [category, lb.score, lb.userId]
            );
        }
        // Событие побочных эффектов — в общей транзакции финиша: либо и матч,
        // и событие закоммичены, либо откатилось всё разом
        await outboxService.enqueueMatchCompletedInTx(tx, outboxEvents, gameId);
        return { gameId, coins, ratings, streaks };
    }).then(({ gameId, coins, ratings, streaks, duplicate }) => callback(null, { gameId, coins, ratings, streaks, duplicate }))
      .catch(err => {
        logger.warn({ err }, 'gameHistory.addGameResult failed');
        if (callback) callback(err);
      });
}

function getUserHistory(userId, limit, callback) {
    const n = Number.isInteger(limit) && limit > 0 ? limit : 20;
    db.all(
        `SELECT
            id, played_at, category, is_bot_game, bot_difficulty, winner_id, grid_size, game_type,
            CASE WHEN player1_id = ? THEN player2_name ELSE player1_name END AS opponent_name,
            CASE WHEN player1_id = ? THEN player1_score ELSE player2_score END AS my_score,
            CASE WHEN player1_id = ? THEN player2_score ELSE player1_score END AS opp_score
         FROM game_history
         WHERE player1_id = ? OR player2_id = ?
         ORDER BY played_at DESC LIMIT ?`,
        [userId, userId, userId, userId, userId, n],
        callback
    );
}

// PvP-статистика в разрезе игры: без gameType (или 'memory') — только память
// (game_type IS NULL OR 'memory' — исторические строки без типа); конкретная
// игра — только её строки. Совместимость: старые вызовы (userId, cb) = память.
function getUserPvpStats(userId, a, b) {
    const gameType = typeof a === 'function' ? null : a;
    const callback = typeof a === 'function' ? a : b;
    const typeFilter = gameType && gameType !== 'memory'
        ? 'AND game_type = ?'
        : "AND (game_type IS NULL OR game_type = 'memory')";
    const paramsHead = gameType && gameType !== 'memory' ? [gameType] : [];
    db.get(
        `SELECT
            SUM(total) AS total,
            SUM(wins)  AS wins,
            SUM(draws) AS draws,
            SUM(losses) AS losses
         FROM (
             SELECT
                 COUNT(*) AS total,
                 SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
                 SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END) AS draws,
                 SUM(CASE WHEN winner_id IS NOT NULL AND winner_id != ? THEN 1 ELSE 0 END) AS losses
             FROM game_history
             WHERE player1_id = ? AND is_bot_game = 0
                ${typeFilter}
             UNION ALL
             SELECT
                 COUNT(*) AS total,
                 SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
                 SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END) AS draws,
                 SUM(CASE WHEN winner_id IS NOT NULL AND winner_id != ? THEN 1 ELSE 0 END) AS losses
             FROM game_history
             WHERE player2_id = ? AND is_bot_game = 0
                ${typeFilter}
         ) AS agg`,
        [userId, userId, userId, ...paramsHead, userId, userId, userId, ...paramsHead],
        callback
    );
}

function getUserBotStats(userId, callback) {
    db.all(
        `SELECT
            COALESCE(bot_difficulty, 'medium') AS bot_difficulty,
            COUNT(*) AS total,
            SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN player1_score = player2_score THEN 1 ELSE 0 END) AS draws,
            SUM(CASE WHEN winner_id IS NULL AND player1_score < player2_score THEN 1 ELSE 0 END) AS losses
         FROM game_history
         WHERE player1_id = ? AND is_bot_game = 1
         GROUP BY bot_difficulty`,
        [userId, userId],
        callback
    );
}

/**
 * Расширенная статистика: лучшее комбо, любимая категория и winrate
 * по каждой категории (все игры — и с ботом, и PvP).
 */
function getUserExtendedStats(userId, callback) {
    db.all(
        `SELECT
            category,
            COUNT(*) AS total,
            SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END) AS draws,
            MAX(max_combo) AS bestCombo
         FROM game_history
         WHERE player1_id = ? OR player2_id = ?
         GROUP BY category
         ORDER BY total DESC`,
        [userId, userId, userId],
        (err, rows) => {
            if (err) return callback(err);
            // Красивое имя категории (display_name) с фолбэком на ключ —
            // в game_history лежит key_name из room.category
            db.all('SELECT key_name, display_name FROM categories', [], (err2, cats) => {
                const nameMap = new Map((cats || []).map(c => [c.key_name, c.display_name]));
                const categories = (rows || []).map(r => ({
                    category_key: r.category,
                    category: nameMap.get(r.category) || r.category,
                    total: r.total || 0,
                    wins: r.wins || 0,
                    draws: r.draws || 0
                }));
                const bestCombo = (rows || []).reduce((m, r) => {
                    const c = Number(r.bestCombo) || 0;
                    return c > m ? c : m;
                }, 0);
                const favoriteCategory = categories.length ? categories[0].category : null;
                const favoriteCategoryKey = categories.length ? categories[0].category_key : null;
                callback(null, { bestCombo, favoriteCategory, favoriteCategoryKey, categories });
            });
        }
    );
}

// Личные встречи двух игроков (только PvP). gameType — опционально
// (совместимость: (userId, otherId, cb) = память).
function getHeadToHead(userId, otherId, a, b) {
    const gameType = typeof a === 'function' ? null : a;
    const callback = typeof a === 'function' ? a : b;
    const typeFilter = gameType && gameType !== 'memory'
        ? 'AND game_type = ?'
        : "AND (game_type IS NULL OR game_type = 'memory')";
    const params = gameType && gameType !== 'memory' ? [gameType] : [];
    db.get(
        `SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS losses,
            SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END) AS draws
         FROM game_history
         WHERE is_bot_game = 0
           ${typeFilter}
           AND ((player1_id = ? AND player2_id = ?) OR (player1_id = ? AND player2_id = ?))`,
        [userId, otherId, ...params, userId, otherId, otherId, userId],
        (err, row) => {
            if (err) return callback(err);
            callback(null, {
                total:  row?.total  || 0,
                wins:   row?.wins   || 0,
                losses: row?.losses || 0,
                draws:  row?.draws  || 0,
            });
        }
    );
}

// Серия побед (PvP): победа +1, поражение сброс в 0, ничья не меняет.
// Бот-игры серию не трогают вовсе. Ядро работает на переданной транзакции —
// его вызывает общий финиш матча; updateWinStreaks оборачивает его в
// db.transaction. Возвращает map id → текущая серия, чтобы событие gameOver
// сразу показало свежие значения.
async function updateWinStreaksInTx(tx, p1Id, p1Score, p2Id, p2Score) {
    const map = {};
    if (!p1Id || !p2Id || p1Id === 'bot_cpu' || p2Id === 'bot_cpu') return map;
    const upd = [];
    if (p1Score > p2Score) {
        upd.push({ id: p1Id, win: true });
        upd.push({ id: p2Id, win: false });
    } else if (p2Score > p1Score) {
        upd.push({ id: p2Id, win: true });
        upd.push({ id: p1Id, win: false });
    } // ничья: только читаем

    for (const u of upd) {
        if (u.win) {
            // Порядок присваиваний важен: MariaDB вычисляет SET слева направо,
            // и уже присвоенное значение видно следующим предикату. Если
            // сначала инкрементировать win_streak, best_streak посчитается от
            // УЖЕ увеличенного значения и навсегда обгонит реальную серию на 1.
            // Поэтому best_streak фиксируется от старого win_streak.
            await tx.run(
                `UPDATE users SET
                    best_streak = GREATEST(COALESCE(best_streak, 0), COALESCE(win_streak, 0) + 1),
                    win_streak = COALESCE(win_streak, 0) + 1
                 WHERE id = ?`,
                [u.id]
            );
        } else {
            await tx.run('UPDATE users SET win_streak = 0 WHERE id = ?', [u.id]);
        }
    }
    const rows = await tx.all(
        'SELECT id, COALESCE(win_streak, 0) AS streak FROM users WHERE id IN (?, ?)',
        [p1Id, p2Id]
    );
    (rows || []).forEach(r => { map[String(r.id)] = r.streak || 0; });
    return map;
}

function updateWinStreaks(p1Id, p1Score, p2Id, p2Score, callback) {
    db.transaction(tx => updateWinStreaksInTx(tx, p1Id, p1Score, p2Id, p2Score))
        .then(map => callback(null, map))
        .catch(err => callback(err));
}

module.exports = { addGameResult, getUserHistory, getUserPvpStats, getUserBotStats, getUserExtendedStats, getHeadToHead, updateWinStreaks };
