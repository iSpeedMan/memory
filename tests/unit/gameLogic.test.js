'use strict';
// All dependencies must be mocked BEFORE requiring the module under test
jest.mock('../../db', () => ({ run: jest.fn(), get: jest.fn(), all: jest.fn(), type: 'mysql' }));
jest.mock('../../services/roomManager', () => ({
    getRoom: jest.fn(),
    deleteRoom: jest.fn(),
    markRoomsDirty: jest.fn(),
    broadcastRoomsList: jest.fn()
}));
jest.mock('../../services/leaderboardService',  () => ({ invalidateLeaderboard: jest.fn() }));
jest.mock('../../services/botTracker',          () => ({ markFinished: jest.fn() }));
jest.mock('../../services/gameHistory',         () => ({ addGameResult: jest.fn() }));
jest.mock('../../services/achievementService',  () => ({ checkAndAward: jest.fn(), checkAndAwardAsync: jest.fn(), getAllWithStatus: jest.fn() }));
jest.mock('../../services/outboxService',       () => ({ kick: jest.fn(), enqueueMatchCompletedInTx: jest.fn(), init: jest.fn() }));
jest.mock('../../services/botLogic',            () => ({ playBotTurn: jest.fn() }));
jest.mock('../../websocket/chatHandlers',       () => ({ cleanChatHistory: jest.fn() }));
jest.mock('../../services/hintSettings',        () => ({ get: jest.fn(() => ({ win_coins_base: 30 })) }));
jest.mock('../../services/rematchService',      () => ({ createRematch: jest.fn() }));
jest.mock('../../services/friendNotifier',      () => ({ setUserInGame: jest.fn(), init: jest.fn() }));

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

// Повторная фиксация финиша (аудит 3, P2): разовый сбой БД не должен терять
// результат матча — recordFinish повторяет попытку (+300 мс, +1000 мс), и
// только после исчерпания попыток игра завершается по старому сценарию.
describe('finishGame: повторная запись результата при сбое БД', () => {
    const { finishGame } = require('../../services/gameLogic');
    const { addGameResult } = require('../../services/gameHistory');
    const { deleteRoom } = require('../../services/roomManager');
    const outboxService = require('../../services/outboxService');

    const makeRoom = id => ({
        roomId: id, category: 'cats', gridSize: 6, isBotMatch: true, botDifficulty: 'easy',
        players: [
            { id: 11, name: 'human', avatar: '😶', score: 5 },
            { id: 'bot_cpu', name: 'Bot', avatar: '🤖', score: 2, isBot: true },
        ],
        hintsState: {},
    });
    const makeIo = () => {
        const emissions = [];
        return {
            emissions,
            to: jest.fn(roomId => {
                const handle = { emit: jest.fn((event, payload) => emissions.push([roomId, event])) };
                return handle;
            }),
            emit: jest.fn(),
        };
    };

    afterEach(() => {
        jest.clearAllMocks();
        addGameResult.mockReset();
    });

    test('вторая попытка после сбоя доходит до коммита: gameOver, событие outbox, kick', async () => {
        addGameResult.mockImplementation((data, cb) => {
            if (addGameResult.mock.calls.length === 1) return cb(new Error('db down'));
            cb(null, { coins: [], streaks: {} });
        });
        const io = makeIo();

        finishGame(io, makeRoom('retry-room'), 'retry-room');
        await sleep(400); // +300 мс — момент второй попытки

        expect(addGameResult).toHaveBeenCalledTimes(2);
        await sleep(200); // даём колбэку успешной попытки исполниться

        const gameOver = io.emissions.find(e => e[1] === 'gameOver');
        expect(gameOver).toEqual(['retry-room', 'gameOver']);
        expect(deleteRoom).toHaveBeenCalledWith('retry-room');
        // Побочные эффекты (квесты/достижения) ушли событием в транзакции
        // финиша; воркер запущен мгновенным толчком (аудит 3, P2-4)
        expect(outboxService.kick).toHaveBeenCalledTimes(1);
        const successPayload = addGameResult.mock.calls[1][0];
        expect(successPayload.outboxEvents).toHaveLength(1);
        expect(successPayload.outboxEvents[0]).toEqual({
            userId: 11,
            quest: { isWinner: true, maxCombo: 0 },
            check: expect.objectContaining({ isBotGame: true, isWinner: true, myScore: 5, oppScore: 2 })
        });
    });

    test('устойчивый сбой: 3 попытки, затем игроки получают итог, комната чистится', async () => {
        addGameResult.mockImplementation((data, cb) => cb(new Error('db down')));
        const io = makeIo();

        finishGame(io, makeRoom('dead-room'), 'dead-room');
        await sleep(1500); // попытки: сразу, +300, +1000 → всего 3

        expect(addGameResult).toHaveBeenCalledTimes(3);
        const gameOver = io.emissions.find(e => e[1] === 'gameOver');
        expect(gameOver).toEqual(['dead-room', 'gameOver']);
        expect(deleteRoom).toHaveBeenCalledWith('dead-room');
        // Побочные эффекты успеха НЕ выполнены: событие не публиковалось
        // (транзакция откатилась), воркер не запускался
        expect(outboxService.kick).not.toHaveBeenCalled();
    });

    test('PvP-финиш публикует события обоих игроков', () => {
        addGameResult.mockImplementation((data, cb) => cb(null, { coins: [], streaks: {} }));
        const io = makeIo();
        const room = {
            roomId: 'pvp-room', category: 'cats', gridSize: 6, isBotMatch: false,
            players: [
                { id: 21, name: 'p1', avatar: '😶', score: 7 },
                { id: 22, name: 'p2', avatar: '😎', score: 3 },
            ],
            playerMaxCombo: { 21: 4, 22: 1 },
            hintsState: {},
        };

        finishGame(io, room, 'pvp-room');

        const payload = addGameResult.mock.calls[0][0];
        expect(payload.outboxEvents).toHaveLength(2);
        expect(payload.outboxEvents[0].userId).toBe(21);
        expect(payload.outboxEvents[0].quest).toEqual({ isWinner: true, maxCombo: 4 });
        expect(payload.outboxEvents[1].userId).toBe(22);
        expect(payload.outboxEvents[1].quest).toEqual({ isWinner: false, maxCombo: 1 });
        expect(payload.outboxEvents[1].check).toEqual(expect.objectContaining({ myScore: 3, oppScore: 7 }));
    });
});
