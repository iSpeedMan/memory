'use strict';

// Гейт миграций (этап 1.2 стабилизации): сломанная миграция прерывает прогон
// и переводит getStatus() в failed; идемпотентная замена файла восстанавливает
// прогон. Тест идёт во временно каталоге миграций (MIGRATIONS_DIR) на общих
// таблицах memorydb_test — прав db_user на создание отдельных баз нет.
// Реальный журнал schema_migrations после теста очищается от тестовых записей.

const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../../db');

// Каталог миграций только для этого файла. Важно выставить ДО require
// мигратора в изолированном реестре (jest.isolateModules ниже): реестр этого
// тестового файла уже держит мигратор с настоящим каталогом (его требует db).
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migr-gate-'));
process.env.MIGRATIONS_DIR = tmpDir;

fs.writeFileSync(path.join(tmpDir, '001_test_ok.sql'), [
    '-- Тестовая миграция: создание таблицы и стартовой строки',
    'CREATE TABLE IF NOT EXISTS migr_test (id INT PRIMARY KEY);',
    'INSERT INTO migr_test (id) VALUES (7);',
    ''
].join('\n'));

// Сломанная версия: частичное применение — первый стейтмент проходит,
// второй падает на дубликате PRIMARY KEY.
const BROKEN = [
    '-- Сломанная миграция: первый стейтмент применяется, второй падает',
    'INSERT INTO migr_test (id) VALUES (1);',
    'INSERT INTO migr_test (id) VALUES (1);',
    ''
].join('\n');

// Идемпотентная замена: повтор на уже вставленной строке безопасен.
const FIXED = [
    '-- Исправленная идемпотентная версия той же миграции',
    'INSERT IGNORE INTO migr_test (id) VALUES (1);',
    ''
].join('\n');

let migrator = null;

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) { err ? reject(err) : resolve(this); });
    });
}

function all(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

function get(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}

beforeAll(async () => {
    // Чистим возможные остатки прерванного прошлого прогона
    await run('DROP TABLE IF EXISTS migr_test');
    await run("DELETE FROM schema_migrations WHERE name LIKE '%_test_%.sql'");

    jest.isolateModules(() => {
        migrator = require('../../db/migrator');
    });
});

afterAll(async () => {
    await run('DROP TABLE IF EXISTS migr_test').catch(() => {});
    await run("DELETE FROM schema_migrations WHERE name LIKE '%_test_%.sql'").catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
    // Возвращаем окружение: следующие тестовые файлы должны видеть настоящий
    // каталог миграций (env процесса общий для всех файлов воркера).
    delete process.env.MIGRATIONS_DIR;
}, 15000);

describe('migration gate status', () => {
    test('fresh migrator instance reports idle', () => {
        expect(migrator.getStatus().state).toBe('idle');
    });

    test('applies pending files and reports ok', async () => {
        await migrator.runMigrations(db);
        const st = migrator.getStatus();
        expect(st.state).toBe('ok');
        expect(st.appliedCount).toBe(1);
        expect(st.error).toBeNull();
        const rows = await all('SELECT id FROM migr_test');
        expect(rows.map(r => Number(r.id))).toEqual([7]);
    });

    test('journal prevents re-application', async () => {
        await migrator.runMigrations(db);
        const st = migrator.getStatus();
        expect(st.state).toBe('ok');
        expect(st.appliedCount).toBe(0);
    });

    test('broken migration stops the run and marks status failed', async () => {
        fs.writeFileSync(path.join(tmpDir, '002_test_broken.sql'), BROKEN);
        await expect(migrator.runMigrations(db)).rejects.toThrow();
        const st = migrator.getStatus();
        expect(st.state).toBe('failed');
        expect(st.error).toBeTruthy();
        // Частичный эффект первого стейтмента есть, но журнал миграцию не отметил
        const rows = await all('SELECT id FROM migr_test ORDER BY id');
        expect(rows.map(r => Number(r.id))).toEqual([1, 7]);
        const journaled = await get(
            "SELECT name FROM schema_migrations WHERE name = '002_test_broken.sql'"
        );
        expect(journaled).toBeNull();
    });

    test('idempotent replacement recovers the run', async () => {
        fs.writeFileSync(path.join(tmpDir, '002_test_broken.sql'), FIXED);
        await migrator.runMigrations(db);
        const st = migrator.getStatus();
        expect(st.state).toBe('ok');
        expect(st.appliedCount).toBe(1);
        const rows = await all('SELECT id FROM migr_test ORDER BY id');
        expect(rows.map(r => Number(r.id))).toEqual([1, 7]);
    });
});
