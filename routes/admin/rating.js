// Плановый сброс рейтинга (только для админа).
// POST   /api/admin/rating-reset  — запланировать (предыдущий план отменяется)
// GET    /api/admin/rating-reset  — активный план
// DELETE /api/admin/rating-reset  — отменить план
'use strict';

const express = require('express');
const db = require('../../db');
const { isAdmin, getLang } = require('../../middleware/auth');
const i18n = require('../../public/js/i18n.js');
const ratingResetService = require('../../services/ratingResetService');

const router = express.Router();

const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 60 * 60 * 1000; // не дальше года

router.get('/rating-reset', isAdmin, (req, res) => {
    db.get('SELECT id, scheduled_at, created_at FROM rating_resets WHERE status = ? ORDER BY id DESC LIMIT 1', ['scheduled'], (err, row) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json({ reset: row ? { id: row.id, scheduledAt: Number(row.scheduled_at) } : null });
    });
});

router.post('/rating-reset', isAdmin, express.json(), (req, res) => {
    const scheduledAt = parseInt(req.body?.scheduledAt, 10);
    const now = Date.now();
    if (!scheduledAt || scheduledAt < now + 60000 || scheduledAt > now + MAX_SCHEDULE_AHEAD_MS) {
        return res.status(400).json({ error: i18n.t('admin_rating_reset_invalid', getLang(req)) });
    }
    ratingResetService.schedule(scheduledAt, req.session.userId, (err, row) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json({ ok: true, reset: row });
    });
});

router.delete('/rating-reset', isAdmin, (req, res) => {
    ratingResetService.cancel((err) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json({ ok: true });
    });
});

module.exports = router;
