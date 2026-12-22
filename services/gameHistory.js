const db = require('../db');
const logger = require('../utils/logger');
const coinsService = require('./coinsService');

// data.rewards — необязательный массив наград [{ userId, amount, reason }],
// начисляемых в той же транзакции, что и запись матча (этап 2.3): краш или
// ошибка между INSERT и начислением больше не теряет награду, а реф
// «game_<id матча>» в журнале coin_awards исключает повторное начисление.
// callback(err, { gameId, coins }) — coins содержит фактические начисления.
function addGameResult(data, callback) {
    const { player1Id, player2Id, player1Name, player2Name, player1Score, player2Score,
            category, isBotGame, botDifficulty, failedFlips, maxCombo, gridSize, rewards } = data;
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
        const res = await tx.run(
            `INSERT INTO game_history
                (player1_id, player2_id, player1_name, player2_name,
                 player1_score, player2_score, winner_id, category, is_bot_game, bot_difficulty,
                 failed_flips, max_combo, grid_size)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [player1Id, player2Id || null, player1Name, player2Name,
             player1Score, player2Score, winnerId, category, isBotGame ? 1 : 0, botDifficulty || null,
             failedFlips || 0, maxCombo || 0, gridSize || 6]
        );
        const gameId = res.lastID;
        const coins = [];
        for (const rw of sortedRewards) {
            const award = await coinsService.awardInTx(tx, rw.userId, rw.amount, rw.reason, 'game_' + gameId);
            if (award.awarded) {
                coins.push({ userId: rw.userId, balance: award.balance, delta: rw.amount, reason: rw.reason || 'game' });
            }
        }
        return { gameId, coins };
    }).then(({ gameId, coins }) => callback(null, { gameId, coins }))
      .catch(err => {
        logger.warn({ err }, 'gameHistory.addGameResult failed');
        if (callback) callback(err);
      });
}

function getUserHistory(userId, limit, callback) {
    const n = Number.isInteger(limit) && limit > 0 ? limit : 20;
    db.all(
        `SELECT
            id, played_at, category, is_bot_game, bot_difficulty, winner_id, grid_size,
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

function getUserPvpStats(userId, callback) {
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
             UNION ALL
             SELECT
                 COUNT(*) AS total,
                 SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
                 SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END) AS draws,
                 SUM(CASE WHEN winner_id IS NOT NULL AND winner_id != ? THEN 1 ELSE 0 END) AS losses
             FROM game_history
             WHERE player2_id = ? AND is_bot_game = 0
         )`,
        [userId, userId, userId, userId, userId, userId],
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

// Личные встречи двух игроков (только PvP): wins/losses с точки зрения userId
function getHeadToHead(userId, otherId, callback) {
    db.get(
        `SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS wins,
            SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END) AS losses,
            SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END) AS draws
         FROM game_history
         WHERE is_bot_game = 0
           AND ((player1_id = ? AND player2_id = ?) OR (player1_id = ? AND player2_id = ?))`,
        [userId, otherId, userId, otherId, otherId, userId],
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
// Бот-игры серию не трогают вовсе. Возвращает map id → текущая серия,
// чтобы событие gameOver сразу показало свежие значения.
function updateWinStreaks(p1Id, p1Score, p2Id, p2Score, callback) {
    if (!p1Id || !p2Id || p1Id === 'bot_cpu' || p2Id === 'bot_cpu') return callback(null, {});
    const upd = [];
    if (p1Score > p2Score) {
        upd.push({ id: p1Id, win: true });
        upd.push({ id: p2Id, win: false });
    } else if (p2Score > p1Score) {
        upd.push({ id: p2Id, win: true });
        upd.push({ id: p1Id, win: false });
    } // ничья: только читаем

    db.transaction(async (tx) => {
        for (const u of upd) {
            if (u.win) {
                await tx.run(
                    `UPDATE users SET win_streak = COALESCE(win_streak, 0) + 1,
                        best_streak = GREATEST(COALESCE(best_streak, 0), COALESCE(win_streak, 0) + 1)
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
        const map = {};
        (rows || []).forEach(r => { map[String(r.id)] = r.streak || 0; });
        return map;
    }).then(map => callback(null, map)).catch(err => callback(err));
}

module.exports = { addGameResult, getUserHistory, getUserPvpStats, getUserBotStats, getUserExtendedStats, getHeadToHead, updateWinStreaks };
