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
 * Аудит 5, P1: handshake проверяет ТОТ ЖЕ список отзыва, что и HTTP
 * (revoked_sessions, ключ — SHA-256 от sessionID, один LEFT JOIN).
 * Открытые WS-сокеты не проходят HTTP-middleware, а украденная копия
 * cookie обязана отвергаться на новом handshake так же, как HTTP-запрос —
 * иначе logout с упавшим destroy оставлял коридор для нового WS.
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
    // sessionID нужен для точечного отзыва сокетов ЭТОЙ сессии при logout
    // (другие устройства пользователя не затрагиваются)
    const sessionId = socket.request.sessionID || session.id || null;
    const { hashSessionId } = require('../utils/helpers');
    db.get(
        'SELECT u.sess_ver AS sess_ver, r.session_hash AS revoked_hash' +
        ' FROM users u LEFT JOIN revoked_sessions r ON r.session_hash = ?' +
        ' WHERE u.id = ?',
        [hashSessionId(sessionId), session.userId],
        (err, row) => {
            if (err) {
                // Fail-closed: не можем подтвердить актуальность сессии — не пускаем
                logger.warn({ err, userId: session.userId }, 'WS handshake session check failed — rejecting');
                return cb(err);
            }
            // Пользователь удалён, версия сессии устарела (сброс/смена пароля)
            // или сессия отозвана явно (logout) — во всех случаях «revoked»
            if (!row || row.revoked_hash ||
                Number(session.sessVer || 0) !== Number(row.sess_ver || 0)) {
                return cb(null, { ok: false, reason: 'revoked' });
            }
            cb(null, {
                ok: true,
                userId: session.userId,
                sessVer: Number(row.sess_ver || 0),
                sessionId
            });
        }
    );
}

module.exports = { authenticateHandshake };
