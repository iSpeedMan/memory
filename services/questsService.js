const db = require('../db');
const { localDateString } = require('../utils/helpers');
const logger = require('../utils/logger');
const { awardAchievement } = require('./achievementService');

// Ежедневные квесты. Дата — локальная (APP_TIMEZONE), смена календарного дня
// создаёт новые строки (уникальный ключ user_id + quest_date + quest_key),
// поэтому отдельный сброс не нужен.
// type:
//   accumulate — progress копится по дельте за игру (партии/победы)
//   max        — progress = максимум по играм (лучшая серия комбо за день)
const QUESTS = [
    {
        key: 'play_games', type: 'accumulate', goal: 3, reward: 10, icon: '🎮',
        name_ru: 'Игровая смена', name_en: 'Game Shift',
        desc_ru: 'Сыграйте 3 партии (с ботом или игроком)',
        desc_en: 'Play 3 games (vs bot or player)'
    },
    {
        key: 'win_games', type: 'accumulate', goal: 1, reward: 15, icon: '🏆',
        name_ru: 'Победа дня', name_en: 'Winner of the Day',
        desc_ru: 'Победите в 1 партии',
        desc_en: 'Win 1 game'
    },
    {
        key: 'combo_master', type: 'max', goal: 3, reward: 10, icon: '💥',
        name_ru: 'Серия искр', name_en: 'Spark Streak',
        desc_ru: 'Соберите серию из 3 совпадений подряд',
        desc_en: 'Match 3 pairs in a row'
    },
];

function todayStr() {
    return localDateString();
}

function getQuest(key) {
    return QUESTS.find(q => q.key === key) || null;
}

/**
 * Инкремент прогресса по итогам одной завершённой игры.
 * ctx: { isWinner: boolean, maxCombo: number } — maxCombo персональный
 * (лучшее комбо именно этого игрока в этой партии).
 */
function updateProgress(userId, ctx, io) {
    if (!userId) return;
    const date = todayStr();
    const updates = [{ quest: getQuest('play_games'), value: 1 }];
    if (ctx && ctx.isWinner) updates.push({ quest: getQuest('win_games'), value: 1 });
    if (ctx && ctx.maxCombo > 0) updates.push({ quest: getQuest('combo_master'), value: ctx.maxCombo });

    updates.forEach(({ quest, value }) => {
        if (!quest || !(value > 0)) return;
        let sql;
        if (db.type === 'mysql') {
            sql = quest.type === 'max'
                ? 'INSERT INTO user_quests (user_id, quest_date, quest_key, progress) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE progress = GREATEST(progress, VALUES(progress))'
                : 'INSERT INTO user_quests (user_id, quest_date, quest_key, progress) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE progress = progress + VALUES(progress)';
        } else {
            sql = quest.type === 'max'
                ? 'INSERT INTO user_quests (user_id, quest_date, quest_key, progress) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, quest_date, quest_key) DO UPDATE SET progress = MAX(progress, excluded.progress)'
                : 'INSERT INTO user_quests (user_id, quest_date, quest_key, progress) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, quest_date, quest_key) DO UPDATE SET progress = progress + excluded.progress';
        }
        db.run(sql, [userId, date, quest.key, value], (err) => {
            if (err) logger.warn({ err, userId, quest: quest.key }, 'quest progress update failed');
        });
    });
}

function getStatus(userId, callback) {
    const date = todayStr();
    db.all('SELECT quest_key, progress, claimed FROM user_quests WHERE user_id = ? AND quest_date = ?', [userId, date], (err, rows) => {
        if (err) return callback(err);
        const map = new Map((rows || []).map(r => [r.quest_key, r]));
        callback(null, {
            date,
            quests: QUESTS.map(q => {
                const row = map.get(q.key);
                const progress = Math.min(row ? (row.progress || 0) : 0, q.goal);
                return {
                    key: q.key,
                    icon: q.icon,
                    goal: q.goal,
                    reward: q.reward,
                    name_ru: q.name_ru, name_en: q.name_en,
                    desc_ru: q.desc_ru, desc_en: q.desc_en,
                    progress,
                    claimed: !!(row && row.claimed),
                    done: progress >= q.goal
                };
            })
        });
    });
}

/**
 * Забрать награду за выполненный квест. Атомарность: перевод claimed 0→1
 * конкурентным UPDATE — двойное начисление исключено даже при гонке
 * двух вкладок.
 */
function claim(userId, questKey, io, callback) {
    const quest = getQuest(questKey);
    if (!quest) return callback(null, { ok: false, reason: 'invalid_quest' });
    const date = todayStr();

    db.transaction(async (tx) => {
        const row = await tx.get(
            'SELECT progress, claimed FROM user_quests WHERE user_id = ? AND quest_date = ? AND quest_key = ?',
            [userId, date, questKey]
        );
        if (!row || (row.progress || 0) < quest.goal) return { ok: false, reason: 'not_completed' };
        if (row.claimed) return { ok: false, reason: 'already_claimed' };

        const upd = await tx.run(
            'UPDATE user_quests SET claimed = 1 WHERE user_id = ? AND quest_date = ? AND quest_key = ? AND claimed = 0',
            [userId, date, questKey]
        );
        if (upd.changes !== 1) return { ok: false, reason: 'already_claimed' };

        const res = await tx.run('UPDATE users SET coins = COALESCE(coins, 0) + ? WHERE id = ?', [quest.reward, userId]);
        if (res.changes !== 1) throw new Error('quest_user_not_found');
        const bal = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
        return { ok: true, reward: quest.reward, balance: bal ? (bal.coins || 0) : 0 };
    }).then(result => {
        if (result.ok && io) {
            io.to('user_' + userId).emit('coinsUpdate', {
                coins: result.balance,
                delta: result.reward,
                reason: 'daily_quest_' + questKey
            });
            // Социальное достижение: первая забранная награда за квест
            awardAchievement(userId, 'quest_rookie', io);
        }
        callback(null, result);
    }).catch(err => {
        logger.warn({ err, userId, questKey }, 'quest claim failed');
        callback(null, { ok: false, reason: 'db_error' });
    });
}

module.exports = { updateProgress, getStatus, claim, QUESTS };
