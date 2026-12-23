const { getLeaderboard } = require('../../services/leaderboardService');

function setupLeaderboardHandlers(socket) {
    const MAX_LEADERBOARD_SUBS = 5;
    const leaderboardSubs = new Set();
    let lastSubTime = 0;
    let lastSubCategory = null;

    socket.on('subscribeLeaderboard', (category) => {
        const now = Date.now();
        if (category !== undefined && typeof category !== 'string') return;
        const cat = (category || 'all').toString().replace(/[^\w-]/g, '').substring(0, 30) || 'all';
        // Антифлуд: ту же категорию подряд — не чаще раза в 500 мс. Смена
        // категории обрабатывается сразу: прежний безусловный троттлинг
        // отбрасывал подписку при быстром переключении вкладок, и вкладка
        // «зависала» со старыми данными (комната на сервере не менялась)
        if (cat === lastSubCategory && now - lastSubTime < 500) return;
        // Аудит WS-sweep (P3): глобальный троттлинг на ЛЮБОЕ переключение —
        // раньше чередование A,B,A,B на скорости транспорта обходило проверку
        // (категория всегда ≠ последней), превращая подписку в самоподпитывающийся
        // насос эмитов к самому себе. 150 мс на переключение UX не ломает
        // (переключение вкладок руками медленнее), а насос гасит.
        if (now - lastSubTime < 150) return;
        lastSubTime = now;
        lastSubCategory = cat;
        if (!leaderboardSubs.has(cat) && leaderboardSubs.size >= MAX_LEADERBOARD_SUBS) return;
        leaderboardSubs.add(cat);
        socket.join(`leaderboard_${cat}`);
        getLeaderboard(cat, (data) => { socket.emit('leaderboardUpdate', { category: cat, data }); });
    });

    socket.on('unsubscribeLeaderboard', (category) => {
        if (category !== undefined && typeof category !== 'string') return;
        const cat = (category || 'all').toString().replace(/[^\w-]/g, '').substring(0, 30) || 'all';
        leaderboardSubs.delete(cat);
        socket.leave(`leaderboard_${cat}`);
    });
}

module.exports = { setupLeaderboardHandlers };
