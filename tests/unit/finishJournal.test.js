'use strict';

// Durable-журнал финишей (аудит 4, P1): payload на диске до первой попытки,
// ретраи с нарастающим интервалом, дочитывание после рестарта (recover),
// атомарная перезарисовка файла. gameHistory замокан — управляем успехом/
// сбоем записи; каталог журнала — временный (env до require модуля).

const os = require('os');
const fs = require('fs');
const path = require('path');

process.env.FINISH_JOURNAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fjournal-test-'));
process.env.FINISH_JOURNAL_BACKOFF_MS = '20,40';

jest.mock('../../services/gameHistory', () => ({ addGameResult: jest.fn() }));
jest.mock('../../services/outboxService', () => ({ kick: jest.fn() }));

const { addGameResult } = require('../../services/gameHistory');
const finishJournal = require('../../services/finishJournal');

const journalFile = path.join(process.env.FINISH_JOURNAL_DIR, 'finish-journal.jsonl');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const readLines = () => {
    try {
        return fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean);
    } catch (_) { return []; }
};

const PAYLOAD = () => ({
    finishKey: 'fk-' + Math.random().toString(36).slice(2),
    player1Id: 1, player2Id: 2, player1Score: 5, player2Score: 2,
    category: 'cats', isBotGame: false
});

// Чистим состояние модуля между тестами: все ожидающие записи доводим до успеха
afterEach(async () => {
    for (let i = 0; i < 50 && finishJournal.pendingCount() > 0; i++) {
        for (const call of addGameResult.mock.calls) {
            // колбэк каждой попытки; повторные вызовы безвредны (onDone идемпотентен по факту)
            try { call[1](null, { gameId: 1, coins: [] }); } catch (_) {}
        }
        await sleep(30);
    }
    addGameResult.mockClear();
    // rm recursive: тесты деградации могут оставить на месте журнала каталог
    try { fs.rmSync(journalFile, { recursive: true, force: true }); } catch (_) {}
});

afterAll(() => {
    try { fs.rmSync(process.env.FINISH_JOURNAL_DIR, { recursive: true, force: true }); } catch (_) {}
});

describe('finishJournal: запись и дочитывание', () => {
    // Регрессия drill 22.12: attempt() зовёт все onDone через cb(null, res),
    // а defaultOnDone объявлялся как function(res) — получал null и ронял
    // блок монет (kick() не выполнялся). Проверяем recovery-путь целиком.
    test('recover(): defaultOnDone шлёт coinsUpdate игрокам и kick() outbox', async () => {
        const { setIo } = require('../../websocket/state/connections');
        const outboxService = require('../../services/outboxService');
        const emitted = [];
        setIo({ to: room => ({ emit: (ev, payload) => emitted.push([room, ev, payload]) }) });

        const payload = PAYLOAD();
        fs.writeFileSync(journalFile,
            JSON.stringify({ finishKey: payload.finishKey, addedAt: Date.now(), data: payload }) + '\n');

        finishJournal.recover();
        expect(finishJournal.pendingCount()).toBe(1);

        // Запись «доходит до БД»: res с монетами — как из реального addGameResult
        addGameResult.mockImplementation((data, cb) => cb(null, {
            gameId: 11,
            coins: [{ userId: 5, balance: 42, delta: 30, reason: 'win' }]
        }));
        await sleep(30);

        expect(emitted).toContainEqual(['user_5', 'coinsUpdate', { coins: 42, delta: 30, reason: 'win' }]);
        expect(outboxService.kick).toHaveBeenCalled();
        // Журнал опустошён после успешной записи
        expect(readLines()).toHaveLength(0);
        setIo(null);
    });

    test('defer пишет payload на диск ДО первой попытки', () => {
        addGameResult.mockImplementation(() => {}); // колбэк не зовём — попытка «висит»
        const payload = PAYLOAD();
        finishJournal.defer(payload, () => {});

        expect(finishJournal.pendingCount()).toBe(1);
        const lines = readLines();
        expect(lines).toHaveLength(1);
        const entry = JSON.parse(lines[0]);
        expect(entry.finishKey).toBe(payload.finishKey);
        expect(entry.data.player1Score).toBe(5);
        // Колбэки не утекают в файл (они живут только в памяти процесса)
        expect(entry.onDone).toBeUndefined();
    });

    test('успешная запись убирает строку с диска и вызывает onDone', async () => {
        addGameResult.mockImplementation((data, cb) => cb(null, { gameId: 7, coins: [] }));
        const onDone = jest.fn();
        finishJournal.defer(PAYLOAD(), onDone);

        await sleep(50);
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(onDone.mock.calls[0][0]).toBeNull();
        expect(onDone.mock.calls[0][1].gameId).toBe(7);
        expect(finishJournal.pendingCount()).toBe(0);
        expect(readLines()).toEqual([]);
    });

    test('сбой → cb(err, null) после второй попытки → ретраи → успех cb(null, res)', async () => {
        let attempts = 0;
        addGameResult.mockImplementation((data, cb) => {
            attempts++;
            if (attempts < 3) return cb(new Error('db down'));
            cb(null, { gameId: 9, coins: [] });
        });
        const onDone = jest.fn();
        finishJournal.defer(PAYLOAD(), onDone);

        await sleep(150); // паузы 20 мс + 40 мс, запас на джиттер таймеров
        expect(attempts).toBe(3);
        expect(finishJournal.pendingCount()).toBe(0);
        // Аудит 5, P1: контракт старого recordFinish живёт в журнале —
        // сначала сбой (итоговый экран без дельт), затем фактическая запись
        expect(onDone).toHaveBeenCalledTimes(2);
        expect(onDone.mock.calls[0][0]).toBeInstanceOf(Error);
        expect(onDone.mock.calls[0][1]).toBeNull();
        expect(onDone.mock.calls[1][0]).toBeNull();
        expect(onDone.mock.calls[1][1].gameId).toBe(9);
    });

    test('defer без finishKey отклоняется — без ключа нет exactly-once', () => {
        const onDone = jest.fn();
        finishJournal.defer({ player1Id: 1 }, onDone);
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(onDone.mock.calls[0][0]).toBeInstanceOf(Error);
        expect(finishJournal.pendingCount()).toBe(0);
    });
});

describe('finishJournal: recover после рестарта процесса', () => {
    test('дочитывает строки с диска (битая строка пропускается) и доводит до БД', async () => {
        // Имитируем рестарт: чистый реестр модулей — новый инстанс сервиса
        jest.resetModules();
        const fj2 = require('../../services/finishJournal');
        const gh2 = require('../../services/gameHistory');

        const a = PAYLOAD(), b = PAYLOAD();
        fs.writeFileSync(journalFile,
            JSON.stringify({ finishKey: a.finishKey, addedAt: 1, data: a }) + '\n' +
            '{broken line\n' +
            JSON.stringify({ finishKey: b.finishKey, addedAt: 2, data: b }) + '\n');

        // b сбоит один раз: после рестарта журнал продолжает ретраи
        gh2.addGameResult.mockImplementation((data, cb) => {
            const tries = gh2.addGameResult.mock.calls.filter(c => c[0].finishKey === data.finishKey).length;
            if (data.finishKey === b.finishKey && tries < 2) return cb(new Error('db down'));
            cb(null, { gameId: 1, coins: [] });
        });

        const recovered = fj2.recover();
        expect(recovered).toBe(2); // битая строка пропущена, не уронила чтение

        await sleep(200);
        // a — одна попытка, b — две (сбой + ретрай)
        const byA = gh2.addGameResult.mock.calls.filter(c => c[0].finishKey === a.finishKey);
        const byB = gh2.addGameResult.mock.calls.filter(c => c[0].finishKey === b.finishKey);
        expect(byA).toHaveLength(1);
        expect(byB).toHaveLength(2);
        expect(fj2.pendingCount()).toBe(0);
        // Успешные записи опустошают файл (перезарисовка без битых строк)
        expect(readLines()).toEqual([]);
    });
});

describe('finishJournal: деградация durable-гарантий (аудит 5, P1/P2)', () => {
    test('сбой записи журнала: статус degraded, обработка в памяти продолжается', async () => {
        fs.rmSync(journalFile, { force: true, recursive: true });
        fs.mkdirSync(journalFile); // «файл»-журнал стал каталогом: openSync('a') → EISDIR
        addGameResult.mockImplementation((data, cb) => cb(null, { gameId: 3, coins: [] }));
        const onDone = jest.fn();

        finishJournal.defer(PAYLOAD(), onDone);

        await sleep(50);
        const st = finishJournal.status();
        expect(st.fileBroken).toBe(true);
        expect(st.degraded).toBe(true); // /ready обязан показать 503
        // Результат не теряем: попытка в памяти довела его до БД
        expect(onDone).toHaveBeenCalledWith(null, expect.objectContaining({ gameId: 3 }));
        fs.rmSync(journalFile, { force: true, recursive: true });
    });

    test('ошибка чтения журнала при recover — recoverFailed (Ready блокируется до рестарта)', () => {
        fs.rmSync(journalFile, { force: true, recursive: true });
        fs.mkdirSync(journalFile); // каталог вместо файла → EISDIR при чтении

        expect(finishJournal.recover()).toBe(0);

        const st = finishJournal.status();
        expect(st.recoverFailed).toBe(true);
        expect(st.degraded).toBe(true);
        fs.rmSync(journalFile, { force: true, recursive: true });
    });

    // Аудит 6, P2: двойной отказ — диск не принимает запись И БД недоступна.
    // Журнал честно сообщает о деградации, попытки в БД продолжаются, но
    // payload живёт только в памяти: краш процесса до восстановления БД
    // потеряет результат. Это документированная граница гарантии — её
    // отслеживает /ready (503), а создание новых матчей блокируется
    // (см. roomManager.matchCreationBlockedReason).
    test('двойной отказ (диск+БД): payload только в памяти, degraded, колбэк получает ошибку', async () => {
        // Предыдущий тест оставил recoverFailed=true — начинаем с чистого
        // состояния, чтобы деградация в этом тесте была именно от сбоя записи
        finishJournal._forceStateForTest({ fileBroken: false, recoverFailed: false });
        fs.rmSync(journalFile, { force: true, recursive: true });
        fs.mkdirSync(journalFile); // каталог вместо файла → EISDIR при записи
        addGameResult.mockImplementation((data, cb) => cb(new Error('db down'))); // БД тоже недоступна
        const onDone = jest.fn();

        finishJournal.defer(PAYLOAD(), onDone);
        await sleep(150); // паузы 20 мс + 40 мс — две попытки, колбэк с ошибкой

        const st = finishJournal.status();
        expect(st.degraded).toBe(true);
        // На диске ничего нет: после краша процесса результат восстановить
        // нечем — границу гарантии показывает /ready и гейт новых матчей
        expect(readLines()).toHaveLength(0);
        expect(finishJournal.pendingCount()).toBe(1); // жив только в памяти
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(onDone.mock.calls[0][0]).toBeInstanceOf(Error);
        expect(onDone.mock.calls[0][1]).toBeNull();

        fs.rmSync(journalFile, { force: true, recursive: true });
    });
});
