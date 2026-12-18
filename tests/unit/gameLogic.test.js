'use strict';
// All dependencies must be mocked BEFORE requiring the module under test
jest.mock('../../db', () => ({ run: jest.fn(), get: jest.fn(), all: jest.fn(), type: 'sqlite' }));
jest.mock('../../services/roomManager', () => ({
    getRoom: jest.fn(),
    deleteRoom: jest.fn(),
    markRoomsDirty: jest.fn(),
    broadcastRoomsList: jest.fn()
}));
jest.mock('../../services/leaderboardService',  () => ({ invalidateLeaderboard: jest.fn() }));
jest.mock('../../services/botTracker',          () => ({ markFinished: jest.fn() }));
jest.mock('../../services/gameHistory',         () => ({ addGameResult: jest.fn() }));
jest.mock('../../services/achievementService',  () => ({ checkAndAward: jest.fn(), getAllWithStatus: jest.fn() }));
jest.mock('../../services/botLogic',            () => ({ playBotTurn: jest.fn() }));
jest.mock('../../websocket/chatHandlers',       () => ({ cleanChatHistory: jest.fn() }));

const { throttleCardClick, clearThrottleInterval } = require('../../services/gameLogic');

// throttleCardClick now goes through the shared Redis-backed rate store
// (utils/rateStore). In tests Redis is unavailable, so the in-memory fallback
// is exercised; the window is real time (10 clicks per 1 s, fixed window).
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

afterAll(() => clearThrottleInterval());

describe('throttleCardClick', () => {
    test('allows the first click for a new user', async () => {
        expect(await throttleCardClick('user-new-1')).toBe(true);
    });

    test('allows a quick pair flip, blocks only flooding', async () => {
        // Переворот второй карты пары должен проходить с первого нажатия:
        // до 10 кликов в окне разрешены, блокируется только флуд.
        expect(await throttleCardClick('user-pair')).toBe(true);
        expect(await throttleCardClick('user-pair')).toBe(true);
        expect(await throttleCardClick('user-pair')).toBe(true);
        for (let i = 0; i < 7; i++) {
            expect(await throttleCardClick('user-pair')).toBe(true);
        }
        // 11-й и 12-й клик в том же окне — заблокированы
        expect(await throttleCardClick('user-pair')).toBe(false);
        expect(await throttleCardClick('user-pair')).toBe(false);
    });

    test('recovers after the 1 s window elapses', async () => {
        expect(await throttleCardClick('user-wait')).toBe(true);
        for (let i = 0; i < 9; i++) await throttleCardClick('user-wait');
        expect(await throttleCardClick('user-wait')).toBe(false);
        await sleep(1010);
        expect(await throttleCardClick('user-wait')).toBe(true);
    });

    test('tracks different users independently', async () => {
        expect(await throttleCardClick('user-a')).toBe(true);
        expect(await throttleCardClick('user-b')).toBe(true);
        for (let i = 0; i < 9; i++) {
            await throttleCardClick('user-a');
            await throttleCardClick('user-b');
        }
        expect(await throttleCardClick('user-a')).toBe(false);
        expect(await throttleCardClick('user-b')).toBe(false);
    });

    test('accepts string and numeric user IDs', async () => {
        expect(await throttleCardClick('string-id')).toBe(true);
        expect(await throttleCardClick(999)).toBe(true);
    });
});
