// Игровой модуль «Сапёр-дуэль» (Minesweeper Flags) — контракт docs/GAME_MODULE.md.
// Общее поле с минами, ходы по очереди: вскрыл число — ход переходит,
// вскрыл мину — забирает её (score +1) и ходит снова. Партия до последней мины.
//
// Секрет партии — раскладка мин в room.deck (формат совпадает с «колодой»
// памяти: cleanRoomData его не публикует, зритель/ребджойн получают только
// уже открытые клетки через spectatorState/rejoinState). Сервисы берутся
// напрямую (листовые зависимости), единственная привилегированная операция —
// finishGame через registry.getShell().

const registry = require('../../services/gameRegistry');
const { getRoom } = require('../../services/roomManager');
const hintSettings = require('../../services/hintSettings');
const coinsService = require('../../services/coinsService');
const engine = require('./engine');
const { botMove } = require('./bot');

// Множитель награды от размера поля (8×8 — эталон 1.0)
const MINES_GRID_MULT = { 8: 1.0, 10: 1.5, 12: 2.0 };

const VALID_DIFFICULTIES = ['easy', 'medium', 'hard', 'grandmaster'];
const BOT_AVATARS = { easy: '🐥', medium: '🤖', hard: '🧠', grandmaster: '💀' };

function shell() { return registry.getShell(); }

// ─── конфигурация комнаты (контракт §2) ──────────────────────────────────────

// Категория у сапёра своя (неймспейс лидерборда и статистики), сетка — модульная
function parseConfig(data) {
    const gridSize = engine.VALID_GRID_SIZES.includes(Number(data.gridSize)) ? Number(data.gridSize) : 8;
    return { category: 'mines', gridSize, totalPairs: engine.mineCountFor(gridSize) };
}

function clampDifficulty(difficulty) {
    return VALID_DIFFICULTIES.includes(difficulty) ? difficulty : 'medium';
}

// Категория фиксированная — всегда валидна, эмотивов у сапёра нет
function validateCategory(_safeCategory, callback) {
    callback(true, null);
}

function getCategoryEmojis(_safeCategory, callback) {
    callback(null);
}

function pickCategoryEmojis() {
    return undefined;
}

// Игровые поля комнаты. deal=false — ожидающая комната (раскладка сдаётся при
// join соперника); deal=true — партия стартует сразу (бот, реванш).
function buildFields(gridSize, totalPairs, deal) {
    const mines = engine.mineCountFor(gridSize);
    return {
        deck: deal ? engine.generateLayout(gridSize, mines) : [],
        msRevealed: deal ? new Array(gridSize * gridSize).fill(false) : [],
        msOwners: {},
        hintsState: {}
    };
}

// Сдача при join: totalPairs = число мин, размер поля приходит вторым аргументом
// (контракт: оболочка передаёт room, модуль сам знает, что ему нужно)
function dealDeck(totalPairs, room) {
    const cols = (room && room.gridSize) || 8;
    return engine.generateLayout(cols, engine.mineCountFor(cols));
}

// ─── игровое ядро ─────────────────────────────────────────────────────────────

function capturedCount(room) {
    return Object.keys(room.msOwners || {}).length;
}

function scheduleBotTurn(io, roomId, delayMs) {
    const captured = roomId;
    setTimeout(() => {
        const r = getRoom(captured);
        if (r && r.status === 'playing' && r.players[r.turnIndex]?.isBot) {
            botMove(io, captured, processCell);
        }
    }, delayMs);
}

// Клик по клетке (событие msClick, inputGuards модуля). Сервер-авторитарно:
// мина — захват (+1, ход остаётся), число — вскрытие с флудом нулей,
// ход переходит (extraTurn-подсказка сохраняет ход — как у памяти).
function processCell(io, roomId, playerId, index) {
    const room = getRoom(roomId);
    if (!room || room.status !== 'playing' || room.finishing) return;
    if (!room.players[room.turnIndex] || room.players[room.turnIndex].id !== playerId) return;
    const cols = room.gridSize || 8;
    const layout = room.deck;
    if (!Array.isArray(layout) || layout.length !== cols * cols) return;
    if (!Number.isInteger(index) || index < 0 || index >= layout.length) return;
    if (room.msRevealed[index]) return;

    if (layout[index] === -1) {
        // Мина захвачена тем, кто кликнул: очко и ход остаётся у него
        room.msRevealed[index] = true;
        if (!room.msOwners) room.msOwners = {};
        room.msOwners[index] = playerId;
        room.players[room.turnIndex].score += 1;
        io.to(roomId).emit('msCaptured', {
            index,
            ownerId: playerId,
            players: room.players.map(p => ({ id: p.id, score: p.score }))
        });
        if (capturedCount(room) >= room.totalPairs) {
            shell().finishGame(io, room, roomId);
        } else if (room.players[room.turnIndex].isBot) {
            scheduleBotTurn(io, roomId, 900);
        }
        return;
    }

    // Безопасная клетка: вскрытие (флуд для нулей) публично для всей комнаты
    const opened = engine.openCell(layout, room.msRevealed, index, cols);
    io.to(roomId).emit('msRevealed', { cells: opened, by: playerId });

    // Подсказка «ещё ход»: после безопасного вскрытия ход не переходит
    const hs = room.hintsState && room.hintsState[playerId];
    if (hs && hs.extraTurn) {
        hs.extraTurn = false;
        io.to(roomId).emit('extraTurnUsed', { playerId });
        if (room.players[room.turnIndex].isBot) scheduleBotTurn(io, roomId, 1300);
        return;
    }

    room.turnIndex = (room.turnIndex + 1) % 2;
    io.to(roomId).emit('turnChanged', room.players[room.turnIndex].id);
    if (room.players[room.turnIndex].isBot) scheduleBotTurn(io, roomId, 1600);
}

// ─── хендлер подсказок ────────────────────────────────────────────────────────
// Оболочка гарантирует: userId из сессии, rate-limit, комната playing,
// вызывающий — участник, матч не доигрывается. Стоимость — server_settings
// (hint_cost_ms_safe / hint_cost_ms_mine, extra_turn общий с памятью).

function useHint(io, socket, userId, room, data) {
    const hintType = data.type;
    const cfg = hintSettings.get();
    const HINT_COSTS = {
        ms_safe: cfg.hint_cost_ms_safe,
        ms_mine: cfg.hint_cost_ms_mine,
        extra_turn: cfg.hint_cost_extra_turn
    };
    // Lookup только СВОИХ свойств (та же защита, что у памяти): тип вроде
    // 'constructor' не должен проходить по цепочке прототипа
    const cost = Object.hasOwn(HINT_COSTS, hintType) ? HINT_COSTS[hintType] : undefined;
    if (!cost && cost !== 0) return;

    if (!room.hintsState) room.hintsState = {};
    if (!room.hintsState[userId]) room.hintsState[userId] = { count: 0, extraTurn: false };
    const hs = room.hintsState[userId];
    if (hs.count >= cfg.hint_limit) { socket.emit('hintError', { reason: 'limit_reached' }); return; }

    const cols = room.gridSize || 8;
    const layout = room.deck;
    let hintPayload = null;
    if (hintType === 'ms_safe') {
        const d = engine.deduce(layout, room.msRevealed, cols);
        // Предпочтение клетке, выведенной дедукцией; иначе любая скрытая
        // не-мина — сервер знает раскладку, подсказка всегда правдива
        const idx = d.certainSafe.length
            ? d.certainSafe[Math.floor(Math.random() * d.certainSafe.length)]
            : pickHiddenNonMine(layout, room.msRevealed);
        if (idx == null) { socket.emit('hintError', { reason: 'no_target' }); return; }
        hintPayload = { type: 'ms_safe', cells: [{ index: idx }] };

    } else if (hintType === 'ms_mine') {
        const d = engine.deduce(layout, room.msRevealed, cols);
        // Честная подсказка: только гарантированная дедукцией мина; если
        // такой нет — отказ без списания (подготовка до списания монет)
        if (!d.certainMines.length) { socket.emit('hintError', { reason: 'no_target' }); return; }
        const idx = d.certainMines[Math.floor(Math.random() * d.certainMines.length)];
        hintPayload = { type: 'ms_mine', cells: [{ index: idx }] };

    } else { // extra_turn: применимо всегда
        hintPayload = { type: 'extra_turn', cells: [] };
    }

    hs.count++;

    const grantHint = () => {
        if (hintType === 'extra_turn') hs.extraTurn = true;
        socket.emit('hintReveal', hintPayload);
    };
    if (cost > 0) {
        coinsService.spendCoins(userId, cost, (err, result) => {
            if (err || !result.ok) {
                hs.count--;
                socket.emit('hintError', err
                    ? { reason: 'db_error' }
                    : { reason: 'not_enough_coins', cost });
                return;
            }
            socket.emit('coinsUpdate', { coins: result.newBalance, delta: -cost, reason: 'hint_' + hintType });
            grantHint();
        });
    } else {
        grantHint();
    }
}

function pickHiddenNonMine(layout, revealed) {
    const candidates = [];
    for (let i = 0; i < layout.length; i++) {
        if (!revealed[i] && layout[i] !== -1) candidates.push(i);
    }
    if (!candidates.length) return null;
    return candidates[Math.floor(Math.random() * candidates.length)];
}

// ─── осколки состояний для зрителя и ребджойна ────────────────────────────────
// Инвариант 7: раскладка мин (room.deck) сюда не входит НИКОГДА — только уже
// открытые клетки (числа публичны: их видели оба игрока) и владельцы мин.

function spectatorState(room) {
    const msOpen = [];
    for (let i = 0; i < (room.msRevealed || []).length; i++) {
        if (room.msRevealed[i]) msOpen.push({ index: i, value: room.deck[i] });
    }
    return {
        msOpen,
        msOwners: room.msOwners || {},
        mineCount: room.totalPairs
    };
}

function rejoinState(room) {
    return spectatorState(room);
}

// ─── итог партии (контракт §3) ────────────────────────────────────────────────

// Награды — те же формулы, что у памяти: win_coins_base × множитель поля,
// draw = 2/3, loss = 1/3. score = захваченные мины.
function buildFinishResult(room) {
    const cfg = hintSettings.get();
    const base = cfg.win_coins_base || 30;
    const gridSize = room.gridSize || 8;
    const mult = MINES_GRID_MULT[gridSize] || 1.0;
    const winCoins = Math.round(base * mult);
    const drawCoins = Math.round(winCoins * 2 / 3);
    const lossCoins = Math.round(winCoins / 3);
    const mineCount = room.totalPairs;
    const hintsUsedOf = (id) => (room.hintsState && room.hintsState[id]) ? (room.hintsState[id].count || 0) : 0;

    if (room.isBotMatch) {
        const human = room.players.find(p => !p.isBot);
        const bot = room.players.find(p => p.isBot);
        if (!human || !bot) return null;
        const isWinner = human.score > bot.score;
        const isDraw = human.score === bot.score;
        const outcome = isWinner ? 'win' : isDraw ? 'draw' : 'loss';
        const reward = isWinner ? winCoins : isDraw ? drawCoins : lossCoins;
        return {
            isBotGame: true,
            botDifficulty: room.botDifficulty,
            humans: [{
                id: human.id, name: human.name, score: human.score,
                outcome, reward, isWinner,
                quest: { isWinner, maxCombo: 0 },
                check: {
                    isBotGame: true, botDifficulty: room.botDifficulty,
                    isWinner, category: 'mines', gridSize,
                    myScore: human.score, oppScore: bot.score, hintsUsed: hintsUsedOf(human.id),
                    mineCount
                }
            }],
            display: { opponent: { name: bot.name, score: bot.score } },
            details: { category: 'mines', gridSize, mineCount },
            rematchData: null,
        };
    }

    const p1 = room.players[0], p2 = room.players[1];
    if (!p1 || !p2) return null;
    const p1Outcome = p1.score > p2.score ? 'win' : p1.score === p2.score ? 'draw' : 'loss';
    const p2Outcome = p2.score > p1.score ? 'win' : p2.score === p1.score ? 'draw' : 'loss';
    return {
        isBotGame: false,
        humans: [
            {
                id: p1.id, name: p1.name, score: p1.score,
                outcome: p1Outcome,
                reward: p1Outcome === 'win' ? winCoins : p1Outcome === 'draw' ? drawCoins : lossCoins,
                isWinner: p1.score > p2.score,
                quest: { isWinner: p1.score > p2.score, maxCombo: 0 },
                check: { isBotGame: false, isWinner: p1.score > p2.score, category: 'mines', gridSize, myScore: p1.score, oppScore: p2.score, hintsUsed: hintsUsedOf(p1.id), mineCount }
            },
            {
                id: p2.id, name: p2.name, score: p2.score,
                outcome: p2Outcome,
                reward: p2Outcome === 'win' ? winCoins : p2Outcome === 'draw' ? drawCoins : lossCoins,
                isWinner: p2.score > p1.score,
                quest: { isWinner: p2.score > p1.score, maxCombo: 0 },
                check: { isBotGame: false, isWinner: p2.score > p1.score, category: 'mines', gridSize, myScore: p2.score, oppScore: p1.score, hintsUsed: hintsUsedOf(p2.id), mineCount }
            },
        ],
        display: null,
        details: { category: 'mines', gridSize, mineCount },
        // Реванш 1v1: оболочка хранит pending-ключ, rd собирает модуль.
        // gridSize достаточно: totalPairs реванша пересобирает parseConfig
        rematchData: {
            gameType: 'mines',
            p1Id: p1.id, p2Id: p2.id,
            p1Name: p1.name, p2Name: p2.name,
            p1Avatar: p1.avatar || '😶', p2Avatar: p2.avatar || '😶',
            category: 'mines', gridSize
        },
    };
}

// Метрика прогресса для антис-фермы (инвариант 4): досрочный выход из
// бот-матча без единой захваченной мины — партии «как не было»
module.exports = {
    type: 'mines',
    competitive: true,
    // конфигурация комнаты
    VALID_DIFFICULTIES, BOT_AVATARS,
    parseConfig, clampDifficulty,
    validateCategory, getCategoryEmojis, pickCategoryEmojis,
    buildFields, dealDeck,
    // доп. поля gameStart (у сапёра нет кубика)
    onStartPayload: () => ({ dice: false }),
    // декларативные гварды ввода: клик по клетке — не чаще 10/сек на игрока
    inputGuards: [{ event: 'msClick', max: 10, windowMs: 1000 }],
    // WS-хендлеры модуля (гварды оболочки применены)
    handlers: { msClick: (io, socket, userId, room, data) => {
        if (!data || typeof data !== 'object') return;
        processCell(io, room.id, userId, data.index);
    }, useHint },
    // осколки состояний
    spectatorState, rejoinState,
    // игровое ядро
    processCell,
    scheduleBotTurn,
    buildFinishResult,
    hasProgress: (room) => Object.keys(room.msOwners || {}).length > 0,
};
