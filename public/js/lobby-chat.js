// ==================== CHAT SHARED UTILITIES ====================
window.knownUsers = [];

window.renderChatText = function(text) {
    // Спойлеры разбираем первыми, чтобы ссылка внутри спойлера
    // не ломала разметку (внутри спойлера остаётся просто текст)
    const segments = String(text).split(/(\|\|[\s\S]*?\|\|)/g);
    const known = window.knownUsers;
    return segments.map(seg => {
        if (/^\|\|[\s\S]*\|\|$/.test(seg)) {
            return `<span class="chat-spoiler">${window.escHtml(seg.slice(2, -2))}</span>`;
        }
        let safe = window.escHtml(seg);
        if (known && known.length > 0) {
            safe = safe.replace(/@([\w-]{1,32})/g, (m, name) => {
                const isKnown = known.some(u => u.toLowerCase() === name.toLowerCase());
                return isKnown ? `<span class="chat-mention">${m}</span>` : m;
            });
        }
        // Кликабельные ссылки (текст уже экранирован — кавычек/скобок вида <>"' нет)
        safe = safe.replace(/https?:\/\/[^\s]+/gi, (m) => {
            let url = m, trail = '';
            const tail = url.match(/[.,;:!?)\]]+$/);
            if (tail) { trail = tail[0]; url = url.slice(0, -trail.length); }
            return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="chat-link">${url}</a>${trail}`;
        });
        return safe;
    }).join('');
};

window.setupMentionInput = function(inputEl) {
    const dropdown = document.getElementById('mentionDropdown');
    if (!inputEl || !dropdown) return;

    inputEl.addEventListener('input', () => {
        const val = inputEl.value;
        const pos = inputEl.selectionStart != null ? inputEl.selectionStart : val.length;
        const before = val.slice(0, pos);
        const match = before.match(/@([\w-]*)$/);
        if (!match) { dropdown.classList.add('hidden'); return; }
        const query = match[1].toLowerCase();
        const self = (window.currentUsername || '').toLowerCase();
        const filtered = (window.knownUsers || [])
            .filter(u => u.toLowerCase().startsWith(query) && u.toLowerCase() !== self)
            .slice(0, 6);
        if (!filtered.length) { dropdown.classList.add('hidden'); return; }
        dropdown.innerHTML = filtered.map(u =>
            `<div class="mention-option" data-name="${window.escHtml(u)}" role="option">@${window.escHtml(u)}</div>`
        ).join('');
        const rect = inputEl.getBoundingClientRect();
        dropdown.style.left = rect.left + 'px';
        dropdown.style.width = Math.max(180, rect.width) + 'px';
        dropdown.style.bottom = (window.innerHeight - rect.top + 6) + 'px';
        dropdown.style.top = 'auto';
        dropdown.classList.remove('hidden');
    });

    dropdown.addEventListener('mousedown', (e) => {
        const opt = e.target.closest('.mention-option');
        if (!opt) return;
        e.preventDefault();
        const name = opt.dataset.name;
        const val = inputEl.value;
        const pos = inputEl.selectionStart != null ? inputEl.selectionStart : val.length;
        const before = val.slice(0, pos);
        const newBefore = before.replace(/@[\w-]*$/, `@${name} `);
        inputEl.value = newBefore + val.slice(pos);
        inputEl.focus();
        dropdown.classList.add('hidden');
    });

    inputEl.addEventListener('blur', () => setTimeout(() => dropdown.classList.add('hidden'), 150));
    inputEl.addEventListener('keydown', (e) => {
        if (!dropdown.classList.contains('hidden') && (e.key === 'Escape' || e.key === 'Tab')) {
            dropdown.classList.add('hidden');
        }
    });
};

// ==================== CHAT MESSAGE BUILDER ====================
window.buildChatMsg = function(msg) {
    const el = document.createElement('div');
    el.className = 'chat-message';
    if (msg.id) el.dataset.msgId = msg.id;
    if (msg.userId) el.dataset.userId = String(msg.userId);
    el.dataset.username = msg.username || '';
    const isSelf = msg.username === window.currentUsername;
    if (isSelf) el.classList.add('chat-msg-self');
    const canDelete = isSelf || window.isAdmin;
    const canEdit = isSelf;
    // ↩ у всех, ✏️ только у своих, 🗑️ у своих и админа
    const replyBtn = msg.id
        ? `<button class="chat-reply-btn" title="${window.escHtml(window.t('chat_reply') || 'Reply')}">↩</button>` : '';
    const editBtn = (canEdit && msg.id)
        ? `<button class="chat-edit-btn" title="${window.t('chat_edit') || 'Edit'}">✏️</button>` : '';
    const delBtn = (canDelete && msg.id)
        ? `<button class="chat-delete-btn" title="${window.t('chat_delete') || 'Delete'}">🗑️</button>` : '';
    const actionsHtml = `<div class="chat-msg-actions">${replyBtn}${editBtn}${delBtn}${msg.id ? window.reactionBtnHtml() : ''}</div>`;
    // Цитата (денормализована на сервере — исходное сообщение могло быть удалено)
    const replyHtml = (msg.reply && msg.reply.id)
        ? `<button type="button" class="chat-reply-quote" data-reply-id="${window.escHtml(msg.reply.id)}"><span class="chat-reply-quote-name">${window.escHtml(msg.reply.name || '')}</span><span class="chat-reply-quote-text">${window.escHtml(msg.reply.text || '')}</span></button>`
        : '';
    const editedTag = msg.edited
        ? ` <em class="chat-msg-edited">${window.t('chat_edited') || '(edited)'}</em>` : '';
    const frameClass = ['frame-silver','frame-gold','frame-neon','frame-champion','frame-ember'].includes(msg.frameClass) ? msg.frameClass : '';
    const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(msg.nameColor || '') ? msg.nameColor : '';
    const titleColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(msg.titleColor || '') ? msg.titleColor : '';
    const titleHtml = typeof msg.titleLabel === 'string' && msg.titleLabel
        ? `<span class="chat-msg-title" style="${titleColor ? `color:${titleColor}` : ''}">${window.escHtml(msg.titleLabel)}</span>`
        : '';
    el.innerHTML = `<button class="chat-profile-btn" data-username="${window.escHtml(msg.username || '')}" title="${window.t('view_profile') || 'Profile'}"><span class="chat-msg-avatar ${frameClass}">${window.escHtml(msg.avatar || '😶')}</span><span class="chat-msg-name" style="${nameColor ? `color:${nameColor}` : ''}">${window.escHtml(msg.username || '')}${titleHtml}</span></button><span class="chat-msg-text">${replyHtml}<span class="chat-msg-body">${window.renderChatText(msg.text || '')}${editedTag}</span></span>${actionsHtml}`;
    el.dataset.ts = String(window.parseChatTs ? (window.parseChatTs(msg.ts) || '') : (msg.ts || ''));
    if (typeof window.initMessageReactions === 'function') window.initMessageReactions(el, msg.reactions);
    return el;
};

// ==================== CHAT CONTAINER EVENT DELEGATION ====================
function setupChatEditInPlace(msgEl, socket) {
    const textEl = msgEl.querySelector('.chat-msg-text');
    if (!textEl || msgEl.dataset.editing) return;
    msgEl.dataset.editing = '1';
    const origHtml = textEl.innerHTML;
    // Текст лежит в .chat-msg-body (рядом может быть цитата — её в инпут не включаем)
    const bodyEl = textEl.querySelector('.chat-msg-body') || textEl;
    const origText = bodyEl.textContent.trim().replace(/[\u00a0]?\(edited\)$/, '').replace(/[\u00a0]?\(ред\.\)$/, '').trim();
    // Обёртка .chat-edit-row держит инпут и кнопки в одной компактной строке:
    // без неё width:100% у инпута переносил кнопки ✓/✕ на отдельную строку
    textEl.innerHTML = `<span class="chat-edit-row"><input class="chat-edit-input" value="${window.escHtml(origText)}" maxlength="100"><span class="chat-edit-actions"><button class="chat-edit-save" title="${window.escHtml(window.t('btn_save'))}">✓</button><button class="chat-edit-cancel" title="${window.escHtml(window.t('btn_cancel'))}">✕</button></span></span>`;
    const input = textEl.querySelector('.chat-edit-input');
    if (input) { input.focus(); input.select(); }

    // stopPropagation: save/cancel синхронно перерисовывают текст сообщения,
    // кнопка удаляется из DOM, и «отсоединённый» клик не должен доходить
    // до document-обработчиков (закрытие панелей и т.п.)
    function save(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        const newText = input ? input.value.trim() : '';
        if (newText && msgEl.dataset.msgId) {
            socket.emit('editChatMessage', { msgId: msgEl.dataset.msgId, newText });
        }
        delete msgEl.dataset.editing;
        textEl.innerHTML = origHtml;
    }
    function cancel(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        delete msgEl.dataset.editing;
        textEl.innerHTML = origHtml;
    }

    textEl.querySelector('.chat-edit-save')?.addEventListener('click', save);
    textEl.querySelector('.chat-edit-cancel')?.addEventListener('click', cancel);
    if (input) input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); save(); }
        if (e.key === 'Escape') cancel();
    });
}

window.setupChatDelegation = function(containerId) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.addEventListener('click', (e) => {
        const profileBtn = e.target.closest('.chat-profile-btn');
        if (profileBtn) {
            const username = profileBtn.dataset.username;
            if (username && typeof openPublicProfile === 'function') openPublicProfile(username);
            return;
        }
        const replyBtn = e.target.closest('.chat-reply-btn');
        if (replyBtn) {
            const msgEl = replyBtn.closest('.chat-message');
            const bar = container._replyBar;
            if (msgEl && msgEl.dataset.msgId && bar) {
                const body = msgEl.querySelector('.chat-msg-body') || msgEl.querySelector('.chat-msg-text');
                bar.set({ id: msgEl.dataset.msgId, name: msgEl.dataset.username || '', text: body ? body.textContent : '' });
            }
            return;
        }
        const quoteBtn = e.target.closest('.chat-reply-quote');
        if (quoteBtn) {
            const rid = quoteBtn.dataset.replyId;
            const target = rid ? container.querySelector(`.chat-message[data-msg-id="${CSS.escape(rid)}"]`) : null;
            if (target) {
                target.scrollIntoView({ block: 'center', behavior: 'smooth' });
                target.classList.remove('chat-flash');
                void target.offsetWidth; // перезапуск анимации
                target.classList.add('chat-flash');
                setTimeout(() => target.classList.remove('chat-flash'), 1500);
            }
            return;
        }
        const delBtn = e.target.closest('.chat-delete-btn');
        if (delBtn) {
            const msgEl = delBtn.closest('.chat-message');
            if (msgEl && msgEl.dataset.msgId) {
                window.socket.emit('deleteChatMessage', { msgId: msgEl.dataset.msgId });
            }
            return;
        }
        const editBtn = e.target.closest('.chat-edit-btn');
        if (editBtn) {
            const msgEl = editBtn.closest('.chat-message');
            if (msgEl) setupChatEditInPlace(msgEl, window.socket);
        }
    });
    // Кнопка 😊 и чипы реакций — общая логика для лобби и игрового чата
    if (typeof window.setupChatReactionDelegation === 'function') {
        window.setupChatReactionDelegation(container);
    }
};

// ==================== LOBBY CHAT ====================
// getTs для разделителей дат: только у сообщений есть dataset.ts
function lobbyChatGetTs(el) {
    return (el.dataset && el.dataset.ts) ? Number(el.dataset.ts) || window.parseChatTs(el.dataset.ts) : null;
}

function addLobbyChatMessage(msg) {
    const container = document.getElementById('lobbyChatMessages');
    if (!container) return;
    const el = window.buildChatMsg(msg);
    container.appendChild(el);
    while (container.children.length > 30) container.removeChild(container.firstChild);
    window.rebuildChatDateDividers(container, lobbyChatGetTs);
    container.scrollTop = container.scrollHeight;
}

// ==================== LOBBY CHAT UNREAD ====================
// Непрочитанные глобального чата: сообщения, пришедшие, пока чат не виден
// (лобби скрыто — игра/комната, вкладка в фоне, на мобильных модалка закрыта).
// Храним id непрочитанных в localStorage — состояние переживает перезагрузку.
const LOBBY_UNREAD_KEY = 'mm_lobby_unread_ids';
let lobbyUnreadIds = [];
try {
    const saved = JSON.parse(localStorage.getItem(LOBBY_UNREAD_KEY) || '[]');
    if (Array.isArray(saved)) lobbyUnreadIds = saved.map(String).slice(-20);
} catch (_) { lobbyUnreadIds = []; }

function isLobbyChatVisible() {
    const lobbyScreen = document.getElementById('lobbyScreen');
    if (!lobbyScreen || lobbyScreen.classList.contains('hidden')) return false;
    if (document.hidden) return false;
    const wrapper = document.getElementById('lobbyChatWrapper');
    if (wrapper) {
        const cs = getComputedStyle(wrapper);
        if (cs.display === 'none') return false; // мобильный: модалка чата закрыта
        if (cs.position === 'fixed' && !wrapper.classList.contains('show-modal')) return false;
    }
    return true;
}

function persistLobbyUnread() {
    try {
        if (lobbyUnreadIds.length) localStorage.setItem(LOBBY_UNREAD_KEY, JSON.stringify(lobbyUnreadIds.slice(-20)));
        else localStorage.removeItem(LOBBY_UNREAD_KEY);
    } catch (_) {}
}

function updateLobbyChatUnread() {
    const container = document.getElementById('lobbyChatMessages');
    if (container) container.classList.toggle('lobby-chat-unread', lobbyUnreadIds.length > 0);
}

// Разделитель «Новые сообщения» перед первым непрочитанным
function ensureLobbyDivider() {
    const container = document.getElementById('lobbyChatMessages');
    if (!container) return;
    let divider = document.getElementById('lobbyUnreadDivider');
    if (!lobbyUnreadIds.length) { if (divider) divider.remove(); return; }
    if (!divider) {
        divider = document.createElement('div');
        divider.id = 'lobbyUnreadDivider';
        divider.className = 'chat-unread-divider';
        divider.innerHTML = `<span class="chat-unread-divider-label">${window.escHtml(window.t ? window.t('chat_unread_divider') : 'New')}</span>`;
    }
    const idSet = new Set(lobbyUnreadIds);
    let anchor = null;
    for (const child of container.children) {
        if (child.id === 'lobbyUnreadDivider') continue;
        if (child.dataset && child.dataset.msgId && idSet.has(child.dataset.msgId)) { anchor = child; break; }
    }
    if (anchor) container.insertBefore(divider, anchor);
    else if (container.firstChild) container.insertBefore(divider, container.firstChild);
    else container.appendChild(divider);
}

function markLobbyChatRead() {
    if (!lobbyUnreadIds.length) return;
    lobbyUnreadIds = [];
    persistLobbyUnread();
    updateLobbyChatUnread();
    const divider = document.getElementById('lobbyUnreadDivider');
    if (divider) divider.remove();
}
window.markLobbyChatRead = markLobbyChatRead;

// Восстанавливаем подсветку после перезагрузки страницы
updateLobbyChatUnread();

window.socket.on('chatMessage', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    addLobbyChatMessage(msg); // копим последние 30 даже когда чат не виден
    // Звук при упоминании @я (только чужие сообщения)
    const self = (window.currentUsername || '').toLowerCase();
    const isSelf = self && String(msg.username || '').toLowerCase() === self;
    if (!isSelf && self && typeof msg.text === 'string' && msg.text.toLowerCase().includes('@' + self)) {
        window.playMsgSound();
    }
    if (isLobbyChatVisible()) {
        markLobbyChatRead(); // лента на автопрокрутке показывает последнее — прочитано
    } else {
        if (msg.id) lobbyUnreadIds.push(String(msg.id));
        persistLobbyUnread();
        updateLobbyChatUnread();
        ensureLobbyDivider();
    }
});

window.socket.on('chatHistory', (data) => {
    const lobbyScreen = document.getElementById('lobbyScreen');
    if (lobbyScreen && !lobbyScreen.classList.contains('hidden')) {
        const container = document.getElementById('lobbyChatMessages');
        if (container) {
            container.innerHTML = '';
            (data.messages || []).forEach(msg => addLobbyChatMessage(msg));
            ensureLobbyDivider(); // разделитель непрочитанных после перезагрузки
        }
    }
});

window.socket.on('chatMessageDeleted', (data) => {
    if (!data || !data.msgId) return;
    document.querySelectorAll(`.chat-message[data-msg-id="${CSS.escape(data.msgId)}"]`).forEach(el => el.remove());
});

window.socket.on('chatMessageEdited', (data) => {
    if (!data || !data.msgId) return;
    document.querySelectorAll(`.chat-message[data-msg-id="${CSS.escape(data.msgId)}"]`).forEach(el => {
        const textEl = el.querySelector('.chat-msg-text');
        if (textEl && !el.dataset.editing) {
            const editedTag = ` <em class="chat-msg-edited">${window.t('chat_edited') || '(edited)'}</em>`;
            const body = textEl.querySelector('.chat-msg-body') || textEl;
            body.innerHTML = window.renderChatText(data.newText || '') + editedTag;
        }
    });
});

// Реакции чата: сервер возвращает полностью состояние сообщения.
// Один слушатель на оба контейнера (лобби и игровой чат) — msgId уникален.
window.socket.on('chatReaction', (data) => {
    if (!data || !data.msgId || !data.emoji) return;
    document.querySelectorAll(`.chat-message[data-msg-id="${CSS.escape(data.msgId)}"]`).forEach(el => {
        if (typeof window.applyChatReaction === 'function') {
            window.applyChatReaction(el, data.emoji, data.username, data.reactions);
        }
    });
});

window.socket.on('usersList', (data) => {
    window.knownUsers = data.users || [];
});

function sendLobbyChat() {
    const input = document.getElementById('lobbyChatInput');
    if (!input) return;
    const text = input.value.trim();
    if (!text) return;
    const box = document.getElementById('lobbyChatMessages');
    const bar = box ? box._replyBar : null;
    const replyTo = bar ? bar.get() : null;
    window.socket.emit('sendChat', replyTo ? { text, replyTo } : { text });
    input.value = '';
    try { localStorage.removeItem(LOBBY_DRAFT_KEY); } catch (_) {}
    if (bar) bar.clear();
    markLobbyChatRead(); // ответил — значит прочитал
}

const lobbyChatSend = document.getElementById('lobbyChatSend');
const lobbyChatInput = document.getElementById('lobbyChatInput');
const LOBBY_DRAFT_KEY = 'mm_draft_lobby';
if (lobbyChatSend) lobbyChatSend.onclick = sendLobbyChat;
if (lobbyChatInput) {
    // Черновик: недописанное сообщение переживает перезагрузку страницы
    try { lobbyChatInput.value = localStorage.getItem(LOBBY_DRAFT_KEY) || ''; } catch (_) {}
    lobbyChatInput.addEventListener('input', () => {
        try { localStorage.setItem(LOBBY_DRAFT_KEY, lobbyChatInput.value); } catch (_) {}
    });
    lobbyChatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendLobbyChat(); });
    lobbyChatInput.addEventListener('focus', markLobbyChatRead);
    window.setupMentionInput(lobbyChatInput);
}

window.setupChatDelegation('lobbyChatMessages');

// Прочтение по действию пользователя: прокрутил до низа или кликнул по ленте
const lobbyChatBox = document.getElementById('lobbyChatMessages');
if (lobbyChatBox) {
    lobbyChatBox._replyBar = window.setupReplyBar(lobbyChatInput);
    lobbyChatBox.addEventListener('scroll', () => {
        if (lobbyChatBox.scrollTop + lobbyChatBox.clientHeight >= lobbyChatBox.scrollHeight - 24) markLobbyChatRead();
    });
    lobbyChatBox.addEventListener('click', markLobbyChatRead);
}

// ==================== MOBILE CHAT MODAL ====================
const chatToggleBtn = document.getElementById('chatToggleBtn');
const lobbyChatWrapper = document.getElementById('lobbyChatWrapper');
const closeChatBtn = document.getElementById('closeChatBtn');

function closeLobbyChat() {
    if (lobbyChatWrapper) lobbyChatWrapper.classList.remove('show-modal');
    window.modalPop('lobbyChat');
}

if (chatToggleBtn && lobbyChatWrapper) {
    chatToggleBtn.addEventListener('click', () => {
        lobbyChatWrapper.classList.add('show-modal');
        window.modalPush('lobbyChat', closeLobbyChat);
        const container = document.getElementById('lobbyChatMessages');
        if (container) container.scrollTop = container.scrollHeight;
        markLobbyChatRead(); // открыл чат — прочитал
    });
}
if (closeChatBtn) closeChatBtn.addEventListener('click', closeLobbyChat);
if (lobbyChatWrapper) window.addSwipeClose(lobbyChatWrapper, closeLobbyChat);

window.socket.on('connect', () => {
    const lobbyScreen = document.getElementById('lobbyScreen');
    if (lobbyScreen && !lobbyScreen.classList.contains('hidden')) {
        window.socket.emit('getChatHistory', {});
    }
    window.socket.emit('getUsersList');
});

// ==================== CHAT MUTE EVENTS ====================
function showChatMuteToast(msg) {
    let toast = document.getElementById('chatMuteToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'chatMuteToast';
        toast.className = 'chat-mute-toast';
        document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add('visible');
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(() => toast.classList.remove('visible'), 4000);
}
window.showChatMuteToast = showChatMuteToast;

window.socket.on('chatMuted', (data) => {
    const remaining = data.remainingMinutes || '?';
    const msg = data.isBanned
        ? window.t('chat_muted_banned')
        : window.t('chat_muted_status').replace('{min}', remaining);
    showChatMuteToast(msg);
    const input = document.getElementById('lobbyChatInput');
    if (input) input.disabled = true;
    const notice = document.getElementById('lobbyChatMutedNotice');
    if (notice) { notice.textContent = msg; notice.classList.remove('hidden'); }
});

window.socket.on('chatUnmuted', () => {
    const input = document.getElementById('lobbyChatInput');
    if (input) input.disabled = false;
    const notice = document.getElementById('lobbyChatMutedNotice');
    if (notice) notice.classList.add('hidden');
    showChatMuteToast(window.t('chat_unmuted'));
});

window.socket.on('chatWarning', (data) => {
    const v = data.violations || 0, max = data.maxBeforeBan || 6;
    showChatMuteToast(`${window.t('chat_muted_warning')} (${v}/${max})`);
});

// ==================== SERVER INFO (ANNOUNCEMENTS) ====================
const _infoBtn = document.getElementById('infoBtn');
const _serverInfoModal = document.getElementById('serverInfoModal');
const _serverInfoContent = document.getElementById('serverInfoContent');
const _infoBadge = document.getElementById('infoBadge');
const _closeServerInfoBtn = document.getElementById('closeServerInfoBtn');

const INFO_SEEN_LS = 'metro_info_seen_ids';
const LEGACY_INFO_SEEN_LS = 'metro_info_seen_ts';

function _getSeenAnnouncementIds() {
    try {
        const raw = localStorage.getItem(INFO_SEEN_LS);
        const ids = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(ids) ? ids.map(id => String(id)) : []);
    } catch (_) {
        return new Set();
    }
}

function _saveSeenAnnouncementIds(ids) {
    try {
        localStorage.setItem(INFO_SEEN_LS, JSON.stringify([...ids]));
    } catch (_) {}
}

function _markCurrentAnnouncementsSeen() {
    const ids = _getSeenAnnouncementIds();
    _currentAnnouncements.forEach(ann => {
        if (ann && ann.id !== undefined && ann.id !== null) ids.add(String(ann.id));
    });
    _saveSeenAnnouncementIds(ids);
}

// ==================== УВЕДОМЛЕНИЕ О ПРОШЕДШЕМ СБРОСЕ РЕЙТИНГА ====================
// Сервер присылает дату последнего выполненного сброса (lastRatingReset в
// /api/admin/announcements/public). Карточка живёт в info-модалке 7 дней
// (потом пропадает сама), закрывается вручную по ✕; бейдж на #infoBtn горит,
// пока уведомление не прочитано (открытие модалки гасит бейдж — как у анонсов).
const RESET_NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_NOTICE_SEEN_LS = 'metro_reset_notice_seen';
const RESET_NOTICE_DISMISSED_LS = 'metro_reset_notice_dismissed';
let _lastRatingReset = null; // { id, executedAt }

function _applyLastRatingReset(info) {
    const executedAt = info ? Number(info.executedAt) : 0;
    _lastRatingReset = executedAt > 0 ? { id: info.id, executedAt } : null;
    _updateBadge();
    _renderServerInfoContent();
}

// Видима: не старше 7 дней и не закрыта пользователем вручную
function _resetNoticeVisible() {
    if (!_lastRatingReset) return false;
    if (Date.now() - _lastRatingReset.executedAt > RESET_NOTICE_TTL_MS) return false;
    try {
        if (localStorage.getItem(RESET_NOTICE_DISMISSED_LS) === String(_lastRatingReset.executedAt)) return false;
    } catch (_) {}
    return true;
}

function _isResetNoticeUnread() {
    if (!_resetNoticeVisible()) return false;
    try {
        return localStorage.getItem(RESET_NOTICE_SEEN_LS) !== String(_lastRatingReset.executedAt);
    } catch (_) {
        return true;
    }
}

function _markResetNoticeSeen() {
    if (!_lastRatingReset) return;
    try { localStorage.setItem(RESET_NOTICE_SEEN_LS, String(_lastRatingReset.executedAt)); } catch (_) {}
}

function _dismissResetNotice() {
    if (!_lastRatingReset) return;
    try { localStorage.setItem(RESET_NOTICE_DISMISSED_LS, String(_lastRatingReset.executedAt)); } catch (_) {}
    _renderServerInfoContent();
}

function _resetNoticeHtml() {
    if (!_resetNoticeVisible()) return '';
    const when = new Date(_lastRatingReset.executedAt).toLocaleString();
    return `<div class="reset-notice-card" id="resetNoticeCard">
        <button type="button" class="reset-notice-close" id="resetNoticeClose" aria-label="✕" title="✕">✕</button>
        <div class="reset-notice-title">♻️ ${window.escHtml(window.t('reset_notice_title'))}</div>
        <div class="reset-notice-text">${window.escHtml(window.t('reset_notice_text').replace('{date}', when))}</div>
    </div>`;
}

function closeServerInfoModal() {
    if (_serverInfoModal) _serverInfoModal.classList.add('hidden');
    window.modalPop('serverInfo');
}

const _claimedAnnouncements = new Set();

async function _claimAnnouncementRewards(announcements) {
    if (!announcements || !announcements.length) return;
    for (const ann of announcements) {
        if (!ann.coins_reward || ann.coins_reward <= 0) continue;
        if (_claimedAnnouncements.has(ann.id)) continue;
        try {
            const r = await fetch(`/api/announcements/${ann.id}/claim`, { method: 'POST' });
            if (!r.ok) continue;
            const data = await r.json();
            if (data.ok && !data.alreadyClaimed && data.coins > 0) {
                _claimedAnnouncements.add(ann.id);
            } else if (data.alreadyClaimed) {
                _claimedAnnouncements.add(ann.id);
            }
        } catch (_) {}
    }
}

let _currentAnnouncements = [];
let _dailyStatus = null;

// ── Ежедневная награда ─────────────────────────────────────────────────────────

async function fetchDailyStatus() {
    if (!window.currentUserId) return;
    try {
        const r = await fetch('/api/daily-reward/status');
        if (!r.ok) return;
        _dailyStatus = await r.json();
    } catch (_) { return; }
    _updateBadge();
    _renderServerInfoContent();
}

window.refreshDailyStatus = fetchDailyStatus;

// ── Ежедневные квесты ──────────────────────────────────────────────────────────

let _questsStatus = null;

async function fetchQuests() {
    if (!window.currentUserId) return;
    try {
        const r = await fetch('/api/quests');
        if (!r.ok) return;
        const data = await r.json();
        _questsStatus = (data && data.quests) || null;
    } catch (_) { return; }
    _updateBadge();
    _renderServerInfoContent();
}

function _questsHtml(quests) {
    if (!quests || !quests.length) return '';
    const lang = window.currentLang === 'ru' ? 'ru' : 'en';
    const esc = window.escHtml;
    const itemsHtml = quests.map(q => {
        const name = esc(q['name_' + lang] || q.name_en || q.key);
        const desc = esc(q['desc_' + lang] || q.desc_en || '');
        const pct = q.goal > 0 ? Math.min(100, Math.round((q.progress / q.goal) * 100)) : 0;
        let right;
        if (q.claimed) {
            right = `<span class="quest-done">✅</span>`;
        } else if (q.done) {
            right = `<button type="button" class="metro-btn accent-green quest-claim-btn" data-key="${esc(q.key)}">+${q.reward} MC</button>`;
        } else {
            right = `<span class="quest-progress text-dim">${q.progress}/${q.goal}</span>`;
        }
        return `<div class="quest-item${q.claimed ? ' quest-claimed' : ''}">
            <span class="quest-icon">${q.icon || '🎯'}</span>
            <div class="quest-main">
                <div class="quest-name">${name}</div>
                <div class="quest-desc">${desc}</div>
                <div class="quest-bar"><div class="quest-bar-fill" style="width:${pct}%"></div></div>
            </div>
            <div class="quest-right">${right}</div>
        </div>`;
    }).join('');

    // Все квесты выполнены — сворачиваем карточку в компактный вид
    const allDone = quests.every(q => q.claimed);
    if (allDone) {
        const expanded = (() => {
            try { return localStorage.getItem('mm_quests_expanded') === '1'; } catch (_) { return false; }
        })();
        return `<div class="quests-card quests-card-done${expanded ? ' quests-expanded' : ''}">
            <button type="button" class="quests-done-toggle" aria-expanded="${expanded}">
                <span class="daily-reward-icon">🎯</span>
                <span class="daily-reward-title">${window.t('quest_title')}</span>
                <span class="quests-done-label">✅ ${window.t('quest_all_done')}</span>
                <span class="quests-chevron">${expanded ? '▾' : '▸'}</span>
            </button>
            <div class="quests-collapse">
                <div class="quest-list">${itemsHtml}</div>
            </div>
        </div>`;
    }

    return `<div class="quests-card">
        <div class="daily-reward-header">
            <span class="daily-reward-icon">🎯</span>
            <span class="daily-reward-title">${window.t('quest_title')}</span>
        </div>
        <div class="quest-list">${itemsHtml}</div>
    </div>`;
}

function _dailyCardHtml(s) {
    if (!s) return '';
    if (s.available) {
        return `<div class="daily-reward-card daily-reward-available">
            <div class="daily-reward-header">
                <span class="daily-reward-icon">☀️</span>
                <span class="daily-reward-title">${window.t('daily_reward_header')}</span>
            </div>
            <div class="daily-reward-body">
                <div class="daily-reward-streak">🔥 ${window.t('daily_day_label')} ${s.nextStreak > 1 ? s.nextStreak : 1}${s.nextStreak > 1 ? ` <span class="text-dim">(${window.t('daily_streak_label')} ${s.nextStreak - 1} → ${s.nextStreak})</span>` : ''}</div>
                <div class="daily-reward-amount">+${s.todayReward} <span class="daily-reward-mc">MC</span></div>
                <div class="daily-reward-tomorrow text-dim">${window.t('daily_tomorrow_label')} +${s.tomorrowReward} MC</div>
            </div>
            <button class="metro-btn accent-green w-100 daily-claim-btn" id="dailyClaimBtn">${window.t('daily_claim_btn')}</button>
        </div>`;
    } else {
        return `<div class="daily-reward-card daily-reward-claimed">
            <div class="daily-reward-header">
                <span class="daily-reward-icon">✅</span>
                <span class="daily-reward-title">${window.t('daily_claimed_title')}</span>
            </div>
            <div class="daily-reward-body">
                <div class="daily-reward-streak">🔥 ${window.t('daily_streak_label')} ${s.streak} ${s.streak === 1 ? window.t('daily_streak_day_one') : s.streak < 5 ? window.t('daily_streak_day_few') : window.t('daily_streak_day_many')}</div>
                <div class="daily-reward-tomorrow text-dim">${window.t('daily_tomorrow_label')} +${s.tomorrowReward} MC</div>
            </div>
        </div>`;
    }
}

function _updateBadge() {
    if (!_infoBadge) return;
    const dailyAvailable = _dailyStatus && _dailyStatus.available;
    // Квесты «в процессе»: есть незабранный квест с прогрессом или готовый к получению
    const questsActive = Array.isArray(_questsStatus) &&
        _questsStatus.some(q => !q.claimed && (q.done || (q.progress || 0) > 0));
    const announceUnread = _hasUnreadAnnouncements();
    const resetUnread = _isResetNoticeUnread();

    if (dailyAvailable) {
        _infoBadge.textContent = '+' + _dailyStatus.todayReward;
        _infoBadge.classList.remove('hidden');
    } else if (questsActive) {
        _infoBadge.textContent = '🎯';
        _infoBadge.classList.remove('hidden');
    } else if (announceUnread || resetUnread) {
        _infoBadge.textContent = '';
        _infoBadge.classList.remove('hidden');
    } else {
        _infoBadge.classList.add('hidden');
    }
}

function _hasUnreadAnnouncements() {
    if (!_currentAnnouncements.length) return false;
    const seenIds = _getSeenAnnouncementIds();
    return _currentAnnouncements.some(ann => (
        ann && ann.id !== undefined && ann.id !== null && !seenIds.has(String(ann.id))
    ));
}

function _renderServerInfoContent() {
    if (!_serverInfoContent) return;
    // Карточка о прошедшем сбросе — первой, над ежедневкой и квестами
    let html = _resetNoticeHtml() + _dailyCardHtml(_dailyStatus) + _questsHtml(_questsStatus);

    const items = _currentAnnouncements;
    if (items.length) {
        html += items.map(ann => {
            const date = new Date(ann.created_at).toLocaleString();
            const edited = ann.updated_at && ann.updated_at !== ann.created_at
                ? ` <span class="text-dim ann-edited-tag">(${window.t('announce_edited_at') || 'edited'})</span>`
                : '';
            const rewardTag = ann.coins_reward > 0
                ? `<div class="announce-reward-tag">🪙 +${ann.coins_reward} MC ${window.t ? window.t('coins_announce_label') : 'reward'}</div>`
                : '';
            return `<div class="announce-item">
                <div class="announce-text">${ann.text.split('\n').map(l => `<p>${window.escHtml(l)}</p>`).join('')}${edited}</div>
                ${rewardTag}
                <div class="announce-date text-dim"><small>${date}</small></div>
            </div>`;
        }).join('');
    } else if (!_dailyStatus && !_questsStatus) {
        html += `<span class="text-dim">${window.t('info_empty') || 'No announcements'}</span>`;
    }

    _serverInfoContent.innerHTML = html;

    // Закрыть карточку о сбросе вручную (скрывается до следующего сброса)
    const resetClose = document.getElementById('resetNoticeClose');
    if (resetClose) resetClose.addEventListener('click', _dismissResetNotice);

    // Свернуть/развернуть карточку выполненных квестов
    const questsToggle = _serverInfoContent.querySelector('.quests-done-toggle');
    if (questsToggle) {
        questsToggle.addEventListener('click', () => {
            const card = questsToggle.closest('.quests-card');
            const willExpand = !card.classList.contains('quests-expanded');
            card.classList.toggle('quests-expanded', willExpand);
            questsToggle.setAttribute('aria-expanded', String(willExpand));
            const chevron = questsToggle.querySelector('.quests-chevron');
            if (chevron) chevron.textContent = willExpand ? '▾' : '▸';
            try { localStorage.setItem('mm_quests_expanded', willExpand ? '1' : '0'); } catch (_) {}
        });
    }

    // Забрать награду за выполненный квест
    _serverInfoContent.querySelectorAll('.quest-claim-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            btn.textContent = '...';
            try {
                const r = await fetch('/api/quests/claim', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ key: btn.dataset.key })
                });
                const data = await r.json();
                if (data && data.ok) {
                    if (typeof window.showToast === 'function') {
                        window.showToast(`🎯 +${data.reward} MC!`);
                    }
                }
            } catch (_) {}
            await fetchQuests();
        });
    });

    const claimBtn = document.getElementById('dailyClaimBtn');
    if (claimBtn) {
        claimBtn.addEventListener('click', async () => {
            claimBtn.disabled = true;
            claimBtn.textContent = '...';
            try {
                const r = await fetch('/api/daily-reward/claim', { method: 'POST' });
                const data = await r.json();
                if (data.ok) {
                    if (typeof window.showToast === 'function') {
                        window.showToast(`☀️ ${window.t('daily_claim_toast').replace('{0}', data.coins).replace('{1}', data.streak)}`);
                    }
                    _dailyStatus = { available: false, streak: data.streak, tomorrowReward: data.tomorrowReward, nextStreak: data.streak };
                    _updateBadge();
                    _renderServerInfoContent();
                } else if (data.reason === 'already_claimed') {
                    await fetchDailyStatus();
                }
            } catch (_) {
                claimBtn.disabled = false;
                claimBtn.textContent = window.t('daily_claim_btn');
            }
        });
    }
}

function openServerInfoModal() {
    if (!_serverInfoModal) return;
    _serverInfoModal.classList.remove('hidden');
    window.modalPush('serverInfo', closeServerInfoModal);

    // Помечаем объявления как прочитанные. Храним именно ID, а не дату:
    // дата SQLite/MySQL может сериализоваться по-разному после перезагрузки.
    const latestTs = String(_currentAnnouncements[0] ? new Date(_currentAnnouncements[0].created_at).getTime() : 0);
    if (_serverInfoModal) _serverInfoModal.dataset.infoTs = latestTs;
    _markCurrentAnnouncementsSeen();
    // Уведомление о сбросе прочитано — бейдж гаснет (карточка остаётся на 7 дней)
    _markResetNoticeSeen();
    try { localStorage.removeItem(LEGACY_INFO_SEEN_LS); } catch (_) {}

    _updateBadge();
    _claimAnnouncementRewards(_currentAnnouncements);

    // Обновляем статус ежедневной награды и квесты при открытии
    fetchDailyStatus();
    fetchQuests();
}

if (_infoBtn) _infoBtn.addEventListener('click', openServerInfoModal);
if (_closeServerInfoBtn) _closeServerInfoBtn.addEventListener('click', closeServerInfoModal);
if (_serverInfoModal) window.addSwipeClose(_serverInfoModal, closeServerInfoModal);

function applyServerInfo(info, ts) {
    if (!_serverInfoContent) return;
    const text = (info || '').trim();
    _serverInfoContent.innerHTML = text
        ? text.split('\n').map(l => `<p>${window.escHtml(l)}</p>`).join('')
        : `<span class="text-dim">${window.t('info_empty') || 'No announcements'}</span>`;
    if (_serverInfoModal) _serverInfoModal.dataset.infoTs = ts || '0';
    let seenTs = '0';
    try { seenTs = localStorage.getItem(INFO_SEEN_LS) || '0'; } catch (_) {}
    if (text && ts && ts !== '0' && ts !== seenTs) {
        if (_infoBadge) _infoBadge.classList.remove('hidden');
    }
}

window.socket.on('serverInfoUpdate', (data) => {
    applyServerInfo(data.info, data.ts);
});

function applyAnnouncements(announcements) {
    _currentAnnouncements = announcements || [];
    const latestTs = String(_currentAnnouncements[0] ? new Date(_currentAnnouncements[0].created_at).getTime() : 0);
    if (_serverInfoModal) _serverInfoModal.dataset.infoTs = latestTs;
    _updateBadge();
    _renderServerInfoContent();
}

let _announceInitLoaded = false;

window.socket.on('announcementsUpdate', (data) => {
    const list = data.announcements || [];
    const wasLoaded = _announceInitLoaded;
    _announceInitLoaded = true;
    applyAnnouncements(list);
    if (wasLoaded && list.length) {
        if (typeof window.showToast === 'function') {
            window.showToast(`📢 ${window.t('info_btn_title') || 'Announcement'}`);
        }
    }
});

fetch('/api/admin/announcements/public')
    .then(r => r.ok ? r.json() : null)
    .then(data => {
        if (!data) return;
        // Дату последнего сброса применяем всегда — даже если анонсы уже
        // приехали по сокету раньше ответа этого fetch
        _applyLastRatingReset(data.lastRatingReset);
        if (!_announceInitLoaded) {
            _announceInitLoaded = true;
            applyAnnouncements(data.announcements || []);
        }
    })
    .catch(() => {});

// Сброс выполнен, пока пользователь онлайн — карточка и бейдж появляются
// сразу, не дожидаясь перезапроса эндпоинта анонсов
window.socket.on('ratingReset', () => {
    _applyLastRatingReset({ id: null, executedAt: Date.now() });
});

// Загружаем статус ежедневной награды и квесты при старте
fetchDailyStatus();
fetchQuests();
