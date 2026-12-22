'use strict';
const db = require('../db');
const logger = require('../utils/logger');
const scheduler = require('./scheduler');
const questsService = require('./questsService');
const { checkAndAwardAsync } = require('./achievementService');
const { getIo } = require('../websocket/state/connections');

// Transactional outbox (аудит 3, P2-4). Побочные эффекты финиша матча
// (квесты, достижения) раньше выполнялись прямыми вызовами сразу после
// коммита транзакции матча: сбой БД в этом окне молча терял прогресс квестов
// (неидемпотентные инкременты) и редкие «событийные» достижения. Теперь
// событие match_completed записывается в event_outbox В ТРАНЗАКЦИИ финиша,
// а воркер доводит эффекты до конца после коммита — с повторами и
// dead-letter для необрабатываемых строк.
//
// Семантика фаз (важно для повторов):
//   quests_done — неидемпотентные инкременты квестов; применяются в одной
//   транзакции с отметкой флага, поэтому повтор либо безопасен (флаг стоит),
//   либо откатился целиком;
//   ach_done — проверки достижений идемпотентны (INSERT IGNORE по уникальному
//   ключу), повтор возможен без риска двойного начисления.

const TYPE_MATCH_COMPLETED = 'match_completed';
const MAX_ATTEMPTS = 5;
const LOCK_TTL_MS = 60000;   // защита от параллельного захвата при краше воркера
const BATCH_LIMIT = 20;
const JOB_NAME = 'outbox-worker';
const INTERVAL_MS = 1000;    // бэкстоп-опрос; мгновенный толчок — kick()

const query = (sql, params) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this.changes); });
});
const queryRow = (sql, params) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});
const queryAll = (sql, params) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
});

/**
 * Публикация события ВНУТРИ транзакции финиша матча (gameHistory.addGameResult).
 * Пустой/отсутствующий список — no-op (бот-матчи без человека и т.п.).
 */
function enqueueMatchCompletedInTx(tx, events, gameId) {
    if (!Array.isArray(events) || events.length === 0) return Promise.resolve(null);
    const payload = JSON.stringify({ gameId: gameId || null, events });
    return tx.run(
        'INSERT INTO event_outbox (type, payload, created_at) VALUES (?, ?, ?)',
        [TYPE_MATCH_COMPLETED, payload, Date.now()]
    );
}

// Захват строки: условный UPDATE — второй воркер (или второй тик) не обработает
// ту же строку параллельно. При краше воркера lock истекает через LOCK_TTL_MS.
async function claimRow(rowId, now) {
    const changes = await query(
        'UPDATE event_outbox SET attempts = attempts + 1, locked_until = ?' +
        ' WHERE id = ? AND processed_at IS NULL AND (locked_until IS NULL OR locked_until < ?)',
        [now + LOCK_TTL_MS, rowId, now]
    );
    return changes === 1;
}

// Неудачная попытка НЕ держит лок: сбой обработки быстрый, задержка next retry
// нужна только после краша (когда release не случился) — тогда работает TTL.
async function releaseLock(rowId) {
    await query('UPDATE event_outbox SET locked_until = NULL WHERE id = ?', [rowId]);
}

// dead-letter: строка не обрабатывается MAX_ATTEMPTS попыток — помечаем
// обработанной с сохранением ошибки, чтобы не крутить ретраи вечно.
async function deadLetter(row, err) {
    logger.error({ err, outboxId: row.id }, 'Outbox row dead-lettered after max attempts');
    await query(
        'UPDATE event_outbox SET processed_at = ?, last_error = ?, locked_until = NULL WHERE id = ?',
        [Date.now(), String((err && err.message) || err).slice(0, 255), row.id]
    );
}

// Фаза 1: квесты всех игроков события — атомарно с отметкой quests_done.
// Сбой любого инкремента (например, пользователь удалён — FK) откатывает
// фазу целиком: частично накрученный прогресс невозможен.
async function processQuests(rowId, events) {
    await db.transaction(async (tx) => {
        for (const ev of events) {
            if (!ev || !ev.userId || !ev.quest) continue;
            await questsService.applyProgressInTx(tx, ev.userId, ev.quest);
        }
        await tx.run('UPDATE event_outbox SET quests_done = 1 WHERE id = ? AND quests_done = 0', [rowId]);
    });
}

// Фаза 2: проверки достижений всех игроков (идемпотентны), затем терминальная
// отметка. Сбой повторяется безопасно: awardAchievement вставляет INSERT IGNORE.
async function processAchievements(rowId, events, io) {
    await Promise.all(events
        .filter(ev => ev && ev.userId && ev.check)
        .map(ev => checkAndAwardAsync(ev.userId, ev.check, io)));
    await query(
        'UPDATE event_outbox SET ach_done = 1, processed_at = ?, locked_until = NULL WHERE id = ?',
        [Date.now(), rowId]
    );
}

async function processOne(row, io, now) {
    if (!(await claimRow(row.id, now))) return false;
    const fresh = await queryRow('SELECT quests_done, ach_done, attempts FROM event_outbox WHERE id = ?', [row.id]);
    if (!fresh) return true; // строку уже удалили/обработали параллельно
    if (fresh.quests_done && fresh.ach_done) return true;

    let events;
    try {
        events = (JSON.parse(row.payload).events) || [];
    } catch (err) {
        // Битый payload не исправится повторами — сразу в dead-letter
        await deadLetter(row, err);
        return true;
    }

    try {
        if (!fresh.quests_done) await processQuests(row.id, events);
        if (!fresh.ach_done) await processAchievements(row.id, events, io);
        return true;
    } catch (err) {
        await releaseLock(row.id);
        if (fresh.attempts >= MAX_ATTEMPTS) {
            await deadLetter(row, err);
        } else {
            logger.warn({ err, outboxId: row.id, attempts: fresh.attempts }, 'Outbox processing failed — will retry');
        }
        return false;
    }
}

/**
 * Обработать отложенные события. Вызывается воркером шедулера (бэкстоп) и
 * kick() сразу после успешного финиша матча — в штатном пути тосты
 * достижений уходят через миллисекунды после коммита, как и раньше.
 * Возвращает число обработанных строк (для логов/диагностики).
 */
async function processPending(io) {
    const now = Date.now();
    // Recovery (аудит 4, P2): строки, у которых попытки исчерпаны, но
    // processed_at не стоит. Обычный воркер их больше не выбирает
    // (attempts < MAX_ATTEMPTS ложно), поэтому после краша на последней
    // попытке строка зависала навсегда. Лок уже истёк (или его не было) —
    // отправляем в dead-letter гарантированно, не пытаясь обработать заново.
    const stuck = await queryAll(
        'SELECT id, payload FROM event_outbox WHERE processed_at IS NULL AND attempts >= ?' +
        ' AND (locked_until IS NULL OR locked_until < ?) ORDER BY id ASC LIMIT ?',
        [MAX_ATTEMPTS, now, BATCH_LIMIT]
    );
    for (const row of stuck) {
        await deadLetter(row, new Error('attempts exhausted (worker crash recovery)'));
    }
    let recovered = stuck.length;

    const rows = await queryAll(
        'SELECT id, type, payload FROM event_outbox WHERE processed_at IS NULL AND attempts < ? ORDER BY id ASC LIMIT ?',
        [MAX_ATTEMPTS, BATCH_LIMIT]
    );
    let processed = 0;
    for (const row of rows) {
        if (await processOne(row, io || getIo(), now)) processed++;
    }
    return processed + recovered;
}

// Мгновенный толчок воркера после коммита финиша (fire-and-forget)
function kick() {
    setImmediate(() => {
        processPending(getIo()).catch(err => logger.warn({ err }, 'Outbox kick failed'));
    });
}

// Регистрация бэкстоп-опроса в шедулере (вызывается из websocket/index.js,
// где уже есть io для тостов достижений)
function init(io) {
    scheduler.add(JOB_NAME, INTERVAL_MS, () => processPending(io), { delayMs: 2000 });
}

module.exports = { enqueueMatchCompletedInTx, processPending, kick, init, MAX_ATTEMPTS, TYPE_MATCH_COMPLETED };
