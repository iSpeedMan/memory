const rateLimit = require('express-rate-limit');
const redis = require('../services/redis');
const { getLang } = require('./auth');
const i18n = require('../public/js/i18n.js');

function makeRedisStore(prefix) {
    if (!redis.isAvailable) return undefined;
    try {
        const { RedisStore } = require('rate-limit-redis');
        return new RedisStore({
            // Drill 2F (аудит 5): при деградации Redis (лежит, или жив, но
            // read-only после failover) Lua-скрипт инкремента лимитера падает,
            // и без маркировки запрос доходит до error-handler как общий 500.
            // Помечаем источник ошибки: error-handler отдаст 503 — временная
            // неготовность инфраструктуры, ретрай уместен (fail-closed, как и
            // для сессий; лимит при этом НЕ обходится — запрос не обслужён).
            sendCommand: (...args) => redis.client.sendCommand(args).catch((err) => {
                err.isSessionStoreFailure = true;
                throw err;
            }),
            prefix: `metro:rl:${prefix}:`
        });
    } catch (err) {
        require('../utils/logger').warn({ err }, '[RateLimit] Redis store failed, using in-memory');
        return undefined;
    }
}

// Фабрика обработчика: ключ перевода замыкается, чтобы не передавать
// кастомные опции в express-rate-limit (он валидирует конфиг и падает
// на неизвестных ключах — ERR_ERL_UNKNOWN_OPTION).
function makeRateLimitHandler(msgKey) {
    return function rateLimitHandler(req, res, next, options) {
        const retryAfter = Math.ceil(options.windowMs / 1000 / 60);
        res.set('Retry-After', String(retryAfter * 60));
        res.status(options.statusCode).json({
            error: i18n.t(msgKey, getLang(req)),
            retryAfterMinutes: retryAfter
        });
    };
}

// Аудит 8 (аудитора), P2: политика сбоя хранилища задана ЯВНО. express-rate-limit
// при ошибке стора с passOnStoreError:false (дефолт, но фиксируем сознательным
// выбором) передаёт ошибку в error-handler, а НЕ пропускает запрос без лимита.
// sendCommand в makeRedisStore маркирует сбой (isSessionStoreFailure) —
// error-handler отдаёт 503: fail-closed, лимит не обходится (drill 2F).
const STORE_FAIL_CLOSED = { passOnStoreError: false };

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('auth'),
    ...STORE_FAIL_CLOSED,
    handler: makeRateLimitHandler('rate_limit_auth')
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('reg'),
    ...STORE_FAIL_CLOSED,
    handler: makeRateLimitHandler('rate_limit_register')
});

// Аудит 7 (security), P1: forgot-password отвечает 200 на ЛЮБОЙ запрос
// (анти-перечисление email), поэтому authLimiter с skipSuccessfulRequests
// его фактически не считает — остаётся только общий apiLimiter. Сценарий
// злоупотребления: почтовый bombing жертвы и выжигание квоты SMTP-канала.
// Отдельный лимитер БЕЗ skipSuccessfulRequests: каждый запрос (успешный или
// нет) тратит квоту — это честная цена анти-перечислительного ответа.
const forgotLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('forgot'),
    ...STORE_FAIL_CLOSED,
    handler: makeRateLimitHandler('rate_limit_auth')
});

const suggestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('suggest'),
    ...STORE_FAIL_CLOSED,
    handler: makeRateLimitHandler('rate_limit_suggest')
});

const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('api'),
    ...STORE_FAIL_CLOSED,
    handler: makeRateLimitHandler('rate_limit_generic'),
     // Mounted at /api, so req.path is /csrf rather than /api/csrf.
     skip: (req) => req.path === '/health' || req.path === '/csrf'
});

module.exports = { authLimiter, registerLimiter, forgotLimiter, suggestLimiter, apiLimiter };
