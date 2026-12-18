'use strict';

jest.mock('../../db', () => ({
    type: 'sqlite',
    transaction: jest.fn(),
    all: jest.fn(),
    get: jest.fn(),
}));
jest.mock('../../services/achievementRewards', () => ({
    ...jest.requireActual('../../services/achievementRewards'),
    getReward: jest.fn(() => 150),
}));
jest.mock('../../utils/logger', () => ({
    warn: jest.fn(),
}));

const db = require('../../db');
const achievementService = require('../../services/achievementService');
const achievementRewards = require('../../services/achievementRewards');
const { ACHIEVEMENTS } = achievementService;

// Минимальная транзакция: INSERT засчитан, монеты начислены
function mockTx() {
    db.transaction.mockImplementation(work => work({
        run: jest.fn().mockResolvedValue({ changes: 1 }),
        get: jest.fn().mockResolvedValue({ coins: 0 }),
    }));
    return db.transaction;
}

describe('social achievement counters', () => {
    beforeEach(() => jest.clearAllMocks());

    test('checkGiftCount awards generous_soul at 5 sent gifts', () => {
        mockTx();
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { cnt: 5 }));
        achievementService.checkGiftCount(7, null);
        expect(db.get).toHaveBeenCalledWith(
            expect.stringContaining('direct_messages'),
            [7],
            expect.any(Function)
        );
        expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    test('checkGiftCount stays silent below the threshold', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { cnt: 4 }));
        achievementService.checkGiftCount(7, null);
        expect(db.transaction).not.toHaveBeenCalled();
    });

    test('checkFriendCount awards friend_5 at 5 accepted friendships', () => {
        mockTx();
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { cnt: 5 }));
        achievementService.checkFriendCount(7, null);
        expect(db.get).toHaveBeenCalledWith(
            expect.stringContaining('friends'),
            [7, 7],
            expect.any(Function)
        );
        expect(db.transaction).toHaveBeenCalledTimes(1);
    });

    test('checkFriendCount stays silent below the threshold', () => {
        db.get.mockImplementationOnce((sql, params, cb) => cb(null, { cnt: 3 }));
        achievementService.checkFriendCount(7, null);
        expect(db.transaction).not.toHaveBeenCalled();
    });
});

describe('getProgress builds counters for the profile bars', () => {
    test('aggregates game, streak and social progress with goal caps', async () => {
        db.get.mockImplementation((sql, params, cb) => {
            if (sql.includes('FROM users WHERE')) cb(null, { win_streak: 4, daily_streak: 30 });
            else if (sql.includes('game_history')) cb(null, { games: 12, pvpWins: 4, pvpDraws: 1, categories: 3, bestCombo: 6 });
            else if (sql.includes('direct_messages')) cb(null, { cnt: 5 });
            else if (sql.includes('FROM friends')) cb(null, { cnt: 2 });
            else cb(new Error('unexpected sql: ' + sql));
        });
        const progress = await new Promise((resolve, reject) => {
            achievementService.getProgress(7, (err, p) => (err ? reject(err) : resolve(p)));
        });
        expect(progress.win_streak_5).toEqual({ cur: 4, goal: 5 });
        expect(progress.daily_streak_50).toEqual({ cur: 30, goal: 50 });
        expect(progress.pvp_champion).toEqual({ cur: 4, goal: 10 });
        expect(progress.veteran).toEqual({ cur: 10, goal: 10 });
        expect(progress.omnivore).toEqual({ cur: 3, goal: 5 });
        // лучшая цепочка 6 capped по цели 5 (множитель ×3)
        expect(progress.combo_master).toEqual({ cur: 5, goal: 5 });
        expect(progress.generous_soul).toEqual({ cur: 5, goal: 5 });
        expect(progress.friend_5).toEqual({ cur: 2, goal: 5 });
    });

    test('handles missing counters without errors', async () => {
        db.get.mockImplementation((sql, params, cb) => {
            if (sql.includes('FROM users WHERE')) cb(null, null);
            else if (sql.includes('game_history')) cb(null, { games: null, pvpWins: null, pvpDraws: null, categories: null, bestCombo: null });
            else cb(null, { cnt: 0 });
        });
        const progress = await new Promise((resolve, reject) => {
            achievementService.getProgress(7, (err, p) => (err ? reject(err) : resolve(p)));
        });
        expect(progress.first_win).toEqual({ cur: 0, goal: 1 });
        expect(progress.centurion).toEqual({ cur: 0, goal: 100 });
    });
});

describe('achievement catalog consistency', () => {
    test('every reward key exists in the catalog with full RU/EN data', () => {
        expect(achievementRewards.ALL_KEYS.length).toBeGreaterThanOrEqual(31);
        achievementRewards.ALL_KEYS.forEach(key => {
            const def = ACHIEVEMENTS[key];
            expect(def).toBeDefined();
            expect(typeof achievementRewards.DEFAULTS[key]).toBe('number');
            expect(def.icon).toBeTruthy();
            expect(def.name_ru).toBeTruthy();
            expect(def.name_en).toBeTruthy();
            expect(def.desc_ru).toBeTruthy();
            expect(def.desc_en).toBeTruthy();
        });
    });

    test('social pack keys are present', () => {
        ['first_friend', 'friend_5', 'chat_voice', 'pen_pal',
         'first_gift', 'generous_soul', 'pleasant_surprise', 'quest_rookie']
            .forEach(key => expect(ACHIEVEMENTS[key]).toBeDefined());
    });
});
