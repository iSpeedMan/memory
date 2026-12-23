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

    test('checksum mismatch of an applied file fails the run (no silent ok)', async () => {
        const appliedPath = path.join(tmpDir, '001_test_ok.sql');
        const original = fs.readFileSync(appliedPath, 'utf8');
        try {
            fs.writeFileSync(appliedPath, original + '\n-- посторонняя правка применённого файла\n');
            await expect(migrator.runMigrations(db)).rejects.toThrow(/changed on disk/);
            const st = migrator.getStatus();
            expect(st.state).toBe('failed');
            expect(st.error).toMatch(/changed on disk/);
        } finally {
            fs.writeFileSync(appliedPath, original);
        }
        // Восстановление содержимого возвращает прогон в ok
        await migrator.runMigrations(db);
        expect(migrator.getStatus().state).toBe('ok');
    });

    test('legacy sha1 journal entry upgrades to sha256 (file unchanged)', async () => {
        // Аудит 7, P2: установки, мигрированные прошлой версией мигратора
        // (SHA-1), должны проходить прогон БЕЗ «changed on disk» — журнал
        // тихо апгрейдится на SHA-256, если файл на самом деле не менялся.
        const crypto = require('crypto');
        const content = fs.readFileSync(path.join(tmpDir, '001_test_ok.sql'), 'utf8');
        const sha1Hex = crypto.createHash('sha1').update(content, 'utf8').digest('hex');
        await run('UPDATE schema_migrations SET checksum = ? WHERE name = ?', [sha1Hex, '001_test_ok.sql']);
        await migrator.runMigrations(db);
        expect(migrator.getStatus().state).toBe('ok');
        expect(migrator.getStatus().appliedCount).toBe(0); // повторного применения нет
        const row = await get("SELECT checksum FROM schema_migrations WHERE name = '001_test_ok.sql'");
        expect(row.checksum).toBe(crypto.createHash('sha256').update(content, 'utf8').digest('hex'));
    });

    test('empty migrations directory fails the run', async () => {
        const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migr-empty-'));
        process.env.MIGRATIONS_DIR = emptyDir;
        try {
            let emptyDirMigrator = null;
            jest.isolateModules(() => { emptyDirMigrator = require('../../db/migrator'); });
            await expect(emptyDirMigrator.runMigrations(db)).rejects.toThrow(/empty/i);
            expect(emptyDirMigrator.getStatus().state).toBe('failed');
        } finally {
            fs.rmSync(emptyDir, { recursive: true, force: true });
            delete process.env.MIGRATIONS_DIR;
        }
    });

    test('missing migrations directory fails the run', async () => {
        process.env.MIGRATIONS_DIR = path.join(tmpDir, 'does_not_exist');
        try {
            let missingDirMigrator = null;
            jest.isolateModules(() => { missingDirMigrator = require('../../db/migrator'); });
            await expect(missingDirMigrator.runMigrations(db)).rejects.toThrow(/ENOENT|no such file or directory/i);
            expect(missingDirMigrator.getStatus().state).toBe('failed');
        } finally {
            delete process.env.MIGRATIONS_DIR;
        }
    });

    test('нечитаемый файл миграции (каталог с именем .sql) прерывает прогон', async () => {
        fs.mkdirSync(path.join(tmpDir, '003_baddir.sql'));
        // env задаём явно: соседние тесты могли его уже удалить, а проверка
        // «обязательный baseline» читает process.env в момент прогона
        process.env.MIGRATIONS_DIR = tmpDir;
        try {
            await expect(migrator.runMigrations(db)).rejects.toThrow(/EISDIR|illegal operation on a directory/i);
            expect(migrator.getStatus().state).toBe('failed');
        } finally {
            fs.rmdirSync(path.join(tmpDir, '003_baddir.sql'));
            delete process.env.MIGRATIONS_DIR;
        }
    });

    test('автобазис: пустой журнал + существующая схема → baseline помечен применённым', async () => {
        // Сохраняем настоящий журнал и восстанавливаем его в finally: тест
        // на время опустошает schema_migrations, чтобы сработал автобазис.
        const saved = await new Promise((resolve, reject) => {
            db.all('SELECT name, checksum, applied_at FROM schema_migrations', [],
                (err, rows) => err ? reject(err) : resolve(rows || []));
        });
        const wipe = () => new Promise((resolve, reject) =>
            db.run('DELETE FROM schema_migrations', [], err => err ? reject(err) : resolve()));
        const blDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migr-base-'));
        process.env.MIGRATIONS_DIR = blDir;
        let blMigrator = null;
        try {
            fs.writeFileSync(path.join(blDir, '001_baseline.sql'), '-- тестовый baseline\nSELECT 1;\n');
            fs.writeFileSync(path.join(blDir, '002_test_extra.sql'), 'CREATE TABLE IF NOT EXISTS migr_base_check (id INT PRIMARY KEY);\n');
            await wipe();
            jest.isolateModules(() => { blMigrator = require('../../db/migrator'); });
            await blMigrator.runMigrations(db);
            expect(blMigrator.getStatus().state).toBe('ok');
            const jour = await new Promise((resolve, reject) => {
                db.all('SELECT name FROM schema_migrations ORDER BY name', [],
                    (err, rows) => err ? reject(err) : resolve(rows || []));
            });
            const names = jour.map(r => r.name);
            expect(names).toContain('001_baseline.sql'); // зачислен автобазисом
            expect(names).toContain('002_test_extra.sql');
        } finally {
            fs.rmSync(blDir, { recursive: true, force: true });
            delete process.env.MIGRATIONS_DIR;
            await new Promise(resolve => db.run('DROP TABLE IF EXISTS migr_base_check', [], () => resolve()));
            await wipe();
            for (const r of saved) {
                await new Promise((resolve, reject) =>
                    db.run('INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)',
                        [r.name, r.checksum, r.applied_at], err => err ? reject(err) : resolve()));
            }
        }
    });
});

// schedule(): планирование прогона на настоящем каталоге миграций (env снят
// в finally соседних тестов). Повторный вызов возвращает тот же промис —
// двойной schedule при старте не порождает второй прогон.
describe('migrator.schedule', () => {
    test('прогон выполняется один раз и завершается статусом ok', async () => {
        let realMigrator = null;
        jest.isolateModules(() => { realMigrator = require('../../db/migrator'); });
        const first = realMigrator.schedule(db);
        const second = realMigrator.schedule(db);
        expect(second).toBe(first);
        await expect(first).resolves.toBeUndefined();
        expect(realMigrator.getStatus().state).toBe('ok');
    });
});
