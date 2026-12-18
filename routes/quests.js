const express = require('express');
const router = express.Router();
const questsService = require('../services/questsService');

function requireAuth(req, res, next) {
    if (!req.session || !req.session.userId) return res.status(401).json({ error: 'auth' });
    next();
}

// Список квестов на сегодня с прогрессом текущего пользователя
router.get('/', requireAuth, (req, res) => {
    questsService.getStatus(req.session.userId, (err, data) => {
        if (err) return res.status(500).json({ error: 'db' });
        res.json(data);
    });
});

// Забрать награду за выполненный квест
router.post('/claim', requireAuth, (req, res) => {
    const key = (req.body && req.body.key) || '';
    const io = req.app.get('io');
    questsService.claim(req.session.userId, key, io, (err, result) => {
        if (err) return res.status(500).json({ error: 'db' });
        if (!result.ok && result.reason === 'invalid_quest') return res.status(400).json({ error: result.reason });
        res.json(result);
    });
});

module.exports = router;
