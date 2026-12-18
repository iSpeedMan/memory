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
