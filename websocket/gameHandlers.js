const { handleCreateRoom, handleCreateBotRoom, handleJoinRoom, handleSpectateRoom, leaveStaleGameRooms } = require('./handlers/room');
const { handleCardClick, handleUseHint, handleModuleInputs, handleRematch } = require('./handlers/game');
const { handleRejoinRoom, handleLeaveRejoinableRoom, handleAbandonGame, handleDisconnect } = require('./handlers/disconnect');
const { clearCooldownCleanup, getRejoinInfo, clearRejoinTimer } = require('./state/roomState');

module.exports = {
    handleCreateRoom, handleCreateBotRoom, handleJoinRoom, handleSpectateRoom,
    handleCardClick, handleDisconnect,
    handleRejoinRoom, handleLeaveRejoinableRoom, handleAbandonGame, getRejoinInfo, clearRejoinTimer,
    clearCooldownCleanup, handleUseHint, handleRematch, leaveStaleGameRooms,
    handleModuleInputs,
};
