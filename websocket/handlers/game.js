const { wsRateLimit } = require('../../middleware/wsRateLimit');
const { getRoom } = require('../../services/roomManager');
const coinsService = require('../../services/coinsService');
const hintSettings = require('../../services/hintSettings');
const { VALID_GRID_SIZES } = require('../state/roomState');

function handleCardClick(io, socket, throttleCardClick, processCardFlip) {
    socket.on('cardClick', async (cardIndex) => {
        const session = socket.request.session;
        const MAX_CARD_INDEX = VALID_GRID_SIZES[VALID_GRID_SIZES.length - 1] ** 2 - 1;
        if (typeof cardIndex !== 'number' || !Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex > MAX_CARD_INDEX) return;
        if (!(await throttleCardClick(session.userId))) return;
        const roomId = Array.from(socket.rooms).find(r => r.startsWith('room_') || r.startsWith('botRoom_'));
        if (!roomId) return;
        processCardFlip(io, roomId, session.userId, cardIndex);
    });
}

function handleUseHint(io, socket) {
    socket.on('useHint', async (data) => {
        if (!data || typeof data !== 'object') return;
        const session = socket.request.session;
        const userId = session?.userId;
        if (!userId) return;
        if (!(await wsRateLimit(userId, 'useHint', 5))) return;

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

        const roomId = Array.from(socket.rooms).find(r => r.startsWith('room_') || r.startsWith('botRoom_'));
        if (!roomId) return;
        const room = getRoom(roomId);
        if (!room || room.status !== 'playing') return;
        // Аудит 8, P2: подсказка — привилегия УЧАСТНИКА партии. Зритель
        // публичной комнаты проходит по факту присутствия в socket.rooms
        // (spectateRoom делает join в ту же комнату), но игроком не является:
        // без этой проверки он мог списать свои монеты и получить hintReveal
        // с содержимым ещё скрытых карт — утечка игровой информации за пределы
        // механики (содержимое карты можно передать участнику извне).
        // cardClick отдельной проверки не требует: processCardFlip сам сверяет
        // игрока и ход (gameLogic.processCardFlip).
        if (!room.players.some(p => p.id === userId)) return;
        // Партия доигрывается (идёт финальная запись) — новые подсказки не выдаём
        if (room.finishing) return;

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
    });
}

async function startRematchGame(io, rd) {
    const { createRoom, markRoomsDirty, broadcastRoomsList, matchCreationBlockedReason } = require('../../services/roomManager');
    const { generateRoomId, generateDeck, pickUnicodeEmojis, getCategoryEmojis, getPlayerStats } = require('../state/roomState');
    const { cleanRoomData } = require('../../utils/helpers');
    const hintSettingsSvc = require('../../services/hintSettings');
    const friendNotifier = require('../../services/friendNotifier');

    // Аудит 6, P2: деградация durable-журнала — реванш не создаётся. Исключение
    // уходит в существующий catch в requestRematch и доезжает до обоих игроков
    // как rematchError; тяжёлую работу (БД, генерация колоды) не начинаем.
    if (matchCreationBlockedReason()) throw new Error('finish journal degraded — match creation blocked');

    const { p1Id, p2Id, p1Name, p2Name, p1Avatar, p2Avatar, category, gridSize } = rd;
    const { MAX_ROOMS, rejoinableRooms } = require('../state/roomState');
    const { getAllRooms } = require('../../services/roomManager');
    const { getUserSocketCount } = require('../state/connections');

    // Аудит WS-sweep (P2): раньше реванш создавался без проверки занятости и
    // онлайн-статуса игроков. (а) Игрок успевал вступить в другую комнату за
    // 30 секунд pending — его сокет уезжал в реванш, а в старой комнате
    // оставался «призрак» без disconnected: соперник не мог ни доиграть, ни
    // абандонить (зомби до 2-часовой чистки, луз себе при сдаче). (б) Офлайн-
    // игрок получал комнату с socketId:null и без rejoin-записи — ловушка для
    // второго. Занятость = rejoin-запись ИЛИ участие в комнате. Комнаты с
    // finishing=true не считаем занятостью: их финиш уже в полёте (длится одну
    // БД-транзакцию), комната вот-вот удалится — иначе честный реванш сразу
    // после матча падал бы в это окно с rematchError. Ошибки ловит существующий
    // try/catch в requestRematch → rematchError обоим игрокам.
    const isBusy = (uid) => {
        if (rejoinableRooms.has(uid)) return true;
        return Object.values(getAllRooms()).some(r => r.players.some(p => p.id === uid) && !r.finishing);
    };
    if (Object.keys(getAllRooms()).length >= MAX_ROOMS) throw new Error('rematch: room limit reached');
    if (isBusy(p1Id) || isBusy(p2Id)) throw new Error('rematch: player busy');
    if (getUserSocketCount(p1Id) === 0 || getUserSocketCount(p2Id) === 0) throw new Error('rematch: player offline');

    const newRoomId = generateRoomId('room');
    const totalPairs = (gridSize * gridSize) / 2;
    const deck = generateDeck(totalPairs);

    const imageEmojis = await new Promise(resolve => getCategoryEmojis(category, resolve));
    const categoryEmojis = category === 'unicode' ? pickUnicodeEmojis(totalPairs) : (imageEmojis || undefined);

    const newRoom = {
        id: newRoomId,
        name: `${p1Name} vs ${p2Name}`,
        creatorId: p1Id, creatorName: p1Name, creatorAvatar: p1Avatar,
        category, status: 'playing', createdAt: Date.now(),
        isPrivate: true, gridSize, totalPairs,
        players: [
            { id: p1Id, name: p1Name, avatar: p1Avatar, socketId: null, score: 0 },
            { id: p2Id, name: p2Name, avatar: p2Avatar, socketId: null, score: 0 }
        ],
        deck, openedCards: [], matchedPairs: [],
        turnIndex: Math.floor(Math.random() * 2), cardStats: Array(gridSize * gridSize).fill(0), matchedCards: {}, hintsState: {}
    };
    if (categoryEmojis) newRoom.categoryEmojis = categoryEmojis;

    createRoom(newRoomId, newRoom);
    friendNotifier.setUserInGame(p1Id, true);
    friendNotifier.setUserInGame(p2Id, true);

    const [p1Sockets, p2Sockets] = await Promise.all([
        io.in('user_' + p1Id).fetchSockets(),
        io.in('user_' + p2Id).fetchSockets()
    ]);

    if (p1Sockets.length > 0) {
        newRoom.players[0].socketId = p1Sockets[0].id;
        p1Sockets.forEach(s => {
            const oldRoom = Array.from(s.rooms).find(r => r.startsWith('room_') || r.startsWith('botRoom_'));
            if (oldRoom) s.leave(oldRoom);
            s.join(newRoomId);
            s.leave('lobby');
        });
    }
    if (p2Sockets.length > 0) {
        newRoom.players[1].socketId = p2Sockets[0].id;
        p2Sockets.forEach(s => {
            const oldRoom = Array.from(s.rooms).find(r => r.startsWith('room_') || r.startsWith('botRoom_'));
            if (oldRoom) s.leave(oldRoom);
            s.join(newRoomId);
            s.leave('lobby');
        });
    }

    getPlayerStats(p1Id, (p1Stats) => {
        getPlayerStats(p2Id, (p2Stats) => {
            io.to(newRoomId).emit('gameStart', {
                room: cleanRoomData(newRoom),
                turn: newRoom.players[newRoom.turnIndex].id,
                dice: true,
                playerStats: { [p1Id]: p1Stats, [p2Id]: p2Stats },
                hintSettings: hintSettingsSvc.get()
            });
        });
    });

    markRoomsDirty();
    broadcastRoomsList(io);
}

function handleRematch(io, socket) {
    socket.on('requestRematch', async (data) => {
        const userId = socket.request.session?.userId;
        if (!userId) return;
        if (!data || typeof data.key !== 'string' || data.key.length > 100) return;

        const rematchSvc = require('../../services/rematchService');
        const result = rematchSvc.requestRematch(data.key, userId, async (rd) => {
            try {
                await startRematchGame(io, rd);
            } catch (_) {
                io.to('user_' + rd.p1Id).emit('rematchError');
                io.to('user_' + rd.p2Id).emit('rematchError');
            }
        });

        if (result.status === 'waiting') {
            socket.emit('rematchRequested');
            io.to('user_' + result.otherUserId).emit('rematchPending', { key: data.key });
        } else if (result.status === 'expired') {
            socket.emit('rematchExpired');
        } else if (result.status === 'forbidden') {
            socket.emit('rematchError');
        }
    });
}

module.exports = { handleCardClick, handleUseHint, handleRematch };
