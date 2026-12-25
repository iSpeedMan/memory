// Реестр игровых модулей (контракт — docs/GAME_MODULE.md).
// Оболочка (services/gameLogic.js) в хвосте передаёт сервисы через
// registerShell(); модули берут их лениво через getShell() — циклических
// require нет. Неизвестный gameType падает в 'memory' (defensive: комнаты,
// созданные до внедрения gameType, продолжают работать).

const modules = new Map();
let shell = null;

function registerShell(obj) {
    shell = obj;
}

function getShell() {
    if (!shell) throw new Error('game shell not initialized: registerShell() must run first');
    return shell;
}

function register(mod) {
    if (!mod || !mod.type) throw new Error('game module requires a type');
    modules.set(mod.type, mod);
}

function get(type) {
    return modules.get(type) || modules.get('memory');
}

function types() {
    return Array.from(modules.keys());
}

module.exports = { registerShell, getShell, register, get, types };
