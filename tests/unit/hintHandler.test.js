'use strict';

// Порядок операций useHint (этап 2.2): отказ «нет применимых карт» происходит
// ДО списания монет и не расходует счётчик подсказок; списание — только после
// того, как подсказка фактически подготовлена. Раньше spendCoins шёл первым,
// и при no_cards монеты оставались списанными без результата.

jest.mock('../../middleware/wsRateLimit', () => ({ wsRateLimit: jest.fn().mockResolvedValue(true) }));
jest.mock('../../services/roomManager', () => ({ getRoom: jest.fn() }));
jest.mock('../../services/hintSettings', () => ({
    get: jest.fn(() => ({
        hint_limit: 3,
        hint_cost_reveal_one: 30,
        hint_cost_reveal_pair: 50,
        hint_cost_extra_turn: 40
    }))
}));
jest.mock('../../services/coinsService', () => ({ spendCoins: jest.fn() }));

const { getRoom } = require('../../services/roomManager');
const coinsService = require('../../services/coinsService');
const { handleUseHint } = require('../../websocket/handlers/game');

// Асинхронная цепочка внутри хендлера (await wsRateLimit) — даём циклам событий
// раскрутиться перед проверками
const flush = () => new Promise(resolve => setImmediate(resolve));

function makeSocket(userId) {
    const handlers = {};
    const socket = {
        on: (ev, fn) => { handlers[ev] = fn; },
        emit: jest.fn(),
        rooms: new Set(['room_t']),
        request: { session: { userId } }
    };
    return { socket, handlers };
}

function makeRoom(overrides = {}) {
    return {
        status: 'playing',
        // Аудит 8: useHint проверяет участие (зритель комнаты не игрок) —
        // фикстуры комнат содержат участников, userId 5 — игрок
        players: [{ id: 5 }, { id: 6 }],
        deck: ['A', 'B', 'A', 'B'],
        matchedPairs: [],
        openedCards: [],
        hintsState: {},
        ...overrides
    };
}

beforeEach(() => {
    coinsService.spendCoins.mockReset();
    getRoom.mockReset();
});

describe('useHint ordering', () => {
    test('no_cards rejects before spending and keeps hint counter', async () => {
        // Все пары уже собраны — применимых карт нет
        const room = makeRoom({ matchedPairs: ['A', 'B'] });
        getRoom.mockReturnValue(room);
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'reveal_one' });
        await flush();

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'no_cards' });
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
        expect(room.hintsState[5].count).toBe(0);
    });

    test('reveal_pair: no applicable cards also rejects before spending', async () => {
        const room = makeRoom({ matchedPairs: ['A', 'B'] });
        getRoom.mockReturnValue(room);
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'reveal_pair' });
        await flush();

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'no_cards' });
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
    });

    test('reveal_one happy path: prepared hint, single spend, counter grows', async () => {
        const room = makeRoom();
        getRoom.mockReturnValue(room);
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: true, newBalance: 970 }));
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'reveal_one' });
        await flush();

        expect(coinsService.spendCoins).toHaveBeenCalledTimes(1);
        expect(coinsService.spendCoins).toHaveBeenCalledWith(5, 30, expect.any(Function));
        expect(socket.emit).toHaveBeenCalledWith('coinsUpdate', { coins: 970, delta: -30, reason: 'hint_reveal_one' });
        const reveal = socket.emit.mock.calls.find(c => c[0] === 'hintReveal');
        expect(reveal[1].type).toBe('reveal_one');
        expect(reveal[1].cards).toHaveLength(1);
        expect(room.hintsState[5].count).toBe(1);
    });

    test('reveal_pair reveals both cards of one value', async () => {
        const room = makeRoom({ deck: ['A', 'B', 'A', 'B'] });
        getRoom.mockReturnValue(room);
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: true, newBalance: 950 }));
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'reveal_pair' });
        await flush();

        const reveal = socket.emit.mock.calls.find(c => c[0] === 'hintReveal');
        expect(reveal[1].type).toBe('reveal_pair');
        expect(reveal[1].cards).toHaveLength(2);
        expect(new Set(reveal[1].cards.map(c => c.value)).size).toBe(1);
    });

    test('not_enough_coins: no reveal, counter rolled back', async () => {
        const room = makeRoom();
        getRoom.mockReturnValue(room);
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: false, current: 10 }));
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'reveal_one' });
        await flush();

        expect(socket.emit).toHaveBeenCalledWith('hintError', expect.objectContaining({ reason: 'not_enough_coins' }));
        expect(socket.emit.mock.calls.some(c => c[0] === 'hintReveal')).toBe(false);
        expect(room.hintsState[5].count).toBe(0);
    });

    test('limit_reached rejects before any spending', async () => {
        const room = makeRoom({ hintsState: { 5: { count: 3, extraTurn: false } } });
        getRoom.mockReturnValue(room);
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'reveal_one' });
        await flush();

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'limit_reached' });
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
        expect(room.hintsState[5].count).toBe(3);
    });

    test('extra_turn keeps working and consumes the spend', async () => {
        const room = makeRoom();
        getRoom.mockReturnValue(room);
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: true, newBalance: 960 }));
        const { socket, handlers } = makeSocket(5);
        handleUseHint({}, socket);

        handlers.useHint({ type: 'extra_turn' });
        await flush();

        expect(socket.emit).toHaveBeenCalledWith('hintReveal', { type: 'extra_turn', cards: [] });
        expect(room.hintsState[5].extraTurn).toBe(true);
        expect(room.hintsState[5].count).toBe(1);
    });
});
