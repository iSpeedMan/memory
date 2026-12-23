const { saveMessage, getHistory, markRead, editMessage, deleteMessage } = require('../../services/dmService');
const { areFriends: checkFriends } = require('../../services/friendsService');
const { getHeadToHead } = require('../../services/gameHistory');
const { wsRateLimit } = require('../../middleware/wsRateLimit');
const { hit } = require('../../utils/rateStore');
const { emitToUser, getIo } = require('../state/connections');
const { getPlayerGameCosmetics } = require('../../services/shopService');
const { awardAchievement } = require('../../services/achievementService');
const db = require('../../db');

const DM_RATE_MS = 1000;

// Цитата в DM: проверяем, что сообщение существует и принадлежит этой переписке.
// Храним денормализованный сниппет — исходное сообщение можно удалить.
function validateDmReply(replyTo, userId, friendId, cb) {
    if (replyTo === undefined || replyTo === null || replyTo === '') return cb(null);
    const id = parseInt(replyTo, 10);
    if (!id || isNaN(id)) return cb(null);
    db.get(
        `SELECT dm.content, u.username
         FROM direct_messages dm
         JOIN users u ON u.id = dm.sender_id
         WHERE dm.id = ? AND ((dm.sender_id = ? AND dm.receiver_id = ?) OR (dm.sender_id = ? AND dm.receiver_id = ?))`,
        [id, userId, friendId, friendId, userId],
        (err, row) => {
            if (err || !row) return cb(null);
            cb({ replyTo: id, replyName: row.username || '', replyText: (row.content || '').substring(0, 120) });
        }
    );
}

function getCosmetics(userId) {
    return new Promise(resolve => {
        getPlayerGameCosmetics(userId, (_err, cosmetics) => resolve(cosmetics || {}));
    });
}

function setupDmHandlers(socket, session) {
    socket.on('sendDm', async (data) => {
        if (!data || typeof data !== 'object') return;
        const content = (data.content || '').toString().trim().substring(0, 500);
        const receiverId = parseInt(data.receiverId, 10);
        if (!content || !receiverId || isNaN(receiverId) || receiverId === session.userId) return;
        if (!(await hit('dm', String(session.userId), DM_RATE_MS, 1))) {
            socket.emit('dmError', { error: 'dm_too_fast' });
            return;
        }
        checkFriends(session.userId, receiverId, async (ok) => {
            if (!ok) return;
            // Аудит WS-sweep (P3): секундный лимит не мешает долговременному
            // флуду (3600 сообщений/час в одну таблицу). Суточный потолок
            // на отправителя — 500 DM, окно в общем Redis-сторе.
            if (!(await hit('dm_daily', String(session.userId), 24 * 60 * 60 * 1000, 500))) {
                socket.emit('dmError', { error: 'dm_daily_limit' });
                return;
            }
            validateDmReply(data.replyTo, session.userId, receiverId, (answer) => {
                const reply = answer ? { id: answer.replyTo, name: answer.replyName, text: answer.replyText } : null;
                saveMessage(session.userId, receiverId, content, async (result) => {
                    if (result.error) return;
                    const cosmetics = await getCosmetics(session.userId);
                    const msg = {
                        id: result.messageId, senderId: session.userId,
                        senderName: session.username, senderAvatar: session.avatar || '😶',
                        frameClass: cosmetics.frameClass || null,
                        titleLabel: cosmetics.titleLabel || null,
                        titleColor: cosmetics.titleColor || null,
                        nameColor: cosmetics.nameColor || null,
                        content: result.content, sentAt: new Date().toISOString(),
                        reply
                    };
                    socket.emit('dmSent', msg);
                    emitToUser(receiverId, 'dmMessage', msg);
                    // Социальное достижение: первое личное сообщение другу
                    awardAchievement(session.userId, 'pen_pal', getIo());
                }, answer);
            });
        });
    });

    socket.on('getDmHistory', async (data) => {
        if (!(await wsRateLimit(session.userId, 'getDmHistory', 12, 10000))) return;
        if (!data || typeof data !== 'object') return;
        const friendId = parseInt(data.friendId, 10);
        if (!friendId || isNaN(friendId)) return;
        // before — курсор пагинации «загрузить ещё» (сообщения старее этого id)
        const before = parseInt(data.before, 10);
        const beforeId = (Number.isInteger(before) && before > 0) ? before : 0;
        checkFriends(session.userId, friendId, (ok) => {
            if (!ok) return;
            getHistory(session.userId, friendId, 50, async (err, messages, hasMore) => {
                if (err) return;
                const senderIds = [...new Set((messages || []).map(message => Number(message.senderId)).filter(Number.isFinite))];
                const cosmeticsByUser = new Map(await Promise.all(senderIds.map(async senderId => [senderId, await getCosmetics(senderId)])));
                const decorated = (messages || []).map(message => ({
                    ...message,
                    ...(cosmeticsByUser.get(Number(message.senderId)) || {}),
                }));
                socket.emit('dmHistory', { friendId, messages: decorated, older: beforeId > 0, hasMore: !!hasMore });
                if (!beforeId) markRead(session.userId, friendId, (err, ids) => {
                    // Открыл переписку — автору сообщений летят галочки «прочитано»
                    if (!err && ids && ids.length) emitToUser(friendId, 'dmRead', { by: session.userId, ids });
                });
            }, beforeId || undefined);
        });
    });

    socket.on('markDmRead', async (data) => {
        if (!(await wsRateLimit(session.userId, 'markDmRead', 10))) return;
        if (!data || typeof data !== 'object') return;
        const friendId = parseInt(data.friendId, 10);
        if (!friendId || isNaN(friendId)) return;
        // Аудит WS-sweep (P3): консистентность с getDmHistory/dmTyping —
        // операции над перепиской только для актуальных друзей; у экс-друга
        // не остаётся канала нотификаций dmRead по старым сообщениям
        checkFriends(session.userId, friendId, (ok) => {
            if (!ok) return;
            markRead(session.userId, friendId, (err, ids) => {
                if (!err && ids && ids.length) emitToUser(friendId, 'dmRead', { by: session.userId, ids });
            });
        });
    });

    // Индикатор набора текста: ретранслируем только другу (валидация дружбы)
    socket.on('dmTyping', async (data) => {
        if (!(await wsRateLimit(session.userId, 'dmTyping', 4, 3000))) return;
        if (!data || typeof data !== 'object') return;
        const friendId = parseInt(data.friendId, 10);
        if (!friendId || isNaN(friendId)) return;
        checkFriends(session.userId, friendId, (ok) => {
            if (!ok) return;
            emitToUser(friendId, 'dmTyping', { from: session.userId, name: session.username });
        });
    });

    // Реакции на сообщения DM (живые, в БД не хранятся).
    // Ретранслируем обоим: эхо отправителю нужно, чтобы его другие вкладки
    // и он сам получили единое состояние (клиент не применяет локально).
    const DM_REACTION_EMOJIS = ['👍', '❤️', '😂', '🔥'];
    socket.on('dmReaction', async (data) => {
        if (!(await wsRateLimit(session.userId, 'dmReaction', 10, 5000))) return;
        if (!data || typeof data !== 'object') return;
        const friendId = parseInt(data.friendId, 10);
        const msgId = parseInt(data.msgId, 10);
        const emoji = DM_REACTION_EMOJIS.includes(data.emoji) ? data.emoji : '';
        if (!friendId || isNaN(friendId) || !msgId || !emoji) return;
        checkFriends(session.userId, friendId, (ok) => {
            if (!ok) return;
            // Аудит 7 (security), P3: реакция валидна только для сообщения
            // ИМЕННО этой переписки — иначе модифицированный клиент смог бы
            // ретранслировать реакцию с произвольным msgId в UI другого чата.
            db.get(
                'SELECT 1 FROM direct_messages WHERE id = ? AND ((sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?))',
                [msgId, session.userId, friendId, friendId, session.userId],
                (err, row) => {
                    if (err || !row) return;
                    const payload = { msgId, emoji, username: session.username || '', from: session.userId };
                    emitToUser(friendId, 'dmReaction', payload);
                    socket.emit('dmReaction', payload);
                }
            );
        });
    });

    socket.on('editDm', async (data) => {
        if (!(await wsRateLimit(session.userId, 'editDm', 10, 10000))) return;
        if (!data || !data.msgId || typeof data.newContent !== 'string') return;
        const msgId = parseInt(data.msgId, 10);
        if (isNaN(msgId)) return;
        editMessage(msgId, session.userId, data.newContent, (err, result) => {
            if (err || !result || !result.success) return;
            socket.emit('dmMessageEdited', { msgId, newContent: result.content });
            if (result.receiverId) emitToUser(result.receiverId, 'dmMessageEdited', { msgId, newContent: result.content });
        });
    });

    socket.on('deleteDm', async (data) => {
        if (!(await wsRateLimit(session.userId, 'deleteDm', 5, 10000))) return;
        if (!data || !data.msgId) return;
        const msgId = parseInt(data.msgId, 10);
        if (isNaN(msgId)) return;
        deleteMessage(msgId, session.userId, (err, deleted, receiverId) => {
            if (!deleted) return;
            socket.emit('dmMessageDeleted', { msgId });
            if (receiverId) emitToUser(receiverId, 'dmMessageDeleted', { msgId });
        });
    });

    // Личные встречи с другом (PvP): счёт побед/поражений/ничьих
    socket.on('getHeadToHead', async (data) => {
        if (!(await wsRateLimit(session.userId, 'getHeadToHead', 5, 10000))) return;
        if (!data || typeof data !== 'object') return;
        const friendId = parseInt(data.friendId, 10);
        if (!friendId || isNaN(friendId) || friendId === session.userId) return;
        checkFriends(session.userId, friendId, (ok) => {
            if (!ok) return;
            getHeadToHead(session.userId, friendId, (err, stats) => {
                if (err || !stats) return;
                socket.emit('headToHead', { friendId, ...stats });
            });
        });
    });
}

module.exports = { setupDmHandlers };
