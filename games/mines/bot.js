// Ход бота «Сапёра-дуэли»: выбор клетки дедукцией (engine.chooseBotCell)
// и тот же processCell, что у людей — сервер-авторитарная механика одна
// для всех. processCell передаётся параметром (без циклических require).
'use strict';

const { getRoom } = require('../../services/roomManager');
const { chooseBotCell } = require('./engine');

function botMove(io, roomId, processCell) {
    const room = getRoom(roomId);
    if (!room || room.status !== 'playing' || !room.players[room.turnIndex]?.isBot) return;
    const cols = room.gridSize || 8;
    const idx = chooseBotCell(room.deck, room.msRevealed, cols, room.botDifficulty || 'medium');
    if (idx == null) return;
    processCell(io, roomId, 'bot_cpu', idx);
}

module.exports = { botMove };
