'use strict';

// Аудит 8 (аудитора), P2: авторизация useHint. Зритель публичной комнаты
// проходит по факту присутствия в socket.rooms (spectateRoom делает join),
// но не является участником партии — сервер обязан отказать ему в подсказке,
// иначе он получает hintReveal с содержимым ещё скрытых карт. Плюс: подсказка
// нулевой стоимости (разрешена настройками) не должна проходить через
// spendCoins, который по контракту отвергает amount <= 0.

jest.mock('../../middleware/wsRateLimit', () => ({ wsRateLimit: jest.fn(async () => true) }));
jest.mock('../../services/roomManager', () => ({ getRoom: jest.fn() }));
jest.mock('../../services/coinsService', () => ({ spendCoins: jest.fn() }));
jest.mock('../../services/hintSettings', () => ({ get: jest.fn() }));
jest.mock('../../websocket/state/roomState', () => ({ VALID_GRID_SIZES: [4, 6, 8] }));

const { handleUseHint } = require('../../websocket/handlers/game');
const { getRoom } = require('../../services/roomManager');
const coinsService = require('../../services/coinsService');
const hintSettings = require('../../services/hintSettings');
const { wsRateLimit } = require('../../middleware/wsRateLimit');

function makeSocket(userId, roomId) {
    const handlers = {};
    return {
        on: (ev, cb) => { handlers[ev] = cb; },
        emit: jest.fn(),
        rooms: new Set(roomId ? [roomId] : []),
        request: { session: { userId } },
        _handlers: handlers
    };
}

function makeRoom(overrides = {}) {
    return Object.assign({
        status: 'playing',
        players: [{ id: 'p1' }, { id: 'p2' }],
        turnIndex: 0,
        deck: ['a', 'b', 'c', 'd'],
        openedCards: [],
        matchedPairs: [],
        hintsState: {}
    }, overrides);
}

beforeEach(() => {
    jest.clearAllMocks();
    hintSettings.get.mockReturnValue({
        hint_limit: 3,
        hint_cost_reveal_one: 30,
        hint_cost_reveal_pair: 50,
        hint_cost_extra_turn: 40
    });
});

test('зритель комнаты (не участник) не получает подсказку и не платит', async () => {
    const room = makeRoom();
    getRoom.mockReturnValue(room);
    const socket = makeSocket('spectator_1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'reveal_one' });

    expect(coinsService.spendCoins).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('hintReveal', expect.anything());
    // hintsState зрителя не создаётся
    expect(room.hintsState['spectator_1']).toBeUndefined();
});

test('участник в свой ход получает подсказку и платит монеты', async () => {
    getRoom.mockReturnValue(makeRoom());
    coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: true, newBalance: 970 }));
    const socket = makeSocket('p1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'reveal_one' });

    expect(coinsService.spendCoins).toHaveBeenCalledWith('p1', 30, expect.any(Function));
    expect(socket.emit).toHaveBeenCalledWith('coinsUpdate', { coins: 970, delta: -30, reason: 'hint_reveal_one' });
    const reveal = socket.emit.mock.calls.find(c => c[0] === 'hintReveal');
    expect(reveal[1].type).toBe('reveal_one');
    expect(reveal[1].cards[0].value).toBeDefined();
});

test('подсказка стоимостью 0 бесплатна: spendCoins не вызывается', async () => {
    hintSettings.get.mockReturnValue({
        hint_limit: 3, hint_cost_reveal_one: 0, hint_cost_reveal_pair: 50, hint_cost_extra_turn: 40
    });
    getRoom.mockReturnValue(makeRoom());
    const socket = makeSocket('p1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'reveal_one' });

    expect(coinsService.spendCoins).not.toHaveBeenCalled();
    const reveal = socket.emit.mock.calls.find(c => c[0] === 'hintReveal');
    expect(reveal).toBeDefined();
    expect(socket.emit).not.toHaveBeenCalledWith('hintError', expect.anything());
});

test('подсказка стоимостью 0 для extra_turn выставляет флаг дополнительного хода', async () => {
    hintSettings.get.mockReturnValue({
        hint_limit: 3, hint_cost_reveal_one: 30, hint_cost_reveal_pair: 50, hint_cost_extra_turn: 0
    });
    getRoom.mockReturnValue(makeRoom());
    const socket = makeSocket('p1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'extra_turn' });

    expect(coinsService.spendCoins).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('hintReveal', { type: 'extra_turn', cards: [] });
    const room = getRoom.mock.results[0].value;
    expect(room.hintsState.p1.extraTurn).toBe(true);
});

test('финиш (room.finishing) и неиграющая комната блокируют подсказку', async () => {
    getRoom.mockReturnValue(makeRoom({ finishing: true }));
    let socket = makeSocket('p1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'reveal_one' });
    expect(coinsService.spendCoins).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('hintReveal', expect.anything());

    getRoom.mockReturnValue(makeRoom({ status: 'finished' }));
    socket = makeSocket('p1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'reveal_one' });
    expect(coinsService.spendCoins).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('hintReveal', expect.anything());
});

test('лимит подсказок считается и для участников (не для зрителей)', async () => {
    const room = makeRoom();
    room.hintsState = { p1: { count: 3, extraTurn: false } };
    getRoom.mockReturnValue(room);
    const socket = makeSocket('p1', 'room_r1');
    handleUseHint({}, socket);
    await socket._handlers.useHint({ type: 'reveal_one' });

    expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'limit_reached' });
    expect(coinsService.spendCoins).not.toHaveBeenCalled();
});
