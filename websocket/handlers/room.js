const { getLang } = require('../../middleware/auth');
const i18n = require('../../public/js/i18n.js');
const { cleanRoomData } = require('../../utils/helpers');
const { createRoom, markRoomsDirty, broadcastRoomsList, matchCreationBlockedReason } = require('../../services/roomManager');
const botTracker = require('../../services/botTracker');
const { areFriends } = require('../../services/friendsService');
const friendNotifier = require('../../services/friendNotifier');
const coinsService = require('../../services/coinsService');
const hintSettings = require('../../services/hintSettings');
const { getPlayerGameCosmetics } = require('../../services/shopService');
const {
    MAX_ROOMS,
    CREATE_ROOM_COOLDOWN_MS, JOIN_COOLDOWN_MS, SPECTATE_COOLDOWN_MS,
    botRoomCreating,
    generateRoomId,
    getPlayerStats, isUserInAnyRoom,
} = require('../state/roomState');
const registry = require('../../services/gameRegistry');
// Регистрация игровых модулей (контракт docs/GAME_MODULE.md): конфигурация
// партии (сетки/категории/колода) — прерогатива модуля, оболочка знает только
// жизненный цикл комнаты. Смена игры этот файл не касается
require('../../games');
const { hit } = require('../../utils/rateStore');

function applyGameCosmetics(player, cosmetics) {
    if (!player) return;
    player.matchColor = cosmetics?.matchColor || null;
    player.frameClass = cosmetics?.frameClass || null;
    player.titleLabel = cosmetics?.titleLabel || null;
    player.titleColor = cosmetics?.titleColor || null;
    player.nameColor = cosmetics?.nameColor || null;
    player.mineSymbol = cosmetics?.mineSymbol || '💣';
}

// Аудит WS-sweep (P3): сокет мог остаться в socket-комнате другой партии
// (spectate не создаёт player-запись, isUserInAnyRoom её не видит). Без
// очистки cardClick/useHint/чат резолвят ПЕРВУЮ room_*-комнату по порядку
// join — клики собственного матча уходят в чужую комнату и молча
// отбрасываются (софт-лок своей партии до чистки). Комнаты, где пользователь
// — участник (своя живая партия), не трогаем.
function leaveStaleGameRooms(socket, keepRoomId) {
    const { getRoom } = require('../../services/roomManager');
    const userId = socket.request.session?.userId;
    for (const r of Array.from(socket.rooms)) {
        if (!(r.startsWith('room_') || r.startsWith('botRoom_')) || r === keepRoomId) continue;
        const rm = getRoom(r);
        if (rm && userId && rm.players.some(p => p.id === userId)) continue;
        socket.leave(r);
    }
}

function handleCreateRoom(io, socket) {
    socket.on('createRoom', async (data) => {
        if (!data || typeof data !== 'object') return;
        const session = socket.request.session;
        const userId = session.userId;
        const { getAllRooms } = require('../../services/roomManager');
        if (Object.keys(getAllRooms()).length >= MAX_ROOMS) return;
        // Аудит 6, P2: деградация durable-журнала запрещает новые матчи —
        // до кулдауна (не тратим лимит на обречённую попытку). Молча, как и
        // лимит комнат: клиент остаётся в лобби.
        if (matchCreationBlockedReason()) return;
        // Кулдаун в Redis — действует для всех инстансов приложения.
        if (!(await hit('createRoom', String(userId), CREATE_ROOM_COOLDOWN_MS, 1))) return;
        if (isUserInAnyRoom(userId)) return;
        const now = Date.now();

        const lang = getLang(socket.request);
        const safeName = (data.name || '').toString().substring(0, 50).trim();
        // Тип игры: только зарегистрированные модули, неизвестное — memory
        // (defensive: старые клиенты не присылают gameType вовсе)
        const gameType = registry.types().includes(data.gameType) ? data.gameType : 'memory';
        const mod = registry.get(gameType);
        // Конфиг партии валидирует МОДУЛЬ игры (контракт §2): оболочка не знает
        // ни допустимых сеток, ни категорий
        const config = mod.parseConfig(data);
        const isPrivate = !!data.isPrivate;

        mod.validateCategory(config.category, (valid, imageEmojis) => {
            if (!valid) return;
            const roomId = generateRoomId('room');
            const categoryEmojis = mod.pickCategoryEmojis(config.category, config.totalPairs, imageEmojis);
            const newRoom = {
                id: roomId, name: safeName || `${i18n.t('room', lang)} - ${session.username}`,
                creatorId: userId, creatorName: session.username, creatorAvatar: session.avatar || '😶',
                category: config.category, status: 'waiting', createdAt: now,
                isPrivate, gridSize: config.gridSize, totalPairs: config.totalPairs,
                gameType,
                // Аудит WS-sweep (P1): приватность комнаты теперь enforcing'ится.
                // Раньше isPrivate влиял только на иконку и запрет spectate, а id
                // приватных комнат рассылался всем в лобби через roomsList —
                // любой мог присоединиться к «приватной» партии, зная id.
                // Приглашённые друзья регистрируются серверно (инвайт-реестр).
                invitedUsers: isPrivate ? new Set() : null,
                players: [{ id: userId, name: session.username, avatar: session.avatar || '😶', socketId: socket.id, score: 0 }],
                // Ожидающая комната: колода сдастся при join соперника
                ...mod.buildFields(config.gridSize, config.totalPairs, false)
            };
            if (categoryEmojis) newRoom.categoryEmojis = categoryEmojis;
            getPlayerGameCosmetics(userId, (_, cosmetics) => {
                applyGameCosmetics(newRoom.players[0], cosmetics);
                // Аудит 6, P2: авторитетный гейт в createRoom (дублирующая
                // защита после ранней проверки хендлера)
                if (!createRoom(roomId, newRoom)) return;
                leaveStaleGameRooms(socket, roomId);
                socket.join(roomId);
                socket.emit('roomCreated', cleanRoomData(newRoom));
                broadcastRoomsList(io);

                const invitedFriendId = data.invitedFriendId ? parseInt(data.invitedFriendId, 10) : null;
                if (invitedFriendId && !isNaN(invitedFriendId) && invitedFriendId !== userId) {
                    areFriends(userId, invitedFriendId, (ok) => {
                        if (ok) {
                            // Приватная комната: приглашённый друг получает право
                            // join (инвайт-реестр проверяется в handleJoinRoom)
                            if (newRoom.invitedUsers) newRoom.invitedUsers.add(invitedFriendId);
                            io.to(`user_${invitedFriendId}`).emit('friendGameInvite', {
                                roomId, fromName: session.username, fromAvatar: session.avatar || '😶',
                                nameColor: cosmetics?.nameColor || null,
                                frameClass: cosmetics?.frameClass || null,
                                titleLabel: cosmetics?.titleLabel || null,
                                titleColor: cosmetics?.titleColor || null,
                            });
                        }
                    });
                }
            });
        });
    });
}

function handleCreateBotRoom(io, socket) {
    socket.on('createBotRoom', async (data) => {
        if (!data || typeof data !== 'object') return;
        const session = socket.request.session;
        const userId = session.userId;
        if (botRoomCreating.has(userId)) return;
        botRoomCreating.add(userId);

        let released = false;
        function releaseLock() {
            if (!released) { released = true; botRoomCreating.delete(userId); }
        }

        try {
            // Аудит WS-sweep (P3/P1-ферма): createBotRoom был единственный путь
            // создания комнат без MAX_ROOMS и без кулдауна — ферма «создал →
            // пара → disconnect» крутилась без пауз. Теперь те же гейты, что
            // у createRoom.
            const { getAllRooms } = require('../../services/roomManager');
            if (Object.keys(getAllRooms()).length >= MAX_ROOMS) return releaseLock();
            if (!(await hit('createBotRoom', String(userId), CREATE_ROOM_COOLDOWN_MS, 1))) return releaseLock();
            const check = await botTracker.checkCanCreate(userId);
            if (!check.allowed) {
                socket.emit('botRoomThrottle', { remainingSeconds: check.remainingSeconds });
                return releaseLock();
            }
            if (isUserInAnyRoom(userId)) return releaseLock();

            // Аудит 6, P2: гейт деградации журнала — ДО траты bot-слота
            if (matchCreationBlockedReason()) return releaseLock();

            const gameType = registry.types().includes(data.gameType) ? data.gameType : 'memory';
            const mod = registry.get(gameType);
            const difficulty = mod.clampDifficulty(data.difficulty);
            const config = mod.parseConfig(data);
            const lang = getLang(socket.request);

            mod.validateCategory(config.category, (valid, imageEmojis) => {
                if (!valid) return releaseLock();
                const roomId = generateRoomId('botRoom');
                const categoryEmojis = mod.pickCategoryEmojis(config.category, config.totalPairs, imageEmojis);
                const newRoom = {
                    id: roomId, name: i18n.t('game_with_bot', lang),
                    category: config.category, status: 'playing', createdAt: Date.now(),
                    isBotMatch: true, botDifficulty: difficulty, botMemory: {},
                    isPrivate: !!data.isPrivate, gridSize: config.gridSize, totalPairs: config.totalPairs,
                    gameType,
                    players: [
                        { id: userId, name: session.username, avatar: session.avatar || '😶', socketId: socket.id, score: 0 },
                        { id: 'bot_cpu', name: `${i18n.t('bot_' + difficulty, lang)} ${mod.BOT_AVATARS[difficulty]}`, avatar: mod.BOT_AVATARS[difficulty], isBot: true, score: 0 }
                    ],
                    // Партия стартует сразу — колода сдаётся немедленно
                    ...mod.buildFields(config.gridSize, config.totalPairs, true)
                };
                newRoom.turnIndex = Math.floor(Math.random() * 2);
                if (categoryEmojis) newRoom.categoryEmojis = categoryEmojis;
                // Аудит 6, P2: сначала гейт, затем тратим bot-слот и флаг «в игре»
                if (!createRoom(roomId, newRoom)) return releaseLock();
                botTracker.markCreated(userId);
                friendNotifier.setUserInGame(userId, true);
                leaveStaleGameRooms(socket, roomId);
                socket.join(roomId);
                socket.leave('lobby');
                broadcastRoomsList(io);
                releaseLock();
                getPlayerGameCosmetics(userId, (_, cosm) => {
                    const humanColor = cosm?.matchColor || '#1ba1e2';
                    const botFallback = humanColor === '#f09609' ? '#9b59b6' : '#f09609';
                    applyGameCosmetics(newRoom.players[0], cosm);
                    newRoom.players[0].matchColor = humanColor;
                    newRoom.players[1].matchColor = botFallback;
                    getPlayerStats(userId, gameType, (humanStats) => {
                        socket.emit('gameStart', {
                            room: cleanRoomData(newRoom),
                            turn: newRoom.players[newRoom.turnIndex].id,
                            dice: true,
                            playerStats: { [userId]: humanStats, bot_cpu: { total: 0, wins: 0, winRate: 0 } },
                            hintSettings: hintSettings.get(),
                            // Доп. поля модуля (контракт §2): сапёр отключает кубик
                            ...(mod.onStartPayload ? mod.onStartPayload(newRoom) : null)
                        });
                        // Если бот ходит первым — запускаем его первый ход
                        if (newRoom.turnIndex === 1) {
                            require('../../services/gameLogic').scheduleBotTurn(io, roomId, 2600);
                        }
                        coinsService.checkAndAwardDailyBonus(userId, io);
                    });
                });
            });
        } catch (_err) {
            releaseLock();
        }
    });
}

function handleJoinRoom(io, socket) {
    socket.on('joinRoom', async (roomId) => {
        if (typeof roomId !== 'string' || roomId.length > 60) return;
        const session = socket.request.session;
        const userId = session.userId;
        if (!(await hit('joinRoom', String(userId), JOIN_COOLDOWN_MS, 1))) return;
        const { getRoom } = require('../../services/roomManager');
        const room = getRoom(roomId);
        if (isUserInAnyRoom(userId)) return;
        // Аудит WS-sweep (P1): приватная комната — только по серверному
        // инвайту (createRoom регистрирует приглашённого друга в
        // invitedUsers). Знание id больше не даёт доступа: раньше id всех
        // комнат, включая приватные, рассылался в лобби через roomsList.
        if (room && room.isPrivate && !(room.invitedUsers && room.invitedUsers.has(userId))) return;
        if (room && room.status === 'waiting' && room.creatorId !== userId) {
            // Аудит WS-sweep (P3): чистим стейл socket-комнаты (просмотренные
            // партии) — иначе они перехватывали адресацию cardClick/чата
            leaveStaleGameRooms(socket, roomId);
            room.players.push({ id: userId, name: session.username, avatar: session.avatar || '😶', socketId: socket.id, score: 0 });
            room.status = 'playing';
            // Колоду сдаёт модуль игры комнаты (контракт §2); room передаётся
            // вторым аргументом — сапёру нужен размер поля для раскладки мин
            const joinMod = registry.get(room.gameType);
            room.deck = joinMod.dealDeck(room.totalPairs || 18, room);
            socket.join(roomId);
            socket.leave('lobby');
            const creatorSocket = io.sockets.sockets.get(room.players[0].socketId);
            if (creatorSocket) creatorSocket.leave('lobby');
            const p1Id = room.players[0].id;
            const p2Id = room.players[1].id;
            // Кубик: первый ходящий выбирается случайно
            room.turnIndex = Math.floor(Math.random() * 2);
            friendNotifier.setUserInGame(p1Id, true);
            friendNotifier.setUserInGame(p2Id, true);
            getPlayerGameCosmetics(p1Id, (_, p1Cosm) => {
                getPlayerGameCosmetics(p2Id, (_, p2Cosm) => {
                    applyGameCosmetics(room.players[0], p1Cosm);
                    applyGameCosmetics(room.players[1], p2Cosm);
                    room.players[0].matchColor = p1Cosm?.matchColor || '#1ba1e2';
                    room.players[1].matchColor = p2Cosm?.matchColor || '#f09609';
                    if (room.players[0].matchColor === room.players[1].matchColor) {
                        room.players[1].matchColor = '#f09609';
                    }
                    getPlayerStats(p1Id, room.gameType, (p1Stats) => {
                        getPlayerStats(p2Id, room.gameType, (p2Stats) => {
                            io.to(roomId).emit('gameStart', {
                                room: cleanRoomData(room),
                                turn: room.players[room.turnIndex].id,
                                dice: true,
                                playerStats: { [p1Id]: p1Stats, [p2Id]: p2Stats },
                                hintSettings: hintSettings.get(),
                                // Доп. поля модуля (контракт §2): сапёр отключает кубик
                                ...(joinMod.onStartPayload ? joinMod.onStartPayload(room) : null)
                            });
                            coinsService.checkAndAwardDailyBonus(p1Id, io);
                            coinsService.checkAndAwardDailyBonus(p2Id, io);
                        });
                    });
                });
            });
            markRoomsDirty();
            broadcastRoomsList(io);
        }
    });
}

function handleSpectateRoom(io, socket) {
    socket.on('spectateRoom', async (roomId) => {
        if (typeof roomId !== 'string' || roomId.length > 60) return;
        const session = socket.request.session;
        const userId = session?.userId;
        if (userId) {
            if (!(await hit('spectateRoom', String(userId), SPECTATE_COOLDOWN_MS, 1))) return;
        }
        const { getRoom } = require('../../services/roomManager');
        const room = getRoom(roomId);
        if (room && room.status === 'playing' && !room.isPrivate) {
            // Аудит WS-sweep (P3): чистим стейл socket-комнаты; своя живая
            // партия внутри helper не трогается (там пользователь — участник)
            leaveStaleGameRooms(socket, roomId);
            socket.join(roomId);
            socket.leave('lobby');
            // Что показать зрителю — решает модуль игры (инвариант 7: секреты
            // партии, у памяти — deck, зрителю не утекают)
            const mod = registry.get(room.gameType);
            socket.emit('spectateStart', {
                room: cleanRoomData(room),
                turn: room.players[room.turnIndex].id,
                ...mod.spectatorState(room)
            });
        }
    });
}

module.exports = { handleCreateRoom, handleCreateBotRoom, handleJoinRoom, handleSpectateRoom, leaveStaleGameRooms };
