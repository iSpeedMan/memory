const express = require('express');
const db = require('../../db');
const { isAdmin, getLang } = require('../../middleware/auth');
const i18n = require('../../public/js/i18n.js');

const router = express.Router();

router.post('/coins/award/:id', isAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    const amount = parseInt(req.body.amount, 10);
    if (!Number.isFinite(amount) || amount === 0) return res.status(400).json({ error: i18n.t('invalid_amount', getLang(req)) });

    // Портируемый вариант: в MySQL MAX() — агрегат, MAX(a,b) вызвал бы ошибку запроса.
    // Аудит Memcoin-sweep (P3): UPDATE и чтение newBalance — в одной транзакции,
    // иначе параллельное списание того же игрока между ними давало бы
    // устаревший баланс в coinsUpdate (клиент рисовал его до следующего init).
    db.transaction(async (tx) => {
        const upd = await tx.run(
            'UPDATE users SET coins = CASE WHEN COALESCE(coins, 0) + ? < 0 THEN 0 ELSE COALESCE(coins, 0) + ? END WHERE id = ?',
            [amount, amount, id]
        );
        if (upd.changes !== 1) return null;
        const row = await tx.get('SELECT coins FROM users WHERE id = ?', [id]);
        return row ? (row.coins || 0) : 0;
    }).then(newBalance => {
        if (newBalance === null) return res.status(404).json({ error: i18n.t('user_not_found', getLang(req)) });
        try {
            const ws = require('../../websocket');
            ws.emitToUser(id, 'coinsUpdate', { coins: newBalance, delta: amount, reason: 'admin' });
        } catch (_) {}
        res.json({ success: true, newBalance });
    }).catch(() => res.status(500).json({ error: i18n.t('database_error', getLang(req)) }));
});

module.exports = router;
