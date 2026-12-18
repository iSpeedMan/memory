// Общий rate-limit / cooldown-стор с поддержкой горизонтального масштабирования.
// Основное хранилище — Redis (общий для всех инстансов), при недоступности Redis
// используется in-memory fallback с той же семантикой.
//
// hit(namespace, id, windowMs, max) — фиксированное окно:
//   не более max обращений за windowMs. max=1 => классический cooldown.

const redis = require('../services/redis');

const memoryBuckets = new Map(); // "ns:id" -> { count, windowStart }
const MAX_MEMORY_BUCKETS = 20000;
const CLEANUP_INTERVAL_MS = 60 * 1000;

const _cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of memoryBuckets) {
        // Окно мертво — удаляем (длина окна неизвестна после перезаписи,
        // поэтому чистим по возрасту записи с запасом).
        if (now - bucket.windowStart > 10 * 60 * 1000) memoryBuckets.delete(key);
    }
}, CLEANUP_INTERVAL_MS);
if (_cleanupTimer.unref) _cleanupTimer.unref();

function _redisKey(namespace, id) {
    return `metro:rs:${namespace}:${id}`;
}

async function hit(namespace, id, windowMs, max = 1) {
    if (redis.isAvailable) {
        try {
            const key = _redisKey(namespace, id);
            const count = await redis.incr(key);
            if (count === 1) {
                // PEXPIRE (миллисекунды), а не EXPIRE: EXPIRE округляет до
                // целых секунд, и окно 300 мс превращалось в 1 с — второй
                // клик по карте «съедался» и требовалось повторное нажатие.
                await redis.pExpire(key, Math.max(1, Math.round(windowMs)));
            }
            return count <= max;
        } catch (_) {
            // Redis недоступен — падаем в память
        }
    }

    const key = `${namespace}:${id}`;
    const now = Date.now();
    let bucket = memoryBuckets.get(key);
    if (!bucket || now - bucket.windowStart >= windowMs) {
        if (memoryBuckets.size >= MAX_MEMORY_BUCKETS) {
            memoryBuckets.delete(memoryBuckets.keys().next().value);
        }
        memoryBuckets.set(key, { count: 1, windowStart: now });
        return true;
    }
    if (bucket.count >= max) return false;
    bucket.count++;
    return true;
}

function clearRateStoreTimer() {
    clearInterval(_cleanupTimer);
    memoryBuckets.clear();
}

module.exports = { hit, clearRateStoreTimer };
