// Игровой модуль «Память» (найди пару) — контракт docs/GAME_MODULE.md.
// Phase 1a: правила вырезаны из services/gameLogic.js БЕЗ изменения поведения.
// Phase 1b: сюда же переехали конфигурация комнаты (сетки/категории/колода),
// хендлер useHint и осколки spectator/rejoin — оболочка больше не знает
// правил «памяти».
//
// Сервисы: листовые зависимости (db, logger, coinsService, hintSettings,
// roomManager, botLogic) требуют напрямую — циклов нет; ЕДИНСТВЕННАЯ
// привилегированная операция — finishGame, только через registry.getShell():
// модуль физически не может записать итог/награды в обход оболочки.

const crypto = require('crypto');
const registry = require('../../services/gameRegistry');
const { playBotTurn } = require('../../services/botLogic');
const { getRoom } = require('../../services/roomManager');
const db = require('../../db');
const logger = require('../../utils/logger');
const coinsService = require('../../services/coinsService');
const hintSettings = require('../../services/hintSettings');

const BASE_POINTS = 2;
const PROCESSING_SAFETY_MS = 2000;
// Множитель награды за победу от размера сетки (6×6 — эталон 1.0)
const GRID_MULT = { 4: 0.5, 6: 1.0, 8: 2.0 };

// ─── конфигурация комнаты (контракт §2) ──────────────────────────────────────

const VALID_GRID_SIZES = [4, 6, 8];
// Сложности бота — прерогатива модуля (оболочка знает только «есть бот»)
const VALID_DIFFICULTIES = ['easy', 'medium', 'hard', 'grandmaster'];
const BOT_AVATARS = { easy: '🐥', medium: '🤖', hard: '🧠', grandmaster: '💀' };

const UNICODE_POOL = [...new Set([
    '🍕','🍔','🌮','🍣','🍜','🍩','🎂','🍦','🍓','🍉','🥑','🌽',
    '🐶','🐱','🐭','🦊','🐻','🦁','🐯','🐸','🦋','🦄','🐉','🦅',
    '⚽','🏀','🎮','🎸','🏆','🎯','🎲','🏊','🏂','🎪','🎠','🎡',
    '🚗','✈️','🚀','🚂','🛸','🚁','⛵','🚲','🛹','🚜','🏎️','🛰️',
    '💻','📱','⌚','💎','📷','🔭','🔬','💡','🔮','🧩','🗝️','⚙️',
    '💯','🔥','❤️','✨','🌈','⭐','💫','🌟','🌊','🌸','🍀','🌙',
    '🦩','🦝','🦦','🦔','🦥','🦕','🦖','🦜','🦚','🦈','🐠','🐙',
    '🍋','🍊','🍇','🍒','🥝','🍑','🥭','🌶️','🧄','🫐','🥥','🍄',
    '🎀','🎁','🎈','🎉','🪄','🎻','🥁','🎺','🎷','🪕','🎹','🎤',
    '🏰','🏯','🗽','🗿','🏛️','⛺','🏔️','🌋','⛰️','🏝️','🌅','🎑',
    '🧲','🧸','🪆','🎭','🎨','🖼️','🏺','🗺️','🧭','🔑','🪬','🏵️',
])];

function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function generateDeck(totalPairs) {
    const values = [];
    for (let i = 1; i <= totalPairs; i++) values.push(i, i);
    return shuffleArray(values);
}

function pickUnicodeEmojis(count) {
    return shuffleArray(UNICODE_POOL).slice(0, count);
}

// Синхронная часть валидации конфига: кламп сетки и нормализация категории
function parseConfig(data) {
    const gridSize = VALID_GRID_SIZES.includes(Number(data.gridSize)) ? Number(data.gridSize) : 6;
    const category = (data.category || 'animals').toString().substring(0, 30).trim();
    return { category, gridSize, totalPairs: (gridSize * gridSize) / 2 };
}

function clampDifficulty(difficulty) {
    return VALID_DIFFICULTIES.includes(difficulty) ? difficulty : 'medium';
}

// Категории — таблица БД «памяти» (эмотив-наборы); перенесены из roomState
function validateCategory(safeCategory, callback) {
    if (safeCategory === 'unicode') return callback(true, null);
    db.get('SELECT id, emojis FROM categories WHERE key_name = ?', [safeCategory], (err, row) => {
        if (!err && row) {
            const arr = (row.emojis || '').split(',').map(e => e.trim()).filter(Boolean);
            const isImg = arr.length > 0 && arr[0].startsWith('/uploads/');
            callback(true, isImg ? arr : null);
        } else {
            callback(false, null);
        }
    });
}

function getCategoryEmojis(safeCategory, callback) {
    if (safeCategory === 'unicode') return callback(null);
    db.get('SELECT emojis FROM categories WHERE key_name = ?', [safeCategory], (err, row) => {
        if (!err && row && row.emojis) {
            const arr = row.emojis.split(',').map(e => e.trim()).filter(Boolean);
            const isImg = arr.length > 0 && arr[0].startsWith('/uploads/');
            callback(isImg ? arr : null);
        } else {
            callback(null);
        }
    });
}

// Эмотив-заголовок карт: unicode-пул для 'unicode', иначе картинки категории
function pickCategoryEmojis(category, totalPairs, imageEmojis) {
    return category === 'unicode' ? pickUnicodeEmojis(totalPairs) : (imageEmojis || undefined);
}

// Игровые поля комнаты. deal=false — ожидающая комната (колода сдаётся при
// join соперника); deal=true — партия стартует сразу (бот, реванш).
function buildFields(gridSize, totalPairs, deal) {
    return {
        deck: deal ? generateDeck(totalPairs) : [],
        openedCards: [], matchedPairs: [],
        turnIndex: 0,
        cardStats: Array(gridSize * gridSize).fill(0),
        matchedCards: {}, hintsState: {}
    };
}

function dealDeck(totalPairs) {
    return generateDeck(totalPairs);
}

// ─── игровое ядро (Phase 1a) ──────────────────────────────────────────────────

function shell() { return registry.getShell(); }

function upsertCardStat(userId, category, cardValue) {
    const cb = (err) => { if (err) logger.warn({ err, userId, category, cardValue }, 'upsertCardStat failed'); };
    db.run(
        'INSERT INTO user_card_stats (user_id, category, card_value, matches) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE matches = matches + 1',
        [userId, category, cardValue], cb
    );
}

function releaseProcessing(room) {
    room.processing = false;
    if (room._processingTimer) {
        clearTimeout(room._processingTimer);
        room._processingTimer = null;
    }
}

function armProcessing(room, roomId) {
    room.processing = true;
    room._processingTimer = setTimeout(() => {
        const r = getRoom(roomId);
        if (r && r.processing) {
            r.processing = false;
            r._processingTimer = null;
        }
    }, PROCESSING_SAFETY_MS);
}

function scheduleBotTurn(io, roomId, delayMs) {
    const captured = roomId;
    setTimeout(() => {
        const r = getRoom(captured);
        if (r && r.status === 'playing' && r.players[r.turnIndex]?.isBot) {
            playBotTurn(io, captured, processCardFlip);
        }
    }, delayMs);
}

function emitBotComboComment(io, room, roomId, comboCount) {
    const bot = room.players.find(p => p.isBot);
    if (!bot) return;
    const pool = comboCount === 3
        ? ['bot_combo_3_0','bot_combo_3_1','bot_combo_3_2','bot_combo_3_3']
        : ['bot_combo_5_0','bot_combo_5_1','bot_combo_5_2','bot_combo_5_3'];
    const msgKey = pool[Math.floor(Math.random() * pool.length)];
    const captured = roomId;
    setTimeout(() => {
        const r = getRoom(captured);
        if (r && r.status === 'playing') {
            io.to(captured).emit('chatMessage', { username: bot.name, avatar: '🤖', msgKey, ts: Date.now(), isBot: true });
        }
    }, 700);
}

function handleMatch(io, room, roomId, playerId, i1, i2) {
    const currentPlayer = room.players[room.turnIndex];
    currentPlayer.combo = (currentPlayer.combo || 0) + 1;
    const comboCount = currentPlayer.combo;
    const multiplier = comboCount >= 2 ? Math.min(1 + (comboCount - 1) * 0.5, 3) : 1;
    currentPlayer.score += Math.round(BASE_POINTS * multiplier);

    const matchedValue = room.deck[i1];
    room.matchedPairs.push(matchedValue);
    room.openedCards = [];

    if (comboCount > (room.maxCombo || 0)) room.maxCombo = comboCount;
    // Персональный максимум комбо игрока — для ежедневных квестов
    if (playerId !== 'bot_cpu') {
        if (!room.playerMaxCombo) room.playerMaxCombo = {};
        if (comboCount > (room.playerMaxCombo[playerId] || 0)) room.playerMaxCombo[playerId] = comboCount;
    }
    if (multiplier > (room.maxComboMultiplier || 1)) room.maxComboMultiplier = multiplier;

    // BUG FIX: reset extraTurn flag on match — previously it persisted forever
    const hs = room.hintsState && room.hintsState[playerId];
    if (hs && hs.extraTurn) hs.extraTurn = false;

    if (playerId !== 'bot_cpu') {
        const comboCoins = comboCount === 2 ? 5 : comboCount === 3 ? 10 : comboCount === 4 ? 20 : comboCount >= 5 ? 30 : 0;
        if (comboCoins > 0) coinsService.awardCoins(playerId, comboCoins, io, 'combo_' + comboCount);
        upsertCardStat(playerId, room.category, matchedValue);
    }

    const matchColor = (room.turnIndex === 0 ? room.players[0]?.matchColor : room.players[1]?.matchColor) ||
        (room.turnIndex === 0 ? '#1ba1e2' : '#f09609');
    room.matchedCards[i1] = { value: matchedValue, color: matchColor };
    room.matchedCards[i2] = { value: matchedValue, color: matchColor };

    io.to(roomId).emit('matchFound', {
        indices: [i1, i2],
        players: room.players.map(p => ({ id: p.id, score: p.score })),
        matchColor
    });

    releaseProcessing(room);

    if (room.isBotMatch && !currentPlayer.isBot && (comboCount === 3 || comboCount === 5)) {
        emitBotComboComment(io, room, roomId, comboCount);
    }

    if (room.matchedPairs.length === room.totalPairs) {
        shell().finishGame(io, room, roomId);
    } else if (room.players[room.turnIndex].isBot) {
        scheduleBotTurn(io, roomId, 2200);
    }
}

function handleMiss(io, room, roomId, i1, i2) {
    room.failedFlips = (room.failedFlips || 0) + 1;
    room.players[room.turnIndex].combo = 0;
    releaseProcessing(room);
    const captured = roomId;
    setTimeout(() => {
        const currentRoom = getRoom(captured);
        if (!currentRoom) return;
        io.to(captured).emit('matchFailed', { indices: [i1, i2] });
        currentRoom.openedCards = [];
        const currentPlayerId = currentRoom.players[currentRoom.turnIndex].id;
        const hs = currentRoom.hintsState && currentRoom.hintsState[currentPlayerId];
        if (hs && hs.extraTurn) {
            hs.extraTurn = false;
            io.to(captured).emit('extraTurnUsed', { playerId: currentPlayerId });
        } else {
            currentRoom.turnIndex = (currentRoom.turnIndex + 1) % 2;
            io.to(captured).emit('turnChanged', currentRoom.players[currentRoom.turnIndex].id);
        }
        if (currentRoom.players[currentRoom.turnIndex].isBot) {
            scheduleBotTurn(io, captured, 1600);
        }
    }, 1000);
}

function processCardFlip(io, roomId, playerId, cardIndex) {
    const room = getRoom(roomId);
    if (!room || room.status !== 'playing' || room.players[room.turnIndex].id !== playerId) return;
    if (room.processing) return;
    if (!Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex >= room.deck.length) return;
    if (room.openedCards.includes(cardIndex) || room.openedCards.length >= 2 || room.matchedPairs.includes(room.deck[cardIndex])) return;

    armProcessing(room, roomId);

    try {
        room.openedCards.push(cardIndex);
        room.cardStats[cardIndex]++;

        if (room.isBotMatch) {
            if (!room.botMemory) room.botMemory = {};
            room.botMemory[cardIndex] = room.deck[cardIndex];
        }

        io.to(roomId).emit('cardOpened', { index: cardIndex, value: room.deck[cardIndex], stats: room.cardStats[cardIndex] });

        if (room.openedCards.length === 2) {
            const [i1, i2] = room.openedCards;
            if (room.deck[i1] === room.deck[i2]) {
                handleMatch(io, room, roomId, playerId, i1, i2);
            } else {
                handleMiss(io, room, roomId, i1, i2);
            }
        } else {
            releaseProcessing(room);
            if (room.players[room.turnIndex].isBot) {
                scheduleBotTurn(io, roomId, 1300);
            }
        }
    } catch (err) {
        logger.error({ err }, 'processCardFlip error');
        releaseProcessing(room);
    }
}

// ─── хендлер подсказок (Phase 1b: перенос из websocket/handlers/game.js) ─────
// Оболочка к этому моменту гарантирует: userId из сессии, rate-limit,
// комната существует, статус playing, вызывающий — участник, матч не доигрывается.

function useHint(io, socket, userId, room, data) {
    const hintType = data.type;
    const cfg = hintSettings.get();
    const HINT_COSTS = {
        reveal_one: cfg.hint_cost_reveal_one,
        reveal_pair: cfg.hint_cost_reveal_pair,
        extra_turn: cfg.hint_cost_extra_turn
    };
    // Аудит WS-sweep (P3, hardening): lookup только СВОИХ свойств —
    // type вроде 'constructor'/'toString'/'__proto__' проходил по цепочке
    // прототипа (унаследованные члены truthy) и тратил слот лимита на
    // неизвестный тип. Эксплуатируемого эффекта не было, но паттерн хрупок.
    const cost = Object.hasOwn(HINT_COSTS, hintType) ? HINT_COSTS[hintType] : undefined;
    if (!cost && cost !== 0) return;

    if (!room.hintsState) room.hintsState = {};
    if (!room.hintsState[userId]) room.hintsState[userId] = { count: 0, extraTurn: false };
    const hs = room.hintsState[userId];
    if (hs.count >= cfg.hint_limit) { socket.emit('hintError', { reason: 'limit_reached' }); return; }

    // Подсказка готовится ДО списания монет: отказ «нет применимых карт»
    // не должен стоить денег (раньше spendCoins шёл первым, и при
    // no_cards монеты оставались списанными). Счётчик подсказок тоже
    // не тратится на неисполнимую попытку.
    let hintPayload = null;
    if (hintType === 'reveal_one') {
        const unmatched = [];
        room.deck.forEach((val, idx) => {
            if (!room.matchedPairs.includes(val) && !room.openedCards.includes(idx)) {
                unmatched.push({ index: idx, value: val });
            }
        });
        if (!unmatched.length) { socket.emit('hintError', { reason: 'no_cards' }); return; }
        const pick = unmatched[Math.floor(Math.random() * unmatched.length)];
        hintPayload = { type: 'reveal_one', cards: [pick] };

    } else if (hintType === 'reveal_pair') {
        const unmatchedVals = [...new Set(
            room.deck.filter((val, idx) => !room.matchedPairs.includes(val) && !room.openedCards.includes(idx))
        )];
        if (!unmatchedVals.length) { socket.emit('hintError', { reason: 'no_cards' }); return; }
        const targetVal = unmatchedVals[Math.floor(Math.random() * unmatchedVals.length)];
        const indices = [];
        room.deck.forEach((val, idx) => {
            if (val === targetVal && !room.openedCards.includes(idx)) indices.push(idx);
        });
        hintPayload = { type: 'reveal_pair', cards: indices.map(i => ({ index: i, value: targetVal })) };

    } else { // extra_turn: карты не нужны, применим всегда
        hintPayload = { type: 'extra_turn', cards: [] };
    }

    hs.count++;

    // Аудит 8, P2: стоимость 0 разрешена настройками (админ может сделать
    // подсказку бесплатной), но контракт spendCoins отвергает amount <= 0
    // («invalid» — защита от багов начисления). Без отдельной ветки
    // «бесплатная» подсказка падала бы с not_enough_coins и тратила
    // счётчик. Ноль обходим без списания: монеты не трогаем, coinsUpdate
    // не шлём.
    const grantHint = () => {
        if (hintType === 'extra_turn') hs.extraTurn = true;
        socket.emit('hintReveal', hintPayload);
    };
    if (cost > 0) {
        coinsService.spendCoins(userId, cost, (err, result) => {
            if (err || !result.ok) {
                hs.count--;
                // Аудит Memcoin-sweep (P3): сбой БД больше не маскируется
                // под «не хватает монет» (иначе игрок с достаточным
                // балансом безуспешно ретраил нехватку, тратя счётчик).
                // Поле current убрано — spendCoins его не возвращал,
                // клиент всегда видел 0.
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

// ─── осколки состояний для зрителя и ребджойна (Phase 1b) ────────────────────
// Инвариант 7: секреты партии не утекают — deck сюда не входит НИКОГДА,
// value открывается только для уже открытых/собранных карт.

function spectatorState(room) {
    return {
        matchedCards: room.matchedCards,
        cardStats: room.cardStats,
        openedCards: room.openedCards.map(idx => ({ index: idx, value: room.deck[idx], stats: room.cardStats[idx] }))
    };
}

function rejoinState(room) {
    return {
        matchedCards: room.matchedCards,
        openedCards: room.openedCards.map(idx => ({ index: idx, value: room.deck[idx] })),
        cardStats: room.cardStats
    };
}

// ─── итог партии (контракт §3) ────────────────────────────────────────────────

// Сборка стандартизованного результата. Формулы наград и quest/check — ровно
// те, что были в finishGame до выноса (behavior-preserving): награда
// win/draw/loss от win_coins_base × GRID_MULT, hintsUsed из hintsState.
function buildFinishResult(room) {
    const cfg = hintSettings.get();
    const base = cfg.win_coins_base || 30;
    const gridSize = room.gridSize || 6;
    const mult = GRID_MULT[gridSize] || 1.0;
    const winCoins = Math.round(base * mult);
    const drawCoins = Math.round(winCoins * 2 / 3);
    const lossCoins = Math.round(winCoins / 3);
    const category = room.category;
    const failedFlips = room.failedFlips || 0;
    const maxCombo = room.maxCombo || 0;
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
                quest: { isWinner, maxCombo: (room.playerMaxCombo && room.playerMaxCombo[human.id]) || 0 },
                check: {
                    isBotGame: true, botDifficulty: room.botDifficulty,
                    isWinner, category, maxCombo, failedFlips, gridSize,
                    myScore: human.score, oppScore: bot.score, hintsUsed: hintsUsedOf(human.id)
                }
            }],
            display: { opponent: { name: bot.name, score: bot.score } },
            details: { category, gridSize, failedFlips, maxCombo },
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
                quest: { isWinner: p1.score > p2.score, maxCombo: (room.playerMaxCombo && room.playerMaxCombo[p1.id]) || 0 },
                check: { isBotGame: false, isWinner: p1.score > p2.score, category, maxCombo, failedFlips, gridSize, myScore: p1.score, oppScore: p2.score, hintsUsed: hintsUsedOf(p1.id) }
            },
            {
                id: p2.id, name: p2.name, score: p2.score,
                outcome: p2Outcome,
                reward: p2Outcome === 'win' ? winCoins : p2Outcome === 'draw' ? drawCoins : lossCoins,
                isWinner: p2.score > p1.score,
                quest: { isWinner: p2.score > p1.score, maxCombo: (room.playerMaxCombo && room.playerMaxCombo[p2.id]) || 0 },
                check: { isBotGame: false, isWinner: p2.score > p1.score, category, maxCombo, failedFlips, gridSize, myScore: p2.score, oppScore: p1.score, hintsUsed: hintsUsedOf(p2.id) }
            },
        ],
        display: null,
        details: { category, gridSize, failedFlips, maxCombo },
        // Реванш для 1v1: rd с память-специфичной категорией/сеткой собирает
        // модуль, сохранение pending-ключа и выдача rematchError — оболочка.
        // gameType едет в rd, чтобы старт реванша поднял ТУ ЖЕ игру
        rematchData: {
            gameType: 'memory',
            p1Id: p1.id, p2Id: p2.id,
            p1Name: p1.name, p2Name: p2.name,
            p1Avatar: p1.avatar || '😶', p2Avatar: p2.avatar || '😶',
            category, gridSize
        },
    };
}

// Метрика прогресса для антис-фермы (инвариант 4): досрочный выход из
// бот-матча с хоть одной найденной парой раньше считался «победой».
module.exports = {
    type: 'memory',
    competitive: true,
    // конфигурация комнаты
    VALID_DIFFICULTIES, BOT_AVATARS,
    parseConfig, clampDifficulty,
    validateCategory, getCategoryEmojis, pickCategoryEmojis,
    buildFields, dealDeck,
    // WS-хендлеры модуля (гварды оболочки применены)
    handlers: { useHint },
    // осколки состояний
    spectatorState, rejoinState,
    // игровое ядро
    processCardFlip,
    scheduleBotTurn,
    buildFinishResult,
    // hasProgress: есть ли смысл считать партию «начатой»
    hasProgress: (room) => Array.isArray(room.matchedPairs) && room.matchedPairs.length > 0,
};
