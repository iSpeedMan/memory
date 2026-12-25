// Регистрация игровых модулей (контракт — docs/GAME_MODULE.md).
// Вызывается из хвоста services/gameLogic.js: к этому моменту оболочка уже
// передала сервисы в реестр (registerShell). Новая игра = файл в games/<type>/
// + строка register() здесь.

const registry = require('../services/gameRegistry');

registry.register(require('./memory'));

// Сапёр-дуэль (turn-based PvP, competitive: true)
registry.register(require('./mines'));
