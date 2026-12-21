const board = document.getElementById('board');
let currentRoomCategory = '';
let currentGridSize = 6;
let currentTotalPairs = 18;
let currentCategoryEmojis = null;
let amISpectator = false;
let currentTurnPlayerId = null;
let comboCounters = {};
let _moveStats = {}; // точность игрока: { attemptsKey: { matches, errors } }
let prevScores = {};
let _imgPreloadRunId = 0;
// Серии побед игроков текущей партии (id → число), приходят в playerStats
let _gameStreaks = {};

const domCache = {
    p1Avatar: null, p1Name: null, p1Score: null, p1Title: null, p1Display: null,
    p2Avatar: null, p2Name: null, p2Score: null, p2Title: null, p2Display: null,
    p1Streak: null, p2Streak: null,
    activePlayerName: null, comboPopup: null, comboMultiplier: null,
    scoreFloatContainer: null
};

function initDomCache() {
    domCache.p1Avatar = document.getElementById('p1Avatar');
    domCache.p1Name = document.getElementById('p1Name');
    domCache.p1Score = document.getElementById('p1Score');
    domCache.p1Title = document.getElementById('p1Title');
    domCache.p1Display = document.getElementById('p1Display');
    domCache.p2Avatar = document.getElementById('p2Avatar');
    domCache.p2Name = document.getElementById('p2Name');
    domCache.p2Score = document.getElementById('p2Score');
    domCache.p2Title = document.getElementById('p2Title');
    domCache.p2Display = document.getElementById('p2Display');
    domCache.p1Streak = document.getElementById('p1Streak');
    domCache.p2Streak = document.getElementById('p2Streak');
    domCache.activePlayerName = document.getElementById('activePlayerName');
    domCache.comboPopup = document.getElementById('comboPopup');
    domCache.comboMultiplier = document.getElementById('comboMultiplier');
    domCache.comboContainer = document.getElementById('comboContainer');
    domCache.comboTrack = document.querySelector('#comboContainer .combo-track');
    domCache.p1Combo = document.getElementById('p1Combo');
    domCache.p2Combo = document.getElementById('p2Combo');
    domCache.scoreFloatContainer = document.getElementById('scoreFloatContainer');
}

function getEmojiForValue(value) {
    const emojiArray = currentCategoryEmojis || window.icons[currentRoomCategory] || [];
    if (!emojiArray.length) return '❓';
    const idx = (value - 1) % emojiArray.length;
    return emojiArray[idx] || '❓';
}

function isMirroredValue(value) {
    const emojiArray = currentCategoryEmojis || window.icons[currentRoomCategory] || [];
    return emojiArray.length > 0 && value > emojiArray.length;
}

function getDuplicateCycle(value) {
    const emojiArray = currentCategoryEmojis || window.icons[currentRoomCategory] || [];
    if (!emojiArray.length) return 0;
    return Math.floor((value - 1) / emojiArray.length);
}

function initBoard() {
    if (!board) return;
    const size = currentGridSize || 6;
    const cardCount = size * size;
    board.style.gridTemplateColumns = `repeat(${size}, 1fr)`;
    board.style.gridTemplateRows = `repeat(${size}, 1fr)`;
    board.setAttribute('data-size', size);
    const frag = document.createDocumentFragment();
    board.innerHTML = '';
    const cardLabel = window.t ? window.t('card') : 'Card';
    for (let i = 0; i < cardCount; i++) {
        const card = document.createElement('div');
        card.className = 'card';
        card.dataset.index = i;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-pressed', 'false');
        card.setAttribute('tabindex', '0');
        card.setAttribute('aria-label', `${cardLabel} ${i + 1}`);
        card.innerHTML = `<div class="card-inner"><div class="card-front"></div><div class="card-back"></div><div class="metro-card-count" id="count-${i}">0</div></div>`;
        frag.appendChild(card);
    }
    board.appendChild(frag);
}

if (board) {
    board.addEventListener('click', (e) => {
        const card = e.target.closest('.card');
        if (!card || amISpectator || card.classList.contains('flipped') || card.classList.contains('matched')) return;
        const idx = parseInt(card.dataset.index, 10);
        if (!isNaN(idx)) {
            if (window.isLocalGame && typeof window.localCardClickHandler === 'function') {
                window.localCardClickHandler(idx);
            } else {
                window.socket.emit('cardClick', idx);
            }
        }
    });
    board.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const card = e.target.closest('.card');
        if (!card || amISpectator || card.classList.contains('flipped') || card.classList.contains('matched')) return;
        e.preventDefault();
        const idx = parseInt(card.dataset.index, 10);
        if (!isNaN(idx)) {
            if (window.isLocalGame && typeof window.localCardClickHandler === 'function') {
                window.localCardClickHandler(idx);
            } else {
                window.socket.emit('cardClick', idx);
            }
        }
    });
}

function preloadCategoryImages(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return;
    const uniqueUrls = [...new Set(urls)];
    const bar   = document.getElementById('imgPreloadBar');
    const fill  = document.getElementById('imgPreloadFill');
    const label = document.getElementById('imgPreloadLabel');
    if (!bar || !fill || !label) return;

    const runId = ++_imgPreloadRunId;
    let loaded = 0;
    let active = 0;
    let nextIndex = 0;
    let progressFrame = null;
    const total = uniqueUrls.length;
    const maxConcurrent = 4;

    bar.classList.remove('hidden', 'preload-bar-done');
    fill.style.width = '0%';
    label.textContent = `0 / ${total}`;

    function updateProgress() {
        progressFrame = null;
        if (runId !== _imgPreloadRunId) return;
        const pct = Math.round((loaded / total) * 100);
        fill.style.width = pct + '%';
        label.textContent = `${loaded} / ${total}`;
        if (loaded >= total) {
            setTimeout(() => {
                if (runId !== _imgPreloadRunId) return;
                bar.classList.add('preload-bar-done');
                setTimeout(() => {
                    if (runId !== _imgPreloadRunId) return;
                    bar.classList.add('hidden');
                    bar.classList.remove('preload-bar-done');
                    fill.style.width = '0%';
                    label.textContent = '';
                }, 400);
            }, 300);
        }
    }

    function scheduleProgress() {
        if (progressFrame !== null) return;
        progressFrame = requestAnimationFrame(updateProgress);
    }

    function loadNext() {
        while (active < maxConcurrent && nextIndex < total) {
            const src = uniqueUrls[nextIndex++];
            const img = new Image();
            active++;
            img.decoding = 'async';
            img.fetchPriority = 'low';
            img.onload = img.onerror = () => {
                active--;
                if (runId !== _imgPreloadRunId) return;
                loaded++;
                loadNext();
                scheduleProgress();
            };
            img.src = src;
        }
    }

    // Warm images in the background without blocking the first turn or flooding
    // the network with every image in a large user-created category at once.
    loadNext();
}

function updateGameStatus(room, activeTurnId) {
    const p1 = room.players[0];
    const p2 = room.players[1];
    currentTurnPlayerId = activeTurnId;
    comboCounters = {};
    prevScores = {};
    _moveStats = {};
    room.players.forEach(p => {
        comboCounters[String(p.id)] = 0;
        prevScores[String(p.id)] = p.score || 0;
    });
    resetComboUi();
    const GAME_FRAME_CLASSES = ['frame-silver','frame-gold','frame-neon','frame-champion','frame-ember'];

    function applyPlayerDisplay(avatarEl, nameEl, player, tileEl, titleEl) {
        if (!player) return;
        if (avatarEl) {
            avatarEl.textContent = player.avatar || '😶';
            GAME_FRAME_CLASSES.forEach(c => avatarEl.classList.remove(c));
        }
        if (tileEl) {
            GAME_FRAME_CLASSES.forEach(c => tileEl.classList.remove(c));
            if (GAME_FRAME_CLASSES.includes(player.frameClass)) tileEl.classList.add(player.frameClass);
        }
        if (nameEl) {
            nameEl.textContent = player.name;
            const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(player.nameColor || '') ? player.nameColor : '';
            if (nameColor) nameEl.style.color = nameColor;
            else nameEl.style.removeProperty('color');
        }
        if (titleEl) {
            const hasTitle = typeof player.titleLabel === 'string' && player.titleLabel.trim().length > 0;
            titleEl.textContent = hasTitle ? player.titleLabel : '';
            titleEl.classList.toggle('hidden', !hasTitle);
            const titleColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(player.titleColor || '') ? player.titleColor : '#fff';
            if (hasTitle) titleEl.style.color = titleColor;
            else titleEl.style.removeProperty('color');
        }
    }

    applyPlayerDisplay(domCache.p1Avatar, domCache.p1Name, p1, domCache.p1Display, domCache.p1Title);
    if (domCache.p1Score) domCache.p1Score.textContent = p1.score || 0;
    if (p2) {
        applyPlayerDisplay(domCache.p2Avatar, domCache.p2Name, p2, domCache.p2Display, domCache.p2Title);
        if (domCache.p2Score) domCache.p2Score.textContent = p2.score || 0;
    }
    // Серия побед (🔥N) рядом с ником — показываем от 2 побед подряд
    const streakTitle = window.t ? window.t('streak_title') : 'Win streak';
    const setStreak = (el, pid) => {
        if (!el) return;
        const n = _gameStreaks[String(pid)] || 0;
        if (n >= 2) {
            el.textContent = `🔥${n}`;
            el.title = streakTitle;
            el.classList.remove('hidden');
        } else {
            el.classList.add('hidden');
        }
    };
    setStreak(domCache.p1Streak, p1.id);
    setStreak(domCache.p2Streak, p2 ? p2.id : null);
    if (domCache.p1Display) {
        domCache.p1Display.dataset.playerId = p1.id;
        domCache.p1Display.classList.toggle('active', activeTurnId === p1.id);
    }
    if (domCache.p2Display && p2) {
        domCache.p2Display.dataset.playerId = p2.id;
        domCache.p2Display.classList.toggle('active', activeTurnId === p2.id);
    }
    const activePlayer = room.players.find(p => p.id === activeTurnId);
    if (activePlayer && domCache.activePlayerName) {
        domCache.activePlayerName.textContent = activePlayer.name;
        const activeNameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(activePlayer.nameColor || '') ? activePlayer.nameColor : '';
        if (activeNameColor) domCache.activePlayerName.style.color = activeNameColor;
        else domCache.activePlayerName.style.removeProperty('color');
    }
}

function isImageValue(value) {
    return typeof value === 'string' && (value.startsWith('/uploads/') || value.startsWith('http://') || value.startsWith('https://'));
}

function flipCard(index, value, matchColor = null) {
    if (!board) return;
    const card = board.children[index];
    if (!card) return;
    card.classList.add('flipped');
    const back = card.querySelector('.card-back');
    const resolved = getEmojiForValue(value);
    const isImg = isImageValue(resolved);
    if (back) {
        if (isImg) {
            back.innerHTML = `<img src="${window.escHtml(resolved)}" class="card-img" alt="" loading="lazy">`;
        } else {
            const cycle = getDuplicateCycle(value);
            const cycleClass = cycle > 0 ? ` card-emoji-cycle-${Math.min(cycle, 3)}` : '';
            back.innerHTML = `<span class="card-emoji-inner${cycleClass}">${window.escHtml(resolved)}</span>`;
        }
    }
    card.setAttribute('aria-pressed', 'true');
    card.setAttribute('aria-label', (window.t ? window.t('card') : 'Card') + ' ' + (index + 1) + ': ' + (isImg ? '🖼️' : resolved));
    if (matchColor) {
        if (back) { back.style.borderColor = matchColor; if (!isImg) back.style.color = matchColor; }
        card.classList.add('matched');
        card.setAttribute('tabindex', '-1');
    }
}

function unflipCards(indices) {
    if (!board) return;
    indices.forEach(index => {
        const card = board.children[index];
        if (card) {
            card.classList.remove('flipped');
            setTimeout(() => {
                if (card.classList.contains('matched')) return;
                const back = card.querySelector('.card-back');
                if (back) back.innerHTML = '';
                card.setAttribute('aria-pressed', 'false');
                card.setAttribute('aria-label', (window.t ? window.t('card') : 'Card') + ' ' + (index + 1));
            }, 300);
        }
    });
}

// ==================== COMBO ====================
function getComboLevel(multiplier) {
    if (multiplier >= 3) return 4;
    if (multiplier >= 2.5) return 3;
    if (multiplier >= 2) return 2;
    return 1;
}

function showCombo(multiplier, isBot) {
    if (!domCache.comboPopup) return;
    const level = getComboLevel(multiplier);
    const label = multiplier % 1 === 0 ? `×${multiplier}` : `×${multiplier.toFixed(1)}`;
    if (domCache.comboMultiplier) domCache.comboMultiplier.textContent = label;
    domCache.comboPopup.classList.remove('show', 'bot', 'combo-level-1', 'combo-level-2', 'combo-level-3', 'combo-level-4');
    domCache.comboPopup.classList.add(`combo-level-${level}`);
    if (isBot) domCache.comboPopup.classList.add('bot');
    void domCache.comboPopup.offsetWidth;
    domCache.comboPopup.classList.add('show');
    // Растущий тон: каждый уровень комбо звучит выше предыдущего
    const sndEl = document.getElementById('snd-combo');
    if (sndEl) sndEl.playbackRate = 1 + (level - 1) * 0.12;
    window.playSnd('combo');
    // Трек уровней: подсвечиваем достигнутые ступени на время показа бейджа
    if (domCache.comboContainer) domCache.comboContainer.classList.add('combo-live');
    if (domCache.comboTrack) {
        domCache.comboTrack.querySelectorAll('.combo-step').forEach(step => {
            const lvl = Number(step.dataset.level) || 0;
            step.classList.toggle('lit', lvl <= level);
            step.classList.toggle('current', lvl === level);
        });
    }
    // Сбрасываем старый таймер, иначе быстрый следующий комбо гасится предыдущим
    clearTimeout(showCombo._hideTimer);
    showCombo._hideTimer = setTimeout(() => {
        domCache.comboPopup.classList.remove('show');
        if (domCache.comboContainer) domCache.comboContainer.classList.remove('combo-live');
    }, 2600);
}

// Вспомогательная UI-логика комбо: трек, бейдж на тайле, искры, последняя пара
function resetComboUi() {
    if (domCache.comboPopup) domCache.comboPopup.classList.remove('show', 'bot', 'combo-level-1', 'combo-level-2', 'combo-level-3', 'combo-level-4');
    if (domCache.comboContainer) domCache.comboContainer.classList.remove('combo-live');
    if (domCache.comboTrack) domCache.comboTrack.querySelectorAll('.combo-step').forEach(step => step.classList.remove('lit', 'current'));
    if (domCache.p1Combo) domCache.p1Combo.classList.add('hidden');
    if (domCache.p2Combo) domCache.p2Combo.classList.add('hidden');
    document.querySelectorAll('.card.last-pair').forEach(c => c.classList.remove('last-pair'));
}

function updatePlayerComboBadge(playerKey, multiplier) {
    const isP1Tile = domCache.p1Display && String(domCache.p1Display.dataset.playerId) === playerKey;
    const el = isP1Tile ? domCache.p1Combo : domCache.p2Combo;
    const other = isP1Tile ? domCache.p2Combo : domCache.p1Combo;
    if (other) other.classList.add('hidden');
    if (!el) return;
    const label = multiplier % 1 === 0 ? `×${multiplier}` : `×${multiplier.toFixed(1)}`;
    el.textContent = `⚡${label}`;
    el.className = `player-combo combo-badge-lvl-${getComboLevel(multiplier)}`;
    el.classList.remove('hidden');
}

// Искры совпадения — в общий оверлей (карты с overflow:hidden их обрезали бы)
function spawnMatchSparks(card, color) {
    const layer = domCache.scoreFloatContainer;
    if (!layer || !card) return;
    const cr = layer.getBoundingClientRect();
    const r = card.getBoundingClientRect();
    const cx = r.left - cr.left + r.width / 2;
    const cy = r.top - cr.top + r.height / 2;
    for (let i = 0; i < 6; i++) {
        const s = document.createElement('span');
        s.className = 'match-spark';
        const ang = (Math.PI * 2 * i) / 6 + Math.random() * 0.6;
        const dist = 24 + Math.random() * 28;
        s.style.left = `${Math.round(cx)}px`;
        s.style.top = `${Math.round(cy)}px`;
        s.style.setProperty('--dx', `${Math.round(Math.cos(ang) * dist)}px`);
        s.style.setProperty('--dy', `${Math.round(Math.sin(ang) * dist)}px`);
        s.style.background = color || '#ffd700';
        layer.appendChild(s);
        setTimeout(() => s.remove(), 650);
    }
}

// Когда осталась единственная пара — подсвечиваем обе карты
function updateLastPairHighlight() {
    if (!board) return;
    const unmatched = [...board.children].filter(c => !c.classList.contains('matched'));
    board.querySelectorAll('.card.last-pair').forEach(c => {
        if (!unmatched.includes(c)) c.classList.remove('last-pair');
    });
    if (unmatched.length === 2) unmatched.forEach(c => c.classList.add('last-pair'));
}

function showScoreFloat(playerId, delta, isCombo) {
    const container = domCache.scoreFloatContainer;
    if (!container) return;
    const isP1 = domCache.p1Display && String(domCache.p1Display.dataset.playerId) === String(playerId);
    const el = document.createElement('div');
    el.className = `score-float ${isP1 ? 'score-float-p1' : 'score-float-p2'}${isCombo ? ' score-float-combo' : ''}`;
    const formattedDelta = Number.isInteger(delta) ? delta : delta.toFixed(1);
    el.textContent = `+${formattedDelta}`;
    container.appendChild(el);
    setTimeout(() => el.remove(), 1100);
}

function pulseScore(isP1) {
    const el = isP1 ? domCache.p1Score : domCache.p2Score;
    if (!el) return;
    el.classList.remove('score-pulse');
    void el.offsetWidth;
    el.classList.add('score-pulse');
    setTimeout(() => el.classList.remove('score-pulse'), 500);
}

// ==================== ACHIEVEMENT TOAST ====================
function showAchievementToast(ach) {
    const toast = document.getElementById('achievementToast');
    if (!toast) return;
    const iconEl = document.getElementById('achievementToastIcon');
    const nameEl = document.getElementById('achievementToastName');
    const descEl = document.getElementById('achievementToastDesc');
    if (iconEl) iconEl.textContent = ach.icon || '🏆';
    if (nameEl) nameEl.textContent = window.currentLang === 'ru' ? (ach.name_ru || ach.name_en) : (ach.name_en || ach.name_ru);
    if (descEl) descEl.textContent = window.currentLang === 'ru' ? (ach.desc_ru || ach.desc_en) : (ach.desc_en || ach.desc_ru);
    toast.classList.remove('hidden', 'toast-out');
    void toast.offsetWidth;
    clearTimeout(window._achievementToastTimer);
    window._achievementToastTimer = setTimeout(() => {
        toast.classList.add('toast-out');
        setTimeout(() => toast.classList.add('hidden'), 500);
    }, 4000);
}

function safeOn(eventName, handler) {
    window.socket.on(eventName, function() {
        try {
            handler.apply(this, arguments);
        } catch (err) {
            console.error('[socket:' + eventName + '] unhandled error:', err);
        }
    });
}

safeOn('achievementUnlocked', (ach) => {
    showAchievementToast(ach);
});

// ==================== RECONNECT ====================
// mode: 'wait' — соперник отключился (ожидание + кнопка «Покинуть игру»),
//       'back' — соперник вернулся (короткое подтверждение)
function showReconnectOverlay(mode) {
    const overlay = document.getElementById('reconnectOverlay');
    const icon = document.getElementById('reconnectIcon');
    const msg = document.getElementById('reconnectMsg');
    const sub = document.getElementById('reconnectSub');
    const note = document.getElementById('reconnectNote');
    const leaveBtn = document.getElementById('reconnectLeaveBtn');
    if (!overlay) return;
    const isBack = mode === 'back';
    if (icon) icon.textContent = isBack ? '✅' : '⏳';
    if (msg) msg.textContent = window.t(isBack ? 'opponent_back_title' : 'title_wait');
    if (sub) sub.textContent = isBack ? '' : window.t('opponent_disconnected_wait');
    if (note) note.textContent = isBack ? '' : window.t('reconnect_wait_note');
    if (leaveBtn) leaveBtn.classList.toggle('hidden', isBack);
    overlay.classList.remove('hidden');
}

function hideReconnectOverlay() {
    const overlay = document.getElementById('reconnectOverlay');
    if (overlay) overlay.classList.add('hidden');
}

safeOn('opponentDisconnected', () => showReconnectOverlay('wait'));
safeOn('opponentReconnected', () => {
    showReconnectOverlay('back');
    const overlay = document.getElementById('reconnectOverlay');
    if (overlay) setTimeout(() => overlay.classList.add('hidden'), 2000);
});

// Ожидающий игрок не хочет ждать — покидаем партию (соперник отключён)
const _reconnectLeaveBtn = document.getElementById('reconnectLeaveBtn');
if (_reconnectLeaveBtn) _reconnectLeaveBtn.onclick = () => {
    hideReconnectOverlay();
    window.socket.emit('abandonGame');
};

safeOn('gameReconnect', (data) => {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.cardStats)) {
        data.cardStats.forEach((stat, idx) => {
            const el = document.getElementById(`count-${idx}`);
            if (el) el.textContent = stat;
        });
    }
    for (const [idx, cardData] of Object.entries(data.matchedCards || {})) {
        flipCard(Number(idx), cardData.value, cardData.color);
    }
    (data.openedCards || []).forEach(card => flipCard(card.index, card.value));
});

// ==================== GAME CHAT ====================
let gameChatOpen = false;
const GAME_DRAFT_KEY = 'mm_draft_game';

// «Печатает…» — не чаще раза в 2 секунды, только в активной игре
let _lastGameTypingSent = 0;
function sendGameTyping() {
    const gs = document.getElementById('gameScreen');
    if (!gs || gs.classList.contains('hidden')) return;
    const now = Date.now();
    if (now - _lastGameTypingSent < 2000) return;
    _lastGameTypingSent = now;
    window.socket.emit('chatTyping', {});
}

function addGameChatMessage(msg) {
    const container = document.getElementById('gameChatMessages');
    if (!container) return;
    const el = window.buildChatMsg ? window.buildChatMsg(msg) : (() => {
        const d = document.createElement('div');
        d.className = 'chat-message';
        if (msg.id) d.dataset.msgId = msg.id;
        d.innerHTML = `<span class="chat-msg-avatar">${window.escHtml(msg.avatar || '😶')}</span><span class="chat-msg-name">${window.escHtml(msg.username || '')}</span><span class="chat-msg-text">${window.escHtml(msg.text || '')}</span>`;
        return d;
    })();
    if (!el.dataset.ts) el.dataset.ts = String(window.parseChatTs ? (window.parseChatTs(msg.ts) || '') : (msg.ts || ''));
    container.appendChild(el);
    while (container.children.length > 30) container.removeChild(container.firstChild);
    if (typeof window.rebuildChatDateDividers === 'function') {
        window.rebuildChatDateDividers(container, (c) => (c.dataset && c.dataset.ts) ? Number(c.dataset.ts) || window.parseChatTs(c.dataset.ts) : null);
    }
    container.scrollTop = container.scrollHeight;
}

const gameChatToggle = document.getElementById('gameChatToggle');
const gameChatPanel = document.getElementById('gameChatPanel');
const gameChatClose = document.getElementById('gameChatClose');
const gameChatSend = document.getElementById('gameChatSend');
const gameChatInput = document.getElementById('gameChatInput');

function closeGameChat() {
    gameChatOpen = false;
    if (gameChatPanel) gameChatPanel.classList.add('hidden');
    window.modalPop('gameChat');
}

if (gameChatToggle) {
    gameChatToggle.onclick = () => {
        gameChatOpen = !gameChatOpen;
        if (gameChatPanel) gameChatPanel.classList.toggle('hidden', !gameChatOpen);
        if (gameChatOpen) {
            window.modalPush('gameChat', closeGameChat);
            window.socket.emit('getChatHistory', {});
            // Открытие чата = прочтение: снимаем индикатор непрочитанного
            if (gameChatToggle) gameChatToggle.classList.remove('chat-has-new');
        } else {
            window.modalPop('gameChat');
        }
    };
}

if (gameChatClose) gameChatClose.onclick = closeGameChat;
if (gameChatPanel) window.addSwipeClose(gameChatPanel, closeGameChat);

function sendGameChat() {
    if (!gameChatInput) return;
    const text = gameChatInput.value.trim();
    if (!text) return;
    const box = document.getElementById('gameChatMessages');
    const bar = box ? box._replyBar : null;
    const replyTo = bar ? bar.get() : null;
    window.socket.emit('sendChat', replyTo ? { text, replyTo } : { text });
    gameChatInput.value = '';
    try { localStorage.removeItem(GAME_DRAFT_KEY); } catch (_) {}
    if (bar) bar.clear();
}

if (gameChatSend) gameChatSend.onclick = sendGameChat;
if (gameChatInput) {
    // Черновик игрового чата
    try { gameChatInput.value = localStorage.getItem(GAME_DRAFT_KEY) || ''; } catch (_) {}
    gameChatInput.addEventListener('input', () => {
        try { localStorage.setItem(GAME_DRAFT_KEY, gameChatInput.value); } catch (_) {}
        sendGameTyping();
    });
    gameChatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendGameChat(); });
    if (typeof window.setupMentionInput === 'function') window.setupMentionInput(gameChatInput);
}
if (typeof window.setupChatDelegation === 'function') window.setupChatDelegation('gameChatMessages');
{
    const gameChatBox = document.getElementById('gameChatMessages');
    if (gameChatBox && typeof window.setupReplyBar === 'function') {
        gameChatBox._replyBar = window.setupReplyBar(gameChatInput);
    }
    // «Печатает…» в игровом чате: элемент сразу после ленты сообщений
    if (gameChatBox && typeof window.createTypingIndicator === 'function') {
        window._gameTyping = window.createTypingIndicator();
        gameChatBox.insertAdjacentElement('afterend', window._gameTyping.el);
    }
}

// Кому показываем «печатает…» в игровом чате
safeOn('chatTyping', (data) => {
    if (!data || typeof data !== 'object') return;
    const gameScreen = document.getElementById('gameScreen');
    if (!gameScreen || gameScreen.classList.contains('hidden')) return;
    if (String(data.username || '') === String(window.currentUsername || '')) return;
    if (window._gameTyping) window._gameTyping.show(data.username);
});

safeOn('chatMessage', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.msgKey && window.t) msg = Object.assign({}, msg, { text: window.t(msg.msgKey) });
    const gameScreen = document.getElementById('gameScreen');
    if (gameScreen && !gameScreen.classList.contains('hidden')) {
        addGameChatMessage(msg);
        if (!gameChatOpen && gameChatToggle) {
            gameChatToggle.classList.add('chat-has-new');
        }
    }
});

safeOn('chatHistory', (data) => {
    if (!data || typeof data !== 'object') return;
    const gameScreen = document.getElementById('gameScreen');
    if (gameScreen && !gameScreen.classList.contains('hidden')) {
        const container = document.getElementById('gameChatMessages');
        if (container) {
            container.innerHTML = '';
            (data.messages || []).forEach(msg => addGameChatMessage(msg));
        }
    }
});

safeOn('chatMessageDeleted', (data) => {
    if (!data || !data.msgId) return;
    document.querySelectorAll(`.chat-message[data-msg-id="${CSS.escape(data.msgId)}"]`).forEach(el => el.remove());
});

safeOn('chatMessageEdited', (data) => {
    if (!data || !data.msgId) return;
    document.querySelectorAll(`.chat-message[data-msg-id="${CSS.escape(data.msgId)}"]`).forEach(el => {
        const textEl = el.querySelector('.chat-msg-text');
        if (textEl && !el.dataset.editing) {
            const editedTag = ` <em class="chat-msg-edited">${window.t ? window.t('chat_edited') : '(edited)'}</em>`;
            const body = textEl.querySelector('.chat-msg-body') || textEl;
            body.innerHTML = (window.renderChatText ? window.renderChatText(data.newText || '') : window.escHtml(data.newText || '')) + editedTag;
        }
    });
});

// ==================== КУБИК ПЕРВОГО ХОДА ====================
// Сервер случайно выбирает первого ходящего и присылает dice: true.
// Анимация «броска» всегда приземляется на реального первого игрока из data.turn.
let _diceTimers = [];
function showFirstTurnDice(data) {
    _diceTimers.forEach(clearTimeout);
    _diceTimers = [];
    const old = document.getElementById('firstTurnDice');
    if (old) old.remove();

    const first = (data.room.players || []).find(p => String(p.id) === String(data.turn));
    const avatar = first ? (first.avatar || '😶') : '😶';
    const name = first ? (first.name || '?') : '?';
    const text = window.t('dice_first_turn').replace('{name}', `${avatar} ${name}`);

    // Основной путь: кубик встроен в pre-game VS-экран
    const overlay = document.getElementById('preGameOverlay');
    const slot = document.getElementById('preGameDice');
    if (overlay && slot && !overlay.classList.contains('hidden')) {
        slot.classList.remove('landed');
        const resultEl = document.getElementById('preGameDiceResult');
        if (resultEl) resultEl.textContent = text;
        _diceTimers.push(setTimeout(() => slot.classList.add('landed'), 1150));
        return;
    }

    // Fallback: автономный оверлей (если pre-game экран не показан)
    const el = document.createElement('div');
    el.id = 'firstTurnDice';
    el.className = 'first-turn-dice';
    el.innerHTML = `<div class="dice-emoji">🎲</div><div class="dice-result"></div>`;
    document.body.appendChild(el);
    const resultEl = el.querySelector('.dice-result');
    resultEl.textContent = text;

    requestAnimationFrame(() => el.classList.add('visible'));
    _diceTimers.push(setTimeout(() => {
        el.classList.add('landed');
        _diceTimers.push(setTimeout(() => {
            el.classList.remove('visible');
            _diceTimers.push(setTimeout(() => el.remove(), 450));
        }, 1700));
    }, 1150));
}

// ==================== GAME ====================
window.startGameLogic = function(data) {
    // A rematch starts through the same gameStart event as a normal game.
    // Close the previous result modal before rebuilding the board; otherwise
    // the new room is active on the server while the old overlay remains visible.
    clearRematchTimer();
    _rematchKey = null;
    const gameOverModal = document.getElementById('gameOverModal');
    if (gameOverModal) gameOverModal.classList.add('hidden');
    const rematchWrap = document.getElementById('rematchWrap');
    if (rematchWrap) rematchWrap.classList.add('hidden');
    const rematchStatusMsg = document.getElementById('rematchStatusMsg');
    if (rematchStatusMsg) {
        rematchStatusMsg.textContent = '';
        rematchStatusMsg.classList.add('hidden');
    }
    const rematchBtn = document.getElementById('rematchBtn');
    if (rematchBtn) rematchBtn.disabled = false;

    amISpectator = false;
    // Свежие серии побед приходят в playerStats (id → {total, wins, winRate, streak})
    if (data.playerStats && typeof data.playerStats === 'object') {
        _gameStreaks = {};
        for (const [pid, st] of Object.entries(data.playerStats)) {
            _gameStreaks[String(pid)] = (st && Number(st.streak)) || 0;
        }
    }
    currentRoomCategory = data.room.category;
    currentGridSize = data.room.gridSize || 6;
    currentTotalPairs = data.room.totalPairs || 18;
    currentCategoryEmojis = data.room.categoryEmojis || null;
    if (currentCategoryEmojis) window.icons[currentRoomCategory] = currentCategoryEmojis;
    const catDisp = document.getElementById('gameCategoryDisp');
    if (catDisp) catDisp.textContent = (window.categoryDisplayNames && window.categoryDisplayNames[currentRoomCategory]) || '';
    hideReconnectOverlay();

    const _preloadUrls = (currentCategoryEmojis || window.icons[currentRoomCategory] || []).filter(v => typeof v === 'string' && v.startsWith('/uploads/'));
    if (_preloadUrls.length > 0) preloadCategoryImages(_preloadUrls);

    // Apply current user cosmetics to game screen (board bg, card symbol)
    if (window.userCosmetics && typeof window.applyCosmetics === 'function') {
        window.applyCosmetics(window.userCosmetics);
    }
    const cardSymbol = window.userCosmetics?.card_skin?.card_symbol || '?';
    document.body.style.setProperty('--card-symbol', JSON.stringify(cardSymbol));

    initDomCache();
    initBoard();
    updateGameStatus(data.room, data.turn);
    // Кубик: кто ходит первым (только на свежих стартах, не на rejoin и не у зрителей)
    if (data.dice) showFirstTurnDice(data);
    // Reset chat
    window.modalPop('gameChat');
    gameChatOpen = false;
    if (gameChatPanel) gameChatPanel.classList.add('hidden');
    if (gameChatToggle) gameChatToggle.classList.remove('chat-has-new');
    const gameChatMessages = document.getElementById('gameChatMessages');
    if (gameChatMessages) gameChatMessages.innerHTML = '';
};

safeOn('spectateStart', (data) => {
    if (!data || !data.room) return;
    const lobbyScreen = document.getElementById('lobbyScreen');
    const gameScreen = document.getElementById('gameScreen');
    if (lobbyScreen) lobbyScreen.classList.add('hidden');
    if (gameScreen) gameScreen.classList.remove('hidden');
    amISpectator = true;
    currentRoomCategory = data.room.category;
    currentGridSize = data.room.gridSize || 6;
    currentTotalPairs = data.room.totalPairs || 18;
    currentCategoryEmojis = data.room.categoryEmojis || null;
    if (currentCategoryEmojis) window.icons[currentRoomCategory] = currentCategoryEmojis;
    const catDisp = document.getElementById('gameCategoryDisp');
    if (catDisp) catDisp.textContent = (window.categoryDisplayNames && window.categoryDisplayNames[currentRoomCategory]) || '';

    const _specPreloadUrls = (currentCategoryEmojis || window.icons[currentRoomCategory] || []).filter(v => typeof v === 'string' && v.startsWith('/uploads/'));
    if (_specPreloadUrls.length > 0) preloadCategoryImages(_specPreloadUrls);

    initDomCache();
    initBoard();
    updateGameStatus(data.room, data.turn);
    if (Array.isArray(data.cardStats)) {
        data.cardStats.forEach((stat, idx) => {
            const el = document.getElementById(`count-${idx}`);
            if (el) el.textContent = stat;
        });
    }
    for (const [index, cardData] of Object.entries(data.matchedCards || {})) {
        flipCard(Number(index), cardData.value, cardData.color);
    }
    (data.openedCards || []).forEach(card => flipCard(card.index, card.value));
});

safeOn('cardOpened', (data) => {
    if (!data || typeof data.index !== 'number') return;
    window.playSnd('tile');
    flipCard(data.index, data.value);
    const countEl = document.getElementById(`count-${data.index}`);
    if (countEl) countEl.textContent = data.stats;
});

safeOn('matchFound', (data) => {
    if (!data || !Array.isArray(data.indices) || !Array.isArray(data.players)) return;
    window.playSnd('tile-closed');
    window.deviceVibrate && window.deviceVibrate(30);
    data.indices.forEach(index => {
        const card = board ? board.children[index] : null;
        if (card) {
            const back = card.querySelector('.card-back');
            if (back) { back.style.borderColor = data.matchColor; back.style.color = data.matchColor; }
            card.classList.add('matched');
            spawnMatchSparks(card, data.matchColor);
        }
    });
    const turnKey = String(currentTurnPlayerId);
    data.players.forEach(p => {
        const pKey = String(p.id);
        const oldScore = prevScores[pKey] || 0;
        const delta = (p.score || 0) - oldScore;
        prevScores[pKey] = p.score || 0;
        const isP1 = domCache.p1Display && String(domCache.p1Display.dataset.playerId) === pKey;
        if (isP1) { if (domCache.p1Score) domCache.p1Score.textContent = p.score; }
        else { if (domCache.p2Score) domCache.p2Score.textContent = p.score; }
        if (delta > 0 && pKey === turnKey) {
            const comboNow = (comboCounters[turnKey] || 0) + 1;
            showScoreFloat(p.id, delta, comboNow >= 2);
            pulseScore(isP1);
            const mStats = _moveStats[turnKey] || (_moveStats[turnKey] = { matches: 0, errors: 0 });
            mStats.matches++;
        }
    });
    if (turnKey && comboCounters[turnKey] !== undefined) {
        comboCounters[turnKey]++;
        const combo = comboCounters[turnKey];
        if (combo >= 2) {
            const multiplier = Math.min(1 + (combo - 1) * 0.5, 3);
            showCombo(multiplier, turnKey === 'bot_cpu');
            updatePlayerComboBadge(turnKey, multiplier);
        }
    }
    updateLastPairHighlight();
});

safeOn('matchFailed', (data) => {
    if (!data || !Array.isArray(data.indices)) return;
    unflipCards(data.indices);
    const turnKey = String(currentTurnPlayerId);
    if (turnKey && comboCounters[turnKey] !== undefined) comboCounters[turnKey] = 0;
    const mStats = _moveStats[turnKey] || (_moveStats[turnKey] = { matches: 0, errors: 0 });
    mStats.errors++;
    if (domCache.p1Combo) domCache.p1Combo.classList.add('hidden');
    if (domCache.p2Combo) domCache.p2Combo.classList.add('hidden');
    if (domCache.comboTrack) {
        domCache.comboTrack.querySelectorAll('.combo-step.current').forEach(s => s.classList.remove('current'));
    }
});

safeOn('turnChanged', (activePlayerId) => {
    currentTurnPlayerId = activePlayerId;
    const announceEl = document.getElementById('a11y-announce');
    if (!domCache.p1Display || !domCache.p2Display || !domCache.p1Name || !domCache.p2Name || !domCache.activePlayerName) return;
    const activeId = String(activePlayerId);
    const p1Id = domCache.p1Display.dataset.playerId;
    let activeName;
    if (activeId === p1Id) {
        domCache.p1Display.classList.add('active');
        domCache.p2Display.classList.remove('active');
        activeName = domCache.p1Name.textContent;
        domCache.activePlayerName.textContent = activeName;
    } else {
        domCache.p2Display.classList.add('active');
        domCache.p1Display.classList.remove('active');
        activeName = domCache.p2Name.textContent;
        domCache.activePlayerName.textContent = activeName;
    }
    if (announceEl && activeName) announceEl.textContent = (window.t ? window.t('active_turn_announce') : '{name} moves').replace('{name}', activeName);
});

function createConfetti(container, count) {
    const colors = ['#ffd700','#ff6b6b','#4ecdc4','#45b7d1','#96ceb4','#ff9f43','#a29bfe'];
    for (let i = 0; i < count; i++) {
        const el = document.createElement('div');
        el.className = 'confetti-piece';
        el.style.cssText = `left:${Math.random()*100}%;background:${colors[Math.floor(Math.random()*colors.length)]};animation-delay:${Math.random()*1.6}s;animation-duration:${1.8+Math.random()*2}s;width:${4+Math.random()*6}px;height:${4+Math.random()*10}px;transform:rotate(${Math.random()*360}deg)`;
        container.appendChild(el);
    }
}

let _rematchKey = null;
let _rematchTimer = null;

function clearRematchTimer() {
    if (_rematchTimer) { clearInterval(_rematchTimer); _rematchTimer = null; }
}

function startRematchCountdown(seconds) {
    clearRematchTimer();
    const valEl = document.getElementById('rematchTimerVal');
    let left = seconds;
    if (valEl) valEl.textContent = left;
    _rematchTimer = setInterval(() => {
        left--;
        if (valEl) valEl.textContent = Math.max(0, left);
        if (left <= 0) {
            clearRematchTimer();
            const wrap = document.getElementById('rematchWrap');
            if (wrap) wrap.classList.add('hidden');
            const statusEl = document.getElementById('rematchStatusMsg');
            if (statusEl) { statusEl.textContent = window.t('rematch_expired'); statusEl.classList.remove('hidden'); }
        }
    }, 1000);
}

safeOn('rematchRequested', () => {
    const btn = document.getElementById('rematchBtn');
    if (btn) btn.disabled = true;
    const statusEl = document.getElementById('rematchStatusMsg');
    if (statusEl) { statusEl.textContent = window.t('rematch_waiting_opponent'); statusEl.classList.remove('hidden'); }
});

safeOn('rematchPending', (data) => {
    if (!data || !data.key) return;
    _rematchKey = data.key;
    const wrap = document.getElementById('rematchWrap');
    if (wrap) wrap.classList.remove('hidden');
    const statusEl = document.getElementById('rematchStatusMsg');
    if (statusEl) { statusEl.textContent = window.t('rematch_requested'); statusEl.classList.remove('hidden'); }
    startRematchCountdown(30);
});

safeOn('gameOver', (data) => {
    if (!data || !Array.isArray(data.players) || data.players.length === 0) return;
    clearRematchTimer();
    _rematchKey = null;
    hideReconnectOverlay();
    resetComboUi();
    const p1 = data.players[0], p2 = data.players[1];
    let isWin = false, isLose = false, isDraw = false;
    const amIP1 = p1 && String(p1.id) === String(window.currentUserId);
    const amIP2 = p2 && String(p2.id) === String(window.currentUserId);

    if (p1.score > (p2?.score ?? -1)) {
        if (amIP1) isWin = true; else isLose = true;
    } else if (p2 && p2.score > p1.score) {
        if (amIP2) isWin = true; else isLose = true;
    } else {
        isDraw = true;
    }

    if (!amISpectator) {
        if (isWin) window.playSnd('win');
        else if (isLose) window.playSnd('lose');
        else if (isDraw) window.playSnd('match');
    }

    const modal = document.getElementById('gameOverModal');
    const content = modal?.querySelector('.game-over-content');
    const winner = p1.score > (p2?.score ?? -1) ? p1 : (p2 && p2.score > p1.score ? p2 : null);

    if (content) {
        content.classList.remove('win', 'lose', 'draw', 'spectate');
        content.classList.add(amISpectator ? 'spectate' : (isWin ? 'win' : (isLose ? 'lose' : 'draw')));
    }

    const iconEl = document.getElementById('gameOverIcon');
    const titleEl = document.getElementById('gameOverTitle');
    const subtitleEl = document.getElementById('gameOverSubtitle');
    const resultEl = document.getElementById('gameOverResult');
    const scoresEl = document.getElementById('gameOverScores');

    if (amISpectator) {
        // Зритель не играл — нейтральный итог матча вместо «поражения»
        if (iconEl) iconEl.textContent = '👀';
        if (titleEl) titleEl.textContent = window.t('game_over_spectate_title');
        if (subtitleEl) subtitleEl.textContent = winner
            ? window.t('game_over_spectate_sub_win').replace('{name}', winner.name)
            : window.t('game_over_spectate_sub_draw');
        if (resultEl) resultEl.classList.add('hidden');
    } else {
        if (iconEl) iconEl.textContent = isWin ? '🏆' : (isLose ? '💔' : '🤝');
        if (titleEl) titleEl.textContent = window.t(isWin ? 'game_over_win_title' : (isLose ? 'game_over_lose_title' : 'game_over_draw_title'));
        if (subtitleEl) subtitleEl.textContent = window.t(isWin ? 'game_over_win_sub' : (isLose ? 'game_over_lose_sub' : 'game_over_draw_sub'));
        if (resultEl) {
            resultEl.classList.remove('hidden');
            resultEl.textContent = winner ? `${window.t('win')} ${winner.name}` : window.t('draw');
        }
    }
    if (scoresEl) {
        // Свежие серии после матча (сервер считает их до отправки gameOver)
        if (data.streaks && typeof data.streaks === 'object') {
            for (const [pid, n] of Object.entries(data.streaks)) {
                _gameStreaks[String(pid)] = Number(n) || 0;
            }
        }
        const streakBadge = (pid) => {
            const n = _gameStreaks[String(pid)] || 0;
            return n >= 2 ? ` <span class="player-streak" title="${window.escHtml(window.t ? window.t('streak_title') : 'Win streak')}">🔥${n}</span>` : '';
        };
        // Дельта рейтинга (Elo) после матча: +24 зелёным / −18 красным.
        // Зритель видит дельты обоих игроков.
        const ratingBadge = (pid) => {
            const r = data.ratings && data.ratings[String(pid)];
            if (!r || typeof r.delta !== 'number' || !isFinite(r.delta)) return '';
            const cls = r.delta > 0 ? 'rating-up' : (r.delta < 0 ? 'rating-down' : 'rating-zero');
            const sign = r.delta > 0 ? '+' : '';
            const tip = window.t ? window.t('rating_title') : 'Rating';
            return ` <span class="rating-delta ${cls}" title="${window.escHtml(tip)}">${sign}${r.delta}</span>`;
        };
        let html = '';
        if (p2) {
            html += `<div class="score-row">${window.escHtml(p1.avatar||'😶')} <b>${window.escHtml(p1.name)}</b>${streakBadge(p1.id)} — <span class="score-num">${Number(p1.score)}</span>${ratingBadge(p1.id)}</div>
            <div class="score-row">${window.escHtml(p2.avatar||'😶')} <b>${window.escHtml(p2.name)}</b>${streakBadge(p2.id)} — <span class="score-num">${Number(p2.score)}</span>${ratingBadge(p2.id)}</div>`;
        }
        const labelCombo = window.t ? window.t('max_combo') : 'Max combo';
        const labelErrors = window.t ? window.t('errors_count') : 'Errors';
        html += `<div class="game-over-stat-row">🔥 ${labelCombo}: <b>×${data.maxComboMultiplier || 1}</b><span class="game-over-stat-sep"></span>❌ ${labelErrors}: <b>${data.failedFlips || 0}</b></div>`;
        // Точность каждого игрока: доля успешных вскрытий пар
        if (p2) {
            const labelAcc = window.t ? window.t('game_over_accuracy') : 'Accuracy';
            const accRow = (pl) => {
                const st = _moveStats[String(pl.id)];
                const total = st ? st.matches + (st.errors || 0) : 0;
                if (!total) return '';
                const acc = Math.round((st.matches / total) * 100);
                return `<div class="game-over-acc-row"><span class="game-over-acc-player">${window.escHtml(pl.avatar||'😶')} ${window.escHtml(pl.name)}</span><span class="game-over-acc-val">${labelAcc}: <b>${acc}%</b> (${st.matches}/${total})</span></div>`;
            };
            html += accRow(p1) + accRow(p2);
        }
        scoresEl.innerHTML = html;
    }

    if (modal) modal.classList.remove('hidden');

    // Rematch button — only for PvP games
    const rematchWrap = document.getElementById('rematchWrap');
    const rematchStatusMsg = document.getElementById('rematchStatusMsg');
    if (rematchWrap) rematchWrap.classList.add('hidden');
    if (rematchStatusMsg) { rematchStatusMsg.textContent = ''; rematchStatusMsg.classList.add('hidden'); }
    const rematchBtn = document.getElementById('rematchBtn');
    if (rematchBtn) rematchBtn.disabled = false;

    if (data.rematchKey && !data.isBotMatch && !amISpectator) {
        _rematchKey = data.rematchKey;
        if (rematchWrap) rematchWrap.classList.remove('hidden');
        startRematchCountdown(30);
    }

    if (isWin && !amISpectator) {
        const container = document.getElementById('confettiContainer');
        if (container) {
            container.innerHTML = '';
            createConfetti(container, 70);
            setTimeout(() => { container.innerHTML = ''; }, 5500);
        }
    }

    if (gameChatPanel) gameChatPanel.classList.add('hidden');
    gameChatOpen = false;

    // Свой новый рейтинг/лига — сразу в бейдж юзер-бара
    if (!amISpectator && data.ratings) {
        const mine = data.ratings[String(window.currentUserId)];
        if (mine && typeof mine.new === 'number') {
            window.updateMyLeagueBadge({ rating: mine.new, leagueKey: mine.leagueKey, leagueEmoji: mine.leagueEmoji });
            // Пересечение границы лиг — тост-поздравление (или предупреждение)
            if (mine.leagueChanged && typeof window.showToast === 'function') {
                const to = mine.leagueChanged.to;
                const leagueName = `${to.emoji} ${window.t(to.key)}`;
                const key = mine.leagueChanged.direction === 'down' ? 'league_down_toast' : 'league_up_toast';
                window.showToast(window.t(key).replace('{league}', leagueName));
            }
        }
    }
});

safeOn('chatUnmuted', () => {
    if (gameChatInput) gameChatInput.disabled = false;
    if (typeof window.showChatMuteToast === 'function') window.showChatMuteToast(window.t('chat_unmuted'));
});

safeOn('chatMuted', (data) => {
    if (!data || typeof data !== 'object') return;
    const remaining = data.remainingMinutes || '?';
    const msg = data.isBanned
        ? window.t('chat_muted_banned')
        : window.t('chat_muted_status').replace('{min}', remaining);
    if (typeof window.showChatMuteToast === 'function') window.showChatMuteToast(msg);
    else {
        let toast = document.getElementById('chatMuteToast');
        if (!toast) { toast = document.createElement('div'); toast.id = 'chatMuteToast'; toast.className = 'chat-mute-toast'; document.body.appendChild(toast); }
        toast.textContent = msg; toast.classList.add('visible');
        clearTimeout(toast._timeout); toast._timeout = setTimeout(() => toast.classList.remove('visible'), 4000);
    }
    if (gameChatInput) gameChatInput.disabled = true;
});

safeOn('chatWarning', (data) => {
    if (!data || typeof data !== 'object') return;
    const v = data.violations || 0, max = data.maxBeforeBan || 6;
    const msg = `${window.t('chat_muted_warning')} (${v}/${max})`;
    if (typeof window.showChatMuteToast === 'function') window.showChatMuteToast(msg);
});

if (document.getElementById('backToLobbyBtn')) document.getElementById('backToLobbyBtn').onclick = () => { clearRematchTimer(); window.isLocalGame = false; window.localCardClickHandler = null; location.reload(); };
if (document.getElementById('rematchBtn')) document.getElementById('rematchBtn').onclick = () => {
    if (!_rematchKey) return;
    const btn = document.getElementById('rematchBtn');
    if (btn) btn.disabled = true;
    if (window.socket) window.socket.emit('requestRematch', { key: _rematchKey });
};
if (document.getElementById('exitLobbyBtn')) document.getElementById('exitLobbyBtn').onclick = () => { window.isLocalGame = false; window.localCardClickHandler = null; location.reload(); };

window.flipCard = flipCard;
window.unflipCards = unflipCards;
window.showCombo = showCombo;
window.showScoreFloat = showScoreFloat;
window.createConfetti = createConfetti;

safeOn('roomClosed', (reasonCode) => {
    hideReconnectOverlay();
    const code = typeof reasonCode === 'string' ? reasonCode : 'opponent_left';
    const overlay = document.getElementById('playerLeftOverlay');
    if (overlay) {
        const iconEl = document.getElementById('playerLeftIcon');
        const textEl = document.getElementById('playerLeftText');
        const titleEl = document.getElementById('playerLeftTitle');
        const btnEl = document.getElementById('playerLeftBtn');
        const icons = { opponent_left: '🚪', room_closed: '🚫', kicked: '👢', game_abandoned: '👋' };
        if (iconEl) iconEl.textContent = icons[code] || '⚠️';
        if (titleEl) titleEl.textContent = window.t('alert_title');
        if (textEl) textEl.textContent = window.t(code);
        if (btnEl) { btnEl.textContent = window.t('btn_back_lobby'); btnEl.onclick = () => location.reload(); }
        overlay.classList.remove('hidden');
        requestAnimationFrame(() => overlay.classList.add('pl-active'));
    } else {
        const modal = document.getElementById('customAlertModal');
        const textEl2 = document.getElementById('customAlertText');
        const btnOk = document.getElementById('customAlertBtn');
        if (modal && textEl2 && btnOk) {
            textEl2.textContent = window.t(code);
            modal.classList.remove('hidden');
            btnOk.onclick = () => location.reload();
        } else {
            alert(window.t(code));
            location.reload();
        }
    }
});
