const db = require('../db');
const logger = require('../utils/logger');
const { localDateString } = require('../utils/helpers');

function getCoins(userId, cb) {
    db.get('SELECT coins FROM users WHERE id = ?', [userId], (err, row) => {
        cb(err, row ? (row.coins || 0) : 0);
    });
}

// Начисление атомарно: UPDATE и чтение нового баланса выполняются в одной
// транзакции, поэтому параллельные начисления не теряются и в событии
// coinsUpdate уходит актуальный баланс.
function awardCoins(userId, amount, io, reason) {
    if (!userId || userId === 'bot_cpu' || !Number.isFinite(amount) || amount <= 0) return;
    db.transaction(async (tx) => {
        await tx.run('UPDATE users SET coins = COALESCE(coins, 0) + ? WHERE id = ?', [amount, userId]);
        const row = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
        return row ? (row.coins || 0) : 0;
    }).then(balance => {
        if (io) io.to('user_' + userId).emit('coinsUpdate', { coins: balance, delta: amount, reason: reason || 'game' });
    }).catch(err => {
        logger.warn({ err, userId, amount, reason }, 'awardCoins failed');
    });
}

// Списание атомарно: условие WHERE гарантирует, что баланс не уйдёт в минус
// при параллельных списаниях; новый баланс читается внутри транзакции.
function spendCoins(userId, amount, cb) {
    if (!userId || userId === 'bot_cpu' || !Number.isFinite(amount) || amount <= 0) {
        return cb(null, { ok: false, reason: 'invalid' });
    }
    db.transaction(async (tx) => {
        const update = await tx.run(
            'UPDATE users SET coins = coins - ? WHERE id = ? AND COALESCE(coins, 0) >= ?',
            [amount, userId, amount]
        );
        if (update.changes !== 1) return { ok: false, reason: 'not_enough' };
        const row = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
        return { ok: true, newBalance: row ? (row.coins || 0) : 0 };
    }).then(result => cb(null, result))
      .catch(err => cb(err, { ok: false, reason: 'db_error' }));
}

function checkAndAwardDailyBonus(userId, io, cb) {
    if (!userId || userId === 'bot_cpu') return cb && cb(false);
    // Дата в часовом поясе приложения (APP_TIMEZONE), а не в UTC —
    // «новый день» наступает в местную полночь.
    const today = localDateString();
    const yesterday = localDateString(new Date(Date.now() - 86400000));
    db.transaction(async (tx) => {
        const row = await tx.get('SELECT last_daily_bonus, daily_streak FROM users WHERE id = ?', [userId]);
        if (!row || row.last_daily_bonus === today) return { claimed: false };
        const streak = row.last_daily_bonus === yesterday ? (row.daily_streak || 0) + 1 : 1;
        const update = await tx.run(
            'UPDATE users SET last_daily_bonus = ?, daily_streak = ?, coins = COALESCE(coins, 0) + ? WHERE id = ? AND (last_daily_bonus IS NULL OR last_daily_bonus <> ?)',
            [today, streak, 20, userId, today]
        );
        if (update.changes !== 1) return { claimed: false };
        const balance = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
        return { claimed: true, coins: balance?.coins || 0, streak };
    }).then(result => {
        if (!result.claimed) return cb && cb(false);
        if (io) io.to('user_' + userId).emit('coinsUpdate', { coins: result.coins, delta: 20, reason: 'daily_bonus' });
        const { awardDailyAchievements } = require('./achievementService');
        awardDailyAchievements(userId, result.streak, io)
            .then(() => cb && cb(true))
            .catch(() => cb && cb(true));
    }).catch(() => cb && cb(false));
}

module.exports = { getCoins, awardCoins, spendCoins, checkAndAwardDailyBonus };
