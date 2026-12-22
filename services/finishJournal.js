'use strict';

// Durable-журнал финишей матчей (аудит 4, P1).
//
// Проблема: финиш матча фиксируется одной транзакцией addGameResult, но если
// БД недоступна дольше быстрых ретраев (300 мс + 1000 мс), результат матча
// исчезал полностью: игроки получали итоговый экран, комната удалялась,
// в БД не попадало ничего — ни истории, ни монет, ни Elo, ни outbox-события.
//
// Решение: payload финиша ДО первой попытки пишется в append-only файл на
// диске (строки JSON). Быстрые ретраи исчерпаны — журнал забирает финиш себе
// и продолжает попытки с нарастающим интервалом (1с → 5с → 15с → 60с, далее
// каждые 5 минут), пока БД не ответит. Игроки при этом уже видят итоговый
// экран (без дельт); когда запись доходит до БД, экран обновляется настоящими
// дельтами, а комната очищается. Рестарт процесса ничего не теряет: при старте
// recover() дочитывает файл и продолжает обработку.
//
// Exactly-once: краш между коммитом транзакции и снятием строки с журнала
// мог бы привести к ПОВТОРНОЙ записи матча после рестарта (двойные монеты,
// двойной Elo). Поэтому каждый финиш несёт finish_key (UUID), уникальность
// которого гарантирует миграция 006: повторная попытка находит существующую
// игру и возвращает её id без повторных начислений (см. gameHistory).
//
// Диск — best effort: сбой записи журнала не срывает финиш (попытки остаются
// в памяти процесса), но фиксируется в логах.

const fs = require('fs');
const path = require('path');
const conf = require('../conf');
const logger = require('../utils/logger');
const { addGameResult } = require('./gameHistory');
const { getIo } = require('../websocket/state/connections');
const outboxService = require('./outboxService');

// Каталог журнала: переопределяется окружением (тесты), в production —
// постоянный том (conf.storage.persistentDataDir), в dev — <корень>/data.
const journalDir = process.env.FINISH_JOURNAL_DIR ||
    (conf.isProduction ? conf.storage.persistentDataDir : path.join(__dirname, '..', 'data'));
const journalFile = path.join(journalDir, 'finish-journal.jsonl');

// Ретраи журнала: нарастающий интервал, затем каждые 5 минут неограниченно
// долго — БД может быть недоступна сколько угодно, потерять результат хуже.
// Переопределяется окружением для тестов (детерминированные короткие паузы).
const RETRY_DELAYS_PARSED = String(process.env.FINISH_JOURNAL_BACKOFF_MS || '1000,5000,15000,60000')
    .split(',').map(Number).filter(n => Number.isFinite(n) && n > 0);
const RETRY_DELAYS_MS = RETRY_DELAYS_PARSED.length ? RETRY_DELAYS_PARSED : [1000];

// finishKey -> entry { finishKey, addedAt, data, onDone: [], attempt, timer }
const pending = new Map();
let fileBroken = false; // сбой чтения/записи — не молчим, но и не спамим

function ensureDir() {
    try {
        fs.mkdirSync(journalDir, { recursive: true });
        fileBroken = false;
    } catch (err) {
        fileBroken = true;
        logger.error({ err, dir: journalDir }, 'finishJournal: journal dir unavailable');
    }
}

// Добавление строки: открытый дескриптор + fsync — запись обязана пережить
// внезапный краш процесса (иначе смысл журнала теряется).
function appendEntry(entry) {
    try {
        ensureDir();
        const fd = fs.openSync(journalFile, 'a');
        try {
            fs.writeSync(fd, JSON.stringify(entry) + '\n');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
    } catch (err) {
        fileBroken = true;
        logger.error({ err, finishKey: entry.finishKey }, 'finishJournal: append failed — journal degraded');
    }
}

// Атомарная перезапись остатка журнала: tmp + rename, fsync перед rename.
function rewriteFile(entries) {
    try {
        ensureDir();
        const tmp = journalFile + '.tmp';
        const fd = fs.openSync(tmp, 'w');
        try {
            for (const e of entries) fs.writeSync(fd, JSON.stringify(e) + '\n');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, journalFile);
    } catch (err) {
        fileBroken = true;
        logger.error({ err }, 'finishJournal: rewrite failed — journal degraded');
    }
}

// Отложенный успех без колбэков (запись после рестарта, комнат уже нет):
// начислить игрокам монеты на экран, запустить outbox-воркера — события
// квестов/достижений поехали в транзакции этого финиша. Сигнатура — как у
// пользовательских onDone: (err, res) — attempt() вызывает все колбэки
// единообразно через cb(null, res) (drill 22.12 поймал: одиночный аргумент
// получал null и ронял блок монет, kick() не выполнялся).
function defaultOnDone(err, res) {
    const io = getIo();
    if (!err && io && res && Array.isArray(res.coins)) {
        res.coins.forEach(c => io.to('user_' + c.userId).emit('coinsUpdate', {
            coins: c.balance, delta: c.delta, reason: c.reason
        }));
    }
    outboxService.kick();
}

function clearTimer(entry) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
}

function attempt(entry) {
    entry.timer = null;
    addGameResult(entry.data, (err, res) => {
        if (!err) {
            // Успех: строка уходит из памяти и с диска, колбэки финиша
            // (обновление экрана, очистка комнаты) отрабатывают
            clearTimer(entry);
            pending.delete(entry.finishKey);
            rewriteFile([...pending.values()].map(toFileEntry));
            const callbacks = (entry.onDone && entry.onDone.length) ? entry.onDone : [defaultOnDone];
            callbacks.forEach(cb => { try { cb(null, res); } catch (e) { logger.error({ err: e }, 'finishJournal: onDone failed'); } });
            return;
        }
        // Неудача: следующая попытка по нарастающему интервалу
        const delay = entry.attempt < RETRY_DELAYS_MS.length
            ? RETRY_DELAYS_MS[entry.attempt]
            : RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
        entry.attempt++;
        logger.warn({ err, finishKey: entry.finishKey, attempt: entry.attempt, nextInMs: delay }, 'finishJournal: record failed — will retry');
        entry.timer = setTimeout(() => attempt(entry), delay);
        if (entry.timer.unref) entry.timer.unref();
    });
}

// В файл пишется устойчивая часть (без колбэков — они живут только в памяти)
function toFileEntry(entry) {
    return { finishKey: entry.finishKey, addedAt: entry.addedAt, data: entry.data };
}

/**
 * Отложить финиш в журнал. data.finishKey обязателен — это exactly-once
 * ключ всей цепочки (миграция 006). onDone вызывается с (null, res) после
 * фактической записи в БД.
 */
function defer(data, onDone) {
    if (!data || !data.finishKey) {
        // Без ключа невозможна защита от двойной записи — отказываемся
        // «помогать» наполовину и фиксируем программную ошибку
        logger.error('finishJournal: defer without finishKey — rejected');
        if (typeof onDone === 'function') onDone(new Error('finishKey required'), null);
        return;
    }
    let entry = pending.get(data.finishKey);
    if (!entry) {
        entry = { finishKey: data.finishKey, addedAt: Date.now(), data, onDone: [], attempt: 0, timer: null };
        pending.set(data.finishKey, entry);
        appendEntry(toFileEntry(entry));
        setImmediate(() => attempt(entry));
    }
    if (typeof onDone === 'function') entry.onDone.push(onDone);
}

/**
 * Дочитать журнал при старте (websocket/index.js): строки, которых уже нет
 * в памяти (обычные после рестарта — все), продолжают обработку. Повторный
 * вызов безопасен: дубликаты по finishKey пропускаются.
 */
function recover() {
    let lines;
    try {
        lines = fs.readFileSync(journalFile, 'utf8');
        fileBroken = false;
    } catch (err) {
        if (err && err.code === 'ENOENT') return 0; // журнала нет — нечего читать
        fileBroken = true;
        logger.error({ err }, 'finishJournal: read failed — recovered entries are postponed until next restart');
        return 0;
    }
    let recovered = 0;
    for (const line of lines.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const entry = JSON.parse(trimmed);
            if (!entry || !entry.finishKey || !entry.data || pending.has(entry.finishKey)) continue;
            pending.set(entry.finishKey, {
                finishKey: entry.finishKey, addedAt: entry.addedAt || Date.now(),
                data: entry.data, onDone: [], attempt: 0, timer: null
            });
            setImmediate(() => attempt(pending.get(entry.finishKey)));
            recovered++;
        } catch (err) {
            // Битая строка (обрыв записи при краше): пропуск, целые строки живут дальше
            logger.warn({ err }, 'finishJournal: skipping corrupt journal line');
        }
    }
    if (recovered > 0) {
        logger.warn({ recovered }, 'finishJournal: recovered unfinished match finishes from disk');
        // Перезаписываем файл без битых строк, чтобы мусор не копился
        rewriteFile([...pending.values()].map(toFileEntry));
    }
    return recovered;
}

// Диагностика/тесты: сколько финишей ждут записи
function pendingCount() {
    return pending.size;
}

module.exports = { defer, recover, pendingCount, RETRY_DELAYS_MS };
