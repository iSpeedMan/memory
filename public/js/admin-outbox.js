// admin-outbox.js — вкладка Outbox / dead-letter (аудит 8, P2).
// Эксплуатация dead-letter: просмотр необработанных событий (attempts,
// last_error), ручная повторная постановка одной строки или всех сразу.
// API существовал со времени аудита 4 (routes/admin/outbox.js) — здесь
// появляется интерфейс в админ-панели. CSRF добавляет глобальный fetch
// (utils.js), как у остальных админ-модулей.

async function loadAdminOutbox() {
    const list = document.getElementById('adminOutboxList');
    const pendingVal = document.getElementById('adminOutboxPendingVal');
    if (!list || !window.isAdmin) return;
    try {
        const res = await fetch('/api/admin/outbox');
        if (!res.ok) { list.innerHTML = `<div class="metro-list-item text-dim">${window.t('saving_error')}</div>`; return; }
        const data = await res.json();
        if (pendingVal) pendingVal.textContent = String(data.pending || 0);

        list.innerHTML = '';
        const dead = Array.isArray(data.dead) ? data.dead : [];
        if (!dead.length) {
            const empty = document.createElement('div');
            empty.className = 'metro-list-item text-dim';
            empty.textContent = window.t('outbox_empty');
            list.appendChild(empty);
            return;
        }
        dead.forEach(ev => {
            const item = document.createElement('div');
            item.className = 'metro-list-item';
            item.innerHTML = `
                <div>
                    <b>#${Number(ev.id)} ${window.escHtml(String(ev.type || ''))}</b>
                    <span class="text-dim">· ${Number(ev.attempts || 0)} ${window.t('outbox_attempts')}</span>
                    <br><small class="text-dim">${window.escHtml(String(ev.last_error || ''))}</small>
                </div>
                <div class="metro-btn-group">
                    <button class="metro-btn accent-orange" data-outbox-requeue="${Number(ev.id)}"
                        title="${window.t('outbox_requeue_btn')}">♻️</button>
                </div>
            `;
            list.appendChild(item);
        });
        list.onclick = async (e) => {
            const btn = e.target.closest('[data-outbox-requeue]');
            if (!btn) return;
            const id = btn.getAttribute('data-outbox-requeue');
            btn.disabled = true;
            try {
                const r = await fetch(`/api/admin/outbox/${id}/requeue`, { method: 'POST' });
                const body = await r.json().catch(() => ({}));
                if (typeof window.showToast === 'function') {
                    window.showToast((window.t('outbox_requeued') || '').replace('{n}', body.requeued || 0));
                }
            } finally {
                loadAdminOutbox();
            }
        };
    } catch (err) {
        if (typeof window.showToast === 'function') window.showToast(window.t('saving_error'));
    }
}

const adminOutboxRefresh = document.getElementById('adminOutboxRefresh');
const adminOutboxRequeueAll = document.getElementById('adminOutboxRequeueAll');
if (adminOutboxRefresh) adminOutboxRefresh.onclick = loadAdminOutbox;
if (adminOutboxRequeueAll) adminOutboxRequeueAll.onclick = async () => {
    if (!window.confirm('Requeue ALL dead-letter events?')) return;
    adminOutboxRequeueAll.disabled = true;
    try {
        const r = await fetch('/api/admin/outbox/requeue-all', { method: 'POST' });
        const body = await r.json().catch(() => ({}));
        if (typeof window.showToast === 'function') {
            window.showToast((window.t('outbox_requeued') || '').replace('{n}', body.requeued || 0));
        }
    } finally {
        adminOutboxRequeueAll.disabled = false;
        loadAdminOutbox();
    }
};

// Открывается из admin.js при переключении вкладки
window._onAdminOutboxTabOpen = loadAdminOutbox;
