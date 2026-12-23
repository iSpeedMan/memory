const { cleanRoomData } = require('../utils/helpers');
const logger = require('../utils/logger');

const rooms = {};
let roomsListCache = { data: null, dirty: true };

function markRoomsDirty() {
    roomsListCache.dirty = true;
}

let broadcastDebounceTimer = null;

/**
 * Рассылает список комнат только пользователям в лобби.
 * Пользователи в активной игре не получают обновления (экономия трафика).
 */
function broadcastRoomsList(io) {
    if (broadcastDebounceTimer) return;
    broadcastDebounceTimer = setTimeout(() => {
        broadcastDebounceTimer = null;
        if (roomsListCache.dirty) {
            roomsListCache.data = Object.values(rooms).map(r => cleanRoomData(r));
            roomsListCache.dirty = false;
        }
        io.to('lobby').emit('roomsList', roomsListCache.data);
    }, 50);
}

function getRoom(roomId) {
    return rooms[roomId];
}

/**
 * Аудит 6, P2: пока durable-журнал финишей в деградации (диск не принимает
 * записи или журнал не прочитан при старте), новые матчи запрещены — результат
 * такого матча при краше процесса до восстановления БД не пережил бы ничего:
 * ни журнал (диск сломан), ни память процесса. Уже идущие матчи продолжаются:
 * их финиши доставляются активными ретраями в БД.
 * Возвращает строку-причину или null, если создание разрешено.
 */
function matchCreationBlockedReason() {
    // Ленивый require: finishJournal тянет слои БД (gameHistory/outboxService),
    // а gameLogic требует roomManager — на верхнем уровне было бы зацикливание.
    const journal = require('./finishJournal');
    return journal.status().degraded ? 'finish_journal_degraded' : null;
}

function createRoom(roomId, roomData) {
    // Единая точка создания матчей (ручная комната, бот, реванш) — здесь
    // авторитетный гейт деградации журнала; хендлеры проверяют его же раньше,
    // чтобы не тратить кулдауны и слоты на обречённую попытку.
    if (matchCreationBlockedReason()) {
        logger.warn({ roomId }, 'roomManager: match creation blocked — finish journal degraded');
        return null;
    }
    rooms[roomId] = roomData;
    markRoomsDirty();
    return rooms[roomId];
}

function deleteRoom(roomId) {
    const room = rooms[roomId];
    if (room) {
        // Чистим safety-таймер обработки карточек, если комната удаляется раньше
        if (room._processingTimer) {
            clearTimeout(room._processingTimer);
            room._processingTimer = null;
        }
        delete rooms[roomId];
        markRoomsDirty();
        return true;
    }
    return false;
}

function getAllRooms() {
    return rooms;
}

// Периодическая очистка старых комнат (вызывается из таймера)
function cleanupOldRooms(io) {
    const now = Date.now();
    let roomsChanged = false;
    for (const roomId in rooms) {
        const room = rooms[roomId];
        if (room.status === 'waiting' && (now - room.createdAt > 15 * 60 * 1000)) {
            delete rooms[roomId];
            roomsChanged = true;
        } else if (room.status === 'playing' && (now - room.createdAt > 2 * 60 * 60 * 1000)) {
            io.to(roomId).emit('roomClosed', 'opponent_left');
            delete rooms[roomId];
            roomsChanged = true;
        }
    }
    if (roomsChanged) {
        markRoomsDirty();
        broadcastRoomsList(io);
    }
}

module.exports = {
    rooms,
    roomsListCache,
    markRoomsDirty,
    broadcastRoomsList,
    getRoom,
    createRoom,
    matchCreationBlockedReason,
    deleteRoom,
    getAllRooms,
    cleanupOldRooms
};
