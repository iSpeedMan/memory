const env = process.env;
const crypto = require('crypto');
const path = require('path');

function intEnv(name, fallback) {
    const value = parseInt(env[name], 10);
    return Number.isFinite(value) ? value : fallback;
}

const isProduction = env.NODE_ENV === 'production';
// БД — только MySQL/MariaDB (поддержка SQLite удалена).
const dbType = 'mysql';
const baseUrl = env.BASE_URL ? env.BASE_URL.replace(/\/+$/, '') : null;
const persistentDataDirValue = env.PERSISTENT_DATA_DIR || null;
const persistentDataDir = persistentDataDirValue ? path.resolve(persistentDataDirValue) : null;
// Часовой пояс для логики «локального дня» (daily-бонус и т.п.).
const appTimezone = env.APP_TIMEZONE ||
    (Intl.DateTimeFormat().resolvedOptions && Intl.DateTimeFormat().resolvedOptions().timeZone) ||
    'UTC';

function isPathInside(parent, candidate) {
    const relative = path.relative(parent, candidate);
    return relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

if (persistentDataDirValue && !path.isAbsolute(persistentDataDirValue)) {
    throw new Error('PERSISTENT_DATA_DIR must be an absolute mounted-volume path');
}
if (isProduction && !persistentDataDir) {
    throw new Error('PERSISTENT_DATA_DIR must point to the mounted persistent volume in production');
}

const defaultBackupDir = path.join(persistentDataDir || __dirname, 'backups');
const backupDir = env.BACKUP_DIR
    ? path.resolve(persistentDataDir || __dirname, env.BACKUP_DIR)
    : defaultBackupDir;
if (isProduction && !isPathInside(persistentDataDir, backupDir)) {
    throw new Error('BACKUP_DIR must be inside PERSISTENT_DATA_DIR in production');
}

const backupIntervalHours = intEnv('BACKUP_INTERVAL_HOURS', 24);
if (isProduction && (backupIntervalHours < 1 || backupIntervalHours > 168)) {
    throw new Error('BACKUP_INTERVAL_HOURS must be between 1 and 168 in production');
}
if (baseUrl) {
    let parsed;
    try { parsed = new URL(baseUrl); } catch (_) { parsed = null; }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' ||
        parsed.search || parsed.hash || parsed.username || parsed.password) {
        throw new Error('BASE_URL must be an absolute HTTP(S) URL without a path');
    }
}
if (isProduction && !baseUrl) {
    throw new Error('BASE_URL must be configured in production');
}
if (isProduction) {
    for (const name of ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE']) {
        if (!env[name]) throw new Error(`${name} must be configured for production MySQL`);
    }
}
// Redis в production обязателен по умолчанию (аудит 3, P2): сессии и
// rate-limit должны жить в Redis, а не в памяти процесса. Явное
// REDIS_REQUIRED=false возвращает опциональный режим — это осознанный выбор
// администратора, а не забытая переменная. Если Redis обязателен, но REDIS_URL
// не задан — конфигурация некорректна: ошибка на старте вместо позднего
// отказа сессий-стора.
const redisRequired = env.REDIS_REQUIRED === 'true' ||
    (isProduction && env.REDIS_REQUIRED !== 'false');
if (isProduction && redisRequired && !env.REDIS_URL) {
    throw new Error('REDIS_URL must be configured in production (Redis is required by default; set REDIS_REQUIRED=false to opt out)');
}
// Требование к Socket.IO Redis-adapter (аудит 5): без adapter события не
// ходят между инстансами, хотя основной Redis-клиент может быть здоров.
// По умолчанию требование наследует redisRequired (несколько инстансов без
// Redis невозможны); явный SOCKETIO_REDIS_REQUIRED=true|false переопределяет.
// Аудит 6, P2: комбинация REDIS_REQUIRED=false + SOCKETIO_REDIS_REQUIRED=true
// допустима, но /ready в ней требует живой Redis — adapter и сессионный store
// живут на одних клиентах (warn в server.js, формула в app.js).
const socketioRedisRequired = env.SOCKETIO_REDIS_REQUIRED === 'true' ||
    (env.SOCKETIO_REDIS_REQUIRED !== 'false' && redisRequired);
let sessionSecret = env.SESSION_SECRET;
if (!sessionSecret && isProduction) {
    throw new Error('SESSION_SECRET must be configured in production');
}
if (isProduction && Buffer.byteLength(sessionSecret || '', 'utf8') < 32) {
    throw new Error('SESSION_SECRET must be at least 32 bytes in production');
}
if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(64).toString('hex');
    console.warn('[SECURITY] SESSION_SECRET is not set. A random secret was generated — sessions will not survive restarts. Set SESSION_SECRET in your environment.');
}
if (isProduction && (!env.FIRST_ADMIN_PASSWORD || env.FIRST_ADMIN_PASSWORD.length < 12)) {
    throw new Error('FIRST_ADMIN_PASSWORD must be configured and at least 12 characters in production');
}
if (isProduction && (intEnv('BCRYPT_ROUNDS', 10) < 10 || intEnv('BCRYPT_ROUNDS', 10) > 15)) {
    throw new Error('BCRYPT_ROUNDS must be between 10 and 15 in production');
}

module.exports = {
    port: intEnv('PORT', 5000),

    bcryptRounds: intEnv('BCRYPT_ROUNDS', 10),

    baseUrl,

    dbType,

    mysql: {
        host: env.MYSQL_HOST || 'localhost',
        user: env.MYSQL_USER || 'db_user',
        password: env.MYSQL_PASSWORD || 'password',
        database: env.MYSQL_DATABASE || 'db',
        port: intEnv('MYSQL_PORT', 3306)
    },

    storage: {
        persistentDataDir,
        uploadsDir: persistentDataDir
            ? path.join(persistentDataDir, 'uploads')
            : path.join(__dirname, 'public', 'uploads'),
        backupDir,
        backupIntervalHours,
        backupRetentionDays: Math.max(1, intEnv('BACKUP_RETENTION_DAYS', 14))
    },

    redis: {
        url: env.REDIS_URL || null,
        // true — без доступного Redis сервер не стартует (сессии и rate-limit
        // обязаны жить в Redis). В production Redis обязателен ПО УМОЛЧАНИЮ
        // (см. redisRequired выше); вне production — только по явному флагу:
        // на текущем сервере production-режим сознательно не включается.
        required: redisRequired
    },

    socketio: {
        // true — провал инициализации Socket.IO Redis-adapter фатален на
        // старте (process.exit(1), как у redis.required); иначе — деградация
        // до in-memory adapter, видимая в /ready (redis_adapter: down).
        redisRequired: socketioRedisRequired
    },

    // TTL кэшей (мс) — централизованно, тюнинг в одном месте.
    // leaderboard — и Map/Redis кэш сервиса, и HTTP-кэш роута /api/leaderboard.
    cache: {
        leaderboardMs: intEnv('CACHE_LEADERBOARD_MS', 30000),
        adminStatsMs: intEnv('CACHE_ADMIN_STATS_MS', 30000),
        announcementsMs: intEnv('CACHE_ANNOUNCEMENTS_MS', 15000),
        adminCategoriesMs: intEnv('CACHE_ADMIN_CATEGORIES_MS', 60000)
    },

    mail: {
        host: env.MAIL_HOST || 'mail.domain.local',
        port: intEnv('MAIL_PORT', 25),
        secure: env.MAIL_SECURE === 'true',
        auth: {
            user: env.MAIL_USER || 'user@penpot.local',
            pass: env.MAIL_PASSWORD || 'userpassword'
        },
        tls: {
            rejectUnauthorized: process.env.MAIL_TLS_REJECT_UNAUTHORIZED !== 'false'
        },
        from: env.MAIL_FROM || '"Memory Game" <memory@domain.local>'
    },

    sessionSecret,

    swagger: {
        allowedIps: (env.SWAGGER_ALLOWED_IPS || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
        // true — список IP задан явно через SWAGGER_ALLOWED_IPS;
        // false — используется дефолт: доступ только с «серых» (приватных) IP.
        configured: Boolean((env.SWAGGER_ALLOWED_IPS || '').trim()),
    },

    appLang: (env.APP_LANG || 'en').toLowerCase(),

    // Часовой пояс для localDateString() (daily-бонус и т.п.)
    tz: appTimezone,

    maxConnections: intEnv('MAX_CONNECTIONS', 10000),
    heartbeatTimeoutMs: intEnv('HEARTBEAT_TIMEOUT_MS', 120000),

    firstAdmin: {
        username: env.FIRST_ADMIN_USERNAME || 'admin',
        password: env.FIRST_ADMIN_PASSWORD || (isProduction ? null : 'admin123'),
        email: env.FIRST_ADMIN_EMAIL || 'admin@memory.local'
    },

    isProduction
};
