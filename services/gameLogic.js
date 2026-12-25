// Оболочка финиша матчей (контракт — docs/GAME_MODULE.md). Правила конкретной
// игры живут в games/<type>/; оболочка знает только стандартизованный
// buildFinishResult и делает всё остальное: durable-журнал (exactly-once),
// награды, Elo, лидерборд, outbox, экран итогов, очистку комнаты.

const db = require('../db');
const logger = require('../utils/logger');
const { getRoom, deleteRoom, markRoomsDirty, broadcastRoomsList } = require('./roomManager');
const { invalidateLeaderboard } = require('./leaderboardService');
// addGameResult больше не вызывается отсюда: запись матча целиком ведёт
// durable-журнал (finishJournal.defer → attempt → gameHistory.addGameResult).
const outboxService = require('./outboxService');
const finishJournal = require('./finishJournal');
const crypto = require('crypto');
const { cleanChatHistory } = require('../websocket/chatHandlers');
const coinsService = require('./coinsService');
const hintSettings = require('./hintSettings');
const rematchService = require('./rematchService');
const friendNotifier = require('./friendNotifier');
const { clearRejoinTimer } = require('../websocket/state/roomState');
const registry = require('./gameRegistry');

const { hit, clearRateStoreTimer } = require('../utils/rateStore');

let leaderboardDebounceTimer = null;
function debouncedInvalidateLeaderboard(io) {
    if (leaderboardDebounceTimer) return;
    leaderboardDebounceTimer = setTimeout(() => {
        leaderboardDebounceTimer = null;
        invalidateLeaderboard(io);
    }, 500);
}

// Повторная фиксация финиша (аудит 3, P2): разовый сбой БД (короткий
// недоступный интервал, рестарт, таймаут) не должен терять результат матча.
// addGameResult атомарен: неудачная попытка откатывается ЦЕЛИКОМ (в БД нет
// ни истории, ни наград, ни Elo), повтор начинается с чистого листа — реф
// coin_awards тоже откатился, двойного начисления не будет. Дедлоки уже
// ретраятся внутри db.transaction, более долгие сбои — ниже.
// Аудит 5, P1: durable-журнал — единственный драйвер записи финиша. Payload
// с finishKey попадает на диск (fsync) ДО первой попытки БД: крэш процесса
// между «финиш сыгран» и коммитом больше не теряет результат — recover()
// при старте дочитает журнал и доведёт до БД (exactly-once обеспечивает
// уникальный game_history.finish_key, миграция 006). Раньше журнал
// подключался только после двух неудачных попыток — между финишем и первой
// записью на диск оставалось «слепое окно».
// Колбэк вызывается дважды: сначала cb(err) после второй неудачной попытки
// («отложено, покажи итог без дельт»), затем после фактической записи
// cb(null, res) — обновить экран. Оба вызова — из журнала.

function recordFinish(data, cb) {
    finishJournal.defer(data, cb);
}

// coinsUpdate по наградам, начисленным в транзакции addGameResult
// (этап 2.3): единственное место эмита наград за матч, чтобы событие
// уходило только после фактического коммита.
function emitGameCoins(io, res) {
    if (io && res && Array.isArray(res.coins)) {
        res.coins.forEach(c => io.to('user_' + c.userId).emit('coinsUpdate', {
            coins: c.balance, delta: c.delta, reason: c.reason
        }));
    }
}

function finishGame(io, room, roomId) {
    // Аудит WS-sweep (P1): защита от ДВОЙНОГО финиша. Раньше room.finishing
    // выставлялся только в error-ветке отложенной записи, а на входе функции
    // ничего не проверялось: гонка «последний cardClick → disconnect в том же
    // тике» успевала вызвать finishGame дважды, каждый раз с НОВЫМ
    // crypto.randomUUID() — дедуп в БД по finish_key не срабатывал, и матч
    // записывался дважды (двойные монеты/Elo/квест-прогресс). Флаг ставится
    // СИНХРОННО до recordFinish, поэтому повторный вызов из любого события
    // (disconnect, abandon, повторный match) отпадает сразу. Проверка status
    // толерантна к отсутствию поля: все прод-комнаты имеют status, а существующие
    // тесты передают комнаты без него.
    if (!room || room.finishing || (room.status && room.status !== 'playing')) return;
    // Флаг — синхронно до buildFinishResult/recordFinish: любой повторный
    // вызов (disconnect, abandon, повторный match) отсекается сразу
    room.finishing = true;

    const mod = registry.get(room.gameType);
    const result = mod.buildFinishResult(room);

    let rematchKey = null;

    // Экран итогов и очистка комнаты разделены (аудит 4, P1): при отложенной
    // записи финиша игроки сразу получают итоговый экран (без дельт), но
    // комната остаётся жить — когда durable-журнал доведёт запись до БД,
    // экран обновится настоящими дельтами и только тогда комната удалится.
    const emitGameOver = (streaks, ratings) => {
        const gameOverPayload = {
            players: room.players.map(p => ({ id: p.id, name: p.name, avatar: p.avatar, score: p.score })),
            failedFlips: room.failedFlips || 0,
            maxCombo: room.maxCombo || 0,
            maxComboMultiplier: room.maxComboMultiplier || 1,
            rematchKey,
            isBotMatch: !!room.isBotMatch
        };
        if (streaks) gameOverPayload.streaks = streaks;
        if (ratings) gameOverPayload.ratings = ratings;
        io.to(roomId).emit('gameOver', gameOverPayload);
    };

    const cleanupRoom = () => {
        cleanChatHistory(roomId);
        // Освобождаем inGameUsers ДО удаления комнаты (пока есть доступ к players)
        room.players.forEach(p => {
            if (p.id && p.id !== 'bot_cpu') {
                friendNotifier.setUserInGame(p.id, false);
                // Аудит WS-sweep (P3): после естественного финиша rejoin-запись
                // отключавшегося участника больше не нужна — комнаты нет, а без
                // очистки isUserInAnyRoom молча блокировал ему новые игры до
                // 10 минут (closeRoom чистит записи только при deleted === true,
                // но после финиша комната уже удалена и ветка не срабатывала)
                clearRejoinTimer(p.id);
            }
        });
        deleteRoom(roomId);
        broadcastRoomsList(io);
    };

    const sendGameOverLocal = (streaks, ratings) => {
        emitGameOver(streaks, ratings);
        cleanupRoom();
    };

    if (!result || !result.humans.length) {
        sendGameOverLocal(null, null);
        debouncedInvalidateLeaderboard(io);
        return;
    }

    // Exactly-once ключ финиша (аудит 4, P1): генерирует ОБОЛОЧКА, один на
    // матч; уникальность в БД — миграция 006. Модуль ключей не видит.
    const finishKey = crypto.randomUUID();
    const [h1, h2] = result.humans;

    // Награды за матч — в транзакции addGameResult (этап 2.3); история,
    // награды, Elo, серии и лидерборд фиксируются одним коммитом (аудит P2 —
    // согласованность): сбой БД откатывает всё разом.
    // Тип игры в историю (миграция 008): authoritative источник — сам модуль
    const gameType = mod.type;
    const payload = {
        player1Id: h1.id, player1Name: h1.name, player1Score: h1.score,
        player2Id: h2 ? h2.id : null,
        player2Name: h2 ? h2.name : (result.display ? result.display.opponent.name : null),
        player2Score: h2 ? h2.score : (result.display ? result.display.opponent.score : 0),
        isBotGame: !!result.isBotGame,
        gameType,
        ...result.details,
        rewards: result.humans.map(h => ({ userId: h.id, amount: h.reward, reason: h.outcome })),
        leaderboard: result.humans.map(h => ({ userId: h.id, score: h.score })),
        outboxEvents: result.humans.map(h => ({ userId: h.id, quest: h.quest, check: h.check })),
        finishKey
    };
    if (result.botDifficulty) payload.botDifficulty = result.botDifficulty;
    // Elo — только для соревновательных игр (кооп не мутирует рейтинг)
    if (!result.isBotGame && h2) {
        payload.rating = { p1Id: h1.id, p1Score: h1.score, p2Id: h2.id, p2Score: h2.score };
    }

    recordFinish(payload, (err, res) => {
        if (err) {
            // Быстрые ретраи исчерпаны, финиш отложен в durable-журнал
            // (аудит 4, P1): результат матча больше не теряется. Игроки
            // получают итог без дельт, комната остаётся — после записи
            // в БД экран обновится настоящими дельтами
            logger.error({ err, finishKey }, 'finishGame: match finish deferred to finish journal');
            room.finishing = true;
            emitGameOver(null, null);
            return;
        }
        emitGameCoins(io, res);
        // Квесты/достижения — через outbox (аудит 3, P2-4): события
        // записаны в БД транзакцией финиша, kick запускает воркера сразу
        outboxService.kick();
        if (result.isBotGame) sendGameOverLocal(null, null);
        else sendGameOverLocal(res.streaks || {}, res.ratings || null);
    });

    // Реванш — только для соревновательных 1v1: pending-ключ и хранение rd
    // (30 секунд) — оболочка; содержимое rd (категория/сетка) — модуль
    if (!result.isBotGame && h2 && result.rematchData) {
        const p1 = room.players[0], p2 = room.players[1];
        rematchKey = `${[p1.id, p2.id].sort().join('_')}_${Date.now()}`;
        rematchService.createRematch(rematchKey, result.rematchData);
    }

    debouncedInvalidateLeaderboard(io);
}

async function throttleCardClick(userId) {
    // Антифлуд: до 10 кликов в секунду на игрока (счётчик в Redis, общий
    // для инстансов; при недоступности — в памяти). Окно достаточно широкое,
    // чтобы не мешать живой игре: быстрый переворот второй карты пары
    // проходит за один клик. Логику ходов всё равно сторожит
    // processCardFlip (processing, очередь хода, дубли карт).
    return hit('click', String(userId), 1000, 10);
}

function clearThrottleInterval() {
    clearRateStoreTimer();
    if (leaderboardDebounceTimer) {
        clearTimeout(leaderboardDebounceTimer);
        leaderboardDebounceTimer = null;
    }
}

// ─── подключение игровых модулей ──────────────────────────────────────────────
// Оболочка отдаёт модулям ровно те сервисы, что разрешены контрактом (§1).
// Вызов в хвосте: к моменту первого обращения модуля к getShell() всё готово.
registry.registerShell({
    finishGame,
    getRoom, deleteRoom, markRoomsDirty, broadcastRoomsList,
    coinsService, hintSettings, db, logger,
    debouncedInvalidateLeaderboard,
    recordFinish,
});
require('../games');

// Публичная поверхность не изменилась (behavior-preserving): все вызовители —
// websocket/handlers, index.js и тесты — продолжают требовать те же имена.
module.exports = {
    processCardFlip: (io, roomId, playerId, cardIndex) => registry.get().processCardFlip(io, roomId, playerId, cardIndex),
    // Активный модуль — по комнате: у каждой игры свой бот (память — rival,
    // сапёр — deduction-bot). Комната к моменту таймаута может исчезнуть —
    // тогда fallback в memory безвреден (его собственная проверка молчит)
    scheduleBotTurn: (io, roomId, delayMs) => {
        const room = getRoom(roomId);
        registry.get(room && room.gameType).scheduleBotTurn(io, roomId, delayMs);
    },
    finishGame,
    throttleCardClick,
    clearThrottleInterval,
};
