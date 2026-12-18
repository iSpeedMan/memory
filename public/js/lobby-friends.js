window.friendInvitedRooms = new Set();
window.invitedFriendId = null;

let friendsList = [];
let pendingRequests = [];
const dmUnreadMap = new Map();
const onlineFriendIds = new Set();
const inGameFriendIds = new Set();
let currentDmFriendId = null;
let friendsPanelOpen = false;

function openFriendsPanel() {
    const panel = document.getElementById('friendsModal');
    if (!panel) return;
    // Разрешение на системные уведомления — по жесту пользователя
    if (typeof window.requestNotifyPermission === 'function') window.requestNotifyPermission();
    panel.classList.remove('hidden');
    friendsPanelOpen = true;
    showFriendsList();
    loadFriends();
}

function closeFriendsPanel() {
    const panel = document.getElementById('friendsModal');
    if (panel) panel.classList.add('hidden');
    friendsPanelOpen = false;
    currentDmFriendId = null;
    showFriendsList();
}

const _friendsBtnEl = document.getElementById('friendsBtn');
if (_friendsBtnEl) _friendsBtnEl.onclick = () => {
    if (friendsPanelOpen) closeFriendsPanel();
    else openFriendsPanel();
};

const _closeFriendsBtnEl = document.getElementById('closeFriendsBtn');
if (_closeFriendsBtnEl) _closeFriendsBtnEl.onclick = closeFriendsPanel;

document.addEventListener('click', (e) => {
    if (!friendsPanelOpen) return;
    // Клик по элементу, уже удалённому из DOM (синхронная перерисовка внутри
    // панели: edit-in-place, confirm-кнопки), не считается внешним —
    // contains() для отсоединённого узла всегда false.
    if (!(e.target instanceof Node) || !e.target.isConnected) return;
    // Клик внутри открытой модалки поверх панели (подарок, профиль и т.п.)
    // — не внешний: панель не закрываем
    const overlay = (e.target.closest && e.target.closest('.metro-modal')) || null;
    if (overlay && !overlay.classList.contains('hidden')) return;
    const panel = document.getElementById('friendsModal');
    const btn = document.getElementById('friendsBtn');
    if (panel && btn && !panel.contains(e.target) && !btn.contains(e.target)) {
        closeFriendsPanel();
    }
}, { capture: false });

const _friendsModalEl = document.getElementById('friendsModal');
if (_friendsModalEl && typeof window.addSwipeClose === 'function') {
    window.addSwipeClose(_friendsModalEl, closeFriendsPanel);
}

function loadFriends() {
    fetch('/api/friends')
        .then(r => r.json())
        .then(data => {
            friendsList = Array.isArray(data) ? data : [];
            renderFriendsList();
            window.socket.emit('getFriendsOnlineStatus');
        }).catch(() => {});
    fetch('/api/friends/requests')
        .then(r => r.json())
        .then(data => {
            pendingRequests = Array.isArray(data) ? data.map(r => ({
                id: r.id,
                requester_name: r.requester_name,
                requester_avatar: r.requester_avatar
            })) : [];
            renderFriendsList();
            updateFriendsBadge();
        }).catch(() => {});
}

function updateFriendsBadge() {
    const badge = document.getElementById('friendsBadge');
    if (!badge) return;
    const total = pendingRequests.length + [...dmUnreadMap.values()].reduce((a, b) => a + b, 0);
    badge.textContent = total;
    badge.classList.toggle('hidden', total === 0);
}

function renderFriendsList() {
    const listEl = document.getElementById('friendsListEl');
    const reqEl = document.getElementById('requestsListEl');
    const reqSection = document.getElementById('requestsSection');
    if (!listEl) return;

    if (reqEl && reqSection) {
        if (pendingRequests.length === 0) {
            reqSection.classList.add('hidden');
            reqEl.innerHTML = '';
        } else {
            reqSection.classList.remove('hidden');
            reqEl.innerHTML = pendingRequests.map(r => {
                const frameClass = ['frame-silver','frame-gold','frame-neon','frame-champion','frame-ember'].includes(r.frame_class) ? r.frame_class : '';
                const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(r.name_color || '') ? r.name_color : '';
                const titleColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(r.title_color || '') ? r.title_color : '';
                const titleText = window.titleName ? window.titleName(r.title_key, r.title_label) : r.title_label;
                const title = titleText ? `<small class="friend-item-title" style="${titleColor ? `color:${titleColor}` : ''}">${window.escHtml(titleText)}</small>` : '';
                return `
                <div class="friend-item friend-request">
                    <div class="friend-item-top">
                        <span class="friend-item-avatar ${frameClass}">${window.escHtml(r.requester_avatar || '😶')}</span>
                        <span class="friend-item-name" style="${nameColor ? `color:${nameColor}` : ''}">${window.escHtml(r.requester_name || '?')}${title}</span>
                    </div>
                    <div class="friend-actions">
                        <button class="fr-btn fr-accept" data-req="${r.id}">${window.t('btn_accept')}</button>
                        <button class="fr-btn fr-decline" data-req="${r.id}">${window.t('btn_decline')}</button>
                    </div>
                </div>`;
            }).join('');
        }
    }

    if (friendsList.length === 0) {
        listEl.innerHTML = `<div class="friends-empty text-dim">${window.t('friends_empty')}</div>`;
    } else {
        listEl.innerHTML = friendsList.map(f => {
            const fid = f.friend_id;
            const fname = f.friend_name || '?';
            const favatar = f.friend_avatar || '😶';
            const unread = dmUnreadMap.get(fid) || 0;
            const badge = unread > 0 ? `<span class="dm-unread-badge">${unread}</span>` : '';
            const isOnline = onlineFriendIds.has(fid);
            const isInGame = inGameFriendIds.has(fid);
            const dotClass = isInGame ? 'ingame' : (isOnline ? '' : 'offline');
            const frameClass = ['frame-silver','frame-gold','frame-neon','frame-champion','frame-ember'].includes(f.frame_class) ? f.frame_class : '';
            const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(f.name_color || '') ? f.name_color : '';
            const titleColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(f.title_color || '') ? f.title_color : '';
            const titleText = window.titleName ? window.titleName(f.title_key, f.title_label) : f.title_label;
            const title = titleText ? `<small class="friend-item-title" style="${titleColor ? `color:${titleColor}` : ''}">${window.escHtml(titleText)}</small>` : '';
            // Серия побед 🔥N (от 2 подряд) рядом с ником друга
            const fStreak = Number(f.friend_streak) || 0;
            const streakBadge = fStreak >= 2
                ? `<span class="friend-streak-badge" title="${window.escHtml(window.t('streak_title') || 'Win streak')}">🔥${fStreak}</span>`
                : '';
            return `<div class="friend-item">
                <div class="friend-item-top">
                    <button class="fr-profile" data-username="${window.escHtml(fname)}" title="${window.t('view_profile') || 'View profile'}">
                        <span class="friend-item-avatar ${frameClass}">${window.escHtml(favatar)}</span>
                        <span class="friend-item-name" style="${nameColor ? `color:${nameColor}` : ''}">${window.escHtml(fname)}${title}${streakBadge}${badge}</span>
                    </button>
                    <span class="friend-online-dot ${dotClass}" title="${isInGame ? window.escHtml(window.t('status_in_game')) : (isOnline ? window.escHtml(window.t('status_online')) : window.escHtml(window.t('status_offline')))}"></span>
                </div>
                <div class="friend-actions">
                    <button class="fr-btn fr-dm" data-friend="${fid}" data-name="${window.escHtml(fname)}" data-avatar="${window.escHtml(favatar)}">${window.t('btn_open_dm')}</button>
                    <button class="fr-btn fr-invite" data-friend="${fid}" data-name="${window.escHtml(fname)}">${window.t('btn_invite_game')}</button>
                    <button class="fr-btn fr-remove" data-friend="${fid}" data-name="${window.escHtml(fname)}" title="${window.t('btn_remove_friend')}">✕</button>
                </div>
            </div>`;
        }).join('');
    }
    updateInviteSelect();
}

function updateInviteSelect() {
    const sel = document.getElementById('inviteFriendSelect');
    const row = document.getElementById('inviteFriendRow');
    if (!sel) return;
    if (friendsList.length === 0) { if (row) row.classList.add('hidden'); return; }
    if (row) row.classList.remove('hidden');
    const cur = sel.value;
    sel.innerHTML = `<option value="">${window.t('no_friends_to_invite')}</option>` +
        friendsList.map(f => `<option value="${f.friend_id}">${window.escHtml(f.friend_avatar || '😶')} ${window.escHtml(f.friend_name || '?')}</option>`).join('');
    if (cur && friendsList.some(f => String(f.friend_id) === cur)) sel.value = cur;
}

function showFriendsList() {
    const lv = document.getElementById('friendsListView');
    const dv = document.getElementById('friendsDmView');
    if (lv) lv.classList.remove('hidden');
    if (dv) dv.classList.add('hidden');
    currentDmFriendId = null;
}

function openDmChat(friendId, friendName, friendAvatar) {
    const lv = document.getElementById('friendsListView');
    const dv = document.getElementById('friendsDmView');
    const hdr = document.getElementById('dmChatHeader');
    const msgs = document.getElementById('dmMessages');
    if (!dv || !msgs) return;
    currentDmFriendId = friendId;
    _giftFriendName = friendName || '';
    _giftFriendAvatar = friendAvatar || '😶';
    dmUnreadMap.delete(friendId);
    updateFriendsBadge();
    if (friendsPanelOpen) renderFriendsList();
    if (lv) lv.classList.add('hidden');
    dv.classList.remove('hidden');
    if (hdr) hdr.textContent = `${friendAvatar} ${friendName}`;
    if (typeof _dmReplyBar !== 'undefined' && _dmReplyBar) _dmReplyBar.clear();
    if (window._dmTyping) window._dmTyping.hide();
    if (typeof _dmInput !== 'undefined' && _dmInput) {
        _dmInput.value = (() => { try { return localStorage.getItem('mm_draft_dm_' + friendId) || ''; } catch (_) { return ''; } })();
        updateDmCharCounter();
    }
    const h2h = document.getElementById('dmH2hBadge');
    if (h2h) h2h.classList.add('hidden');
    msgs.innerHTML = `<div class="dm-empty-hint text-dim">${window.t('dm_empty')}</div>`;
    window.socket.emit('getDmHistory', { friendId });
    window.socket.emit('getHeadToHead', { friendId });
}

function createDmMsgEl(msg, forceMine) {
    // Сервис-сообщение о подарке: центрированная строка вместо пузыря,
    // без действий и реакций
    if (msg.kind === 'gift') {
        let amount = 0, note = '';
        try {
            const p = JSON.parse(msg.content || '{}');
            amount = parseInt(p.amount, 10) || 0;
            note = (p.message || '').toString();
        } catch (_) {}
        const svc = document.createElement('div');
        svc.className = 'dm-service-msg';
        svc.dataset.ts = String(window.parseChatTs ? (window.parseChatTs(msg.sentAt) || '') : (msg.sentAt || ''));
        const label = (window.t('gift_dm_notice') || 'Gift from {name}: +{n} MC')
            .replace('{name}', window.escHtml(msg.senderName || ''))
            .replace('{n}', String(amount));
        svc.innerHTML = `<span class="dm-service-pill">🎁 ${label}` +
            (note ? ` <span class="dm-service-note">«${window.escHtml(note)}»</span>` : '') +
            `</span>`;
        return svc;
    }
    const isMine = forceMine !== undefined ? forceMine : (msg.senderId !== currentDmFriendId);
    const div = document.createElement('div');
    div.className = `dm-msg ${isMine ? 'dm-msg-mine' : 'dm-msg-theirs'}`;
    if (msg.id) div.dataset.dmMsgId = String(msg.id);
    div.dataset.ts = String(window.parseChatTs ? (window.parseChatTs(msg.sentAt) || '') : (msg.sentAt || ''));
    if (!isMine) {
        const senderBtn = document.createElement('button');
        senderBtn.className = 'dm-sender-btn';
        senderBtn.dataset.username = msg.senderName || '';
        const frameClass = ['frame-silver','frame-gold','frame-neon','frame-champion','frame-ember'].includes(msg.frameClass) ? msg.frameClass : '';
        const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(msg.nameColor || '') ? msg.nameColor : '';
        const titleColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(msg.titleColor || '') ? msg.titleColor : '';
        const avatar = document.createElement('span');
        avatar.className = `dm-sender-avatar ${frameClass}`;
        avatar.textContent = msg.senderAvatar || '😶';
        const name = document.createElement('span');
        name.className = 'dm-sender-name';
        if (nameColor) name.style.color = nameColor;
        name.textContent = msg.senderName || '';
        senderBtn.append(avatar, name);
        if (msg.titleLabel) {
            const title = document.createElement('small');
            title.className = 'dm-sender-title';
            if (titleColor) title.style.color = titleColor;
            title.textContent = msg.titleLabel;
            senderBtn.appendChild(title);
        }
        div.appendChild(senderBtn);
    }
    const bubble = document.createElement('div');
    bubble.className = 'dm-bubble';
    // Цитата (денормализована при отправке — исходное сообщение могло быть удалено)
    const replyHtml = (msg.reply && msg.reply.id)
        ? `<button type="button" class="chat-reply-quote" data-reply-id="${window.escHtml(msg.reply.id)}"><span class="chat-reply-quote-name">${window.escHtml(msg.reply.name || '')}</span><span class="chat-reply-quote-text">${window.escHtml(msg.reply.text || '')}</span></button>`
        : '';
    const editedTag = msg.edited
        ? ` <em class="chat-msg-edited">${window.t ? window.t('chat_edited') : '(edited)'}</em>` : '';
    // Галочка прочтения на своих сообщениях: ✓ отправлено, ✓✓ прочитано
    const readCheck = (isMine && msg.id)
        ? `<span class="dm-read-check${msg.isRead ? ' dm-read-yes' : ''}" title="${window.escHtml(msg.isRead ? (window.t ? window.t('dm_read_title') : 'Read') : (window.t ? window.t('dm_sent_title') : 'Sent'))}">${msg.isRead ? '✓✓' : '✓'}</span>`
        : '';
    bubble.innerHTML = replyHtml + `<span class="chat-msg-body">` + (typeof window.renderChatText === 'function'
        ? window.renderChatText(msg.content || '')
        : window.escHtml(msg.content || '')) + editedTag + `</span>` + readCheck;
    div.appendChild(bubble);
    if (msg.id) {
        // ↩ у всех, ✏️/🗑️ только у своих, 😊 реакции у всех
        const actions = document.createElement('div');
        actions.className = 'dm-msg-actions';
        actions.innerHTML = `<button class="chat-reply-btn" title="${window.t ? window.escHtml(window.t('chat_reply') || 'Reply') : 'Reply'}">↩</button>` +
            (isMine ? `<button class="dm-edit-btn" title="${window.t ? window.escHtml(window.t('chat_edit')) : 'Edit'}">✏️</button>` +
            `<button class="dm-delete-btn" title="${window.t ? window.escHtml(window.t('chat_delete')) : 'Delete'}">🗑️</button>` : '') +
            (typeof window.reactionBtnHtml === 'function' ? window.reactionBtnHtml() : '');
        div.appendChild(actions);
    }
    if (typeof window.initMessageReactions === 'function') window.initMessageReactions(div, msg.reactions);
    return div;
}

function appendDmMessage(msg, forceMine) {
    const msgs = document.getElementById('dmMessages');
    if (!msgs) return;
    const hint = msgs.querySelector('.dm-empty-hint');
    if (hint) hint.remove();
    msgs.appendChild(createDmMsgEl(msg, forceMine));
    rebuildDmDateDividers(msgs);
    msgs.scrollTop = msgs.scrollHeight;
}

// Разделители дат в переписке (сообщения несут dataset.ts)
function dmGetTs(el) {
    return (el.dataset && el.dataset.ts) ? (Number(el.dataset.ts) || window.parseChatTs(el.dataset.ts)) : null;
}
function rebuildDmDateDividers(msgs) {
    if (typeof window.rebuildChatDateDividers === 'function') window.rebuildChatDateDividers(msgs, dmGetTs);
}

function setupDmEditInPlace(msgEl) {
    const bubble = msgEl.querySelector('.dm-bubble');
    if (!bubble || msgEl.dataset.editing) return;
    msgEl.dataset.editing = '1';
    const origHtml = bubble.innerHTML;
    // Текст в .chat-msg-body — цитата в инпут не попадает
    const bodyEl = bubble.querySelector('.chat-msg-body') || bubble;
    const origText = bodyEl.textContent.trim()
        .replace(/[\u00a0]?\(edited\)$/, '').replace(/[\u00a0]?\(ред\.\)$/, '').trim();
    bubble.innerHTML = `<span class="chat-edit-row"><input class="chat-edit-input" value="${window.escHtml(origText)}" maxlength="500">` +
        `<span class="chat-edit-actions"><button class="chat-edit-save" title="${window.escHtml(window.t('btn_save'))}">✓</button>` +
        `<button class="chat-edit-cancel" title="${window.escHtml(window.t('btn_cancel'))}">✕</button></span></span>`;
    const input = bubble.querySelector('.chat-edit-input');
    if (input) { input.focus(); input.select(); }
    // stopPropagation обязателен: save/cancel синхронно перерисовывают bubble,
    // кнопка удаляется из DOM, и «отсоединённый» клик доходил до document-обработчика
    // закрытия панели (contains(detached) === false) — окно друзей закрывалось.
    function save(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        const newText = input ? input.value.trim() : '';
        if (newText && msgEl.dataset.dmMsgId) {
            window.socket.emit('editDm', { msgId: msgEl.dataset.dmMsgId, newContent: newText });
        }
        delete msgEl.dataset.editing;
        bubble.innerHTML = origHtml;
    }
    function cancel(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        delete msgEl.dataset.editing;
        bubble.innerHTML = origHtml;
    }
    bubble.querySelector('.chat-edit-save')?.addEventListener('click', save);
    bubble.querySelector('.chat-edit-cancel')?.addEventListener('click', cancel);
    if (input) input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
        if (e.key === 'Escape') cancel();
    });
}

window.socket.on('dmMessageEdited', (data) => {
    if (!data || !data.msgId) return;
    const msgEl = document.querySelector(`[data-dm-msg-id="${data.msgId}"]`);
    if (!msgEl) return;
    const bubble = msgEl.querySelector('.dm-bubble');
    if (bubble && !msgEl.dataset.editing) {
        const editedTag = ` <em class="chat-msg-edited">${window.t('chat_edited') || '(edited)'}</em>`;
        const body = bubble.querySelector('.chat-msg-body') || bubble;
        body.innerHTML = (typeof window.renderChatText === 'function'
            ? window.renderChatText(data.newContent || '')
            : window.escHtml(data.newContent || '')) + editedTag;
    }
});

window.socket.on('dmMessageDeleted', (data) => {
    if (!data || !data.msgId) return;
    const msgEl = document.querySelector(`[data-dm-msg-id="${data.msgId}"]`);
    if (msgEl) msgEl.remove();
});

document.addEventListener('click', (e) => {
    const senderBtn = e.target.closest('.dm-sender-btn');
    if (senderBtn && senderBtn.dataset.username) {
        if (typeof openPublicProfile === 'function') openPublicProfile(senderBtn.dataset.username);
        return;
    }
    const replyBtn = e.target.closest('.chat-reply-btn');
    if (replyBtn) {
        const msgEl = replyBtn.closest('[data-dm-msg-id]');
        if (msgEl && _dmReplyBar) {
            const nameEl = msgEl.querySelector('.dm-sender-name');
            const body = msgEl.querySelector('.chat-msg-body') || msgEl.querySelector('.dm-bubble');
            _dmReplyBar.set({
                id: msgEl.dataset.dmMsgId,
                name: nameEl ? nameEl.textContent : (window.currentUsername || ''),
                text: body ? body.textContent : ''
            });
        }
        return;
    }
    const quoteBtn = e.target.closest('.chat-reply-quote');
    if (quoteBtn) {
        const msgs = document.getElementById('dmMessages');
        const rid = quoteBtn.dataset.replyId;
        const target = (msgs && rid) ? msgs.querySelector(`[data-dm-msg-id="${CSS.escape(rid)}"]`) : null;
        if (target) {
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
            target.classList.remove('chat-flash');
            void target.offsetWidth;
            target.classList.add('chat-flash');
            setTimeout(() => target.classList.remove('chat-flash'), 1500);
        }
        return;
    }
    const delBtn = e.target.closest('.dm-delete-btn');
    if (delBtn) {
        const msgEl = delBtn.closest('[data-dm-msg-id]');
        if (msgEl && msgEl.dataset.dmMsgId) {
            window.socket.emit('deleteDm', { msgId: parseInt(msgEl.dataset.dmMsgId, 10) });
        }
        return;
    }
    const editBtn = e.target.closest('.dm-edit-btn');
    if (editBtn) {
        const msgEl = editBtn.closest('[data-dm-msg-id]');
        if (msgEl) setupDmEditInPlace(msgEl);
    }
});

window.socket.on('friendsOnlineStatus', (data) => {
    onlineFriendIds.clear();
    inGameFriendIds.clear();
    if (data && Array.isArray(data.onlineIds)) {
        data.onlineIds.forEach(id => onlineFriendIds.add(id));
    }
    if (data && Array.isArray(data.inGameIds)) {
        data.inGameIds.forEach(id => inGameFriendIds.add(id));
    }
    if (friendsPanelOpen) renderFriendsList();
});

window.socket.on('friendOnline', (data) => {
    if (!data || !data.userId) return;
    onlineFriendIds.add(data.userId);
    if (friendsPanelOpen) renderFriendsList();
});

window.socket.on('friendOffline', (data) => {
    if (!data || !data.userId) return;
    onlineFriendIds.delete(data.userId);
    inGameFriendIds.delete(data.userId);
    if (friendsPanelOpen) renderFriendsList();
});

window.socket.on('friendInGame', (data) => {
    if (!data || !data.userId) return;
    onlineFriendIds.add(data.userId);
    inGameFriendIds.add(data.userId);
    if (friendsPanelOpen) renderFriendsList();
});

window.socket.on('friendLeftGame', (data) => {
    if (!data || !data.userId) return;
    inGameFriendIds.delete(data.userId);
    if (friendsPanelOpen) renderFriendsList();
});

window.socket.on('friendRequest', (data) => {
    pendingRequests.push({ id: data.id, requester_name: data.fromUsername, requester_avatar: data.fromAvatar });
    updateFriendsBadge();
    if (friendsPanelOpen) renderFriendsList();
    if (typeof window.showToast === 'function') window.showToast(`👥 ${window.escHtml(data.fromUsername)} ${window.t('friend_request_received_short')}`);
});

window.socket.on('friendAccepted', (data) => {
    loadFriends();
    if (typeof window.showToast === 'function') window.showToast(`✅ ${window.t('friend_accepted').replace('{name}', data.byUsername)}`);
});

function updateFriendInviteNotice() {
    const notice = document.getElementById('friendInviteNotice');
    if (!notice) return;
    const count = window.friendInvitedRooms ? window.friendInvitedRooms.size : 0;
    if (count > 0) {
        notice.textContent = `🎮 ${window.t('friend_game_badge') || 'invited!'}`;
        notice.classList.remove('hidden');
    } else {
        notice.classList.add('hidden');
    }
}

window.socket.on('friendGameInvite', (data) => {
    window.friendInvitedRooms.add(data.roomId);
    if (typeof window.reRenderRooms === 'function') window.reRenderRooms();
    updateFriendInviteNotice();
    if (typeof window.showToast === 'function') window.showToast(`🎮 ${window.escHtml(data.fromAvatar)} ${window.escHtml(data.fromName)} ${window.t('friend_game_invite').replace('{name}', '').trim()}`);
    // Вкладка в фоне — системное уведомление
    if (typeof window.showPageNotification === 'function') {
        window.showPageNotification(data.fromName || 'Metro Memory', (window.t('friend_game_invite') || '').replace('{name}', '').trim());
    }
    setTimeout(() => {
        window.friendInvitedRooms.delete(data.roomId);
        if (typeof window.reRenderRooms === 'function') window.reRenderRooms();
        updateFriendInviteNotice();
    }, 60000);
});

window.socket.on('dmMessage', (msg) => {
    const isOpen = friendsPanelOpen && currentDmFriendId === msg.senderId;
    // Звук входящего личного сообщения
    if (typeof window.playMsgSound === 'function') window.playMsgSound();
    // Подарок: дружелюбный текст вместо JSON-содержимого
    let giftText = null;
    if (msg.kind === 'gift') {
        let amount = 0, note = '';
        try {
            const p = JSON.parse(msg.content || '{}');
            amount = parseInt(p.amount, 10) || 0;
            note = (p.message || '').toString();
        } catch (_) {}
        giftText = `🎁 ${window.t('gift_toast_from') || 'Gift from'} ${msg.senderName || ''}: +${amount} MC` +
            (note ? ` — «${note.substring(0, 60)}»` : '');
    }
    if (isOpen) {
        appendDmMessage(msg, false);
        window.socket.emit('markDmRead', { friendId: msg.senderId });
    } else {
        dmUnreadMap.set(msg.senderId, (dmUnreadMap.get(msg.senderId) || 0) + 1);
        updateFriendsBadge();
        if (friendsPanelOpen) renderFriendsList();
        if (typeof window.showToast === 'function') {
            window.showToast(giftText || `💬 ${window.escHtml(msg.senderName)}: ${window.escHtml(msg.content.substring(0, 50))}`);
        }
        // Вкладка в фоне — системное уведомление
        if (typeof window.showPageNotification === 'function') {
            window.showPageNotification(msg.senderName || 'Metro Memory', giftText || (msg.content || '').substring(0, 80));
        }
    }
});

window.socket.on('dmSent', (msg) => {
    // receiverId есть у сервис-сообщений (подарок): не рисуем в чужом диалоге
    if (currentDmFriendId !== null && (!msg.receiverId || msg.receiverId === currentDmFriendId)) {
        appendDmMessage(msg, true);
    }
});

let _dmHasMore = false;

// Кнопка «Загрузить ещё» вверху переписки (видна, если есть более старые)
function updateDmLoadMore(msgs) {
    let btn = msgs.querySelector('.dm-load-more');
    if (_dmHasMore) {
        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'dm-load-more';
            btn.textContent = window.t('dm_load_more') || 'Load more';
            btn.addEventListener('click', () => {
                if (currentDmFriendId === null) return;
                const first = msgs.querySelector('[data-dm-msg-id]');
                const before = first ? parseInt(first.dataset.dmMsgId, 10) : NaN;
                if (before) window.socket.emit('getDmHistory', { friendId: currentDmFriendId, before });
            });
            msgs.insertBefore(btn, msgs.firstChild);
        }
    } else if (btn) {
        btn.remove();
    }
}

window.socket.on('dmHistory', (data) => {
    const msgs = document.getElementById('dmMessages');
    if (!msgs || currentDmFriendId !== data.friendId) return;
    if (window._dmTyping) window._dmTyping.hide();
    const older = !!data.older;
    const list = data.messages || [];
    _dmHasMore = !!data.hasMore;
    const oldBtn = msgs.querySelector('.dm-load-more');
    if (oldBtn) oldBtn.remove();
    if (!older) {
        msgs.innerHTML = '';
        if (!list.length) {
            msgs.innerHTML = `<div class="dm-empty-hint text-dim">${window.t('dm_empty')}</div>`;
            updateDmLoadMore(msgs);
            return;
        }
        list.forEach(msg => appendDmMessage(msg));
    } else {
        // Догружаем старые сверху, сохраняя позицию вьюпорта
        const prevHeight = msgs.scrollHeight;
        const frag = document.createDocumentFragment();
        list.forEach(msg => frag.appendChild(createDmMsgEl(msg)));
        msgs.insertBefore(frag, msgs.firstChild);
        msgs.scrollTop += (msgs.scrollHeight - prevHeight);
        rebuildDmDateDividers(msgs); // даты пересчитываются по всем сообщениям
    }
    updateDmLoadMore(msgs);
});

// Автор увидел мои сообщения: апгрейдим галочки ✓ → ✓✓
window.socket.on('dmRead', (data) => {
    if (!data || !Array.isArray(data.ids)) return;
    data.ids.forEach(id => {
        const el = document.querySelector(`[data-dm-msg-id="${CSS.escape(String(id))}"] .dm-read-check`);
        if (el) {
            el.classList.add('dm-read-yes');
            el.textContent = '✓✓';
        }
    });
});

// Друг набирает сообщение
window.socket.on('dmTyping', (data) => {
    if (!data || friendsPanelOpen !== true || currentDmFriendId !== data.from) return;
    if (window._dmTyping) window._dmTyping.show(data.name);
});

// Реакции в DM: ретрансляция приходит обоим (включая отправителя — его
// другие вкладки), применяем тоггл по нику. Элементы есть только у
// открытого диалога — если сообщение не в DOM, молча пропускаем.
window.socket.on('dmReaction', (data) => {
    if (!data || !data.msgId || !data.emoji) return;
    const el = document.querySelector(`.dm-msg[data-dm-msg-id="${CSS.escape(String(data.msgId))}"]`);
    if (el && typeof window.applyChatReaction === 'function') {
        window.applyChatReaction(el, data.emoji, data.username, data.reactions);
    }
});

// Делегирование кликов по реакциям в DM (кнопка 😊 и чипы)
const _dmMsgsBox = document.getElementById('dmMessages');
if (_dmMsgsBox) {
    _dmMsgsBox.addEventListener('click', (e) => {
        const reactBtn = e.target.closest('.chat-react-btn');
        if (reactBtn) {
            const msgEl = reactBtn.closest('.dm-msg');
            if (msgEl && msgEl.dataset.dmMsgId && currentDmFriendId !== null) {
                window.openReactionPicker(reactBtn, (emoji) => {
                    window.socket.emit('dmReaction', { msgId: msgEl.dataset.dmMsgId, friendId: currentDmFriendId, emoji });
                });
            }
            return;
        }
        const chip = e.target.closest('.chat-react-chip');
        if (chip) {
            const msgEl = chip.closest('.dm-msg');
            if (msgEl && msgEl.dataset.dmMsgId && chip.dataset.emoji && currentDmFriendId !== null) {
                window.socket.emit('dmReaction', { msgId: msgEl.dataset.dmMsgId, friendId: currentDmFriendId, emoji: chip.dataset.emoji });
            }
        }
    });
}

window.socket.on('headToHead', (data) => {
    if (!data || currentDmFriendId !== data.friendId) return;
    const badge = document.getElementById('dmH2hBadge');
    if (!badge) return;
    if (!data.total) { badge.classList.add('hidden'); return; }
    const draws = data.draws ? ` (${data.draws}🤝)` : '';
    badge.textContent = `⚔ ${data.wins}:${data.losses}${draws}`;
    badge.title = window.t('h2h_label') || 'Head-to-Head';
    badge.classList.remove('hidden');
});

window.socket.on('dmError', (data) => {
    if (typeof window.showToast === 'function') window.showToast(window.t(data.error) || data.error);
});

const _friendsListEl = document.getElementById('friendsListEl');
if (_friendsListEl) {
    _friendsListEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        if (btn.classList.contains('fr-profile')) {
            e.stopPropagation();
            if (typeof openPublicProfile === 'function') openPublicProfile(btn.dataset.username);
        } else if (btn.classList.contains('fr-invite')) {
            const fid = parseInt(btn.dataset.friend, 10);
            window.invitedFriendId = fid;
            const sel = document.getElementById('inviteFriendSelect');
            if (sel) sel.value = String(fid);
            closeFriendsPanel();
            if (typeof window.openStartGameModal === 'function') window.openStartGameModal('pvp');
            if (typeof window.showToast === 'function') window.showToast(`${window.t('invited_friend')}${btn.dataset.name}`);
        } else if (btn.classList.contains('fr-dm')) {
            e.stopPropagation();
            openDmChat(parseInt(btn.dataset.friend, 10), btn.dataset.name, btn.dataset.avatar);
        } else if (btn.classList.contains('fr-remove')) {
            e.stopPropagation();
            const fid = parseInt(btn.dataset.friend, 10);
            const fname = btn.dataset.name || '?';
            const actionsEl = btn.closest('.friend-actions');
            if (!actionsEl) return;
            actionsEl.dataset.confirmFid = fid;
            actionsEl.innerHTML = `
                <span class="fr-confirm-label">${window.t('confirm_remove_friend').replace('{name}', window.escHtml(fname))}</span>
                <button class="fr-btn fr-confirm-yes" data-friend="${fid}">✓</button>
                <button class="fr-btn fr-confirm-no">✕</button>`;
        } else if (btn.classList.contains('fr-confirm-yes')) {
            e.stopPropagation();
            const fid = parseInt(btn.dataset.friend, 10);
            fetch(`/api/friends/${fid}`, { method: 'DELETE' }).then(() => loadFriends()).catch(() => {});
        } else if (btn.classList.contains('fr-confirm-no')) {
            e.stopPropagation();
            renderFriendsList();
        }
    });
}

const _requestsListEl = document.getElementById('requestsListEl');
if (_requestsListEl) {
    _requestsListEl.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        const rid = parseInt(btn.dataset.req, 10);
        const isAccept = btn.classList.contains('fr-accept');
        const url = isAccept ? `/api/friends/accept/${rid}` : `/api/friends/decline/${rid}`;
        fetch(url, { method: 'POST' })
            .then(() => {
                pendingRequests = pendingRequests.filter(r => r.id !== rid);
                renderFriendsList(); updateFriendsBadge();
                if (isAccept) loadFriends();
            }).catch(() => {});
    });
}

const _addFriendForm = document.getElementById('addFriendForm');
const _addFriendInput = document.getElementById('addFriendInput');
const _addFriendMsg = document.getElementById('addFriendMsg');
if (_addFriendForm) {
    _addFriendForm.onsubmit = (e) => {
        e.preventDefault();
        const username = (_addFriendInput ? _addFriendInput.value : '').trim();
        if (!username) return;
        fetch('/api/friends/request', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username })
        }).then(r => r.json()).then(data => {
            if (_addFriendMsg) {
                _addFriendMsg.textContent = data.error ? (window.t(data.error) || data.error) : window.t('friend_request_sent');
                _addFriendMsg.className = `add-friend-msg ${data.error ? 'error' : 'success'}`;
            }
            if (!data.error && _addFriendInput) _addFriendInput.value = '';
            setTimeout(() => { if (_addFriendMsg) _addFriendMsg.textContent = ''; }, 3000);
        }).catch(() => {});
    };
}

const _dmBackBtn = document.getElementById('dmBackBtn');
if (_dmBackBtn) _dmBackBtn.onclick = showFriendsList;

const _dmInput = document.getElementById('dmInput');
const _dmSendBtn = document.getElementById('dmSendBtn');
const _dmCharCounter = document.getElementById('dmCharCounter');
// Полоска «Ответ: …» над полем ввода DM
const _dmReplyBar = (typeof window.setupReplyBar === 'function') ? window.setupReplyBar(_dmInput) : null;
// «Печатает…» — сразу под лентой сообщений
{
    const dmBox = document.getElementById('dmMessages');
    if (dmBox && typeof window.createTypingIndicator === 'function') {
        window._dmTyping = window.createTypingIndicator();
        dmBox.insertAdjacentElement('afterend', window._dmTyping.el);
    }
}
function updateDmCharCounter() {
    if (!_dmInput || !_dmCharCounter) return;
    const len = _dmInput.value.length;
    if (len > 400) {
        _dmCharCounter.textContent = `${len}/500`;
        _dmCharCounter.classList.toggle('dm-char-warn', len >= 480);
        _dmCharCounter.classList.remove('hidden');
    } else {
        _dmCharCounter.classList.add('hidden');
    }
}
// Не чаще раза в 2 секунды
let _lastDmTypingSent = 0;
if (_dmInput) {
    _dmInput.addEventListener('input', () => {
        if (currentDmFriendId !== null) {
            try { localStorage.setItem('mm_draft_dm_' + currentDmFriendId, _dmInput.value); } catch (_) {}
        }
        updateDmCharCounter();
        const now = Date.now();
        if (currentDmFriendId === null || now - _lastDmTypingSent < 2000) return;
        _lastDmTypingSent = now;
        window.socket.emit('dmTyping', { friendId: currentDmFriendId });
    });
}
function sendDm() {
    if (!_dmInput || currentDmFriendId === null) return;
    const content = _dmInput.value.trim();
    if (!content) return;
    const replyTo = _dmReplyBar ? _dmReplyBar.get() : null;
    window.socket.emit('sendDm', replyTo
        ? { receiverId: currentDmFriendId, content, replyTo }
        : { receiverId: currentDmFriendId, content });
    _dmInput.value = '';
    try { localStorage.removeItem('mm_draft_dm_' + currentDmFriendId); } catch (_) {}
    updateDmCharCounter();
    if (_dmReplyBar) _dmReplyBar.clear();
}
if (_dmSendBtn) _dmSendBtn.onclick = sendDm;
if (_dmInput && typeof window.setupMentionInput === 'function') window.setupMentionInput(_dmInput);
if (_dmInput) _dmInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendDm(); }
});

// ==================== GIFT COINS (подарок монет другу) ====================
let _giftFriendName = '';
let _giftFriendAvatar = '😶';

function openGiftModal() {
    if (currentDmFriendId === null) return;
    const modal = document.getElementById('giftModal');
    if (!modal) return;
    const label = document.getElementById('giftFriendLabel');
    const hint = document.getElementById('giftBalanceHint');
    const err = document.getElementById('giftError');
    const amountEl = document.getElementById('giftAmount');
    const msgEl = document.getElementById('giftMessage');
    if (label) label.textContent = `${_giftFriendAvatar} ${_giftFriendName}`;
    if (hint) hint.textContent = `🪙 ${window._myCoins || 0} MC`;
    if (err) { err.classList.add('hidden'); err.textContent = ''; }
    if (amountEl) amountEl.value = '50';
    if (msgEl) msgEl.value = '';
    modal.classList.remove('hidden');
    window.modalPush('giftModal', closeGiftModal);
    if (amountEl) { amountEl.focus(); amountEl.select(); }
}

function closeGiftModal() {
    const modal = document.getElementById('giftModal');
    if (modal) modal.classList.add('hidden');
    window.modalPop('giftModal');
}

async function sendGift() {
    if (currentDmFriendId === null) return;
    const amountEl = document.getElementById('giftAmount');
    const msgEl = document.getElementById('giftMessage');
    const err = document.getElementById('giftError');
    const btn = document.getElementById('giftSendBtn');
    const amount = parseInt(amountEl ? amountEl.value : '', 10);
    const showErr = (key) => {
        if (err) { err.textContent = window.t(key) || key; err.classList.remove('hidden'); }
    };
    if (!Number.isInteger(amount) || amount < 1 || amount > 1000) return showErr('gift_err_amount');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/friends/gift', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ friendId: currentDmFriendId, amount, message: msgEl ? msgEl.value.trim() : '' })
        });
        const data = await res.json().catch(() => ({}));
        if (data && data.success) {
            if (typeof window.updateCoinsDisplay === 'function' && typeof data.coins === 'number') window.updateCoinsDisplay(data.coins);
            if (typeof window.showToast === 'function') window.showToast(`🎁 ${window.t('gift_sent_toast') || 'Gift sent'}`);
            closeGiftModal();
        } else {
            // error приходит с сервера уже локализованным
            const errMsg = (data && data.error) ? data.error : (window.t('gift_err_amount') || 'Error');
            if (err) { err.textContent = errMsg; err.classList.remove('hidden'); }
        }
    } catch (_) {
        showErr('database_error');
    } finally {
        if (btn) btn.disabled = false;
    }
}

const _giftOpenBtn = document.getElementById('dmGiftBtn');
if (_giftOpenBtn) _giftOpenBtn.onclick = openGiftModal;
const _giftSendBtn = document.getElementById('giftSendBtn');
if (_giftSendBtn) _giftSendBtn.onclick = sendGift;
const _giftCancelBtn = document.getElementById('giftCancelBtn');
if (_giftCancelBtn) _giftCancelBtn.onclick = closeGiftModal;

// Подарок получен: весь UX (тост, звук, бейдж непрочитанных, системное
// уведомление, сервис-строка в чате) обрабатывает слушатель dmMessage
// для сообщений kind='gift' — здесь дублировать нечего.

const _inviteSel = document.getElementById('inviteFriendSelect');
if (_inviteSel) _inviteSel.onchange = function() {
    const val = parseInt(this.value, 10);
    window.invitedFriendId = (this.value && !isNaN(val)) ? val : null;
};

window.reRenderRooms = function() { if (typeof renderRooms === 'function') renderRooms(); };
