const { wsRateLimit } = require('../../middleware/wsRateLimit');
const { getRoom } = require('../../services/roomManager');
const registry = require('../../services/gameRegistry');
// Регистрация игровых модулей (контракт docs/GAME_MODULE.md): этот файл
// адресует правила только через реестр — смена игры его не касается
require('../../games');

function handleCardClick(io, socket, throttleCardClick, processCardFlip) {
    socket.on('cardClick', async (cardIndex) => {
        const session = socket.request.session;
        // Верхнюю границу индекса знает только модуль (размер доски — его
        // прерогатива): processCardFlip отвергает всё вне [0, deck.length)
        if (typeof cardIndex !== 'number') return;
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
        // игрока и ход (модуль игры).
        if (!room.players.some(p => p.id === userId)) return;
        // Партия доигрывается (идёт финальная запись) — новые подсказки не выдаём
        if (room.finishing) return;

        // Правила подсказок (типы, стоимость, лимит, подготовка) — прерогатива
        // модуля игры (контракт §2); оболочка гарантирует только
        // аутентичный userId (из сессии) и участие в партии
        const mod = registry.get(room.gameType);
        if (!mod.handlers || !mod.handlers.useHint) return;
        mod.handlers.useHint(io, socket, userId, room, data);
    });
}

// ─── декларативные inputGuards модулей (контракт §2) ──────────────────────────
// Оболочка применяет per-user rate limit из декларации модуля и гварды
// участия (status playing, участник партии, не finishing); диспатч — в
// хендлер модуля КОМНАТЫ (чужой gameType отсекается сравнением модулей).
function handleModuleInputs(io, socket) {
    const userId = socket.request.session?.userId;
    if (!userId) return;
    for (const type of registry.types()) {
        const mod = registry.get(type);
        (mod.inputGuards || []).forEach((g) => {
            socket.on(g.event, async (data) => {
                if (!data || typeof data !== 'object') return;
                if (!(await wsRateLimit(userId, g.event, g.max, g.windowMs || 1000))) return;
                const roomId = Array.from(socket.rooms).find(r => r.startsWith('room_') || r.startsWith('botRoom_'));
                if (!roomId) return;
                const room = getRoom(roomId);
                if (!room || room.status !== 'playing') return;
                // Участие: зритель сидит в socket.rooms, но игроком не является
                if (!room.players.some(p => p.id === userId)) return;
                // Партия доигрывается (идёт финальная запись) — ввод не принимаем
                if (room.finishing) return;
                const roomMod = registry.get(room.gameType);
                if (roomMod !== mod || !mod.handlers || !mod.handlers[g.event]) return;
                mod.handlers[g.event](io, socket, userId, room, data);
            });
        });
    }
}

async function startRematchGame(io, rd) {
    const { createRoom, markRoomsDirty, broadcastRoomsList, matchCreationBlockedReason } = require('../../services/roomManager');
    const { generateRoomId, getPlayerStats } = require('../state/roomState');
    const { cleanRoomData } = require('../../utils/helpers');
    const hintSettingsSvc = require('../../services/hintSettings');
    const friendNotifier = require('../../services/friendNotifier');

    // Аудит 6, P2: деградация durable-журнала — реванш не создаётся. Исключение
    // уходит в существующий catch в requestRematch и доезжает до обоих игроков
    // как rematchError; тяжёлую работу (БД, генерация колоды) не начинаем.
    if (matchCreationBlockedReason()) throw new Error('finish journal degraded — match creation blocked');

    // category/gridSize пересобираются модулем ниже (см. config)
    const { p1Id, p2Id, p1Name, p2Name, p1Avatar, p2Avatar } = rd;
    const { MAX_ROOMS, rejoinableRooms } = require('../state/roomState');
    const { getAllRooms } = require('../../services/roomManager');
    const { getUserSocketCount } = require('../state/connections');
    // Правила реванша (колода, эмотивы, поля комнаты) — модуль исходной игры
    const mod = registry.get(rd.gameType);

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

    // Конфиг партии пересобирает МОДУЛЬ исходной игры (контракт §2): у памяти
    // totalPairs = gridSize²/2, у сапёра — число мин на его сетке; rd хранит
    // только gameType+gridSize, производные поля модуль выводит сам
    const config = mod.parseConfig({ gridSize: rd.gridSize, category: rd.category });
    const gridSize = config.gridSize;
    const totalPairs = config.totalPairs;
    const category = config.category;

    const imageEmojis = await new Promise(resolve => mod.getCategoryEmojis(category, resolve));
    const categoryEmojis = mod.pickCategoryEmojis(category, totalPairs, imageEmojis);

    const newRoom = {
        id: newRoomId,
        name: `${p1Name} vs ${p2Name}`,
        creatorId: p1Id, creatorName: p1Name, creatorAvatar: p1Avatar,
        category, status: 'playing', createdAt: Date.now(),
        isPrivate: true, gridSize, totalPairs,
        gameType: rd.gameType,
        players: [
            { id: p1Id, name: p1Name, avatar: p1Avatar, socketId: null, score: 0 },
            { id: p2Id, name: p2Name, avatar: p2Avatar, socketId: null, score: 0 }
        ],
        ...mod.buildFields(gridSize, totalPairs, true)
    };
    newRoom.turnIndex = Math.floor(Math.random() * 2);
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

    getPlayerStats(p1Id, rd.gameType, (p1Stats) => {
        getPlayerStats(p2Id, rd.gameType, (p2Stats) => {
            io.to(newRoomId).emit('gameStart', {
                room: cleanRoomData(newRoom),
                turn: newRoom.players[newRoom.turnIndex].id,
                dice: true,
                playerStats: { [p1Id]: p1Stats, [p2Id]: p2Stats },
                hintSettings: hintSettingsSvc.get(),
                // Доп. поля модуля (контракт §2): сапёр отключает кубик
                ...(mod.onStartPayload ? mod.onStartPayload(newRoom) : null)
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

module.exports = { handleCardClick, handleUseHint, handleModuleInputs, handleRematch };
