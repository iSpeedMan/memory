const express = require('express');
const router = express.Router();
const { sendRequest, acceptRequest, declineRequest, removeFriend, getFriends, getPendingRequests, getOutgoingRequests, areFriends } = require('../services/friendsService');
const coinsService = require('../services/coinsService');
const dmService = require('../services/dmService');
const { getLang } = require('../middleware/auth');
const i18n = require('../public/js/i18n.js');
const { awardAchievement, checkGiftCount, checkFriendCount } = require('../services/achievementService');

function auth(req, res, next) {
    if (!req.session || !req.session.userId) return res.status(401).json({ error: i18n.t('not_authorized', getLang(req)) });
    next();
}

function notifyUser(userId, event, data) {
    try {
        const ws = require('../websocket');
        if (typeof ws.emitToUser === 'function') ws.emitToUser(userId, event, data);
    } catch (e) {}
}

router.get('/', auth, (req, res) => {
    getFriends(req.session.userId, (err, rows) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json(rows || []);
    });
});

router.get('/requests', auth, (req, res) => {
    getPendingRequests(req.session.userId, (err, rows) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json(rows || []);
    });
});

router.get('/requests/outgoing', auth, (req, res) => {
    getOutgoingRequests(req.session.userId, (err, rows) => {
        if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
        res.json(rows || []);
    });
});

router.post('/request', auth, (req, res) => {
    const username = (req.body.username || '').toString().trim().substring(0, 32);
    if (!username) return res.status(400).json({ error: i18n.t('user_not_found', getLang(req)) });
    sendRequest(req.session.userId, username, (result) => {
        if (result.error) return res.status(400).json({ error: i18n.t(result.error, getLang(req)) });
        notifyUser(result.addresseeId, 'friendRequest', {
            id: result.requestId,
            fromId: req.session.userId,
            fromUsername: req.session.username,
            fromAvatar: req.session.avatar || '😶'
        });
        res.json({ success: true });
    });
});

router.post('/accept/:requestId', auth, (req, res) => {
    const requestId = parseInt(req.params.requestId, 10);
    if (!requestId || isNaN(requestId)) return res.status(400).json({ error: i18n.t('invalid_request', getLang(req)) });
    acceptRequest(req.session.userId, requestId, (result) => {
        if (result.error) return res.status(400).json({ error: i18n.t(result.error, getLang(req)) });
        notifyUser(result.requesterId, 'friendAccepted', {
            byId: req.session.userId,
            byUsername: req.session.username,
            byAvatar: req.session.avatar || '😶'
        });
        // Социальные достижения: дружба появилась у ОБОИХ участников
        const io = req.app.get('io');
        awardAchievement(req.session.userId, 'first_friend', io);
        awardAchievement(result.requesterId, 'first_friend', io);
        checkFriendCount(req.session.userId, io);
        checkFriendCount(result.requesterId, io);
        res.json({ success: true });
    });
});

router.post('/decline/:requestId', auth, (req, res) => {
    const requestId = parseInt(req.params.requestId, 10);
    if (!requestId || isNaN(requestId)) return res.status(400).json({ error: i18n.t('invalid_request', getLang(req)) });
    declineRequest(req.session.userId, requestId, (result) => {
        if (result.error) return res.status(400).json({ error: i18n.t(result.error, getLang(req)) });
        res.json({ success: true });
    });
});

router.delete('/:friendId', auth, (req, res) => {
    const friendId = parseInt(req.params.friendId, 10);
    if (!friendId || isNaN(friendId)) return res.status(400).json({ error: i18n.t('invalid_request', getLang(req)) });
    removeFriend(req.session.userId, friendId, (result) => {
        if (result.error) return res.status(400).json({ error: i18n.t(result.error, getLang(req)) });
        res.json({ success: true });
    });
});

// Подарок монет другу: 1–1000 MC за раз, только принятая дружба, сам себе нельзя.
router.post('/gift', auth, (req, res) => {
    const friendId = parseInt(req.body.friendId, 10);
    const amount = parseInt(req.body.amount, 10);
    const message = (req.body.message || '').toString().trim().substring(0, 100);
    if (!friendId || isNaN(friendId) || friendId === req.session.userId) {
        return res.status(400).json({ error: i18n.t('gift_err_friend', getLang(req)) });
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000) {
        return res.status(400).json({ error: i18n.t('gift_err_amount', getLang(req)) });
    }
    areFriends(req.session.userId, friendId, (ok) => {
        if (!ok) return res.status(400).json({ error: i18n.t('gift_err_friend', getLang(req)) });
        coinsService.giftCoins(req.session.userId, friendId, amount, (err, result) => {
            if (err) return res.status(500).json({ error: i18n.t('database_error', getLang(req)) });
            if (!result || !result.ok) {
                return res.status(400).json({ error: i18n.t(result && result.reason === 'not_enough' ? 'gift_err_balance' : 'gift_err_amount', getLang(req)) });
            }
            notifyUser(friendId, 'coinsGift', {
                fromId: req.session.userId,
                fromName: req.session.username,
                fromAvatar: req.session.avatar || '😶',
                amount,
                message,
                coins: result.receiverCoins
            });
            notifyUser(req.session.userId, 'coinsUpdate', { coins: result.senderCoins, delta: -amount, reason: 'gift_out' });
            notifyUser(friendId, 'coinsUpdate', { coins: result.receiverCoins, delta: amount, reason: 'gift_in' });
            // Социальные достижения: отправитель и получатель подарка
            const io = req.app.get('io');
            awardAchievement(req.session.userId, 'first_gift', io);
            awardAchievement(friendId, 'pleasant_surprise', io);
            res.json({ success: true, coins: result.senderCoins });
            // Сервис-сообщение о подарке в личной переписке (персистентное).
            // Не критично для подарка: при ошибке просто пропускаем.
            // Callback dmService — одноаргументный: { error } | { success, messageId }.
            dmService.saveGiftNotice(req.session.userId, friendId, amount, message, (nRes) => {
                if (!nRes || nRes.error || !nRes.messageId) return;
                checkGiftCount(req.session.userId, io);
                const notice = {
                    id: nRes.messageId,
                    senderId: req.session.userId,
                    receiverId: friendId,
                    senderName: req.session.username,
                    senderAvatar: req.session.avatar || '😶',
                    content: JSON.stringify({ amount, message }),
                    sentAt: new Date().toISOString(),
                    kind: 'gift',
                    reply: null
                };
                notifyUser(friendId, 'dmMessage', notice);
                notifyUser(req.session.userId, 'dmSent', notice);
            });
        });
    });
});

module.exports = router;
