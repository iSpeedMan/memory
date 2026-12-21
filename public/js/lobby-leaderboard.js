// ==================== LEADERBOARD ====================
const rankEmojis = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
// Вкладка «Рейтинг» (Elo) — по умолчанию; категории — вторая вкладка
let leaderboardMode = 'rating';
let currentLeaderboardCategory = 'rating';
let lastLeaderboardData = null;
const leaderSearch = document.getElementById('leaderSearch');

// Лестница лиг — синхронно с LEAGUES в services/ratingService.js
// (порог пересчитан там же; эмодзи дублируем, названия берём из i18n по ключу)
const LEAGUE_LADDER = [
    { key: 'league_passenger',      emoji: '🎫', min: -Infinity, max: 1099 },
    { key: 'league_conductor',      emoji: '🎟️', min: 1100, max: 1199 },
    { key: 'league_trainee',        emoji: '🧹', min: 1200, max: 1299 },
    { key: 'league_assistant',      emoji: '🚉', min: 1300, max: 1399 },
    { key: 'league_driver',         emoji: '🚇', min: 1400, max: 1499 },
    { key: 'league_dispatcher',     emoji: '🎛️', min: 1500, max: 1599 },
    { key: 'league_station_master', emoji: '🏢', min: 1600, max: 1699 },
    { key: 'league_director',       emoji: '🏛️', min: 1700, max: 1799 },
    { key: 'league_legend',         emoji: '👑', min: 1800, max: Infinity },
];

function _leagueName(key) {
    return key && window.t ? window.t(key) : '';
}

// Лига игрока по рейтингу (тот же алгоритм, что getLeague на сервере)
function _leagueOf(rating) {
    const r = Number(rating) || 1500;
    return LEAGUE_LADDER.find(l => r >= l.min && r <= l.max) || LEAGUE_LADDER[0];
}

// Ячейка рейтинга в строке: только число; лестница лиг показывается
// в общем тултипе при наведении/тапе (см. _showLeagueTip)
function _ratingCellHtml(rating) {
    return `<span class="leader-rating" data-rating="${Number(rating)}" tabindex="0"><b class="leader-rating-num">${Number(rating)}</b></span>`;
}

// Бейдж лиги в юзер-баре. info: { rating, leagueKey, leagueEmoji } или null
// (админ вне рейтинга). Источники: /api/leaderboard/me, gameOver, ratingReset.
window.updateMyLeagueBadge = function (info) {
    const badge = document.getElementById('currentUserLeagueBadge');
    if (!badge) return;
    if (!info || info.rating === null || info.rating === undefined || !info.leagueEmoji) {
        badge.textContent = '';
        badge.title = '';
        badge.classList.add('hidden');
        return;
    }
    badge.textContent = info.leagueEmoji;
    const name = _leagueName(info.leagueKey);
    badge.title = name ? `${name} · ${info.rating}` : String(info.rating);
    badge.classList.remove('hidden');
};

// Одна строка списка (топ или поиск); isRating — справа ячейка Elo с тултипом лиг
function _entryHtml(u, rankLabel, isRating) {
    const frameClass = ['frame-silver','frame-gold','frame-neon','frame-champion','frame-ember'].includes(u.frameClass) ? u.frameClass : '';
    const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(u.nameColor || '') ? u.nameColor : '';
    const titleColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(u.titleColor || '') ? u.titleColor : '';
    const title = u.titleLabel
        ? `<small class="leaderboard-player-title" style="${titleColor ? `color:${titleColor}` : ''}">${window.escHtml(window.titleName ? window.titleName(u.titleKey, u.titleLabel) : u.titleLabel)}</small>`
        : '';
    const valueHtml = isRating
        ? _ratingCellHtml(u.rating !== undefined ? u.rating : u.totalScore)
        : `<b>${Number(u.totalScore)}</b>`;
    return `<div class="metro-list-item leaderboard-entry ${frameClass}" data-username="${window.escHtml(u.username)}">
        <span class="leaderboard-player"><span class="leaderboard-rank">${rankLabel}</span><span class="leaderboard-player-avatar">${window.escHtml(u.avatar || '😶')}</span><span class="leaderboard-player-name" style="${nameColor ? `color:${nameColor}` : ''}">${window.escHtml(u.username)}${title}</span></span>
        ${valueHtml}
    </div>`;
}

function renderLeaderboard(data) {
    if (!leaderBox) return;
    lastLeaderboardData = data;
    const isRating = currentLeaderboardCategory === 'rating';
    let myRowFound = false;
    leaderBox.innerHTML = data.map((u, i) => {
        const emoji = rankEmojis[i] || `${i + 1}.`;
        if (u.username === window.currentUsername) myRowFound = true;
        return _entryHtml(u, emoji, isRating);
    }).join('') || `<div class="metro-list-item text-dim">${window.t('empty_leader')}</div>`;

    // Рейтинг: своё место за пределами топ-10 подтягиваем отдельным запросом
    if (isRating && !myRowFound) _loadMyRatingRow();
}

// /api/leaderboard/me: обновляет бейдж лиги и добавляет строку
// «ваше место», если игрока нет в топ-10
async function _loadMyRatingRow() {
    try {
        const res = await fetch('/api/leaderboard/me');
        if (!res.ok) return;
        const me = await res.json();
        window.updateMyLeagueBadge(me);
        if (!me || me.rating === null || me.rating === undefined) return;
        if (!leaderBox || currentLeaderboardCategory !== 'rating') return;
        // Уже в топ-10 — строка не нужна
        if (Array.isArray(lastLeaderboardData) && lastLeaderboardData.some(u => u.username === window.currentUsername)) return;
        let foot = leaderBox.querySelector('.leaderboard-me-row');
        if (!foot) {
            foot = document.createElement('div');
            foot.className = 'metro-list-item leaderboard-me-row';
            leaderBox.appendChild(foot);
        }
        foot.innerHTML = `<span class="leaderboard-player"><span class="leaderboard-rank">#${me.rank !== undefined && me.rank !== null ? me.rank : '—'}</span><span class="leaderboard-player-avatar">${window.escHtml(window.currentUserAvatar || '😶')}</span><span class="leaderboard-player-name">${window.escHtml(window.currentUsername || '')}</span></span>${_ratingCellHtml(me.rating)}`;
    } catch (_) {}
}

window.socket.on('leaderboardUpdate', (payload) => {
    // Пока открыт поиск игрока — не затираем результаты апдейтами топа
    if (_searchActive && currentLeaderboardCategory === 'rating') return;
    if (payload.category === currentLeaderboardCategory || payload.category === 'all') {
        renderLeaderboard(payload.data);
    }
});

function subscribeLeaderboard(category) {
    if (currentLeaderboardCategory !== category) {
        window.socket.emit('unsubscribeLeaderboard', currentLeaderboardCategory);
    }
    currentLeaderboardCategory = category;
    window.socket.emit('subscribeLeaderboard', category);
}

const leaderTabRating = document.getElementById('leaderTabRating');
const leaderTabCats = document.getElementById('leaderTabCats');

function setLeaderboardMode(mode) {
    leaderboardMode = (mode === 'cats') ? 'cats' : 'rating';
    const cat = leaderboardMode === 'rating' ? 'rating' : (leaderCat ? leaderCat.value : 'all');
    if (leaderTabRating) leaderTabRating.classList.toggle('active', leaderboardMode === 'rating');
    if (leaderTabCats) leaderTabCats.classList.toggle('active', leaderboardMode === 'cats');
    if (leaderCat) leaderCat.classList.toggle('hidden', leaderboardMode === 'rating');
    // Поиск игрока виден только во вкладке «Рейтинг»; при смене вкладки сбрасываем
    if (leaderSearch) {
        leaderSearch.classList.toggle('hidden', leaderboardMode !== 'rating');
        if (leaderSearch.value) leaderSearch.value = '';
    }
    _resetSearchState();
    subscribeLeaderboard(cat);
}

if (leaderTabRating) leaderTabRating.onclick = () => setLeaderboardMode('rating');
if (leaderTabCats) leaderTabCats.onclick = () => setLeaderboardMode('cats');
if (leaderCat) leaderCat.onchange = () => { if (leaderboardMode === 'cats') subscribeLeaderboard(leaderCat.value); };
// Стартовое состояние UI: активна вкладка «Рейтинг», селект категорий скрыт,
// поиск игрока виден
if (leaderTabRating) leaderTabRating.classList.add('active');
if (leaderTabCats) leaderTabCats.classList.remove('active');
if (leaderCat) leaderCat.classList.add('hidden');
if (leaderSearch) leaderSearch.classList.remove('hidden');
window.socket.on('connect', () => { subscribeLeaderboard(currentLeaderboardCategory); });
window.onSocketReconnect = function() { subscribeLeaderboard(currentLeaderboardCategory); };

// Свой рейтинг/лига в юзер-баре сразу после загрузки лобби
_loadMyRatingRow();

if (leaderBox) {
    leaderBox.addEventListener('click', (e) => {
        // Тап по ячейке рейтинга — это тултип лиг (свой обработчик ниже),
        // профиль не открываем
        if (e.target.closest('.leader-rating')) return;
        const entry = e.target.closest('.leaderboard-entry');
        if (entry && entry.dataset.username) {
            openPublicProfile(entry.dataset.username);
        }
    });
}

// ==================== ПОИСК ИГРОКА (вкладка «Рейтинг») ====================
let _searchTimer = null;
let _searchSeq = 0;
let _searchActive = false;

function _resetSearchState() {
    if (_searchTimer) { clearTimeout(_searchTimer); _searchTimer = null; }
    _searchSeq++;
    _searchActive = false;
}

if (leaderSearch) {
    leaderSearch.addEventListener('input', () => {
        clearTimeout(_searchTimer);
        const q = leaderSearch.value.trim();
        if (!q) {
            // Пустой запрос — возвращаем обычный топ-10 (подписка не снималась)
            _resetSearchState();
            if (currentLeaderboardCategory === 'rating' && Array.isArray(lastLeaderboardData)) {
                renderLeaderboard(lastLeaderboardData);
            }
            return;
        }
        _searchTimer = setTimeout(() => _runPlayerSearch(q), 250);
    });
}

// /api/leaderboard/search: топ-10 совпадений по имени с глобальным местом
async function _runPlayerSearch(q) {
    const seq = ++_searchSeq;
    _searchActive = true;
    try {
        const res = await fetch('/api/leaderboard/search?q=' + encodeURIComponent(q));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const rows = await res.json();
        // Показываем только самый свежий ответ и только если мы всё ещё на «Рейтинге»
        if (seq !== _searchSeq || !leaderBox || currentLeaderboardCategory !== 'rating') return;
        renderSearchResults(Array.isArray(rows) ? rows : []);
    } catch (_) {
        if (seq === _searchSeq && leaderBox && currentLeaderboardCategory === 'rating') {
            renderSearchResults(null);
        }
    }
}

function renderSearchResults(rows) {
    if (!leaderBox) return;
    if (!rows || !rows.length) {
        leaderBox.innerHTML = `<div class="metro-list-item text-dim">${window.t('leader_search_empty')}</div>`;
        return;
    }
    leaderBox.innerHTML = rows.map(u => {
        // rank от сервера — глобальное место игрока, а не позиция в выдаче
        const rankLabel = (u.rank !== undefined && u.rank !== null) ? (rankEmojis[u.rank - 1] || `#${u.rank}`) : '—';
        return _entryHtml(u, rankLabel, true);
    }).join('');
}

// ==================== ТУЛТИП ЛИГ ====================
// Один общий элемент с position:fixed: .metro-list имеет overflow-y:auto
// и обрезал бы тултип, спозиционированный внутри строки
let _tipEl = null;
let _tipPinned = null;      // ячейка, «закреплённая» кликом (мобильные тапы)
let _leagueTipHtmlCache = {};

function _leagueTipHtml(currentKey) {
    if (_leagueTipHtmlCache[currentKey]) return _leagueTipHtmlCache[currentKey];
    const curIdx = LEAGUE_LADDER.findIndex(l => l.key === currentKey);
    const html = LEAGUE_LADDER.map((l, i) => {
        // Диапазон: «< 1100» для низшей, «1800+» для высшей лиги
        const range = l.min === -Infinity ? `< ${l.max + 1}` : (l.max === Infinity ? `${l.min}+` : `${l.min}–${l.max}`);
        const cls = 'league-tip-row' + (i === curIdx ? ' current' : (i < curIdx ? ' passed' : ''));
        return `<div class="${cls}"><span class="league-tip-emoji">${l.emoji}</span><span class="league-tip-name">${window.escHtml(_leagueName(l.key))}</span><span class="league-tip-range">${range}</span></div>`;
    }).join('');
    _leagueTipHtmlCache[currentKey] = html;
    return html;
}

function _ensureTip() {
    if (_tipEl) return _tipEl;
    _tipEl = document.createElement('div');
    _tipEl.id = 'leagueTip';
    _tipEl.className = 'league-tip hidden';
    _tipEl.addEventListener('mouseleave', () => { if (!_tipPinned) _hideLeagueTip(); });
    document.body.appendChild(_tipEl);
    return _tipEl;
}

function _hideLeagueTip() {
    _tipPinned = null;
    if (_tipEl) _tipEl.classList.add('hidden');
}

function _showLeagueTip(cell, pin) {
    const rating = Number(cell.dataset.rating);
    if (!Number.isFinite(rating)) return;
    const lg = _leagueOf(rating);
    const tip = _ensureTip();
    tip.innerHTML = _leagueTipHtml(lg.key);
    tip.classList.remove('hidden');
    // У якоря, но в пределах вьюпорта; снизу нет места — раскрываем вверх
    const r = cell.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = Math.min(Math.max(r.right - tw, 8), window.innerWidth - tw - 8);
    let top = r.bottom + 4;
    if (top + th > window.innerHeight - 8) top = r.top - th - 4;
    if (top < 8) top = 8;
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
    _tipPinned = pin ? cell : null;
}

if (leaderBox) {
    // Делегирование: строки перерисовываются при каждом апдейте
    leaderBox.addEventListener('mouseover', (e) => {
        if (_tipPinned) return;
        const cell = e.target.closest('.leader-rating');
        if (cell) _showLeagueTip(cell, false);
    });
    leaderBox.addEventListener('mouseout', (e) => {
        if (_tipPinned) return;
        const cell = e.target.closest('.leader-rating');
        // Не прячем, если курсор ушёл в сам тултип
        if (cell && !(_tipEl && _tipEl.contains(e.relatedTarget))) _hideLeagueTip();
    });
    leaderBox.addEventListener('focusin', (e) => {
        const cell = e.target.closest('.leader-rating');
        if (cell && !_tipPinned) _showLeagueTip(cell, false);
    });
    leaderBox.addEventListener('focusout', () => { if (!_tipPinned) _hideLeagueTip(); });
    // Тап по рейтингу (сенсорные экраны): показать/скрыть тултип, профиль не открывать
    leaderBox.addEventListener('click', (e) => {
        const cell = e.target.closest('.leader-rating');
        if (!cell) return;
        e.stopPropagation();
        e.preventDefault();
        if (_tipPinned === cell) _hideLeagueTip();
        else _showLeagueTip(cell, true);
    });
}
// Закрытие закреплённого тултипа кликом в любом другом месте
document.addEventListener('click', () => { if (_tipPinned) _hideLeagueTip(); });
window.addEventListener('resize', _hideLeagueTip);

// ==================== PUBLIC PROFILE ====================
function closePublicProfile() {
    const modal = document.getElementById('publicProfileModal');
    if (modal) modal.classList.add('hidden');
    window.modalPop('publicProfile');
}

function _pubFrameStyle(cssClass) {
    switch (cssClass) {
        case 'frame-silver':   return 'box-shadow:0 0 0 3px #c0c0c0;border-radius:6px;';
        case 'frame-gold':     return 'box-shadow:0 0 0 3px #ffd700,0 0 12px rgba(255,215,0,0.5);border-radius:6px;';
        case 'frame-neon':     return 'box-shadow:0 0 0 2px #06b6d4,0 0 14px rgba(6,182,212,0.6);border-radius:6px;';
        case 'frame-champion': return 'box-shadow:0 0 0 3px #9333ea,0 0 20px rgba(147,51,234,0.7);border-radius:6px;';
        case 'frame-ember':    return 'box-shadow:0 0 0 3px #f97316,0 0 16px rgba(249,115,22,0.75);border-radius:6px;';
        default: return '';
    }
}

async function openPublicProfile(username) {
    const modal = document.getElementById('publicProfileModal');
    const content = document.getElementById('publicProfileContent');
    if (!modal || !content) return;
    _hideLeagueTip();
    modal.classList.remove('hidden');
    window.modalPush('publicProfile', closePublicProfile);
    content.innerHTML = `<div class="text-dim text-center">${window.t('pub_profile_loading')}</div>`;
    try {
        const res = await fetch(`/api/user/${encodeURIComponent(username)}/profile`);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const pvp = data.pvp || { total: 0, wins: 0, draws: 0, losses: 0 };
        const winRate = pvp.total > 0 ? Math.round((pvp.wins / pvp.total) * 100) : 0;
        const achs = data.achievements || [];
        const genderIcon = data.gender === 'male' ? '♂' : data.gender === 'female' ? '♀' : '';
        const genderLabel = data.gender === 'male'
            ? window.t('pub_profile_gender_male')
            : data.gender === 'female' ? window.t('pub_profile_gender_female') : '';

        const cos = data.cosmetics || {};
        const frameStyle = _pubFrameStyle(cos.avatar_frame?.css_class || '');
        const titleData = cos.title;
        const nameColor = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(cos.name_color?.color || '') ? cos.name_color.color : '';
        const showTitle = titleData?.label && titleData?.css_class && titleData.css_class !== 'shop-title-none';
        const titleText = showTitle && window.titleName ? window.titleName(titleData.item_key, titleData.label) : (titleData?.label || '');
        const titleHtml = showTitle
            ? `<span class="shop-title-badge ${window.escHtml(titleData.css_class)}" style="color:${/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(titleData.color || '') ? titleData.color : '#fff'}">${window.escHtml(titleText)}</span>`
            : '';

        content.innerHTML = `
            <div class="pub-profile-header">
                <span class="pub-profile-avatar" style="${frameStyle}">${window.escHtml(data.avatar || '😶')}</span>
                <div class="pub-profile-name-col">
                <span class="pub-profile-username" style="${nameColor ? `color:${nameColor}` : ''}">${window.escHtml(data.username)}${genderIcon ? ` <span class="pub-profile-gender" title="${window.escHtml(genderLabel)}">${genderIcon}</span>` : ''}</span>
                    ${titleHtml}
                </div>
            </div>
            <div class="metro-stats-grid pvp-stats-grid mt-m">
                <div class="stat-tile"><div class="stat-count">${pvp.total}</div><div class="stat-cat">${window.t('stat_total')}</div></div>
                <div class="stat-tile"><div class="stat-count text-accent">${pvp.wins}</div><div class="stat-cat">${window.t('stat_wins')}</div></div>
                <div class="stat-tile"><div class="stat-count">${pvp.losses}</div><div class="stat-cat">${window.t('stat_losses')}</div></div>
                <div class="stat-tile"><div class="stat-count">${winRate}%</div><div class="stat-cat">${window.t('stat_winrate')}</div></div>
            </div>
            ${(data.bot && data.bot.length > 0) ? `
                <h3 class="metro-subtitle mt-l mb-s">${window.t('stat_bot_title')}</h3>
                <div class="metro-list">
                    ${data.bot.map(b => {
                        const botWr = b.total > 0 ? Math.round((b.wins / b.total) * 100) : 0;
                        const diffLabel = window.t('stat_' + (b.bot_difficulty || 'medium'));
                        return `<div class="metro-list-item">
                            <span>${diffLabel}</span>
                            <span>${b.wins}/${b.total} <span class="text-accent">(${botWr}%)</span></span>
                        </div>`;
                    }).join('')}
                </div>
            ` : ''}
            ${data.rating ? `
                <div class="metro-stats-grid pub-rating-grid mt-m">
                    <div class="stat-tile">
                        <div class="stat-count"><span class="leader-league-emoji">${window.escHtml(data.rating.leagueEmoji || '')}</span> ${Number(data.rating.rating)}</div>
                        <div class="stat-cat">${window.escHtml(_leagueName(data.rating.leagueKey))}</div>
                    </div>
                    <div class="stat-tile"><div class="stat-count text-accent">${Number(data.rating.peak)}</div><div class="stat-cat">${window.t('stat_peak')}</div></div>
                    <div class="stat-tile"><div class="stat-count">${Number(data.rating.games)}</div><div class="stat-cat">${window.t('rating_games_lbl')}</div></div>
                </div>
            ` : ''}
            ${achs.length > 0 ? `
                <h3 class="metro-subtitle mt-l mb-s" data-i18n="ach_title">${window.t('ach_title')}</h3>
                <div class="achievements-grid">
                    ${achs.map(a => `<div class="achievement-tile">
                        <div class="achievement-icon">${window.escHtml(a.icon || '🏆')}</div>
                        <div class="achievement-info">
                            <div class="achievement-name">${window.escHtml(window.currentLang === 'ru' ? (a.name_ru || a.name_en) : (a.name_en || a.name_ru))}</div>
                        </div>
                    </div>`).join('')}
                </div>
            ` : ''}
        `;
    } catch (e) {
        content.innerHTML = `<div class="text-dim text-center">${window.t('pub_profile_error')}</div>`;
    }
}


const closePublicProfileBtn = document.getElementById('closePublicProfileBtn');
if (closePublicProfileBtn) closePublicProfileBtn.onclick = closePublicProfile;
const pubProfileModal = document.getElementById('publicProfileModal');
if (pubProfileModal) window.addSwipeClose(pubProfileModal, closePublicProfile);

// ==================== LEADERBOARD TOGGLE ====================
const lbToggleBtn = document.getElementById('leaderboardToggleBtn');
const lbCloseBtn = document.getElementById('closeLeaderboardBtn');
const lbWrapper = document.getElementById('leaderboardWrapper');

function closeLeaderboard() {
    if (lbWrapper) lbWrapper.classList.remove('show-modal');
    _hideLeagueTip();
    window.modalPop('leaderboard');
}

if (lbToggleBtn && lbWrapper) {
    lbToggleBtn.onclick = () => {
        lbWrapper.classList.add('show-modal');
        window.modalPush('leaderboard', closeLeaderboard);
    };
}
if (lbCloseBtn) lbCloseBtn.onclick = closeLeaderboard;
if (lbWrapper) window.addSwipeClose(lbWrapper, closeLeaderboard);

// ==================== ПЛАНОВЫЙ СБРОС РЕЙТИНГА ====================
// Баннер в лобби: «сброс будет тогда-то» (показывается всем, пока план активен),
// в момент сброса — тост «сброс произошёл» и обновление рейтинга.
let _resetBannerTimer = null;

function _fmtResetCountdown(scheduledAt) {
    const diff = scheduledAt - Date.now();
    if (diff <= 0) return '';
    const mins = Math.floor(diff / 60000);
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    let t = '';
    if (days > 0) t += `${days} ${window.t('rating_d_short')} `;
    if (hours > 0) t += `${hours} ${window.t('rating_h_short')} `;
    t += `${m} ${window.t('rating_m_short')}`;
    return t.trim();
}

function showRatingResetBanner(scheduledAt) {
    const banner = document.getElementById('ratingResetBanner');
    if (!banner) return;
    banner.classList.remove('hidden');
    const render = () => {
        const when = new Date(scheduledAt).toLocaleString();
        const left = _fmtResetCountdown(scheduledAt);
        banner.innerHTML = `♻️ ${window.escHtml(window.t('rating_reset_banner'))}: <b>${window.escHtml(when)}</b>`
            + (left ? ` <span class="rating-reset-left">(${window.escHtml(window.t('rating_reset_in'))} ${window.escHtml(left)})</span>` : '');
    };
    render();
    if (_resetBannerTimer) clearInterval(_resetBannerTimer);
    _resetBannerTimer = setInterval(render, 30000);
}

function hideRatingResetBanner() {
    const banner = document.getElementById('ratingResetBanner');
    if (banner) banner.classList.add('hidden');
    if (_resetBannerTimer) { clearInterval(_resetBannerTimer); _resetBannerTimer = null; }
}

window.socket.on('ratingResetScheduled', (d) => {
    if (!d || !d.scheduledAt) return;
    showRatingResetBanner(Number(d.scheduledAt));
    if (typeof window.showToast === 'function') {
        window.showToast(window.t('rating_reset_scheduled_toast').replace('{time}', new Date(Number(d.scheduledAt)).toLocaleString()));
    }
});

window.socket.on('ratingResetCancelled', () => hideRatingResetBanner());

window.socket.on('ratingReset', () => {
    hideRatingResetBanner();
    if (typeof window.showToast === 'function') window.showToast(window.t('rating_reset_done_toast'));
    // После сброса у всех 1500 — обновляем бейдж лиги и топ
    _loadMyRatingRow();
    if (currentLeaderboardCategory === 'rating') subscribeLeaderboard('rating');
});
