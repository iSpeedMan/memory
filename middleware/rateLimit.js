const rateLimit = require('express-rate-limit');
const redis = require('../services/redis');
const { getLang } = require('./auth');
const i18n = require('../public/js/i18n.js');

function makeRedisStore(prefix) {
    if (!redis.isAvailable) return undefined;
    try {
        const { RedisStore } = require('rate-limit-redis');
        return new RedisStore({
            sendCommand: (...args) => redis.client.sendCommand(args),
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

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('auth'),
    handler: makeRateLimitHandler('rate_limit_auth')
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('reg'),
    handler: makeRateLimitHandler('rate_limit_register')
});

const suggestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('suggest'),
    handler: makeRateLimitHandler('rate_limit_suggest')
});

const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    store: makeRedisStore('api'),
    handler: makeRateLimitHandler('rate_limit_generic'),
     // Mounted at /api, so req.path is /csrf rather than /api/csrf.
     skip: (req) => req.path === '/health' || req.path === '/csrf'
});

module.exports = { authLimiter, registerLimiter, suggestLimiter, apiLimiter };
