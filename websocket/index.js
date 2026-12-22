const db = require('../db');
const { cleanupOldRooms, roomsListCache, rooms } = require('../services/roomManager');
const { throttleCardClick, processCardFlip, clearThrottleInterval } = require('../services/gameLogic');
const { clearCleanupTimer } = require('../services/botTracker');
const { clearWsRateLimitTimer } = require('../middleware/wsRateLimit');
const {
    handleCreateRoom, handleCreateBotRoom, handleJoinRoom, handleSpectateRoom,
    handleCardClick, handleDisconnect, handleRejoinRoom, handleLeaveRejoinableRoom,
    handleAbandonGame, clearCooldownCleanup, handleUseHint, handleRematch
} = require('./gameHandlers');
const { cleanRoomData } = require('../utils/helpers');
const {
    setupChatHandlers,
    invalidateChatState,
    clearChatCleanupInterval
} = require('./chatHandlers');
const logger = require('../utils/logger');
const coinsService = require('../services/coinsService');
const friendNotifier = require('../services/friendNotifier');
const outboxService = require('../services/outboxService');
const finishJournal = require('../services/finishJournal');
const scheduler = require('../services/scheduler');
const sessionRevocation = require('../middleware/sessionRevocation');

const {
    connectedSockets,
    MAX_CONNECTED_SOCKETS,
    HEARTBEAT_TIMEOUT,
    setIo,
    getOnlineCount,
    emitToUser,
    sessionRoom,
    broadcastServerInfo,
    broadcastAnnouncements,
    getUserSocketCount,
    getServerInfoCache,
    getAnnouncementsCache,
    setServerInfoCache,
    setAnnouncementsCache,
    loadServerInfoCache,
    loadAnnouncementsCache
} = require('./state/connections');

const { setupLeaderboardHandlers } = require('./handlers/leaderboard');
const { setupDmHandlers } = require('./handlers/dm');
const { setupFriendsHandlers, notifyFriendsOfStatus } = require('./handlers/friends');
const { setupLobbyHandlers } = require('./handlers/lobby');
const ratingResetService = require('../services/ratingResetService');

function initWebSocket(io) {
    setIo(io);
    friendNotifier.init(emitToUser);

    // Загружаем server info и объявления: сначала Redis, потом БД
    loadServerInfoCache(db);
    loadAnnouncementsCache(db);
    // Плановый сброс рейтинга: подхватываем активный план из БД
    ratingResetService.init(io);
    // Transactional outbox (аудит 3, P2-4): бэкстоп-опрос отложенных событий
    // квестов/достижений; мгновенный толчок после финиша делает kick()
    outboxService.init(io);
    // Durable-журнал финишей (аудит 4, P1): дочитываем незаписанные матчи
    // с диска — рестарт процесса посреди отказа БД ничего не теряет
    finishJournal.recover(io);
    // Чистка просроченных отзывов сессий (аудит 4, P2): cookie живёт 24 ч,
    // отзывы старше 48 ч уже не нужны
    scheduler.add('revoke-prune', 6 * 60 * 60 * 1000, () => sessionRevocation.pruneRevokedSessions(), { delayMs: 60000 });

    const roomCleanupInterval = setInterval(() => cleanupOldRooms(io), 5 * 60 * 1000);
    const heartbeatInterval = setInterval(() => {
        const now = Date.now();
        let swept = false;
        for (const [socketId, info] of connectedSockets) {
            if (now - info.lastPing > HEARTBEAT_TIMEOUT) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.disconnect(true);
                connectedSockets.delete(socketId);
                swept = true;
            }
        }
        if (swept) io.emit('onlineCount', { count: getOnlineCount() });
    }, 30000);

    function cleanupIntervals() {
        clearInterval(roomCleanupInterval);
        clearInterval(heartbeatInterval);
        clearThrottleInterval();
        clearCleanupTimer();
        clearCooldownCleanup();
        clearChatCleanupInterval();
        clearWsRateLimitTimer();
        ratingResetService.clearTimer();
    }
    module.exports.cleanupIntervals = cleanupIntervals;

    const { authenticateHandshake } = require('./auth');

    // Авторизация хендшейка (аудит 3, P1): проверка сессии и лимита соединений
    // выполняется В MIDDLEWARE, до socket.join и регистрации обработчиков.
    // Отклонённый сокет не получает ни одного игрового события и не занимает
    // реестр connectedSockets. Сбой БД отклоняет соединение (fail-closed) —
    // клиент переподключится, когда БД ответит.
    io.use((socket, next) => {
        if (connectedSockets.size >= MAX_CONNECTED_SOCKETS) {
            logger.warn('Connection limit reached, rejecting incoming socket');
            return next(new Error('connection limit reached'));
        }
        authenticateHandshake(socket, (err, auth) => {
            if (err) return next(new Error('session check unavailable'));
            if (!auth.ok) return next(new Error(auth.reason === 'revoked' ? 'session revoked' : 'unauthorized'));
            socket.data.userId = auth.userId;
            socket.data.sessVer = auth.sessVer;
            socket.data.sessionId = auth.sessionId;
            next();
        });
    });

    io.on('connection', (socket) => {
        const session = socket.request.session;
        const userId = socket.data.userId;

        socket.join('lobby');
        socket.join(`user_${userId}`);
        // Комната сессии (аудит 4, P2): делает logout-отключение сессии
        // распределённым — io.in(sess_...).disconnectSockets доезжает до
        // сокетов этой сессии на ЛЮБОМ инстансе через Redis-adapter
        const sessRoom = sessionRoom(socket.data.sessionId);
        if (sessRoom) socket.join(sessRoom);
        connectedSockets.set(socket.id, { userId, sessionId: socket.data.sessionId, lastPing: Date.now() });

        if (getUserSocketCount(userId) === 1) {
            notifyFriendsOfStatus(userId, true);
        }

        // Счётчик онлайна: уникальные пользователи, рассылаем всем при
        // подключении/отключении (событие редкое, payload крошечный).
        io.emit('onlineCount', { count: getOnlineCount() });

        const sic = getServerInfoCache();
        if (sic.loaded && sic.info) {
            socket.emit('serverInfoUpdate', { info: sic.info, ts: sic.ts });
        }
        const ac = getAnnouncementsCache();
        if (ac.length > 0) {
            socket.emit('announcementsUpdate', { announcements: ac });
        }
        // Активный плановый сброс рейтинга: баннер с отсчётом после входа
        const rr = ratingResetService.getActive();
        if (rr) socket.emit('ratingResetScheduled', { scheduledAt: rr.scheduledAt });

        coinsService.getCoins(userId, (err, coins) => {
            if (!err) socket.emit('coinsUpdate', { coins, delta: 0, reason: 'init' });
        });

        socket.conn.on('close', () => {
            if (connectedSockets.delete(socket.id)) {
                io.emit('onlineCount', { count: getOnlineCount() });
            }
        });

        let lastHbTime = 0;
        socket.on('hb', () => {
            const now = Date.now();
            if (now - lastHbTime < 5000) return;
            lastHbTime = now;
            const info = connectedSockets.get(socket.id);
            if (info) info.lastPing = now;
            socket.emit('hb_ack');
        });

        socket.emit('roomsList', (() => {
            if (roomsListCache.dirty) {
                roomsListCache.data = Object.values(rooms).map(r => cleanRoomData(r));
                roomsListCache.dirty = false;
            }
            return roomsListCache.data || [];
        })());

        setupLeaderboardHandlers(socket);
        setupChatHandlers(io, socket, session);
        setupDmHandlers(socket, session);
        setupFriendsHandlers(socket, session);
        setupLobbyHandlers(socket, session);

        handleCreateRoom(io, socket);
        handleCreateBotRoom(io, socket);
        handleJoinRoom(io, socket);
        handleSpectateRoom(io, socket);
        handleRejoinRoom(io, socket);
        handleLeaveRejoinableRoom(io, socket);
        handleAbandonGame(io, socket);
        handleCardClick(io, socket, throttleCardClick, processCardFlip);
        handleUseHint(io, socket);
        handleRematch(io, socket);

        socket.on('disconnect', () => {
            const remaining = getUserSocketCount(userId);
            if (remaining <= 1) {
                notifyFriendsOfStatus(userId, false);
            }
        });

        handleDisconnect(io, socket, connectedSockets);
    });
}

module.exports = initWebSocket;
module.exports.getOnlineCount = getOnlineCount;
module.exports.invalidateChatState = invalidateChatState;
module.exports.emitToUser = emitToUser;
module.exports.broadcastServerInfo = broadcastServerInfo;
module.exports.broadcastAnnouncements = broadcastAnnouncements;
