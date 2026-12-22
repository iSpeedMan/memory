'use strict';

// Статистические выборки gameHistory (P3-покрытие ядра): история игр,
// PvP/бот-статистика, расширенная статистика по категориям, личные встречи
// и обёртка updateWinStreaks (нетранзакционный путь).

const db = require('../../db');
const gameHistory = require('../../services/gameHistory');

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
});
const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});
const all = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
});

const history = (userId, limit) => new Promise((resolve, reject) => {
    gameHistory.getUserHistory(userId, limit, (err, rows) => err ? reject(err) : resolve(rows || []));
});
const pvpStats = userId => new Promise((resolve, reject) => {
    gameHistory.getUserPvpStats(userId, (err, s) => err ? reject(err) : resolve(s));
});
const botStats = userId => new Promise((resolve, reject) => {
    gameHistory.getUserBotStats(userId, (err, rows) => err ? reject(err) : resolve(rows || []));
});
const extStats = userId => new Promise((resolve, reject) => {
    gameHistory.getUserExtendedStats(userId, (err, s) => err ? reject(err) : resolve(s));
});
const headToHead = (a, b) => new Promise((resolve, reject) => {
    gameHistory.getHeadToHead(a, b, (err, h) => err ? reject(err) : resolve(h));
});
const streaks = (a, sa, b, sb) => new Promise((resolve, reject) => {
    gameHistory.updateWinStreaks(a, sa, b, sb, (err, map) => err ? reject(err) : resolve(map));
});

const suffix = Date.now();
let u1, u2;

const insertGame = (fields) => run(
    `INSERT INTO game_history
        (player1_id, player2_id, player1_name, player2_name,
         player1_score, player2_score, winner_id, category, is_bot_game, bot_difficulty, max_combo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    fields
);

beforeAll(async () => {
    await db.waitForReady();
    u1 = (await run(`INSERT INTO users (username, password) VALUES ('gh_a_${suffix}', 'x')`)).lastID;
    u2 = (await run(`INSERT INTO users (username, password) VALUES ('gh_b_${suffix}', 'x')`)).lastID;
    // PvP: победа, ничья, поражение (u1 первым) + победа, где u1 вторым
    await insertGame([u1, u2, `gh_a_${suffix}`, `gh_b_${suffix}`, 5, 2, u1, 'stars', 0, null, 5]);
    await insertGame([u1, u2, `gh_a_${suffix}`, `gh_b_${suffix}`, 3, 3, null, 'stars', 0, null, 7]);
    await insertGame([u1, u2, `gh_a_${suffix}`, `gh_b_${suffix}`, 1, 4, u2, 'animals', 0, null, 2]);
    await insertGame([u2, u1, `gh_b_${suffix}`, `gh_a_${suffix}`, 2, 6, u1, 'food', 0, null, 3]);
    // Бот: победа (easy), ничья (easy), поражение (hard — победитель не пишется)
    await insertGame([u1, null, `gh_a_${suffix}`, 'BOT', 5, 2, u1, 'stars', 1, 'easy', 9]);
    await insertGame([u1, null, `gh_a_${suffix}`, 'BOT', 2, 2, null, 'stars', 1, 'easy', 1]);
    await insertGame([u1, null, `gh_a_${suffix}`, 'BOT', 1, 3, null, 'objects', 1, 'hard', 0]);
});

afterAll(async () => {
    await run('DELETE FROM game_history WHERE player1_id IN (?, ?) OR player2_id IN (?, ?)', [u1, u2, u1, u2]).catch(() => {});
    await run('DELETE FROM users WHERE id IN (?, ?)', [u1, u2]).catch(() => {});
    await db.end();
});

describe('getUserHistory', () => {
    test('все матчи пользователя, ориентация счёта от лица игрока', async () => {
        const rows = await history(u1, 20);
        expect(rows).toHaveLength(7); // 6 матчей u1 первым + 1 вторым
        const asP2 = rows.find(r => r.my_score === 6);
        expect(asP2).toBeTruthy();
        expect(asP2.opponent_name).toBe(`gh_b_${suffix}`); // u1 был вторым — соперник в player1_name
        const asP1 = rows.find(r => r.my_score === 1);
        expect(asP1.opponent_name).toBe(`gh_b_${suffix}`);
    });
    test('лимит работает', async () => {
        expect(await history(u1, 2)).toHaveLength(2);
    });
});

describe('getUserPvpStats', () => {
    test('wins/draws/losses по PvP с обеих сторон строки', async () => {
        const s = await pvpStats(u1);
        expect(Number(s.total)).toBe(4);
        expect(Number(s.wins)).toBe(2);
        expect(Number(s.draws)).toBe(1);
        expect(Number(s.losses)).toBe(1);
    });
    test('бот-матчи не считаются PvP', async () => {
        const s = await pvpStats(u2);
        expect(Number(s.total)).toBe(4); // те же 4 PvP (участник обоих)
    });
});

describe('getUserBotStats', () => {
    test('группировка по сложности: победа/ничья/поражение', async () => {
        const rows = await botStats(u1);
        const byDiff = new Map(rows.map(r => [r.bot_difficulty, r]));
        const easy = byDiff.get('easy');
        expect(easy).toBeTruthy();
        expect(Number(easy.total)).toBe(2);
        expect(Number(easy.wins)).toBe(1);
        expect(Number(easy.draws)).toBe(1);
        const hard = byDiff.get('hard');
        expect(Number(hard.losses)).toBe(1); // winner_id IS NULL и счёт ниже бота
    });
});

describe('getUserExtendedStats', () => {
    test('лучшее комбо, любимая категория, группировка', async () => {
        const s = await extStats(u1);
        expect(Number(s.bestCombo)).toBe(9);
        expect(s.favoriteCategoryKey).toBe('stars');
        expect(typeof s.favoriteCategory).toBe('string');
        expect(s.favoriteCategory.length).toBeGreaterThan(0);
        const stars = s.categories.find(c => c.category_key === 'stars');
        expect(stars).toBeTruthy();
        expect(Number(stars.total)).toBe(4); // 2 PvP + 2 бота
        expect(Number(stars.wins)).toBe(2);
        expect(Number(stars.draws)).toBe(2);
    });
});

describe('getHeadToHead', () => {
    test('личные встречи с точки зрения первого игрока', async () => {
        const h = await headToHead(u1, u2);
        expect(Number(h.total)).toBe(4);
        expect(Number(h.wins)).toBe(2);
        expect(Number(h.losses)).toBe(1);
        expect(Number(h.draws)).toBe(1);
    });
    test('без встреч — нули', async () => {
        const h = await headToHead(u1, 2147000000);
        expect(Number(h.total)).toBe(0);
        expect(Number(h.wins)).toBe(0);
    });
});

describe('updateWinStreaks (обёртка db.transaction)', () => {
    afterEach(async () => {
        await run('UPDATE users SET win_streak = 0, best_streak = 0 WHERE id IN (?, ?)', [u1, u2]).catch(() => {});
    });
    test('победа: серия +1, рекорд растёт', async () => {
        const map = await streaks(u1, 5, u2, 2);
        expect(Number(map[String(u1)])).toBe(1);
        expect(Number(map[String(u2)])).toBe(0);
        const row = await get('SELECT win_streak, best_streak FROM users WHERE id = ?', [u1]);
        expect(Number(row.win_streak)).toBe(1);
        expect(Number(row.best_streak)).toBe(1);
    });
    test('поражение обнуляет серию, ничья не меняет', async () => {
        await run('UPDATE users SET win_streak = 3, best_streak = 3 WHERE id = ?', [u1]);
        await streaks(u1, 1, u2, 4); // u1 проиграл
        let row = await get('SELECT win_streak FROM users WHERE id = ?', [u1]);
        expect(Number(row.win_streak)).toBe(0);
        await streaks(u1, 2, u2, 2); // ничья
        row = await get('SELECT win_streak, best_streak FROM users WHERE id = ?', [u1]);
        expect(Number(row.win_streak)).toBe(0); // не изменилась
        expect(Number(row.best_streak)).toBe(3);
    });
    test('бот-матч серию не трогает', async () => {
        expect(await streaks(u1, 9, 'bot_cpu', 0)).toEqual({});
        const row = await get('SELECT win_streak FROM users WHERE id = ?', [u1]);
        expect(Number(row.win_streak)).toBe(0);
    });
    test('сбой транзакции доходит до колбэка как ошибка', async () => {
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce(() => Promise.reject(new Error('db down')));
        try {
            const err = await new Promise(resolve => {
                gameHistory.updateWinStreaks(u1, 1, u2, 0, e => resolve(e));
            });
            expect(err).toBeTruthy();
        } finally {
            spy.mockRestore();
        }
    });
});

describe('addGameResult: победа второго игрока', () => {
    test('winner_id = player2Id при его перевесе (не bot-матч)', async () => {
        const res = await new Promise((resolve, reject) => {
            gameHistory.addGameResult({
                player1Id: u1, player2Id: u2,
                player1Name: `gh_a_${suffix}`, player2Name: `gh_b_${suffix}`,
                player1Score: 1, player2Score: 4,
                category: 'gh_p2win', isBotGame: false, gridSize: 6,
            }, (err, r) => err ? reject(err) : resolve(r));
        });
        const row = await get('SELECT winner_id FROM game_history WHERE id = ?', [res.gameId]);
        expect(Number(row.winner_id)).toBe(u2);
    });
});
