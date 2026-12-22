'use strict';
const db = require('../db');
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
 * Сбой БД не рвёт существующие сессии: запрос продолжается и упадёт ниже,
 * если БД действительно недоступна.
 */
function sessionRevocation(req, res, next) {
    if (!req.session || !req.session.userId) return next();
    db.get('SELECT sess_ver FROM users WHERE id = ?', [req.session.userId], (err, row) => {
        if (err) return next();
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

module.exports = { sessionRevocation };
