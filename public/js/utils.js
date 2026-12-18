(function() {
    const theme = localStorage.getItem('appTheme') || 'dark';
    if (theme === 'light') {
        document.documentElement.classList.add('theme-light');
        document.body && document.body.classList.add('theme-light');
    }
})();

window.escHtml = function(str) {
    if (str === null || str === undefined) return '';
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(str).replace(/[&<>"']/g, m => map[m]);
};

// Глобальный тост (в стиле achievement-toast). Раньше каждый модуль
// проверял typeof window.showToast === 'function' и молча пропускал
// уведомления — теперь он есть всегда, эмодзи передаётся в тексте.
window.showToast = function(text, type) {
    const toast = document.createElement('div');
    toast.className = 'achievement-toast shop-toast' + (type === 'error' ? ' shop-toast-error' : '');
    toast.innerHTML = `<div class="achievement-toast-body"><div class="achievement-toast-name">${window.escHtml(text)}</div></div>`;
    document.body.appendChild(toast);
    const hide = () => {
        toast.classList.add('toast-out');
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 520);
    };
    const timer = setTimeout(hide, 3200);
    toast.addEventListener('click', () => { clearTimeout(timer); hide(); });
};

// Перевод «если есть ключ, иначе null» — для динамических данных
// (категории, титулы, товары магазина), у которых есть фолбэк в БД.
window.tOpt = function(key) {
    const dict = window.translations && (window.translations[window.currentLang] || window.translations.en);
    if (!dict) return null;
    const val = dict[key];
    return (typeof val === 'string' && val !== key) ? val : null;
};

// Имя категории: ключ cat_<key_name> из словаря, иначе display_name из БД
// (админские категории останутся на языке, указанном админом).
window.categoryName = function(key, fallback) {
    if (!key) return fallback || '';
    return window.tOpt('cat_' + key) || fallback || key;
};

// Название товара магазина: словарь перекрывает старые сеяные записи,
// у которых name только на одном языке.
window.itemName = function(item) {
    if (!item) return '';
    const pd = item.preview_data || {};
    const lang = window.currentLang === 'ru' ? 'ru' : 'en';
    return pd['name_' + lang] || window.tOpt('shop_' + item.item_key) || pd.name_ru || pd.name_en || item.name || '';
};

// Подпись титула: словарь shop_title_<item_key> (тот же ключ, что и имя
// товара в магазине), иначе label из БД. Пустой label = титула нет —
// ничего не показываем (а не имя товара title_none).
window.titleName = function(key, label) {
    if (!key || !label) return label || '';
    return window.tOpt('shop_title_' + key) || label;
};

window._csrfToken = null;

window.fetchCsrfToken = async function() {
    try {
        const res = await window._origFetch('/api/csrf');
        const data = await res.json();
        window._csrfToken = data.token || null;
    } catch (e) {
        window._csrfToken = null;
    }
};

(function() {
    const _stack = [];

    window.modalPush = function(id, closeFn) {
        const idx = _stack.findIndex(m => m.id === id);
        if (idx !== -1) _stack.splice(idx, 1);
        _stack.push({ id, close: closeFn });
    };

    window.modalPop = function(id) {
        const idx = _stack.findIndex(m => m.id === id);
        if (idx !== -1) _stack.splice(idx, 1);
    };

    document.addEventListener('keydown', function(e) {
        if (e.key !== 'Escape' || _stack.length === 0) return;
        _stack[_stack.length - 1].close();
    });

    window.addSwipeClose = function(element, closeFn, threshold) {
        if (!element) return;
        threshold = threshold || 60;
        var startY = 0, startX = 0;
        element.addEventListener('touchstart', function(e) {
            startY = e.touches[0].clientY;
            startX = e.touches[0].clientX;
        }, { passive: true });
        element.addEventListener('touchend', function(e) {
            var dy = e.changedTouches[0].clientY - startY;
            var dx = Math.abs(e.changedTouches[0].clientX - startX);
            if (dy > threshold && dx < threshold) closeFn();
        }, { passive: true });
    };
})();

(function() {
    const _orig = window.fetch.bind(window);
    window._origFetch = _orig;
    window.fetch = function(url, options) {
        options = options || {};
        const method = (options.method || 'GET').toUpperCase();
        if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && window._csrfToken) {
            const rawHeaders = options.headers || {};
            const merged = rawHeaders instanceof Headers ? rawHeaders : new Headers(rawHeaders);
            if (!merged.has('X-CSRF-Token')) {
                merged.set('X-CSRF-Token', window._csrfToken);
            }
            options = Object.assign({}, options, { headers: merged });
        }
        return _orig(url, options);
    };
})();

// ==================== REPLY BAR (ответ на сообщение) ====================
// Полоска «Ответ: {имя}: {текст}» над полем ввода чата.
// Используется во всех трёх чатах: лобби, игра, личные сообщения.
window.setupReplyBar = function(input) {
    if (!input) return null;
    const anchor = input.parentElement || input;
    const bar = document.createElement('div');
    bar.className = 'chat-reply-bar hidden';
    bar.innerHTML = `<span class="chat-reply-icon">↩</span>` +
        `<span class="chat-reply-text"></span>` +
        `<button type="button" class="chat-reply-cancel" aria-label="✕">✕</button>`;
    if (anchor.parentNode) anchor.parentNode.insertBefore(bar, anchor);
    let pending = null;
    function render() {
        const textEl = bar.querySelector('.chat-reply-text');
        if (!pending || !textEl) { bar.classList.add('hidden'); return; }
        const tpl = window.tOpt('chat_replying') || 'Replying to {name}';
        textEl.textContent = tpl.replace('{name}', pending.name) + ': ' + pending.text;
        bar.classList.remove('hidden');
    }
    bar.querySelector('.chat-reply-cancel').addEventListener('click', () => {
        pending = null;
        render();
    });
    return {
        // msg: {id, name?, username?, senderName?, text?|content?}
        set(msg) {
            if (!msg || msg.id === undefined || msg.id === null) return;
            pending = {
                id: String(msg.id),
                name: msg.name || msg.username || msg.senderName || '',
                text: ((msg.text !== undefined ? msg.text : msg.content) || '').substring(0, 80)
            };
            render();
        },
        get() { return pending ? pending.id : null; },
        clear() { pending = null; render(); },
    };
};

// ==================== ЗВУК НОВОГО СООБЩЕНИЯ (WebAudio, без файлов) ====================
// Тихий «pop»: осциллятор с быстрой огибающей. Уважает мут из audio.js
// (localStorage appMuted) и не создаёт AudioContext, пока страница без жеста.
window.playMsgSound = function() {
    try {
        if (localStorage.getItem('appMuted') === 'true') return;
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        if (!window._msgAudioCtx) window._msgAudioCtx = new Ctx();
        const ctx = window._msgAudioCtx;
        if (ctx.state === 'suspended') { ctx.resume().catch(() => {}); return; }
        const t0 = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(880, t0);
        osc.frequency.exponentialRampToValueAtTime(1320, t0 + 0.08);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.2);
    } catch (_) {}
};

// ==================== ИНДИКАТОР «ПЕЧАТАЕТ…» ====================
// Возвращается { el, show(name), hide() }; el вставляется в разметку чата,
// показывает «{имя} печатает…» с анимированными точками, самогаснет через 4 с.
window.createTypingIndicator = function() {
    const el = document.createElement('div');
    el.className = 'chat-typing';
    el.innerHTML = `<span class="chat-typing-text"></span><span class="chat-typing-dots"><i></i><i></i><i></i></span>`;
    let timer = null;
    return {
        el,
        show(name) {
            const t = el.querySelector('.chat-typing-text');
            if (t) t.textContent = (name ? name + ' ' : '') + (window.t ? window.t('typing_label') : 'typing…');
            el.classList.add('active');
            clearTimeout(timer);
            timer = setTimeout(() => el.classList.remove('active'), 4000);
        },
        hide() { clearTimeout(timer); el.classList.remove('active'); },
    };
};

// ==================== РАЗДЕЛИТЕЛИ ДАТ В ЧАТАХ ====================
window.chatDayKey = function(input) {
    const d = (input instanceof Date) ? input : new Date(input);
    if (isNaN(d)) return null;
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

window.formatChatDay = function(input) {
    const d = (input instanceof Date) ? input : new Date(input);
    if (isNaN(d)) return '';
    const key = window.chatDayKey(d);
    if (key === window.chatDayKey(new Date())) return window.t ? window.t('date_today') : 'Today';
    if (key === window.chatDayKey(new Date(Date.now() - 86400000))) return window.t ? window.t('date_yesterday') : 'Yesterday';
    const loc = window.currentLang === 'ru' ? 'ru-RU' : 'en-US';
    try { return d.toLocaleDateString(loc, { day: 'numeric', month: 'long' }); }
    catch (_) { return d.toDateString(); }
};

// Перестраивает разделители дат в контейнере чата. getTs(el) должен вернуть
// timestamp сообщения или falsy для служебных элементов (кнопки, подсказки).
window.rebuildChatDateDividers = function(container, getTs) {
    if (!container) return;
    let prevKey = null;
    Array.from(container.children).forEach(el => {
        if (el.classList.contains('chat-date-divider')) { el.remove(); return; }
        const ts = getTs(el);
        if (!ts) return;
        const key = window.chatDayKey(ts);
        if (!key) return;
        if (key !== prevKey) {
            const div = document.createElement('div');
            div.className = 'chat-date-divider';
            div.textContent = window.formatChatDay(ts);
            container.insertBefore(div, el);
        }
        prevKey = key;
    });
};

// Разбор timestamp: ISO-строки и 'YYYY-MM-DD HH:MM:SS' (SQLite/MySQL)
window.parseChatTs = function(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number') return value;
    const d = new Date(String(value).replace(' ', 'T'));
    return isNaN(d) ? null : d.getTime();
};

// Спойлеры ||текст||: один делегированный обработчик на все чаты —
// первый клик снимает размытие
document.addEventListener('click', (e) => {
    const sp = (e.target && e.target.closest) ? e.target.closest('.chat-spoiler') : null;
    if (sp) sp.classList.add('chat-spoiler-revealed');
});

// ==================== ФОНОВЫЕ УВЕДОМЛЕНИЯ (Notification API) ====================
window.showPageNotification = function(title, body) {
    try {
        if (!document.hidden) return;
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        const n = new Notification(title || 'Metro Memory', {
            body: (body || '').substring(0, 120),
            icon: '/icons/favicon-192.png',
            tag: 'metro-memory'
        });
        n.onclick = () => { try { window.focus(); } catch (_) {} try { n.close(); } catch (_) {} };
        setTimeout(() => { try { n.close(); } catch (_) {} }, 6000);
    } catch (_) {}
};

// Запрос разрешения — только по явному действию пользователя (жест)
window.requestNotifyPermission = function() {
    try {
        if (typeof Notification === 'undefined' || Notification.permission !== 'default') return;
        if (typeof Notification.requestPermission === 'function') Notification.requestPermission();
    } catch (_) {}
};

// ==================== SERVICE WORKER: регистрация + тост обновления ====================
(function() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    let hadController = !!navigator.serviceWorker.controller;
    let refreshing = false;

    function showSwUpdateToast() {
        if (document.getElementById('swUpdateToast')) return;
        const el = document.createElement('div');
        el.id = 'swUpdateToast';
        el.className = 'sw-update-toast';
        const msg = (window.tOpt && window.tOpt('sw_update_toast')) || 'A new version is available';
        const btn = (window.tOpt && window.tOpt('sw_update_btn')) || 'Reload';
        el.innerHTML = `<span class="sw-update-text">${window.escHtml(msg)}</span>` +
            `<button type="button" class="metro-btn primary sw-update-btn">${window.escHtml(btn)}</button>`;
        el.querySelector('.sw-update-btn').addEventListener('click', () => {
            refreshing = true;
            location.reload();
        });
        document.body.appendChild(el);
    }

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        // Первый контроллер — обычная установка; тост только когда страница
        // уже контролировалась старым SW и пришёл новый
        if (hadController && !refreshing) showSwUpdateToast();
        hadController = true;
    });
    navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
