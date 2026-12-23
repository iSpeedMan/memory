require('dotenv').config();
const http = require('http');
const { Server } = require('socket.io');
const conf = require('./conf');
const db = require('./db');
const redis = require('./services/redis');
const migrator = require('./db/migrator');
const { preparePersistentStorage } = require('./services/persistentStorage');
const { startBackupScheduler } = require('./services/backupScheduler');
const { createFirstAdmin } = require('./services/adminService');
const logger = require('./utils/logger');

async function startServer() {
    await preparePersistentStorage();
    await redis.init(conf.redis.url);
    // Политика Redis: REDIS_REQUIRED=true означает «сессии и rate-limit
    // обязаны жить в Redis». Без доступного Redis не стартуем — тихий
    // фолбэк в память процесса (сессии умирают при рестарте, лимиты
    // работают на каждый процесс) недопустим. Флаг НЕ завязан на NODE_ENV,
    // который на этом сервере сознательно не ставится.
    if (conf.redis.required && !redis.isAvailable) {
        logger.fatal('[Redis] REDIS_REQUIRED=true, but Redis is not available — refusing to start');
        process.exit(1);
    }
    // Аудит 5, P2: SOCKETIO_REDIS_REQUIRED=true при недоступном Redis —
    // невыполнимая конфигурация: adapter настроить не на чем (даже при
    // REDIS_REQUIRED=false). Отказ старта вместо «готового» сервера, у
    // которого обязательный adapter фактически отсутствует.
    if (conf.socketio.redisRequired && !redis.isAvailable) {
        logger.fatal('[Redis] SOCKETIO_REDIS_REQUIRED=true, but Redis is not available — refusing to start');
        process.exit(1);
    }
    // Аудит 6, P2: комбинация «основной Redis опционален, adapter обязателен»
    // допустима, но /ready в ней всё равно требует живой Redis (adapter и
    // store живут на одних клиентах, см. app.js) — предупреждаем администратора
    // о фактической семантике его конфигурации.
    if (!conf.redis.required && conf.socketio.redisRequired) {
        logger.warn('[Redis] REDIS_REQUIRED=false with SOCKETIO_REDIS_REQUIRED=true: /ready requires a live Redis anyway');
    }
    await db.waitForReady();
    // Миграции — обязательный этап старта: не открываем порт с базой, не
    // дошедшей до актуальной версии (иначе часть API отвечает ошибками
    // «нет такой колонки/таблицы»). Промис тот же, что db.js запланировал
    // при require — здесь только дожидаемся его и гейтим запуск.
    try {
        await migrator.schedule(db);
    } catch (err) {
        logger.fatal({ err }, 'Migrations failed — refusing to start');
        process.exit(1);
    }

    const { app, sessionMiddleware } = require('./app');

    const server = http.createServer(app);
    // Cross-origin access must be explicit in production. Same-origin
    // browsers do not need CORS, while development keeps the permissive
    // behavior for local tooling.
    const allowedOrigin = conf.baseUrl || (conf.isProduction ? false : '*');
    const io = new Server(server, {
        maxHttpBufferSize: 1e4,
        cors: { origin: allowedOrigin, methods: ['GET', 'POST'] }
    });

    let _ioSubClient = null;
    if (redis.isAvailable) {
        const adapterState = require('./websocket/adapterState');
        try {
            const { createAdapter } = require('@socket.io/redis-adapter');
            _ioSubClient = redis.client.duplicate();
            await _ioSubClient.connect();
            // Аудит 5, P2: состояние adapter отслеживается и ПОСЛЕ старта.
            // Подписчик — отдельный клиент Redis: он может потерять соединение
            // при здоровом основном клиенте, и без этих обработчиков /ready
            // продолжал бы показывать «ok» при неработающей рассылке событий
            // между инстансами.
            _ioSubClient.on('error', (err) => {
                logger.warn({ err }, '[Redis] Socket.IO subscriber error — adapter degraded');
                adapterState.setReady(false);
            });
            _ioSubClient.on('end', () => {
                logger.warn('[Redis] Socket.IO subscriber connection ended — adapter degraded');
                adapterState.setReady(false);
            });
            _ioSubClient.on('reconnecting', () => {
                logger.info('[Redis] Socket.IO subscriber reconnecting...');
            });
            _ioSubClient.on('ready', () => {
                logger.info('[Redis] Socket.IO subscriber (re)connected — adapter ok');
                adapterState.setReady(true);
            });
            io.adapter(createAdapter(redis.client, _ioSubClient));
            adapterState.setReady(true);
            logger.info('[Redis] Socket.IO Redis adapter enabled (horizontal scaling ready)');
        } catch (err) {
            if (conf.socketio.redisRequired) {
                // Аудит 5: multi-instance без adapter недопустим — события не
                // ходят между инстансами даже при «здоровом» основном клиенте
                // Redis. Падаем на старте (как при REDIS_REQUIRED без Redis):
                // supervise перезапустит процесс, мониторинг увидит crash-loop,
                // вместо тихой деградации, которую заметили бы только игроки.
                logger.fatal({ err }, '[Redis] Socket.IO adapter required but setup failed — refusing to start');
                if (_ioSubClient) { try { _ioSubClient.destroy(); } catch (_) {} }
                process.exit(1);
            }
            logger.warn({ err }, '[Redis] Socket.IO adapter setup failed, using default in-memory adapter');
            adapterState.setReady(false);
            if (_ioSubClient) { try { _ioSubClient.destroy(); } catch (_) {} }
            _ioSubClient = null;
        }
    }

    io.engine.use(sessionMiddleware);

    const initWebSocket = require('./websocket');
    initWebSocket(io);

    // Do not accept registrations until the configured bootstrap admin has
    // been created (or its idempotent check has completed).
    await createFirstAdmin(db, conf);

    let shuttingDown = false;
    let backupScheduler = null;
    async function gracefulShutdown() {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('Received shutdown signal, closing server...');

        const forceExitTimer = setTimeout(() => {
            logger.error('Forced shutdown due to timeout');
            process.exit(1);
        }, 10000);
        forceExitTimer.unref();

        try {
            if (backupScheduler) await backupScheduler.stop();
            // Общий шедулер фоновых задач (проверка сброса рейтинга и др.)
            try { require('./services/scheduler').stopAll(); } catch (_) {}
            try { require('./websocket').cleanupIntervals(); } catch (_) {}
            // Принудительно закрываем WS-соединения: иначе io.close() ждёт,
            // пока клиенты сами отключатся, и срабатывает 10-секундный таймаут
            try { if (typeof io.disconnectSockets === 'function') io.disconnectSockets(true); } catch (_) {}
            await new Promise(resolve => io.close(resolve));
            await new Promise(resolve => server.close(resolve));
            // добиваем оставшиеся keep-alive HTTP-соединения (Node >= 18.2)
            try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) {}
            if (db && typeof db.end === 'function') await db.end();
            if (_ioSubClient) { try { await _ioSubClient.quit(); } catch (_) {} }
            await redis.quit();
            clearTimeout(forceExitTimer);
            process.exit(0);
        } catch (err) {
            logger.error({ err }, 'Shutdown error');
            clearTimeout(forceExitTimer);
            process.exit(1);
        }
    }

    process.on('SIGTERM', gracefulShutdown);
    process.on('SIGINT', gracefulShutdown);

    const PORT = conf.port || 5000;
    server.listen(PORT, '0.0.0.0', () => {
        logger.info({ port: PORT }, 'Metro Memory running');
        backupScheduler = startBackupScheduler();
    });
}

process.on('unhandledRejection', (reason, promise) => {
    logger.error({ reason, promise }, '[unhandledRejection] Unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
    // Drill 2F (аудит 5): гонка engine.io abortRequest — writeHead по ответу,
    // чьи заголовки уже ушли (клиент оборвал polling, а ошибка store пришла
    // позже асинхронно). Это обрыв ОДНОГО ответа, а не порча состояния
    // процесса: рестарт ради него роняет сокеты всех игроков. Логируем
    // WARN и продолжаем; любой другой uncaught — по-прежнему fail-fast.
    if (err && err.code === 'ERR_HTTP_HEADERS_SENT') {
        logger.warn({ err }, '[uncaughtException] headers already sent (client abort race) — ignored');
        return;
    }
    logger.fatal({ err }, '[uncaughtException] Uncaught exception — shutting down');
    process.exit(1);
});

startServer().catch(err => {
    logger.fatal({ err }, 'Failed to start server');
    process.exit(1);
});
