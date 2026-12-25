const express = require('express');
const cache = require('../middleware/apiCache');
const conf = require('../conf');
const db = require('../db');
const { getLeaderboard } = require('../services/leaderboardService');
const ratingService = require('../services/ratingService');
const { getLang } = require('../middleware/auth');
const i18n = require('../public/js/i18n.js');

const router = express.Router();

// Своё место в рейтинге: нужно, когда игрок не попал в топ-10.
// Показывает ОБЩИЙ рейтинг (средневзвешенное пер-игровых Elo) — тот же,
// что в глобальном топе и бейдже лиги в хедере. Игроки без единого
// рейтингового матча (нет записей в rating_history) вне рейтинга: null.
router.get('/me', (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    db.get(
        'SELECT is_admin, EXISTS (SELECT 1 FROM rating_history rh WHERE rh.user_id = users.id) AS rated FROM users WHERE id = ?',
        [userId],
        (err, row) => {
            if (err || !row || Number(row.is_admin) === 1 || !Number(row.rated)) return res.json({ rating: null });
            ratingService.getOverallRating(userId, (e1, ov) => {
                if (e1 || !ov) return res.json({ rating: null });
                const rankSql = `SELECT COUNT(*) + 1 AS rank FROM users u2
                     ${ratingService.overallJoin('u2', 'gr2')}
                     WHERE u2.is_admin = 0 AND ${ratingService.overallExpr('u2', 'gr2')} > ?
                       AND EXISTS (SELECT 1 FROM rating_history rh2 WHERE rh2.user_id = u2.id)`;
                db.get(rankSql, [ov.rating], (e2, r2) => {
                    res.json({
                        rating: ov.rating,
                        games: ov.games,
                        rank: e2 ? null : (r2?.rank || 1),
                        leagueKey: ov.leagueKey,
                        leagueEmoji: ov.leagueEmoji
                    });
                });
            });
        }
    );
});

// История рейтинговых матчей игрока: последние N записей rating_history —
// дельта, новый рейтинг, итог (win/loss/draw/abandon), соперник
router.get('/history', (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    let limit = parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 20;
    if (limit > 50) limit = 50;
    // Последние рейтинговые матчи игрока: дельта, новый рейтинг, итог, соперник.
    // gameType — какой игрой набрана дельта (NULL = «Память»); клиент рисует
    // бейдж игры, общий таймлайн читабелен
    db.all(
        // Аудит 7: limit вычисляется parseInt'ом и клампится выше; плейсхолдер —
        // чтобы шаблон числа в SQL-тексте не появлялся в принципе.
        `SELECT rh.delta, rh.new_rating AS newRating, rh.result, rh.created_at AS at,
                rh.game_type AS gameType,
                u.username AS opponentName, u.avatar AS opponentAvatar
         FROM rating_history rh
         LEFT JOIN users u ON u.id = rh.opponent_id
         WHERE rh.user_id = ?
         ORDER BY rh.id DESC
         LIMIT ?`,
        [userId, limit],
        (err, rows) => {
            if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
            res.json({ history: (rows || []).map(r => ({ ...r, at: Number(r.at), delta: Number(r.delta), newRating: Number(r.newRating) })) });
        }
    );
});

// Поиск игроков по общему рейтингу (та же величина, что в топе и бейдже)
router.get('/search', (req, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    let q = String(req.query.q || '').trim().substring(0, 32);
    if (!q) return res.json([]);
    // Символы LIKE-шаблона вырезаем: в именах они не встречаются,
    // а синтаксис ESCAPE различается между диалектами SQL
    q = q.replace(/[%_\\]/g, '');
    if (!q) return res.json([]);
    const overall = ratingService.overallExpr('u', 'gr');
    db.all(
        `SELECT u.username, u.avatar, ${overall} AS rating,
                (SELECT COUNT(*) + 1 FROM users u2
                  ${ratingService.overallJoin('u2', 'gr2')}
                  WHERE u2.is_admin = 0 AND ${ratingService.overallExpr('u2', 'gr2')} > ${overall}
                    AND EXISTS (SELECT 1 FROM rating_history rh2 WHERE rh2.user_id = u2.id)) AS rank
         FROM users u
         ${ratingService.overallJoin()}
         WHERE u.is_admin = 0 AND LOWER(u.username) LIKE LOWER(?)
           AND EXISTS (SELECT 1 FROM rating_history rh WHERE rh.user_id = u.id)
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
            try { await cache.set(cacheKey, data, conf.cache.leaderboardMs); } catch (_) {}
            res.json(data);
        });
    } catch (e) {
        res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
    }
});

module.exports = router;
