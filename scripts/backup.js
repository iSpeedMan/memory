'use strict';

// dotenv нужен при автономном запуске (cron/руками): server.js тут не участвует,
// а db.js берёт реквизиты MySQL из окружения.
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const conf = require('../conf');
const db = require('../db');
const uploadService = require('../services/uploadService');
const { preparePersistentStorage } = require('../services/persistentStorage');

const projectRoot = path.resolve(__dirname, '..');
const backupRoot = conf.storage.backupDir;
const retentionDays = conf.storage.backupRetentionDays;

function timestamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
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
        const files = await backupDatabase(targetDir);
        const uploadsCopied = await copyUploads(targetDir);
        const manifest = {
            createdAt: new Date().toISOString(),
            databaseType: conf.dbType,
            files,
            uploadsCopied,
            retentionDays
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
        console.log(JSON.stringify({ ok: true, ...result }));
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

module.exports = { createBackup };