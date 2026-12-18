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
