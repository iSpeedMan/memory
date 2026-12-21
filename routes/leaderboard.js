const express = require('express');
const cache = require('../middleware/apiCache');
const db = require('../db');
const { getLeaderboard } = require('../services/leaderboardService');
const ratingService = require('../services/ratingService');
const { getLang } = require('../middleware/auth');
const i18n = require('../public/js/i18n.js');

const router = express.Router();

// Своё место в рейтинге: нужно, когда игрок не попал в топ-10
router.get('/me', (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    db.get(
        `SELECT COALESCE(rating, 1500) AS rating, COALESCE(peak_rating, 1500) AS peak,
                COALESCE(rating_games, 0) AS games, is_admin
         FROM users WHERE id = ?`,
        [userId],
        (err, row) => {
            if (err || !row || Number(row.is_admin) === 1) return res.json({ rating: null });
            db.get('SELECT COUNT(*) + 1 AS rank FROM users WHERE is_admin = 0 AND COALESCE(rating, 1500) > ?', [row.rating], (e2, r2) => {
                const lg = ratingService.getLeague(row.rating);
                res.json({
                    rating: row.rating,
                    peak: row.peak,
                    games: row.games,
                    rank: e2 ? null : (r2?.rank || 1),
                    leagueKey: lg.key,
                    leagueEmoji: lg.emoji
                });
            });
        }
    );
});

// Поиск игроков по имени для вкладки «Рейтинг»: топ-10 совпадений
// с глобальным местом (rank) и лигой. Админы вне рейтинга — не ищутся
router.get('/search', (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    let q = String(req.query.q || '').trim().substring(0, 32);
    if (!q) return res.json([]);
    // Символы LIKE-шаблона вырезаем: в именах они не встречаются,
    // а синтаксис ESCAPE различается между диалектами SQL
    q = q.replace(/[%_\\]/g, '');
    if (!q) return res.json([]);
    db.all(
        `SELECT username, avatar, COALESCE(rating, 1500) AS rating,
                (SELECT COUNT(*) + 1 FROM users u2
                  WHERE u2.is_admin = 0 AND COALESCE(u2.rating, 1500) > u.rating) AS rank
         FROM users u
         WHERE u.is_admin = 0 AND LOWER(u.username) LIKE LOWER(?)
         ORDER BY rating DESC, username ASC
         LIMIT 10`,
        ['%' + q + '%'],
        (err, rows) => {
            if (err) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
            res.json((rows || []).map(r => {
                const lg = ratingService.getLeague(r.rating);
                return {
                    username: r.username,
                    avatar: r.avatar || '😶',
                    rating: r.rating,
                    rank: Number(r.rank),
                    leagueKey: lg.key,
                    leagueEmoji: lg.emoji
                };
            }));
        }
    );
});

router.get('/', async (req, res) => {
    const category = req.query.category || 'all';
    const cacheKey = `public:leaderboard:v2:${category}`;
    try {
        const cached = await cache.get(cacheKey);
        if (cached !== null) return res.json(cached);

        getLeaderboard(category, async data => {
            try { await cache.set(cacheKey, data, 30000); } catch (_) {}
            res.json(data);
        });
    } catch (e) {
        res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
    }
});

module.exports = router;
