const tabCatsBtn = document.getElementById('tabCatsBtn');
const tabUsersBtn = document.getElementById('tabUsersBtn');
const tabStatsBtn = document.getElementById('tabStatsBtn');
const tabCustomCatsBtn = document.getElementById('tabCustomCatsBtn');
const tabShopBtn = document.getElementById('tabShopBtn');
const tabOutboxBtn = document.getElementById('tabOutboxBtn');
const adminCatsSection = document.getElementById('adminCatsSection');
const adminUsersSection = document.getElementById('adminUsersSection');
const adminStatsSection = document.getElementById('adminStatsSection');
const adminCustomCatsSection = document.getElementById('adminCustomCatsSection');
const adminShopSection = document.getElementById('adminShopSection');
const adminOutboxSection = document.getElementById('adminOutboxSection');

function setAdminTab(active) {
    const tabs = [
        { btn: tabCatsBtn,       sec: adminCatsSection },
        { btn: tabUsersBtn,      sec: adminUsersSection },
        { btn: tabStatsBtn,      sec: adminStatsSection },
        { btn: tabCustomCatsBtn, sec: adminCustomCatsSection },
        { btn: tabShopBtn,       sec: adminShopSection },
        { btn: tabOutboxBtn,     sec: adminOutboxSection },
    ];
    tabs.forEach(({ btn, sec }) => {
        if (!btn || !sec) return;
        if (btn === active.btn) {
            btn.classList.replace('secondary', 'accent-purple');
            sec.classList.remove('hidden');
        } else {
            btn.classList.replace('accent-purple', 'secondary');
            sec.classList.add('hidden');
        }
    });
}

if (tabCatsBtn) tabCatsBtn.onclick = () => setAdminTab({ btn: tabCatsBtn, sec: adminCatsSection });
if (tabUsersBtn) tabUsersBtn.onclick = () => {
    setAdminTab({ btn: tabUsersBtn, sec: adminUsersSection });
    loadAdminUsers();
};
if (tabStatsBtn) tabStatsBtn.onclick = () => {
    setAdminTab({ btn: tabStatsBtn, sec: adminStatsSection });
    loadServerStats();
};
if (tabCustomCatsBtn) tabCustomCatsBtn.onclick = () => {
    setAdminTab({ btn: tabCustomCatsBtn, sec: adminCustomCatsSection });
    loadCustomCats();
};
if (tabShopBtn) tabShopBtn.onclick = () => {
    setAdminTab({ btn: tabShopBtn, sec: adminShopSection });
    if (typeof window._onAdminShopTabOpen === 'function') window._onAdminShopTabOpen();
};
if (tabOutboxBtn) tabOutboxBtn.onclick = () => {
    setAdminTab({ btn: tabOutboxBtn, sec: adminOutboxSection });
    if (typeof window._onAdminOutboxTabOpen === 'function') window._onAdminOutboxTabOpen();
};

const _adminModal = document.getElementById('adminModal');

function closeAdminModal() {
    if (_adminModal) _adminModal.classList.add('hidden');
    window.modalPop('admin');
}

if (document.getElementById('adminBtn')) {
    document.getElementById('adminBtn').onclick = () => {
        if (_adminModal) _adminModal.classList.remove('hidden');
        window.modalPush('admin', closeAdminModal);
        loadPendingCatsBadge();
    };
}
if (document.getElementById('closeAdminModalBtn')) {
    document.getElementById('closeAdminModalBtn').onclick = closeAdminModal;
}
if (_adminModal) window.addSwipeClose(_adminModal, closeAdminModal);
