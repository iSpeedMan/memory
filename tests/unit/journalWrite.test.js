'use strict';

// Аудит 8 (аудитора), P2: усиление durable-журнала. writeSync возвращает число
// записанных байт — частичная запись (ENOSPC, квота) без проверки оставила бы
// в журнале усечённую строку. writeFull пишет циклом до конца буфера; сбой
// записи переводит журнал в degraded (виден в /ready), а не молчит.

const os = require('os');
const fs = require('fs');
const path = require('path');

// Журнал этого теста — во временном каталоге (env читается при require)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-write-'));
process.env.FINISH_JOURNAL_DIR = tmpDir;

const journal = require('../../services/finishJournal');

afterEach(() => {
    jest.restoreAllMocks();
    journal._forceStateForTest({ fileBroken: false, recoverFailed: false });
});

describe('writeFull — полный цикл записи', () => {
    test('дозаписывает буфер при частичной записи writeSync', () => {
        const calls = [];
        jest.spyOn(fs, 'writeSync').mockImplementation((fd, buf, off, len) => {
            const n = Math.min(3, len);
            calls.push({ off, len: n });
            return n;
        });
        expect(() => journal.writeFull(42, 'hello-journal-line\n')).not.toThrow();
        // 19 байт по 3 за вызов — 7 вызовов, смещение доходит до конца буфера
        expect(calls.length).toBe(7);
        expect(calls[calls.length - 1].off + calls[calls.length - 1].len).toBe(19);
    });

    test('writeSync, вернувший 0, роняет запись (защита от зависания цикла)', () => {
        jest.spyOn(fs, 'writeSync').mockReturnValue(0);
        expect(() => journal.writeFull(42, 'data')).toThrow(/short write/);
    });
});

describe('appendEntry — деградация видима, а не тиха', () => {
    test('сбой записи возвращает false и поднимает fileBroken (в /ready 503)', () => {
        jest.spyOn(fs, 'writeSync').mockReturnValue(0);
        expect(journal.appendEntry({ finishKey: 'k1', addedAt: 1, data: {} })).toBe(false);
        expect(journal.status().degraded).toBe(true);
        expect(journal.status().fileBroken).toBe(true);
    });

    test('успешная запись возвращает true и снимает деградацию', () => {
        expect(journal.appendEntry({ finishKey: 'k2', addedAt: 2, data: { ok: true } })).toBe(true);
        expect(journal.status().fileBroken).toBe(false);
        // Строка действительно лежит на диске целиком
        const content = fs.readFileSync(path.join(tmpDir, 'finish-journal.jsonl'), 'utf8');
        const lines = content.trim().split('\n').filter(Boolean);
        expect(JSON.parse(lines[lines.length - 1]).finishKey).toBe('k2');
    });
});

afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.FINISH_JOURNAL_DIR;
});
