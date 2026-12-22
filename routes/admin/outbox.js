const express = require('express');
const db = require('../../db');
const { isAdmin, getLang } = require('../../middleware/auth');
const i18n = require('../../public/js/i18n.js');
const outboxService = require('../../services/outboxService');

const router = express.Router();

// Dead-letter outbox (аудит 4, P3): строки event_outbox, которые не удалось
// обработать за MAX_ATTEMPTS попыток. Мониторинг — список; восстановление —
// ручная повторная постановка (после устранения причины сбоя: правка данных,
// восстановление БД). Виден админу, обычным пользователям не нужен.

router.get('/outbox', isAdmin, (req, res) => {
    db.get('SELECT COUNT(*) AS c FROM event_outbox WHERE processed_at IS NULL', [], (err, pending) => {
        if (err) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
        db.all(
            'SELECT id, type, attempts, last_error, created_at, processed_at' +
            ' FROM event_outbox' +
            ' WHERE processed_at IS NOT NULL AND last_error IS NOT NULL' +
            ' ORDER BY processed_at DESC LIMIT 50',
            [], (err2, rows) => {
                if (err2) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
                res.json({ pending: Number(pending.c) || 0, dead: rows || [] });
            }
        );
    });
});

// Повторная постановка одной строки: флаги и попытки сбрасываются, воркер
// заберёт её на ближайшем тике (kick — сразу)
router.post('/outbox/:id/requeue', isAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    db.run(
        'UPDATE event_outbox SET attempts = 0, processed_at = NULL, last_error = NULL, locked_until = NULL' +
        ' WHERE id = ? AND processed_at IS NOT NULL AND last_error IS NOT NULL',
        [id],
        function (err) {
            if (err) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
            if (this.changes > 0) outboxService.kick();
            res.json({ requeued: this.changes });
        }
    );
});

// Массовая повторная постановка: после долгого отказа БД в dead-letter может
// упасть пачка строк одной природы (например, FK на удалённых пользователей
// не чинится — такие строки вернутся в dead-letter сами)
router.post('/outbox/requeue-all', isAdmin, (req, res) => {
    db.run(
        'UPDATE event_outbox SET attempts = 0, processed_at = NULL, last_error = NULL, locked_until = NULL' +
        ' WHERE processed_at IS NOT NULL AND last_error IS NOT NULL',
        [],
        function (err) {
            if (err) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
            if (this.changes > 0) outboxService.kick();
            res.json({ requeued: this.changes });
        }
    );
});

module.exports = router;
