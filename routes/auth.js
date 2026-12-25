const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const db = require('../db');
const { getLang } = require('../middleware/auth');
const { authLimiter, registerLimiter, forgotLimiter } = require('../middleware/rateLimit');
const { sendMail } = require('../services/mailService');
const { escHtml } = require('../utils/helpers');
const { getUserHistory, getUserPvpStats, getUserBotStats, getUserExtendedStats } = require('../services/gameHistory');
const { getUserAchievements, getAllWithStatus, getProgress } = require('../services/achievementService');
const ratingService = require('../services/ratingService');
const i18n = require('../public/js/i18n.js');
const conf = require('../conf');
const logger = require('../utils/logger');
const { revokeUserSessions } = require('../middleware/sessionRevocation');
const { passwordErrorKey } = require('../utils/passwordPolicy');

const router = express.Router();

const usernameRegex = /^(?=.*[a-zA-Zа-яА-ЯёЁ0-9])[a-zA-Zа-яА-ЯёЁ0-9_-]{3,32}$/;
const emailRegex = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const AVATAR_MAX_LEN = 8;

function isValidUsername(name) { return usernameRegex.test(name); }
function isValidEmail(e) { return typeof e === 'string' && emailRegex.test(e) && e.length <= 320; }

function sanitizeAvatar(val) {
    if (typeof val !== 'string') return '😶';
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > AVATAR_MAX_LEN) return '😶';
    if (/<|>|&/.test(trimmed)) return '😶';
    if (/[\u0000-\u001F\u00AD\u200B-\u200F\u202A-\u202E\u2028\u2029\u2066-\u2069\uFEFF]/.test(trimmed)) return '😶';
    return trimmed;
}

function getBaseUrl(req) {
    if (conf.baseUrl) return conf.baseUrl;
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return `${proto}://${req.hostname}`;
}

router.post('/forgot-password', forgotLimiter, (req, res) => {
    const { email } = req.body;
    if (!isValidEmail(email || '')) return res.json({ success: true });
    db.get('SELECT id, username, language FROM users WHERE email = ?', [email], (err, user) => {
        if (err || !user) return res.json({ success: true });
        const token = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const expires = Date.now() + 3600000;
        db.run('UPDATE users SET reset_token = ?, reset_expires = ? WHERE id = ?', [tokenHash, expires, user.id], (err) => {
            if (!err) {
                const resetLink = `${getBaseUrl(req)}/?reset=${token}`;
                const userLang = user.language && user.language !== 'auto' ? user.language : getLang(req);
                const html = `
                    <div style="font-family: 'Segoe UI', sans-serif; background: #000; color: #fff; padding: 20px;">
                        <h2 style="color: #1ba1e2;">${i18n.t('mail_hello', userLang)}, ${escHtml(user.username)}!</h2>
                        <p>${i18n.t('mail_desc', userLang)}</p>
                        <p>${i18n.t('mail_link_text', userLang)}</p>
                        <div style="margin: 20px 0;">
                            <a href="${resetLink}" style="padding: 12px 24px; background: #1ba1e2; color: #ffffff; text-decoration: none; display: inline-block; font-weight: bold;">
                                ${i18n.t('mail_btn', userLang)}
                            </a>
                        </div>
                        <p style="color: #999; font-size: 0.9em;">${i18n.t('mail_ignore', userLang)}</p>
                    </div>
                `;
                sendMail({ from: conf.mail.from, to: email, subject: i18n.t('mail_subject', userLang), html })
                    .catch(err => logger.error({ err }, 'Email send error'));
            }
            res.json({ success: true });
        });
    });
});

router.post('/reset-password', authLimiter, async (req, res) => {
    const { token, newPassword } = req.body;
    const lang = getLang(req);
    const pwError = passwordErrorKey(newPassword);
    if (typeof token !== 'string' || pwError) {
        return res.status(400).json({ error: i18n.t(pwError || 'password_too_short', lang) });
    }
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    // Первый SELECT — быстрый отсев заведомо неверных токенов, НЕ защита:
    // атомарность обеспечивает условие в самом UPDATE ниже. Хешировать пароль
    // ради невалидного токена тоже незачем — это самая дорогая часть запроса.
    db.get('SELECT id FROM users WHERE reset_token = ? AND reset_expires > ?', [tokenHash, Date.now()], async (err, user) => {
        if (err || !user) return res.status(400).json({ error: i18n.t('token_expired', lang) });
        try {
            const hash = await bcrypt.hash(newPassword, conf.bcryptRounds);
            // Атомарное потребление токена: reset_token и срок живут в WHERE.
            // Два параллельных запроса с одним токеном не могут оба пройти —
            // второй увидит changes = 0 (токен уже обнулён первым), и пароль,
            // установленный первым запросом, не будет перезатёрт.
            db.run(
                'UPDATE users SET password = ?, reset_token = NULL, reset_expires = NULL, sess_ver = COALESCE(sess_ver, 0) + 1 WHERE id = ? AND reset_token = ? AND reset_expires > ?',
                [hash, user.id, tokenHash, Date.now()],
                function (err) {
                    if (err) return res.status(500).json({ error: i18n.t('server_error', lang) });
                    // Токен уже использован/истёк между SELECT и UPDATE
                    if (!this.changes) return res.status(400).json({ error: i18n.t('token_expired', lang) });
                    // Все WS-сокеты пользователя закрываются сразу: HTTP-сессии
                    // со старой версией отзовёт middleware при следующем запросе
                    revokeUserSessions(user.id);
                    res.json({ success: true });
                }
            );
        } catch (e) {
            res.status(500).json({ error: i18n.t('server_error', lang) });
        }
    });
});

router.post('/register', registerLimiter, async (req, res) => {
    const { username, password, email } = req.body;
    const lang = getLang(req);
    if (!username || !password) {
        return res.status(400).json({ error: i18n.t('please_fill_in_the_required_fields', lang) });
    }
    if (!isValidUsername(username)) {
        return res.status(400).json({ error: i18n.t('username_invalid', lang) });
    }
    const pwError = passwordErrorKey(password);
    if (pwError) {
        return res.status(400).json({ error: i18n.t(pwError, lang) });
    }
    if (email && !isValidEmail(email)) {
        return res.status(400).json({ error: i18n.t('email_invalid', lang) });
    }
    try {
        const hash = await bcrypt.hash(password, conf.bcryptRounds);
        const result = await db.transaction(async (tx) => {
            // FOR UPDATE блокирует проверку первого пользователя на MySQL:
            // параллельные регистрации не увидят пустую таблицу одновременно.
            await tx.get('SELECT `key` FROM server_settings WHERE `key` = ? FOR UPDATE', ['registration_admin_lock']);
            const row = await tx.get('SELECT COUNT(*) AS count FROM users');
            const isAdminVal = Number(row?.count) === 0 ? 1 : 0;
            const insert = await tx.run(
                'INSERT INTO users (username, password, email, is_admin, avatar) VALUES (?, ?, ?, ?, ?)',
                [username, hash, email || null, isAdminVal, '😶']
            );
            return { newId: insert.lastID, isAdminVal };
        });

        req.session.regenerate((rErr) => {
            if (rErr) return res.status(500).json({ error: i18n.t('server_error', lang) });
            req.session.userId = result.newId;
            req.session.username = username;
            req.session.avatar = '😶';
            // Новый пользователь: версия сессий начинается с дефолтного 0
            req.session.sessVer = 0;
            req.session.csrfToken = crypto.randomBytes(32).toString('hex');
            req.session.save((sErr) => {
                if (sErr) return res.status(500).json({ error: i18n.t('server_error', lang) });
                res.json({
                    success: true,
                    username,
                    avatar: '😶',
                    isAdmin: result.isAdminVal === 1,
                    userId: result.newId,
                    theme: 'dark',
                    language: 'auto',
                    csrfToken: req.session.csrfToken
                });
            });
        });
    } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ error: i18n.t('login_is_busy', lang) });
        }
        logger.error({ err: e }, 'registration error');
        res.status(500).json({ error: i18n.t('server_error', lang) });
    }
});

router.post('/login', authLimiter, (req, res) => {
    const { username, password } = req.body;
    const lang = getLang(req);
    if (!username || !password) {
        return res.status(400).json({ error: i18n.t('login_error', lang) });
    }
    // Аудит 7 (security), P2: тайминговый выравниватель. Для несуществующего
    // имени bcrypt.compare не вызывался — ответ приходил заметно быстрее
    // (~bcrypt-раунды), что позволяло перечислять зарегистрированные ники
    // по времени ответа. Фиктивное сравнение с константным хешом съедает
    // разницу: и «нет такого юзера», и «неверный пароль» выполняют bcrypt.
    // Хеш предвычислен для строки 'timing-equalizer-dummy', раунды те же.
    const DUMMY_BCRYPT_HASH = '$2b$10$oCFhzuQVJqLR8vQj2cWMS.VVZg6w0Et1RP79DFpPeW5jwFYHS23dG';
    db.get('SELECT * FROM users WHERE username = ?', [username], async (err, row) => {
        try {
            const passwordOk = row
                ? await bcrypt.compare(password, row.password)
                : await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
            if (err || !row || !passwordOk) {
                return res.status(400).json({ error: i18n.t('login_error', lang) });
            }
            req.session.regenerate((rErr) => {
                if (rErr) return res.status(500).json({ error: i18n.t('server_error', lang) });
                req.session.userId = row.id;
                req.session.username = row.username;
                req.session.avatar = row.avatar || '😶';
                // Версия сессии: сверяется с users.sess_ver при каждом запросе
                // (middleware/sessionRevocation); сброс пароля делает старые сессии невалидными
                req.session.sessVer = Number(row.sess_ver || 0);
                req.session.csrfToken = crypto.randomBytes(32).toString('hex');
                req.session.save((sErr) => {
                    if (sErr) return res.status(500).json({ error: i18n.t('server_error', lang) });
                    res.json({
                        success: true,
                        username: row.username,
                        avatar: req.session.avatar,
                        isAdmin: row.is_admin === 1,
                        userId: row.id,
                        theme: row.theme || 'dark',
                        language: row.language || 'auto',
                        csrfToken: req.session.csrfToken
                    });
                });
            });
        } catch (e) {
            logger.error({ err: e }, 'login bcrypt error');
            res.status(500).json({ error: i18n.t('server_error', lang) });
        }
    });
});

router.post('/logout', (req, res) => {
    const lang = getLang(req);
    // Стор сессий недоступен настолько, что сессию не удалось даже прочитать
    // (например, Redis лежит): destroy звать не на чем, рапортовать об
    // успехе нечего — fail-closed 503, cookie не трогаем.
    if (!req.session || typeof req.session.destroy !== 'function') {
        logger.warn('logout: session store unavailable — failing closed');
        return res.status(503).json({ error: i18n.t('server_error', lang) });
    }
    const userId = req.session.userId;
    const sessionId = req.sessionID;
    const afterRevoke = (revErr) => {
        if (revErr) logger.warn({ err: revErr, userId }, 'logout: session revocation write failed');
        // Аудит 5, P1: если отзыв в БД прошёл, WS-сокеты ЭТОЙ сессии гасятся
        // СРАЗУ, независимо от исхода destroy. Иначе при ошибке destroy
        // (например, Redis лежит) уже открытое соединение продолжало бы жить
        // под сессией, отозванной для всего HTTP, — HTTP и WS обязаны иметь
        // одну политику безопасности.
        const revokedInDb = !revErr;
        req.session.destroy((err) => {
            if (err) {
                // Аудит 4, P2: стор не смог уничтожить сессию — рапортовать об
                // успехе нельзя: браузер почистит cookie, а украденная копия
                // осталась бы рабочей. Fail-closed: 503, cookie НЕ чистим
                // (сессия ещё жива). Аудит 5, P1: при успешном отзыве в БД
                // WS-сокеты сессии всё равно гасим — соединение не должно
                // переживать собственный logout.
                logger.warn({ err, userId }, 'logout: session destroy failed — failing closed');
                if (revokedInDb && userId && sessionId) {
                    const { disconnectSession } = require('../websocket/state/connections');
                    disconnectSession(userId, sessionId);
                }
                return res.status(503).json({ error: i18n.t('server_error', lang) });
            }
            res.clearCookie('connect.sid');
            // Аудит 3, P1: HTTP-сессия уничтожена, но уже открытые WS-сокеты от
            // неё не зависят — закрываем напрямую. Точечно: только сокеты ЭТОЙ
            // сессии (sessionId привязан в хендшейке), устройства с другими
            // валидными сессиями не страдают. Импорт ленивый — как в
            // sessionRevocation, чтобы не тянуть websocket-граф в маршруты.
            if (userId && sessionId) {
                const { disconnectSession } = require('../websocket/state/connections');
                disconnectSession(userId, sessionId);
            }
            res.json({ success: true });
        });
    };
    // Аудит 4, P2: отзыв сессии на уровне БД ДО уничтожения в сторе. Если
    // destroy в Redis упадёт, украденная копия cookie останется в сторе
    // валидной — но sessionRevocation-мидлвара увидит хеш в revoked_sessions
    // и отклонит её. Сбой записи здесь не критичен: это defense-in-depth
    // поверх destroy, а не первичный механизм. Анонимной сессии отзывать нечего.
    if (userId && sessionId) {
        const { revokeSession } = require('../middleware/sessionRevocation');
        revokeSession(sessionId, afterRevoke);
    } else {
        afterRevoke();
    }
});

router.get('/session', (req, res) => {
    if (!req.session.userId) return res.json({ loggedIn: false });
    db.get('SELECT is_admin, avatar, theme, language FROM users WHERE id = ?', [req.session.userId], (err, row) => {
        if (err) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
        if (!row) return res.json({ loggedIn: false });
        const avatar = row.avatar || '😶';
        req.session.avatar = avatar;
        res.json({
            loggedIn: true, username: req.session.username,
            avatar, isAdmin: row.is_admin === 1,
            userId: req.session.userId,
            theme: row.theme || 'dark',
            language: row.language || 'auto',
            csrfToken: req.session.csrfToken || null
        });
    });
});

router.get('/profile', (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    db.get('SELECT email, avatar, theme, language, chat_disabled, gender FROM users WHERE id = ?', [req.session.userId], (err, user) => {
        if (err) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
        db.all(`SELECT category, card_value, matches AS max_matches
                FROM user_card_stats s
                WHERE user_id = ?
                  AND NOT EXISTS (
                      SELECT 1 FROM user_card_stats other
                      WHERE other.user_id = s.user_id
                        AND other.category = s.category
                        AND (other.matches > s.matches OR (other.matches = s.matches AND other.card_value < s.card_value))
                  )
                ORDER BY category`,
            [req.session.userId], (err2, stats) => {
                if (err2) return res.status(500).json({ error: i18n.t('server_error', getLang(req)) });
                res.json({
                    email: user?.email || '', avatar: user?.avatar || '😶',
                    theme: user?.theme || 'dark', language: user?.language || 'auto',
                    chatDisabled: user?.chat_disabled === 1,
                    gender: user?.gender || '',
                    topCards: stats || []
                });
            });
    });
});

router.get('/profile/history', (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    getUserHistory(req.session.userId, 20, (err, rows) => { res.json(err ? [] : rows); });
});

router.get('/profile/stats', (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    const userId = req.session.userId;
    getUserPvpStats(userId, (err1, pvp) => {
        getUserBotStats(userId, (err2, bot) => {
            getUserExtendedStats(userId, (err3, ext) => {
                // Рейтинг идёт последним шагом: админ получит null (вне рейтинга).
                // Рядом — ОБЩИЙ рейтинг (бейдж/глобальный топ) и пер-игровая
                // разбивка: у каждой игры своя лестница
                ratingService.getRatingForUser(userId, (err4, rating) => {
                    ratingService.getOverallRating(userId, (err5, overall) => {
                        ratingService.getPerGameRatings(userId, (err6, perGame) => {
                            res.json({
                                pvp: {
                                    total: pvp?.total || 0,
                                    wins: pvp?.wins || 0,
                                    draws: pvp?.draws || 0,
                                    losses: pvp?.losses || 0
                                },
                                bot: (bot || []).map(b => ({
                                    ...b,
                                    total: b.total || 0,
                                    wins: b.wins || 0,
                                    draws: b.draws || 0,
                                    losses: b.losses || 0
                                })),
                                // Расширенная статистика (лучшее комбо, любимая категория,
                                // winrate по категориям). bestCombo может быть null, если
                                // ни в одной игре не было ни одного совпадения.
                                bestCombo: ext?.bestCombo ?? 0,
                                favoriteCategory: ext?.favoriteCategory || null,
                                categories: ext?.categories || [],
                                rating: rating || null,
                                overallRating: overall || null,
                                perGame: perGame || []
                            });
                        });
                    });
                });
            });
        });
    });
});

router.get('/profile/achievements', (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    getUserAchievements(req.session.userId, (achievements) => {
        res.json(achievements);
    });
});

router.get('/achievements', (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    getAllWithStatus(req.session.userId, (achievements) => {
        res.json(achievements);
    });
});

// Прогресс по счётным достижениям (для полос в профиле)
router.get('/profile/achievements/progress', (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    getProgress(req.session.userId, (err, progress) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json(progress || {});
    });
});

router.post('/profile', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    const { email, newPassword, avatar, theme, language, chatDisabled, gender } = req.body;
    const lang = getLang(req);

    if (email && !isValidEmail(email)) {
        return res.status(400).json({ error: i18n.t('email_invalid', lang) });
    }
    const pwError = newPassword ? passwordErrorKey(newPassword) : null;
    if (pwError) {
        return res.status(400).json({ error: i18n.t(pwError, lang) });
    }
    const safeAvatar = sanitizeAvatar(avatar);
    const validGenders = ['male', 'female'];
    const safeGender = validGenders.includes(gender) ? gender : null;
    // Аудит IDOR (P3): тема/язык пишутся в БД и попадают в ответы getLang/i18n —
    // whitelist значений клиента + лимит длины, иначе произвольная строка
    // (до 64 КБ из тела) оседает в колонке и тянется через каждый ответ
    const THEMES = ['dark', 'light'];
    const LANGS = ['auto', 'ru', 'en'];
    const safeTheme = THEMES.includes(theme) ? theme : 'dark';
    const safeLanguage = LANGS.includes(language) ? language : 'auto';
    let query = 'UPDATE users SET email = ?, avatar = ?, theme = ?, language = ?, chat_disabled = ?, gender = ?';
    let params = [email || null, safeAvatar, safeTheme, safeLanguage, chatDisabled ? 1 : 0, safeGender];
    // Смена пароля отзывает все ДРУГИЕ сессии пользователя; текущая сессия
    // сохраняется (её версия обновится ниже), остальные получат 401
    const passwordChanged = Boolean(newPassword);
    try {
        if (newPassword) {
            query += ', password = ?';
            params.push(await bcrypt.hash(newPassword, conf.bcryptRounds));
            query += ', sess_ver = COALESCE(sess_ver, 0) + 1';
        }
    } catch (e) {
        return res.status(500).json({ error: i18n.t('server_error', lang) });
    }
    query += ' WHERE id = ?';
    params.push(req.session.userId);
    db.run(query, params, (err) => {
        if (!err) {
            req.session.avatar = safeAvatar;
            req.session.theme = safeTheme;
            req.session.language = safeLanguage;
            if (passwordChanged) {
                // Текущая сессия «перескакивает» на новую версию — остаётся живой
                req.session.sessVer = Number(req.session.sessVer || 0) + 1;
            }
            try {
                const ws = require('../websocket');
                ws.invalidateChatState(req.session.userId);
                ws.emitToUser(req.session.userId, 'sessionUpdate', {
                    avatar: safeAvatar,
                    theme: req.session.theme,
                    language: req.session.language
                });
            } catch(e) {}
            if (passwordChanged) {
                // Закрываем все WS-сокеты пользователя, включая текущий: клиенты
                // переподключатся автоматически, свежий хендшейк прочитает новую
                // sess_ver. Иначе «чужие» открытые сокеты жили бы до первого
                // HTTP-запроса (их HTTP-сессии отозваны, а WS — нет).
                revokeUserSessions(req.session.userId);
            }
        }
        res.json(err ? { error: i18n.t('saving_error', lang) } : {
            success: true, avatar: safeAvatar,
            theme: req.session.theme, language: req.session.language
        });
    });
});

module.exports = router;
