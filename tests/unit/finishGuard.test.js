'use strict';

// Аудит WS-sweep (P1): двойной финиш. Раньше finishGame не проверял
// room.finishing на входе и генерировал НОВЫЙ finishKey при каждом вызове —
// гонка «последний cardClick → disconnect в том же тике» записывала матч
// дважды (двойные монеты/Elo/квест-прогресс). Теперь флаг ставится синхронно
// до recordFinish, повторный вызов отпадает сразу.

jest.mock('../../db', () => ({ run: jest.fn(), get: jest.fn(), all: jest.fn(), type: 'mysql' }));
jest.mock('../../services/roomManager', () => ({
    getRoom: jest.fn(),
    deleteRoom: jest.fn(),
    markRoomsDirty: jest.fn(),
    broadcastRoomsList: jest.fn()
}));
jest.mock('../../services/leaderboardService',  () => ({ invalidateLeaderboard: jest.fn() }));
jest.mock('../../services/botTracker',          () => ({ markFinished: jest.fn(), checkCanCreate: jest.fn() }));
jest.mock('../../services/gameHistory',         () => ({ addGameResult: jest.fn() }));
jest.mock('../../services/achievementService',  () => ({ checkAndAward: jest.fn(), checkAndAwardAsync: jest.fn(), awardDailyAchievements: jest.fn(() => Promise.resolve()) }));
jest.mock('../../services/outboxService',       () => ({ kick: jest.fn(), enqueueMatchCompletedInTx: jest.fn(), init: jest.fn() }));
jest.mock('../../services/finishJournal',       () => ({ defer: jest.fn(), recover: jest.fn(), pendingCount: jest.fn(() => 0) }));
jest.mock('../../services/botLogic',            () => ({ playBotTurn: jest.fn() }));
jest.mock('../../websocket/chatHandlers',       () => ({ cleanChatHistory: jest.fn(), invalidateChatState: jest.fn() }));
jest.mock('../../services/hintSettings',        () => ({ get: jest.fn(() => ({ win_coins_base: 30, hint_limit: 3, hint_cost_reveal_one: 30, hint_cost_reveal_pair: 50, hint_cost_extra_turn: 40 })) }));
jest.mock('../../services/rematchService',      () => ({ createRematch: jest.fn() }));
jest.mock('../../services/friendNotifier',      () => ({ setUserInGame: jest.fn(), init: jest.fn() }));
jest.mock('../../websocket/state/roomState',    () => ({ clearRejoinTimer: jest.fn(), VALID_GRID_SIZES: [4, 6, 8] }));
jest.mock('../../services/coinsService',        () => ({ awardInTx: jest.fn(), spendCoins: jest.fn(), getCoins: jest.fn(), checkAndAwardDailyBonus: jest.fn() }));

const { finishGame } = require('../../services/gameLogic');
const finishJournal = require('../../services/finishJournal');
const { deleteRoom } = require('../../services/roomManager');

// rateStore (тянется gameLogic'ом) держит setInterval — гасим, чтобы Jest
// не висел на открытом хэндле
afterAll(() => {
    try { require('../../utils/rateStore').clearRateStoreTimer(); } catch (_) {}
});

function makeIo() {
    const emitted = [];
    return { to: () => ({ emit: (...a) => emitted.push(a) }), emit: (...a) => emitted.push(a) };
}

function makeBotRoom() {
    return {
        id: 'room_t1', status: 'playing', isBotMatch: true, botDifficulty: 'medium',
        category: 'animals', gridSize: 6, totalPairs: 18,
        players: [
            { id: 'u1', name: 'U1', score: 4 },
            { id: 'bot_cpu', name: 'Bot', isBot: true, score: 0 }
        ],
        deck: [], openedCards: [], matchedPairs: [['x', 'x']],
        turnIndex: 0, cardStats: [], matchedCards: {}, hintsState: {},
        failedFlips: 0, maxCombo: 0
    };
}

test('повторный вызов finishGame в окне in-flight не создаёт вторую запись', () => {
    const room = makeBotRoom();
    const io = makeIo();
    const deferred = [];
    finishJournal.defer.mockImplementation((payload, cb) => { deferred.push({ payload, cb }); });

    finishGame(io, room, 'room_t1');
    finishGame(io, room, 'room_t1'); // гонка: disconnect в том же тике

    // recordFinish вызван РОВНО один раз — второй отпал по room.finishing
    expect(deferred.length).toBe(1);

    // Доводим запись до успеха — cleanupRoom удаляет комнату
    deferred[0].cb(null, { rewards: [], streaks: {}, ratings: null });
    expect(deleteRoom).toHaveBeenCalledWith('room_t1');
});

test('finishGame при room.finishing=true (отложенный финиш) — no-op', () => {
    const room = makeBotRoom();
    room.finishing = true;
    finishJournal.defer.mockClear();
    finishGame(makeIo(), room, 'room_t1');
    expect(finishJournal.defer).not.toHaveBeenCalled();
});

test('finishGame в неиграющей комнате — no-op', () => {
    const room = makeBotRoom();
    room.status = 'finished';
    finishJournal.defer.mockClear();
    finishGame(makeIo(), room, 'room_t1');
    expect(finishJournal.defer).not.toHaveBeenCalled();
});
