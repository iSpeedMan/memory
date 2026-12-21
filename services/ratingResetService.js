// Плановый сброс рейтинга: админ задаёт дату/время в announcementsPane,
// все игроки заранее получают баннер с отсчётом, в назначенный момент
// рейтинги сбрасываются до 1500 и всем уходит событие ratingReset.
// Расписание живёт в БД (rating_resets) — переживает рестарт сервера.
'use strict';

const db = require('../db');
const logger = require('../utils/logger');
const scheduler = require('./scheduler');
const ratingService = require('./ratingService');
const { invalidateLeaderboard } = require('./leaderboardService');

const CHECK_INTERVAL_MS = 20000; // сброс срабатывает с точностью до ~20 секунд
const RESET_JOB = 'rating-reset-check';

let io = null;
let activeReset = null; // { id, scheduledAt }

function getActive() {
    return activeReset ? { id: activeReset.id, scheduledAt: activeReset.scheduledAt } : null;
}

function _broadcast(event, payload) {
    if (io) io.emit(event, payload);
}

function _stopTimer() {
    scheduler.stopJob(RESET_JOB);
}

// Периодическая проверка живёт в общем шедулере (services/scheduler.js):
// точность ±5 секунд (тик шедулера) вместо ровных 20 у отдельного setInterval.
function _armTimer() {
    _stopTimer();
    if (!activeReset) return;
    scheduler.add(RESET_JOB, CHECK_INTERVAL_MS, () => {
        if (activeReset && Date.now() >= activeReset.scheduledAt) _execute();
    });
}

// Сам сброс: сначала рейтинги (идемпотентно), затем очки категорий,
// затем отметка «done» — если процесс упадёт между шагами, при старте
// сброс повторится безвредно (каждый шаг сам по себе идемпотентен).
function _execute() {
    if (!activeReset) return;
    const resetId = parseInt(activeReset.id, 10) || 0;
    ratingService.resetAllRatings((rErr) => {
        if (rErr) {
            logger.error({ err: rErr }, 'Rating reset failed, will retry on next check');
            return;
        }
        // Страховочная копия очков категорий: таблица leaderboard удаляется
        // целиком, копия с номером сброса позволяет вернуть данные вручную.
        const backupTable = `leaderboard_backup_reset${resetId}`;
        db.run(`DROP TABLE IF EXISTS ${backupTable}`, [], () => {
            db.run(`CREATE TABLE ${backupTable} AS SELECT * FROM leaderboard`, (bErr) => {
                if (bErr) logger.warn({ err: bErr, backupTable }, 'leaderboard backup before reset failed');
                _wipeLeaderboard(resetId);
            });
        });
    });
}

// Удаление очков категорий + отметка «done» + автоанонс (шаг после бэкапа)
function _wipeLeaderboard(resetId) {
    // Счётчики категорий (вкладка «Категории» лидерборда) живут в таблице
    // leaderboard: по строке на матч, топ строится суммой очков. Полный
    // сброс обнуляет и их — удаляем все строки (в т.ч. осиротевшие).
    db.run('DELETE FROM leaderboard', [], (lErr) => {
        if (lErr) {
            logger.error({ err: lErr }, 'Leaderboard wipe failed, will retry on next check');
            return;
        }
        db.run('UPDATE rating_resets SET status = ?, executed_at = ? WHERE id = ? AND status = ?',
            ['done', Date.now(), resetId, 'scheduled'], (mErr) => {
                if (mErr) logger.warn({ err: mErr }, 'rating reset mark failed');
            });
        activeReset = null;
        _stopTimer();
        logger.info({ resetId }, 'Rating reset executed');
        _broadcast('ratingReset', {});
        if (io) invalidateLeaderboard(io);
        // Публичный эндпоинт анонсов несёт дату последнего сброса —
        // сбрасываем его кэш, чтобы клиент сразу увидел уведомление
        try {
            require('../middleware/apiCache').invalidate('admin:announcements:public', 'admin:announcements');
        } catch (_) {}
        // Автоанонс об итогах сброса в общий список объявлений
        db.get('SELECT COUNT(*) AS c FROM users WHERE is_admin = 0', [], (cErr, cRow) => {
            const players = (!cErr && cRow) ? Number(cRow.c) : 0;
            const text = `🔄 Плановый сброс рейтинга выполнен: рейтинги всех игроков${players ? ` (${players})` : ''} возвращены к 1500, очки категорий обнулены, история матчей сохранена.`;
            db.run('INSERT INTO server_announcements (text, coins_reward) VALUES (?, 0)', [text], (aErr) => {
                if (aErr) logger.warn({ err: aErr }, 'reset announcement insert failed');
            });
        });
    });
}

// Старт: подхватываем незавершённый план из БД. Если момент уже прошёл
// (сервер был выключен) — выполняем сброс сразу.
function init(ioInstance) {
    io = ioInstance || io;
    db.get('SELECT id, scheduled_at FROM rating_resets WHERE status = ? ORDER BY id DESC LIMIT 1', ['scheduled'], (err, row) => {
        if (err || !row) return;
        activeReset = { id: row.id, scheduledAt: Number(row.scheduled_at) };
        if (Date.now() >= activeReset.scheduledAt) {
            _execute();
        } else {
            _armTimer();
        }
    });
}

// Новый плановый сброс: предыдущий активный (если был) отменяется
function schedule(scheduledAt, createdBy, callback) {
    const now = Date.now();
    db.run('UPDATE rating_resets SET status = ? WHERE status = ?', ['cancelled', 'scheduled'], () => {
        db.run('INSERT INTO rating_resets (scheduled_at, status, created_by, created_at) VALUES (?, ?, ?, ?)',
            [Number(scheduledAt), 'scheduled', createdBy || null, now],
            function (err) {
                if (err) return callback && callback(err);
                activeReset = { id: this.lastID, scheduledAt: Number(scheduledAt) };
                _armTimer();
                _broadcast('ratingResetScheduled', { scheduledAt: Number(scheduledAt) });
                logger.info({ scheduledAt, by: createdBy }, 'Rating reset scheduled');
                callback && callback(null, { id: this.lastID, scheduledAt: Number(scheduledAt) });
            });
    });
}

function cancel(callback) {
    if (!activeReset) return callback && callback(null, false);
    db.run('UPDATE rating_resets SET status = ? WHERE id = ? AND status = ?',
        ['cancelled', activeReset.id, 'scheduled'], (err) => {
            if (err) return callback && callback(err);
            activeReset = null;
            _stopTimer();
            logger.info('Rating reset cancelled');
            _broadcast('ratingResetCancelled', {});
            callback && callback(null, true);
        });
}

function clearTimer() {
    _stopTimer();
}

module.exports = { init, schedule, cancel, getActive, clearTimer };
