const express = require('express');
const db = require('../../db');
const conf = require('../../conf');
const { isAdmin, getLang } = require('../../middleware/auth');
const cache = require('../../middleware/apiCache');
const i18n = require('../../public/js/i18n.js');
const hintSettings = require('../../services/hintSettings');

const router = express.Router();

router.get('/stats', isAdmin, cache.middleware('admin:stats', conf.cache.adminStatsMs), (req, res) => {
    const { getOnlineCount } = require('../../websocket');
    const { rooms } = require('../../services/roomManager');
    const allRooms = Object.values(rooms);
    const activeGames = allRooms.filter(r => r.status === 'playing').length;
    const waitingRooms = allRooms.filter(r => r.status === 'waiting').length;
    const onlineUsers = getOnlineCount();
    const todayQuery = 'SELECT COUNT(*) AS count FROM game_history WHERE DATE(played_at) = CURDATE()';
    db.get(todayQuery, [], (err1, todayRow) => {
        db.get('SELECT COUNT(*) AS count FROM users', [], (err2, usersRow) => {
            db.get('SELECT COUNT(*) AS count FROM game_history', [], (err3, totalRow) => {
                db.get("SELECT COUNT(*) AS count FROM user_categories WHERE status = 'pending'", [], (err4, pendingRow) => {
                    db.get('SELECT value FROM server_settings WHERE key = ?', ['server_info'], (err5, infoRow) => {
                        res.json({
                            onlineUsers, activeGames, waitingRooms,
                            gamesToday: todayRow?.count || 0,
                            totalUsers: usersRow?.count || 0,
                            totalGames: totalRow?.count || 0,
                            pendingCategories: pendingRow?.count || 0,
                            serverInfo: infoRow?.value || ''
                        });
                    });
                });
            });
        });
    });
});

// Аудит 7 (security), P2: GET под /api/admin требует роли, как остальные
// админ-эндпоинты. Данные (баннер) публичные и идут всем по WS, но
// админ-пространство путей не должно иметь открытых GET — сканеры и
// перечисления не должны видеть «живой» админ-эндпоинт без роли.
router.get('/server-info', isAdmin, (req, res) => {
    db.all('SELECT `key`, value FROM server_settings WHERE `key` IN (?, ?)', ['server_info', 'server_info_ts'], (err, rows) => {
        const map = {};
        (rows || []).forEach(r => { map[r.key] = r.value; });
        res.json({ info: map.server_info || '', ts: map.server_info_ts || '0' });
    });
});

router.put('/server-info', isAdmin, express.json(), (req, res) => {
    const info = String(req.body?.info ?? '').trim().substring(0, 2000);
    const ts = String(Date.now());
    const upsertSetting = 'INSERT INTO server_settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)';
    db.run(upsertSetting, ['server_info', info], function(err) {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        db.run(upsertSetting, ['server_info_ts', ts], function(tsErr) {
            if (tsErr) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
            const wsModule = require('../../websocket');
            if (typeof wsModule.broadcastServerInfo === 'function') wsModule.broadcastServerInfo(info, ts);
            cache.invalidate('admin:stats');
            res.json({ ok: true });
        });
    });
});

// ==================== HINT SETTINGS ====================

router.get('/hint-settings', isAdmin, (req, res) => {
    res.json(hintSettings.get());
});

router.put('/hint-settings', isAdmin, express.json(), (req, res) => {
    const { hint_limit, hint_cost_reveal_one, hint_cost_reveal_pair, hint_cost_extra_turn,
            hint_cost_ms_safe, hint_cost_ms_mine, win_coins_base, suggest_cat_cost } = req.body || {};
    const updates = {};
    if (hint_limit !== undefined) updates.hint_limit = hint_limit;
    if (hint_cost_reveal_one !== undefined) updates.hint_cost_reveal_one = hint_cost_reveal_one;
    if (hint_cost_reveal_pair !== undefined) updates.hint_cost_reveal_pair = hint_cost_reveal_pair;
    if (hint_cost_extra_turn !== undefined) updates.hint_cost_extra_turn = hint_cost_extra_turn;
    // Подсказки «Сапёра-дуэли»
    if (hint_cost_ms_safe !== undefined) updates.hint_cost_ms_safe = hint_cost_ms_safe;
    if (hint_cost_ms_mine !== undefined) updates.hint_cost_ms_mine = hint_cost_ms_mine;
    if (win_coins_base !== undefined) updates.win_coins_base = win_coins_base;
    if (suggest_cat_cost !== undefined) updates.suggest_cat_cost = suggest_cat_cost;
    hintSettings.set(updates, (err) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json({ ok: true, settings: hintSettings.get() });
    });
});

// ==================== ANNOUNCEMENTS ====================

// Публичный список объявлений живёт в routes/announcements.js
// (GET /api/announcements/public): админ-пространство путей не содержит
// открытых GET — сканеры не видят «живой» админ-эндпоинт без роли
// (политика ниже, см. комментарий к /server-info).

router.get('/announcements', isAdmin, cache.middleware('admin:announcements', conf.cache.announcementsMs), (req, res) => {
    db.all('SELECT id, text, coins_reward, created_at, updated_at FROM server_announcements ORDER BY created_at DESC', [], (err, rows) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json({ announcements: rows || [] });
    });
});

router.post('/announcements', isAdmin, express.json(), (req, res) => {
    const text = String(req.body?.text ?? '').trim().substring(0, 2000);
    if (!text) return res.status(400).json({ error: i18n.t('please_fill_in_the_required_fields', getLang(req)) });
    const coinsReward = Math.max(0, parseInt(req.body?.coins_reward, 10) || 0);
    db.run('INSERT INTO server_announcements (text, coins_reward) VALUES (?, ?)', [text, coinsReward], function(err) {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        db.all('SELECT id, text, coins_reward, created_at, updated_at FROM server_announcements ORDER BY created_at DESC', [], (err2, rows) => {
            const wsModule = require('../../websocket');
            if (typeof wsModule.broadcastAnnouncements === 'function') wsModule.broadcastAnnouncements(rows || []);
            cache.invalidate('admin:announcements', 'announcements:public');
            res.json({ ok: true, id: this.lastID });
        });
    });
});

router.put('/announcements/:id', isAdmin, express.json(), (req, res) => {
    // Валидация id — единый паттерн админ-маршрутов (parseInt + конечное
    // положительное число), а не только isNaN: отрицательные/нечисловые
    // отсекаются до запроса
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    const text = String(req.body?.text ?? '').trim().substring(0, 2000);
    if (!text) return res.status(400).json({ error: i18n.t('please_fill_in_the_required_fields', getLang(req)) });
    const coinsReward = Math.max(0, parseInt(req.body?.coins_reward, 10) || 0);
    db.run(
        'UPDATE server_announcements SET text = ?, coins_reward = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [text, coinsReward, id],
        function(err) {
            if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
            if (this.changes === 0) return res.status(404).json({ error: i18n.t('not_found', getLang(req)) });
            db.all('SELECT id, text, coins_reward, created_at, updated_at FROM server_announcements ORDER BY created_at DESC', [], (err2, rows) => {
                const wsModule = require('../../websocket');
                if (typeof wsModule.broadcastAnnouncements === 'function') wsModule.broadcastAnnouncements(rows || []);
                cache.invalidate('admin:announcements', 'announcements:public');
                res.json({ ok: true });
            });
        }
    );
});

router.delete('/announcements/:id', isAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    db.run('DELETE FROM server_announcements WHERE id = ?', [id], function(err) {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        // Удаление несуществующей строки — 404, а не ложный ok:true
        if (this.changes === 0) return res.status(404).json({ error: i18n.t('not_found', getLang(req)) });
        db.all('SELECT id, text, created_at, updated_at FROM server_announcements ORDER BY created_at DESC', [], (err2, rows) => {
            const wsModule = require('../../websocket');
            if (typeof wsModule.broadcastAnnouncements === 'function') wsModule.broadcastAnnouncements(rows || []);
            cache.invalidate('admin:announcements', 'announcements:public');
            res.json({ ok: true });
        });
    });
});

// Публичные расценки подсказок читает клиент без админ-роли — маршрут
// переехал на нейтральный путь GET /api/game-settings/hint-settings
// (routes/gameSettings.js): админ-пространство путей не содержит открытых
// GET (та же политика, что и у /server-info ниже).

// ==================== ACHIEVEMENT REWARDS ====================

const achievementRewards = require('../../services/achievementRewards');

router.get('/achievement-rewards', isAdmin, (req, res) => {
    const { ACHIEVEMENTS } = require('../../services/achievementService');
    const rewards = achievementRewards.get();
    const list = Object.entries(ACHIEVEMENTS).map(([key, def]) => ({
        key, icon: def.icon, name_ru: def.name_ru, name_en: def.name_en,
        coins: rewards[key] ?? 0,
    }));
    res.json(list);
});

router.put('/achievement-rewards', isAdmin, express.json(), (req, res) => {
    const updates = {};
    achievementRewards.ALL_KEYS.forEach(key => {
        if (req.body && req.body[key] !== undefined) updates[key] = req.body[key];
    });
    achievementRewards.set(updates, (err) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json({ ok: true, rewards: achievementRewards.get() });
    });
});

module.exports = router;
