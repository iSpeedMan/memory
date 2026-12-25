'use strict';

// Тесты игрового модуля «Сапёр-дуэль» (games/mines): контракт оболочки §2/§3,
// сервер-авторитарная механика processCell, подсказки (лимит/стоимость/честность),
// осколки состояний без секрета партии (инвариант 7) и итоги с наградами.

jest.mock('../../services/roomManager', () => ({
    getRoom: jest.fn(),
    createRoom: jest.fn(),
    deleteRoom: jest.fn(),
    markRoomsDirty: jest.fn(),
    broadcastRoomsList: jest.fn(),
}));
jest.mock('../../services/hintSettings', () => ({
    get: jest.fn(() => ({
        hint_limit: 3, hint_cost_reveal_one: 30, hint_cost_reveal_pair: 50,
        hint_cost_extra_turn: 40, hint_cost_ms_safe: 25, hint_cost_ms_mine: 45,
        win_coins_base: 30,
    })),
}));
jest.mock('../../services/coinsService', () => ({ spendCoins: jest.fn() }));

const { getRoom } = require('../../services/roomManager');
const hintSettings = require('../../services/hintSettings');
const coinsService = require('../../services/coinsService');
const registry = require('../../services/gameRegistry');
const engine = require('../../games/mines/engine');

require('../../games'); // регистрация memory + mines

// Оболочка финиша — spy: модуль зовёт её, когда все мины захвачены
const finishGame = jest.fn();
registry.registerShell({ finishGame });

const mines = registry.get('mines');

// io-мок: io.to(roomId).emit(...) — эмиты собираются в emits[] по комнате
function makeIo() {
    const emits = [];
    const io = {
        to: () => ({ emit: (ev, payload) => emits.push({ ev, payload }) }),
        emit: (ev, payload) => emits.push({ ev, payload }),
    };
    return { io, emits };
}

function makeSocket() {
    return { emit: jest.fn() };
}

// Комната сапёра: раскладка задаётся явно — тесты детерминированы
function makeRoom({ grid = 8, deck, revealed, owners = {}, turn = 0, players } = {}) {
    const cells = grid * grid;
    return {
        id: 'room_ms_test', gameType: 'mines', status: 'playing', grid,
        gridSize: grid, totalPairs: engine.mineCountFor(grid),
        deck: deck || new Array(cells).fill(0),
        msRevealed: revealed || new Array(cells).fill(false),
        msOwners: { ...owners },
        hintsState: {},
        players: players || [
            { id: 'p1', name: 'P1', score: 0, isBot: false },
            { id: 'p2', name: 'P2', score: 0, isBot: false },
        ],
        turnIndex: turn,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    hintSettings.get.mockReturnValue({
        hint_limit: 3, hint_cost_reveal_one: 30, hint_cost_reveal_pair: 50,
        hint_cost_extra_turn: 40, hint_cost_ms_safe: 25, hint_cost_ms_mine: 45,
        win_coins_base: 30,
    });
});

describe('gameRegistry: модуль сапёра', () => {
    test('зарегистрирован и отдаётся по gameType', () => {
        expect(mines.type).toBe('mines');
        expect(mines.competitive).toBe(true);
        expect(registry.types()).toContain('mines');
    });
});

describe('конфигурация комнаты (контракт §2)', () => {
    test('parseConfig клампит сетку к 8/10/12 и считает мины', () => {
        expect(mines.parseConfig({ gridSize: 99 })).toEqual({ category: 'mines', gridSize: 8, totalPairs: 10 });
        expect(mines.parseConfig({ gridSize: 10 })).toEqual({ category: 'mines', gridSize: 10, totalPairs: 16 });
        expect(mines.parseConfig({})).toEqual({ category: 'mines', gridSize: 8, totalPairs: 10 });
    });

    test('категория фиксированная и всегда валидна', () => {
        expect(mines.clampDifficulty('nightmare')).toBe('medium');
        mines.validateCategory('anything', (ok, err) => {
            expect(ok).toBe(true);
            expect(err).toBeNull();
        });
        expect(mines.pickCategoryEmojis('mines', 10, [])).toBeUndefined();
    });

    test('buildFields: ожидающая комната без раскладки, стартующая — с ней', () => {
        const waiting = mines.buildFields(8, 10, false);
        expect(waiting.deck).toEqual([]);
        expect(waiting.msRevealed).toEqual([]);
        expect(waiting.msOwners).toEqual({});
        const playing = mines.buildFields(10, 16, true);
        expect(playing.deck).toHaveLength(100);
        expect(playing.deck.filter(v => v === -1)).toHaveLength(16);
        expect(playing.msRevealed.filter(Boolean)).toHaveLength(0);
    });

    test('dealDeck(totalPairs, room) — раскладка под размер поля КОМНАТЫ', () => {
        const deck = mines.dealDeck(16, { gridSize: 10 });
        expect(deck).toHaveLength(100);
        expect(deck.filter(v => v === -1)).toHaveLength(16);
    });

    test('onStartPayload отключает кубик, inputGuards декларируют msClick', () => {
        expect(mines.onStartPayload({})).toEqual({ dice: false });
        expect(mines.inputGuards).toEqual([{ event: 'msClick', max: 10, windowMs: 1000 }]);
    });
});

describe('engine: механика поля', () => {
    test('generateLayout: мины на месте, числа согласованы с соседями', () => {
        const layout = engine.generateLayout(8, 10);
        expect(layout).toHaveLength(64);
        expect(layout.filter(v => v === -1)).toHaveLength(10);
        layout.forEach((v, i) => {
            if (v === -1) return;
            const nb = engine.neighborsOf(i, 8).filter(n => layout[n] === -1).length;
            expect(v).toBe(nb);
        });
    });

    test('openCell: флуд нулей вскрывает соседей-числа, но не мины', () => {
        // 3×3 с миной в углу (0): центр-соседи получают 1
        const layout = [
            -1, 1, 0,
             1, 1, 0,
             0, 0, 0,
        ];
        const revealed = new Array(9).fill(false);
        const opened = engine.openCell(layout, revealed, 2, 3);
        // Классический флуд: нулевая клетка тянет ВСЕХ соседей (включая числа)
        expect(opened.map(c => c.index).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(revealed[0]).toBe(false); // мина не вскрывается флудом
    });

    test('deduce: открытая мина гасит число соседа — оставшийся сосед безопасен', () => {
        // Клетка 0 — открытая мина, клетка 1 (число 1) открыта? Нет: клетка 1
        // скрыта. Сценарий: 0 открыта как мина, 1 открыта с числом 1 → её
        // единственный скрытый сосед 2 уже «оплачен» миной 0 → 2 безопасна
        const layout = [-1, 1, 0];
        const revealed = [true, true, false];
        const d = engine.deduce(layout, revealed, 3);
        expect(d.certainMines).toEqual([]);
        expect(d.certainSafe).toContain(2);
    });

    test('deduce: конец игры — все скрытые клетки являются минами', () => {
        const layout = [-1, -1, -1];
        const revealed = [true, false, false];
        const d = engine.deduce(layout, revealed, 3);
        expect(d.certainMines.sort()).toEqual([1, 2]);
    });
});

describe('processCell: сервер-авторитарная механика', () => {
    test('мина = захват: очко, ход остаётся, msCaptured всем', () => {
        const deck = new Array(4).fill(0);
        deck[1] = -1;
        const room = makeRoom({ grid: 2, deck, turn: 0 });
        getRoom.mockReturnValue(room);
        const { io, emits } = makeIo();

        mines.processCell(io, room.id, 'p1', 1);

        expect(room.msOwners[1]).toBe('p1');
        expect(room.players[0].score).toBe(1);
        expect(room.turnIndex).toBe(0); // ход не перешёл
        expect(room.msRevealed[1]).toBe(true);
        expect(emits).toEqual([
            { ev: 'msCaptured', payload: { index: 1, ownerId: 'p1', players: [{ id: 'p1', score: 1 }, { id: 'p2', score: 0 }] } },
        ]);
    });

    test('последняя мина завершает партию через finishGame оболочки', () => {
        const deck = [-1, -1, 0, 0];
        const room = makeRoom({ grid: 2, deck, owners: { 0: 'p1' }, turn: 1, players: [
            { id: 'p1', name: 'P1', score: 1 }, { id: 'p2', name: 'P2', score: 0 },
        ] });
        room.totalPairs = 2; // обе мины на поле — последняя захват закрывает партию
        room.msRevealed[0] = true;
        getRoom.mockReturnValue(room);
        const { io } = makeIo();

        mines.processCell(io, room.id, 'p2', 1);

        expect(room.msOwners[1]).toBe('p2');
        expect(room.players[1].score).toBe(1);
        expect(finishGame).toHaveBeenCalledTimes(1);
        expect(finishGame).toHaveBeenCalledWith(io, room, room.id);
    });

    test('число = вскрытие: ход переходит, msRevealed всем', () => {
        // Мина в 0, клетка 1 — число: без флуда открывается ровно одна клетка
        const deck = [-1, 1, 1, 0];
        const room = makeRoom({ grid: 2, deck, turn: 0 });
        getRoom.mockReturnValue(room);
        const { io, emits } = makeIo();

        mines.processCell(io, room.id, 'p1', 1);

        expect(room.msRevealed[1]).toBe(true);
        expect(room.turnIndex).toBe(1);
        expect(emits[0]).toEqual({ ev: 'msRevealed', payload: { cells: [{ index: 1, value: 1 }], by: 'p1' } });
        expect(emits[1]).toEqual({ ev: 'turnChanged', payload: 'p2' });
    });

    test('повторный клик по открытой клетке и чужой ход игнорируются', () => {
        const room = makeRoom({ grid: 2, deck: [0, 0, 0, 0], turn: 0 });
        room.msRevealed[0] = true;
        getRoom.mockReturnValue(room);
        const { io, emits } = makeIo();

        mines.processCell(io, room.id, 'p1', 0); // уже открыта
        mines.processCell(io, room.id, 'p2', 2); // ход p1, не p2

        expect(emits).toEqual([]);
        expect(room.turnIndex).toBe(0);
    });

    test('extraTurn-подсказка сохраняет ход после вскрытия', () => {
        const room = makeRoom({ grid: 2, deck: [0, 0, 0, 0], turn: 0 });
        room.hintsState.p1 = { count: 1, extraTurn: true };
        getRoom.mockReturnValue(room);
        const { io, emits } = makeIo();

        mines.processCell(io, room.id, 'p1', 0);

        expect(room.hintsState.p1.extraTurn).toBe(false);
        expect(room.turnIndex).toBe(0); // ход не перешёл
        expect(emits[1]).toEqual({ ev: 'extraTurnUsed', payload: { playerId: 'p1' } });
    });
});

describe('spectatorState/rejoinState: секрет партии не утекает (инвариант 7)', () => {
    test('отдаются только открытые клетки и владельцы мин, deck не входит', () => {
        const deck = [-1, 1, 0, 0];
        const room = makeRoom({ grid: 2, deck, owners: { 0: 'p1' } });
        room.totalPairs = 2;
        room.msRevealed[0] = true;
        room.msRevealed[2] = true;

        const spec = mines.spectatorState(room);
        expect(spec.msOpen).toEqual([{ index: 0, value: -1 }, { index: 2, value: 0 }]);
        expect(spec.msOwners).toEqual({ 0: 'p1' });
        expect(spec.mineCount).toBe(2);
        expect(JSON.stringify(spec)).not.toContain('"deck"');
        expect(mines.rejoinState(room)).toEqual(spec);
    });
});

describe('useHint: стоимость, лимит, честность', () => {
    test('ms_safe без цели: hintError no_target, монеты не списываются', () => {
        // Все клетки открыты — скрытых не-мин нет
        const room = makeRoom({ grid: 2, deck: [0, 0, 0, 0], turn: 0 });
        room.msRevealed = [true, true, true, true];
        getRoom.mockReturnValue(room);
        const socket = makeSocket();

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'ms_safe' });

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'no_target' });
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
        // Строка подсказок уже создана (инициализация до поиска цели), счёт не растёт
        expect(room.hintsState.p1.count).toBe(0);
    });

    test('ms_mine: только дедуцированная мина; нет гарантии — отказ без списания', () => {
        // Всё скрыто, дедукции нет — honest-подсказка невозможна
        const room = makeRoom({ grid: 2, deck: [-1, 0, 0, 0], turn: 0 });
        getRoom.mockReturnValue(room);
        const socket = makeSocket();

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'ms_mine' });

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'no_target' });
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
    });

    test('ms_mine с дедуцированной миной: списание и приватный hintReveal', () => {
        // 2×2: клетки 1 и 2 открыты (2 и 0); у клетки 1 скрытые соседи 0 и 3,
        // remaining = 2 = числу скрытых → обе гарантированные мины
        const deck = [-1, 2, 0, -1];
        const room = makeRoom({ grid: 2, deck, turn: 0 });
        room.msRevealed[1] = true;
        room.msRevealed[2] = true;
        getRoom.mockReturnValue(room);
        const socket = makeSocket();
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: true, newBalance: 955 }));

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'ms_mine' });

        expect(coinsService.spendCoins).toHaveBeenCalledWith('p1', 45, expect.any(Function));
        expect(socket.emit).toHaveBeenCalledWith('hintReveal', expect.objectContaining({
            type: 'ms_mine',
            cells: expect.arrayContaining([expect.objectContaining({ index: expect.any(Number) })]),
        }));
        expect(room.hintsState.p1.count).toBe(1);
    });

    test('нехватка монет: count откатывается, hintError not_enough_coins', () => {
        const deck = [-1, 2, 0, -1];
        const room = makeRoom({ grid: 2, deck, turn: 0 });
        room.msRevealed[1] = true;
        room.msRevealed[2] = true;
        getRoom.mockReturnValue(room);
        const socket = makeSocket();
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: false }));

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'ms_mine' });

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'not_enough_coins', cost: 45 });
        expect(room.hintsState.p1.count).toBe(0);
    });

    test('лимит подсказок: hintError limit_reached до списания', () => {
        const room = makeRoom({ grid: 2, deck: [0, 0, 0, 0], turn: 0 });
        room.hintsState.p1 = { count: 3, extraTurn: false };
        getRoom.mockReturnValue(room);
        const socket = makeSocket();

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'ms_safe' });

        expect(socket.emit).toHaveBeenCalledWith('hintError', { reason: 'limit_reached' });
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
    });

    test('extra_turn: применяется всегда, ход сохраняется в hintsState', () => {
        const room = makeRoom({ grid: 2, deck: [0, 0, 0, 0], turn: 0 });
        getRoom.mockReturnValue(room);
        const socket = makeSocket();
        coinsService.spendCoins.mockImplementation((uid, cost, cb) => cb(null, { ok: true, newBalance: 960 }));

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'extra_turn' });

        expect(coinsService.spendCoins).toHaveBeenCalledWith('p1', 40, expect.any(Function));
        expect(room.hintsState.p1.extraTurn).toBe(true);
        expect(socket.emit).toHaveBeenCalledWith('hintReveal', { type: 'extra_turn', cells: [] });
    });

    test('неизвестный тип и lookup-инъекция отвергаются', () => {
        const room = makeRoom({ grid: 2, deck: [0, 0, 0, 0], turn: 0 });
        getRoom.mockReturnValue(room);
        const socket = makeSocket();

        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'reveal_one' });
        mines.handlers.useHint({ }, socket, 'p1', room, { type: 'constructor' });

        expect(socket.emit).not.toHaveBeenCalled();
        expect(coinsService.spendCoins).not.toHaveBeenCalled();
    });
});

describe('buildFinishResult: итоги и награды (контракт §3)', () => {
    test('бот-матч: победа человека, множитель поля 8×8 = 1.0', () => {
        const room = makeRoom({ grid: 8, turn: 0, players: [
            { id: 'h1', name: 'Human', score: 6, isBot: false },
            { id: 'bot_cpu', name: 'Bot', score: 4, isBot: true },
        ] });
        room.isBotMatch = true;
        room.botDifficulty = 'medium';

        const res = mines.buildFinishResult(room);
        expect(res.isBotGame).toBe(true);
        expect(res.humans[0].outcome).toBe('win');
        expect(res.humans[0].reward).toBe(30);
        expect(res.humans[0].isWinner).toBe(true);
        expect(res.humans[0].check).toMatchObject({ category: 'mines', gridSize: 8, myScore: 6, oppScore: 4, mineCount: 10 });
        expect(res.details).toEqual({ category: 'mines', gridSize: 8, mineCount: 10 });
    });

    test('PvP: ничья даёт 2/3 награды, реванш несёт gameType и gridSize', () => {
        const room = makeRoom({ grid: 10, turn: 0, players: [
            { id: 'p1', name: 'P1', score: 8 }, { id: 'p2', name: 'P2', score: 8 },
        ] });

        const res = mines.buildFinishResult(room);
        expect(res.isBotGame).toBe(false);
        // 30 × 1.5 = 45; ничья = 30
        expect(res.humans[0].reward).toBe(30);
        expect(res.humans[0].outcome).toBe('draw');
        expect(res.rematchData).toMatchObject({
            gameType: 'mines', p1Id: 'p1', p2Id: 'p2', category: 'mines', gridSize: 10,
        });
    });

    test('hasProgress: пустые владельцы = прогресса нет (антис-ферм)', () => {
        expect(mines.hasProgress({ msOwners: {} })).toBe(false);
        expect(mines.hasProgress({ msOwners: { 3: 'p1' } })).toBe(true);
    });
});
