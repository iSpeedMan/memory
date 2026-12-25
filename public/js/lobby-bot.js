// ==================== BOT GAME (in startGameModal) ====================

function showBotError(msg) {
    const errEl = document.getElementById('botModalError');
    if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); }
}

function hideBotError() {
    const errEl = document.getElementById('botModalError');
    if (errEl) errEl.classList.add('hidden');
}

const startBotGameBtn = document.getElementById('startBotGameBtn');
if (startBotGameBtn) {
    startBotGameBtn.onclick = () => {
        if (hasRejoinableRoom()) {
            if (typeof window.closeStartGameModal === 'function') window.closeStartGameModal();
            showRejoinBlockBanner();
            return;
        }
        // Тип игры (контракт §2): у сапёра категория не применяется —
        // сервер её проигнорирует (parseConfig модуля фиксирует 'mines')
        const gameType = (document.getElementById('botGameType') || {}).value || 'memory';
        let selectedCategory = document.getElementById('botCategory').value;
        const difficulty = document.getElementById('botDifficulty').value;
        const gridSize = parseInt(document.getElementById('botGridSize') ? document.getElementById('botGridSize').value : '6', 10) || 6;
        if (selectedCategory === 'random') {
            const availableKeys = Object.keys(window.icons).filter(k => k !== 'unicode');
            selectedCategory = availableKeys.length > 0 ? availableKeys[Math.floor(Math.random() * availableKeys.length)] : 'animals';
        }
        const isPrivate = document.getElementById('botPrivate') ? document.getElementById('botPrivate').checked : false;
        hideBotError();
        window.socket.emit('createBotRoom', { category: selectedCategory, difficulty, gridSize, isPrivate, gameType });
    };
}

// Сетки бот-таба зависят от типа игры (память 4/6/8, сапёр 8/10/12);
// категория эмотивов у сапёра не применяется — строка скрывается
function applyBotGameTypeUi() {
    const gt = (document.getElementById('botGameType') || {}).value || 'memory';
    const grids = gt === 'mines'
        ? [['8', 'grid_mines_8x8'], ['10', 'grid_mines_10x10'], ['12', 'grid_mines_12x12']]
        : [['4', 'grid_4x4'], ['6', 'grid_6x6'], ['8', 'grid_8x8']];
    const select = document.getElementById('botGridSize');
    if (select) {
        select.innerHTML = '';
        grids.forEach(([v, key]) => {
            const o = document.createElement('option');
            o.value = v;
            o.textContent = window.t ? window.t(key) : v;
            select.appendChild(o);
        });
        select.value = gt === 'mines' ? '8' : '6';
    }
    const catRow = document.getElementById('botCategoryRow');
    if (catRow) catRow.classList.toggle('hidden', gt !== 'memory');
}
const _botGameTypeSel = document.getElementById('botGameType');
if (_botGameTypeSel) _botGameTypeSel.addEventListener('change', applyBotGameTypeUi);
applyBotGameTypeUi();

window.socket.on('botRoomThrottle', (data) => {
    const seconds = data.remainingSeconds || 60;
    const msg = `${window.t('bot_throttle_too_many')} ${window.t('bot_throttle_wait').replace('{n}', seconds)}`;
    showBotError(msg);
    let remaining = seconds;
    const tick = setInterval(() => {
        remaining--;
        const errEl = document.getElementById('botModalError');
        if (remaining <= 0 || !errEl || errEl.classList.contains('hidden')) {
            clearInterval(tick);
            hideBotError();
            return;
        }
        errEl.textContent = `${window.t('bot_throttle_too_many')} ${window.t('bot_throttle_wait').replace('{n}', remaining)}`;
    }, 1000);
});

window.socket.on('gameStart', () => {
    if (typeof window.closeStartGameModal === 'function') window.closeStartGameModal();
});
