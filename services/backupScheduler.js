'use strict';

const conf = require('../conf');
const logger = require('../utils/logger');
const scheduler = require('./scheduler');
const { createBackup } = require('../scripts/backup');

const BACKUP_JOB = 'backup';
const FIRST_BACKUP_DELAY_MS = 60 * 1000; // первый бэкап через минуту после старта

function startBackupScheduler() {
    // Работаем всегда, а не только в production: на текущем сервере
    // NODE_ENV=production сознательно не ставится, а бэкапы нужны
    // независимо от этого (см. /usr/local/bin/memory-backup.sh — второй,
    // независимый от приложения слой).
    const intervalMs = conf.storage.backupIntervalHours * 60 * 60 * 1000;
    const retryMs = Math.min(intervalMs, 60 * 60 * 1000);
    let activeBackup = null;

    // Задача в общем шедулере: возврат retryMs после ошибки задаёт
    // разовую повторную попытку через час вместо полных суток.
    scheduler.add(BACKUP_JOB, intervalMs, async () => {
        activeBackup = createBackup();
        try {
            const result = await activeBackup;
            logger.info({ directory: result.directory }, 'Scheduled backup completed');
        } catch (err) {
            logger.error({ err }, 'Scheduled backup failed; retry scheduled');
            return retryMs;
        } finally {
            activeBackup = null;
        }
    }, { delayMs: FIRST_BACKUP_DELAY_MS });

    logger.info({ intervalHours: conf.storage.backupIntervalHours }, 'Automatic backups enabled');

    return {
        async stop() {
            scheduler.stopJob(BACKUP_JOB);
            if (activeBackup) {
                try { await activeBackup; } catch (_) {}
            }
        }
    };
}

module.exports = { startBackupScheduler };
