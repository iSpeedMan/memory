// coins.js — клиентский shell-модуль монет (Memcoin): отображение, событие
// coinsUpdate, «дождь монет». Выделено из hints.js при сплите (Фаза 2c):
// монеты — часть оболочки и нужны и вне игровой партии (лобби, магазин).

window._myCoins = 0;

// ==================== COINS DISPLAY ====================
function updateCoinsDisplay(coins) {
    window._myCoins = coins;
    document.querySelectorAll('.coins-display-val').forEach(el => { el.textContent = coins; });
}
window.updateCoinsDisplay = updateCoinsDisplay;

window.socket.on('coinsUpdate', (data) => {
    if (!data || typeof data.coins !== 'number') return;
    updateCoinsDisplay(data.coins);
    const delta = data.delta || 0;
    if (delta > 0) {
        const reasonMap = {
            daily_bonus: (window.t ? window.t('coins_daily_bonus') : '🎁 Daily bonus: +{n} MC!').replace('{n}', delta),
            win: `🏆 +${delta} 🪙MC`,
            loss: `💪 +${delta} 🪙MC`,
            draw: `🤝 +${delta} 🪙MC`,
            announcement: (window.t ? window.t('coins_reward_claimed') : '🪙 +{n} MC!').replace('{n}', delta),
        };
        const msg = reasonMap[data.reason] || (data.reason && data.reason.startsWith('combo_') ? `🔥 +${delta} 🪙MC` : `+${delta} 🪙MC`);
        if (typeof window.showToast === 'function') window.showToast(msg);
        _triggerCoinRain(delta);
    }
});

// ==================== COIN RAIN ANIMATION ====================
function _triggerCoinRain(amount) {
    if (amount < 20) return;
    const container = document.body;
    const count = Math.min(Math.floor(amount / 5), 20);
    for (let i = 0; i < count; i++) {
        setTimeout(() => {
            const el = document.createElement('div');
            el.className = 'coin-rain-particle';
            el.textContent = '🪙';
            el.style.left = (Math.random() * 90 + 5) + 'vw';
            el.style.animationDuration = (0.8 + Math.random() * 0.8) + 's';
            el.style.fontSize = (16 + Math.random() * 12) + 'px';
            container.appendChild(el);
            setTimeout(() => el.remove(), 2000);
        }, i * 60);
    }
}
