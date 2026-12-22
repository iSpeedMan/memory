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
 * Сбой БД — fail-closed (аудит 3, P2): не можем подтвердить актуальность
 * сессии — не пускаем защищённый запрос. Это 503 (сбой сервера, операцию
 * можно повторить после восстановления БД), а не 401 (ошибка пользователя).
 * Раньше сбой пропускал запрос дальше (fail-open): механизм отзыва должен
 * работать предсказуемо, «не удалось проверить» ≠ «сессия валидна».
 */
function sessionRevocation(req, res, next) {
    if (!req.session || !req.session.userId) return next();
    db.get('SELECT sess_ver FROM users WHERE id = ?', [req.session.userId], (err, row) => {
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
        const current = Number(row.sess_ver || 0);
        if (Number(req.session.sessVer || 0) === current) return next();
        // Версия устарела — отзываем
        req.session.destroy(() => {
            res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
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

module.exports = { sessionRevocation, revokeUserSessions };
