'use strict';

// Durable-журнал финишей матчей (аудит 4, P1).
//
// Проблема: финиш матча фиксируется одной транзакцией addGameResult, но если
// БД недоступна дольше быстрых ретраев (300 мс + 1000 мс), результат матча
// исчезал полностью: игроки получали итоговый экран, комната удалялась,
// в БД не попадало ничего — ни истории, ни монет, ни Elo, ни outbox-события.
//
// Решение: payload финиша ДО ПЕРВОЙ попытки пишется в append-only файл на
// диске (строки JSON, fsync) — журнал является единственным драйвером записи
// (аудит 5, P1): попытка №1 стартует сразу, ретраи с нарастающим интервалом
// (1с → 5с → 15с → 60с, далее каждые 5 минут), пока БД не ответит. После
// второй неудачной попытки колбэки финиша получают (err, null) — итоговый
// экран без дельт; когда запись доходит до БД, экран обновляется настоящими
// дельтами, а комната очищается. Рестарт процесса ничего не теряет: при старте
// recover() дочитывает файл и продолжает обработку.
//
// Exactly-once: краш между коммитом транзакции и снятием строки с журнала
// мог бы привести к ПОВТОРНОЙ записи матча после рестарта (двойные монеты,
// двойной Elo). Поэтому каждый финиш несёт finish_key (UUID), уникальность
// которого гарантирует миграция 006: повторная попытка находит существующую
// игру и возвращает её id без повторных начислений (см. gameHistory).
//
// Диск — критичный элемент (аудит 5, P1): сбой записи журнала не срывает
// обработку (попытки остаются в памяти процесса), но переводит журнал в
// состояние degraded (status()), которое /ready показывает как 503 —
// гарантия сохранности при рестарте в этот момент ослаблена.

const fs = require('fs');
const path = require('path');
const conf = require('../conf');
const logger = require('../utils/logger');
const { addGameResult } = require('./gameHistory');
const { getIo } = require('../websocket/state/connections');
const outboxService = require('./outboxService');

// Каталог журнала: в production — ТОЛЬКО постоянный том (аудит 5): переменная
// FINISH_JOURNAL_DIR не должна молча уводить журнал с персистентного тома на
// случайный путь. Вне production переменная работает (тесты, dev).
const journalDir = (() => {
    const envDir = process.env.FINISH_JOURNAL_DIR;
    if (conf.isProduction && envDir) {
        logger.warn('FINISH_JOURNAL_DIR is ignored in production — the persistent volume is used');
        return conf.storage.persistentDataDir;
    }
    return envDir ||
        (conf.isProduction ? conf.storage.persistentDataDir : path.join(__dirname, '..', 'data'));
})();
const journalFile = path.join(journalDir, 'finish-journal.jsonl');

// Ретраи журнала: нарастающий интервал, затем каждые 5 минут неограниченно
// долго — БД может быть недоступна сколько угодно, потерять результат хуже.
// Переопределяется окружением для тестов (детерминированные короткие паузы).
const RETRY_DELAYS_PARSED = String(process.env.FINISH_JOURNAL_BACKOFF_MS || '1000,5000,15000,60000')
    .split(',').map(Number).filter(n => Number.isFinite(n) && n > 0);
const RETRY_DELAYS_MS = RETRY_DELAYS_PARSED.length ? RETRY_DELAYS_PARSED : [1000];

// После какой по счёту неудачной попытки зарегистрированные колбэки получают
// cb(err, null) (аудит 5, P1: журнал — единственный драйвер записи, поэтому
// контракт старого recordFinish «сначала сбой на экран, потом успех» живёт
// здесь; ретраи при этом НЕ прекращаются — успех доставит cb(null, res)).
const FAILURE_NOTIFY_ATTEMPT = 2;

// finishKey -> entry { finishKey, addedAt, data, onDone: [], attempt, timer, failureNotified }
const pending = new Map();
let fileBroken = false;    // сбой записи/перезаписи — деградация, не тишина
let recoverFailed = false; // ошибка ЧТЕНИЯ журнала при старте — Ready блокируется

// Аудит 5, P2: состояние durable-журнала для /ready. recoverFailed — журнал
// не удалось прочитать при старте (состояние незаписанных финишей неизвестно);
// fileBroken — сбой записи/перезаписи при работе (диск полон, права). Оба
// варианта означают: гарантия сохранности результатов ослаблена — мониторинг
// обязан видеть это по 503, а не узнавать из разбора логов.
function status() {
    return { degraded: fileBroken || recoverFailed, fileBroken, recoverFailed };
}
// Тест-хук (аналог redis._available): интеграционные тесты /ready переключают
// состояние напрямую, не трогая живой диск.
function _forceStateForTest(patch) {
    if (patch && patch.fileBroken !== undefined) fileBroken = patch.fileBroken;
    if (patch && patch.recoverFailed !== undefined) recoverFailed = patch.recoverFailed;
}

function ensureDir() {
    try {
        fs.mkdirSync(journalDir, { recursive: true });
        fileBroken = false;
    } catch (err) {
        fileBroken = true;
        logger.error({ err, dir: journalDir }, 'finishJournal: journal dir unavailable');
    }
}

// Аудит 8, P2: fs.writeSync возвращает число ЗАПИСАННЫХ байт — частичная
// запись (ENOSPC, квота, сбой диска) без проверки оставила бы в журнале
// УСЕЧЁННУЮ строку, которая при recover() молча пропадала бы как «битая».
// Пишем циклом до конца буфера; нулевой/невалидный ответ — ошибка (иначе
// цикл завис). Журнал обязан гарантировать целую строку или явный сбой.
function writeFull(fd, string) {
    const buf = Buffer.from(string, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset);
        if (!Number.isFinite(written) || written <= 0) {
            throw new Error(`finishJournal: short write — ${offset}/${buf.length} bytes, writeSync returned ${written}`);
        }
        offset += written;
    }
}

// Добавление строки: открытый дескриптор + fsync — запись обязана пережить
// внезапный краш процесса (иначе смысл журнала теряется). Возвращает true/false:
// сбой записи — не «тихая» деградация, а видимое состояние (status()/ready).
function appendEntry(entry) {
    try {
        ensureDir();
        const fd = fs.openSync(journalFile, 'a');
        try {
            writeFull(fd, JSON.stringify(entry) + '\n');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        return true;
    } catch (err) {
        fileBroken = true;
        logger.error({ err, finishKey: entry.finishKey }, 'finishJournal: append failed — journal degraded');
        return false;
    }
}

// Атомарная перезапись остатка журнала: tmp + rename, fsync перед rename.
function rewriteFile(entries) {
    try {
        ensureDir();
        const tmp = journalFile + '.tmp';
        const fd = fs.openSync(tmp, 'w');
        try {
            for (const e of entries) writeFull(fd, JSON.stringify(e) + '\n');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, journalFile);
        // Аудит 8, P2: rename атомарен внутри ФС, но сама запись каталога о
        // новом имени файла должна дойти до диска — иначе после пропажи
        // питания журнал может остаться старым (уже обработанные строки
        // вернутся; это безопасно благодаря finish_key, но лишняя работа).
        // Не всякая ФС поддерживает fsync каталога — это не деградация.
        try {
            const dirFd = fs.openSync(journalDir, 'r');
            try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
        } catch (dirErr) {
            logger.warn({ err: dirErr }, 'finishJournal: directory fsync unsupported — metadata durability best-effort');
        }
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
        // Аудит 5, P1: после второй неудачной попытки зарегистрированные
        // колбэки получают (err, null) — итоговый экран без дельт, как раньше
        // давал recordFinish после исчерпания быстрых попыток. Ретраи НЕ
        // прекращаются: последующий успех доставит тем же колбэкам cb(null, res).
        // Восстановленные из файла записи (без колбэков) уведомлять некому.
        if (entry.attempt >= FAILURE_NOTIFY_ATTEMPT && !entry.failureNotified && entry.onDone.length) {
            entry.failureNotified = true;
            entry.onDone.forEach(cb => { try { cb(err, null); } catch (e) { logger.error({ err: e }, 'finishJournal: onDone failed'); } });
        }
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
 * ключ всей цепочки (миграция 006). Журнал — единственный драйвер записи
 * (аудит 5, P1): payload пишется на диск (fsync) ДО первой попытки БД,
 * попытки и ретраи ведёт сам журнал.
 *
 * Контракт onDone (как у старого recordFinish):
 *   cb(err, null) — после второй неудачной попытки, ОДИН раз (итоговый
 *                   экран без дельт); ретраи продолжаются;
 *   cb(null, res) — после фактической записи в БД.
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
        // Аудит 5, P2: не удалось прочитать журнал при старте — состояние
        // незаписанных финишей НЕИЗВЕСТНО. Молча стартовать нельзя:
        // recoverFailed блокирует /ready до устранения причины и рестарта.
        fileBroken = true;
        recoverFailed = true;
        logger.error({ err }, 'finishJournal: read failed — readiness withheld until restart after fix');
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

module.exports = { defer, recover, pendingCount, RETRY_DELAYS_MS, status, writeFull, appendEntry, _forceStateForTest };
