const db = require('../db');
const logger = require('../utils/logger');
const { getRoom, deleteRoom, markRoomsDirty, broadcastRoomsList } = require('./roomManager');
const { invalidateLeaderboard } = require('./leaderboardService');
const botTracker = require('./botTracker');
// addGameResult больше не вызывается отсюда: запись матча целиком ведёт
// durable-журнал (finishJournal.defer → attempt → gameHistory.addGameResult).
const outboxService = require('./outboxService');
const finishJournal = require('./finishJournal');
const { playBotTurn } = require('./botLogic');
const crypto = require('crypto');
const { cleanChatHistory } = require('../websocket/chatHandlers');
const coinsService = require('./coinsService');
const hintSettings = require('./hintSettings');
const rematchService = require('./rematchService');
const friendNotifier = require('./friendNotifier');
const { clearRejoinTimer } = require('../websocket/state/roomState');

const BASE_POINTS = 2;
const PROCESSING_SAFETY_MS = 2000;

const { hit, clearRateStoreTimer } = require('../utils/rateStore');

let leaderboardDebounceTimer = null;
function debouncedInvalidateLeaderboard(io) {
    if (leaderboardDebounceTimer) clearTimeout(leaderboardDebounceTimer);
    leaderboardDebounceTimer = setTimeout(() => {
        leaderboardDebounceTimer = null;
        invalidateLeaderboard(io);
    }, 500);
}

// Повторная фиксация финиша (аудит 3, P2): разовый сбой БД (короткий
// недоступный интервал, рестарт, таймаут) не должен терять результат матча.
// addGameResult атомарен: неудачная попытка откатывается ЦЕЛИКОМ (в БД нет
// ни истории, ни наград, ни Elo), повтор начинается с чистого листа — реф
// coin_awards тоже откатился, двойного начисления не будет. Дедлоки уже
// ретраятся внутри db.transaction, более долгие сбои — ниже.
// Аудит 5, P1: durable-журнал — единственный драйвер записи финиша. Payload
// с finishKey попадает на диск (fsync) ДО первой попытки БД: крэш процесса
// между «финиш сыгран» и коммитом больше не теряет результат — recover()
// при старте дочитает журнал и доведёт до БД (exactly-once обеспечивает
// уникальный game_history.finish_key, миграция 006). Раньше журнал
// подключался только после двух неудачных попыток — между финишем и первой
// записью на диск оставалось «слепое окно».
// Колбэк вызывается дважды: сначала cb(err) после второй неудачной попытки
// («отложено, покажи итог без дельт»), затем после фактической записи
// cb(null, res) — обновить экран. Оба вызова — из журнала.

function recordFinish(data, cb) {
    finishJournal.defer(data, cb);
}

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

// ─── helpers ──────────────────────────────────────────────────────────────────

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
        finishGame(io, room, roomId);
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

// ─── main entry point ─────────────────────────────────────────────────────────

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

// coinsUpdate по наградам, начисленным в транзакции addGameResult
// (этап 2.3): единственное место эмита наград за матч, чтобы событие
// уходило только после фактического коммита.
function emitGameCoins(io, res) {
    if (io && res && Array.isArray(res.coins)) {
        res.coins.forEach(c => io.to('user_' + c.userId).emit('coinsUpdate', {
            coins: c.balance, delta: c.delta, reason: c.reason
        }));
    }
}

function finishGame(io, room, roomId) {
    // Аудит WS-sweep (P1): защита от ДВОЙНОГО финиша. Раньше room.finishing
    // выставлялся только в error-ветке отложенной записи, а на входе функции
    // ничего не проверялось: гонка «последний cardClick → disconnect в том же
    // тике» успевала вызвать finishGame дважды, каждый раз с НОВЫМ
    // crypto.randomUUID() — дедуп в БД по finish_key не срабатывал, и матч
    // записывался дважды (двойные монеты/Elo/квест-прогресс). Флаг ставится
    // СИНХРОННО до recordFinish, поэтому повторный вызов из любого события
    // (disconnect, abandon, повторный match) отпадает сразу. Проверка status
    // толерантна к отсутствию поля: все прод-комнаты имеют status, а существующие
    // тесты передают комнаты без него.
    if (!room || room.finishing || (room.status && room.status !== 'playing')) return;
    room.finishing = true;

    const category = room.category;
    const failedFlips = room.failedFlips || 0;
    const maxCombo = room.maxCombo || 0;
    const gridSize = room.gridSize || 6;

    const cfg = hintSettings.get();
    const base = cfg.win_coins_base || 30;
    const GRID_MULT = { 4: 0.5, 6: 1.0, 8: 2.0 };
    const mult = GRID_MULT[gridSize] || 1.0;
    const winCoins = Math.round(base * mult);
    const drawCoins = Math.round(winCoins * 2 / 3);
    const lossCoins = Math.round(winCoins / 3);

    let rematchKey = null;

    // Экран итогов и очистка комнаты разделены (аудит 4, P1): при отложенной
    // записи финиша игроки сразу получают итоговый экран (без дельт), но
    // комната остаётся жить — когда durable-журнал доведёт запись до БД,
    // экран обновится настоящими дельтами и только тогда комната удалится.
    const emitGameOver = (streaks, ratings) => {
        const payload = {
            players: room.players.map(p => ({ id: p.id, name: p.name, avatar: p.avatar, score: p.score })),
            failedFlips: room.failedFlips || 0,
            maxCombo: room.maxCombo || 0,
            maxComboMultiplier: room.maxComboMultiplier || 1,
            rematchKey,
            isBotMatch: !!room.isBotMatch
        };
        if (streaks) payload.streaks = streaks;
        if (ratings) payload.ratings = ratings;
        io.to(roomId).emit('gameOver', payload);
    };

    const cleanupRoom = () => {
        cleanChatHistory(roomId);
        // Освобождаем inGameUsers ДО удаления комнаты (пока есть доступ к players)
        room.players.forEach(p => {
            if (p.id && p.id !== 'bot_cpu') {
                friendNotifier.setUserInGame(p.id, false);
                // Аудит WS-sweep (P3): после естественного финиша rejoin-запись
                // отключавшегося участника больше не нужна — комнаты нет, а без
                // очистки isUserInAnyRoom молча блокировал ему новые игры до
                // 10 минут (closeRoom чистит записи только при deleted === true,
                // но после финиша комната уже удалена и ветка не срабатывала)
                clearRejoinTimer(p.id);
            }
        });
        deleteRoom(roomId);
        broadcastRoomsList(io);
    };

    const sendGameOver = (streaks, ratings) => {
        emitGameOver(streaks, ratings);
        cleanupRoom();
    };

    if (room.isBotMatch) {
        const human = room.players.find(p => !p.isBot);
        const bot = room.players.find(p => p.isBot);
        if (human) {
            botTracker.markFinished(human.id);
            const isWinner = human.score > bot.score;
            const isDraw = human.score === bot.score;
            const outcome = isWinner ? 'win' : isDraw ? 'draw' : 'loss';
            const reward = isWinner ? winCoins : isDraw ? drawCoins : lossCoins;
            const humanHintsUsed = (room.hintsState && room.hintsState[human.id]) ? (room.hintsState[human.id].count || 0) : 0;
            // Exactly-once ключ финиша (аудит 4, P1): единый для быстрых
            // ретраев и журнала; уникальность в БД — миграция 006
            const finishKey = crypto.randomUUID();
            // Событие побочных эффектов для outbox (аудит 3, P2-4): контекст
            // игрока для квестов (персональное комбо) и проверок достижений
            const outboxEvents = [{
                userId: human.id,
                quest: { isWinner, maxCombo: (room.playerMaxCombo && room.playerMaxCombo[human.id]) || 0 },
                check: {
                    isBotGame: true, botDifficulty: room.botDifficulty,
                    isWinner, category, maxCombo, failedFlips, gridSize,
                    myScore: human.score, oppScore: bot.score, hintsUsed: humanHintsUsed
                }
            }];
            recordFinish({
                player1Id: human.id, player2Id: null,
                player1Name: human.name, player2Name: bot.name,
                player1Score: human.score, player2Score: bot.score,
                category, isBotGame: true, botDifficulty: room.botDifficulty,
                failedFlips, maxCombo, gridSize,
                // Награда за матч — в транзакции addGameResult (этап 2.3)
                rewards: [{ userId: human.id, amount: reward, reason: outcome }],
                // Лидерборд — в общей транзакции финиша (аудит P2)
                leaderboard: [{ userId: human.id, score: human.score }],
                outboxEvents,
                finishKey
            }, (err, res) => {
                if (err) {
                    // Быстрые ретраи исчерпаны, финиш отложен в durable-журнал:
                    // в БД нет частичных записей, попытки продолжаются. Игроки
                    // видят итог без дельт, комната НЕ удаляется — когда запись
                    // дойдёт до БД, экран обновится и комната очистится
                    logger.error({ err, finishKey }, 'finishGame: bot match deferred to finish journal');
                    room.finishing = true;
                    emitGameOver(null, null);
                    return;
                }
                emitGameCoins(io, res);
                // Квесты/достижения больше не выполняются здесь напрямую:
                // они опубликованы событием в транзакции финиша, воркер
                // outbox доводит их после коммита (kick — мгновенный запуск)
                outboxService.kick();
                sendGameOver(null, null);
            });
        } else {
            sendGameOver(null, null);
        }
    } else {
        const p1 = room.players[0], p2 = room.players[1];
        if (p1 && p2) {
            const p1HintsUsed = (room.hintsState && room.hintsState[p1.id]) ? (room.hintsState[p1.id].count || 0) : 0;
            const p2HintsUsed = (room.hintsState && room.hintsState[p2.id]) ? (room.hintsState[p2.id].count || 0) : 0;
            const p1Outcome = p1.score > p2.score ? 'win' : p1.score === p2.score ? 'draw' : 'loss';
            const p2Outcome = p2.score > p1.score ? 'win' : p2.score === p1.score ? 'draw' : 'loss';
            const p1Reward = p1Outcome === 'win' ? winCoins : p1Outcome === 'draw' ? drawCoins : lossCoins;
            const p2Reward = p2Outcome === 'win' ? winCoins : p2Outcome === 'draw' ? drawCoins : lossCoins;
            // Exactly-once ключ финиша (аудит 4, P1) — как в бот-ветке
            const finishKey = crypto.randomUUID();
            // События побочных эффектов обоих игроков для outbox (аудит 3, P2-4)
            const outboxEvents = [
                {
                    userId: p1.id,
                    quest: { isWinner: p1.score > p2.score, maxCombo: (room.playerMaxCombo && room.playerMaxCombo[p1.id]) || 0 },
                    check: { isBotGame: false, isWinner: p1.score > p2.score, category, maxCombo, failedFlips, gridSize, myScore: p1.score, oppScore: p2.score, hintsUsed: p1HintsUsed }
                },
                {
                    userId: p2.id,
                    quest: { isWinner: p2.score > p1.score, maxCombo: (room.playerMaxCombo && room.playerMaxCombo[p2.id]) || 0 },
                    check: { isBotGame: false, isWinner: p2.score > p1.score, category, maxCombo, failedFlips, gridSize, myScore: p2.score, oppScore: p1.score, hintsUsed: p2HintsUsed }
                },
            ];
            recordFinish({
                player1Id: p1.id, player2Id: p2.id,
                player1Name: p1.name, player2Name: p2.name,
                player1Score: p1.score, player2Score: p2.score,
                category, isBotGame: false,
                failedFlips, maxCombo, gridSize,
                // Награды обоих игроков — в транзакции addGameResult (этап 2.3)
                rewards: [
                    { userId: p1.id, amount: p1Reward, reason: p1Outcome },
                    { userId: p2.id, amount: p2Reward, reason: p2Outcome },
                ],
                // Единая транзакция финиша (аудит P2 — согласованность): история
                // матча, награды, Elo, серии и лидерборд фиксируются одним
                // коммитом. «Рейтинг без истории» и «история без наград»
                // стали невозможны: сбой БД откатывает всё разом.
                rating: { p1Id: p1.id, p1Score: p1.score, p2Id: p2.id, p2Score: p2.score },
                leaderboard: [
                    { userId: p1.id, score: p1.score },
                    { userId: p2.id, score: p2.score },
                ],
                outboxEvents,
                finishKey
            }, (err, res) => {
                if (err) {
                    // Быстрые ретраи исчерпаны, финиш отложен в durable-журнал
                    // (аудит 4, P1): результат матча больше не теряется. Игроки
                    // получают итог без дельт, комната остаётся — после записи
                    // в БД экран обновится настоящими дельтами
                    logger.error({ err, finishKey }, 'finishGame: match finish deferred to finish journal');
                    room.finishing = true;
                    emitGameOver(null, null);
                    return;
                }
                emitGameCoins(io, res);
                // Квесты/достижения — через outbox (аудит 3, P2-4): события
                // записаны в БД транзакцией финиша, kick запускает воркера сразу
                outboxService.kick();
                sendGameOver(res.streaks || {}, res.ratings || null);
            });

            rematchKey = `${[p1.id, p2.id].sort().join('_')}_${Date.now()}`;
            rematchService.createRematch(rematchKey, {
                p1Id: p1.id, p2Id: p2.id,
                p1Name: p1.name, p2Name: p2.name,
                p1Avatar: p1.avatar || '😶', p2Avatar: p2.avatar || '😶',
                category, gridSize
            });
        } else {
            sendGameOver(null, null);
        }
    }

    debouncedInvalidateLeaderboard(io);
}

async function throttleCardClick(userId) {
    // Антифлуд: до 10 кликов в секунду на игрока (счётчик в Redis, общий
    // для инстансов; при недоступности — в памяти). Окно достаточно широкое,
    // чтобы не мешать живой игре: быстрый переворот второй карты пары
    // проходит за один клик. Логику ходов всё равно сторожит
    // processCardFlip (processing, очередь хода, дубли карт).
    return hit('click', String(userId), 1000, 10);
}

function clearThrottleInterval() {
    clearRateStoreTimer();
    if (leaderboardDebounceTimer) {
        clearTimeout(leaderboardDebounceTimer);
        leaderboardDebounceTimer = null;
    }
}

module.exports = { processCardFlip, finishGame, throttleCardClick, clearThrottleInterval, scheduleBotTurn };
