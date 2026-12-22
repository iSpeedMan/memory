'use strict';

// dotenv нужен при автономном запуске (cron/руками): server.js тут не участвует,
// а db.js берёт реквизиты MySQL из окружения.
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const conf = require('../conf');
const db = require('../db');
const uploadService = require('../services/uploadService');
const { preparePersistentStorage } = require('../services/persistentStorage');

const projectRoot = path.resolve(__dirname, '..');
const backupRoot = conf.storage.backupDir;
const retentionDays = conf.storage.backupRetentionDays;

// Критичные таблицы для снимка содержимого (аудит 5): verify-restore сверяет
// восстановленный дамп с этими числами/контрольными суммами из manifest.json.
// Список — эталонные данные аккаунтов и матчей; event_outbox/revoked_sessions
// сознательно не включены (транзитные, меняются сами).
const CRITICAL_TABLES = [
    'users',
    'game_history',
    'leaderboard',
    'rating_history',
    'user_quests',
    'user_card_stats'
];

function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

const getOne = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});
const getAll = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
});

/**
 * Снимок содержимого критичных таблиц НА МОМЕНТ ПЕРЕД дампом.
 *
 * mysqldump --single-transaction фиксирует снапшот InnoDB на старте чтения,
 * поэтому подсчёт сразу перед дампом согласован с ним: записи, появившиеся
 * между подсчётом и стартом дампа, попадут в дамп (verify увидит расхождение
 * «больше»), записи во время дампа — не попадут никуда (согласованы).
 * Окно гонки — миллисекунды между запросами и стартом mysqldump.
 */
async function snapshotDatabase() {
    const tables = {};
    for (const table of CRITICAL_TABLES) {
        try {
            const row = await getOne(`SELECT COUNT(*) AS c FROM \`${table}\``);
            tables[table] = { rows: Number(row ? row.c : 0), checksum: null };
        } catch (err) {
            // Таблицы может не быть (свежая установка до миграций) — не роняем
            // бэкап из-за диагностики: отсутствие таблицы поймает verify
            tables[table] = { rows: null, checksum: null, error: err.message };
        }
    }
    // CHECKSUM TABLE — контрольная сумма содержимого (порядок строк не важен).
    // Для пустых/отсутствующих таблиц MariaDB вернёт NULL.
    try {
        const list = CRITICAL_TABLES.map(t => `\`${t}\``).join(', ');
        const rows = await getAll(`CHECKSUM TABLE ${list}`);
        for (const row of rows) {
            const name = String(row.Table || '').split('.').pop().replace(/`/g, '');
            if (tables[name]) tables[name].checksum = row.Checksum === null ? null : String(row.Checksum);
        }
    } catch (_) { /* отсутствие контрольных сумм не делает бэкап непригодным */ }
    let schemaMigrations = [];
    try {
        const rows = await getAll('SELECT name FROM schema_migrations ORDER BY name');
        schemaMigrations = rows.map(r => r.name);
    } catch (_) { /* свежая установка без журнала миграций */ }
    return { tables, schemaMigrations };
}

async function runMySqlDump(destination) {
    const command = process.env.MYSQLDUMP_BIN || 'mysqldump';
    const args = [
        '--single-transaction',
        '--routines',
        '--events',
        '--triggers',
        '--host', conf.mysql.host,
        '--port', String(conf.mysql.port),
        '--user', conf.mysql.user,
        conf.mysql.database
    ];
    const child = spawn(command, args, {
        env: { ...process.env, MYSQL_PWD: conf.mysql.password },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    child.stderr.on('data', chunk => {
        stderr = (stderr + chunk.toString()).slice(-8192);
    });

    const output = fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 });
    const completed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
            if (code === 0) return resolve();
            reject(new Error(
                `${command} exited with ${signal ? `signal ${signal}` : `code ${code}`}` +
                (stderr.trim() ? `: ${stderr.trim()}` : '')
            ));
        });
    });

    try {
        await Promise.all([pipeline(child.stdout, output), completed]);
        await fs.promises.chmod(destination, 0o600);
    } catch (err) {
        try { child.kill('SIGTERM'); } catch (_) {}
        try { await fs.promises.unlink(destination); } catch (_) {}
        throw err;
    }
}

async function backupDatabase(targetDir) {
    // БД — только MySQL: канонический дамп делает mysqldump.
    const dumpPath = path.join(targetDir, 'database.sql');
    await runMySqlDump(dumpPath);
    return ['database.sql'];
}

async function copyUploads(targetDir) {
    const source = uploadService.uploadsRoot;
    const destination = path.join(targetDir, 'uploads');
    if (!fs.existsSync(source)) return false;
    await fs.promises.cp(source, destination, { recursive: true, force: true });
    return true;
}

/**
 * Контрольные суммы загруженных файлов В КОПИИ бэкапа (аудит 5): verify-restore
 * сверяет файлы на диске с manifest и так ловит усечённое копирование,
 * порчу носителя и ручную подмену. Хешируем именно копию в backup-каталоге —
 * manifest описывает то, что фактически попало в бэкап.
 */
async function hashUploadsBackup(targetDir) {
    const root = path.join(targetDir, 'uploads');
    if (!fs.existsSync(root)) return { count: 0, files: [] };
    const entries = await fs.promises.readdir(root, { recursive: true, withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        // readdir recursive возвращает имена относительно root
        const rel = path.join(entry.parentPath || entry.path, entry.name)
            .slice(root.length + 1);
        const full = path.join(root, rel);
        const stat = await fs.promises.stat(full);
        const buf = await fs.promises.readFile(full);
        files.push({ path: rel.split(path.sep).join('/'), size: stat.size, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { count: files.length, files };
}

async function removeExpiredBackups() {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const entries = await fs.promises.readdir(backupRoot, { withFileTypes: true });
    await Promise.all(entries
        .filter(entry => entry.isDirectory() && entry.name.startsWith('backup-'))
        .map(async entry => {
            const fullPath = path.join(backupRoot, entry.name);
            const stat = await fs.promises.stat(fullPath);
            if (stat.mtimeMs < cutoff) await fs.promises.rm(fullPath, { recursive: true, force: true });
        }));
}

async function createBackup() {
    await preparePersistentStorage();
    await db.waitForReady();
    await fs.promises.mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const targetDir = path.join(backupRoot, `backup-${timestamp()}`);
    await fs.promises.mkdir(targetDir, { recursive: true, mode: 0o700 });

    try {
        // Снимок данных — строго ДО старта дампа (см. snapshotDatabase)
        const database = await snapshotDatabase();
        const files = await backupDatabase(targetDir);
        const uploadsCopied = await copyUploads(targetDir);
        const uploads = uploadsCopied ? await hashUploadsBackup(targetDir) : null;
        const manifest = {
            createdAt: new Date().toISOString(),
            databaseType: conf.dbType,
            files,
            uploadsCopied,
            retentionDays,
            database,
            uploads
        };
        await fs.promises.writeFile(
            path.join(targetDir, 'manifest.json'),
            JSON.stringify(manifest, null, 2),
            { mode: 0o600 }
        );
        await removeExpiredBackups();
        return { directory: targetDir, ...manifest };
    } catch (err) {
        await fs.promises.rm(targetDir, { recursive: true, force: true });
        throw err;
    }
}

async function main() {
    try {
        const result = await createBackup();
        console.log(JSON.stringify({ ok: true, directory: result.directory, database: result.database, uploadsCopied: result.uploadsCopied }));
    } finally {
        // Пул MySQL держит event loop живым — без закрытия CLI-процесс
        // не завершится сам (шедулер внутри приложения это не затрагивает).
        await db.end().catch(() => {});
    }
}

if (require.main === module) {
    main().catch(err => {
        console.error(JSON.stringify({ ok: false, error: err.message }));
        process.exitCode = 1;
    });
}

module.exports = { createBackup, snapshotDatabase, hashUploadsBackup, CRITICAL_TABLES };
