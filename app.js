const express = require('express');
const path = require('path');
const fs = require('fs');
const session = require('express-session');
const helmet = require('helmet');
const compression = require('compression');
const conf = require('./conf');
const db = require('./db');
const redis = require('./services/redis');
const migrator = require('./db/migrator');
const { csrfMiddleware, getToken } = require('./middleware/csrf');
const { apiLimiter } = require('./middleware/rateLimit');
const { getLang } = require('./middleware/auth');
const i18n = require('./public/js/i18n.js');
const logger = require('./utils/logger');

const crypto = require('crypto');

const app = express();

app.set('trust proxy', 1);

app.use((req, res, next) => {
    req.id = crypto.randomUUID();
    res.setHeader('X-Request-Id', req.id);
    next();
});

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc:     ["'self'"],
            scriptSrc:      ["'self'"],
            // <style>-элементы и внешние таблицы — только 'self'.
            // Инлайновые style="..."-атрибуты (динамические цвета игроков,
            // превью магазина) регулируются отдельно через style-src-attr.
            styleSrc:       ["'self'"],
            styleSrcAttr:   ["'self'", "'unsafe-inline'"],
            imgSrc:         ["'self'", "data:", "blob:"],
            connectSrc:     ["'self'"],
            mediaSrc:       ["'self'"],
            fontSrc:        ["'self'"],
            objectSrc:      ["'none'"],
            frameAncestors: ["'none'"],
            baseUri:        ["'self'"],
            workerSrc:      ["'self'"]
        }
    },
    crossOriginEmbedderPolicy: false
}));

// Агрессивное сжатие: всё что больше 1KB, включая JSON и текст
app.use(compression({
    level: 6,
    threshold: 1024,
    filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        return compression.filter(req, res);
    }
}));

app.use(express.json({ limit: '64kb' }));

// Отдаём dist/ если он существует — иначе public/
const distDir   = path.join(__dirname, 'dist');
const publicDir = path.join(__dirname, 'public');
const staticDir = fs.existsSync(distDir) ? distDir : publicDir;
if (staticDir === distDir) logger.info('[Static] Serving optimised build from dist/');

/**
 * Умные заголовки кэша:
 * - Хэшированные файлы (*.min.js, *.min.css) → immutable, 1 год
 * - HTML                                       → no-cache (всегда свежий)
 * - Звуки и изображения                        → 7 дней
 * - Всё остальное                              → 1 час
 */
function setStaticCacheHeaders(res, filePath) {
    const name = path.basename(filePath);
    if (/\.[a-f0-9]{8}\.min\.(js|css)$/.test(name)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (/\.html?$/.test(name)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
    } else if (/\.(mp3|ogg|wav)$/.test(name)) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.(png|ico|webp|svg|jpg|jpeg|gif)$/.test(name)) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
    } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
    }
}

// User uploads live on the configured persistent volume in production.
app.use('/uploads', express.static(conf.storage.uploadsDir, { setHeaders: setStaticCacheHeaders }));

// .well-known/ (Digital Asset Links для TWA / Google Play) —
// express.static по умолчанию блокирует dotfiles, поэтому отдаём явно.
app.use('/.well-known', express.static(path.join(__dirname, 'public/.well-known'), {
    dotfiles: 'allow',
    setHeaders: (res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'public, max-age=3600');
    }
}));

app.use(express.static(staticDir, { setHeaders: setStaticCacheHeaders, dotfiles: 'allow' }));

app.use('/api', apiLimiter);

function createSessionStore() {
    if (redis.isAvailable) {
        try {
            const { RedisStore } = require('connect-redis');
            logger.info('[Redis] Using Redis session store');
            return new RedisStore({
                client: redis.client,
                prefix: 'metro:sess:',
                disableTouch: false,
                ttl: 86400
            });
        } catch (err) {
            // В требовательном режиме молчаливый фолбэк недопустим — роняем
            // старт (ошибка уйдёт в startServer().catch → process.exit(1)).
            if (conf.redis.required) throw err;
            logger.warn({ err }, '[Redis] Session store setup failed, falling back to in-memory store');
        }
    }
    if (conf.redis.required) {
        // Сюда попадаем, только если Redis включён политикой как обязательный,
        // но недоступен — гейт в server.js такие запуски уже отсекает.
        throw new Error('REDIS_REQUIRED=true, but Redis is not available — refusing in-memory session fallback');
    }
    // Фолбэк — встроенный MemoryStore express-session: сессии живут до
    // рестарта процесса. Нормально только для разработки; в бою Redis
    // обязателен, и стор выше всегда используется.
    logger.warn('[Session] Using in-memory session store (dev only)');
    return undefined;
}

const sessionMiddleware = session({
    store: createSessionStore(),
    secret: conf.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        // Аудит 7 (security), P2: 'auto' вместо привязки к NODE_ENV — сервер
        // может осознанно жить вне production-режима, но при HTTPS-фронте
        // (trust proxy + X-Forwarded-Proto от nginx) cookie обязана получить
        // Secure, иначе сессия уходит и по открытому каналу. Прямые
        // HTTP-запросы (localhost, drill'и) продолжают работать без флага.
        secure: 'auto',
        httpOnly: true,
        sameSite: 'strict',
        maxAge: 1000 * 60 * 60 * 24
    }
});
app.use((req, res, next) => {
    // Drill 2F (аудит 5): ошибки session-store (Redis лежит, живой, но
    // read-only после failover, таймауты) роняют запрос ещё ДО маршрутов.
    // Это деградация инфраструктуры (503, ретрай уместен), а не баг
    // приложения (500). Обёртка помечает источник ошибки: сам express-session
    // не различает «store недоступен» и прочие сбои.
    sessionMiddleware(req, res, (err) => {
        if (err) err.isSessionStoreFailure = true;
        next(err);
    });
});

// Отзыв сессий: сброс/смена пароля инкрементирует users.sess_ver,
// сессии со старой версией уничтожаются с 401 (см. middleware/sessionRevocation).
const { sessionRevocation } = require('./middleware/sessionRevocation');
app.use('/api', sessionRevocation);

app.use(csrfMiddleware);

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        uptime: Math.floor(process.uptime()),
        timestamp: Date.now(),
        redis: redis.isAvailable
            ? 'connected'
            : (redis.isEnabled ? 'degraded (fallback active)' : 'disabled')
    });
});

app.get('/ready', (req, res) => {
    // Ready = базовая схема на месте И версии миграций применены целиком,
    // И (при обязательном Redis) Redis доступен, И (при SOCKETIO_REDIS_REQUIRED,
    // по умолчанию наследующем REDIS_REQUIRED) инициализировался Socket.IO
    // Redis-adapter, И durable-журнал финишей не в состоянии деградации.
    // Аудит 5, P2: проверка adapter СТРОГАЯ (=== true) — «не настраивался»
    // (null) при обязательном adapter не является готовностью.
    const migrations = migrator.getStatus();
    // Аудит 6, P2: SOCKETIO_REDIS_REQUIRED=true делает Redis обязательным и для
    // readiness. Adapter и сессионный store живут на одних Redis-клиентах, поэтому
    // комбинация REDIS_REQUIRED=false + SOCKETIO_REDIS_REQUIRED=true («основной
    // publisher потерян, subscriber ещё жив») не должна давать 200: без живого
    // Redis адаптер фактически не работает.
    const redisRequired = conf.redis.required || conf.socketio.redisRequired;
    const redisReady = !redisRequired || redis.isAvailable;
    const adapterState = require('./websocket/adapterState').isReady();
    const adapterReady = !conf.socketio.redisRequired ||
        (adapterState === true && redis.isAvailable);
    // Аудит 5, P1/P2: сбой чтения журнала при старте или записи при работе —
    // гарантия сохранности результатов ослаблена; мониторинг обязан видеть
    // это по 503, а не узнавать из разбора логов.
    const journal = require('./services/finishJournal').status();
    const ready = db.isReady === true && migrations.state === 'ok' && redisReady && adapterReady && !journal.degraded;
    res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'not_ready',
        database: db.isReady ? 'ready' : 'initializing',
        migrations: migrations.state,
        redis: redis.isAvailable
            ? 'connected'
            : (redisRequired ? 'down (required)' : (redis.isEnabled ? 'degraded (fallback active)' : 'disabled')),
        redis_adapter: adapterState === null ? 'disabled' : (adapterState ? 'ok' : 'down'),
        finish_journal: journal.degraded ? 'degraded' : 'ok'
    });
});

app.get('/api/csrf', (req, res) => {
    res.json({ token: getToken(req) });
});

const authRoutes        = require('./routes/auth');
const adminRoutes       = require('./routes/admin');
const leaderboardRoutes = require('./routes/leaderboard');
const categoriesRoutes  = require('./routes/categories');
const userProfileRoutes = require('./routes/userProfile');
const friendsRoutes       = require('./routes/friends');
const announcementsRoutes = require('./routes/announcements');
const shopRoutes          = require('./routes/shop');
const dailyRewardRoutes   = require('./routes/dailyReward');
const questsRoutes        = require('./routes/quests');
const clientLogRoutes     = require('./routes/clientLog');
const gameSettingsRoutes  = require('./routes/gameSettings');

const swaggerUi   = require('swagger-ui-express');
const swaggerSpec = require('./docs/swagger');
const { isPrivateIp } = require('./utils/helpers');

// Приводит req.ip (учитывая trust proxy и IPv4-mapped IPv6) к обычному виду
function normalizeIp(raw) {
    return String(raw || '').replace(/^::ffff:/, '').trim();
}

/**
 * IP-охрана Swagger:
 *  - если SWAGGER_ALLOWED_IPS задан явно — работает список ('*' = всем);
 *  - если НЕ задан (по умолчанию) — доступ только с «серых» (приватных) IP:
 *    loopback, RFC1918, link-local.
 */
function swaggerIpGuard(req, res, next) {
    const allowed = conf.swagger.allowedIps;
    const ip = normalizeIp(req.ip || req.socket?.remoteAddress || '');
    if (!conf.swagger.configured) {
        return isPrivateIp(ip) ? next() : res.status(403).json({ error: i18n.t('access_denied', getLang(req)) });
    }
    if (!allowed.length) {
        if (conf.isProduction) return res.status(404).json({ error: i18n.t('not_found', getLang(req)) });
        return next();
    }
    if (allowed.includes('*') || allowed.includes(ip)) return next();
    return res.status(403).json({ error: i18n.t('access_denied', getLang(req)) });
}

/**
 * Требует авторизованного администратора: Swagger описывает внутреннее
 * устройство API, публичный доступ к нему не нужен.
 */
function swaggerAdminGuard(req, res, next) {
    if (!req.session || !req.session.userId) {
        return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    }
    db.get('SELECT is_admin FROM users WHERE id = ?', [req.session.userId], (err, row) => {
        if (err || !row || row.is_admin !== 1) {
            return res.status(403).json({ error: i18n.t('no_rights', getLang(req)) });
        }
        next();
    });
}

app.use('/api/docs', swaggerIpGuard, swaggerAdminGuard, swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customSiteTitle: 'Metro Memory API Docs',
    swaggerOptions: { persistAuthorization: true },
}));
app.get('/api/docs.json', swaggerIpGuard, swaggerAdminGuard, (_req, res) => res.json(swaggerSpec));

app.use('/api', authRoutes);
app.use('/api/shop', shopRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/leaderboard', leaderboardRoutes);
app.use('/api/categories', categoriesRoutes);
app.use('/api/user', userProfileRoutes);
app.use('/api/friends', friendsRoutes);
app.use('/api/announcements', announcementsRoutes);
app.use('/api/daily-reward', dailyRewardRoutes);
app.use('/api/quests', questsRoutes);
app.use('/api/client-log', clientLogRoutes);
// Публичные игровые настройки (расценки подсказок) — нейтральный путь вне
// админ-префикса (аудит IDOR, P3: /api/admin не содержит открытых GET)
app.use('/api/game-settings', gameSettingsRoutes);

// Глобальный обработчик ошибок вынесен именованной функцией: tests/integration
// подключает его напрямую к мини-приложению (после app.use() маршрут-провокатор
// не достал бы до обработчика — next(err) ищет error-middleware только впереди).
function errorHandler(err, req, res, next) {
    let status = err.status || err.statusCode || 500;
    // Drill 2 (аудит 5): недоступный Redis роняет запрос ещё в middleware
    // express-session (ошибка чтения сессии) — до маршрутов дело не доходит.
    // Drill 2F: то же верно для живого, но read-only Redis (например, мастер
    // после failover в режиме replica): redis.isAvailable=true, а записи
    // store падают. Оба случая — временная неготовность инфраструктуры:
    // клиенту и монитору нужен 503 (ретрай), а не общий 500. Маркер
    // isSessionStoreFailure ставит обёртка session-middleware в app.js.
    if (status >= 500 && (err.isSessionStoreFailure ||
        (!redis.isAvailable &&
            req.headers && String(req.headers.cookie || '').includes('connect.sid=')))) {
        status = 503;
    }
    logger.error({ err, reqId: req.id, method: req.method, url: req.url }, 'Unhandled request error');
    if (res.headersSent) return next(err);
    // 5xx — локализованное общее сообщение (не утекаем внутренности);
    // 4xx — err.message, это намеренные клиентские ошибки (multer и т.п.).
    res.status(status).json({
        error: status < 500 ? err.message : i18n.t('server_error', getLang(req))
    });
}

app.use(errorHandler);

module.exports = { app, sessionMiddleware, errorHandler };
