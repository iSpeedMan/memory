'use strict';

jest.mock('../../db', () => ({
    type: 'mysql',
    transaction: jest.fn(),
    all: jest.fn(),
    get: jest.fn(),
}));
jest.mock('../../services/achievementRewards', () => ({
    getReward: jest.fn(() => 75),
}));
jest.mock('../../utils/logger', () => ({
    warn: jest.fn(),
}));

const db = require('../../db');
const { awardAchievement } = require('../../services/achievementService');

describe('awardAchievement', () => {
    test('records the achievement and reward in one transaction', async () => {
        const tx = {
            run: jest.fn()
                .mockResolvedValueOnce({ changes: 1 })
                .mockResolvedValueOnce({ changes: 1 }),
            get: jest.fn().mockResolvedValue({ coins: 175 }),
        };
        db.transaction.mockImplementation(work => work(tx));
        const io = { to: jest.fn(() => ({ emit: jest.fn() })) };

        await awardAchievement(7, 'first_win', io);

        expect(tx.run).toHaveBeenNthCalledWith(
            1,
            'INSERT IGNORE INTO user_achievements (user_id, achievement_key) VALUES (?, ?)',
            [7, 'first_win']
        );
        expect(tx.run).toHaveBeenNthCalledWith(
            2,
            'UPDATE users SET coins = COALESCE(coins, 0) + ? WHERE id = ?',
            [75, 7]
        );
        expect(io.to).toHaveBeenCalledWith('user_7');
    });

    test('does not update the balance when the achievement was already earned', async () => {
        const tx = {
            run: jest.fn().mockResolvedValue({ changes: 0 }),
            get: jest.fn(),
        };
        db.transaction.mockImplementation(work => work(tx));

        await awardAchievement(7, 'first_win');

        expect(tx.run).toHaveBeenCalledTimes(1);
        expect(tx.get).not.toHaveBeenCalled();
    });
});

// checkAndAwardAsync (аудит 3, P2-4): обещание-ядро для outbox-воркера.
// Воркер помечает событие обработанным только после завершения ВСЕХ проверок,
// поэтому промис обязан разрешаться после внутренних начислений.
describe('checkAndAwardAsync', () => {
    const { checkAndAwardAsync } = require('../../services/achievementService');

    function mockDbResponses() {
        db.get.mockImplementation((sql, params, cb) => cb(null, { total: 0, cats: 0, wins: 0, draws: 0 }));
        db.all.mockImplementation((sql, params, cb) => cb(null, []));
    }

    test('немедленные достижения применяются, промис разрешается после них', async () => {
        const tx = {
            run: jest.fn().mockResolvedValue({ changes: 1 }),
            get: jest.fn().mockResolvedValue({ coins: 75 }),
        };
        db.transaction.mockImplementation(work => work(tx));
        mockDbResponses();

        // 8×8 и победа над сложным ботом — события без запросов к истории
        await checkAndAwardAsync(7, {
            isBotGame: true, botDifficulty: 'hard', isWinner: true,
            category: 'cats', maxCombo: 0, failedFlips: 1, gridSize: 8,
            myScore: 5, oppScore: 2, hintsUsed: 1
        }, null);

        const keys = tx.run.mock.calls.map(c => c[1][1]);
        expect(keys).toEqual(expect.arrayContaining(['big_board', 'beat_hard_bot']));
    });

    test('бот-матч не запускает PvP-запросы, промис не зависает', async () => {
        db.transaction.mockImplementation(work => work({ run: jest.fn().mockResolvedValue({ changes: 0 }), get: jest.fn() }));
        mockDbResponses();

        await checkAndAwardAsync(7, {
            isBotGame: true, botDifficulty: 'easy', isWinner: false,
            category: 'cats', maxCombo: 0, failedFlips: 0, gridSize: 6,
            myScore: 1, oppScore: 3, hintsUsed: 0
        }, null);

        // Серийный запрос (db.all) — только для PvP
        expect(db.all).not.toHaveBeenCalled();
    });

    test('PvP-статистика из истории порождает достижения, всё awaited', async () => {
        const tx = {
            run: jest.fn().mockResolvedValue({ changes: 1 }),
            get: jest.fn().mockResolvedValue({ coins: 75 }),
        };
        db.transaction.mockImplementation(work => work(tx));
        // 12 игр / 5 категорий → veteran + omnivore; wins=3 → winner
        db.get.mockImplementation((sql, params, cb) => {
            if (/COUNT\(\*\) AS total/.test(sql)) return cb(null, { total: 12, cats: 5 });
            if (/AS wins/.test(sql)) return cb(null, { wins: 3, draws: 0 });
            cb(null, null);
        });
        db.all.mockImplementation((sql, params, cb) => cb(null, [
            { winner_id: 7 }, { winner_id: 7 }, { winner_id: 7 }
        ]));

        await checkAndAwardAsync(7, {
            isBotGame: false, isWinner: true, category: 'cats', maxCombo: 0,
            failedFlips: 1, gridSize: 6, myScore: 4, oppScore: 2, hintsUsed: 1
        }, null);

        const keys = tx.run.mock.calls.map(c => c[1][1]);
        expect(keys).toEqual(expect.arrayContaining(['veteran', 'omnivore', 'winner', 'first_win']));
    });
});