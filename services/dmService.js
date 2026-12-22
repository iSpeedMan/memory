const db = require('../db');

const MAX_DM_LENGTH = 500;
const MAX_REPLY_SNIPPET = 120;

// answer: { replyTo, replyName, replyText } — денормализованная цитата
// (исходное сообщение может быть удалено, цитата остаётся читаемой)
function saveMessage(senderId, receiverId, content, callback, answer) {
    const safe = (content || '').toString().trim().substring(0, MAX_DM_LENGTH);
    if (!safe) return callback({ error: 'empty_message' });
    const reply = (answer && Number.isInteger(answer.replyTo) && answer.replyTo > 0)
        ? [answer.replyTo,
           (answer.replyName || '').toString().substring(0, 64),
           (answer.replyText || '').toString().substring(0, MAX_REPLY_SNIPPET)]
        : [null, null, null];
    db.run(
        `INSERT INTO direct_messages (sender_id, receiver_id, content, reply_to, reply_name, reply_text)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [senderId, receiverId, safe, ...reply],
        function(err) {
            if (err) return callback({ error: 'database_error' });
            callback({ success: true, messageId: this.lastID, content: safe });
        }
    );
}

function getHistory(userId1, userId2, limit, callback, beforeId) {
    const n = (Number.isInteger(limit) && limit > 0) ? Math.min(limit, 100) : 50;
    // beforeId — курсор «загрузить ещё»: сообщения старее указанного id
    const params = [userId1, userId2, userId2, userId1];
    // OR обязательно в скобках: AND связывает крепче OR, и без скобок курсор
    // «dm.id < beforeId» применялся бы только ко второй ветке — сообщения
    // первого направления попадали в страницы повторно (дубли при листании).
    let where = `WHERE ((dm.sender_id = ? AND dm.receiver_id = ?) OR (dm.sender_id = ? AND dm.receiver_id = ?))`;
    if (Number.isInteger(beforeId) && beforeId > 0) {
        where += ' AND dm.id < ?';
        params.push(beforeId);
    }
    params.push(n + 1); // берём на 1 больше, чтобы узнать, есть ли ещё
    db.all(
        `SELECT dm.id AS id,
                dm.sender_id AS senderId,
                dm.receiver_id AS receiverId,
                dm.content,
                dm.sent_at AS sentAt,
                dm.is_read AS isRead,
                dm.edited AS edited,
                dm.kind AS kind,
                dm.reply_to AS replyTo,
                dm.reply_name AS replyName,
                dm.reply_text AS replyText,
                u.username AS senderName,
                u.avatar AS senderAvatar
         FROM direct_messages dm
         JOIN users u ON u.id = dm.sender_id
         ${where}
         ORDER BY dm.id DESC LIMIT ?`,
        params,
        (err, rows) => {
            if (err) return callback(err, []);
            const list = (rows || []);
            const hasMore = list.length > n;
            if (hasMore) list.length = n;
            callback(null, list.reverse(), hasMore);
        }
    );
}

// Возвращает список id, которые были переведены в «прочитано» —
// sender'у отправляется событие dmRead (галочки ✓✓ на его сообщениях)
function markRead(readerId, senderId, callback) {
    db.all(
        `SELECT id FROM direct_messages WHERE receiver_id = ? AND sender_id = ? AND is_read = 0`,
        [readerId, senderId],
        (err, rows) => {
            const ids = (err ? [] : (rows || []).map(r => r.id));
            if (err || !ids.length) { if (callback) callback(err, ids); return; }
            db.run(
                `UPDATE direct_messages SET is_read = 1 WHERE receiver_id = ? AND sender_id = ? AND is_read = 0`,
                [readerId, senderId],
                (err2) => { if (callback) callback(err2, ids); }
            );
        }
    );
}

function getUnreadCounts(userId, callback) {
    db.all(
        `SELECT sender_id, COUNT(*) AS cnt
         FROM direct_messages
         WHERE receiver_id = ? AND is_read = 0
         GROUP BY sender_id`,
        [userId],
        (err, rows) => callback(err, rows || [])
    );
}

function editMessage(messageId, senderId, newContent, callback) {
    const safe = (newContent || '').toString().trim().substring(0, MAX_DM_LENGTH);
    if (!safe) return callback({ error: 'empty_message' });
    db.get('SELECT sender_id, receiver_id FROM direct_messages WHERE id = ?', [messageId], (err, row) => {
        if (err || !row) return callback({ error: 'database_error' });
        if (row.sender_id !== senderId) return callback({ error: 'not_allowed' });
        db.run('UPDATE direct_messages SET content = ?, edited = 1 WHERE id = ?', [safe, messageId], function(err2) {
            if (err2) return callback({ error: 'database_error' });
            callback({ success: true, content: safe, receiverId: row.receiver_id });
        });
    });
}

function deleteMessage(messageId, senderId, callback) {
    db.get('SELECT sender_id, receiver_id FROM direct_messages WHERE id = ?', [messageId], (err, row) => {
        if (err || !row) return callback(null, false, null);
        if (row.sender_id !== senderId) return callback(null, false, null);
        db.run('DELETE FROM direct_messages WHERE id = ?', [messageId], function(err2) {
            callback(err2, !err2, row.receiver_id);
        });
    });
}

// Сервис-сообщение о подарке в переписке: kind='gift', content = JSON {amount, message}.
// Хранится как обычное DM (учитывается в непрочитанных получателя), но клиент
// рисует его центрированной строкой без кнопок.
function saveGiftNotice(senderId, receiverId, amount, message, callback) {
    const amt = parseInt(amount, 10);
    if (!amt || amt < 1) return callback({ error: 'bad_amount' });
    const note = (message || '').toString().trim().substring(0, 100);
    db.run(
        `INSERT INTO direct_messages (sender_id, receiver_id, content, kind) VALUES (?, ?, ?, 'gift')`,
        [senderId, receiverId, JSON.stringify({ amount: amt, message: note })],
        function (err) {
            if (err) return callback({ error: 'database_error' });
            callback({ success: true, messageId: this.lastID });
        }
    );
}

module.exports = { saveMessage, getHistory, markRead, getUnreadCounts, editMessage, deleteMessage, saveGiftNotice };
