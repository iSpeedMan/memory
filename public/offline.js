/* Metro Memory — offline page logic (CSP-clean: вынесено из offline.html).
   Двуязычность: общий словарь i18n офлайн недоступен, поэтому тексты
   локальны и выбираются по navigator.language. */
(function () {
    'use strict';

    var TEXTS = {
        en: {
            docTitle: 'Metro Memory — Offline',
            offline: 'You are currently offline. Please check your internet connection and try again.',
            status: 'No network connection detected',
            btn: 'try again',
            checking: 'checking...',
            still: 'Still offline. Please check your connection.',
            restored: 'Connection restored! Reloading...'
        },
        ru: {
            docTitle: 'Metro Memory — офлайн',
            offline: 'Вы офлайн. Проверьте подключение к интернету и попробуйте ещё раз.',
            status: 'Сеть недоступна',
            btn: 'ещё раз',
            checking: 'проверяем...',
            still: 'Всё ещё офлайн. Проверьте соединение.',
            restored: 'Связь восстановлена! Обновляем...'
        }
    };

    var lang = ((navigator.language || navigator.userLanguage || 'en').toLowerCase().indexOf('ru') === 0) ? 'ru' : 'en';
    var T = TEXTS[lang];

    document.documentElement.lang = lang;
    document.title = T.docTitle;

    var btn = document.getElementById('tryAgainBtn');
    var status = document.getElementById('status');
    var msg = document.getElementById('offlineMsg');
    var statusDot = document.getElementById('offlineStatus');

    if (msg) msg.textContent = T.offline;
    if (statusDot) statusDot.textContent = T.status;
    if (btn) btn.textContent = T.btn;

    function tryReconnect() {
        btn.textContent = T.checking;
        btn.disabled = true;
        fetch('/', { method: 'HEAD', cache: 'no-store' })
            .then(function () { location.reload(); })
            .catch(function () {
                status.textContent = T.still;
                btn.textContent = T.btn;
                btn.disabled = false;
            });
    }

    if (btn) btn.addEventListener('click', tryReconnect);

    window.addEventListener('online', function () {
        status.textContent = T.restored;
        setTimeout(function () { location.reload(); }, 800);
    });
})();
