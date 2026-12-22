'use strict';
const db = require('../db');
const logger = require('../utils/logger');

/**
 * Авторизация WebSocket-хендшейка (аудит 3, P1): проверка сессии ВЫНЕСЕНА
 * в io.use()-middleware, ДО регистрации игровых обработчиков и join'ов.
 *
 * Раньше проверка sess_ver выполнялась уже внутри обработчика connection:
 * socket.join и хендлеры регистрировались сразу, а решение об отключении
 * приходило асинхронно — при задержке или сбое БД соединение успевало
 * принимать события, а ошибка БД вообще оставляла сокет жить (fail-open).
 *
 * Контракт:
 *   cb(null, { ok: true,  userId, sessVer, sessionId }) — пропустить;
 *   cb(null, { ok: false, reason: 'unauthorized' | 'revoked' }) — отклонить;
 *   cb(err) — сбой БД: соединение ОТКЛОНЯЕТСЯ (fail-closed), а не пускается
 *   без проверки. Клиент переподключится сам, когда БД ответит.
 */
function authenticateHandshake(socket, cb) {
    const session = socket.request && socket.request.session;
    if (!session || !session.userId) {
        return cb(null, { ok: false, reason: 'unauthorized' });
    }
    db.get('SELECT sess_ver FROM users WHERE id = ?', [session.userId], (err, row) => {
        if (err) {
            // Fail-closed: не можем подтвердить актуальность сессии — не пускаем
            logger.warn({ err, userId: session.userId }, 'WS handshake session check failed — rejecting');
            return cb(err);
        }
        // Пользователь удалён или версия сессии устарела (сброс/смена пароля)
        if (!row || Number(session.sessVer || 0) !== Number(row.sess_ver || 0)) {
            return cb(null, { ok: false, reason: 'revoked' });
        }
        // sessionID нужен для точечного отзыва сокетов ЭТОЙ сессии при logout
        // (другие устройства пользователя не затрагиваются)
        cb(null, {
            ok: true,
            userId: session.userId,
            sessVer: Number(row.sess_ver || 0),
            sessionId: socket.request.sessionID || session.id || null
        });
    });
}

module.exports = { authenticateHandshake };
