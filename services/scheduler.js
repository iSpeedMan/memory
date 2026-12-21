// Мини-шедулер фоновых задач: единое место, где живут все периодические
// задачи приложения (проверка планового сброса рейтинга, авто-бэкапы).
// Один master-тик каждые 5 секунд; задача срабатывает, когда подходит её
// срок (intervalMs с прошлого запуска; первый запуск — через delayMs).
// Функция задачи может вернуть число — оно задаст задержку следующего
// запуска (бэкапы так делают повторную попытку через час после ошибки).
'use strict';

const logger = require('../utils/logger');

const TICK_MS = Math.max(100, Number(process.env.SCHEDULER_TICK_MS) || 5000);

const jobs = new Map(); // name -> job
let masterTimer = null;

function ensureMaster() {
    if (masterTimer) return;
    masterTimer = setInterval(tick, TICK_MS);
    if (masterTimer.unref) masterTimer.unref();
}

function tick() {
    const now = Date.now();
    for (const job of jobs.values()) {
        if (job.running || now < job.nextRunAt) continue;
        job.running = true;
        job.runs += 1;
        Promise.resolve()
            .then(() => job.fn())
            .then((result) => {
                // Число в результате — разовая задержка следующего запуска
                const override = typeof result === 'number' && isFinite(result) ? result : null;
                job.nextRunAt = now + (override || job.intervalMs);
            })
            .catch((err) => {
                job.lastError = (err && err.message) || String(err);
                logger.warn({ err, job: job.name }, 'Background job failed');
                job.nextRunAt = now + job.intervalMs;
            })
            .finally(() => { job.running = false; });
    }
}

// Регистрация/замена задачи по имени (повторная регистрация с тем же
// именем заменяет прежнюю — например, перепланировка сброса рейтинга).
function add(name, intervalMs, fn, { delayMs = 0 } = {}) {
    stopJob(name);
    const job = {
        name,
        intervalMs,
        fn,
        nextRunAt: Date.now() + (delayMs || intervalMs),
        running: false,
        runs: 0,
        lastError: null
    };
    jobs.set(name, job);
    ensureMaster();
    logger.info({ job: name, everyMs: intervalMs, firstRunInMs: job.nextRunAt - Date.now() }, 'Background job scheduled');
    return job;
}

function stopJob(name) {
    jobs.delete(name);
    if (!jobs.size && masterTimer) {
        clearInterval(masterTimer);
        masterTimer = null;
    }
}

// Полная остановка (graceful shutdown сервера)
function stopAll() {
    if (masterTimer) {
        clearInterval(masterTimer);
        masterTimer = null;
    }
    jobs.clear();
}

// Список активных задач — для диагностики (логи/админ-статистика)
function list() {
    return [...jobs.values()].map(j => ({
        name: j.name, everyMs: j.intervalMs, nextRunAt: j.nextRunAt,
        runs: j.runs, lastError: j.lastError
    }));
}

module.exports = { add, stopJob, stopAll, list };
