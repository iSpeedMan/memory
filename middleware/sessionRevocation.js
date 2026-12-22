'use strict';
const db = require('../db');
const logger = require('../utils/logger');
const i18n = require('../public/js/i18n.js');
const { getLang } = require('./auth');

/**
 * Отзыв сессий при смене пароля (users.sess_ver).
 *
 * Сессия хранит версию, зафиксированную в момент логина/регистрации
 * (req.session.sessVer). Сброс или смена пароля инкрементирует sess_ver
 * в БД — все сессии со старой версией отклоняются здесь: сессия
 * уничтожается, клиент получает 401.
 *
 * Совместимость с сессиями, созданными до появления поля: в них sessVer
 * отсутствует (undefined → 0), а sess_ver у пользователей по умолчанию 0 —
 * такие сессии остаются валидными, ложных логаутов при выкатке нет.
 *
 * Дополнительно (аудит 4, P2) проверяется список отзыва конкретных сессий
 * (revoked_sessions, ключ — SHA-256 от sessionID): логаут пишет туда хеш ДО
 * уничтожения сессии в сторе, поэтому даже если destroy в Redis упал,
 * украденная копия cookie отклоняется здесь же. Один запрос: LEFT JOIN
 * вместо двух походов в БД на каждый запрос.
 *
 * Сбой БД — fail-closed (аудит 3, P2): не можем подтвердить актуальность
 * сессии — не пускаем защищённый запрос. Это 503 (сбой сервера, операцию
 * можно повторить после восстановления БД), а не 401 (ошибка пользователя).
 * Раньше сбой пропускал запрос дальше (fail-open): механизм отзыва должен
 * работать предсказуемо, «не удалось проверить» ≠ «сессия валидна».
 */
function sessionRevocation(req, res, next) {
    if (!req.session || !req.session.userId) return next();
    const { hashSessionId } = require('../utils/helpers');
    db.get(
        'SELECT u.sess_ver AS sess_ver, r.session_hash AS revoked_hash' +
        ' FROM users u LEFT JOIN revoked_sessions r ON r.session_hash = ?' +
        ' WHERE u.id = ?',
        [hashSessionId(req.sessionID), req.session.userId],
        (err, row) => {
        if (err) {
            logger.warn({ err, userId: req.session.userId }, 'Session revocation check failed — failing closed');
            return res.status(503).json({ error: i18n.t('server_error', getLang(req)) });
        }
        // Пользователь удалён — сессия отозвана независимо от версии
        if (!row) {
            req.session.destroy(() => {
                res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
            });
            return;
        }
        // Сессия отозвана явно (логаут, даже если destroy в сторе не удался)
        if (row.revoked_hash) {
            req.session.destroy(() => {
                res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
            });
            return;
        }
        const current = Number(row.sess_ver || 0);
        if (Number(req.session.sessVer || 0) === current) return next();
        // Версия устарела — отзываем
        req.session.destroy(() => {
            res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
        });
    });
}

/**
 * Регистрация отзыва сессии в БД (аудит 4, P2). Вызывается логаутом ДО
 * destroy: если стор не сможет уничтожить сессию, список всё равно закроет
 * её для всех последующих запросов. Ошибка записи не прерывает логаут —
 * это defense-in-depth поверх стора, а не первичный механизм.
 */
function revokeSession(sessionId, cb) {
    const { hashSessionId } = require('../utils/helpers');
    const hash = hashSessionId(sessionId);
    if (!hash) { if (cb) cb(); return; }
    db.run(
        'INSERT IGNORE INTO revoked_sessions (session_hash, revoked_at) VALUES (?, ?)',
        [hash, Date.now()],
        (err) => { if (cb) cb(err); }
    );
}

/**
 * Чистка просроченных отзывов: cookie живёт 24 ч, отзыв старше 48 ч уже не
 * может встретиться валидной сессией. Вызывается шедулером (websocket/index.js).
 */
function pruneRevokedSessions() {
    return new Promise((resolve) => {
        db.run('DELETE FROM revoked_sessions WHERE revoked_at < ?', [Date.now() - 48 * 60 * 60 * 1000], (err) => {
            if (err) logger.warn({ err }, 'revoked_sessions prune failed');
            resolve();
        });
    });
}

/**
 * Принудительное закрытие всех открытых WebSocket-соединений пользователя.
 *
 * Вызывается после успешного UPDATE с инкрементом sess_ver (сброс пароля
 * по токену, смена пароля в профиле). HTTP-сессии со старой версией отзывает
 * sessionRevocation-мидлвара при следующем запросе, но уже открытые
 * WS-сокеты от HTTP-сессии не зависят — без этого вызова украденное
 * соединение продолжало бы жить до переподключения. Клиент переподключится
 * автоматически: новый хендшейк прочитает свежую sess_ver и пройдёт проверку.
 *
 * Импорт connections — ленивый, чтобы не тянуть websocket-граф в тесты
 * и избежать циклической зависимости при загрузке модулей.
 */
function revokeUserSessions(userId) {
    const { disconnectUser } = require('../websocket/state/connections');
    disconnectUser(userId);
}

module.exports = { sessionRevocation, revokeUserSessions, revokeSession, pruneRevokedSessions };
