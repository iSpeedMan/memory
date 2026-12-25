'use strict';

// Аудит WS-sweep: (1) P1 — abandon-инверсия: луз достаётся реально
// отключившемуся, а не «любому не-я» (мультитаб-игрок перекладывал свой
// абандон на онлайн-соперника, а свой заслуженный луз аннулировался);
// (2) P2 — closeRoom не вешает абандон-луз поверх идущего финиша
// (room.finishing): Elo посчитает recordFinish реальным исходом.

jest.mock('../../db', () => ({ run: jest.fn(), get: jest.fn(), all: jest.fn(), type: 'mysql' }));
jest.mock('../../middleware/wsRateLimit', () => ({ wsRateLimit: jest.fn(async () => true) }));
jest.mock('../../services/roomManager', () => ({
    getRoom: jest.fn(),
    getAllRooms: jest.fn(),
    markRoomsDirty: jest.fn(),
    broadcastRoomsList: jest.fn(),
    deleteRoom: jest.fn(),
    createRoom: jest.fn()
}));
jest.mock('../../websocket/chatHandlers', () => ({ cleanChatHistory: jest.fn(), invalidateChatState: jest.fn() }));
jest.mock('../../services/friendNotifier', () => ({ setUserInGame: jest.fn(), init: jest.fn() }));
jest.mock('../../services/ratingService', () => ({ applyAbandonLoss: jest.fn(), getLeague: jest.fn(() => ({ key: 'iron', emoji: 'iron' })) }));
jest.mock('../../services/leaderboardService', () => ({ invalidateLeaderboard: jest.fn() }));
jest.mock('../../services/gameHistory', () => ({ getUserPvpStats: jest.fn(), addGameResult: jest.fn() }));
jest.mock('../../services/botTracker', () => ({ markFinished: jest.fn(), checkCanCreate: jest.fn(), clearCleanupTimer: jest.fn() }));
jest.mock('../../services/hintSettings', () => ({ get: jest.fn(() => ({})), set: jest.fn(), load: jest.fn() }));
jest.mock('../../utils/helpers', () => ({ cleanRoomData: jest.fn(r => ({ id: r.id })) }));
jest.mock('../../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

// roomState: гибридный мок — реальные константы/Map'ы, но closeRoom и
// rejoin-хелперы подменены spy-ами. Мок регистрируется ДО require
// disconnect.js: хендлер деструктурирует closeRoom при загрузке модуля.
jest.mock('../../websocket/state/roomState', () => {
    const actual = jest.requireActual('../../websocket/state/roomState');
    return {
        ...actual,
        closeRoom: jest.fn(),
        clearRejoinTimer: jest.fn(),
        getRejoinInfo: jest.fn(() => null),
    };
});

const roomState = require('../../websocket/state/roomState');
const { handleAbandonGame } = require('../../websocket/handlers/disconnect');
const ratingService = require('../../services/ratingService');
const { getAllRooms, getRoom, deleteRoom } = require('../../services/roomManager');

// Реальный closeRoom — отдельный «actual»-инстанс roomState; его зависимости
// (roomManager/ratingService/chatHandlers/...) уходят в моки выше.
const realCloseRoom = jest.requireActual('../../websocket/state/roomState').closeRoom;

// Реальный roomState держит interval чистки кулдаунов — гасим в конце
afterAll(() => {
    try { jest.requireActual('../../websocket/state/roomState').clearCooldownCleanup(); } catch (_) {}
});

function makeSocket(userId) {
    const handlers = {};
    return {
        on: (ev, cb) => { handlers[ev] = cb; },
        emit: jest.fn(),
        rooms: new Set(),
        request: { session: { userId } },
        _handlers: handlers
    };
}

function makePvpRoom(aState, bState) {
    return {
        id: 'room_ab', status: 'playing', isBotMatch: false,
        players: [
            { id: 'A', name: 'A', socketId: 's1', score: 0, ...aState },
            { id: 'B', name: 'B', socketId: 's2', score: 0, ...bState }
        ]
    };
}

describe('handleAbandonGame — направление луза', () => {
    beforeEach(() => jest.clearAllMocks());

    test('ожидающий игрок (B) абандонит отключившегося A → луз A', async () => {
        const room = makePvpRoom({ disconnected: true }, {});
        getAllRooms.mockReturnValue({ room_ab: room });
        const socket = makeSocket('B');
        handleAbandonGame({}, socket);
        await socket._handlers.abandonGame();
        expect(roomState.closeRoom).toHaveBeenCalledWith(expect.anything(), 'room_ab', 'game_abandoned', 'A');
    });

    test('отключившийся A шлёт abandonGame из второй вкладки → луз САМОМУ A (не B)', async () => {
        const room = makePvpRoom({ disconnected: true }, {});
        getAllRooms.mockReturnValue({ room_ab: room });
        const socket = makeSocket('A');
        handleAbandonGame({}, socket);
        await socket._handlers.abandonGame();
        const call = roomState.closeRoom.mock.calls[0];
        expect(call[3]).toBe('A');
        expect(call[3]).not.toBe('B');
    });

    test('оба онлайн — выхода из живой партии нет', async () => {
        const room = makePvpRoom({}, {});
        getAllRooms.mockReturnValue({ room_ab: room });
        const socket = makeSocket('B');
        handleAbandonGame({}, socket);
        await socket._handlers.abandonGame();
        expect(roomState.closeRoom).not.toHaveBeenCalled();
    });

    test('не-участник ничего не абандонит', async () => {
        const room = makePvpRoom({ disconnected: true }, {});
        getAllRooms.mockReturnValue({ room_ab: room });
        const socket = makeSocket('intruder');
        handleAbandonGame({}, socket);
        await socket._handlers.abandonGame();
        expect(roomState.closeRoom).not.toHaveBeenCalled();
    });

    test('waiting-комната (партия не начата) — луз никому не назначается', async () => {
        const room = makePvpRoom({ disconnected: true }, {});
        room.status = 'waiting';
        getAllRooms.mockReturnValue({ room_ab: room });
        const socket = makeSocket('B');
        handleAbandonGame({}, socket);
        await socket._handlers.abandonGame();
        expect(roomState.closeRoom).not.toHaveBeenCalled();
    });
});

describe('closeRoom (реальный) — guard идущего финиша', () => {
    beforeEach(() => jest.clearAllMocks());

    test('room.finishing=true: абандон-луз НЕ применяется, комната закрывается', () => {
        const room = makePvpRoom({ disconnected: true }, {});
        room.finishing = true;
        getRoom.mockReturnValue(room);
        deleteRoom.mockReturnValue(true);
        const io = { to: jest.fn(() => ({ emit: jest.fn() })), emit: jest.fn() };
        realCloseRoom(io, 'room_ab', 'game_abandoned', 'A');
        expect(ratingService.applyAbandonLoss).not.toHaveBeenCalled();
        expect(deleteRoom).toHaveBeenCalledWith('room_ab');
    });

    test('обычный абандон (без финиша): луз применяется отключившемуся', () => {
        const room = makePvpRoom({ disconnected: true }, {});
        getRoom.mockReturnValue(room);
        deleteRoom.mockReturnValue(true);
        const io = { to: jest.fn(() => ({ emit: jest.fn() })), emit: jest.fn() };
        realCloseRoom(io, 'room_ab', 'game_abandoned', 'A');
        // gameType комнаты третьим аргументом (undefined = «Память», per-game Elo)
        expect(ratingService.applyAbandonLoss).toHaveBeenCalledWith('A', 'B', undefined, expect.any(Function));
    });

    test('бот-матч: абандон-луз не применяется никогда', () => {
        const room = makePvpRoom({ disconnected: true }, {});
        room.isBotMatch = true;
        getRoom.mockReturnValue(room);
        deleteRoom.mockReturnValue(true);
        realCloseRoom({ to: () => ({ emit: jest.fn() }) }, 'room_ab', 'game_abandoned', 'A');
        expect(ratingService.applyAbandonLoss).not.toHaveBeenCalled();
    });
});
