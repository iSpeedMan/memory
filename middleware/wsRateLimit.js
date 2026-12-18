// Rate limiting для WebSocket-событий.
// Счётчики хранятся в Redis (общие для всех инстансов приложения),
// при недоступности Redis — in-memory fallback (см. utils/rateStore.js).
const { hit, clearRateStoreTimer } = require('../utils/rateStore');

async function wsRateLimit(userId, event, max, windowMs = 1000) {
    if (!userId) return false;
    return hit('wsrl', `${userId}:${event}`, windowMs, max);
}

function clearWsRateLimitTimer() {
    clearRateStoreTimer();
}

module.exports = { wsRateLimit, clearWsRateLimitTimer };
