const { wsRateLimit } = require('../../middleware/wsRateLimit');
const { getRoom, getAllRooms, markRoomsDirty, broadcastRoomsList } = require('../../services/roomManager');
const registry = require('../../services/gameRegistry');
// Регистрация игровых модулей (контракт docs/GAME_MODULE.md)
require('../../games');
const { invalidateChatState } = require('../chatHandlers');
const botTracker = require('../../services/botTracker');
const hintSettings = require('../../services/hintSettings');
const { cleanRoomData } = require('../../utils/helpers');
const {
    REJOIN_TIMEOUT, MAX_ROOM_ID_LEN,
    rejoinableRooms, clearRejoinTimer, getRejoinInfo, closeRoom,
} = require('../state/roomState');

function handleRejoinRoom(io, socket) {
    socket.on('rejoinRoom', async (roomId) => {
        if (typeof roomId !== 'string' || roomId.length > MAX_ROOM_ID_LEN) return;
        const session = socket.request.session;
        const userId = session?.userId;
        if (!userId) return;
        if (!(await wsRateLimit(userId, 'rejoinRoom', 3, 30000))) return;
        const info = getRejoinInfo(userId);
        if (!info || info.roomId !== roomId) return;
        const room = getRoom(roomId);
        // Аудит WS-sweep (P3): room.finishing — матч доигран, его результат
        // уходит в БД; ребджойн в решённую партию не имеет смысла
        if (!room || room.status !== 'playing' || room.finishing) { clearRejoinTimer(userId); return; }
        clearRejoinTimer(userId);
        const player = room.players[info.playerIdx];
        // Аудит WS-sweep (P3, hardening): слот обязан принадлежать
        // переподключающемуся — запись формируется сервером по userId, но
        // ассерт защищает от рассинхрона при будущих изменениях формата
        // комнат (3+ игрока, сдвиг слотов превратил бы это в hijack слота)
        if (!player || player.id !== userId) { clearRejoinTimer(userId); return; }
        player.socketId = socket.id;
        player.disconnected = false;
        // Аудит WS-sweep (P3): чистим стейл socket-комнаты (просмотренные
        // партии), чтобы адресация cardClick/чата гарантированно указывала
        // на собственную комнату
        require('./room').leaveStaleGameRooms(socket, roomId);
        socket.join(roomId);
        socket.leave('lobby');
        socket.emit('gameStart', { room: cleanRoomData(room), turn: room.players[room.turnIndex].id, hintSettings: hintSettings.get() });
        // Состояние для восстановления доски собирает модуль игры (контракт §2)
        socket.emit('gameReconnect', registry.get(room.gameType).rejoinState(room));
        io.to(roomId).emit('opponentReconnected');
        markRoomsDirty();
        broadcastRoomsList(io);
    });
}

function handleLeaveRejoinableRoom(io, socket) {
    socket.on('leaveRejoinableRoom', async (roomId) => {
        if (typeof roomId !== 'string' || roomId.length > MAX_ROOM_ID_LEN) return;
        const session = socket.request.session;
        const userId = session?.userId;
        if (!userId) return;
        if (!(await wsRateLimit(userId, 'leaveRejoinableRoom', 3, 30000))) return;
        const info = getRejoinInfo(userId);
        if (!info || info.roomId !== roomId) return;
        clearRejoinTimer(userId);
        closeRoom(io, roomId, 'rejoin_left', userId);
    });
}

// Ожидающий игрок покидает партию, пока соперник отключён.
// Разрешено только в PvP-игре со статусом playing и при реально
// отключённом сопернике — произвольно выйти из живой партии нельзя.
function handleAbandonGame(io, socket) {
    socket.on('abandonGame', async () => {
        const session = socket.request.session;
        const userId = session?.userId;
        if (!userId) return;
        if (!(await wsRateLimit(userId, 'abandonGame', 3, 30000))) return;
        for (const [id, room] of Object.entries(getAllRooms())) {
            const selfPlayer = room.players.find(p => p.id === userId && !p.isBot);
            if (!selfPlayer) continue;
            // Аудит WS-sweep (P1, подтверждён двумя независими сканами):
            // раньше луз назначался «opponent = любой не-я», без проверки,
            // кто именно помечен disconnected. Мультитаб-игрок рвал боевой
            // сокет и слал abandonGame из второй вкладки — поражение
            // перекладывалось на ОНЛАЙН-соперника, а свой заслуженный луз
            // аннулировался. Теперь луз достаётся реально отключившемуся:
            // если это соперник — как раньше; если сам вызывающий — ему
            // (честный абандон); если никто не отключён — выхода нет.
            const disconnectedOpponent = room.players.find(p => p.disconnected && p.id !== userId && !p.isBot);
            if (room.status === 'playing' && !room.isBotMatch &&
                (disconnectedOpponent || selfPlayer.disconnected)) {
                const leaverId = disconnectedOpponent ? disconnectedOpponent.id : userId;
                // Rejoin-запись покидающего больше не нужна: комнаты нет,
                // «Вернуться в игру» вернёт его в лобби
                const info = getRejoinInfo(leaverId);
                if (info && info.roomId === id) clearRejoinTimer(leaverId);
                closeRoom(io, id, 'game_abandoned', leaverId);
            }
            break;
        }
    });
}

function handleDisconnect(io, socket, connectedSockets) {
    socket.on('disconnect', () => {
        connectedSockets.delete(socket.id);
        const session = socket.request.session;
        const userId = session?.userId;
        const currentRooms = getAllRooms();
        for (const [id, room] of Object.entries(currentRooms)) {
            const playerIdx = room.players.findIndex(p => p.socketId === socket.id);
            if (playerIdx === -1) continue;
            if (room.status === 'playing' && !room.isBotMatch && userId) {
                room.players[playerIdx].disconnected = true;
                const existing = rejoinableRooms.get(userId);
                if (existing && existing.timer) clearTimeout(existing.timer);
                io.to(id).emit('opponentDisconnected');
                invalidateChatState(userId);
                const timer = setTimeout(() => {
                    rejoinableRooms.delete(userId);
                    const r = getRoom(id);
                    if (r && r.players[playerIdx]?.disconnected) {
                        // Соперник так и не вернулся — засчитываем ему поражение
                        closeRoom(io, id, 'rejoin_timeout', userId);
                    }
                }, REJOIN_TIMEOUT);
                rejoinableRooms.set(userId, { roomId: id, playerIdx, timer, addedAt: Date.now() });
                markRoomsDirty();
                broadcastRoomsList(io);
            } else {
                if (room.isBotMatch) {
                    const human = room.players.find(p => !p.isBot);
                    if (human) botTracker.markFinished(human.id);
                    // Аудит WS-sweep (P1): раньше при matchedPairs.length > 0
                    // матч «доигрывался как есть» — счёт 2:0 засчитывался
                    // ПОБЕДОЙ с полной наградой монет, записью win в историю,
                    // лидерборд и прогрессом квестов. Цикл «создать бот-комнату
                    // → одна пара → disconnect» давал ~30 монет за секунды
                    // без ограничений (createBotRoom без кулдауна, слот
                    // botTracker освобождается тем же финишем). Досрочно
                    // покинутый матч не доигран — результатов и наград нет:
                    // слот освобождаем, комнату закрываем без начислений
                    // (finishGame здесь больше не вызывается).
                }
                if (userId) invalidateChatState(userId);
                closeRoom(io, id);
            }
            break;
        }
        if (userId) invalidateChatState(userId);
    });
}

module.exports = { handleRejoinRoom, handleLeaveRejoinableRoom, handleAbandonGame, handleDisconnect };
