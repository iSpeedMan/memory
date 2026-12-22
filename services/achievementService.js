const db = require('../db');
const achievementRewards = require('./achievementRewards');
const logger = require('../utils/logger');

const ACHIEVEMENTS = {
    'first_win':       { icon: '🏆', name_ru: 'Первая победа',     name_en: 'First Win',        desc_ru: 'Выиграйте первую PvP игру',               desc_en: 'Win your first PvP game' },
    'winner':          { icon: '🎉', name_ru: 'Победитель',         name_en: 'Winner',            desc_ru: '3 победы в PvP',                          desc_en: 'Win 3 PvP games' },
    'win_streak_3':    { icon: '🔥', name_ru: 'Серия ×3',           name_en: 'Hot Streak',        desc_ru: '3 победы PvP подряд',                     desc_en: '3 PvP wins in a row' },
    'win_streak_5':    { icon: '⚡', name_ru: 'Молния',             name_en: 'Lightning',         desc_ru: '5 побед PvP подряд',                      desc_en: '5 PvP wins in a row' },
    'pvp_champion':    { icon: '🥊', name_ru: 'PvP Чемпион',        name_en: 'PvP Champion',      desc_ru: '10 побед в PvP',                          desc_en: 'Win 10 PvP games' },
    'beat_hard_bot':   { icon: '🤖', name_ru: 'Укротитель ботов',   name_en: 'Bot Slayer',        desc_ru: 'Победите сложного бота',                  desc_en: 'Beat the hard bot' },
    'beat_gm_bot':     { icon: '👑', name_ru: 'Антигроссмейстер',   name_en: 'GM Killer',         desc_ru: 'Победите бота-гроссмейстера',             desc_en: 'Beat the grandmaster bot' },
    'veteran':         { icon: '🎖️', name_ru: 'Ветеран',            name_en: 'Veteran',           desc_ru: 'Сыграйте 10 игр',                         desc_en: 'Play 10 games' },
    'experienced':     { icon: '🏅', name_ru: 'Опытный',            name_en: 'Experienced',       desc_ru: 'Сыграйте 50 игр',                         desc_en: 'Play 50 games' },
    'centurion':       { icon: '⚔️', name_ru: 'Центурион',          name_en: 'Centurion',         desc_ru: 'Сыграйте 100 игр',                        desc_en: 'Play 100 games' },
    'omnivore':        { icon: '🌍', name_ru: 'Всеядный',           name_en: 'Omnivore',          desc_ru: '5 разных категорий',                      desc_en: 'Play 5 different categories' },
    'combo_master':    { icon: '💥', name_ru: 'Мастер комбо',       name_en: 'Combo Master',      desc_ru: 'Достигните множителя ×3',                 desc_en: 'Reach ×3 combo multiplier' },
    'flawless':        { icon: '✨', name_ru: 'Безупречно',         name_en: 'Flawless',          desc_ru: 'Выиграйте игру без единой ошибки',        desc_en: 'Win without any misses' },
    'no_hints_win':    { icon: '🧠', name_ru: 'Интуиция',           name_en: 'Pure Instinct',     desc_ru: 'Выиграйте игру без использования подсказок', desc_en: 'Win a game without using any hints' },
    'big_win':         { icon: '💪', name_ru: 'Разгром',            name_en: 'Landslide',         desc_ru: 'Победите с отрывом 5+ очков',             desc_en: 'Win with a 5+ point lead' },
    'big_board':       { icon: '🗺️', name_ru: 'Большая карта',     name_en: 'Big Board',         desc_ru: 'Завершите игру 8×8',                      desc_en: 'Complete an 8×8 game' },
    'small_board_ace': { icon: '🎯', name_ru: 'Мини-мастер',        name_en: 'Mini Master',       desc_ru: 'Победите в игре 4×4',                     desc_en: 'Win a 4×4 game' },
    'draw_king':       { icon: '🏳️', name_ru: 'Дипломат',           name_en: 'Diplomat',          desc_ru: '3 ничьих в PvP',                          desc_en: 'Get 3 PvP draws' },
    'daily_devotee':   { icon: '☀️', name_ru: 'Каждый день',        name_en: 'Daily Player',      desc_ru: 'Получите ежедневный бонус',               desc_en: 'Claim your daily bonus' },
    'daily_streak_25': { icon: '🔆', name_ru: 'Постоянство',        name_en: 'Dedication',         desc_ru: '25 дней подряд ежедневного входа',        desc_en: '25-day login streak' },
    'daily_streak_50': { icon: '🌟', name_ru: 'Легенда',            name_en: 'Legend',             desc_ru: '50 дней подряд ежедневного входа',        desc_en: '50-day login streak' },
    'unicode_explorer':{ icon: '🌐', name_ru: 'Исследователь',      name_en: 'Unicode Explorer',  desc_ru: 'Сыграйте в категории «Все эмодзи»',       desc_en: 'Play in Unicode category' },
    'local_player':    { icon: '🕹️', name_ru: 'Местный герой',      name_en: 'Local Hero',        desc_ru: 'Завершите первую локальную игру',         desc_en: 'Complete your first local game' },
    // Социальные достижения: друзья, чат, ЛС, подарки, квесты
    'first_friend':      { icon: '🤝', name_ru: 'Первая дружба',    name_en: 'First Friend',      desc_ru: 'Добавьте первого друга',                   desc_en: 'Add your first friend' },
    'friend_5':          { icon: '👥', name_ru: 'Душа компании',    name_en: 'Social Butterfly',  desc_ru: 'Добавьте 5 друзей',                        desc_en: 'Add 5 friends' },
    'chat_voice':        { icon: '💬', name_ru: 'Голос лобби',      name_en: 'Lobby Voice',       desc_ru: 'Отправьте сообщение в общий чат',          desc_en: 'Send a message in lobby chat' },
    'pen_pal':           { icon: '✉️', name_ru: 'Переписка',        name_en: 'Pen Pal',           desc_ru: 'Отправьте личное сообщение другу',         desc_en: 'Send a DM to a friend' },
    'first_gift':        { icon: '🎁', name_ru: 'Первый подарок',   name_en: 'First Gift',        desc_ru: 'Отправьте подарок другу',                  desc_en: 'Send a gift to a friend' },
    'generous_soul':     { icon: '💝', name_ru: 'Щедрая душа',     name_en: 'Generous Soul',     desc_ru: 'Отправьте 5 подарков друзьям',             desc_en: 'Send 5 gifts to friends' },
    'pleasant_surprise': { icon: '🎊', name_ru: 'Приятный сюрприз', name_en: 'Pleasant Surprise', desc_ru: 'Получите подарок от друга',                desc_en: 'Receive a gift from a friend' },
    'quest_rookie':      { icon: '🎯', name_ru: 'Первые шаги',      name_en: 'Quest Rookie',      desc_ru: 'Заберите награду за первый квест',         desc_en: 'Claim your first quest reward' },
};

function getAll() { return ACHIEVEMENTS; }

function hasAchievement(userId, key, callback) {
    db.get('SELECT 1 FROM user_achievements WHERE user_id = ? AND achievement_key = ?', [userId, key], (err, row) => {
        callback(!err && !!row);
    });
}

function awardAchievement(userId, key, io) {
    if (!ACHIEVEMENTS[key]) return;
    const coins = achievementRewards.getReward(key);
    const insertSql = 'INSERT IGNORE INTO user_achievements (user_id, achievement_key) VALUES (?, ?)';

    return db.transaction(async (tx) => {
        const insert = await tx.run(insertSql, [userId, key]);
        if (insert.changes <= 0) return { awarded: false };

        let balance = null;
        if (coins > 0) {
            const update = await tx.run(
                'UPDATE users SET coins = COALESCE(coins, 0) + ? WHERE id = ?',
                [coins, userId]
            );
            if (update.changes !== 1) throw new Error('achievement_user_not_found');
            const row = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
            balance = row ? (row.coins || 0) : 0;
        }
        return { awarded: true, balance };
    }).then(result => {
        if (!result.awarded) return;
        const ach = ACHIEVEMENTS[key];
        if (io) {
            if (coins > 0) {
                io.to('user_' + userId).emit('coinsUpdate', {
                    coins: result.balance,
                    delta: coins,
                    reason: 'achievement_' + key
                });
            }
            io.to(`user_${userId}`).emit('achievementUnlocked', { key, ...ach, coins });
        }
    }).catch(err => {
        logger.warn({ err, userId, key }, 'achievement award failed');
    });
}

function awardAchievementIf(condition, userId, key, io) {
    if (condition) awardAchievement(userId, key, io);
}

function awardDailyAchievements(userId, streak, io) {
    const awards = [awardAchievement(userId, 'daily_devotee', io)];
    if (streak >= 25) awards.push(awardAchievement(userId, 'daily_streak_25', io));
    if (streak >= 50) awards.push(awardAchievement(userId, 'daily_streak_50', io));
    return Promise.all(awards.filter(Boolean));
}

/**
 * Счётчик подарков, отправленных пользователю (по сервис-сообщениям в ЛС).
 * Вызывается ПОСЛЕ успешной вставки gift-заметки, чтобы текущий подарок
 * уже попадал в COUNT. 5 подарков → generous_soul.
 */
function checkGiftCount(userId, io) {
    db.get(
        "SELECT COUNT(*) AS cnt FROM direct_messages WHERE sender_id = ? AND kind = 'gift'",
        [userId],
        (err, row) => {
            if (err || !row) return;
            if (Number(row.cnt) >= 5) awardAchievement(userId, 'generous_soul', io);
        }
    );
}

/**
 * Счётчик принятых дружб (пользователь по обе стороны связи).
 * Вызывается после acceptRequest. 5 друзей → friend_5.
 */
function checkFriendCount(userId, io) {
    db.get(
        "SELECT COUNT(*) AS cnt FROM friends WHERE status = 'accepted' AND (requester_id = ? OR addressee_id = ?)",
        [userId, userId],
        (err, row) => {
            if (err || !row) return;
            if (Number(row.cnt) >= 5) awardAchievement(userId, 'friend_5', io);
        }
    );
}

/**
 * Прогресс по счётным достижениям для полос в профиле.
 * Возвращает { key: { cur, goal } }; достижения-«события» (без прогресса)
 * в карту не попадают. combo_master: множитель ×3 = цепочка из 5 пар.
 */
function getProgress(userId, callback) {
    db.get('SELECT win_streak, daily_streak FROM users WHERE id = ?', [userId], (uErr, user) => {
        if (uErr) return callback(uErr);
        db.get(
            `SELECT
                COUNT(*) AS games,
                SUM(CASE WHEN is_bot_game = 0 AND winner_id = ? THEN 1 ELSE 0 END) AS pvpWins,
                SUM(CASE WHEN is_bot_game = 0 AND winner_id IS NULL THEN 1 ELSE 0 END) AS pvpDraws,
                COUNT(DISTINCT category) AS categories,
                COALESCE(MAX(max_combo), 0) AS bestCombo
             FROM game_history WHERE player1_id = ? OR player2_id = ?`,
            [userId, userId, userId],
            (gErr, g) => {
                if (gErr) return callback(gErr);
                db.get(
                    "SELECT COUNT(*) AS cnt FROM direct_messages WHERE sender_id = ? AND kind = 'gift'",
                    [userId],
                    (dErr, dm) => {
                        if (dErr) return callback(dErr);
                        db.get(
                            "SELECT COUNT(*) AS cnt FROM friends WHERE status = 'accepted' AND (requester_id = ? OR addressee_id = ?)",
                            [userId, userId],
                            (fErr, fr) => {
                                if (fErr) return callback(fErr);
                                const winStreak = Number(user && user.win_streak) || 0;
                                const daily = Number(user && user.daily_streak) || 0;
                                const games = Number(g && g.games) || 0;
                                const pvpWins = Number(g && g.pvpWins) || 0;
                                const pvpDraws = Number(g && g.pvpDraws) || 0;
                                const cats = Number(g && g.categories) || 0;
                                const bestCombo = Number(g && g.bestCombo) || 0;
                                const gifts = Number(dm && dm.cnt) || 0;
                                const friends = Number(fr && fr.cnt) || 0;
                                callback(null, {
                                    first_win:       { cur: Math.min(pvpWins, 1), goal: 1 },
                                    winner:          { cur: Math.min(pvpWins, 3), goal: 3 },
                                    pvp_champion:    { cur: Math.min(pvpWins, 10), goal: 10 },
                                    win_streak_3:    { cur: Math.min(winStreak, 3), goal: 3 },
                                    win_streak_5:    { cur: Math.min(winStreak, 5), goal: 5 },
                                    veteran:         { cur: Math.min(games, 10), goal: 10 },
                                    experienced:     { cur: Math.min(games, 50), goal: 50 },
                                    centurion:       { cur: Math.min(games, 100), goal: 100 },
                                    omnivore:        { cur: Math.min(cats, 5), goal: 5 },
                                    draw_king:       { cur: Math.min(pvpDraws, 3), goal: 3 },
                                    daily_streak_25: { cur: Math.min(daily, 25), goal: 25 },
                                    daily_streak_50: { cur: Math.min(daily, 50), goal: 50 },
                                    combo_master:    { cur: Math.min(bestCombo, 5), goal: 5 },
                                    generous_soul:   { cur: Math.min(gifts, 5), goal: 5 },
                                    friend_5:        { cur: Math.min(friends, 5), goal: 5 },
                                });
                            }
                        );
                    }
                );
            }
        );
    });
}

function getAllWithStatus(userId, callback) {
    db.all('SELECT achievement_key, achieved_at FROM user_achievements WHERE user_id = ?', [userId], (err, rows) => {
        const earned = new Map();
        (rows || []).forEach(r => earned.set(r.achievement_key, r.achieved_at));
        const rewards = achievementRewards.get();
        const result = Object.entries(ACHIEVEMENTS).map(([key, def]) => ({
            key, ...def,
            coins: rewards[key] ?? 0,
            earned: earned.has(key),
            achieved_at: earned.get(key) || null,
        }));
        callback(result);
    });
}

function getUserAchievements(userId, callback) {
    db.all(
        'SELECT achievement_key, achieved_at FROM user_achievements WHERE user_id = ? ORDER BY achieved_at ASC',
        [userId],
        (err, rows) => {
            if (err || !rows) return callback([]);
            const rewards = achievementRewards.get();
            callback(rows.map(r => ({
                key: r.achievement_key,
                achieved_at: r.achieved_at,
                ...(ACHIEVEMENTS[r.achievement_key] || { icon: '?', name_ru: r.achievement_key, name_en: r.achievement_key, desc_ru: '', desc_en: '' }),
                coins: rewards[r.achievement_key] ?? 0,
            })));
        }
    );
}

/**
 * checkAndAward — оптимизированная версия.
 * Вместо 4-5 отдельных запросов к game_history делаем 1-2 батчевых:
 *   1) COUNT(*) + COUNT(DISTINCT category) — за один проход по индексу
 *   2) Общие PvP-счётчики побед/ничьих
 *   3) Последние 10 PvP-игр — только для серий побед
 *
 * checkAndAwardAsync — обещание-ядро для outbox-воркера (аудит 3, P2-4):
 * воркер помечает событие обработанным только после завершения ВСЕХ проверок.
 * Все внутренние операции либо идемпотентны (INSERT IGNORE), либо гасят
 * ошибки внутри, поэтому промис разрешается всегда — повтор безопасен.
 */
function checkAndAwardAsync(userId, gameData, io) {
    if (!userId || userId === 'bot_cpu') return Promise.resolve();
    const { isBotGame, botDifficulty, isWinner, category, maxCombo, failedFlips, gridSize, myScore, oppScore, hintsUsed } = gameData;

    const ops = [];
    const award = (key) => {
        const p = awardAchievement(userId, key, io);
        if (p && typeof p.then === 'function') ops.push(p);
    };
    // Обёртка запроса: промис разрешается после завершения начислений,
    // запускаемых из колбэка (иначе Promise.all не увидит поздние награды)
    const queryAwards = (sql, params, onRow) => new Promise((resolve) => {
        db.get(sql, params, (err, row) => {
            if (err || !row) return resolve();
            Promise.all(onRow(row).filter(Boolean)).then(() => resolve(), () => resolve());
        });
    });

    // Достижения на основе только текущей игры — без обращения к БД
    if (gridSize === 8) award('big_board');
    if (gridSize === 4 && isWinner) award('small_board_ace');
    if (category === 'unicode') award('unicode_explorer');
    if (maxCombo >= 5) award('combo_master');
    if (isWinner && failedFlips === 0) award('flawless');
    if (isWinner && (hintsUsed === 0)) award('no_hints_win');
    if (isWinner && typeof myScore === 'number' && typeof oppScore === 'number' && (myScore - oppScore) >= 5) {
        award('big_win');
    }
    if (isBotGame && isWinner) {
        if (botDifficulty === 'hard') award('beat_hard_bot');
        if (botDifficulty === 'grandmaster') award('beat_gm_bot');
    }

    // Батч 1: общий счётчик игр + кол-во уникальных категорий — один SQL-запрос
    ops.push(queryAwards(
        `SELECT COUNT(*) AS total, COUNT(DISTINCT category) AS cats
         FROM game_history
         WHERE player1_id = ? OR player2_id = ?`,
        [userId, userId],
        (row) => {
            const total = row.total;
            const cats  = row.cats;
            return [
                total >= 10  ? award('veteran') : null,
                total >= 50  ? award('experienced') : null,
                total >= 100 ? award('centurion') : null,
                cats  >= 5   ? award('omnivore') : null,
            ];
        }
    ));

    if (isBotGame) return Promise.all(ops); // дальше только PvP-достижения

    const isDraw = typeof myScore === 'number' && myScore === oppScore;

    // Общие PvP-пороги считаются по всей истории. Нельзя ограничивать их
    // последними 10 играми: старые победы и ничьи должны сохраняться навсегда.
    ops.push(queryAwards(
        `SELECT
             COALESCE(SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END), 0) AS wins,
             COALESCE(SUM(CASE WHEN winner_id IS NULL THEN 1 ELSE 0 END), 0) AS draws
         FROM game_history
         WHERE (player1_id = ? OR player2_id = ?) AND is_bot_game = 0`,
        [userId, userId, userId],
        (stats) => {
            const wins = Number(stats.wins) || 0;
            const draws = Number(stats.draws) || 0;
            return [
                isWinner && wins >= 3 ? award('winner') : null,
                isWinner && wins >= 10 ? award('pvp_champion') : null,
                isDraw && draws >= 3 ? award('draw_king') : null,
            ];
        }
    ));

    // Последние 10 PvP-игр нужны только для win_streak_3/5.
    ops.push(new Promise((resolve) => {
        db.all(
            `SELECT winner_id
             FROM game_history
             WHERE (player1_id = ? OR player2_id = ?) AND is_bot_game = 0
                ORDER BY played_at DESC, id DESC LIMIT 10`,
            [userId, userId],
            (err, rows) => {
                if (err || !rows) return resolve();
                const pending = [];
                if (isWinner) {
                    pending.push(award('first_win'));
                    if (rows.length >= 3 && rows.slice(0, 3).every(r => String(r.winner_id) === String(userId))) {
                        pending.push(award('win_streak_3'));
                    }
                    if (rows.length >= 5 && rows.slice(0, 5).every(r => String(r.winner_id) === String(userId))) {
                        pending.push(award('win_streak_5'));
                    }
                }
                Promise.all(pending.filter(Boolean)).then(() => resolve(), () => resolve());
            }
        );
    }));

    return Promise.all(ops);
}

function checkAndAward(userId, gameData, io) {
    // Обратная совместимость: fire-and-forget, как до outbox-воркера
    checkAndAwardAsync(userId, gameData, io).catch(err => {
        logger.warn({ err, userId }, 'checkAndAward failed');
    });
}

module.exports = { ACHIEVEMENTS, getAll, getUserAchievements, getAllWithStatus, getProgress, checkAndAward, checkAndAwardAsync, awardAchievement, awardDailyAchievements, checkGiftCount, checkFriendCount };
