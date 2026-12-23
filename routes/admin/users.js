const express = require('express');
const bcrypt = require('bcrypt');
const db = require('../../db');
const conf = require('../../conf');
const { isAdmin, getLang } = require('../../middleware/auth');
const cache = require('../../middleware/apiCache');
const i18n = require('../../public/js/i18n.js');
const { revokeUserSessions } = require('../../middleware/sessionRevocation');
const { passwordErrorKey } = require('../../utils/passwordPolicy');

const router = express.Router();

const usernameRegex = /^(?=.*[a-zA-Zа-яА-ЯёЁ0-9])[a-zA-Zа-яА-ЯёЁ0-9_-]{3,32}$/;

function isValidUsername(name) {
    return typeof name === 'string' && usernameRegex.test(name);
}

function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

router.get('/users', isAdmin, cache.middleware('admin:users', 15000), (req, res) => {
    db.all('SELECT id, username, email, is_admin, chat_muted_until, chat_violations, COALESCE(coins, 0) as coins FROM users',
        (err, rows) => res.json(err ? [] : rows));
});

router.post('/users', isAdmin, async (req, res) => {
    const { username, email, password, is_admin } = req.body;
    const lang = getLang(req);
    if (!username || !password) {
        return res.status(400).json({ error: i18n.t('please_fill_in_the_required_fields', lang) });
    }
    if (!isValidUsername(username)) {
        return res.status(400).json({ error: i18n.t('username_invalid', lang) });
    }
    // Аудит 7: пароль, созданный админом, подчиняется той же политике, что
    // и при самостоятельной регистрации — без этого админ мог бы завести
    // аккаунт с односимвольным паролем в обход единой политики.
    const pwError = passwordErrorKey(password);
    if (pwError) {
        return res.status(400).json({ error: i18n.t(pwError, lang) });
    }
    try {
        const hash = await bcrypt.hash(password, conf.bcryptRounds);
        db.run('INSERT INTO users (username, password, email, is_admin, avatar) VALUES (?, ?, ?, ?, ?)',
            [username, hash, email || null, is_admin ? 1 : 0, '😶'],
            (err) => { cache.invalidate('admin:users', 'admin:stats'); res.json(err ? { error: i18n.t('login_is_busy', lang) } : { success: true }); });
    } catch (e) {
        res.status(500).json({ error: i18n.t('server_error', lang) });
    }
});

router.put('/users/:id', isAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    const { username, email, password, is_admin } = req.body;
    const lang = getLang(req);
    if (!username) return res.status(400).json({ error: i18n.t('please_fill_in_the_required_fields', lang) });
    if (!isValidUsername(username)) return res.status(400).json({ error: i18n.t('username_invalid', lang) });
    // Аудит 7: административная смена пароля — под той же политикой;
    // пустой пароль означает «не менять», проверка только при задании.
    if (password) {
        const pwError = passwordErrorKey(password);
        if (pwError) return res.status(400).json({ error: i18n.t(pwError, getLang(req)) });
    }
    db.get('SELECT is_admin FROM users WHERE id = ?', [id], async (err, row) => {
        if (err || !row) return res.status(404).json({ error: i18n.t('user_not_found', lang) });
        // Нельзя снять админ-права с себя: единственный админ потерял бы доступ к панели
        if (String(req.session.userId) === String(id) && row.is_admin === 1 && !is_admin) {
            return res.status(400).json({ error: i18n.t('admin_self_toggle_forbidden', lang) });
        }
        let query = 'UPDATE users SET username = ?, email = ?, is_admin = ?';
        let params = [username, email || null, is_admin ? 1 : 0];
        try {
            if (password) {
                query += ', password = ?';
                params.push(await bcrypt.hash(password, conf.bcryptRounds));
                // Административная смена пароля отзывает сессии пользователя
                // так же, как сброс по токену и смена в профиле: все сессии
                // со старой версией (в т.ч. возможно украденные) отклоняются
                query += ', sess_ver = COALESCE(sess_ver, 0) + 1';
            }
        } catch (e) {
            return res.status(500).json({ error: i18n.t('server_error', lang) });
        }
        query += ' WHERE id = ?';
        params.push(id);
        db.run(query, params, (err2) => {
            if (!err2) {
                // Лидерборд хранит user_id — синхронизируем отображаемое имя
                db.run('UPDATE leaderboard SET username = ? WHERE user_id = ?', [username, id], () => {});
                cache.invalidate('admin:users', 'admin:stats');
                if (password) {
                    // Открытые WS-сокеты пользователя закрываются сразу
                    revokeUserSessions(id);
                }
            }
            res.json(err2 ? { error: i18n.t('login_busy_or_database_error', lang) } : { success: true });
        });
    });
});

router.delete('/users/:id', isAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    const currentUserId = req.session.userId;
    const lang = getLang(req);

    if (String(currentUserId) === String(id)) {
        return res.status(400).json({ error: i18n.t('you_cant_delete_yourself', lang) });
    }

    db.get('SELECT username FROM users WHERE id = ?', [id], async (err, user) => {
        if (err || !user) return res.status(404).json({ error: i18n.t('user_not_found', lang) });

        try {
            const result = await db.transaction(async (tx) => {
                await tx.run('DELETE FROM leaderboard WHERE user_id = ? OR username = ?', [id, user.username]);
                await tx.run('DELETE FROM user_card_stats WHERE user_id = ?', [id]);
                await tx.run('DELETE FROM game_history WHERE player1_id = ? OR player2_id = ?', [id, id]);
                // rating_history — единственная историческая таблица без FK-cascade
                // (остальные покрывает ON DELETE CASCADE): чистим вручную по
                // образцу game_history — записи обеих сторон матча уходят вместе.
                await tx.run('DELETE FROM rating_history WHERE user_id = ? OR opponent_id = ?', [id, id]);
                await tx.run('DELETE FROM user_achievements WHERE user_id = ?', [id]);
                await tx.run('DELETE FROM user_inventory WHERE user_id = ?', [id]);
                await tx.run('DELETE FROM announcement_claims WHERE user_id = ?', [id]);
                return tx.run('DELETE FROM users WHERE id = ?', [id]);
            });
            if (result.changes === 0) {
                return res.status(404).json({ error: i18n.t('user_not_found', lang) });
            }
            cache.invalidate('admin:users', 'admin:stats');
            // Аудит 3, P1: закрыть WS-соединения удалённого пользователя строго
            // ПОСЛЕ успешного COMMIT — при откате транзакции disconnect был бы
            // ложным. Сокеты закрываются штатным путём disconnect: комнаты
            // обрабатывают уход как обычный обрыв связи. Повторное подключение
            // будет отклонено хендшейком: строки пользователя в БД больше нет
            // (websocket/auth.js отвечает 'revoked' и на «нет строки»).
            // Импорт ленивый — websocket-граф не нужен маршруту при загрузке.
            const { disconnectUser } = require('../../websocket/state/connections');
            disconnectUser(id);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: i18n.t('database_error', lang) });
        }
    });
});

router.post('/users/:id/mute-chat', isAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    const mutedUntil = Date.now() + 24 * 60 * 60 * 1000;
    db.run('UPDATE users SET chat_muted_until = ?, chat_violations = 6 WHERE id = ?',
        [mutedUntil, id], function(err) {
            // Пользователь не существует — 404, а не ложный успех (аудит IDOR)
            if (!err && this.changes === 0) return res.status(404).json({ error: i18n.t('not_found', getLang(req)) });
            if (!err) {
                const ws = require('../../websocket');
                ws.invalidateChatState(id);
                ws.emitToUser(id, 'chatMuted', { mutedUntil, remainingMinutes: 1440, isBanned: true });
            }
            if (!err) cache.invalidate('admin:users');
            res.json(err ? { error: i18n.t('database_error', getLang(req)) } : { success: true, mutedUntil });
        });
});

router.post('/users/:id/unmute-chat', isAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: i18n.t('invalid_id', getLang(req)) });
    db.run('UPDATE users SET chat_muted_until = 0, chat_violations = 0 WHERE id = ?', [id], function(err) {
        // Пользователь не существует — 404, а не ложный успех (аудит IDOR)
        if (!err && this.changes === 0) return res.status(404).json({ error: i18n.t('not_found', getLang(req)) });
        if (!err) {
            const ws = require('../../websocket');
            ws.invalidateChatState(id);
            ws.emitToUser(id, 'chatUnmuted', {});
        }
        if (!err) cache.invalidate('admin:users');
        res.json(err ? { error: i18n.t('database_error', getLang(req)) } : { success: true });
    });
});

module.exports = router;
