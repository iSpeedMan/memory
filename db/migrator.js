// Версионированные миграции схемы БД.
// Файлы migrations/NNN_имя.sql применяются при старте строго по порядку
// номеров; факт применения и контрольная сумма журналируются в таблице
// schema_migrations — повторный запуск сервера ничего не применяет заново.
// Политика отказоустойчивости: ошибка миграции прерывает прогон (следующие
// файлы не применяются), состояние видно через getStatus(). Гейт старта в
// server.js при провале миграций завершает процесс: сервер не обслуживает
// трафик со схемой, не дошедшей до актуальной версии. Повтор применённой
// частично миграции безопасен ТОЛЬКО если каждый её стейтмент идемпотентен
// (IF NOT EXISTS / guard) — это обязательное правило для новых миграций.
// Строгость прогона: недоступный или пустой каталог миграций, отсутствие
// обязательного 001_baseline.sql и правка уже применённого файла — это провал
// прогона (failed), а не молчаливое «миграций нет, схема актуальна».
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../utils/logger');

// Каталог миграций можно переопределить окружением — используется тестами
// для проверки гейта на изолированном наборе файлов.
const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR
    ? path.resolve(process.env.MIGRATIONS_DIR)
    : path.join(__dirname, '..', 'migrations');
const BASELINE_FILE = '001_baseline.sql';

// Состояние последнего прогона — источник истины для гейта старта и /ready.
// idle: schedule ещё не вызывался; running: идёт прогон;
// ok: все доступные миграции применены; failed: прогон прерван ошибкой.
const status = {
    state: 'idle',
    error: null,
    appliedCount: 0,   // сколько файлов применено в последнем прогоне
    finishedAt: null
};

function getStatus() {
    return {
        state: status.state,
        error: status.error ? String(status.error.message || status.error) : null,
        appliedCount: status.appliedCount,
        finishedAt: status.finishedAt
    };
}

function markFailed(err) {
    status.state = 'failed';
    status.error = err;
    status.finishedAt = Date.now();
}

// Единственный активный прогон на процесс: db.js планирует миграции при
// require, globalSetup/тесты могут дождаться его через schedule(db).
let pendingRun = null;

function query(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, (err) => err ? reject(err) : resolve());
    });
}

function queryRow(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
    });
}

function checksum(text) {
    // Аудит 7, P2: SHA-256 вместо SHA-1 — контроль целостности истории
    // схемы на современном хеше. SHA-1 не «взламывается» для этой задачи,
    // но для нового кода коллизионная стойкость SHA-1 уже не принимается.
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Совместимость с журналами прошлой версии мигратора: применённая миграция
// с записанным SHA-1 считается валидной (файл не менялся), и запись журнала
// тихо апгрейдится на SHA-256 — см. проверку в runMigrations.
function legacySha1(text) {
    return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

function listFiles() {
    // Ошибка чтения каталога — неисправимая конфигурация, а не «миграций нет»:
    // молчаливый пустой список означал бы 'ok' на установке без каталога.
    return fs.readdirSync(MIGRATIONS_DIR)
        .filter(f => /^\d{3}_[A-Za-z0-9_]+\.sql$/.test(f))
        .sort();
}

// Нарезка файла на операторы: строки-комментарии «--» выбрасываем, делим по «;».
// Миграции пишутся простыми операторами, без «;» внутри строковых литералов.
function splitStatements(sql) {
    const withoutComments = sql.split(/\r?\n/).filter(line => !/^\s*--/.test(line)).join('\n');
    return withoutComments.split(';').map(s => s.trim()).filter(Boolean);
}

async function runMigrations(db) {
    status.state = 'running';
    status.error = null;
    status.appliedCount = 0;
    status.finishedAt = null;
    try {
        const files = listFiles();
        // Пустой каталог — ошибка конфигурации, а не «миграций нет»: молчаливый
        // пропуск означал бы 'ok' на установке, где миграции потерялись.
        if (files.length === 0) {
            throw new Error(`Migrations directory is empty: ${MIGRATIONS_DIR}`);
        }
        // Базовая миграция обязана присутствовать в настоящем каталоге проекта:
        // её отсутствие означает сломанную установку. Для тестовых каталогов
        // (MIGRATIONS_DIR) требование не применяется — там изолированные
        // наборы файлов без baseline.
        if (!process.env.MIGRATIONS_DIR && !files.includes(BASELINE_FILE)) {
            throw new Error(`Required migration missing: ${BASELINE_FILE}`);
        }
        // Одиночный блок вместо прежнего if (files.length): после проверок выше
        // каталог гарантированно непустой.
        {
            // Журнал применённых миграций. checksum VARCHAR(64): SHA-256 hex
            // (64 символа); старые установки получат ALTER ниже (VARCHAR(40)
            // вмещал только SHA-1).
            await query(db, `CREATE TABLE IF NOT EXISTS schema_migrations (
                name VARCHAR(128) PRIMARY KEY,
                checksum VARCHAR(64) NOT NULL,
                applied_at BIGINT NOT NULL
            )`);
            // Идемпотентное расширение колонки на существующих установках:
            // узкая колонка не вместит новый хеш, и INSERT после апгрейда
            // упал бы на усечении/ошибке длины.
            const colInfo = await queryRow(db,
                "SELECT CHARACTER_MAXIMUM_LENGTH AS len FROM INFORMATION_SCHEMA.COLUMNS " +
                "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'schema_migrations' AND COLUMN_NAME = 'checksum'");
            if (colInfo && Number(colInfo.len) < 64) {
                await query(db, 'ALTER TABLE schema_migrations MODIFY checksum VARCHAR(64) NOT NULL');
                logger.info('Migrations: schema_migrations.checksum widened to VARCHAR(64) (sha256)');
            }
            const rows = await new Promise((resolve, reject) => {
                db.all('SELECT name, checksum FROM schema_migrations', [], (err, r) => err ? reject(err) : resolve(r || []));
            });
            const applied = new Map(rows.map(r => [String(r.name), String(r.checksum)]));

            // Автобазис: журнал пуст, а схема уже существует (обновление установки,
            // развёрнутой до введения миграций) — помечаем базовую миграцию применённой,
            // чтобы не «применять» историческую схему заново.
            if (applied.size === 0) {
                const usersTable = await queryRow(
                    db,
                    'SELECT 1 AS ok FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
                    ['users']
                );
                if (usersTable) {
                    const baselinePath = path.join(MIGRATIONS_DIR, BASELINE_FILE);
                    try {
                        const content = fs.readFileSync(baselinePath, 'utf8');
                        await query(db, 'INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)',
                            [BASELINE_FILE, checksum(content), Date.now()]);
                        applied.set(BASELINE_FILE, checksum(content));
                        logger.info('Migrations: baseline marked applied (existing database)');
                    } catch (err) {
                        logger.warn({ err }, 'Migrations: baseline mark failed');
                    }
                }
            }

            for (const file of files) {
                let content;
                try {
                    content = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
                } catch (err) {
                    logger.error({ err, file }, 'Migration file unreadable — stopping migrations');
                    throw err;
                }
                const sum = checksum(content);
                if (applied.has(file)) {
                    const recorded = applied.get(file);
                    if (recorded !== sum) {
                        // Применённые файлы редактировать нельзя: расхождение
                        // контрольной суммы означает правку/подмену истории
                        // схемы. Исключение — журнал прошлой версии мигратора
                        // (SHA-1): файл не менялся, просто другой алгоритм —
                        // запись тихо апгрейдится на SHA-256. Расхождение
                        // с ОБОИМИ хешами — провал прогона (гейт не пустит
                        // сервер), а не предупреждение.
                        if (recorded === legacySha1(content)) {
                            await query(db, 'UPDATE schema_migrations SET checksum = ? WHERE name = ?', [sum, file]);
                            logger.info({ file }, 'Migrations: checksum upgraded sha1 → sha256');
                        } else {
                            throw new Error(`Applied migration file changed on disk: ${file}`);
                        }
                    }
                    continue;
                }
                const statements = splitStatements(content);
                const startedAt = Date.now();
                try {
                    for (const stmt of statements) await query(db, stmt);
                    await query(db, 'INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)',
                        [file, sum, Date.now()]);
                    status.appliedCount++;
                    logger.info({ file, statements: statements.length, ms: Date.now() - startedAt }, 'Migration applied');
                } catch (err) {
                    logger.error({ err, file }, 'Migration failed — startup gate will not pass until fixed');
                    throw err;
                }
            }
        }
        status.state = 'ok';
        status.finishedAt = Date.now();
    } catch (err) {
        markFailed(err);
        throw err;
    }
}

// Планируем применение после готовности базовой схемы (на свежей базе
// CREATE TABLE из db.js уже в очереди пула — выполнятся раньше наших запросов).
// Возвращает общий промис прогона: гейт старта в server.js дожидается его и
// завершает процесс при ошибке; globalSetup тестов падает на сломанных
// миграциях до выполнения самих тестов.
function schedule(db) {
    if (!pendingRun) {
        pendingRun = db.waitForReady({ timeoutMs: 60000 }).then(() => runMigrations(db));
    }
    pendingRun.catch(err => logger.error({ err }, 'Migrations could not run'));
    return pendingRun;
}

module.exports = { schedule, runMigrations, getStatus };
