// games/memory.js — клиентский модуль игры «Память» (контракт docs/GAME_MODULE.md).
// Загружается ПОСЛЕ game.js (shell): использует его safeOn/domCache/showScoreFloat.
// Shell вызывает хуки window.GameClient; подписки на игровые события модуль вешает сам.

const board = document.getElementById('board');
let currentRoomCategory = '';
let currentGridSize = 6;
let currentTotalPairs = 18;
let currentCategoryEmojis = null;
let comboCounters = {};
let _moveStats = {}; // точность игрока: { attemptsKey: { matches, errors } }
let prevScores = {};
let _imgPreloadRunId = 0;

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


// Восстановление доски после переподключения (payload = rejoinState модуля)
function applyRejoinState(data) {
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
}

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

// Игровые метрики в модалке итогов: макс. комбо, ошибки, точность игроков
function gameOverExtrasHtml(data, p1, p2) {
    let html = '';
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
    return html;
}

const _hintRevealedCards = new Set();

// Dynamic hint settings (loaded from server on gameStart)
let _hintCosts = { reveal_one: 30, reveal_pair: 50, extra_turn: 40 };
let _hintLimit = 3;

// ==================== HINT STATE ====================
let _hintUsedCount = 0;
let _extraTurnActive = false;
let _hintGameActive = false;

function _updateCostLabels() {
    const map = { reveal_one: 'hintCost_reveal_one', reveal_pair: 'hintCost_reveal_pair', extra_turn: 'hintCost_extra_turn' };
    Object.entries(map).forEach(([key, elId]) => {
        const el = document.getElementById(elId);
        if (el) el.textContent = _hintCosts[key];
    });
    const countEl = document.getElementById('hintCountDisplay');
    if (countEl) countEl.textContent = _hintLimit - _hintUsedCount;
}

function setHintButtonsVisible(visible) {
    const wrap = document.getElementById('hintBtnsWrap');
    if (wrap) wrap.classList.toggle('hidden', !visible);
    _hintGameActive = visible;
    if (visible) {
        _hintUsedCount = 0;
        _extraTurnActive = false;
        _hintRevealedCards.clear();
    }
    _updateHintButtons();
}
window.setHintButtonsVisible = setHintButtonsVisible;

function _updateHintButtons() {
    const coins = window._myCoins || 0;
    const remaining = _hintLimit - _hintUsedCount;
    [
        { id: 'hintRevealOneBtn', cost: _hintCosts.reveal_one },
        { id: 'hintRevealPairBtn', cost: _hintCosts.reveal_pair },
        { id: 'hintExtraTurnBtn', cost: _hintCosts.extra_turn },
    ].forEach(({ id, cost }) => {
        const btn = document.getElementById(id);
        if (!btn) return;
        btn.disabled = remaining <= 0 || coins < cost;
        btn.classList.toggle('hint-btn-unaffordable', coins < cost && remaining > 0);
    });
    const countEl = document.getElementById('hintCountDisplay');
    if (countEl) countEl.textContent = Math.max(0, remaining);
    const etBtn = document.getElementById('hintExtraTurnBtn');
    if (etBtn) etBtn.classList.toggle('hint-btn-active', _extraTurnActive);
    _updateCostLabels();
}

function _sendHint(type) {
    if (!_hintGameActive) return;
    if (_hintUsedCount >= _hintLimit) {
        if (typeof window.showToast === 'function') window.showToast(window.t ? window.t('hint_limit_reached') : 'Hint limit reached!');
        return;
    }
    if ((window._myCoins || 0) < _hintCosts[type]) {
        if (typeof window.showToast === 'function') window.showToast(window.t ? window.t('hint_not_enough_coins') : 'Not enough Memcoin!');
        return;
    }
    window.socket.emit('useHint', { type });
}

// ==================== HINT REVEAL ====================
const HINT_SHOW_MS = 2500;

window.socket.on('hintReveal', (data) => {
    if (!data || !data.type) return;
    _hintUsedCount++;

    if (data.type === 'extra_turn') {
        _extraTurnActive = true;
        _updateHintButtons();
        if (typeof window.showToast === 'function') window.showToast(window.t ? window.t('hint_extra_turn_active') : '🔄 Extra turn active!');
        return;
    }

    _updateHintButtons();
    if (!Array.isArray(data.cards) || !data.cards.length) return;

    const indices = data.cards.map(c => c.index);

    data.cards.forEach(card => {
        if (typeof window.flipCard === 'function') window.flipCard(card.index, card.value);
    });

    setTimeout(() => {
        indices.forEach(idx => _hintRevealedCards.add(idx));
        if (typeof window.unflipCards === 'function') window.unflipCards(indices);
        setTimeout(() => {
            const board = document.getElementById('board');
            if (!board) return;
            indices.forEach(idx => {
                const card = board.children[idx];
                if (card && !card.classList.contains('matched')) card.classList.add('hint-revealed');
            });
        }, 350);
    }, HINT_SHOW_MS);
});

window.socket.on('extraTurnUsed', () => {
    _extraTurnActive = false;
    _updateHintButtons();
    if (typeof window.showToast === 'function') window.showToast(window.t ? window.t('hint_extra_turn_used') : '🔄 Extra turn used!');
});

window.socket.on('hintError', (data) => {
    if (!data) return;
    if (data.reason === 'limit_reached' || data.reason === 'not_enough_coins') _hintUsedCount = Math.max(0, _hintUsedCount - 1);
    const msg = data.reason === 'not_enough_coins'
        ? (window.t ? window.t('hint_not_enough_coins') : 'Not enough Memcoin!')
        : data.reason === 'limit_reached'
            ? (window.t ? window.t('hint_limit_reached') : 'Hint limit reached!')
            : (window.t ? window.t('hint_no_cards') : 'Hint unavailable');
    _updateHintButtons();
    if (typeof window.showToast === 'function') window.showToast(msg);
});

window.socket.on('matchFound', () => {
    setTimeout(() => {
        const board = document.getElementById('board');
        if (!board) return;
        board.querySelectorAll('.hint-revealed.matched').forEach(el => el.classList.remove('hint-revealed'));
    }, 100);
});

// ==================== GAME LIFECYCLE ====================
window.socket.on('gameStart', (data) => {
    if (data && data.hintSettings) {
        const hs = data.hintSettings;
        if (Number.isFinite(hs.hint_limit) && hs.hint_limit > 0) _hintLimit = hs.hint_limit;
        if (Number.isFinite(hs.hint_cost_reveal_one)) _hintCosts.reveal_one = hs.hint_cost_reveal_one;
        if (Number.isFinite(hs.hint_cost_reveal_pair)) _hintCosts.reveal_pair = hs.hint_cost_reveal_pair;
        if (Number.isFinite(hs.hint_cost_extra_turn)) _hintCosts.extra_turn = hs.hint_cost_extra_turn;
    }
    setHintButtonsVisible(true);
});
window.socket.on('gameOver', () => { setHintButtonsVisible(false); });
window.socket.on('roomClosed', () => { setHintButtonsVisible(false); });

// Load hint settings from server on startup for display
fetch('/api/game-settings/hint-settings')
    .then(r => r.ok ? r.json() : null)
    .then(cfg => {
        if (!cfg) return;
        if (Number.isFinite(cfg.hint_limit) && cfg.hint_limit > 0) _hintLimit = cfg.hint_limit;
        if (Number.isFinite(cfg.hint_cost_reveal_one)) _hintCosts.reveal_one = cfg.hint_cost_reveal_one;
        if (Number.isFinite(cfg.hint_cost_reveal_pair)) _hintCosts.reveal_pair = cfg.hint_cost_reveal_pair;
        if (Number.isFinite(cfg.hint_cost_extra_turn)) _hintCosts.extra_turn = cfg.hint_cost_extra_turn;
        _updateCostLabels();
    })
    .catch(() => {});

// ==================== BUTTON WIRING ====================
document.addEventListener('DOMContentLoaded', () => {
    const b1 = document.getElementById('hintRevealOneBtn');
    const b2 = document.getElementById('hintRevealPairBtn');
    const b3 = document.getElementById('hintExtraTurnBtn');
    if (b1) b1.onclick = () => _sendHint('reveal_one');
    if (b2) b2.onclick = () => _sendHint('reveal_pair');
    if (b3) b3.onclick = () => _sendHint('extra_turn');
    _updateCostLabels();
});


// Экспорты, которые раньше давал game.js (local-game и hintReveal их используют)
window.flipCard = flipCard;
window.unflipCards = unflipCards;
window.showCombo = showCombo;

// Контракт shell ↔ клиент игры (§7): модуль регистрируется в реестре
// GameClientModules, shell маршрутизирует хуки по gameType комнаты.
// Плоский window.GameClient оставлен для совместимости (memory-local и тесты).
window.GameClientModules = window.GameClientModules || {};
window.GameClientModules.memory = {
    type: 'memory',
    // Игровая часть старта партии: категория/колода, доска, префлоа
    start(data) {
    currentRoomCategory = data.room.category;
    currentGridSize = data.room.gridSize || 6;
    currentTotalPairs = data.room.totalPairs || 18;
    currentCategoryEmojis = data.room.categoryEmojis || null;
    if (currentCategoryEmojis) window.icons[currentRoomCategory] = currentCategoryEmojis;
    const catDisp = document.getElementById('gameCategoryDisp');
    if (catDisp) catDisp.textContent = (window.categoryDisplayNames && window.categoryDisplayNames[currentRoomCategory]) || '';
    const _preloadUrls = (currentCategoryEmojis || window.icons[currentRoomCategory] || []).filter(v => typeof v === 'string' && v.startsWith('/uploads/'));
    if (_preloadUrls.length > 0) preloadCategoryImages(_preloadUrls);
        initBoard();
    },
    // Игровая часть spectateStart: состояние комнаты + восстановление доски
    spectate(data) {
    currentRoomCategory = data.room.category;
    currentGridSize = data.room.gridSize || 6;
    currentTotalPairs = data.room.totalPairs || 18;
    currentCategoryEmojis = data.room.categoryEmojis || null;
    if (currentCategoryEmojis) window.icons[currentRoomCategory] = currentCategoryEmojis;
    const catDisp = document.getElementById('gameCategoryDisp');
    if (catDisp) catDisp.textContent = (window.categoryDisplayNames && window.categoryDisplayNames[currentRoomCategory]) || '';
    const _specPreloadUrls = (currentCategoryEmojis || window.icons[currentRoomCategory] || []).filter(v => typeof v === 'string' && v.startsWith('/uploads/'));
    if (_specPreloadUrls.length > 0) preloadCategoryImages(_specPreloadUrls);
        initBoard();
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
    },
    // Переподключение к идущей партии (gameReconnect)
    rejoin(data) {
        applyRejoinState(data);
    },
    // Сброс состояния хода перед отрисовкой статуса (вызывается из updateGameStatus)
    initTurnState(room) {
    comboCounters = {};
    prevScores = {};
    _moveStats = {};
    room.players.forEach(p => {
        comboCounters[String(p.id)] = 0;
        prevScores[String(p.id)] = p.score || 0;
    });
        resetComboUi();
    },
    // Сброс комбо-UI при завершении партии (вызывается из gameOver)
    resetTurnUi() {
        resetComboUi();
    },
    // Дополнительные строки в #gameOverScores (return html-строка или '')
    gameOverExtras(data, p1, p2) {
        return gameOverExtrasHtml(data, p1, p2);
    }
};
// Совместимость: плоская ссылка на модуль памяти (oффлайн-режим и тесты)
window.GameClient = window.GameClientModules.memory;
