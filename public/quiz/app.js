// =========================================================================
// 1. COMUNICARE CU SERVERUL (/api/quiz) — Cloudflare Pages + Neon
// =========================================================================
const QUIZ_API = '/api/quiz';
let adminAuthPromise = null;

async function api(action, payload = {}) {
    const res = await fetch(QUIZ_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...payload }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.error || `Eroare HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return data;
}

function defaultUserData() {
    return {
        v: 2,
        stats: { v: 1, sessions: [], questions: {}, subjects: {} },
        progress: { v: 1, counts: {}, passes: {}, inflight: [] },
        bookmarks: [],
        dontKnow: [],
    };
}

window.questions = [];
window.proposals = [];
window.selectedQuestionIds = new Set();
window.isAdmin = false;
window.currentUser = null;
window.userState = defaultUserData();
window.quizMode = 'practice';
window.adminAnalyticsData = null;

window.SUBJECT_CATALOG = [];
window.SUBJECT_LABELS = {};
const DEFAULT_SUBJECT_CATALOG = [
    { code: 'TGD', label: 'Teoria Generală a Dreptului (TGD)', year: 1, semester: '1' },
    { code: 'CONST_1', label: 'Drept Constituțional și Instituții Politice I', year: 1, semester: '1' },
    { code: 'ROMAN', label: 'Drept Roman', year: 1, semester: '1' },
    { code: 'CIVIL_INTRO', label: 'Drept Civil. Introducere în Dreptul Civil', year: 1, semester: '1' },
    { code: 'ISTORIE', label: 'Istoria Statului și Dreptului Românesc', year: 1, semester: '1' },
    { code: 'CONST_2', label: 'Drept Constituțional și Instituții Politice II', year: 1, semester: '2' },
    { code: 'CIVIL_PERS', label: 'Drept Civil. Persoanele', year: 1, semester: '2' },
    { code: 'ORG_JUD', label: 'Organizarea Sistemului Judiciar', year: 1, semester: '2' },
    { code: 'ECON', label: 'Economie Politică / Bazele Economiei', year: 1, semester: '2' }
];
const MAX_YEAR = 6;
let settingsDraftCatalog = [];
let settingsOriginalCodes = new Set();

function normalizeSubjectCode(raw) {
    return String(raw || '').trim().toUpperCase().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 30);
}

function getAllYears() {
    const years = new Set([1]);
    window.SUBJECT_CATALOG.forEach(item => { const y = Number(item.year); if (y >= 1 && y <= MAX_YEAR) years.add(y); });
    window.questions.forEach(q => { const y = Number(q.year); if (y >= 1 && y <= MAX_YEAR) years.add(y); });
    return [...years].sort((a, b) => a - b);
}

function populateYearSelects() {
    const years = getAllYears();
    ['cfg-year', 'bank-year-filter'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        const prev = el.value || 'ALL';
        el.innerHTML = `<option value="ALL">Toți Anii</option>` + years.map(y => `<option value="${y}">Anul ${y}</option>`).join('');
        el.value = [...el.options].some(o => o.value === prev) ? prev : 'ALL';
    });
    ['form-q-year', 'new-category-year'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        const prev = el.value || '1';
        el.innerHTML = Array.from({ length: MAX_YEAR }, (_, i) => `<option value="${i + 1}">Anul ${i + 1}</option>`).join('');
        el.value = prev;
    });
}

function applySubjectCatalog(items) {
    const cleaned = [];
    const seen = new Set();
    (items || []).forEach(item => {
        const code = normalizeSubjectCode(item?.code);
        if (!code || seen.has(code)) return;
        seen.add(code);
        cleaned.push({
            code,
            label: String(item?.label || item?.name || code).trim() || code,
            year: Math.min(MAX_YEAR, Math.max(1, Number(item?.year) || 1)),
            semester: ['1', '2', 'ALL'].includes(String(item?.semester)) ? String(item.semester) : 'ALL',
        });
    });
    window.SUBJECT_CATALOG = cleaned.length ? cleaned : DEFAULT_SUBJECT_CATALOG.map(x => ({ ...x }));
    window.SUBJECT_LABELS = Object.fromEntries(window.SUBJECT_CATALOG.map(x => [x.code, x.label]));
    populateYearSelects();
    refreshCategorySelects();
}

function getFilteredCategories(year, semester) {
    return window.SUBJECT_CATALOG.filter(item => {
        const yearOk = year === 'ALL' || !year || String(item.year) === String(year);
        const semOk = semester === 'ALL' || !semester || item.semester === 'ALL' || String(item.semester) === String(semester);
        return yearOk && semOk;
    });
}

function updateAdminUI() {
    const btn = document.getElementById('btn-admin');
    const label = document.getElementById('btn-admin-label');
    if (btn) {
        btn.className = window.isAdmin
            ? 'px-3 py-2 rounded-lg font-semibold text-sm hidden sm:flex items-center bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/40 transition-all'
            : 'px-3 py-2 rounded-lg font-semibold text-sm hidden sm:flex items-center bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-all';
        btn.title = window.isAdmin ? 'Conectat ca administrator (click pentru deconectare)' : 'Autentificare administrator';
    }
    if (label) label.textContent = window.isAdmin ? 'Admin ✓' : 'Admin';

    const navAdmin = document.getElementById('nav-admin');
    const mnavAdmin = document.getElementById('mnav-admin');
    if (navAdmin) navAdmin.classList.toggle('hidden', !window.isAdmin);
    if (mnavAdmin) mnavAdmin.classList.toggle('hidden', !window.isAdmin);

    if (!window.isAdmin && !document.getElementById('tab-admin')?.classList.contains('hidden')) {
        switchTab('quiz-setup');
    }
}

function updateUserUI() {
    const btn = document.getElementById('btn-user');
    const label = document.getElementById('btn-user-label');
    const statsSyncNote = document.getElementById('stats-sync-note');
    const statsLoginCta = document.getElementById('stats-login-cta');

    if (window.currentUser) {
        if (btn) {
            btn.className = 'px-2.5 sm:px-3 py-2 rounded-lg font-semibold text-xs sm:text-sm flex items-center bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/40 transition-all max-w-[150px] sm:max-w-[210px]';
            btn.title = `Conectat ca ${window.currentUser.username} (${window.currentUser.series})`;
        }
        if (label) label.textContent = `${window.currentUser.username} · ${window.currentUser.series}`;
        if (statsSyncNote) statsSyncNote.textContent = `Sincronizat automat în contul „${window.currentUser.username}” (${window.currentUser.series}).`;
        if (statsLoginCta) statsLoginCta.classList.add('hidden');
    } else {
        if (btn) {
            btn.className = 'px-2.5 sm:px-3 py-2 rounded-lg font-semibold text-xs sm:text-sm flex items-center bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-all max-w-[150px] sm:max-w-[210px]';
            btn.title = 'Conectare / Creare cont simplu cu PIN pentru salvarea progresului';
        }
        if (label) label.textContent = 'Conectare';
        if (statsSyncNote) statsSyncNote.textContent = 'Se păstrează doar pe acest dispozitiv. Conectează-te cu un nume și PIN ca să le ai pe orice dispozitiv.';
        if (statsLoginCta) statsLoginCta.classList.remove('hidden');
    }
    renderQuickStudyBar();
}

function applyServerUser(userObj) {
    if (!userObj) {
        window.currentUser = null;
        window.userState = defaultUserData();
    } else {
        window.currentUser = {
            id: userObj.id,
            username: userObj.username,
            series: userObj.series,
            createdAt: userObj.createdAt,
            lastActiveAt: userObj.lastActiveAt,
            backupExpiresAt: userObj.backupExpiresAt || null,
        };
        const d = userObj.data || {};
        window.userState = {
            v: 2,
            stats: {
                v: 1,
                sessions: Array.isArray(d.stats?.sessions) ? d.stats.sessions : [],
                questions: d.stats?.questions && typeof d.stats.questions === 'object' ? d.stats.questions : {},
                subjects: d.stats?.subjects && typeof d.stats.subjects === 'object' ? d.stats.subjects : {},
            },
            progress: {
                v: 1,
                counts: d.progress?.counts && typeof d.progress.counts === 'object' ? d.progress.counts : {},
                passes: d.progress?.passes && typeof d.progress.passes === 'object' ? d.progress.passes : {},
                inflight: Array.isArray(d.progress?.inflight) ? d.progress.inflight : [],
            },
            bookmarks: Array.isArray(d.bookmarks) ? d.bookmarks : [],
        };
    }
    updateUserUI();
}

async function fetchData() {
    try {
        const data = await api('bootstrap');
        window.questions = data.questions || [];
        window.proposals = data.proposals || [];
        window.isAdmin = !!data.isAdmin;
        applyServerUser(data.user || null);
        updateAdminUI();
        applySubjectCatalog(data.subjects && data.subjects.length ? data.subjects : DEFAULT_SUBJECT_CATALOG);
        updateStatus(true);
        updateUIAfterDataLoad();
    } catch (err) {
        console.error('Eroare bootstrap:', err);
        updateStatus(false);
        showToast(err.message || 'Eroare la conectarea cu serverul.', 'error');
    }
}

function updateUIAfterDataLoad() {
    document.getElementById('total-q-badge').textContent = window.questions.length;
    document.getElementById('total-p-badge').textContent = window.proposals.length;
    renderCfgSubjects();
    renderQuickStudyBar();

    if (!document.getElementById('tab-questions-bank').classList.contains('hidden')) {
        renderQuestionsBank();
    }
    if (!document.getElementById('tab-proposals').classList.contains('hidden')) {
        renderProposalsList();
    }
    if (!document.getElementById('tab-stats').classList.contains('hidden')) {
        renderStats();
    }
}

function updateStatus(connected) {
    const dot = document.getElementById('status-dot');
    const txt = document.getElementById('status-text');
    if (connected) {
        dot.className = 'w-2 h-2 rounded-full bg-emerald-500 mr-2';
        txt.textContent = 'Sincronizat';
        txt.className = 'text-emerald-400 font-medium';
    } else {
        dot.className = 'w-2 h-2 rounded-full bg-red-500 mr-2';
        txt.textContent = 'Deconectat';
        txt.className = 'text-red-400';
    }
}

// =========================================================================
// 2. AUTENTIFICARE ADMIN
// =========================================================================
function requireAdminAuth(message = 'Această acțiune este protejată. Introdu parola de administrator.') {
    if (window.isAdmin) return Promise.resolve(true);
    return new Promise(resolve => {
        adminAuthPromise = resolve;
        document.getElementById('auth-prompt-message').textContent = message;
        const input = document.getElementById('auth-password-input');
        input.value = '';
        document.getElementById('auth-prompt-modal').classList.remove('hidden');
        setTimeout(() => input.focus(), 50);
    });
}

window.closeAuthPrompt = function () {
    document.getElementById('auth-prompt-modal').classList.add('hidden');
    if (adminAuthPromise) {
        const resolve = adminAuthPromise;
        adminAuthPromise = null;
        resolve(false);
    }
};

window.submitAuthPrompt = async function (event) {
    event.preventDefault();
    const input = document.getElementById('auth-password-input');
    const password = input.value;
    if (!password) return;
    try {
        await api('signin', { password });
        window.isAdmin = true;
        updateAdminUI();
        document.getElementById('auth-prompt-modal').classList.add('hidden');
        showToast('Conectat ca administrator.', 'success');
        if (adminAuthPromise) {
            const resolve = adminAuthPromise;
            adminAuthPromise = null;
            resolve(true);
        }
    } catch (err) {
        showToast(err.message || 'Parolă incorectă!', 'error');
        input.value = '';
        input.focus();
    }
};

window.adminButtonClick = async function () {
    if (window.isAdmin) {
        if (confirm('Te deconectezi din modul administrator?')) await window.signOutAdmin();
    } else {
        await requireAdminAuth('Autentificare administrator (pentru editare, ștergere, aprobări, catalog și Panou Admin).');
    }
};

window.signOutAdmin = async function () {
    try { await api('signout'); } catch { }
    window.isAdmin = false;
    window.adminAnalyticsData = null;
    if (typeof resetAdminCommunityTraps === 'function') resetAdminCommunityTraps();
    updateAdminUI();
    document.getElementById('settings-modal').classList.add('hidden');
    showToast('Deconectat din modul administrator.', 'info');
};

window.changeAdminPassword = async function () {
    const current = document.getElementById('pw-current').value;
    const next = document.getElementById('pw-new').value;
    const next2 = document.getElementById('pw-new2').value;
    if (!current || !next) return showToast('Completează parola actuală și parola nouă.', 'error');
    if (next.length < 8) return showToast('Parola nouă trebuie să aibă cel puțin 8 caractere.', 'error');
    if (next !== next2) return showToast('Parolele noi nu coincid.', 'error');
    try {
        await api('changePassword', { current, next });
        document.getElementById('pw-current').value = '';
        document.getElementById('pw-new').value = '';
        document.getElementById('pw-new2').value = '';
        showToast('Parola de administrator a fost schimbată.', 'success');
    } catch (err) {
        showToast(err.message || 'Nu am putut schimba parola.', 'error');
    }
};

async function runAdminAction(fn, authMessage) {
    if (!await requireAdminAuth(authMessage)) return;
    try {
        await fn();
    } catch (err) {
        if (err.status === 401) {
            window.isAdmin = false;
            updateAdminUI();
            if (await requireAdminAuth('Sesiunea de administrator a expirat. Introdu parola din nou.')) {
                try { await fn(); } catch (e) { showToast(e.message || 'Eroare.', 'error'); }
            }
            return;
        }
        showToast(err.message || 'Eroare la execuție.', 'error');
    }
}

// =========================================================================
// 3. CONT UTILIZATOR (NUME + SERIE + PIN 4 CIFRE) & SINCRONIZARE CLOUD
// =========================================================================
let userSyncTimer = null;
let userSyncDirty = false;

function scheduleUserSync() {
    if (!window.currentUser) return;
    userSyncDirty = true;
    clearTimeout(userSyncTimer);
    userSyncTimer = setTimeout(() => { syncUserStateNow(); }, 900);
}

async function syncUserStateNow() {
    if (!window.currentUser || !userSyncDirty) return;
    clearTimeout(userSyncTimer);
    userSyncTimer = null;
    userSyncDirty = false;
    try {
        await api('saveUserState', { data: window.userState });
    } catch (err) {
        if (err.status === 401) {
            applyServerUser(null);
            showToast('Sesiunea contului tău a expirat (sau PIN-ul a fost resetat). Conectează-te din nou.', 'error');
        } else {
            userSyncDirty = true;
        }
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && window.currentUser && userSyncDirty) {
        userSyncDirty = false;
        clearTimeout(userSyncTimer);
        try {
            fetch(QUIZ_API, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'saveUserState', data: window.userState }),
                keepalive: true,
            });
        } catch { }
    }
});

window.userButtonClick = function () {
    if (window.currentUser) openUserAccountModal();
    else openUserAuthModal('login');
};

window.openUserAuthModal = function (tab = 'login') {
    switchUserAuthTab(tab);
    const localStats = readLocalStats();
    const localBookmarks = readLocalBookmarks();
    const localDontKnow = readLocalDontKnow();
    const hasLocal = Object.keys(localStats.questions || {}).length > 0 || (localStats.sessions || []).length > 0 || localBookmarks.size > 0 || localDontKnow.size > 0;
    const wrap = document.getElementById('ureg-import-local-wrap');
    if (wrap) wrap.classList.toggle('hidden', !hasLocal);
    document.getElementById('user-auth-modal').classList.remove('hidden');
    setTimeout(() => {
        const el = document.getElementById(tab === 'register' ? 'ureg-username' : 'ulogin-username');
        if (el) el.focus();
    }, 50);
};

window.closeUserAuthModal = function () {
    document.getElementById('user-auth-modal').classList.add('hidden');
};

window.switchUserAuthTab = function (tab) {
    const isReg = tab === 'register';
    document.getElementById('user-login-form').classList.toggle('hidden', isReg);
    document.getElementById('user-register-form').classList.toggle('hidden', !isReg);
    document.getElementById('uauth-tab-login').className = isReg
        ? 'py-2 rounded-lg text-xs font-bold text-slate-400 hover:text-white transition-all'
        : 'py-2 rounded-lg text-xs font-bold bg-amber-500 text-slate-950 transition-all';
    document.getElementById('uauth-tab-register').className = isReg
        ? 'py-2 rounded-lg text-xs font-bold bg-emerald-500 text-slate-950 transition-all'
        : 'py-2 rounded-lg text-xs font-bold text-slate-400 hover:text-white transition-all';
};

window.submitUserLogin = async function (event) {
    event.preventDefault();
    const username = document.getElementById('ulogin-username').value.trim();
    const pin = document.getElementById('ulogin-pin').value.trim();
    if (!/^\d{4}$/.test(pin)) return showToast('PIN-ul trebuie să conțină exact 4 cifre.', 'error');
    const btn = document.getElementById('btn-ulogin-submit');
    btn.disabled = true;
    try {
        const res = await api('userLogin', { username, pin });
        applyServerUser(res.user);
        document.getElementById('ulogin-pin').value = '';
        closeUserAuthModal();
        showToast(`Bine ai revenit, ${res.user.username}!`, 'success');
        updateUIAfterDataLoad();
    } catch (err) {
        showToast(err.message || 'Nume sau PIN incorect.', 'error');
        document.getElementById('ulogin-pin').value = '';
        document.getElementById('ulogin-pin').focus();
    } finally {
        btn.disabled = false;
    }
};

window.submitUserRegister = async function (event) {
    event.preventDefault();
    const username = document.getElementById('ureg-username').value.trim();
    const series = document.getElementById('ureg-series-select').value;
    const pin = document.getElementById('ureg-pin').value.trim();
    const pin2 = document.getElementById('ureg-pin2').value.trim();

    if (username.length < 2) return showToast('Numele trebuie să aibă cel puțin 2 caractere.', 'error');
    if (!series) return showToast('Selectează seria din care faci parte (sau „Fără serie”).', 'error');
    if (!/^\d{4}$/.test(pin)) return showToast('PIN-ul trebuie să conțină exact 4 cifre (0-9).', 'error');
    if (pin !== pin2) return showToast('PIN-urile introduse nu coincid.', 'error');

    const importLocal = document.getElementById('ureg-import-local')?.checked && !document.getElementById('ureg-import-local-wrap')?.classList.contains('hidden');
    let initialData = undefined;
    if (importLocal) {
        initialData = {
            v: 2,
            stats: readLocalStats(),
            progress: readLocalProgress(),
            bookmarks: [...readLocalBookmarks()],
            dontKnow: [...readLocalDontKnow()],
        };
    }

    const btn = document.getElementById('btn-ureg-submit');
    btn.disabled = true;
    try {
        const res = await api('userRegister', { username, series, pin, initialData });
        if (importLocal) {
            try {
                localStorage.removeItem(STATS_KEY);
                localStorage.removeItem(PROGRESS_KEY);
                localStorage.removeItem(BOOKMARKS_KEY);
                localStorage.removeItem(DONT_KNOW_KEY);
            } catch { }
        }
        applyServerUser(res.user);
        document.getElementById('ureg-pin').value = '';
        document.getElementById('ureg-pin2').value = '';
        closeUserAuthModal();
        showToast(`Cont creat pentru ${res.user.username} (${res.user.series})!`, 'success');
        updateUIAfterDataLoad();
    } catch (err) {
        showToast(err.message || 'Nu am putut crea contul.', 'error');
    } finally {
        btn.disabled = false;
    }
};

window.openUserAccountModal = function () {
    if (!window.currentUser) return openUserAuthModal('login');
    document.getElementById('uacc-username').textContent = window.currentUser.username;
    document.getElementById('uacc-series-badge').textContent = window.currentUser.series;
    const sel = document.getElementById('uacc-series-select');
    const curSeries = window.currentUser.series || 'Fără serie';
    sel.querySelectorAll('option[data-legacy="1"]').forEach(o => o.remove());
    if (![...sel.options].some(o => o.value === curSeries)) {
        const opt = document.createElement('option');
        opt.value = curSeries;
        opt.textContent = `${curSeries} (serie veche)`;
        opt.dataset.legacy = '1';
        sel.appendChild(opt);
    }
    sel.value = curSeries;
    document.getElementById('uacc-pin-current').value = '';
    document.getElementById('uacc-pin-new').value = '';
    document.getElementById('user-account-modal').classList.remove('hidden');
};

window.closeUserAccountModal = function () {
    document.getElementById('user-account-modal').classList.add('hidden');
};

window.submitUserProfileUpdate = async function (event) {
    event.preventDefault();
    const series = document.getElementById('uacc-series-select').value;
    const currentPin = document.getElementById('uacc-pin-current').value.trim();
    const newPin = document.getElementById('uacc-pin-new').value.trim();
    if (!series) return showToast('Selectează o serie validă.', 'error');
    if (newPin && (!/^\d{4}$/.test(newPin) || !/^\d{4}$/.test(currentPin))) {
        return showToast('Pentru schimbarea PIN-ului, completează atât PIN-ul actual cât și PIN-ul nou (câte 4 cifre).', 'error');
    }
    try {
        const res = await api('userUpdateProfile', { series, currentPin: newPin ? currentPin : undefined, newPin: newPin || undefined });
        applyServerUser(res.user);
        closeUserAccountModal();
        showToast(newPin ? 'Seria și PIN-ul au fost actualizate.' : 'Profil actualizat.', 'success');
    } catch (err) {
        showToast(err.message || 'Nu am putut salva modificările.', 'error');
    }
};

window.logoutUser = async function () {
    await syncUserStateNow();
    try { await api('userLogout'); } catch { }
    applyServerUser(null);
    closeUserAccountModal();
    showToast('Te-ai deconectat din cont.', 'info');
    updateUIAfterDataLoad();
};

// =========================================================================
// 4. NAVIGARE TAB-URI & NOTIFICĂRI
// =========================================================================
window.switchTab = function (tabName) {
    if (tabName === 'admin' && !window.isAdmin) {
        return showToast('Panoul Admin este disponibil doar pentru administratorul conectat.', 'error');
    }
    if (tabName !== 'quiz-active') {
        exitQuizFullscreen();
        stopExamTimer();
    }
    const tabs = ['quiz-setup', 'quiz-active', 'quiz-results', 'questions-bank', 'proposals', 'backup', 'stats', 'admin'];
    tabs.forEach(t => {
        const el = document.getElementById(`tab-${t}`);
        if (el) el.classList.add('hidden');

        const navEl = document.getElementById(`nav-${t}`);
        if (navEl) {
            navEl.className = navEl.id === 'nav-admin'
                ? `${window.isAdmin ? '' : 'hidden '}px-2.5 lg:px-3 py-1.5 rounded-lg text-sm font-medium border whitespace-nowrap transition-all border-transparent text-emerald-300 hover:text-white hover:bg-slate-800`
                : 'px-2.5 lg:px-3 py-1.5 rounded-lg text-sm font-medium border whitespace-nowrap transition-all border-transparent text-slate-300 hover:text-white hover:bg-slate-800';
        }
        const mnavEl = document.getElementById(`mnav-${t}`);
        if (mnavEl) {
            mnavEl.className = mnavEl.id === 'mnav-admin'
                ? `${window.isAdmin ? '' : 'hidden '}flex-auto py-2 text-center text-emerald-400 font-medium border-b-2 border-transparent truncate px-0.5`
                : 'flex-auto py-2 text-center text-slate-400 font-medium border-b-2 border-transparent truncate px-0.5';
        }
    });

    const activeTab = document.getElementById(`tab-${tabName}`);
    if (activeTab) activeTab.classList.remove('hidden');

    const activeNav = document.getElementById(`nav-${tabName}`);
    if (activeNav) {
        activeNav.className = tabName === 'admin'
            ? 'px-2.5 lg:px-3 py-1.5 rounded-lg text-sm font-medium border whitespace-nowrap transition-all bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
            : 'px-2.5 lg:px-3 py-1.5 rounded-lg text-sm font-medium border whitespace-nowrap transition-all bg-amber-500/10 text-amber-400 border-amber-500/30';
    }
    const activeMnav = document.getElementById(`mnav-${tabName}`);
    if (activeMnav) {
        activeMnav.className = tabName === 'admin'
            ? 'flex-auto py-2 text-center text-emerald-300 font-medium border-b-2 border-emerald-400 truncate px-0.5'
            : 'flex-auto py-2 text-center text-amber-400 font-medium border-b-2 border-amber-400 truncate px-0.5';
    }

    if (tabName === 'quiz-setup') { renderCfgSubjects(); renderQuickStudyBar(); }
    if (tabName === 'questions-bank') renderQuestionsBank();
    if (tabName === 'proposals') renderProposalsList();
    if (tabName === 'stats') renderStats();
    if (tabName === 'admin') loadAdminAnalytics();
};

function showToast(msg, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    let bg = 'bg-slate-800 border-slate-700 text-white';
    let icon = 'fa-circle-info text-blue-400';

    if (type === 'success') {
        bg = 'bg-emerald-950/95 border-emerald-500/50 text-emerald-100';
        icon = 'fa-circle-check text-emerald-400';
    } else if (type === 'error') {
        bg = 'bg-red-950/95 border-red-500/50 text-red-100';
        icon = 'fa-triangle-exclamation text-red-400';
    }

    toast.className = `flex items-center gap-3 px-4 py-3 rounded-xl border shadow-2xl text-xs sm:text-sm font-medium backdrop-blur-md transition-all transform translate-x-10 opacity-0 ${bg}`;
    toast.innerHTML = `<i class="fa-solid ${icon} text-lg shrink-0"></i> <span class="leading-tight">${escapeHtml(msg)}</span>`;
    container.appendChild(toast);

    setTimeout(() => { toast.classList.remove('translate-x-10', 'opacity-0'); }, 10);
    setTimeout(() => {
        toast.classList.add('opacity-0', 'translate-x-10');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

// =========================================================================
// 5. SETĂRI ȘI CATEGORII
// =========================================================================
function refreshCategorySelects() {
    renderCfgSubjects();

    const bankYear = document.getElementById('bank-year-filter')?.value || 'ALL';
    const bankSem = document.getElementById('bank-sem-filter')?.value || 'ALL';
    const bankSelect = document.getElementById('bank-subject-filter');
    if (bankSelect) {
        const prev = bankSelect.value || 'ALL';
        const filtered = getFilteredCategories(bankYear, bankSem);
        bankSelect.innerHTML = `<option value="ALL">Toate Materiile</option>` + filtered.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)} (${escapeHtml(c.code)})</option>`).join('');
        bankSelect.value = [...bankSelect.options].some(o => o.value === prev) ? prev : 'ALL';
    }

    const formYear = document.getElementById('form-q-year')?.value || '1';
    const formSem = document.getElementById('form-q-sem')?.value || '1';
    const formSelect = document.getElementById('form-q-subject');
    if (formSelect) {
        const prev = formSelect.value;
        let filtered = getFilteredCategories(formYear, formSem);
        if (!filtered.length) filtered = window.SUBJECT_CATALOG;
        formSelect.innerHTML = filtered.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)} (${escapeHtml(c.code)})</option>`).join('');
        formSelect.value = [...formSelect.options].some(o => o.value === prev) ? prev : (filtered[0]?.code || '');
    }

    if (!document.getElementById('tab-questions-bank').classList.contains('hidden')) {
        renderQuestionsBank();
    }
}

window.refreshCategorySelects = refreshCategorySelects;

// =========================================================================
// 5b. CONFIGURARE SESIUNE (MOD EXERSARE / EXAMEN + MATERII)
// =========================================================================
const CFG_PREFS_KEY = 'quiz_cfg_prefs_v1';
let cfgSelectedSubjects = null; // Set de coduri; null = toate

function loadCfgPrefs() {
    try {
        const p = JSON.parse(localStorage.getItem(CFG_PREFS_KEY)) || {};
        if ('hideMulti' in p || 'hideMultiV2' in p) {
            delete p.hideMulti;
            delete p.hideMultiV2;
            try { localStorage.setItem(CFG_PREFS_KEY, JSON.stringify(p)); } catch { }
        }
        return p;
    } catch { return {}; }
}

window.saveCfgPrefs = function () {
    try {
        localStorage.setItem(CFG_PREFS_KEY, JSON.stringify({
            subjects: cfgSelectedSubjects ? [...cfgSelectedSubjects] : null,
            count: document.getElementById('cfg-count')?.value || 'ALL',
            shuffleQuestions: document.getElementById('cfg-shuffle-questions')?.checked ?? true,
            shuffleOptions: document.getElementById('cfg-shuffle-options')?.checked ?? true,
            mode: window.quizMode,
            examTime: document.getElementById('cfg-exam-time')?.value || 'per_60',
        }));
    } catch { }
};

window.setQuizMode = function (mode) {
    window.quizMode = mode === 'exam' ? 'exam' : 'practice';
    const isExam = window.quizMode === 'exam';
    const btnP = document.getElementById('mode-btn-practice');
    const btnE = document.getElementById('mode-btn-exam');
    if (btnP) btnP.className = isExam
        ? 'text-left p-4 rounded-xl border border-slate-700 bg-slate-950 hover:border-amber-500/50 transition-all'
        : 'text-left p-4 rounded-xl border-2 border-amber-500 bg-amber-500/10 transition-all';
    if (btnE) btnE.className = isExam
        ? 'text-left p-4 rounded-xl border-2 border-amber-500 bg-amber-500/10 transition-all'
        : 'text-left p-4 rounded-xl border border-slate-700 bg-slate-950 hover:border-amber-500/50 transition-all';
    document.getElementById('cfg-exam-options')?.classList.toggle('hidden', !isExam);
    const lbl = document.getElementById('btn-start-quiz-label');
    if (lbl) lbl.textContent = isExam ? 'Începe Simularea de Examen' : 'Începe Sesiunea de Exersare';
    updateExamTimePreview();
    saveCfgPrefs();
};

function applySavedCfgPrefs() {
    const p = loadCfgPrefs();
    if (Array.isArray(p.subjects)) cfgSelectedSubjects = new Set(p.subjects);
    const c = document.getElementById('cfg-count');
    if (c && p.count && [...c.options].some(o => o.value === p.count)) c.value = p.count;
    const sq = document.getElementById('cfg-shuffle-questions');
    if (sq && typeof p.shuffleQuestions === 'boolean') sq.checked = p.shuffleQuestions;
    const so = document.getElementById('cfg-shuffle-options');
    if (so && typeof p.shuffleOptions === 'boolean') so.checked = p.shuffleOptions;
    const et = document.getElementById('cfg-exam-time');
    if (et) {
        if (p.examTime && [...et.options].some(o => o.value === p.examTime)) et.value = p.examTime;
        else et.value = 'per_60';
    }
    setQuizMode(p.mode === 'exam' ? 'exam' : 'practice');
}

function getCfgAvailableQuestions(year, sem, subjects) {
    return window.questions.filter(q => {
        if (year !== 'ALL' && Number(q.year || 1) !== Number(year)) return false;
        if (sem !== 'ALL' && Number(q.semester) !== Number(sem)) return false;
        if (subjects && !subjects.has(q.subject)) return false;
        return true;
    });
}

function renderCfgSubjects() {
    const list = document.getElementById('cfg-subject-list');
    if (!list) return;
    const year = document.getElementById('cfg-year')?.value || 'ALL';
    const sem = document.getElementById('cfg-semester')?.value || 'ALL';
    const cats = getFilteredCategories(year, sem);
    const counts = {};
    getCfgAvailableQuestions(year, sem, null).forEach(q => { counts[q.subject] = (counts[q.subject] || 0) + 1; });

    if (cfgSelectedSubjects === null && cats.length) cfgSelectedSubjects = new Set(cats.map(c => c.code));

    if (!cats.length) {
        list.innerHTML = `<div class="sm:col-span-2 text-xs text-slate-500 bg-slate-950/60 border border-slate-800 rounded-xl p-4 text-center">Nu există materii pentru anul / semestrul selectat.</div>`;
        updateCfgSummary();
        return;
    }

    const prog = loadProgress();
    list.innerHTML = cats.map(c => {
        const checked = cfgSelectedSubjects.has(c.code);
        const n = counts[c.code] || 0;
        const p = subjectProgressInfo(c.code, year, sem, prog);
        const progTxt = n
            ? (p.done ? `${p.done}/${n}` : `${n}`) + (p.passes ? ` · ${p.passes}×` : '')
            : '0';
        const progTitle = n ? `${p.done} din ${n} văzute în trecerea curentă` + (p.passes ? ` · trecut complet de ${p.passes} ${p.passes === 1 ? 'dată' : 'ori'}` : '') : '';
        return `<label class="flex items-center justify-between gap-2 bg-slate-950 border ${checked ? 'border-amber-500/40' : 'border-slate-800'} hover:border-amber-500/40 rounded-xl px-3.5 py-2.5 cursor-pointer transition-colors ${n === 0 ? 'opacity-50' : ''}">
            <span class="flex items-center gap-2.5 min-w-0">
                <input type="checkbox" data-subject-code="${escapeHtml(c.code)}" ${checked ? 'checked' : ''} onchange="toggleCfgSubject(this.dataset.subjectCode, this.checked)" class="w-4 h-4 rounded border-slate-700 text-amber-500 focus:ring-amber-500 accent-amber-500 shrink-0">
                <span class="text-xs sm:text-sm text-slate-200 truncate" title="${escapeHtml(c.label)}">${escapeHtml(c.label)}</span>
            </span>
            <span title="${escapeHtml(progTitle)}" class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${p.done ? 'bg-amber-500/15 text-amber-300' : 'bg-slate-800 text-slate-400'}">${progTxt}</span>
        </label>`;
    }).join('');
    updateCfgSummary();
}

window.toggleCfgSubject = function (code, checked) {
    if (!cfgSelectedSubjects) cfgSelectedSubjects = new Set();
    if (checked) cfgSelectedSubjects.add(code); else cfgSelectedSubjects.delete(code);
    saveCfgPrefs();
    renderCfgSubjects();
};

window.setAllCfgSubjects = function (checked) {
    const year = document.getElementById('cfg-year')?.value || 'ALL';
    const sem = document.getElementById('cfg-semester')?.value || 'ALL';
    if (!cfgSelectedSubjects) cfgSelectedSubjects = new Set();
    getFilteredCategories(year, sem).forEach(c => {
        if (checked) cfgSelectedSubjects.add(c.code); else cfgSelectedSubjects.delete(c.code);
    });
    saveCfgPrefs();
    renderCfgSubjects();
};

window.updateCfgSummary = function () {
    const el = document.getElementById('cfg-subject-summary');
    if (!el) return;
    const year = document.getElementById('cfg-year')?.value || 'ALL';
    const sem = document.getElementById('cfg-semester')?.value || 'ALL';
    const visible = getFilteredCategories(year, sem).map(c => c.code);
    const chosen = new Set(visible.filter(code => cfgSelectedSubjects?.has(code)));
    const avail = getCfgAvailableQuestions(year, sem, chosen);
    const total = avail.length;
    const countVal = document.getElementById('cfg-count')?.value || 'ALL';
    const willUse = countVal === 'ALL' ? total : Math.min(total, parseInt(countVal, 10));
    if (!chosen.size) {
        el.innerHTML = `<span class="text-amber-400">Bifează cel puțin o materie.</span>`;
        updateExamTimePreview(0);
        return;
    }
    const prog = loadProgress();
    const unseen = countUnseenIn(avail, prog);
    const passTxt = unseen < total ? ` (${unseen} nevăzute în trecerea curentă)` : '';
    el.textContent = total
        ? `${chosen.size} ${chosen.size === 1 ? 'materie selectată' : 'materii selectate'} · ${total} întrebări disponibile${passTxt} (sesiunea va avea ${willUse}).`
        : 'Nu există întrebări pentru selecția curentă.';
    updateExamTimePreview(willUse);
};

function updateExamTimePreview(forcedCount) {
    const preview = document.getElementById('cfg-exam-time-preview');
    if (!preview) return;
    let count = typeof forcedCount === 'number' ? forcedCount : 0;
    if (typeof forcedCount !== 'number') {
        const year = document.getElementById('cfg-year')?.value || 'ALL';
        const sem = document.getElementById('cfg-semester')?.value || 'ALL';
        const visible = getFilteredCategories(year, sem).map(c => c.code);
        const chosen = new Set(visible.filter(code => cfgSelectedSubjects?.has(code)));
        const avail = chosen.size ? getCfgAvailableQuestions(year, sem, chosen) : [];
        const countVal = document.getElementById('cfg-count')?.value || 'ALL';
        count = countVal === 'ALL' ? avail.length : Math.min(avail.length, parseInt(countVal, 10) || 0);
    }
    const sel = document.getElementById('cfg-exam-time')?.value || 'per_60';
    if (sel === 'none') {
        preview.innerHTML = `<i class="fa-solid fa-infinity text-amber-400"></i><span>Fără limită de timp (${count} ${count === 1 ? 'întrebare' : 'întrebări'})</span>`;
        return;
    }
    const totalSec = count > 0 ? computeExamSeconds(count) : 0;
    preview.innerHTML = `<i class="fa-solid fa-hourglass-half text-amber-400"></i><span>Total estimat: <strong class="text-white">${count > 0 ? formatClock(totalSec) : '—'}</strong>${count > 0 ? ` (${count} ${count === 1 ? 'întrebare' : 'întrebări'})` : ''}</span>`;
}

function renderQuickStudyBar() {
    const bar = document.getElementById('quick-study-bar');
    if (!bar) return;
    const s = loadStats();
    const bms = loadBookmarks();
    const dks = loadDontKnow();
    const now = Date.now();
    const existingIds = new Set(window.questions.map(q => q.id));

    let dueCount = 0;
    let wrongCount = 0;
    Object.entries(s.questions || {}).forEach(([id, e]) => {
        if (!existingIds.has(id)) return;
        if (isDueSRS(e, now)) dueCount++;
        if (isTroublesome(e)) wrongCount++;
    });
    const bmCount = [...bms].filter(id => existingIds.has(id)).length;
    const dkCount = [...dks].filter(id => existingIds.has(id)).length;

    if (!dueCount && !wrongCount && !bmCount && !dkCount && window.currentUser) {
        bar.classList.add('hidden');
        return;
    }

    const pills = [];
    if (dueCount > 0) {
        pills.push(`<button type="button" onclick="practiceSRSDue()" class="px-3.5 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-300 text-xs font-bold flex items-center gap-2 transition-all">
            <i class="fa-solid fa-brain"></i> De revizuit azi (SRS): <span class="bg-amber-500 text-slate-950 px-1.5 py-0.5 rounded-md">${dueCount}</span>
        </button>`);
    }
    if (wrongCount > 0) {
        pills.push(`<button type="button" onclick="practiceWrong()" class="px-3.5 py-2 rounded-xl bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 text-red-300 text-xs font-bold flex items-center gap-2 transition-all">
            <i class="fa-solid fa-bullseye"></i> Greșite: <span class="bg-red-500/30 text-red-200 px-1.5 py-0.5 rounded-md">${wrongCount}</span>
        </button>`);
    }
    if (dkCount > 0) {
        pills.push(`<button type="button" onclick="practiceDontKnow()" class="px-3.5 py-2 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/30 text-cyan-300 text-xs font-bold flex items-center gap-2 transition-all">
            <i class="fa-regular fa-circle-question"></i> De revizuit (Nu știu): <span class="bg-cyan-500/30 text-cyan-200 px-1.5 py-0.5 rounded-md">${dkCount}</span>
        </button>`);
    }
    if (bmCount > 0) {
        pills.push(`<button type="button" onclick="practiceBookmarked()" class="px-3.5 py-2 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-xs font-bold flex items-center gap-2 transition-all">
            <i class="fa-solid fa-bookmark"></i> Marcate (Capcane): <span class="bg-sky-500/30 text-sky-200 px-1.5 py-0.5 rounded-md">${bmCount}</span>
        </button>`);
    }

    const guestCta = !window.currentUser
        ? `<button type="button" onclick="openUserAuthModal('register')" class="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-2 transition-all ml-auto">
            <i class="fa-solid fa-cloud-arrow-up text-amber-400"></i> Creează cont rapid cu PIN (salvează progresul)
        </button>`
        : '';

    bar.classList.remove('hidden');
    bar.innerHTML = `<div class="flex flex-wrap items-center gap-2.5">
        ${pills.length ? `<span class="text-xs font-semibold text-slate-400 mr-1"><i class="fa-solid fa-bolt text-amber-400 mr-1"></i> Acces rapid:</span>${pills.join('')}` : `<span class="text-xs text-slate-400">Progresul se salvează momentan doar local pe acest dispozitiv.</span>`}
        ${guestCta}
    </div>`;
}

// ---------- Setări categorii (admin) ----------
window.openSettings = async function () {
    if (!await requireAdminAuth('Setările de catalog necesită autentificare de administrator.')) return;
    settingsDraftCatalog = window.SUBJECT_CATALOG.map(x => ({ ...x, originalCode: x.code }));
    settingsOriginalCodes = new Set(window.SUBJECT_CATALOG.map(x => x.code));
    renderSettingsCatalog();
    document.getElementById('settings-modal').classList.remove('hidden');
};

window.closeSettings = function () {
    document.getElementById('settings-modal').classList.add('hidden');
};

function renderSettingsCatalog() {
    const container = document.getElementById('settings-subjects-list');
    if (!container) return;
    container.innerHTML = settingsDraftCatalog.map((item, idx) => `
        <div class="bg-slate-950 border border-slate-800 rounded-xl p-3 sm:p-4 grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
            <div class="md:col-span-2">
                <label class="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">Cod</label>
                <input value="${escapeHtml(item.code)}" onchange="updateDraftCategory(${idx}, 'code', this.value)" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-amber-300 font-bold outline-none focus:ring-2 focus:ring-amber-500">
            </div>
            <div class="md:col-span-4">
                <label class="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">Denumire</label>
                <input value="${escapeHtml(item.label)}" onchange="updateDraftCategory(${idx}, 'label', this.value)" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:ring-2 focus:ring-amber-500">
            </div>
            <div class="md:col-span-2">
                <label class="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">An</label>
                <select onchange="updateDraftCategory(${idx}, 'year', this.value)" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:ring-2 focus:ring-amber-500">
                    ${Array.from({ length: MAX_YEAR }, (_, i) => `<option value="${i + 1}" ${Number(item.year) === i + 1 ? 'selected' : ''}>Anul ${i + 1}</option>`).join('')}
                </select>
            </div>
            <div class="md:col-span-3">
                <label class="block text-[10px] uppercase tracking-wider text-slate-500 mb-1">Semestru</label>
                <select onchange="updateDraftCategory(${idx}, 'semester', this.value)" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white outline-none focus:ring-2 focus:ring-amber-500">
                    <option value="ALL" ${item.semester === 'ALL' ? 'selected' : ''}>Ambele semestre</option>
                    <option value="1" ${String(item.semester) === '1' ? 'selected' : ''}>Semestrul 1</option>
                    <option value="2" ${String(item.semester) === '2' ? 'selected' : ''}>Semestrul 2</option>
                </select>
            </div>
            <div class="md:col-span-1 flex md:justify-end pt-2 md:pt-4">
                <button type="button" onclick="removeDraftCategory(${idx})" class="p-2 text-slate-500 hover:text-red-400" title="Șterge categorie">
                    <i class="fa-solid fa-trash-can"></i>
                </button>
            </div>
        </div>
    `).join('');
}

window.updateDraftCategory = function (idx, field, value) {
    if (!settingsDraftCatalog[idx]) return;
    if (field === 'code') settingsDraftCatalog[idx].code = normalizeSubjectCode(value) || settingsDraftCatalog[idx].code;
    else if (field === 'year') settingsDraftCatalog[idx].year = Number(value) || 1;
    else settingsDraftCatalog[idx][field] = value;
};

window.removeDraftCategory = function (idx) {
    if (settingsDraftCatalog.length <= 1) return showToast('Trebuie să existe cel puțin o categorie.', 'error');
    settingsDraftCatalog.splice(idx, 1);
    renderSettingsCatalog();
};

window.addSubjectCategory = function () {
    const codeInput = document.getElementById('new-category-code');
    const labelInput = document.getElementById('new-category-label');
    const yearInput = document.getElementById('new-category-year');
    const semInput = document.getElementById('new-category-semester');

    const code = normalizeSubjectCode(codeInput.value);
    const label = labelInput.value.trim();
    if (!code || !label) return showToast('Completează codul și denumirea categoriei.', 'error');
    if (settingsDraftCatalog.some(c => c.code === code)) return showToast('Există deja o categorie cu acest cod.', 'error');

    settingsDraftCatalog.push({ code, label, year: Number(yearInput.value) || 1, semester: semInput.value || 'ALL', originalCode: null });
    codeInput.value = '';
    labelInput.value = '';
    renderSettingsCatalog();
};

window.saveSubjectNames = async function () {
    const cleaned = [];
    const seen = new Set();
    const renames = [];
    for (const item of settingsDraftCatalog) {
        const code = normalizeSubjectCode(item.code);
        const label = String(item.label || '').trim();
        if (!code || !label) return showToast('Fiecare categorie trebuie să aibă cod și denumire.', 'error');
        if (seen.has(code)) return showToast(`Cod duplicat în catalog: ${code}`, 'error');
        seen.add(code);
        if (item.originalCode && item.originalCode !== code && settingsOriginalCodes.has(item.originalCode)) {
            renames.push({ from: item.originalCode, to: code });
        }
        cleaned.push({ code, label, year: Number(item.year) || 1, semester: item.semester || 'ALL' });
    }
    await runAdminAction(async () => {
        await api('saveSubjects', { subjects: cleaned, renames });
        closeSettings();
        await fetchData();
        showToast('Catalogul de categorii a fost salvat.', 'success');
    }, 'Salvarea catalogului necesită autentificare de administrator.');
};

window.resetSubjectNames = function () {
    settingsDraftCatalog = DEFAULT_SUBJECT_CATALOG.map(x => ({ ...x, originalCode: x.code }));
    renderSettingsCatalog();
    showToast('Catalogul inițial a fost încărcat. Apasă „Salvează catalogul” pentru a aplica.', 'info');
};

// =========================================================================
// 6. QUIZ ENGINE (MOD EXERSARE + EXAMEN + 0 CORECTE + NU ȘTIU + CONFIRM MODAL)
// =========================================================================
let quizConfirmCallback = null;

window.openQuizConfirmModal = function ({
    title = 'Confirmare',
    message = '',
    confirmText = 'Confirmă',
    cancelText = 'Anulează',
    tone = 'amber',
    icon = 'fa-circle-question',
    onConfirm = null,
} = {}) {
    const modal = document.getElementById('quiz-confirm-modal');
    if (!modal) {
        if (typeof onConfirm === 'function' && confirm(`${title}\n\n${message}`)) onConfirm();
        return;
    }
    quizConfirmCallback = typeof onConfirm === 'function' ? onConfirm : null;

    const iconWrap = document.getElementById('qcm-icon');
    const titleEl = document.getElementById('qcm-title');
    const msgEl = document.getElementById('qcm-message');
    const cancelBtn = document.getElementById('qcm-cancel-btn');
    const confirmBtn = document.getElementById('qcm-confirm-btn');

    const toneMap = {
        amber: {
            iconCls: 'w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center justify-center shrink-0 text-lg',
            btnCls: 'px-5 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl text-sm shadow-lg transition-all',
        },
        sky: {
            iconCls: 'w-10 h-10 rounded-xl bg-sky-500/15 border border-sky-500/30 text-sky-400 flex items-center justify-center shrink-0 text-lg',
            btnCls: 'px-5 py-2.5 bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold rounded-xl text-sm shadow-lg transition-all',
        },
        emerald: {
            iconCls: 'w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center shrink-0 text-lg',
            btnCls: 'px-5 py-2.5 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-bold rounded-xl text-sm shadow-lg transition-all',
        },
        red: {
            iconCls: 'w-10 h-10 rounded-xl bg-red-500/15 border border-red-500/30 text-red-400 flex items-center justify-center shrink-0 text-lg',
            btnCls: 'px-5 py-2.5 bg-red-500 hover:bg-red-400 text-white font-bold rounded-xl text-sm shadow-lg transition-all',
        },
    };
    const style = toneMap[tone] || toneMap.amber;

    if (iconWrap) {
        iconWrap.className = style.iconCls;
        iconWrap.innerHTML = `<i class="fa-solid ${icon}"></i>`;
    }
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (cancelBtn) cancelBtn.textContent = cancelText;
    if (confirmBtn) {
        confirmBtn.className = style.btnCls;
        confirmBtn.textContent = confirmText;
    }

    const fsStage = document.getElementById('quiz-fs-stage');
    const isFsActive = typeof fsOpen !== 'undefined' && fsOpen && !!fsStage;
    if (isFsActive && modal.parentElement !== fsStage) {
        fsStage.appendChild(modal);
    } else if (!isFsActive && modal.parentElement !== document.body) {
        document.body.appendChild(modal);
    }

    modal.classList.remove('hidden');
    setTimeout(() => cancelBtn?.focus(), 20);
};

window.closeQuizConfirmModal = function () {
    quizConfirmCallback = null;
    const modal = document.getElementById('quiz-confirm-modal');
    if (modal) modal.classList.add('hidden');
};

window.acceptQuizConfirmModal = function () {
    const cb = quizConfirmCallback;
    closeQuizConfirmModal();
    if (cb) cb();
};

function evaluateQuestionSelection(q, selectedIdxSet, explicitZero = false) {
    const opts = Array.isArray(q?.preparedOptions) ? q.preparedOptions : [];
    if (!opts.length) return { isCorrect: false, correctCount: 0, isZeroQuestion: true };

    const sel = selectedIdxSet instanceof Set ? selectedIdxSet : new Set(Array.isArray(selectedIdxSet) ? selectedIdxSet : []);
    const correctCount = opts.reduce((acc, o) => acc + (o && o.correct ? 1 : 0), 0);

    if (correctCount === 0) {
        const ok = explicitZero === true && sel.size === 0;
        return { isCorrect: ok, correctCount: 0, isZeroQuestion: true };
    }

    if (explicitZero || sel.size !== correctCount) {
        return { isCorrect: false, correctCount, isZeroQuestion: false };
    }

    let ok = true;
    for (const idx of sel) {
        if (!opts[idx] || !opts[idx].correct) {
            ok = false;
            break;
        }
    }
    return { isCorrect: ok, correctCount, isZeroQuestion: false };
}

let quiz = {
    mode: 'practice',
    questions: [],
    currentIndex: 0,
    scoreCorrect: 0,
    scoreWrong: 0,
    answered: false,
    userAnswers: {},
    practiceZero: false,
    examAnswers: {},
    examZero: {},
    examDontKnow: {},
    examFlagged: {},
    examStartedAt: 0,
    examTotalSec: 0,
    examRemainingSec: 0,
    examDeadlineAt: 0,
    examNoLimit: false,
    examWarned5m: false,
    examWarned1m: false,
    history: [],
    cfg: null
};
let examTimerInterval = null;

function stopExamTimer() {
    if (examTimerInterval) {
        clearInterval(examTimerInterval);
        examTimerInterval = null;
    }
}

function formatClock(sec) {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function countExamAnswered() {
    let n = 0;
    for (let i = 0; i < quiz.questions.length; i++) {
        const hasOpts = Array.isArray(quiz.examAnswers[i]) && quiz.examAnswers[i].length > 0;
        const hasZero = !!quiz.examZero[i];
        if (hasOpts || hasZero) n++;
    }
    return n;
}

function countExamDontKnow() {
    let n = 0;
    for (let i = 0; i < quiz.questions.length; i++) {
        if (quiz.examDontKnow[i]) n++;
    }
    return n;
}

function updateExamClockUI() {
    const clock = document.getElementById('quiz-exam-clock');
    const box = document.getElementById('quiz-exam-timer');
    if (quiz.examNoLimit) {
        if (clock) clock.textContent = '∞';
        if (box) box.className = 'bg-slate-800 border border-slate-700 text-slate-300 px-3 py-1.5 rounded-xl flex items-center gap-1.5 font-mono text-sm';
    } else {
        if (clock) clock.textContent = formatClock(quiz.examRemainingSec);
        if (box) {
            if (quiz.examRemainingSec <= 60) {
                box.className = 'bg-red-500/20 border border-red-500 text-red-300 px-3 py-1.5 rounded-xl flex items-center gap-1.5 font-mono text-sm animate-pulse';
            } else if (quiz.examRemainingSec <= 300) {
                box.className = 'bg-amber-500/20 border border-amber-500 text-amber-200 px-3 py-1.5 rounded-xl flex items-center gap-1.5 font-mono text-sm';
            } else {
                box.className = 'bg-amber-500/10 border border-amber-500/40 text-amber-300 px-3 py-1.5 rounded-xl flex items-center gap-1.5 font-mono text-sm';
            }
        }
    }
    const ansEl = document.getElementById('quiz-exam-answered');
    if (ansEl) ansEl.textContent = `${countExamAnswered()}/${quiz.questions.length}`;
}

function tickExamTimer() {
    if (quiz.mode !== 'exam') return stopExamTimer();
    if (quiz.examNoLimit || !quiz.examDeadlineAt) {
        updateExamClockUI();
        return;
    }
    const rem = Math.max(0, Math.ceil((quiz.examDeadlineAt - Date.now()) / 1000));
    quiz.examRemainingSec = rem;
    updateExamClockUI();

    if (rem > 0 && rem <= 300 && quiz.examTotalSec > 300 && !quiz.examWarned5m) {
        quiz.examWarned5m = true;
        showToast('Mai ai sub 5 minute rămase pentru examen.', 'info');
    }
    if (rem > 0 && rem <= 60 && quiz.examTotalSec > 60 && !quiz.examWarned1m) {
        quiz.examWarned1m = true;
        showToast('Atenție: mai ai mai puțin de 1 minut! Verifică răspunsurile.', 'error');
    }

    if (rem <= 0) {
        stopExamTimer();
        closeQuizConfirmModal();
        showToast('Timpul alocat examenului a expirat! Lucrarea a fost predată automat.', 'info');
        finishExam(true);
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && quiz.mode === 'exam' && !quiz.examNoLimit && quiz.examDeadlineAt) {
        tickExamTimer();
    }
});

function computeExamSeconds(count) {
    const sel = document.getElementById('cfg-exam-time')?.value || 'per_60';
    if (sel === 'none') return 0;
    if (sel.startsWith('per_')) {
        const perQ = parseInt(sel.slice(4), 10);
        const safePerQ = Number.isFinite(perQ) && perQ > 0 ? perQ : 60;
        return Math.max(30, count * safePerQ);
    }
    return Math.max(30, count * 60);
}

function beginQuizWith(list, cfg) {
    stopExamTimer();
    closeQuizConfirmModal();
    const mode = cfg.mode === 'exam' ? 'exam' : 'practice';
    const prepared = list.map(q => {
        const opts = (q.options || []).map((o, i) => ({ ...o, origIdx: i }));
        if (cfg.shuffleOptions) shuffleArray(opts);
        return { ...q, preparedOptions: opts };
    });

    const examNoLimit = mode === 'exam' && (document.getElementById('cfg-exam-time')?.value === 'none');
    const examTotalSec = mode === 'exam' ? (examNoLimit ? 0 : computeExamSeconds(prepared.length)) : 0;
    const now = Date.now();

    quiz = {
        mode,
        questions: prepared,
        currentIndex: 0,
        scoreCorrect: 0,
        scoreWrong: 0,
        answered: false,
        userAnswers: {},
        practiceZero: false,
        examAnswers: {},
        examZero: {},
        examDontKnow: {},
        examFlagged: {},
        examStartedAt: now,
        examTotalSec,
        examRemainingSec: examTotalSec,
        examDeadlineAt: examTotalSec > 0 ? now + examTotalSec * 1000 : 0,
        examNoLimit,
        examWarned5m: false,
        examWarned1m: false,
        history: [],
        cfg
    };

    const isExam = mode === 'exam';
    document.getElementById('quiz-practice-scores').classList.toggle('hidden', isExam);
    document.getElementById('quiz-exam-timer-wrap').classList.toggle('hidden', !isExam);
    document.getElementById('quiz-exam-nav-wrap').classList.toggle('hidden', !isExam);
    document.getElementById('quiz-practice-actions').classList.toggle('hidden', isExam);
    document.getElementById('quiz-exam-actions').classList.toggle('hidden', !isExam);
    document.getElementById('quiz-zero-option-wrap')?.classList.remove('hidden');
    document.getElementById('quiz-progress-label').textContent = isExam ? 'Simulare Examen' : 'Progres Sesiune';

    const hintEl = document.getElementById('quiz-shortcuts-hint');
    if (hintEl) {
        hintEl.innerHTML = isExam
            ? '<i class="fa-regular fa-keyboard mr-1"></i> <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">1-6</kbd>/<kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">A-F</kbd> variante, <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">0</kbd> niciun răspuns corect, <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">N</kbd> Nu știu, <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">&larr;</kbd>/<kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">&rarr;</kbd> navigare'
            : '<i class="fa-regular fa-keyboard mr-1"></i> <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">1-6</kbd>/<kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">A-F</kbd> variante, <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">0</kbd> niciun răspuns corect, <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">N</kbd> Nu știu, <kbd class="bg-slate-800 px-1.5 py-0.5 rounded text-slate-300">Enter</kbd> validează / următoare';
    }

    switchTab('quiz-active');
    if (isExam) {
        updateExamClockUI();
        if (!examNoLimit) examTimerInterval = setInterval(tickExamTimer, 500);
    }
    renderCurrentQuestion();
}

window.startQuiz = function () {
    const year = document.getElementById('cfg-year').value;
    const sem = document.getElementById('cfg-semester').value;
    const countVal = document.getElementById('cfg-count').value;
    const shuffleQ = document.getElementById('cfg-shuffle-questions').checked;
    const shuffleOpt = document.getElementById('cfg-shuffle-options').checked;

    const visibleCats = getFilteredCategories(year, sem).map(c => c.code);
    const chosenSubjects = new Set(visibleCats.filter(code => cfgSelectedSubjects?.has(code)));
    if (!chosenSubjects.size) {
        showToast('Bifează cel puțin o materie juridică!', 'error');
        return;
    }

    const pool = getCfgAvailableQuestions(year, sem, chosenSubjects);
    if (!pool.length) {
        showToast('Nu există întrebări pentru selecția aleasă!', 'error');
        return;
    }

    const limit = countVal === 'ALL' ? pool.length : Math.min(pool.length, parseInt(countVal, 10));
    const selected = drawLeastSeen(pool, limit, shuffleQ);
    markInflight(selected);

    const subjArr = [...chosenSubjects];
    const label = subjArr.length === 1 ? (window.SUBJECT_LABELS[subjArr[0]] || subjArr[0]) : `${subjArr.length} materii`;
    beginQuizWith(selected, {
        year, sem, subjects: subjArr, countVal,
        shuffleQ, shuffleOptions: shuffleOpt,
        mode: window.quizMode, label
    });
};

window.restartSession = function () {
    if (!quiz.questions.length || !quiz.cfg) return switchTab('quiz-setup');
    const byId = new Map(window.questions.map(q => [q.id, q]));
    const fresh = quiz.questions.map(q => byId.get(q.id)).filter(Boolean);
    if (!fresh.length) return switchTab('quiz-setup');
    shuffleArray(fresh);
    beginQuizWith(fresh, { ...quiz.cfg, shuffleQ: true, shuffleOptions: true });
};

window.repeatMissed = function () {
    const missedIds = new Set(quiz.history.filter(h => !h.correct).map(h => h.id));
    const list = window.questions.filter(q => missedIds.has(q.id));
    if (!list.length) return;
    shuffleArray(list);
    beginQuizWith(list, {
        shuffleOptions: quiz.cfg?.shuffleOptions ?? true,
        mode: 'practice',
        label: 'Repetare greșite',
        noCycle: true
    });
};

window.practiceWrong = function (subject) {
    const s = loadStats();
    const list = window.questions.filter(q => (!subject || q.subject === subject) && isTroublesome(s.questions[q.id]));
    if (!list.length) return showToast('Nu ai întrebări greșite de repetat.', 'info');
    list.sort((a, b) => ((s.questions[b.id]?.w || 0) - (s.questions[a.id]?.w || 0)) || (Math.random() - 0.5));
    beginQuizWith(list, {
        shuffleOptions: true,
        mode: 'practice',
        label: subject ? `Greșite · ${window.SUBJECT_LABELS[subject] || subject}` : 'Întrebări greșite',
        noCycle: true
    });
};

window.practiceSRSDue = function (subject) {
    const s = loadStats();
    const now = Date.now();
    const list = window.questions.filter(q => (!subject || q.subject === subject) && isDueSRS(s.questions[q.id], now));
    if (!list.length) return showToast('Nu ai întrebări scadente azi la repetiția spațiată!', 'success');
    list.sort((a, b) => {
        const ea = s.questions[a.id] || {};
        const eb = s.questions[b.id] || {};
        return (ea.box || 0) - (eb.box || 0) || (ea.due || 0) - (eb.due || 0);
    });
    beginQuizWith(list, {
        shuffleOptions: true,
        mode: 'practice',
        label: subject ? `SRS · ${window.SUBJECT_LABELS[subject] || subject}` : 'Repetiție spațiată (SRS)',
        noCycle: true
    });
};

window.practiceBookmarked = function () {
    const bms = loadBookmarks();
    const list = window.questions.filter(q => bms.has(q.id));
    if (!list.length) return showToast('Nu ai întrebări marcate încă.', 'info');
    shuffleArray(list);
    beginQuizWith(list, {
        shuffleOptions: true,
        mode: 'practice',
        label: 'Întrebări marcate (Capcane)',
        noCycle: true
    });
};

window.practiceDontKnow = function () {
    const dks = loadDontKnow();
    const list = window.questions.filter(q => dks.has(q.id));
    if (!list.length) return showToast('Nu ai întrebări în lista „Nu știu” (De revizuit).', 'info');
    shuffleArray(list);
    beginQuizWith(list, {
        shuffleOptions: true,
        mode: 'practice',
        label: 'De revizuit (Nu știu)',
        noCycle: true
    });
};

window.practiceFilteredBank = function () {
    const list = getFilteredBankQuestions();
    if (!list.length) return showToast('Nu există întrebări în rezultatele filtrate.', 'error');
    const copy = [...list];
    shuffleArray(copy);
    const search = document.getElementById('bank-search')?.value.trim();
    beginQuizWith(copy, {
        shuffleOptions: true,
        mode: 'practice',
        label: search ? `Căutare: „${search.slice(0, 30)}”` : 'Selecție din Baza Întrebări',
        noCycle: true
    });
};

function renderExamNav() {
    const nav = document.getElementById('quiz-exam-nav');
    if (!nav || quiz.mode !== 'exam') return;
    nav.innerHTML = quiz.questions.map((_, i) => {
        const isCurrent = i === quiz.currentIndex;
        const isAnswered = (Array.isArray(quiz.examAnswers[i]) && quiz.examAnswers[i].length > 0) || !!quiz.examZero[i];
        const isDk = !!quiz.examDontKnow[i];
        const isFlagged = !!quiz.examFlagged[i];
        let cls = 'bg-slate-800 text-slate-400 border-slate-700 hover:border-slate-500';
        if (isDk) cls = 'bg-sky-500/25 text-sky-200 border-sky-400';
        else if (isAnswered) cls = 'bg-emerald-500/20 text-emerald-300 border-emerald-500/60';
        if (isFlagged && !isDk && !isAnswered) cls = 'bg-purple-500/25 text-purple-200 border-purple-400';
        else if (isFlagged) cls += ' outline outline-1 outline-purple-400/70';
        if (isCurrent) cls += ' ring-2 ring-amber-400 text-white font-bold';
        return `<button type="button" onclick="jumpToExamQuestion(${i})" class="w-8 h-8 rounded-lg border text-xs font-semibold transition-all flex items-center justify-center relative ${cls}">
            ${i + 1}${isFlagged ? '<span class="w-1.5 h-1.5 rounded-full bg-purple-300 absolute top-0.5 right-0.5"></span>' : ''}
        </button>`;
    }).join('');
}

window.jumpToExamQuestion = function (index) {
    if (quiz.mode !== 'exam') return;
    if (index < 0 || index >= quiz.questions.length) return;
    quiz.currentIndex = index;
    renderCurrentQuestion();
};

window.prevExamQuestion = function () {
    if (quiz.mode !== 'exam' || quiz.currentIndex <= 0) return;
    quiz.currentIndex--;
    renderCurrentQuestion();
};

window.nextExamQuestion = function () {
    if (quiz.mode !== 'exam' || quiz.currentIndex >= quiz.questions.length - 1) return;
    quiz.currentIndex++;
    renderCurrentQuestion();
};

window.toggleExamFlag = function () {
    if (quiz.mode !== 'exam') return;
    quiz.examFlagged[quiz.currentIndex] = !quiz.examFlagged[quiz.currentIndex];
    updateExamFlagBtn();
    renderExamNav();
};

function updateExamFlagBtn() {
    const btn = document.getElementById('btn-exam-flag');
    if (!btn) return;
    const flagged = !!quiz.examFlagged[quiz.currentIndex];
    btn.className = flagged
        ? 'px-4 py-3 bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 font-semibold rounded-xl border border-purple-400 transition-all text-sm flex items-center gap-1.5'
        : 'px-4 py-3 bg-slate-800 hover:bg-slate-700 text-purple-300 font-semibold rounded-xl border border-slate-700 transition-all text-sm flex items-center gap-1.5';
    btn.innerHTML = `<i class="${flagged ? 'fa-solid' : 'fa-regular'} fa-flag"></i> <span>${flagged ? 'Marcat' : 'Verifică'}</span>`;
}

function updateZeroCorrectUI() {
    const isExam = quiz.mode === 'exam';
    const isZero = isExam ? !!quiz.examZero[quiz.currentIndex] : !!quiz.practiceZero;

    const zeroBtn = document.getElementById('btn-zero-correct');
    const zeroBox = document.getElementById('quiz-zero-box');
    const zeroIcon = document.getElementById('quiz-zero-icon');
    if (zeroBtn && zeroBox) {
        zeroBtn.disabled = false;
        zeroBtn.setAttribute('aria-checked', String(isZero));
        zeroBtn.className = isZero
            ? 'w-full group flex items-center gap-3.5 p-4 rounded-xl border-2 border-amber-500 bg-amber-500/15 cursor-pointer transition-all select-none text-left'
            : 'w-full group flex items-center gap-3.5 p-4 rounded-xl border border-dashed border-slate-700 bg-slate-950/70 hover:border-amber-500/50 hover:bg-slate-900 cursor-pointer transition-all select-none text-left';
        zeroBox.className = isZero
            ? 'w-7 h-7 rounded-lg border-2 border-amber-400 bg-amber-500 text-slate-950 flex items-center justify-center font-bold text-xs shrink-0 transition-colors'
            : 'w-7 h-7 rounded-lg border-2 border-slate-700 bg-slate-900 text-slate-400 group-hover:border-amber-500 flex items-center justify-center font-bold text-xs shrink-0 transition-colors';
    }
    if (zeroIcon) {
        zeroIcon.classList.add('hidden');
        zeroIcon.innerHTML = '';
    }
}

function updateExamZeroAndDontKnowUI() {
    if (quiz.mode !== 'exam') return;
    updateZeroCorrectUI();
    const isDk = !!quiz.examDontKnow[quiz.currentIndex];

    const dkBtn = document.getElementById('btn-exam-dont-know');
    if (dkBtn) {
        dkBtn.className = isDk
            ? 'px-4 py-3 bg-sky-500/20 hover:bg-sky-500/30 text-sky-200 font-semibold rounded-xl border border-sky-400 transition-all text-sm flex items-center justify-center gap-1.5'
            : 'px-4 py-3 bg-slate-800 hover:bg-slate-700 text-sky-300 font-semibold rounded-xl border border-slate-700 transition-all text-sm flex items-center justify-center gap-1.5';
        dkBtn.innerHTML = `<i class="${isDk ? 'fa-solid' : 'fa-regular'} fa-circle-question"></i> <span>${isDk ? 'Marcat: Nu știu' : 'Nu știu'}</span>`;
    }
}

function clearOptionStylesUI() {
    const q = quiz.questions[quiz.currentIndex];
    if (!q) return;
    q.preparedOptions.forEach((_, idx) => {
        const btn = document.getElementById(`quiz-opt-${idx}`);
        const letterBox = document.getElementById(`quiz-opt-letter-${idx}`);
        if (btn) btn.className = 'group flex items-start gap-3.5 p-4 rounded-xl border border-slate-800 bg-slate-950 hover:border-amber-500/50 hover:bg-slate-900 cursor-pointer transition-all select-none';
        if (letterBox) letterBox.className = 'w-7 h-7 rounded-lg border-2 border-slate-700 bg-slate-900 text-slate-400 group-hover:border-amber-500 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 transition-colors';
    });
}

window.toggleZeroCorrect = function () {
    if (quiz.mode === 'exam') {
        const next = !quiz.examZero[quiz.currentIndex];
        quiz.examZero[quiz.currentIndex] = next;
        if (next) {
            quiz.userAnswers = {};
            quiz.examAnswers[quiz.currentIndex] = [];
            quiz.examDontKnow[quiz.currentIndex] = false;
            clearOptionStylesUI();
        }
        updateExamZeroAndDontKnowUI();
        updateExamClockUI();
        renderExamNav();
        return;
    }

    if (quiz.answered) return;
    const next = !quiz.practiceZero;
    quiz.practiceZero = next;
    if (next) {
        quiz.userAnswers = {};
        clearOptionStylesUI();
    }
    updateZeroCorrectUI();
};

window.toggleExamDontKnow = function () {
    if (quiz.mode !== 'exam') return;
    const next = !quiz.examDontKnow[quiz.currentIndex];
    quiz.examDontKnow[quiz.currentIndex] = next;
    if (next) {
        quiz.userAnswers = {};
        quiz.examAnswers[quiz.currentIndex] = [];
        quiz.examZero[quiz.currentIndex] = false;
        clearOptionStylesUI();
    }
    updateExamZeroAndDontKnowUI();
    updateExamClockUI();
    renderExamNav();
};

function renderCurrentQuestion() {
    const q = quiz.questions[quiz.currentIndex];
    const isExam = quiz.mode === 'exam';
    quiz.answered = false;
    quiz.userAnswers = {};
    quiz.practiceZero = false;

    if (isExam) {
        const saved = quiz.examAnswers[quiz.currentIndex] || [];
        saved.forEach(idx => { quiz.userAnswers[idx] = true; });
    }

    document.getElementById('quiz-subject-badge').textContent = window.SUBJECT_LABELS[q.subject] || q.subject;
    document.getElementById('quiz-sem-badge').textContent = `An ${q.year || 1} · Sem ${q.semester}`;
    document.getElementById('quiz-counter').textContent = `Întrebarea ${quiz.currentIndex + 1} din ${quiz.questions.length}`;
    document.getElementById('quiz-score-correct').textContent = quiz.scoreCorrect;
    document.getElementById('quiz-score-wrong').textContent = quiz.scoreWrong;
    renderCurrentQuestionVotes();
    renderCurrentQuestionBookmark();

    const pct = ((quiz.currentIndex + 1) / quiz.questions.length) * 100;
    document.getElementById('quiz-progress-fill').style.width = `${pct}%`;

    document.getElementById('quiz-question-text').textContent = q.text;

    const optionsContainer = document.getElementById('quiz-options-container');
    optionsContainer.innerHTML = '';

    q.preparedOptions.forEach((opt, idx) => {
        const letter = String.fromCharCode(65 + idx);
        const btn = document.createElement('div');
        const isChecked = !!quiz.userAnswers[idx];
        btn.id = `quiz-opt-${idx}`;
        btn.className = isChecked
            ? 'group flex items-start gap-3.5 p-4 rounded-xl border border-amber-500 bg-amber-500/10 cursor-pointer transition-all select-none'
            : 'group flex items-start gap-3.5 p-4 rounded-xl border border-slate-800 bg-slate-950 hover:border-amber-500/50 hover:bg-slate-900 cursor-pointer transition-all select-none';
        btn.onclick = () => toggleOption(idx);

        btn.innerHTML = `
            <div class="w-7 h-7 rounded-lg border-2 ${isChecked ? 'border-amber-400 bg-amber-500 text-slate-950' : 'border-slate-700 bg-slate-900 text-slate-400 group-hover:border-amber-500'} flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 transition-colors" id="quiz-opt-letter-${idx}">
                ${letter}
            </div>
            <div class="flex-1 text-sm sm:text-base text-slate-200 leading-relaxed pt-0.5" id="quiz-opt-text-${idx}">
                ${escapeHtml(opt.text)}
            </div>
            <div class="shrink-0 mt-0.5 text-lg hidden" id="quiz-opt-icon-${idx}"></div>
        `;
        optionsContainer.appendChild(btn);
    });

    const zeroFb = document.getElementById('quiz-zero-feedback');
    if (zeroFb) {
        zeroFb.classList.add('hidden');
        zeroFb.innerHTML = '';
    }
    document.getElementById('quiz-explanation-box').classList.add('hidden');

    document.getElementById('quiz-zero-option-wrap')?.classList.remove('hidden');
    if (isExam) {
        document.getElementById('btn-exam-prev').disabled = quiz.currentIndex === 0;
        document.getElementById('btn-exam-next').disabled = quiz.currentIndex === quiz.questions.length - 1;
        updateExamFlagBtn();
        updateExamZeroAndDontKnowUI();
        updateExamClockUI();
        renderExamNav();
    } else {
        updateZeroCorrectUI();
        document.getElementById('btn-dont-know').classList.remove('hidden');
        document.getElementById('btn-submit-answer').classList.remove('hidden');
        document.getElementById('btn-next-question').classList.add('hidden');
    }
}

function toggleOption(idx) {
    if (quiz.answered && quiz.mode !== 'exam') return;

    const btn = document.getElementById(`quiz-opt-${idx}`);
    const letterBox = document.getElementById(`quiz-opt-letter-${idx}`);
    if (!btn || !letterBox) return;

    if (quiz.userAnswers[idx]) {
        delete quiz.userAnswers[idx];
        btn.className = 'group flex items-start gap-3.5 p-4 rounded-xl border border-slate-800 bg-slate-950 hover:border-amber-500/50 hover:bg-slate-900 cursor-pointer transition-all select-none';
        letterBox.className = 'w-7 h-7 rounded-lg border-2 border-slate-700 bg-slate-900 text-slate-400 group-hover:border-amber-500 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 transition-colors';
    } else {
        quiz.userAnswers[idx] = true;
        btn.className = 'group flex items-start gap-3.5 p-4 rounded-xl border border-amber-500 bg-amber-500/10 cursor-pointer transition-all select-none';
        letterBox.className = 'w-7 h-7 rounded-lg border-2 border-amber-400 bg-amber-500 text-slate-950 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 transition-colors';
    }

    if (quiz.mode === 'exam') {
        const chosen = Object.keys(quiz.userAnswers).map(Number);
        quiz.examAnswers[quiz.currentIndex] = chosen;
        if (chosen.length > 0) {
            quiz.examZero[quiz.currentIndex] = false;
            quiz.examDontKnow[quiz.currentIndex] = false;
            updateExamZeroAndDontKnowUI();
        }
        updateExamClockUI();
        renderExamNav();
    } else if (Object.keys(quiz.userAnswers).length > 0 && quiz.practiceZero) {
        quiz.practiceZero = false;
        updateZeroCorrectUI();
    }
}

function revealPracticeResult(isFullyCorrect, skipped = false, explicitZero = false) {
    const q = quiz.questions[quiz.currentIndex];
    quiz.answered = true;
    const correctCount = q.preparedOptions.filter(o => o.correct).length;
    const selectedCount = Object.keys(quiz.userAnswers).length;

    q.preparedOptions.forEach((opt, idx) => {
        const isSelected = !!quiz.userAnswers[idx];
        const btn = document.getElementById(`quiz-opt-${idx}`);
        const letterBox = document.getElementById(`quiz-opt-letter-${idx}`);
        const iconDiv = document.getElementById(`quiz-opt-icon-${idx}`);

        btn.classList.remove('cursor-pointer', 'hover:border-amber-500/50', 'hover:bg-slate-900');
        iconDiv.classList.remove('hidden');

        if (opt.correct && isSelected) {
            btn.className = 'flex items-start gap-3.5 p-4 rounded-xl border border-emerald-500 bg-emerald-500/10 transition-all';
            letterBox.className = 'w-7 h-7 rounded-lg bg-emerald-500 text-slate-950 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5';
            iconDiv.innerHTML = '<i class="fa-solid fa-circle-check text-emerald-400"></i>';
        } else if (!opt.correct && isSelected) {
            btn.className = 'flex items-start gap-3.5 p-4 rounded-xl border border-red-500 bg-red-500/10 transition-all';
            letterBox.className = 'w-7 h-7 rounded-lg bg-red-500 text-white flex items-center justify-center font-bold text-xs shrink-0 mt-0.5';
            iconDiv.innerHTML = '<i class="fa-solid fa-circle-xmark text-red-400"></i>';
        } else if (opt.correct && !isSelected) {
            btn.className = skipped
                ? 'flex items-start gap-3.5 p-4 rounded-xl border-2 border-emerald-500/80 bg-emerald-500/10 transition-all'
                : 'flex items-start gap-3.5 p-4 rounded-xl border-2 border-dashed border-emerald-500/70 bg-emerald-500/5 transition-all';
            letterBox.className = 'w-7 h-7 rounded-lg border-2 border-emerald-500 text-emerald-400 flex items-center justify-center font-bold text-xs shrink-0 mt-0.5';
            iconDiv.innerHTML = skipped
                ? '<i class="fa-solid fa-circle-check text-emerald-400" title="Variantă corectă"></i>'
                : '<i class="fa-solid fa-triangle-exclamation text-amber-400" title="Variantă corectă nealeasă"></i>';
        } else {
            btn.className = 'flex items-start gap-3.5 p-4 rounded-xl border border-slate-800/50 bg-slate-950/40 opacity-50 transition-all';
            iconDiv.classList.add('hidden');
        }
    });

    const zeroBtn = document.getElementById('btn-zero-correct');
    const zeroBox = document.getElementById('quiz-zero-box');
    const zeroIcon = document.getElementById('quiz-zero-icon');
    const selectedZero = !skipped && (!!quiz.practiceZero || (explicitZero && selectedCount === 0));
    if (zeroBtn && zeroBox) {
        zeroBtn.disabled = true;
        zeroBtn.setAttribute('aria-checked', String(selectedZero));
        if (correctCount === 0 && selectedZero) {
            zeroBtn.className = 'w-full flex items-center gap-3.5 p-4 rounded-xl border border-emerald-500 bg-emerald-500/10 transition-all select-none text-left';
            zeroBox.className = 'w-7 h-7 rounded-lg bg-emerald-500 text-slate-950 flex items-center justify-center font-bold text-xs shrink-0';
            if (zeroIcon) {
                zeroIcon.classList.remove('hidden');
                zeroIcon.innerHTML = '<i class="fa-solid fa-circle-check text-emerald-400"></i>';
            }
        } else if (correctCount === 0 && !selectedZero) {
            zeroBtn.className = skipped
                ? 'w-full flex items-center gap-3.5 p-4 rounded-xl border-2 border-emerald-500/80 bg-emerald-500/10 transition-all select-none text-left'
                : 'w-full flex items-center gap-3.5 p-4 rounded-xl border-2 border-dashed border-emerald-500/70 bg-emerald-500/5 transition-all select-none text-left';
            zeroBox.className = 'w-7 h-7 rounded-lg border-2 border-emerald-500 text-emerald-400 flex items-center justify-center font-bold text-xs shrink-0';
            if (zeroIcon) {
                zeroIcon.classList.remove('hidden');
                zeroIcon.innerHTML = skipped
                    ? '<i class="fa-solid fa-circle-check text-emerald-400" title="0 variante corecte"></i>'
                    : '<i class="fa-solid fa-triangle-exclamation text-amber-400" title="0 variante corecte (neales)"></i>';
            }
        } else if (correctCount > 0 && selectedZero) {
            zeroBtn.className = 'w-full flex items-center gap-3.5 p-4 rounded-xl border border-red-500 bg-red-500/10 transition-all select-none text-left';
            zeroBox.className = 'w-7 h-7 rounded-lg bg-red-500 text-white flex items-center justify-center font-bold text-xs shrink-0';
            if (zeroIcon) {
                zeroIcon.classList.remove('hidden');
                zeroIcon.innerHTML = '<i class="fa-solid fa-circle-xmark text-red-400"></i>';
            }
        } else {
            zeroBtn.className = 'w-full flex items-center gap-3.5 p-4 rounded-xl border border-slate-800/50 bg-slate-950/40 opacity-50 transition-all select-none text-left';
            zeroBox.className = 'w-7 h-7 rounded-lg border-2 border-slate-700 bg-slate-900 text-slate-500 flex items-center justify-center font-bold text-xs shrink-0';
            if (zeroIcon) {
                zeroIcon.classList.add('hidden');
                zeroIcon.innerHTML = '';
            }
        }
    }

    const zeroFb = document.getElementById('quiz-zero-feedback');
    if (zeroFb) {
        if (correctCount === 0 && skipped) {
            zeroFb.className = 'rounded-xl p-4 text-sm font-semibold flex items-start gap-2.5 bg-sky-500/15 border border-sky-500/40 text-sky-200';
            zeroFb.innerHTML = '<i class="fa-regular fa-circle-question text-sky-400 mt-0.5 shrink-0"></i><span>Această întrebare nu are nicio variantă corectă (0 răspunsuri corecte). A fost salvată în lista „De revizuit (Nu știu)”.</span>';
            zeroFb.classList.remove('hidden');
        } else if (correctCount === 0 && isFullyCorrect) {
            zeroFb.className = 'rounded-xl p-4 text-sm font-semibold flex items-start gap-2.5 bg-emerald-500/15 border border-emerald-500/40 text-emerald-200';
            zeroFb.innerHTML = '<i class="fa-solid fa-circle-check text-emerald-400 mt-0.5 shrink-0"></i><span>Corect! Această întrebare nu are nicio variantă corectă (0 răspunsuri corecte).</span>';
            zeroFb.classList.remove('hidden');
        } else if (correctCount === 0 && !isFullyCorrect) {
            zeroFb.className = 'rounded-xl p-4 text-sm font-semibold flex items-start gap-2.5 bg-red-500/15 border border-red-500/40 text-red-200';
            zeroFb.innerHTML = '<i class="fa-solid fa-circle-xmark text-red-400 mt-0.5 shrink-0"></i><span>Greșit. Această întrebare nu are nicio variantă corectă (0 răspunsuri corecte).</span>';
            zeroFb.classList.remove('hidden');
        } else if (correctCount > 0 && !skipped && selectedCount === 0) {
            zeroFb.className = 'rounded-xl p-4 text-sm font-semibold flex items-start gap-2.5 bg-red-500/15 border border-red-500/40 text-red-200';
            zeroFb.innerHTML = '<i class="fa-solid fa-circle-xmark text-red-400 mt-0.5 shrink-0"></i><span>Greșit. Ai validat 0 răspunsuri, însă această întrebare are variante corecte (evidențiate mai sus).</span>';
            zeroFb.classList.remove('hidden');
        } else {
            zeroFb.classList.add('hidden');
            zeroFb.innerHTML = '';
        }
    }

    if (skipped) addDontKnow(q.id);

    if (isFullyCorrect) quiz.scoreCorrect++;
    else quiz.scoreWrong++;

    quiz.history.push({
        id: q.id,
        subject: q.subject,
        correct: isFullyCorrect,
        skipped,
        dontKnow: skipped,
        explicitZero: !skipped && explicitZero,
        correctCount,
        selectedTexts: q.preparedOptions.filter((_, idx) => !!quiz.userAnswers[idx]).map(o => o.text),
    });
    recordAnswer(q, isFullyCorrect, quiz.cfg);

    document.getElementById('quiz-score-correct').textContent = quiz.scoreCorrect;
    document.getElementById('quiz-score-wrong').textContent = quiz.scoreWrong;

    const expBox = document.getElementById('quiz-explanation-box');
    const expText = document.getElementById('quiz-explanation-text');
    if (q.explanation && q.explanation.trim() !== '') {
        expText.textContent = q.explanation;
        expBox.classList.remove('hidden');
    } else if (skipped) {
        expText.textContent = 'Această întrebare nu are încă o explicație juridică. Poți folosi „Propune modificare” ca să adaugi una.';
        expBox.classList.remove('hidden');
    }

    document.getElementById('btn-dont-know').classList.add('hidden');
    document.getElementById('btn-submit-answer').classList.add('hidden');
    const nextBtn = document.getElementById('btn-next-question');
    nextBtn.classList.remove('hidden');
    nextBtn.innerHTML = quiz.currentIndex === quiz.questions.length - 1
        ? 'Vezi Rezultatele <i class="fa-solid fa-flag-checkered ml-1.5"></i>'
        : 'Următoarea Întrebare <i class="fa-solid fa-chevron-right ml-1.5"></i>';
}

window.submitCurrentAnswer = function () {
    if (quiz.answered || quiz.mode === 'exam') return;
    const selectedKeys = Object.keys(quiz.userAnswers).map(Number);
    const q = quiz.questions[quiz.currentIndex];

    if (quiz.practiceZero) {
        const res = evaluateQuestionSelection(q, new Set(), true);
        revealPracticeResult(res.isCorrect, false, true);
        return;
    }

    if (selectedKeys.length === 0) {
        openQuizConfirmModal({
            title: 'Validezi 0 răspunsuri?',
            message: 'Nu ai bifat nicio variantă. Dacă ești sigur că această întrebare are 0 variante corecte, confirmă validarea. Dacă nu știi răspunsul, apasă „Anulează” și folosește butonul „Nu știu”.',
            confirmText: 'Validează 0 răspunsuri',
            cancelText: 'Anulează',
            tone: 'amber',
            icon: 'fa-triangle-exclamation',
            onConfirm: () => {
                if (quiz.answered || quiz.mode === 'exam') return;
                const currQ = quiz.questions[quiz.currentIndex];
                const res = evaluateQuestionSelection(currQ, new Set(), true);
                revealPracticeResult(res.isCorrect, false, true);
            },
        });
        return;
    }

    const res = evaluateQuestionSelection(q, new Set(selectedKeys), false);
    revealPracticeResult(res.isCorrect, false, false);
};

window.requestDontKnow = function () {
    if (quiz.answered || quiz.mode === 'exam') return;
    openQuizConfirmModal({
        title: 'Afișezi răspunsul corect?',
        message: 'Întrebarea va fi marcată ca „Nu știu” (greșită în statistici) și salvată în lista separată „De revizuit (Nu știu)”, apoi vei vedea răspunsul și explicația.',
        confirmText: 'Arată răspunsul',
        cancelText: 'Anulează',
        tone: 'sky',
        icon: 'fa-eye',
        onConfirm: () => {
            skipAsDontKnow();
        },
    });
};

window.skipAsDontKnow = function () {
    if (quiz.answered || quiz.mode === 'exam') return;
    quiz.userAnswers = {};
    quiz.practiceZero = false;
    revealPracticeResult(false, true, false);
};

window.nextQuestion = function () {
    if (quiz.currentIndex < quiz.questions.length - 1) {
        quiz.currentIndex++;
        renderCurrentQuestion();
    } else {
        showResults();
    }
};

window.finishExamConfirm = function () {
    if (quiz.mode !== 'exam') return;
    const total = quiz.questions.length;
    const answeredCount = countExamAnswered();
    const dkCount = countExamDontKnow();
    const unanswered = Math.max(0, total - answeredCount - dkCount);

    const parts = [];
    if (unanswered > 0) parts.push(`${unanswered} ${unanswered === 1 ? 'nerăspunsă' : 'nerăspunse'} (0 pct)`);
    if (dkCount > 0) parts.push(`${dkCount} „Nu știu” (0 pct, salvate de revizuit)`);

    const msg = parts.length
        ? `Situație din ${total} întrebări: ${answeredCount} ${answeredCount === 1 ? 'răspunsă' : 'răspunse'}, ${parts.join(', ')}. Predai examenul acum?`
        : `Ai răspuns la toate cele ${total} întrebări. Predai examenul pentru corectare?`;

    openQuizConfirmModal({
        title: 'Predai examenul?',
        message: msg,
        confirmText: 'Predă examenul',
        cancelText: 'Anulează',
        tone: 'emerald',
        icon: 'fa-paper-plane',
        onConfirm: () => {
            if (quiz.mode !== 'exam') return;
            finishExam(false);
        },
    });
};

function finishExam(timedOut = false) {
    stopExamTimer();
    closeQuizConfirmModal();
    quiz.scoreCorrect = 0;
    quiz.scoreWrong = 0;
    quiz.history = [];

    const newDontKnowIds = [];

    quiz.questions.forEach((q, i) => {
        const isDk = !!quiz.examDontKnow[i];
        const explicitZero = !!quiz.examZero[i];
        const selSet = new Set(quiz.examAnswers[i] || []);
        const opts = Array.isArray(q.preparedOptions) ? q.preparedOptions : [];
        const correctCount = opts.reduce((acc, o) => acc + (o && o.correct ? 1 : 0), 0);

        let isCorrect = false;
        let skipped = false;

        if (isDk) {
            isCorrect = false;
            skipped = true;
            newDontKnowIds.push(q.id);
        } else if (selSet.size === 0 && !explicitZero) {
            isCorrect = false;
            skipped = true;
        } else {
            const evalRes = evaluateQuestionSelection(q, selSet, explicitZero);
            isCorrect = evalRes.isCorrect;
            skipped = false;
        }

        if (isCorrect) quiz.scoreCorrect++;
        else quiz.scoreWrong++;

        quiz.history.push({
            id: q.id,
            subject: q.subject,
            correct: isCorrect,
            skipped,
            dontKnow: isDk,
            explicitZero: !isDk && explicitZero,
            correctCount,
            selectedTexts: opts.filter((_, optIdx) => selSet.has(optIdx)).map(o => o.text),
        });
        recordAnswer(q, isCorrect, quiz.cfg);
    });

    if (newDontKnowIds.length) {
        const dks = loadDontKnow();
        newDontKnowIds.forEach(id => dks.add(id));
        saveDontKnow(dks);
        renderQuickStudyBar();
    }

    quiz.examElapsedSec = Math.max(1, Math.round((Date.now() - quiz.examStartedAt) / 1000));
    quiz.examTimedOut = timedOut;
    showResults();
}

function showResults() {
    stopExamTimer();
    closeQuizConfirmModal();
    const total = quiz.questions.length;
    const correct = Number.isFinite(quiz.scoreCorrect) ? quiz.scoreCorrect : 0;
    const rawPct = total > 0 ? (correct / total) * 100 : 0;
    const pct = Number.isFinite(rawPct) ? Math.round(rawPct) : 0;
    const rawGrade = total > 0 ? Math.max(1, (correct / total) * 10) : 1;
    const grade = Number.isFinite(rawGrade) ? rawGrade.toFixed(2) : '1.00';

    document.getElementById('res-title').textContent = quiz.mode === 'exam' ? 'Simulare Examen Finalizată!' : 'Sesiune Finalizată!';
    const durEl = document.getElementById('res-duration-badge');
    if (quiz.mode === 'exam' && durEl) {
        durEl.textContent = `Timp folosit: ${formatClock(quiz.examElapsedSec || 0)}${quiz.examTimedOut ? ' (timp expirat)' : quiz.examNoLimit ? ' (fără limită)' : ''}`;
        durEl.classList.remove('hidden');
    } else if (durEl) {
        durEl.classList.add('hidden');
    }

    document.getElementById('res-score-percent').textContent = `${pct}%`;
    document.getElementById('res-correct-count').textContent = `${correct} / ${total}`;
    document.getElementById('res-grade').textContent = grade;

    let feedback = '';
    if (pct >= 90) feedback = 'Excelent! Stăpânești foarte bine materia juridică analizată.';
    else if (pct >= 70) feedback = 'Foarte bine! Mai ai câteva detalii fine de ajustat.';
    else if (pct >= 50) feedback = 'Rezultat acceptabil (promovat). Merită să reiei grilele greșite.';
    else feedback = 'Rezultat slab. Recomandăm reluarea noțiunilor de bază și exersarea grilelor greșite.';

    document.getElementById('res-feedback-text').textContent = feedback;

    recordSession(quiz);
    syncUserStateNow();
    window._benchCache = null;
    maybeShowGuestSaveModal(quiz);

    const byId = new Map(quiz.questions.map(q => [q.id, q]));
    const missedEntries = quiz.history.filter(h => !h.correct);
    const wrap = document.getElementById('res-missed-wrap');
    const listEl = document.getElementById('res-missed-list');
    document.getElementById('res-missed-count').textContent = missedEntries.length;
    document.getElementById('btn-repeat-missed').classList.toggle('hidden', !missedEntries.length);
    document.getElementById('btn-restart-session').classList.toggle('hidden', !total);

    if (missedEntries.length) {
        const bms = loadBookmarks();
        wrap.classList.remove('hidden');
        listEl.innerHTML = missedEntries.map(h => {
            const q = byId.get(h.id);
            if (!q) return '';
            const isBm = bms.has(q.id);
            const correctOpts = (q.options || []).filter(o => o.correct);

            let selectedHtml = '';
            if (h.dontKnow) {
                selectedHtml = `<div class="text-xs text-sky-300 italic"><i class="fa-regular fa-circle-question mr-1"></i>Răspunsul tău: Nu știu (salvată în lista De revizuit)</div>`;
            } else if (h.explicitZero) {
                selectedHtml = `<div class="text-xs text-red-300/90"><span class="text-slate-400">Ai ales:</span> Niciun răspuns corect (0 variante corecte)</div>`;
            } else if (h.skipped) {
                selectedHtml = `<div class="text-xs text-slate-500 italic">Răspunsul tău: Nu ai ales nicio variantă (nerăspunsă)</div>`;
            } else {
                selectedHtml = `<div class="text-xs text-red-300/90"><span class="text-slate-400">Ai ales:</span> ${h.selectedTexts.map(t => escapeHtml(t)).join('; ')}</div>`;
            }

            const correctHtml = correctOpts.length === 0
                ? `<div class="text-xs text-emerald-300 font-semibold flex items-center gap-1.5"><i class="fa-solid fa-ban shrink-0"></i><span>Răspuns corect: Niciun răspuns corect (0 variante corecte)</span></div>`
                : `<ul class="space-y-1 text-xs text-emerald-300">${correctOpts.map(o => `<li class="flex gap-1.5"><i class="fa-solid fa-check mt-0.5 shrink-0"></i><span>${escapeHtml(o.text)}</span></li>`).join('')}</ul>`;

            return `<div class="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-[11px] font-bold text-amber-400">${escapeHtml(window.SUBJECT_LABELS[q.subject] || q.subject)}</span>
                    <button type="button" data-qbm="${escapeHtml(q.id)}" onclick="toggleBookmark('${escapeHtml(q.id)}')" class="text-xs px-2 py-1 rounded-lg border transition-colors ${isBm ? 'bg-sky-500/20 border-sky-500/50 text-sky-300' : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-sky-300'}" title="Marchează ca întrebare capcană">
                        <i class="${isBm ? 'fa-solid' : 'fa-regular'} fa-bookmark"></i>
                    </button>
                </div>
                <p class="text-sm text-white font-medium leading-relaxed">${escapeHtml(q.text)}</p>
                ${selectedHtml}
                ${correctHtml}
                ${q.explanation ? `<p class="text-xs text-slate-400 italic border-t border-slate-800 pt-2">${escapeHtml(q.explanation)}</p>` : ''}
            </div>`;
        }).join('');
    } else {
        wrap.classList.add('hidden');
        listEl.innerHTML = '';
    }

    switchTab('quiz-results');
}

window.confirmExitQuiz = function () {
    openQuizConfirmModal({
        title: 'Părăsești sesiunea?',
        message: 'Progresul nefinalizat din sesiunea curentă va fi pierdut.',
        confirmText: 'Părăsește',
        cancelText: 'Rămân aici',
        tone: 'red',
        icon: 'fa-right-from-bracket',
        onConfirm: () => {
            stopExamTimer();
            syncUserStateNow();
            switchTab('quiz-setup');
        },
    });
};

// Scurtături tastatură
document.addEventListener('keydown', (e) => {
    const confirmModal = document.getElementById('quiz-confirm-modal');
    if (confirmModal && !confirmModal.classList.contains('hidden')) {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeQuizConfirmModal();
        }
        return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;

    const activeTag = document.activeElement?.tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) return;

    const quizTab = document.getElementById('tab-quiz-active');
    if (!quizTab || quizTab.classList.contains('hidden')) return;

    const modalIds = [
        'question-modal', 'auth-prompt-modal', 'user-auth-modal',
        'user-account-modal', 'settings-modal', 'reset-stats-modal',
        'admin-reset-pin-modal', 'admin-reset-stats-modal', 'quiz-confirm-modal'
    ];
    if (modalIds.some(id => {
        const el = document.getElementById(id);
        return el && !el.classList.contains('hidden');
    })) return;

    const q = quiz.questions[quiz.currentIndex];
    if (!q) return;

    const key = e.key.toLowerCase();
    const isEnter = e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter';

    if (key.length === 1 && key >= '1' && key <= '6') {
        const idx = parseInt(key, 10) - 1;
        if (idx < q.preparedOptions.length) toggleOption(idx);
    } else if (key.length === 1 && key >= 'a' && key <= 'f') {
        const idx = key.charCodeAt(0) - 97;
        if (idx < q.preparedOptions.length) toggleOption(idx);
    } else if (quiz.mode === 'exam') {
        if (key === '0') { e.preventDefault(); toggleZeroCorrect(); }
        else if (key === 'n') { e.preventDefault(); toggleExamDontKnow(); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); prevExamQuestion(); }
        else if (e.key === 'ArrowRight' || isEnter) { e.preventDefault(); nextExamQuestion(); }
    } else {
        if (key === '0' && !quiz.answered) {
            e.preventDefault();
            toggleZeroCorrect();
        } else if (key === 'n' && !quiz.answered) {
            e.preventDefault();
            requestDontKnow();
        } else if (isEnter) {
            e.preventDefault();
            if (!quiz.answered) submitCurrentAnswer();
            else nextQuestion();
        }
    }
});

// =========================================================================
// 7. BAZA DE ÎNTREBĂRI (VOTARE, MARCAJE, FILTRE ÎNTREȚINERE, CRUD)
// =========================================================================
function getFilteredBankQuestions() {
    const search = (document.getElementById('bank-search')?.value || '').toLowerCase().trim();
    const year = document.getElementById('bank-year-filter')?.value || 'ALL';
    const sem = document.getElementById('bank-sem-filter')?.value || 'ALL';
    const subj = document.getElementById('bank-subject-filter')?.value || 'ALL';
    const maint = document.getElementById('bank-maint-filter')?.value || 'ALL';
    const sort = document.getElementById('bank-sort-filter')?.value || 'DEFAULT';
    const bms = maint === 'BOOKMARKED' ? loadBookmarks() : null;
    const dks = maint === 'DONT_KNOW' ? loadDontKnow() : null;

    let filtered = window.questions.filter(q => {
        if (year !== 'ALL' && Number(q.year || 1) !== Number(year)) return false;
        if (sem !== 'ALL' && Number(q.semester) !== Number(sem)) return false;
        if (subj !== 'ALL' && q.subject !== subj) return false;

        if (maint === 'NO_EXPLANATION' && q.explanation && q.explanation.trim()) return false;
        if (maint === 'HAS_DISLIKES' && (Number(q.dislikes) || 0) <= 0) return false;
        if (maint === 'BOOKMARKED' && !bms.has(q.id)) return false;
        if (maint === 'DONT_KNOW' && !dks.has(q.id)) return false;

        if (search) {
            const inText = q.text.toLowerCase().includes(search);
            const inExp = q.explanation && q.explanation.toLowerCase().includes(search);
            const inOpts = q.options.some(o => o.text.toLowerCase().includes(search));
            if (!inText && !inExp && !inOpts) return false;
        }
        return true;
    });

    if (sort === 'MOST_DISLIKES') {
        filtered = [...filtered].sort((a, b) => (b.dislikes || 0) - (a.dislikes || 0) || (a.likes || 0) - (b.likes || 0));
    } else if (sort === 'MOST_LIKES') {
        filtered = [...filtered].sort((a, b) => (b.likes || 0) - (a.likes || 0) || (a.dislikes || 0) - (b.dislikes || 0));
    } else if (sort === 'NO_EXP_FIRST') {
        filtered = [...filtered].sort((a, b) => Number(!!(a.explanation && a.explanation.trim())) - Number(!!(b.explanation && b.explanation.trim())));
    }
    return filtered;
}

window.renderQuestionsBank = function () {
    const container = document.getElementById('questions-list-container');
    if (!container) return;

    const filtered = getFilteredBankQuestions();
    const countBadge = document.getElementById('bank-filtered-count');
    const practiceBtn = document.getElementById('btn-practice-filtered');
    if (countBadge) countBadge.textContent = filtered.length;
    if (practiceBtn) practiceBtn.disabled = filtered.length === 0;

    if (!filtered.length) {
        container.innerHTML = `<div class="bg-slate-900 border border-slate-800 p-10 rounded-2xl text-center space-y-3">
            <i class="fa-solid fa-folder-open text-4xl text-slate-600"></i>
            <p class="text-slate-400">Nu s-au găsit întrebări care să corespundă filtrelor curente.</p>
        </div>`;
        updateBulkSelectUI([]);
        return;
    }

    const qv = loadQVotes();
    const bms = loadBookmarks();
    const dks = loadDontKnow();

    container.innerHTML = filtered.map(q => {
        const isSelected = window.selectedQuestionIds.has(q.id);
        const myVote = qv[q.id] || 'NONE';
        const isBm = bms.has(q.id);
        const isDk = dks.has(q.id);
        const zeroCorrect = (q.options || []).every(o => !o.correct);
        const likeCls = myVote === 'LIKE'
            ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
            : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-emerald-300';
        const dislikeCls = myVote === 'DISLIKE'
            ? 'bg-red-500/20 border-red-500/50 text-red-300'
            : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-red-300';
        const bmCls = isBm
            ? 'bg-sky-500/20 border-sky-500/50 text-sky-300'
            : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-sky-300';

        const optsHtml = q.options.map((o, idx) => `
            <div class="flex items-start gap-2.5 text-xs sm:text-sm ${o.correct ? 'text-emerald-400 font-semibold' : 'text-slate-400'}">
                <span class="w-5 h-5 rounded-md ${o.correct ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40' : 'bg-slate-800 text-slate-500'} flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">${String.fromCharCode(65 + idx)}</span>
                <span class="flex-1">${escapeHtml(o.text)}</span>
                ${o.correct ? '<i class="fa-solid fa-check text-emerald-400 shrink-0 mt-1"></i>' : ''}
            </div>
        `).join('');

        return `
        <div class="bg-slate-900 border ${isSelected ? 'border-amber-500 bg-amber-500/5' : 'border-slate-800'} hover:border-slate-700 rounded-2xl p-4 sm:p-6 transition-all space-y-4 shadow-lg">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
                <div class="flex items-center gap-2.5 flex-wrap">
                    <input type="checkbox" ${isSelected ? 'checked' : ''} onchange="toggleQuestionSelection('${escapeHtml(q.id)}', this.checked)" class="w-4 h-4 rounded border-slate-700 text-amber-500 focus:ring-amber-500 accent-amber-500 cursor-pointer shrink-0">
                    <span class="px-2.5 py-0.5 rounded-md text-xs font-bold uppercase tracking-wider bg-amber-500/10 text-amber-400 border border-amber-500/20">${escapeHtml(window.SUBJECT_LABELS[q.subject] || q.subject)}</span>
                    <span class="px-2 py-0.5 rounded-md text-xs font-semibold bg-slate-800 text-slate-300">An ${q.year || 1} · Sem ${q.semester}</span>
                    ${zeroCorrect ? '<span class="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">0 variante corecte</span>' : ''}
                    ${!(q.explanation && q.explanation.trim()) ? '<span class="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-800 text-slate-400 border border-slate-700">Fără explicație</span>' : ''}
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                    <button type="button" data-qdk="${escapeHtml(q.id)}" onclick="toggleDontKnow('${escapeHtml(q.id)}')" class="${isDk ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300' : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-cyan-300'} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1" title="Adaugă / scoate din lista De revizuit (Nu știu)">
                        <i class="${isDk ? 'fa-solid' : 'fa-regular'} fa-circle-question"></i>
                    </button>
                    <button type="button" data-qbm="${escapeHtml(q.id)}" onclick="toggleBookmark('${escapeHtml(q.id)}')" class="${bmCls} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1" title="Marchează întrebarea (capcană / de revizuit)">
                        <i class="${isBm ? 'fa-solid' : 'fa-regular'} fa-bookmark"></i>
                    </button>
                    <button type="button" data-qvote-like="${escapeHtml(q.id)}" onclick="voteQuestionById('${escapeHtml(q.id)}', 'LIKE')" class="${likeCls} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1" title="Îmi place întrebarea">
                        <i class="${myVote === 'LIKE' ? 'fa-solid' : 'fa-regular'} fa-thumbs-up"></i> <span>${q.likes || 0}</span>
                    </button>
                    <button type="button" data-qvote-dislike="${escapeHtml(q.id)}" onclick="voteQuestionById('${escapeHtml(q.id)}', 'DISLIKE')" class="${dislikeCls} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1" title="Nu mi se pare bună întrebarea">
                        <i class="${myVote === 'DISLIKE' ? 'fa-solid' : 'fa-regular'} fa-thumbs-down"></i> <span>${q.dislikes || 0}</span>
                    </button>
                    <button onclick="openProposeEditModal('${escapeHtml(q.id)}')" class="bg-slate-800 hover:bg-slate-700 text-amber-300 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-slate-700 transition-colors flex items-center gap-1" title="Propune o modificare">
                        <i class="fa-solid fa-lightbulb text-amber-400"></i> <span class="hidden sm:inline">Propune</span>
                    </button>
                    <button onclick="editQuestionDirect('${escapeHtml(q.id)}')" class="text-slate-400 hover:text-white p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 transition-colors text-xs" title="Editează direct (Admin)">
                        <i class="fa-solid fa-pen-to-square"></i>
                    </button>
                    <button onclick="deleteQuestionDirect('${escapeHtml(q.id)}')" class="text-slate-400 hover:text-red-400 p-1.5 rounded-lg bg-slate-800 hover:bg-red-500/20 transition-colors text-xs" title="Șterge direct (Admin)">
                        <i class="fa-solid fa-trash-can"></i>
                    </button>
                </div>
            </div>

            <p class="text-sm sm:text-base font-semibold text-white leading-relaxed">${escapeHtml(q.text)}</p>

            <div class="space-y-1.5 pl-1">${optsHtml}</div>

            ${q.explanation ? `
            <div class="bg-slate-950/70 border border-slate-800/80 rounded-xl p-3 text-xs text-slate-400 italic flex items-start gap-2">
                <i class="fa-solid fa-circle-info text-amber-500/70 mt-0.5 shrink-0"></i>
                <span>${escapeHtml(q.explanation)}</span>
            </div>` : ''}
        </div>
        `;
    }).join('');

    updateBulkSelectUI(filtered);
};

window.toggleQuestionSelection = function (id, checked) {
    if (checked) window.selectedQuestionIds.add(id);
    else window.selectedQuestionIds.delete(id);
    renderQuestionsBank();
};

window.toggleSelectAllQuestions = function (checked) {
    getFilteredBankQuestions().forEach(q => {
        if (checked) window.selectedQuestionIds.add(q.id);
        else window.selectedQuestionIds.delete(q.id);
    });
    renderQuestionsBank();
};

function updateBulkSelectUI(visibleList) {
    const count = window.selectedQuestionIds.size;
    const badge = document.getElementById('selected-count-badge');
    const delBtn = document.getElementById('btn-bulk-delete');
    const delCount = document.getElementById('bulk-delete-count');
    const selectAllCheck = document.getElementById('select-all-q-checkbox');

    if (delCount) delCount.textContent = count;
    if (delBtn) delBtn.disabled = count === 0;
    if (badge) {
        if (count > 0) {
            badge.textContent = `${count} selectate`;
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
        }
    }
    if (selectAllCheck && visibleList) {
        selectAllCheck.checked = visibleList.length > 0 && visibleList.every(q => window.selectedQuestionIds.has(q.id));
    }
}

window.bulkDeleteQuestions = async function () {
    const ids = Array.from(window.selectedQuestionIds);
    if (!ids.length) return;
    if (!confirm(`Ești sigur că vrei să ștergi definitiv cele ${ids.length} întrebări selectate?`)) return;

    await runAdminAction(async () => {
        const res = await api('deleteQuestions', { ids });
        window.selectedQuestionIds.clear();
        await fetchData();
        showToast(`${res.removed} întrebări au fost șterse definitiv.`, 'success');
    }, 'Ștergerea în masă necesită autentificare de administrator.');
};

window.deleteQuestionDirect = async function (id) {
    if (!confirm('Sigur vrei să ștergi această întrebare din baza de date?')) return;
    await runAdminAction(async () => {
        await api('deleteQuestions', { ids: [id] });
        window.selectedQuestionIds.delete(id);
        await fetchData();
        showToast('Întrebarea a fost ștearsă.', 'success');
    }, 'Ștergerea întrebării necesită autentificare de administrator.');
};

window.editQuestionDirect = async function (id) {
    if (!await requireAdminAuth('Editarea directă necesită autentificare de administrator.')) return;
    openQuestionModal(false, id);
};

// =========================================================================
// 8. MODAL: ADD / EDIT / PROPOSE QUESTION
// =========================================================================
let modalOptionsCount = 0;

window.openQuestionModal = function (isProposal = true, editId = null, proposalEditId = null) {
    document.getElementById('question-form').reset();
    document.getElementById('form-q-id').value = '';
    document.getElementById('form-target-edit-id').value = '';
    document.getElementById('form-proposal-id').value = '';

    const modalTitle = document.getElementById('modal-title');
    const submitBtn = document.getElementById('modal-submit-btn');

    if (proposalEditId) {
        const p = window.proposals.find(x => x.id === proposalEditId);
        if (!p) return;
        document.getElementById('form-proposal-id').value = p.id;
        document.getElementById('form-target-edit-id').value = p.targetQuestionId || '';
        document.getElementById('form-q-year').value = p.year || 1;
        document.getElementById('form-q-sem').value = p.semester;
        refreshCategorySelects();
        document.getElementById('form-q-subject').value = p.subject;
        document.getElementById('form-q-text').value = p.text;
        document.getElementById('form-q-explanation').value = p.explanation || '';
        document.getElementById('form-q-proposal-notes').value = p.proposalNotes || '';
        modalTitle.innerHTML = '<i class="fa-solid fa-pen-to-square text-amber-400"></i> Editează Propunerea';
        submitBtn.textContent = 'Actualizează Propunerea';
        renderModalOptions(p.options);
    } else if (editId && !isProposal) {
        const q = window.questions.find(x => x.id === editId);
        if (!q) return;
        document.getElementById('form-q-id').value = q.id;
        document.getElementById('form-q-year').value = q.year || 1;
        document.getElementById('form-q-sem').value = q.semester;
        refreshCategorySelects();
        document.getElementById('form-q-subject').value = q.subject;
        document.getElementById('form-q-text').value = q.text;
        document.getElementById('form-q-explanation').value = q.explanation || '';
        modalTitle.innerHTML = '<i class="fa-solid fa-pen-to-square text-amber-400"></i> Editează Întrebare (Admin)';
        submitBtn.textContent = 'Salvează Modificarea';
        renderModalOptions(q.options);
    } else if (editId && isProposal) {
        const q = window.questions.find(x => x.id === editId);
        if (!q) return;
        document.getElementById('form-target-edit-id').value = q.id;
        document.getElementById('form-q-year').value = q.year || 1;
        document.getElementById('form-q-sem').value = q.semester;
        refreshCategorySelects();
        document.getElementById('form-q-subject').value = q.subject;
        document.getElementById('form-q-text').value = q.text;
        document.getElementById('form-q-explanation').value = q.explanation || '';
        modalTitle.innerHTML = '<i class="fa-solid fa-lightbulb text-amber-400"></i> Propune Modificare Grilă';
        submitBtn.textContent = 'Trimite Propunerea de Modificare';
        renderModalOptions(q.options);
    } else {
        document.getElementById('form-q-year').value = '1';
        document.getElementById('form-q-sem').value = '1';
        refreshCategorySelects();
        modalTitle.innerHTML = '<i class="fa-solid fa-lightbulb text-amber-400"></i> Propune Întrebare Nouă';
        submitBtn.textContent = 'Trimite Propunerea';
        renderModalOptions([
            { text: '', correct: true },
            { text: '', correct: false },
            { text: '', correct: false }
        ]);
    }

    document.getElementById('question-modal').classList.remove('hidden');
};

window.openProposeEditModal = function (id) { openQuestionModal(true, id); };
window.openEditProposalModal = function (propId) { openQuestionModal(true, null, propId); };
window.proposeCurrentQuizQuestion = function () {
    const q = quiz.questions[quiz.currentIndex];
    if (!q) return;
    exitQuizFullscreen();
    openProposeEditModal(q.id);
};
window.closeQuestionModal = function () { document.getElementById('question-modal').classList.add('hidden'); };

function renderModalOptions(options) {
    const list = document.getElementById('modal-options-list');
    list.innerHTML = '';
    modalOptionsCount = 0;
    options.forEach(opt => addOptionRowModal(opt.text, opt.correct));
    updateModalOptionsLabel();
}

window.addOptionRowModal = function (text = '', isCorrect = false) {
    if (modalOptionsCount >= 6) return;
    const list = document.getElementById('modal-options-list');
    const rowId = `opt-row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const div = document.createElement('div');
    div.id = rowId;
    div.className = 'flex items-center gap-2.5 bg-slate-950 p-2 rounded-xl border border-slate-800';
    div.innerHTML = `
        <input type="checkbox" ${isCorrect ? 'checked' : ''} class="opt-correct-check w-5 h-5 rounded border-slate-700 text-amber-500 focus:ring-amber-500 accent-amber-500 shrink-0 ml-1" title="Corect">
        <input type="text" value="${escapeHtml(text)}" required placeholder="Textul opțiunii..." class="opt-text-input flex-1 bg-transparent text-sm text-white placeholder-slate-600 focus:outline-none">
        <button type="button" onclick="removeOptionRowModal('${rowId}')" class="text-slate-500 hover:text-red-400 p-1.5 transition-colors" title="Elimină">
            <i class="fa-solid fa-trash-can text-xs"></i>
        </button>
    `;
    list.appendChild(div);
    modalOptionsCount++;
    updateModalOptionsLabel();
};

window.removeOptionRowModal = function (rowId) {
    if (modalOptionsCount <= 2) return showToast('O întrebare trebuie să aibă minimum 2 variante.', 'error');
    document.getElementById(rowId)?.remove();
    modalOptionsCount--;
    updateModalOptionsLabel();
};

function updateModalOptionsLabel() {
    document.getElementById('options-count-label').textContent = `${modalOptionsCount} / 6 opțiuni`;
    document.getElementById('btn-add-option-modal').disabled = modalOptionsCount >= 6;
}

window.saveQuestionForm = async function (event) {
    event.preventDefault();
    const directId = document.getElementById('form-q-id').value;
    const targetEditId = document.getElementById('form-target-edit-id').value;
    const proposalEditId = document.getElementById('form-proposal-id').value;

    const year = parseInt(document.getElementById('form-q-year').value, 10) || 1;
    const subject = document.getElementById('form-q-subject').value;
    const semester = parseInt(document.getElementById('form-q-sem').value, 10);
    const text = document.getElementById('form-q-text').value.trim();
    const explanation = document.getElementById('form-q-explanation').value.trim();
    const proposalNotes = document.getElementById('form-q-proposal-notes').value.trim();

    const rows = document.querySelectorAll('#modal-options-list > div');
    const options = [];
    rows.forEach(r => {
        const t = r.querySelector('.opt-text-input').value.trim();
        const c = r.querySelector('.opt-correct-check').checked;
        if (t) options.push({ text: t, correct: c });
    });

    if (options.length < 2) return showToast('Introdu cel puțin 2 variante de răspuns.', 'error');

    const submitBtn = document.getElementById('modal-submit-btn');
    submitBtn.disabled = true;
    const origText = submitBtn.textContent;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1.5"></i> Se salvează...';

    try {
        if (directId) {
            await runAdminAction(async () => {
                await api('saveQuestion', { question: { id: directId, year, subject, semester, text, explanation, options } });
                closeQuestionModal();
                await fetchData();
                showToast('Întrebarea a fost actualizată în baza de date.', 'success');
            }, 'Salvarea editării directe necesită autentificare de administrator.');
        } else {
            await api('saveProposal', {
                proposal: {
                    id: proposalEditId || undefined,
                    targetQuestionId: targetEditId || null,
                    year, subject, semester, text, explanation, options, proposalNotes
                }
            });
            closeQuestionModal();
            await fetchData();
            showToast(proposalEditId ? 'Propunerea a fost actualizată.' : 'Propunerea a fost trimisă spre aprobare!', 'success');
        }
    } catch (err) {
        showToast(err.message || 'Eroare la salvare!', 'error');
    } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = origText;
    }
};

// =========================================================================
// 9. PROPUNERI & VOTURI
// =========================================================================
window.renderProposalsList = function () {
    const container = document.getElementById('proposals-list-container');
    if (!container) return;

    const search = (document.getElementById('proposals-search')?.value || '').toLowerCase().trim();
    const filtered = window.proposals.filter(p => {
        if (!search) return true;
        return p.text.toLowerCase().includes(search) ||
            (p.explanation && p.explanation.toLowerCase().includes(search)) ||
            (p.proposalNotes && p.proposalNotes.toLowerCase().includes(search));
    });

    if (!filtered.length) {
        container.innerHTML = `<div class="bg-slate-900 border border-slate-800 p-10 rounded-2xl text-center space-y-3">
            <i class="fa-solid fa-check-double text-4xl text-emerald-500/50"></i>
            <p class="text-slate-400">Nu există propuneri în așteptare.</p>
        </div>`;
        return;
    }

    const voted = JSON.parse(localStorage.getItem('quiz_voted_proposals') || '{}');

    container.innerHTML = filtered.map(p => {
        const isEdit = p.type === 'EDIT';
        const hasVoted = !!voted[p.id];
        const optsHtml = p.options.map((o, idx) => `
            <div class="flex items-start gap-2 text-xs sm:text-sm ${o.correct ? 'text-emerald-400 font-semibold' : 'text-slate-400'}">
                <span class="w-5 h-5 rounded ${o.correct ? 'bg-emerald-500/20 text-emerald-400' : 'bg-slate-800 text-slate-500'} flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">${String.fromCharCode(65 + idx)}</span>
                <span class="flex-1">${escapeHtml(o.text)}</span>
            </div>
        `).join('');

        return `
        <div class="bg-slate-900 border ${isEdit ? 'border-amber-500/40' : 'border-slate-800'} rounded-2xl p-4 sm:p-6 space-y-4 shadow-xl">
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
                <div class="flex items-center gap-2 flex-wrap">
                    <span class="px-2.5 py-0.5 rounded-md text-xs font-bold ${isEdit ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40' : 'bg-blue-500/20 text-blue-300 border border-blue-500/40'}">
                        ${isEdit ? 'MODIFICARE' : 'ÎNTREBARE NOUĂ'}
                    </span>
                    <span class="px-2 py-0.5 rounded-md text-xs font-bold bg-slate-800 text-slate-300">${escapeHtml(window.SUBJECT_LABELS[p.subject] || p.subject)} · An ${p.year || 1} · Sem ${p.semester}</span>
                </div>
                <div class="flex items-center gap-1.5 flex-wrap">
                    <button onclick="voteProposal('${escapeHtml(p.id)}', 'LIKE')" ${hasVoted ? 'disabled' : ''} class="px-2.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 border transition-colors ${voted[p.id] === 'LIKE' ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300' : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'} disabled:opacity-60">
                        <i class="fa-solid fa-thumbs-up"></i> ${p.likes || 0}
                    </button>
                    <button onclick="voteProposal('${escapeHtml(p.id)}', 'DISLIKE')" ${hasVoted ? 'disabled' : ''} class="px-2.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 border transition-colors ${voted[p.id] === 'DISLIKE' ? 'bg-red-500/20 border-red-500 text-red-300' : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'} disabled:opacity-60">
                        <i class="fa-solid fa-thumbs-down"></i> ${p.dislikes || 0}
                    </button>
                    <button onclick="openEditProposalModal('${escapeHtml(p.id)}')" class="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs" title="Editează propunerea">
                        <i class="fa-solid fa-pen"></i>
                    </button>
                    <button onclick="approveProposal('${escapeHtml(p.id)}')" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-xs flex items-center gap-1 transition-all">
                        <i class="fa-solid fa-check"></i> Aprobă
                    </button>
                    <button onclick="rejectProposal('${escapeHtml(p.id)}')" class="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/30 font-semibold text-xs flex items-center gap-1 transition-all">
                        <i class="fa-solid fa-xmark"></i> Respinge
                    </button>
                </div>
            </div>

            ${p.proposalNotes ? `
            <div class="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 text-xs text-amber-200 flex items-start gap-2">
                <i class="fa-solid fa-note-sticky text-amber-400 mt-0.5 shrink-0"></i>
                <div><strong>Notițe propunere:</strong> ${escapeHtml(p.proposalNotes)}</div>
            </div>` : ''}

            <p class="text-sm sm:text-base font-semibold text-white leading-relaxed">${escapeHtml(p.text)}</p>
            <div class="space-y-1.5 pl-1">${optsHtml}</div>
            ${p.explanation ? `<div class="bg-slate-950/70 border border-slate-800 rounded-xl p-3 text-xs text-slate-400 italic">${escapeHtml(p.explanation)}</div>` : ''}
        </div>
        `;
    }).join('');
};

window.voteProposal = async function (propId, voteType) {
    const voted = JSON.parse(localStorage.getItem('quiz_voted_proposals') || '{}');
    if (voted[propId]) return showToast('Ai votat deja această propunere!', 'info');
    try {
        const res = await api('voteProposal', { id: propId, vote: voteType });
        voted[propId] = voteType;
        localStorage.setItem('quiz_voted_proposals', JSON.stringify(voted));
        const p = window.proposals.find(x => x.id === propId);
        if (p) { p.likes = res.likes; p.dislikes = res.dislikes; }
        renderProposalsList();
        showToast('Vot înregistrat!', 'success');
    } catch (err) {
        showToast(err.message || 'Eroare la vot.', 'error');
    }
};

window.approveProposal = async function (propId) {
    if (!confirm('Aprobi această propunere și o introduci în baza principală?')) return;
    await runAdminAction(async () => {
        await api('approveProposal', { id: propId });
        await fetchData();
        showToast('Propunerea a fost aprobată și adăugată în bază!', 'success');
    }, 'Aprobarea propunerilor necesită autentificare de administrator.');
};

window.rejectProposal = async function (propId) {
    if (!confirm('Respingi și ștergi această propunere?')) return;
    await runAdminAction(async () => {
        await api('rejectProposal', { id: propId });
        await fetchData();
        showToast('Propunerea a fost respinsă.', 'info');
    }, 'Respingerea propunerilor necesită autentificare de administrator.');
};

// =========================================================================
// 10. EXPORT & IMPORT JSON
// =========================================================================
function downloadJsonFile(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

window.exportJSON = function () {
    const stamp = new Date().toISOString().slice(0, 10);
    downloadJsonFile(window.questions, `quiz-drept-intrebari-${stamp}.json`);
    showToast(`Exportate ${window.questions.length} întrebări.`, 'success');
};

window.exportFullBackup = function () {
    const stamp = new Date().toISOString().slice(0, 10);
    downloadJsonFile({
        exportedAt: new Date().toISOString(),
        subjects: window.SUBJECT_CATALOG,
        questions: window.questions,
        proposals: window.proposals,
    }, `quiz-drept-backup-${stamp}.json`);
    showToast('Backup complet descărcat.', 'success');
};

window.triggerImportJSON = async function () {
    if (!await requireAdminAuth('Importul de fișiere JSON necesită autentificare de administrator.')) return;
    const input = document.getElementById('import-json-input');
    input.value = '';
    input.click();
};

window.importJSON = function (event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
        let parsed;
        try { parsed = JSON.parse(e.target.result); } catch {
            return showToast('Fișierul selectat nu este un JSON valid!', 'error');
        }
        const payload = Array.isArray(parsed)
            ? { questions: parsed }
            : { questions: parsed?.questions, proposals: parsed?.proposals, subjects: parsed?.subjects };
        if (!Array.isArray(payload.questions)) {
            return showToast('JSON-ul nu conține o listă de întrebări.', 'error');
        }
        await runAdminAction(async () => {
            showToast('Se importă în baza de date...', 'info');
            const res = await api('importData', payload);
            await fetchData();
            const parts = [`${res.added} adăugate`, `${res.updated} actualizate`];
            if (res.skipped) parts.push(`${res.skipped} ignorate`);
            if (res.proposals) parts.push(`${res.proposals} propuneri`);
            showToast(`Import finalizat: ${parts.join(', ')}.`, 'success');
        }, 'Importul necesită autentificare de administrator.');
    };
    reader.readAsText(file);
};

// =========================================================================
// 11. PROGRES PE ÎNTREBĂRI, MARCAJE, VOTURI & STATISTICI (SRS LEITNER)
// =========================================================================
const PROGRESS_KEY = 'quiz_progress_v1';
const STATS_KEY = 'quiz_stats_v1';
const BOOKMARKS_KEY = 'quiz_bookmarks_v1';
const DONT_KNOW_KEY = 'quiz_dont_know_v1';
const QVOTES_KEY = 'quiz_qvotes';
const SRS_INTERVALS_DAYS = [0, 1, 3, 7, 14, 30];

function readLocalProgress() {
    try {
        const p = JSON.parse(localStorage.getItem(PROGRESS_KEY));
        if (p && p.counts) return { v: 1, counts: p.counts, passes: p.passes || {}, inflight: Array.isArray(p.inflight) ? p.inflight : [] };
    } catch { }
    return { v: 1, counts: {}, passes: {}, inflight: [] };
}

function loadProgress() {
    if (window.currentUser) return window.userState.progress;
    return readLocalProgress();
}

function saveProgress(p) {
    if (window.currentUser) {
        window.userState.progress = p;
        scheduleUserSync();
        return;
    }
    try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(p)); } catch { }
}

function readLocalStats() {
    try {
        const s = JSON.parse(localStorage.getItem(STATS_KEY));
        if (s && s.sessions && s.questions && s.subjects) return s;
    } catch { }
    return { v: 1, sessions: [], questions: {}, subjects: {} };
}

function loadStats() {
    if (window.currentUser) return window.userState.stats;
    return readLocalStats();
}

function saveStats(s) {
    if (window.currentUser) {
        window.userState.stats = s;
        scheduleUserSync();
        return;
    }
    try { localStorage.setItem(STATS_KEY, JSON.stringify(s)); } catch { }
}

function readLocalBookmarks() {
    try {
        const arr = JSON.parse(localStorage.getItem(BOOKMARKS_KEY));
        if (Array.isArray(arr)) return new Set(arr);
    } catch { }
    return new Set();
}

function loadBookmarks() {
    if (window.currentUser) return new Set(window.userState.bookmarks || []);
    return readLocalBookmarks();
}

function saveBookmarks(set) {
    const arr = [...set].slice(0, 5000);
    if (window.currentUser) {
        window.userState.bookmarks = arr;
        scheduleUserSync();
        return;
    }
    try { localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(arr)); } catch { }
}

function readLocalDontKnow() {
    try {
        const arr = JSON.parse(localStorage.getItem(DONT_KNOW_KEY));
        if (Array.isArray(arr)) return new Set(arr);
    } catch { }
    return new Set();
}

function loadDontKnow() {
    if (window.currentUser) return new Set(window.userState.dontKnow || []);
    return readLocalDontKnow();
}

function saveDontKnow(set) {
    const arr = [...set].slice(0, 5000);
    if (window.currentUser) {
        window.userState.dontKnow = arr;
        scheduleUserSync();
        return;
    }
    try { localStorage.setItem(DONT_KNOW_KEY, JSON.stringify(arr)); } catch { }
}

function addDontKnow(qId) {
    if (!qId) return;
    const dks = loadDontKnow();
    if (!dks.has(qId)) {
        dks.add(qId);
        saveDontKnow(dks);
        renderQuickStudyBar();
    }
}

window.toggleDontKnow = function (qId) {
    const dks = loadDontKnow();
    const nowDk = !dks.has(qId);
    if (nowDk) dks.add(qId); else dks.delete(qId);
    saveDontKnow(dks);

    document.querySelectorAll(`[data-qdk="${CSS.escape(qId)}"]`).forEach(btn => {
        btn.className = `${nowDk ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300' : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-cyan-300'} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1`;
        btn.innerHTML = `<i class="${nowDk ? 'fa-solid' : 'fa-regular'} fa-circle-question"></i>`;
    });
    renderQuickStudyBar();
    showToast(nowDk ? 'Adăugată în lista „De revizuit (Nu știu)”.' : 'Eliminată din lista „Nu știu”.', 'info');
    if (document.getElementById('bank-maint-filter')?.value === 'DONT_KNOW' && !document.getElementById('tab-questions-bank').classList.contains('hidden')) {
        renderQuestionsBank();
    }
};

function subjectProgressInfo(code, year, sem, prog) {
    const qs = getCfgAvailableQuestions(year, sem, new Set([code]));
    if (!qs.length) return { done: 0, total: 0, passes: prog.passes[code] || 0 };
    const counts = qs.map(q => prog.counts[q.id] || 0);
    const floor = Math.min(...counts);
    return { done: counts.filter(c => c > floor).length, total: qs.length, passes: prog.passes[code] || floor };
}

function countUnseenIn(pool, prog) {
    if (!pool.length) return 0;
    const floor = Math.min(...pool.map(q => prog.counts[q.id] || 0));
    return pool.filter(q => (prog.counts[q.id] || 0) === floor).length;
}

function isEdgeCaseQuestion(q) {
    const opts = Array.isArray(q?.options) ? q.options : [];
    if (!opts.length) return false;
    const cc = opts.filter(o => o.correct).length;
    return cc === 0 || cc === opts.length;
}

function takeLeastSeen(subPool, maxCount, prog, inflight, shuffle) {
    if (!subPool.length || maxCount <= 0) return [];
    const byCount = new Map();
    subPool.forEach(q => {
        const c = (prog.counts[q.id] || 0) + (inflight.has(q.id) ? 0.5 : 0);
        if (!byCount.has(c)) byCount.set(c, []);
        byCount.get(c).push(q);
    });
    const out = [];
    for (const c of [...byCount.keys()].sort((a, b) => a - b)) {
        const group = byCount.get(c);
        if (shuffle) shuffleArray(group);
        for (const q of group) {
            out.push(q);
            if (out.length >= maxCount) return out;
        }
    }
    return out;
}

function spreadEdgeCases(normals, edges) {
    if (!edges.length) return normals;
    if (!normals.length) return edges;
    const result = [...normals];
    const step = result.length / edges.length;
    const insertPositions = [];
    for (let i = 0; i < edges.length; i++) {
        const start = Math.floor(i * step);
        const end = Math.max(start + 1, Math.floor((i + 1) * step));
        const minPos = i === 0 && end > 1 ? 1 : start;
        const pos = minPos + Math.floor(Math.random() * Math.max(1, end - minPos + 1));
        insertPositions.push(Math.min(result.length, pos));
    }
    insertPositions.sort((a, b) => b - a);
    insertPositions.forEach((pos, idx) => {
        result.splice(pos, 0, edges[idx]);
    });
    return result;
}

function drawLeastSeen(pool, limit, shuffle) {
    const prog = loadProgress();
    const inflight = new Set(prog.inflight || []);

    const edgePool = pool.filter(isEdgeCaseQuestion);
    const normalPool = pool.filter(q => !isEdgeCaseQuestion(q));

    if (!shuffle || !edgePool.length || !normalPool.length) {
        const picked = takeLeastSeen(pool, limit, prog, inflight, shuffle);
        if (shuffle) shuffleArray(picked);
        return picked;
    }

    let pickedEdges;
    let pickedNormals;
    if (limit >= pool.length) {
        pickedEdges = takeLeastSeen(edgePool, edgePool.length, prog, inflight, true);
        pickedNormals = takeLeastSeen(normalPool, normalPool.length, prog, inflight, true);
    } else {
        const targetPct = 0.02 + Math.random() * 0.06;
        const desiredEdges = Math.round(limit * targetPct);
        const maxEdges = Math.min(edgePool.length, Math.max(desiredEdges, limit >= 13 && desiredEdges === 0 ? 1 : 0));
        pickedEdges = takeLeastSeen(edgePool, maxEdges, prog, inflight, true);
        pickedNormals = takeLeastSeen(normalPool, limit - pickedEdges.length, prog, inflight, true);
        if (pickedNormals.length + pickedEdges.length < limit) {
            const used = new Set(pickedEdges.map(q => q.id));
            const restEdges = edgePool.filter(q => !used.has(q.id));
            pickedEdges = pickedEdges.concat(takeLeastSeen(restEdges, limit - pickedNormals.length - pickedEdges.length, prog, inflight, true));
        }
    }

    shuffleArray(pickedNormals);
    shuffleArray(pickedEdges);
    return spreadEdgeCases(pickedNormals, pickedEdges);
}

function markInflight(list) {
    const prog = loadProgress();
    const s = new Set(prog.inflight || []);
    list.forEach(q => s.add(q.id));
    prog.inflight = [...s];
    saveProgress(prog);
}

// Logică rafinată pentru „greșite” și SRS (Leitner):
// - dacă ultima dată ai greșit-o -> reintră imediat în „greșite”
// - dacă ai 2 răspunsuri corecte la rând -> iese din „greșite”
function isTroublesome(e) {
    if (!e || !e.w) return false;
    if (e.lastWrong === true) return true;
    if ((e.streak || 0) >= 2) return false;
    return e.w >= (e.s - e.w);
}

function isDueSRS(e, now = Date.now()) {
    if (!e || !e.s) return false;
    if (typeof e.due === 'number' && e.due > 0) return e.due <= now;
    if (isTroublesome(e)) return true;
    return (e.t || 0) + 3 * 86400000 <= now;
}

function recordAnswer(q, isCorrect, cfg) {
    const now = Date.now();
    const s = loadStats();
    const entry = s.questions[q.id] || { s: 0, w: 0, t: 0, box: 0, due: 0, streak: 0, lastWrong: false };
    entry.s = (entry.s || 0) + 1;
    entry.t = now;

    if (isCorrect) {
        entry.streak = (entry.streak || 0) + 1;
        entry.lastWrong = false;
        entry.box = Math.min(5, (entry.box || 0) + 1);
        entry.due = now + SRS_INTERVALS_DAYS[entry.box] * 86400000;
    } else {
        entry.w = (entry.w || 0) + 1;
        entry.streak = 0;
        entry.lastWrong = true;
        entry.box = 0;
        entry.due = now; // scadentă imediat pentru revizuire
    }
    s.questions[q.id] = entry;

    const sub = s.subjects[q.subject] || { s: 0, c: 0 };
    sub.s++;
    if (isCorrect) sub.c++;
    s.subjects[q.subject] = sub;
    saveStats(s);

    if (cfg && cfg.noCycle) return;
    const prog = loadProgress();
    const subjQs = window.questions.filter(x => x.subject === q.subject);
    const beforeFloor = subjQs.length ? Math.min(...subjQs.map(x => prog.counts[x.id] || 0)) : 0;
    prog.counts[q.id] = (prog.counts[q.id] || 0) + 1;
    prog.inflight = (prog.inflight || []).filter(id => id !== q.id);
    const afterFloor = subjQs.length ? Math.min(...subjQs.map(x => prog.counts[x.id] || 0)) : 0;
    if (subjQs.length && afterFloor > beforeFloor) prog.passes[q.subject] = afterFloor;
    saveProgress(prog);
}

function recordSession(qState) {
    const s = loadStats();
    const entry = {
        t: Date.now(),
        total: qState.questions.length,
        correct: qState.scoreCorrect,
        label: qState.cfg?.label || '',
        mode: qState.mode === 'exam' ? 'exam' : 'practice',
    };
    if (qState.mode === 'exam' && qState.examElapsedSec) entry.durationSec = qState.examElapsedSec;
    s.sessions.push(entry);
    if (s.sessions.length > 200) s.sessions = s.sessions.slice(-200);
    saveStats(s);
}

// ---------- Marcaje personale (Bookmark) ----------
function renderCurrentQuestionBookmark() {
    const q = quiz.questions[quiz.currentIndex];
    const btn = document.getElementById('btn-bookmark');
    if (!q || !btn) return;
    const isBm = loadBookmarks().has(q.id);
    btn.setAttribute('aria-pressed', String(isBm));
    btn.className = `px-2 py-1 rounded-lg transition-colors ${isBm ? 'text-sky-400' : 'text-slate-500 hover:text-sky-300'}`;
    btn.innerHTML = `<i class="${isBm ? 'fa-solid' : 'fa-regular'} fa-bookmark"></i>`;
}

window.toggleCurrentQuestionBookmark = function () {
    const q = quiz.questions[quiz.currentIndex];
    if (!q) return;
    toggleBookmark(q.id);
};

window.toggleBookmark = function (qId) {
    const bms = loadBookmarks();
    const nowBm = !bms.has(qId);
    if (nowBm) bms.add(qId); else bms.delete(qId);
    saveBookmarks(bms);

    renderCurrentQuestionBookmark();
    document.querySelectorAll(`[data-qbm="${CSS.escape(qId)}"]`).forEach(btn => {
        btn.className = `${nowBm ? 'bg-sky-500/20 border-sky-500/50 text-sky-300' : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-sky-300'} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1`;
        btn.innerHTML = `<i class="${nowBm ? 'fa-solid' : 'fa-regular'} fa-bookmark"></i>`;
    });
    renderQuickStudyBar();
    showToast(nowBm ? 'Întrebare marcată (salvată la capcane).' : 'Marcaj eliminat.', 'info');
    if (document.getElementById('bank-maint-filter')?.value === 'BOOKMARKED' && !document.getElementById('tab-questions-bank').classList.contains('hidden')) {
        renderQuestionsBank();
    }
};

// ---------- Voturi pe întrebări (Quiz + Bază Întrebări) ----------
const loadQVotes = () => { try { return JSON.parse(localStorage.getItem(QVOTES_KEY)) || {}; } catch { return {}; } };

function renderCurrentQuestionVotes() {
    const q = quiz.questions[quiz.currentIndex];
    const likeBtn = document.getElementById('btn-like');
    const dislikeBtn = document.getElementById('btn-dislike');
    if (!q || !likeBtn || !dislikeBtn) return;
    const my = loadQVotes()[q.id] || 'NONE';
    const setBtn = (btn, on, onCls, icon) => {
        btn.setAttribute('aria-pressed', String(on));
        btn.className = `px-2 py-1 rounded-lg transition-colors flex items-center gap-1 ${on ? onCls : 'text-slate-500 hover:text-slate-300'}`;
        btn.querySelector('i').className = `${on ? 'fa-solid' : 'fa-regular'} ${icon}`;
    };
    setBtn(likeBtn, my === 'LIKE', 'text-emerald-400', 'fa-thumbs-up');
    setBtn(dislikeBtn, my === 'DISLIKE', 'text-red-400', 'fa-thumbs-down');
    document.getElementById('like-count').textContent = q.likes || 0;
    document.getElementById('dislike-count').textContent = q.dislikes || 0;
}

window.voteCurrentQuestion = function (vote) {
    const q = quiz.questions[quiz.currentIndex];
    if (!q) return;
    voteQuestionById(q.id, vote);
};

window.voteQuestionById = async function (qId, vote) {
    const q = window.questions.find(x => x.id === qId);
    if (!q) return;
    const qv = loadQVotes();
    const prev = qv[qId] || 'NONE';
    const next = prev === vote ? 'NONE' : vote;
    try {
        const res = await api('voteQuestion', { id: qId, vote: next, prev });
        if (next === 'NONE') delete qv[qId]; else qv[qId] = next;
        try { localStorage.setItem(QVOTES_KEY, JSON.stringify(qv)); } catch { }
        q.likes = res.likes;
        q.dislikes = res.dislikes;
        const activeQ = quiz.questions.find(x => x.id === qId);
        if (activeQ) { activeQ.likes = res.likes; activeQ.dislikes = res.dislikes; }
        renderCurrentQuestionVotes();

        // Actualizează cardul din Baza Întrebări pe loc
        const likeBtn = document.querySelector(`[data-qvote-like="${CSS.escape(qId)}"]`);
        const dislikeBtn = document.querySelector(`[data-qvote-dislike="${CSS.escape(qId)}"]`);
        if (likeBtn) {
            likeBtn.className = `${next === 'LIKE' ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300' : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-emerald-300'} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1`;
            likeBtn.innerHTML = `<i class="${next === 'LIKE' ? 'fa-solid' : 'fa-regular'} fa-thumbs-up"></i> <span>${res.likes}</span>`;
        }
        if (dislikeBtn) {
            dislikeBtn.className = `${next === 'DISLIKE' ? 'bg-red-500/20 border-red-500/50 text-red-300' : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300 hover:text-red-300'} text-xs font-semibold px-2.5 py-1.5 rounded-lg border transition-colors flex items-center gap-1`;
            dislikeBtn.innerHTML = `<i class="${next === 'DISLIKE' ? 'fa-solid' : 'fa-regular'} fa-thumbs-down"></i> <span>${res.dislikes}</span>`;
        }
    } catch (err) {
        showToast(err.message || 'Nu am putut înregistra votul.', 'error');
    }
};

// ---------- Statistici & Reset cu Pop-up + Backup 24h ----------
function formatRemainingMs(ms) {
    const mins = Math.max(1, Math.floor(ms / 60000));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 ? `${h}h ${m}m` : `${m} min`;
}

function renderStats() {
    const box = document.getElementById('stats-content');
    if (!box) return;
    const s = loadStats();
    const prog = loadProgress();
    const bms = loadBookmarks();
    const dks = loadDontKnow();
    const now = Date.now();
    const byId = new Map(window.questions.map(q => [q.id, q]));

    // Banner backup 24h (dacă există pe server și nu a expirat)
    const banner = document.getElementById('stats-backup-banner');
    const bannerTxt = document.getElementById('stats-backup-text');
    if (banner && window.currentUser?.backupExpiresAt && window.currentUser.backupExpiresAt > now) {
        const rem = formatRemainingMs(window.currentUser.backupExpiresAt - now);
        bannerTxt.textContent = `Ai un backup al statisticilor șterse, disponibil încă ${rem}. Dacă nu îl restaurezi în 24h, se șterge definitiv.`;
        banner.classList.remove('hidden');
    } else if (banner) {
        banner.classList.add('hidden');
    }
    renderStatsBenchmarks();

    const totalAns = Object.values(s.subjects).reduce((a, b) => a + b.s, 0);
    const totalCor = Object.values(s.subjects).reduce((a, b) => a + b.c, 0);
    const overallPct = totalAns ? Math.round((totalCor / totalAns) * 100) : 0;

    const wrongList = Object.entries(s.questions)
        .filter(([id, e]) => byId.has(id) && isTroublesome(e))
        .sort((a, b) => b[1].w - a[1].w || b[1].t - a[1].t);

    const dueList = Object.entries(s.questions)
        .filter(([id, e]) => byId.has(id) && isDueSRS(e, now));

    const bmCount = [...bms].filter(id => byId.has(id)).length;
    const dkCount = [...dks].filter(id => byId.has(id)).length;

    if (!totalAns && !s.sessions.length && !bmCount && !dkCount) {
        box.innerHTML = `<div class="bg-slate-950 border border-slate-800 rounded-2xl p-10 text-center space-y-3">
            <i class="fa-solid fa-chart-column text-4xl text-slate-700"></i>
            <p class="text-slate-400 text-sm">Încă nu ai răspuns la întrebări. Rezolvă câteva grile și revino aici.</p>
        </div>`;
        return;
    }

    const subjRows = window.SUBJECT_CATALOG
        .map(c => {
            const st = s.subjects[c.code] || { s: 0, c: 0 };
            const totalQ = window.questions.filter(q => q.subject === c.code).length;
            const p = subjectProgressInfo(c.code, 'ALL', 'ALL', prog);
            const wCount = wrongList.filter(([id]) => byId.get(id)?.subject === c.code).length;
            const dCount = dueList.filter(([id]) => byId.get(id)?.subject === c.code).length;
            return { ...c, st, totalQ, p, wCount, dCount };
        })
        .filter(r => r.st.s > 0 || r.p.done > 0 || r.p.passes > 0);

    // Distribuție SRS pe cutii (0..5)
    const boxCounts = [0, 0, 0, 0, 0, 0];
    Object.entries(s.questions).forEach(([id, e]) => {
        if (!byId.has(id)) return;
        const b = Math.min(5, Math.max(0, Number(e.box) || 0));
        boxCounts[b]++;
    });

    box.innerHTML = `
        <div class="grid grid-cols-2 sm:grid-cols-6 gap-3">
            <div class="bg-slate-950 border border-slate-800 rounded-2xl p-4 text-center">
                <div class="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">Sesiuni</div>
                <div class="text-2xl font-black text-white mt-1">${s.sessions.length}</div>
            </div>
            <div class="bg-slate-950 border border-slate-800 rounded-2xl p-4 text-center">
                <div class="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">Răspunsuri</div>
                <div class="text-2xl font-black text-amber-400 mt-1">${totalAns}</div>
            </div>
            <div class="bg-slate-950 border border-slate-800 rounded-2xl p-4 text-center">
                <div class="text-[11px] uppercase tracking-wider text-slate-500 font-semibold">Acuratețe</div>
                <div class="text-2xl font-black text-emerald-400 mt-1">${overallPct}%</div>
            </div>
            <div class="bg-slate-950 border border-amber-500/30 rounded-2xl p-4 text-center">
                <div class="text-[11px] uppercase tracking-wider text-amber-400 font-semibold">Scadente SRS</div>
                <div class="text-2xl font-black text-amber-300 mt-1">${dueList.length}</div>
            </div>
            <div class="bg-slate-950 border border-slate-800 rounded-2xl p-4 text-center">
                <div class="text-[11px] uppercase tracking-wider text-cyan-400 font-semibold">Nu știu</div>
                <div class="text-2xl font-black text-cyan-300 mt-1">${dkCount}</div>
            </div>
            <div class="bg-slate-950 border border-slate-800 rounded-2xl p-4 text-center">
                <div class="text-[11px] uppercase tracking-wider text-sky-400 font-semibold">Marcate</div>
                <div class="text-2xl font-black text-sky-300 mt-1">${bmCount}</div>
            </div>
        </div>

        <div class="flex flex-wrap gap-2.5">
            ${dueList.length ? `<button onclick="practiceSRSDue()" class="px-4 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl text-xs sm:text-sm transition-all flex items-center gap-2"><i class="fa-solid fa-brain"></i> Revizuiește scadentele SRS (${dueList.length})</button>` : ''}
            ${wrongList.length ? `<button onclick="practiceWrong()" class="px-4 py-2.5 bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 font-bold rounded-xl text-xs sm:text-sm transition-all flex items-center gap-2"><i class="fa-solid fa-bullseye"></i> Exersează greșitele (${wrongList.length})</button>` : ''}
            ${dkCount ? `<button onclick="practiceDontKnow()" class="px-4 py-2.5 bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/30 font-bold rounded-xl text-xs sm:text-sm transition-all flex items-center gap-2"><i class="fa-regular fa-circle-question"></i> Exersează „Nu știu” (${dkCount})</button>` : ''}
            ${bmCount ? `<button onclick="practiceBookmarked()" class="px-4 py-2.5 bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 font-bold rounded-xl text-xs sm:text-sm transition-all flex items-center gap-2"><i class="fa-solid fa-bookmark"></i> Exersează marcatele (${bmCount})</button>` : ''}
        </div>

        <div class="bg-slate-950 border border-slate-800 rounded-2xl p-4 space-y-2.5">
            <div class="text-xs font-bold text-slate-300 flex items-center gap-2">
                <i class="fa-solid fa-layer-group text-amber-400"></i> Nivel de consolidare (Repetiție Spațiată — Leitner)
            </div>
            <div class="grid grid-cols-3 sm:grid-cols-6 gap-2 text-center text-[11px]">
                ${['Azi (0)', '1 zi', '3 zile', '7 zile', '14 zile', '30 zile'].map((lbl, i) => `
                    <div class="bg-slate-900 border border-slate-800 rounded-xl p-2">
                        <div class="text-slate-500">${lbl}</div>
                        <div class="font-bold text-sm mt-0.5 ${i === 0 ? 'text-red-400' : i >= 4 ? 'text-emerald-400' : 'text-amber-300'}">${boxCounts[i]}</div>
                    </div>
                `).join('')}
            </div>
        </div>

        ${subjRows.length ? `<div class="space-y-2.5">
            <h3 class="text-xs font-bold uppercase tracking-wider text-slate-400">Pe materii</h3>
            ${subjRows.map(r => {
                const pct = r.st.s ? Math.round((r.st.c / r.st.s) * 100) : 0;
                const passTxt = r.totalQ ? `${r.p.done}/${r.totalQ} în trecerea curentă` + (r.p.passes ? ` · ${r.p.passes} ${r.p.passes === 1 ? 'trecere completă' : 'treceri complete'}` : '') : '';
                return `<div class="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="font-semibold text-sm text-white">${escapeHtml(r.label)}</div>
                        <div class="flex items-center gap-2 text-xs flex-wrap">
                            <span class="text-slate-400">${r.st.c}/${r.st.s} (${pct}%)</span>
                            ${r.dCount ? `<button onclick="practiceSRSDue('${escapeHtml(r.code)}')" class="px-2.5 py-1 bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 rounded-lg border border-amber-500/30 font-semibold">SRS (${r.dCount})</button>` : ''}
                            ${r.wCount ? `<button onclick="practiceWrong('${escapeHtml(r.code)}')" class="px-2.5 py-1 bg-red-500/15 hover:bg-red-500/25 text-red-300 rounded-lg border border-red-500/30 font-semibold">Greșite (${r.wCount})</button>` : ''}
                        </div>
                    </div>
                    <div class="w-full h-2 bg-slate-900 rounded-full overflow-hidden"><div class="h-full bg-gradient-to-r from-amber-500 to-emerald-400" style="width:${pct}%"></div></div>
                    ${passTxt ? `<div class="text-[11px] text-slate-500">${passTxt}</div>` : ''}
                </div>`;
            }).join('')}
        </div>` : ''}

        ${wrongList.length ? `<div class="space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="text-xs font-bold uppercase tracking-wider text-slate-400">Întrebări care necesită revizuire (${wrongList.length})</h3>
                <button onclick="practiceWrong()" class="px-3.5 py-1.5 bg-red-500/15 hover:bg-red-500/25 text-red-300 rounded-xl text-xs font-bold border border-red-500/30 transition-all"><i class="fa-solid fa-bullseye mr-1"></i> Exersează-le</button>
            </div>
            <div class="space-y-2 max-h-80 overflow-y-auto pr-1">
                ${wrongList.slice(0, 30).map(([id, e]) => {
                    const q = byId.get(id);
                    return `<div class="bg-slate-950 border border-slate-800 rounded-xl p-3 flex items-start justify-between gap-3 text-xs">
                        <div class="min-w-0">
                            <span class="text-amber-400 font-semibold">${escapeHtml(window.SUBJECT_LABELS[q.subject] || q.subject)}</span>
                            <p class="text-slate-200 mt-0.5 line-clamp-2">${escapeHtml(q.text)}</p>
                        </div>
                        <span class="px-2 py-0.5 bg-red-500/15 text-red-300 rounded-full font-semibold shrink-0">${e.w}/${e.s} greșit</span>
                    </div>`;
                }).join('')}
            </div>
        </div>` : ''}

        ${s.sessions.length ? `<div class="space-y-2.5">
            <h3 class="text-xs font-bold uppercase tracking-wider text-slate-400">Ultimele sesiuni</h3>
            <div class="space-y-1.5">
                ${s.sessions.slice(-10).reverse().map(x => {
                    const pct = x.total ? Math.round((x.correct / x.total) * 100) : 0;
                    const dt = new Date(x.t).toLocaleString('ro-RO', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
                    const modeBadge = x.mode === 'exam'
                        ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold">EXAMEN</span>'
                        : '<span class="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 text-[10px] font-semibold">Exersare</span>';
                    return `<div class="bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                        <div class="min-w-0 flex items-center gap-2 truncate">
                            <span class="text-slate-500 shrink-0">${dt}</span>
                            ${modeBadge}
                            <span class="text-slate-200 truncate">${escapeHtml(x.label || 'Sesiune')}</span>
                        </div>
                        <span class="font-bold shrink-0 ${pct >= 70 ? 'text-emerald-400' : pct >= 50 ? 'text-amber-400' : 'text-red-400'}">${x.correct}/${x.total} (${pct}%)</span>
                    </div>`;
                }).join('')}
            </div>
        </div>` : ''}
    `;
}

// Pop-up Resetare Statistici cu 2 bife (confirmare obligatorie + backup 24h bifat implicit)
window.openResetStatsModal = function () {
    const confirmCheck = document.getElementById('reset-confirm-check');
    const backupCheck = document.getElementById('reset-backup-check');
    const backupWrap = document.getElementById('reset-backup-wrap');
    const guestNote = document.getElementById('reset-guest-note');

    confirmCheck.checked = false;
    backupCheck.checked = true;
    const loggedIn = !!window.currentUser;
    backupWrap.classList.toggle('hidden', !loggedIn);
    guestNote.classList.toggle('hidden', loggedIn);
    updateResetConfirmButton();
    document.getElementById('reset-stats-modal').classList.remove('hidden');
};

window.closeResetStatsModal = function () {
    document.getElementById('reset-stats-modal').classList.add('hidden');
};

window.updateResetConfirmButton = function () {
    const ok = !!document.getElementById('reset-confirm-check')?.checked;
    const btn = document.getElementById('btn-confirm-reset-stats');
    if (btn) btn.disabled = !ok;
};

window.confirmResetStats = async function () {
    if (!document.getElementById('reset-confirm-check')?.checked) return;
    const keepBackup = !!document.getElementById('reset-backup-check')?.checked;

    if (window.currentUser) {
        try {
            clearTimeout(userSyncTimer);
            userSyncDirty = false;
            const res = await api('userResetStats', { keepBackup });
            applyServerUser(res.user);
            closeResetStatsModal();
            renderStats();
            renderCfgSubjects();
            showToast(keepBackup
                ? 'Statisticile au fost resetate. Backup-ul pe server este disponibil 24 de ore.'
                : 'Statisticile au fost șterse definitiv.', 'info');
        } catch (err) {
            showToast(err.message || 'Eroare la resetarea statisticilor.', 'error');
        }
    } else {
        try {
            localStorage.removeItem(STATS_KEY);
            localStorage.removeItem(PROGRESS_KEY);
        } catch { }
        closeResetStatsModal();
        renderStats();
        renderCfgSubjects();
        renderQuickStudyBar();
        showToast('Statisticile locale au fost șterse.', 'info');
    }
};

window.restoreMyStats = async function () {
    if (!window.currentUser) return;
    try {
        const res = await api('userRestoreStats');
        applyServerUser(res.user);
        renderStats();
        renderCfgSubjects();
        showToast('Statisticile au fost restaurate cu succes!', 'success');
    } catch (err) {
        showToast(err.message || 'Nu am putut restaura backup-ul.', 'error');
    }
};

// =========================================================================
// 12. PANOU ADMIN — ANALITICĂ MACRO & GESTIUNE UTILIZATORI
// =========================================================================
function formatRelativeTime(ts) {
    if (!ts) return 'Niciodată';
    const diff = Date.now() - ts;
    if (diff < 60000) return 'acum câteva secunde';
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `acum ${mins} min`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `acum ${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 14) return `acum ${days} ${days === 1 ? 'zi' : 'zile'}`;
    return new Date(ts).toLocaleDateString('ro-RO');
}

window.loadAdminAnalytics = async function () {
    if (!window.isAdmin) return;
    const container = document.getElementById('admin-analytics-content');
    if (container) {
        container.innerHTML = `<div class="bg-slate-900 border border-slate-800 rounded-2xl p-10 text-center text-slate-400 text-sm"><i class="fa-solid fa-spinner fa-spin mr-2 text-emerald-400"></i> Se calculează statisticile platformei...</div>`;
    }
    await runAdminAction(async () => {
        const data = await api('adminAnalytics');
        window.adminAnalyticsData = data;
        renderAdminAnalytics();
        if (typeof loadAdminCommunityTraps === 'function') loadAdminCommunityTraps();
    }, 'Accesul la Panoul Admin necesită autentificare.');
};

function renderAdminAnalytics() {
    const container = document.getElementById('admin-analytics-content');
    const data = window.adminAnalyticsData;
    if (!container || !data) return;

    const ov = data.overview;
    const expPct = ov.totalQuestions ? Math.round((ov.questionsWithExplanation / ov.totalQuestions) * 100) : 0;
    const maxDayAnswers = Math.max(1, ...data.dailyActivity.map(d => d.answers));

    container.innerHTML = `
        <!-- KPI Cards -->
        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 space-y-1">
                <div class="text-xs text-slate-400 font-semibold uppercase tracking-wider">Utilizatori Cont</div>
                <div class="text-2xl sm:text-3xl font-black text-white">${ov.totalUsers}</div>
                <div class="text-xs text-emerald-400">${ov.active7d} activi (7z) · ${ov.active30d} (30z)</div>
            </div>
            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 space-y-1">
                <div class="text-xs text-slate-400 font-semibold uppercase tracking-wider">Total Răspunsuri</div>
                <div class="text-2xl sm:text-3xl font-black text-amber-400">${ov.totalAnswers.toLocaleString('ro-RO')}</div>
                <div class="text-xs text-slate-400">Acuratețe globală: <strong class="text-emerald-400">${ov.accuracy !== null ? ov.accuracy + '%' : '—'}</strong></div>
            </div>
            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 space-y-1">
                <div class="text-xs text-slate-400 font-semibold uppercase tracking-wider">Sesiuni Finalizate</div>
                <div class="text-2xl sm:text-3xl font-black text-sky-400">${ov.totalSessions}</div>
                <div class="text-xs text-slate-400">${ov.practiceSessions} exersare · ${ov.examSessions} examen (medie ${ov.avgSessionLength} gr.)</div>
            </div>
            <div class="bg-slate-900 border border-slate-800 rounded-2xl p-4 sm:p-5 space-y-1">
                <div class="text-xs text-slate-400 font-semibold uppercase tracking-wider">Sănătate Bancă</div>
                <div class="text-2xl sm:text-3xl font-black text-white">${ov.totalQuestions} <span class="text-sm font-medium text-slate-400">grile</span></div>
                <div class="text-xs text-slate-400">${expPct}% cu explicație · ${ov.questionsWithDislikes} cu dislike · ${ov.pendingProposals} prop.</div>
            </div>
        </div>

        <!-- 14-day Activity Chart -->
        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="text-sm font-bold text-white flex items-center gap-2"><i class="fa-solid fa-chart-line text-amber-400"></i> Activitate în ultimele 14 zile (întrebări rezolvate / sesiuni)</h3>
                <span class="text-[11px] text-slate-400">Îți arată vârfurile de trafic (ex. înainte de examene)</span>
            </div>
            <div class="grid grid-cols-14 gap-1.5 items-end h-32 pt-4" style="grid-template-columns: repeat(14, minmax(0, 1fr));">
                ${data.dailyActivity.map(d => {
                    const h = d.answers ? Math.max(8, Math.round((d.answers / maxDayAnswers) * 100)) : 3;
                    return `<div class="flex flex-col items-center gap-1 h-full justify-end group" title="${d.label}: ${d.answers} răspunsuri în ${d.sessions} sesiuni">
                        <div class="text-[9px] text-slate-400 opacity-0 group-hover:opacity-100 transition-opacity">${d.answers || ''}</div>
                        <div class="w-full rounded-t-md transition-all ${d.answers ? 'bg-gradient-to-t from-amber-600 to-amber-400' : 'bg-slate-800'}" style="height:${h}%"></div>
                        <div class="text-[9px] text-slate-500 truncate w-full text-center">${d.label.slice(0, 5)}</div>
                    </div>`;
                }).join('')}
            </div>
        </div>

        <!-- Cerere & Performanță pe Materii -->
        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
            <div>
                <h3 class="text-sm font-bold text-white flex items-center gap-2"><i class="fa-solid fa-scale-unbalanced text-emerald-400"></i> Cerere &amp; Performanță pe Materii (unde merită să investești)</h3>
                <p class="text-xs text-slate-400 mt-0.5">Un raport mare „Răsp./Grilă” indică o materie intens exersată unde ar prinde bine întrebări noi.</p>
            </div>
            <div class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                    <thead>
                        <tr class="border-b border-slate-800 text-slate-400 uppercase text-[10px]">
                            <th class="py-2.5 pr-3">Materie</th>
                            <th class="py-2.5 px-2 text-right">Grile</th>
                            <th class="py-2.5 px-2 text-right">Explicații</th>
                            <th class="py-2.5 px-2 text-right">Dislike</th>
                            <th class="py-2.5 px-2 text-right">Răspunsuri</th>
                            <th class="py-2.5 px-2 text-right">Studenți</th>
                            <th class="py-2.5 px-2 text-right">Răsp./Grilă</th>
                            <th class="py-2.5 pl-2 text-right">Acuratețe</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-800/70">
                        ${data.bySubject.map(s => `
                            <tr class="hover:bg-slate-800/40">
                                <td class="py-2.5 pr-3 font-medium text-slate-200">${escapeHtml(s.label)} <span class="text-slate-500">(${escapeHtml(s.code)})</span></td>
                                <td class="py-2.5 px-2 text-right text-slate-300">${s.questionCount}</td>
                                <td class="py-2.5 px-2 text-right ${s.explanationPct < 40 && s.questionCount ? 'text-amber-400' : 'text-slate-400'}">${s.explanationPct}%</td>
                                <td class="py-2.5 px-2 text-right ${s.dislikes > 0 ? 'text-red-400 font-semibold' : 'text-slate-500'}">${s.dislikes}</td>
                                <td class="py-2.5 px-2 text-right font-bold text-white">${s.answers.toLocaleString('ro-RO')}</td>
                                <td class="py-2.5 px-2 text-right text-slate-300">${s.uniqueUsers}</td>
                                <td class="py-2.5 px-2 text-right ${s.answersPerQuestion >= 5 ? 'text-amber-300 font-bold' : 'text-slate-400'}">${s.answersPerQuestion}×</td>
                                <td class="py-2.5 pl-2 text-right font-bold ${s.accuracy === null ? 'text-slate-500' : s.accuracy >= 70 ? 'text-emerald-400' : s.accuracy >= 50 ? 'text-amber-400' : 'text-red-400'}">${s.accuracy !== null ? s.accuracy + '%' : '—'}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        </div>

        <!-- Distribuție pe Serii -->
        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
            <h3 class="text-sm font-bold text-white flex items-center gap-2"><i class="fa-solid fa-users-rectangle text-sky-400"></i> Adopție pe Serii</h3>
            ${data.bySeries.length ? `
            <div class="overflow-x-auto">
                <table class="w-full text-left text-xs">
                    <thead>
                        <tr class="border-b border-slate-800 text-slate-400 uppercase text-[10px]">
                            <th class="py-2 pr-3">Serie</th>
                            <th class="py-2 px-2 text-right">Utilizatori</th>
                            <th class="py-2 px-2 text-right">Activi (7z)</th>
                            <th class="py-2 px-2 text-right">Sesiuni</th>
                            <th class="py-2 px-2 text-right">Răspunsuri</th>
                            <th class="py-2 pl-2 text-right">Acuratețe medie</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-800/70">
                        ${data.bySeries.map(sr => `
                            <tr class="hover:bg-slate-800/40">
                                <td class="py-2.5 pr-3 font-semibold text-white">${escapeHtml(sr.series)}</td>
                                <td class="py-2.5 px-2 text-right text-slate-300">${sr.users}</td>
                                <td class="py-2.5 px-2 text-right text-emerald-400">${sr.active7d}</td>
                                <td class="py-2.5 px-2 text-right text-slate-300">${sr.sessions}</td>
                                <td class="py-2.5 px-2 text-right font-bold text-amber-300">${sr.answers.toLocaleString('ro-RO')}</td>
                                <td class="py-2.5 pl-2 text-right font-bold ${sr.accuracy === null ? 'text-slate-500' : 'text-emerald-400'}">${sr.accuracy !== null ? sr.accuracy + '%' : '—'}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>` : '<p class="text-xs text-slate-500">Încă nu există utilizatori înregistrați.</p>'}
        </div>

        <!-- Gestiune Utilizatori -->
        <div class="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                    <h3 class="text-sm font-bold text-white flex items-center gap-2"><i class="fa-solid fa-user-gear text-amber-400"></i> Gestiune Conturi Utilizatori (${data.users.length})</h3>
                    <p class="text-xs text-slate-400">Resetare PIN (inclusiv PIN aleatoriu), resetare statistici și restaurare backup 24h.</p>
                </div>
                <input type="text" id="admin-users-search" oninput="renderAdminUsersTable()" placeholder="Caută nume sau serie..." class="bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-xs text-white placeholder-slate-500 focus:ring-2 focus:ring-emerald-500 outline-none sm:w-64">
            </div>
            <div id="admin-users-table-wrap" class="overflow-x-auto"></div>
        </div>
    `;
    renderAdminUsersTable();
}

window.renderAdminUsersTable = function () {
    const wrap = document.getElementById('admin-users-table-wrap');
    const data = window.adminAnalyticsData;
    if (!wrap || !data) return;

    const q = (document.getElementById('admin-users-search')?.value || '').toLowerCase().trim();
    const users = data.users.filter(u => !q || u.username.toLowerCase().includes(q) || u.series.toLowerCase().includes(q));
    const now = Date.now();

    if (!users.length) {
        wrap.innerHTML = `<p class="text-xs text-slate-500 py-4 text-center">Nu s-au găsit utilizatori.</p>`;
        return;
    }

    wrap.innerHTML = `
        <table class="w-full text-left text-xs">
            <thead>
                <tr class="border-b border-slate-800 text-slate-400 uppercase text-[10px]">
                    <th class="py-2 pr-3">Utilizator</th>
                    <th class="py-2 px-2">Serie</th>
                    <th class="py-2 px-2">Ultima activitate</th>
                    <th class="py-2 px-2 text-right">Răspunsuri</th>
                    <th class="py-2 px-2 text-right">Sesiuni</th>
                    <th class="py-2 px-2 text-right">Acuratețe</th>
                    <th class="py-2 pl-2 text-right">Acțiuni suport</th>
                </tr>
            </thead>
            <tbody class="divide-y divide-slate-800/70">
                ${users.map(u => {
                    const hasBackup = u.backupExpiresAt && u.backupExpiresAt > now;
                    const rem = hasBackup ? formatRemainingMs(u.backupExpiresAt - now) : '';
                    return `<tr class="hover:bg-slate-800/40">
                        <td class="py-2.5 pr-3 font-semibold text-white">${escapeHtml(u.username)}</td>
                        <td class="py-2.5 px-2 text-slate-300">${escapeHtml(u.series)}</td>
                        <td class="py-2.5 px-2 text-slate-400">${escapeHtml(formatRelativeTime(u.lastActiveAt))}</td>
                        <td class="py-2.5 px-2 text-right font-semibold text-slate-200">${u.totalAnswers}</td>
                        <td class="py-2.5 px-2 text-right text-slate-300">${u.sessionsCount}</td>
                        <td class="py-2.5 px-2 text-right font-bold ${u.accuracy === null ? 'text-slate-500' : 'text-emerald-400'}">${u.accuracy !== null ? u.accuracy + '%' : '—'}</td>
                        <td class="py-2.5 pl-2 text-right">
                            <div class="flex items-center justify-end gap-1.5 flex-wrap">
                                <button type="button" onclick="openAdminResetPinModal('${escapeHtml(u.id)}')" class="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 rounded-lg font-semibold transition-all" title="Resetează PIN">
                                    <i class="fa-solid fa-key mr-1"></i>PIN
                                </button>
                                <button type="button" onclick="openAdminResetUserStatsModal('${escapeHtml(u.id)}')" class="px-2.5 py-1 bg-slate-800 hover:bg-red-500/20 text-slate-300 hover:text-red-300 border border-slate-700 rounded-lg font-semibold transition-all" title="Resetează statisticile utilizatorului">
                                    <i class="fa-solid fa-eraser mr-1"></i>Reset
                                </button>
                                ${hasBackup ? `<button type="button" onclick="adminRestoreUserStats('${escapeHtml(u.id)}')" class="px-2.5 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 rounded-lg font-semibold transition-all" title="Restaurează backup-ul șters (expiră în ${escapeHtml(rem)})">
                                    <i class="fa-solid fa-rotate-left mr-1"></i>Backup (${escapeHtml(rem)})
                                </button>` : ''}
                                <button type="button" onclick="adminDeleteUser('${escapeHtml(u.id)}')" class="p-1.5 bg-slate-800 hover:bg-red-500/20 text-slate-400 hover:text-red-400 border border-slate-700 rounded-lg transition-all" title="Șterge contul">
                                    <i class="fa-solid fa-trash-can"></i>
                                </button>
                            </div>
                        </td>
                    </tr>`;
                }).join('')}
            </tbody>
        </table>
    `;
};

// Admin Reset User PIN Modal
window.openAdminResetPinModal = function (userId) {
    const u = window.adminAnalyticsData?.users?.find(x => x.id === userId);
    if (!u) return;
    document.getElementById('arp-user-id').value = u.id;
    document.getElementById('arp-user-label').textContent = `Utilizator: ${u.username} (${u.series}). După salvare, sesiunile vechi ale acestui utilizator sunt deconectate automat.`;
    document.getElementById('arp-pin-input').value = '';
    document.getElementById('arp-result-box').classList.add('hidden');
    document.getElementById('admin-reset-pin-modal').classList.remove('hidden');
    setTimeout(() => document.getElementById('arp-pin-input').focus(), 40);
};

window.closeAdminResetPinModal = function () {
    document.getElementById('admin-reset-pin-modal').classList.add('hidden');
};

window.generateRandomAdminPin = function () {
    const pin = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    document.getElementById('arp-pin-input').value = pin;
};

window.submitAdminResetPin = async function () {
    const userId = document.getElementById('arp-user-id').value;
    const pin = document.getElementById('arp-pin-input').value.trim();
    if (!/^\d{4}$/.test(pin)) return showToast('PIN-ul trebuie să aibă exact 4 cifre (0-9).', 'error');
    await runAdminAction(async () => {
        await api('adminResetUserPin', { userId, pin });
        document.getElementById('arp-result-pin').textContent = pin;
        document.getElementById('arp-result-box').classList.remove('hidden');
        showToast('PIN-ul utilizatorului a fost resetat.', 'success');
    });
};

window.copyAdminGeneratedPin = function () {
    const pin = document.getElementById('arp-result-pin').textContent;
    if (navigator.clipboard) {
        navigator.clipboard.writeText(pin).then(() => showToast(`PIN-ul ${pin} a fost copiat.`, 'success'));
    }
};

// Admin Reset User Stats Modal
window.openAdminResetUserStatsModal = function (userId) {
    const u = window.adminAnalyticsData?.users?.find(x => x.id === userId);
    if (!u) return;
    document.getElementById('arus-user-id').value = u.id;
    document.getElementById('arus-user-label').textContent = `Resetezi statisticile și progresul pentru „${u.username}” (${u.series})?`;
    document.getElementById('arus-backup-check').checked = true;
    document.getElementById('admin-reset-stats-modal').classList.remove('hidden');
};

window.closeAdminResetUserStatsModal = function () {
    document.getElementById('admin-reset-stats-modal').classList.add('hidden');
};

window.submitAdminResetUserStats = async function () {
    const userId = document.getElementById('arus-user-id').value;
    const keepBackup = !!document.getElementById('arus-backup-check').checked;
    await runAdminAction(async () => {
        await api('adminResetUserStats', { userId, keepBackup });
        closeAdminResetUserStatsModal();
        await loadAdminAnalytics();
        showToast(keepBackup ? 'Statisticile utilizatorului au fost resetate (backup 24h păstrat).' : 'Statisticile utilizatorului au fost șterse definitiv.', 'success');
    });
};

window.adminRestoreUserStats = async function (userId) {
    const u = window.adminAnalyticsData?.users?.find(x => x.id === userId);
    if (!u || !confirm(`Restaurezi statisticile din backup-ul de 24h pentru „${u.username}”?`)) return;
    await runAdminAction(async () => {
        await api('adminRestoreUserStats', { userId });
        await loadAdminAnalytics();
        showToast(`Statisticile lui „${u.username}” au fost restaurate!`, 'success');
    });
};

window.adminDeleteUser = async function (userId) {
    const u = window.adminAnalyticsData?.users?.find(x => x.id === userId);
    if (!u || !confirm(`Ștergi definitiv contul „${u.username}” (${u.series}) și toate datele asociate?`)) return;
    await runAdminAction(async () => {
        await api('adminDeleteUser', { userId });
        await loadAdminAnalytics();
        showToast(`Contul „${u.username}” a fost șters.`, 'info');
    });
};

// =========================================================================
// 13. ECRAN COMPLET ÎN QUIZ (fără bara site-ului, + orizontal/vertical pe mobil)
// =========================================================================
const FS_ORIENT_KEY = 'quiz_fs_orient';
let fsOpen = false;
let fsWantedOrient = localStorage.getItem(FS_ORIENT_KEY) || '';
const fsEl = () => document.getElementById('tab-quiz-active');
const fsIsTouch = () => matchMedia('(pointer: coarse)').matches || Math.min(screen.width, screen.height) <= 900;
const fsIsPortrait = () => window.innerHeight > window.innerWidth;

function updateFsOrientation() {
    const el = fsEl();
    if (!el || !fsOpen) return;
    const orientWrap = document.getElementById('fs-orient');
    if (orientWrap) {
        orientWrap.classList.toggle('hidden', !fsIsTouch());
        orientWrap.classList.toggle('flex', fsIsTouch());
    }
    const wantLand = fsWantedOrient === 'landscape';
    const wantPort = fsWantedOrient === 'portrait';
    document.getElementById('fs-landscape')?.classList.toggle('fs-active', wantLand);
    document.getElementById('fs-portrait')?.classList.toggle('fs-active', wantPort);
    el.classList.toggle('quiz-fs-rotate', wantLand && fsIsPortrait());
}

async function lockScreenOrientation(mode) {
    try {
        if (screen.orientation?.lock) {
            if (mode === 'landscape') await screen.orientation.lock('landscape');
            else if (mode === 'portrait') await screen.orientation.lock('portrait');
        }
    } catch { }
    updateFsOrientation();
}

window.enterQuizFullscreen = async function () {
    const el = fsEl();
    if (!el) return;
    fsOpen = true;
    el.classList.add('quiz-fs');
    document.body.classList.add('quiz-fs-open');
    const toast = document.getElementById('toast-container');
    const stage = document.getElementById('quiz-fs-stage');
    if (toast && stage) stage.appendChild(toast);
    const qcm = document.getElementById('quiz-confirm-modal');
    if (qcm && stage) stage.appendChild(qcm);
    try {
        const req = el.requestFullscreen || el.webkitRequestFullscreen;
        if (req) await req.call(el);
    } catch { }
    if (fsIsTouch() && !fsWantedOrient) fsWantedOrient = 'landscape';
    if (fsIsTouch() && fsWantedOrient) await lockScreenOrientation(fsWantedOrient);
    else updateFsOrientation();
    applyQuizTextSize();
};

window.exitQuizFullscreen = function () {
    if (!fsOpen) return;
    fsOpen = false;
    const el = fsEl();
    if (el) el.classList.remove('quiz-fs', 'quiz-fs-rotate');
    document.body.classList.remove('quiz-fs-open');
    applyQuizTextSize();
    const toast = document.getElementById('toast-container');
    if (toast) document.body.prepend(toast);
    const qcm = document.getElementById('quiz-confirm-modal');
    if (qcm) document.body.appendChild(qcm);
    try { screen.orientation?.unlock?.(); } catch { }
    if (document.fullscreenElement || document.webkitFullscreenElement) {
        try { (document.exitFullscreen || document.webkitExitFullscreen)?.call(document); } catch { }
    }
};

window.setQuizOrientation = function (mode) {
    fsWantedOrient = mode;
    try { localStorage.setItem(FS_ORIENT_KEY, mode); } catch { }
    lockScreenOrientation(mode);
};

['fullscreenchange', 'webkitfullscreenchange'].forEach(ev => document.addEventListener(ev, () => {
    if (fsOpen && !document.fullscreenElement && !document.webkitFullscreenElement) exitQuizFullscreen();
}));
window.addEventListener('resize', updateFsOrientation);
window.addEventListener('orientationchange', updateFsOrientation);
document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const qcm = document.getElementById('quiz-confirm-modal');
    if (qcm && !qcm.classList.contains('hidden')) return;
    if (fsOpen) exitQuizFullscreen();
});

const QUIZ_SIZE_KEY = 'quiz_text_size_v1';
const QUIZ_FS_SIZE_KEY = 'quiz_fs_text_size_v1';
const QUIZ_SIZES = [
    { id: 'lg', label: 'Mari' },
    { id: 'md', label: 'Medii' },
    { id: 'sm', label: 'Mai mici' },
    { id: 'xs', label: 'Mici' }
];

function getActiveQuizTextSize() {
    const isMobileFs = fsOpen && fsIsTouch();
    let saved = '';
    try { saved = localStorage.getItem(isMobileFs ? QUIZ_FS_SIZE_KEY : QUIZ_SIZE_KEY) || ''; } catch { }
    if (QUIZ_SIZES.some(s => s.id === saved)) return saved;
    return isMobileFs ? 'sm' : 'lg';
}

function applyQuizTextSize(sizeId) {
    const el = fsEl();
    if (!el) return;
    const active = QUIZ_SIZES.some(s => s.id === sizeId) ? sizeId : getActiveQuizTextSize();
    el.classList.remove('quiz-sz-lg', 'quiz-sz-md', 'quiz-sz-sm', 'quiz-sz-xs');
    el.classList.add(`quiz-sz-${active}`);
    const lbl = document.getElementById('quiz-size-label');
    const info = QUIZ_SIZES.find(s => s.id === active);
    if (lbl && info) lbl.textContent = info.label;
}

window.cycleQuizTextSize = function () {
    const current = getActiveQuizTextSize();
    const idx = QUIZ_SIZES.findIndex(s => s.id === current);
    const next = QUIZ_SIZES[(idx + 1) % QUIZ_SIZES.length];
    const key = (fsOpen && fsIsTouch()) ? QUIZ_FS_SIZE_KEY : QUIZ_SIZE_KEY;
    try { localStorage.setItem(key, next.id); } catch { }
    applyQuizTextSize(next.id);
};

// ---------- pop-up creare cont la finalul sesiunii (max 1 / 24h, stop definitiv după a 3-a zi) ----------
const GUEST_PROMPT_KEY = 'quiz_guest_prompt_v1';
const GUEST_PROMPT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const GUEST_PROMPT_MAX_SHOWS = 3;

function loadGuestPromptState() {
    try {
        const obj = JSON.parse(localStorage.getItem(GUEST_PROMPT_KEY) || '{}');
        return {
            count: Number(obj.count) || 0,
            lastShownAt: Number(obj.lastShownAt) || 0,
            neverAgain: !!obj.neverAgain,
        };
    } catch {
        return { count: 0, lastShownAt: 0, neverAgain: false };
    }
}

function saveGuestPromptState(state) {
    try { localStorage.setItem(GUEST_PROMPT_KEY, JSON.stringify(state)); } catch { }
}

window.maybeShowGuestSaveModal = function (quiz) {
    if (window.currentUser) return;
    const sessionTotal = quiz?.questions?.length || 0;
    if (sessionTotal < 3) return; // nu întrerupe teste abandonate după 1-2 întrebări

    const st = loadGuestPromptState();
    const now = Date.now();
    if (st.neverAgain || st.count >= GUEST_PROMPT_MAX_SHOWS) return;
    if (st.lastShownAt && (now - st.lastShownAt) < GUEST_PROMPT_INTERVAL_MS) return;

    const nextCount = st.count + 1;
    const isFinalPrompt = nextCount >= GUEST_PROMPT_MAX_SHOWS;

    let localTotal = sessionTotal;
    let localWrong = 0;
    try {
        if (typeof loadStats === 'function') {
            const stats = loadStats();
            const sum = Object.values(stats?.subjects || {}).reduce((a, b) => a + (Number(b?.s) || 0), 0);
            if (sum > localTotal) localTotal = sum;
            localWrong = Object.values(stats?.questions || {}).filter(e => (Number(e?.w) || 0) > 0).length;
        }
    } catch { }

    const summaryEl = document.getElementById('guest-save-summary');
    if (summaryEl) {
        const wrongPart = localWrong > 0 ? ` (inclusiv <strong class="text-red-300">${localWrong} greșite</strong> de revizuit)` : '';
        summaryEl.innerHTML = `Ai strâns deja <strong class="text-white">${localTotal} grile rezolvate</strong> pe acest dispozitiv${wrongPart}. Fără cont, progresul se pierde dacă schimbi telefonul sau cureți datele browserului.`;
    }

    const skipNote = document.getElementById('guest-save-skip-note');
    if (skipNote) skipNote.classList.toggle('hidden', !isFinalPrompt);

    setTimeout(() => {
        if (window.currentUser) return;
        const modal = document.getElementById('guest-save-modal');
        if (!modal) return;
        modal.classList.remove('hidden');
        saveGuestPromptState({
            count: nextCount,
            lastShownAt: Date.now(),
            neverAgain: isFinalPrompt,
        });
    }, 450);
};

window.closeGuestSaveModal = function () {
    const modal = document.getElementById('guest-save-modal');
    if (modal) modal.classList.add('hidden');
};

window.guestSaveGoAuth = function (tab) {
    closeGuestSaveModal();
    if (typeof openUserAuthModal === 'function') openUserAuthModal(tab || 'register');
};

// ---------- statistici comparative pe serie & toate seriile (anonime) ----------
window._benchCache = null;
window._benchScope = 'series';

function benchEsc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function benchDiffBadge(mine, ref) {
    if (mine === null || mine === undefined || ref === null || ref === undefined) return '';
    const d = mine - ref;
    if (d === 0) return '<span class="text-[10px] text-slate-400 ml-1">(=)</span>';
    const cls = d > 0 ? 'text-emerald-400' : 'text-red-400';
    return `<span class="text-[10px] font-bold ${cls} ml-1">(${d > 0 ? '+' : ''}${d}%)</span>`;
}

window.setBenchLeaderboardScope = function (scope) {
    window._benchScope = scope === 'all' ? 'all' : 'series';
    if (window._benchCache?.data) drawStatsBenchmarks(window._benchCache.data);
};

window.refreshStatsBenchmarks = function () {
    window._benchCache = null;
    renderStatsBenchmarks(true);
};

window.renderStatsBenchmarks = async function (force = false) {
    const box = document.getElementById('stats-benchmarks');
    if (!box) return;

    // Utilizator fără cont: previzualizare blocată + CTA creare cont
    if (!window.currentUser) {
        box.innerHTML = `
        <div class="bg-slate-950 border border-amber-500/30 rounded-2xl p-5 sm:p-6 space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h3 class="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                        <i class="fa-solid fa-ranking-star text-amber-400"></i> Comparație cu seria ta &amp; toate seriile
                    </h3>
                    <p class="text-xs text-slate-400 mt-0.5">100% anonim — apar doar coduri de cont (ex. <span class="font-mono text-amber-300">Cont #4821</span>), niciodată numele reale.</p>
                </div>
                <span class="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[11px] font-bold">
                    <i class="fa-solid fa-lock mr-1"></i> Necesită cont
                </span>
            </div>

            <div class="relative rounded-xl overflow-hidden border border-slate-800 bg-slate-900/70 p-4">
                <div class="blur-[4px] select-none pointer-events-none opacity-60 space-y-3">
                    <div class="grid grid-cols-3 gap-2">
                        <div class="bg-slate-950 rounded-xl p-3"><div class="text-[10px] text-slate-400">Locul tău în serie</div><div class="text-lg font-bold text-amber-400">#4 / 19</div></div>
                        <div class="bg-slate-950 rounded-xl p-3"><div class="text-[10px] text-slate-400">Media seriei</div><div class="text-lg font-bold text-emerald-400">74%</div></div>
                        <div class="bg-slate-950 rounded-xl p-3"><div class="text-[10px] text-slate-400">Toate seriile</div><div class="text-lg font-bold text-sky-400">71%</div></div>
                    </div>
                    <div class="space-y-1.5 text-xs">
                        <div class="flex justify-between bg-slate-950 px-3 py-2 rounded-lg"><span>Seria 104 · 22 conturi</span><span>76%</span></div>
                        <div class="flex justify-between bg-slate-950 px-3 py-2 rounded-lg"><span>Seria 101 · 18 conturi</span><span>73%</span></div>
                        <div class="flex justify-between bg-slate-950 px-3 py-2 rounded-lg"><span>Seria 107 · 15 conturi</span><span>69%</span></div>
                    </div>
                </div>
                <div class="absolute inset-0 flex flex-col items-center justify-center text-center p-4 bg-slate-950/55">
                    <p class="text-xs sm:text-sm font-bold text-white">Deblochează statisticile comparative pe serie și pe toate seriile</p>
                    <p class="text-[11px] text-emerald-300 mt-1">Fără email, fără număr de telefon · durează 10 secunde</p>
                    <div class="flex flex-wrap justify-center gap-2 mt-3">
                        <button type="button" onclick="openUserAuthModal('register')" class="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs transition-all">
                            <i class="fa-solid fa-user-plus mr-1"></i> Creează cont rapid
                        </button>
                        <button type="button" onclick="openUserAuthModal('login')" class="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold rounded-xl text-xs border border-slate-700 transition-all">
                            Am deja cont
                        </button>
                    </div>
                </div>
            </div>
        </div>`;
        return;
    }

    const uid = window.currentUser.id;
    if (!force && window._benchCache && window._benchCache.uid === uid && (Date.now() - window._benchCache.ts) < 30000) {
        drawStatsBenchmarks(window._benchCache.data);
        return;
    }

    box.innerHTML = `<div class="bg-slate-950 border border-slate-800 rounded-2xl p-6 text-center text-xs text-slate-400">
        <i class="fa-solid fa-spinner fa-spin mr-1.5 text-amber-400"></i> Se încarcă statisticile comparative pe serii...
    </div>`;

    try {
        const res = await fetch('/api/quiz', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'userBenchmarks' }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || 'Eroare la încărcarea comparațiilor.');
        window._benchCache = { uid, ts: Date.now(), data };
        drawStatsBenchmarks(data);
    } catch (err) {
        box.innerHTML = `<div class="bg-slate-950 border border-slate-800 rounded-2xl p-5 text-xs text-slate-400 flex items-center justify-between gap-3">
            <span>Nu s-au putut încărca statisticile comparative (${benchEsc(err.message)}).</span>
            <button type="button" onclick="refreshStatsBenchmarks()" class="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg font-semibold shrink-0">Reîncearcă</button>
        </div>`;
    }
};

function drawStatsBenchmarks(d) {
    const box = document.getElementById('stats-benchmarks');
    if (!box || !d) return;

    const me = d.me || {};
    const ov = d.overall || {};
    const scope = window._benchScope === 'all' ? 'all' : 'series';
    const lb = scope === 'all' ? (d.leaderboardAll || []) : (d.leaderboardSeries || []);

    const seriesRows = (d.bySeries || []).map(s => `
        <tr class="border-t border-slate-800/80 ${s.isMine ? 'bg-amber-500/10' : ''}">
            <td class="py-2 px-3 font-semibold ${s.isMine ? 'text-amber-300' : 'text-slate-200'} whitespace-nowrap">
                ${benchEsc(s.series)} ${s.isMine ? '<span class="ml-1 px-1.5 py-0.5 text-[10px] rounded bg-amber-500/20 text-amber-300 border border-amber-500/30">Seria ta</span>' : ''}
            </td>
            <td class="py-2 px-3 text-right text-slate-300">${s.users} <span class="text-[10px] text-slate-500">(${s.activeUsers} activi)</span></td>
            <td class="py-2 px-3 text-right text-slate-300 font-mono">${s.answers}</td>
            <td class="py-2 px-3 text-right text-slate-400 font-mono">${s.avgAnswers}</td>
            <td class="py-2 px-3 text-right font-bold ${s.accuracy !== null ? 'text-emerald-400' : 'text-slate-500'}">${s.accuracy !== null ? s.accuracy + '%' : '—'}</td>
        </tr>`).join('');

    const lbRows = lb.length
        ? lb.map(r => `
            <tr class="border-t border-slate-800/80 ${r.isMe ? 'bg-emerald-500/10' : ''}">
                <td class="py-2 px-3 font-mono font-bold ${r.rank <= 3 ? 'text-amber-400' : 'text-slate-400'}">#${r.rank}</td>
                <td class="py-2 px-3 font-mono text-xs ${r.isMe ? 'text-emerald-300 font-bold' : 'text-slate-200'} whitespace-nowrap">
                    ${benchEsc(r.anonTag)} ${r.isMe ? '<span class="ml-1 px-1.5 py-0.5 text-[10px] font-sans rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Tu</span>' : ''}
                </td>
                ${scope === 'all' ? `<td class="py-2 px-3 text-slate-400 whitespace-nowrap">${benchEsc(r.series)}</td>` : ''}
                <td class="py-2 px-3 text-right font-mono text-slate-300">${r.correct} <span class="text-slate-500">/ ${r.answers}</span></td>
                <td class="py-2 px-3 text-right font-bold text-emerald-400">${r.accuracy !== null ? r.accuracy + '%' : '—'}</td>
            </tr>`).join('')
        : `<tr><td colspan="${scope === 'all' ? 5 : 4}" class="py-4 text-center text-slate-500 text-xs">Încă nu există grile rezolvate în acest clasament.</td></tr>`;

    const subjRows = (d.bySubject || []).map(s => `
        <tr class="border-t border-slate-800/80">
            <td class="py-2 px-3 text-slate-200 font-medium">${benchEsc(s.label)}</td>
            <td class="py-2 px-3 text-right whitespace-nowrap ${s.myAccuracy !== null ? 'text-white font-bold' : 'text-slate-500'}">
                ${s.myAccuracy !== null ? s.myAccuracy + '%' + benchDiffBadge(s.myAccuracy, s.seriesAccuracy) : '—'}
            </td>
            <td class="py-2 px-3 text-right text-amber-300 whitespace-nowrap">${s.seriesAccuracy !== null ? s.seriesAccuracy + '%' : '—'}</td>
            <td class="py-2 px-3 text-right text-sky-300 whitespace-nowrap">${s.allAccuracy !== null ? s.allAccuracy + '%' : '—'}</td>
        </tr>`).join('');

    box.innerHTML = `
    <div class="bg-slate-950 border border-slate-800 rounded-2xl p-5 sm:p-6 space-y-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
                <h3 class="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                    <i class="fa-solid fa-ranking-star text-amber-400"></i> Comparație cu seria ta &amp; toate seriile
                </h3>
                <p class="text-[11px] text-slate-400 mt-0.5">Anonimizat: codul tău este <span class="font-mono text-emerald-300 font-semibold">${benchEsc(me.anonTag)}</span> (numele reale nu sunt afișate niciodată).</p>
            </div>
            <button type="button" onclick="refreshStatsBenchmarks()" class="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-slate-300 rounded-lg text-xs font-semibold border border-slate-700 transition-all">
                <i class="fa-solid fa-rotate mr-1"></i> Actualizează
            </button>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5">
                <div class="text-[11px] text-slate-400">Poziția ta · ${benchEsc(me.series)}</div>
                <div class="text-lg font-bold text-amber-400 mt-0.5">${me.rankInSeries ? `#${me.rankInSeries} <span class="text-xs font-normal text-slate-400">din ${me.seriesActiveCount} activi</span>` : '—'}</div>
                <div class="text-[11px] text-slate-400 mt-1">Tu: <strong class="text-white">${me.accuracy !== null ? me.accuracy + '%' : '—'}</strong> · Serie: <strong class="text-amber-300">${ov.mySeriesAccuracy !== null ? ov.mySeriesAccuracy + '%' : '—'}</strong>${benchDiffBadge(me.accuracy, ov.mySeriesAccuracy)}</div>
            </div>
            <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5">
                <div class="text-[11px] text-slate-400">Poziția ta · Toate seriile</div>
                <div class="text-lg font-bold text-sky-400 mt-0.5">${me.rankOverall ? `#${me.rankOverall} <span class="text-xs font-normal text-slate-400">din ${me.overallActiveCount} activi</span>` : '—'}</div>
                <div class="text-[11px] text-slate-400 mt-1">Tu: <strong class="text-white">${me.accuracy !== null ? me.accuracy + '%' : '—'}</strong> · General: <strong class="text-sky-300">${ov.accuracy !== null ? ov.accuracy + '%' : '—'}</strong>${benchDiffBadge(me.accuracy, ov.accuracy)}</div>
            </div>
            <div class="bg-slate-900 border border-slate-800 rounded-xl p-3.5">
                <div class="text-[11px] text-slate-400">Activitate totală platformă</div>
                <div class="text-lg font-bold text-emerald-400 mt-0.5">${ov.totalAnswers || 0} <span class="text-xs font-normal text-slate-400">grile</span></div>
                <div class="text-[11px] text-slate-400 mt-1">${ov.totalUsers || 0} conturi (${ov.activeUsers || 0} active)</div>
            </div>
        </div>

        <div class="space-y-2">
            <h4 class="text-xs font-bold uppercase tracking-wider text-slate-400">Comparație pe toate seriile</h4>
            <div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/50">
                <table class="w-full text-xs text-left">
                    <thead class="text-[11px] text-slate-400 bg-slate-900">
                        <tr>
                            <th class="py-2 px-3">Serie</th>
                            <th class="py-2 px-3 text-right">Conturi</th>
                            <th class="py-2 px-3 text-right">Grile</th>
                            <th class="py-2 px-3 text-right">Medie/cont</th>
                            <th class="py-2 px-3 text-right">Acuratețe</th>
                        </tr>
                    </thead>
                    <tbody>${seriesRows}</tbody>
                </table>
            </div>
        </div>

        <div class="space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <h4 class="text-xs font-bold uppercase tracking-wider text-slate-400">Clasament anonim (coduri de cont)</h4>
                <div class="inline-flex bg-slate-900 p-0.5 rounded-lg border border-slate-800 text-[11px]">
                    <button type="button" onclick="setBenchLeaderboardScope('series')" class="px-2.5 py-1 rounded-md font-semibold transition-all ${scope === 'series' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'}">${benchEsc(me.series)}</button>
                    <button type="button" onclick="setBenchLeaderboardScope('all')" class="px-2.5 py-1 rounded-md font-semibold transition-all ${scope === 'all' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'}">Toate seriile</button>
                </div>
            </div>
            <div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/50">
                <table class="w-full text-xs text-left">
                    <thead class="text-[11px] text-slate-400 bg-slate-900">
                        <tr>
                            <th class="py-2 px-3">#</th>
                            <th class="py-2 px-3">Cont</th>
                            ${scope === 'all' ? '<th class="py-2 px-3">Serie</th>' : ''}
                            <th class="py-2 px-3 text-right">Corecte / Total</th>
                            <th class="py-2 px-3 text-right">Acuratețe</th>
                        </tr>
                    </thead>
                    <tbody>${lbRows}</tbody>
                </table>
            </div>
            <p class="text-[11px] text-slate-500">Ordonat după grile corecte (Top 15 + poziția ta). Se afișează exclusiv codul anonim al contului.</p>
        </div>

        ${subjRows ? `
        <div class="space-y-2">
            <h4 class="text-xs font-bold uppercase tracking-wider text-slate-400">Acuratețe pe materii (Tu vs. Serie vs. Toate seriile)</h4>
            <div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/50">
                <table class="w-full text-xs text-left">
                    <thead class="text-[11px] text-slate-400 bg-slate-900">
                        <tr>
                            <th class="py-2 px-3">Materie</th>
                            <th class="py-2 px-3 text-right">Tu (vs. serie)</th>
                            <th class="py-2 px-3 text-right">Seria ta</th>
                            <th class="py-2 px-3 text-right">Toate seriile</th>
                        </tr>
                    </thead>
                    <tbody>${subjRows}</tbody>
                </table>
            </div>
        </div>` : ''}
    </div>`;
}

// =========================================================================
// 13C. RECUPERARE LOCALĂ CONT / PIN (+ WHATSAPP) & SECURITATE ADMIN (7 BACKUP-URI)
// =========================================================================
const LAST_ACCT_KEY = 'quiz_last_account_v1';
const ADMIN_WA_PHONE = '393923858832';
window._adminSecurityUsers = [];
window._adminSecQuery = '';

function secEsc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function loadSavedLocalAccount() {
    try {
        const raw = localStorage.getItem(LAST_ACCT_KEY);
        if (!raw) return null;
        const obj = JSON.parse(raw);
        if (!obj || !obj.username) return null;
        return {
            username: String(obj.username),
            series: String(obj.series || ''),
            pin: /^\d{4}$/.test(String(obj.pin || '')) ? String(obj.pin) : '',
            savedAt: Number(obj.savedAt) || 0,
        };
    } catch { return null; }
}

function saveLocalAccount(username, series, pin) {
    if (!username) return;
    const prev = loadSavedLocalAccount();
    const sameUser = prev && prev.username.toLowerCase() === String(username).toLowerCase();
    const cleanPin = /^\d{4}$/.test(String(pin || '')) ? String(pin) : (sameUser ? prev.pin : '');
    const record = {
        username: String(username),
        series: String(series || (sameUser ? prev.series : '') || ''),
        pin: cleanPin,
        savedAt: Date.now(),
    };
    try { localStorage.setItem(LAST_ACCT_KEY, JSON.stringify(record)); } catch { }
}

function clearLocalAccount() {
    try { localStorage.removeItem(LAST_ACCT_KEY); } catch { }
}

function fmtShortRoDate(ts) {
    if (!ts) return '—';
    try {
        return new Intl.DateTimeFormat('ro-RO', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit',
        }).format(new Date(ts));
    } catch { return new Date(ts).toLocaleString(); }
}

window.updateRememberHint = function (mode) {
    const isReg = mode === 'register';
    const cb = document.getElementById(isReg ? 'ureg-remember' : 'ulogin-remember');
    const hint = document.getElementById(isReg ? 'ureg-remember-hint' : 'ulogin-remember-hint');
    if (!cb || !hint) return;
    if (cb.checked) {
        hint.innerHTML = '<i class="fa-solid fa-check-circle text-emerald-400 mr-1"></i> Datele de conectare se salvează aici și vei fi deconectat automat doar după <strong>30 de zile</strong> de inactivitate (termenul se resetează la fiecare accesare).';
    } else {
        hint.innerHTML = '<i class="fa-regular fa-clock text-amber-400 mr-1"></i> Vei fi deconectat automat după <strong>12 ore</strong> de inactivitate (datele de conectare nu rămân salvate pe acest dispozitiv).';
    }
};

// Interceptare non-invazivă /api/quiz: trimite bifa „remember” și salvează local doar când este bifată
(function installQuizAccountAndAdminHook() {
    if (window._quizSecFetchHooked || typeof window.fetch !== 'function') return;
    window._quizSecFetchHooked = true;
    const origFetch = window.fetch.bind(window);

    window.fetch = async function (input, init) {
        let reqBody = null;
        let act = '';
        const url = typeof input === 'string' ? input : (input?.url || '');

        if (url.includes('/api/quiz') && typeof init?.body === 'string') {
            try {
                reqBody = JSON.parse(init.body);
                act = reqBody?.action || '';
                if (act === 'userLogin') {
                    reqBody.remember = !!document.getElementById('ulogin-remember')?.checked;
                    init = { ...init, body: JSON.stringify(reqBody) };
                } else if (act === 'userRegister') {
                    reqBody.remember = document.getElementById('ureg-remember')?.checked !== false;
                    init = { ...init, body: JSON.stringify(reqBody) };
                }
            } catch { }
        }

        const res = await origFetch(input, init);
        try {
            if (res.ok && reqBody && ['userLogin', 'userRegister', 'userUpdateProfile', 'bootstrap', 'adminAnalytics'].includes(act)) {
                res.clone().json().then(data => {
                    if (act === 'userLogin' && data?.user) {
                        if (reqBody.remember) saveLocalAccount(data.user.username, data.user.series, reqBody.pin);
                    } else if (act === 'userRegister' && data?.user) {
                        if (reqBody.remember) saveLocalAccount(data.user.username, data.user.series, reqBody.pin);
                    } else if (act === 'userUpdateProfile' && data?.user) {
                        const prev = loadSavedLocalAccount();
                        if (prev && prev.username.toLowerCase() === data.user.username.toLowerCase()) {
                            saveLocalAccount(data.user.username, data.user.series, reqBody.newPin || prev.pin);
                        }
                    } else if (act === 'bootstrap' && data?.user) {
                        const prev = loadSavedLocalAccount();
                        if (prev && prev.username.toLowerCase() === data.user.username.toLowerCase()) {
                            saveLocalAccount(data.user.username, data.user.series, prev.pin);
                        }
                    } else if (act === 'adminAnalytics' && Array.isArray(data?.users)) {
                        window._adminSecurityUsers = data.users;
                        setTimeout(() => renderAdminSecurityPanel(true), 60);
                        setTimeout(() => renderAdminSecurityPanel(false), 260);
                    }
                }).catch(() => { });
            }
        } catch { }
        return res;
    };
})();

// ---------- Pop-up „Am uitat contul / PIN-ul” (local prima dată, WhatsApp abia după) ----------
let _forgotPinVisible = false;
let _forgotShowWa = false;

window.openForgotAccountModal = function () {
    const saved = loadSavedLocalAccount();
    _forgotPinVisible = false;
    _forgotShowWa = !saved; // dacă există date locale, WhatsApp stă ascuns inițial
    renderForgotAccountModal();
    document.getElementById('user-forgot-modal')?.classList.remove('hidden');
};

window.closeForgotAccountModal = function () {
    document.getElementById('user-forgot-modal')?.classList.add('hidden');
};

window.toggleForgotPinVisibility = function () {
    _forgotPinVisible = !_forgotPinVisible;
    renderForgotAccountModal();
};

window.revealForgotWhatsAppSection = function () {
    _forgotShowWa = true;
    renderForgotAccountModal();
};

window.forgetLocalAccountNow = function () {
    clearLocalAccount();
    _forgotPinVisible = false;
    _forgotShowWa = true;
    renderForgotAccountModal();
    if (typeof showToast === 'function') showToast('Datele salvate au fost șterse de pe acest dispozitiv.', 'info');
};

window.autofillAndLoginSavedAccount = function () {
    const saved = loadSavedLocalAccount();
    if (!saved) return;
    const uEl = document.getElementById('ulogin-username');
    const pEl = document.getElementById('ulogin-pin');
    if (uEl) uEl.value = saved.username;
    if (pEl) pEl.value = saved.pin || '';
    closeForgotAccountModal();
    if (saved.pin) {
        const form = document.getElementById('user-login-form');
        if (form?.requestSubmit) form.requestSubmit();
        else document.getElementById('btn-ulogin-submit')?.click();
    } else if (pEl) {
        pEl.focus();
        if (typeof showToast === 'function') showToast('Numele a fost completat. Introdu PIN-ul tău din 4 cifre.', 'info');
    }
};

window.openWhatsAppPinReset = function () {
    const uname = (document.getElementById('wa-reset-username')?.value || '').trim();
    const series = (document.getElementById('wa-reset-series')?.value || '').trim();
    if (!uname && !series) {
        if (typeof showToast === 'function') showToast('Completează măcar numele de utilizator sau seria înainte de a trimite mesajul.', 'error');
        return;
    }
    const text = [
        'Bună! Am uitat PIN-ul contului de pe platforma de quiz și am nevoie să fie resetat.',
        `Nume utilizator: ${uname || '(nu îmi mai amintesc)'}`,
        `Seria: ${series || '(neselectată)'}`,
    ].join('\n');
    const url = `https://wa.me/${ADMIN_WA_PHONE}?text=${encodeURIComponent(text)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
};

function buildSeriesOptionsHtml(selectedVal) {
    const opts = ['Seria 101', 'Seria 102', 'Seria 103', 'Seria 104', 'Seria 105', 'Seria 106',
        'Seria 107', 'Seria 108', 'Seria 109', 'Seria 110', 'Seria 111', 'Seria 112', 'Fără serie'];
    return ['<option value="">Alege seria...</option>',
        ...opts.map(s => `<option value="${secEsc(s)}"${selectedVal === s ? ' selected' : ''}>${secEsc(s)}</option>`)
    ].join('');
}

function renderForgotAccountModal() {
    const body = document.getElementById('user-forgot-body');
    if (!body) return;
    const saved = loadSavedLocalAccount();
    const typedUser = (document.getElementById('ulogin-username')?.value || '').trim();
    const prefillUser = typedUser || saved?.username || '';
    const prefillSeries = saved?.series || '';

    let localHtml = '';
    if (saved) {
        const pinDisplay = saved.pin
            ? (_forgotPinVisible ? `<span class="font-mono text-amber-300 tracking-[0.25em] font-bold">${secEsc(saved.pin)}</span>` : '<span class="font-mono text-slate-300 tracking-[0.25em]">••••</span>')
            : '<span class="text-slate-400 italic">nesalvat încă</span>';

        localHtml = `
        <div class="bg-slate-950 border border-emerald-500/35 rounded-xl p-4 space-y-3">
            <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-bold text-emerald-400 flex items-center gap-1.5">
                    <i class="fa-solid fa-mobile-screen-button"></i> Ultimul cont folosit pe acest dispozitiv
                </span>
                <span class="text-[10px] text-slate-500">${fmtShortRoDate(saved.savedAt)}</span>
            </div>
            <div class="space-y-1.5 text-xs">
                <div class="flex justify-between gap-2"><span class="text-slate-400">Nume utilizator:</span><strong class="text-white">${secEsc(saved.username)}</strong></div>
                <div class="flex justify-between gap-2"><span class="text-slate-400">Seria:</span><span class="text-slate-200">${secEsc(saved.series || '—')}</span></div>
                <div class="flex justify-between items-center gap-2">
                    <span class="text-slate-400">PIN:</span>
                    <div class="flex items-center gap-2">
                        ${pinDisplay}
                        ${saved.pin ? `<button type="button" onclick="toggleForgotPinVisibility()" class="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 border border-slate-700">${_forgotPinVisible ? 'Ascunde' : 'Arată'}</button>` : ''}
                    </div>
                </div>
            </div>
            <div class="flex flex-col sm:flex-row gap-2 pt-1">
                <button type="button" onclick="autofillAndLoginSavedAccount()" class="flex-1 py-2.5 px-3 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs transition-all">
                    <i class="fa-solid fa-right-to-bracket mr-1"></i> ${saved.pin ? 'Completează și conectează-te' : 'Completează numele'}
                </button>
                <button type="button" onclick="forgetLocalAccountNow()" class="py-2.5 px-3 bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold rounded-xl text-xs border border-slate-700 transition-all" title="Șterge datele salvate local">
                    <i class="fa-solid fa-trash-can mr-1"></i> Șterge
                </button>
            </div>
        </div>
        ${!_forgotShowWa ? `
        <div class="text-center pt-1">
            <button type="button" onclick="revealForgotWhatsAppSection()" class="text-xs text-slate-400 hover:text-amber-300 underline underline-offset-2 transition-colors">
                Nu este contul tău sau PIN-ul nu funcționează?
            </button>
        </div>` : ''}`;
    } else {
        localHtml = `
        <div class="bg-slate-950 border border-slate-800 rounded-xl p-4 text-xs text-slate-300 space-y-1.5">
            <div class="font-bold text-amber-300 flex items-center gap-1.5">
                <i class="fa-solid fa-circle-info"></i> Niciun cont salvat în acest browser
            </div>
            <p class="text-[11px] text-slate-400 leading-relaxed">Dacă ai folosit platforma pe alt telefon/laptop sau în alt browser (de ex. direct din WhatsApp vs. Chrome/Safari), verifică acolo mai întâi — datele pot fi deja salvate.</p>
        </div>`;
    }

    const waHtml = _forgotShowWa ? `
        <div class="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
            <div>
                <h4 class="text-xs font-bold text-white flex items-center gap-1.5">
                    <i class="fa-brands fa-whatsapp text-emerald-400 text-sm"></i> Cere resetarea PIN-ului pe WhatsApp
                </h4>
                <p class="text-[11px] text-slate-400 mt-0.5">Completează datele tale și se va deschide mesajul gata pregătit către administrator. După conectare îți poți schimba PIN-ul singur din setările contului.</p>
            </div>
            <div class="space-y-2.5">
                <div class="space-y-1">
                    <label class="block text-[11px] font-semibold text-slate-300 uppercase tracking-wider">Nume utilizator platformă</label>
                    <input type="text" id="wa-reset-username" value="${secEsc(prefillUser)}" maxlength="40" placeholder="ex. Andrei / porecla aleasă" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-white text-xs focus:ring-2 focus:ring-emerald-500 outline-none">
                </div>
                <div class="space-y-1">
                    <label class="block text-[11px] font-semibold text-slate-300 uppercase tracking-wider">Seria</label>
                    <select id="wa-reset-series" class="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-white text-xs focus:ring-2 focus:ring-emerald-500 outline-none">
                        ${buildSeriesOptionsHtml(prefillSeries)}
                    </select>
                </div>
                <button type="button" onclick="openWhatsAppPinReset()" class="w-full py-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs transition-all flex items-center justify-center gap-1.5">
                    <i class="fa-brands fa-whatsapp text-base"></i> Deschide WhatsApp și cere resetare
                </button>
            </div>
        </div>` : '';

    body.innerHTML = localHtml + waHtml;
}

// ---------- Panou Admin: Delogare toate dispozitivele + PIN & Backup-uri (max 7) ----------
window.setAdminSecSearch = function (val) {
    window._adminSecQuery = String(val || '');
    renderAdminSecurityPanel(true);
};

function renderAdminSecurityPanel(forceReplace = false) {
    const host = document.getElementById('admin-analytics-content');
    if (!host || !Array.isArray(window._adminSecurityUsers)) return;
    const existing = document.getElementById('admin-security-panel');
    if (existing && !forceReplace) return;
    if (existing) existing.remove();

    const q = window._adminSecQuery.trim().toLowerCase();
    const list = window._adminSecurityUsers.filter(u =>
        !q || String(u.username || '').toLowerCase().includes(q) || String(u.series || '').toLowerCase().includes(q)
    );

    const rowsHtml = list.length
        ? list.map(u => {
            const bkCount = Number(u.dailyBackupCount) || 0;
            return `
            <tr class="border-t border-slate-800/80">
                <td class="py-2.5 px-3 font-semibold text-white whitespace-nowrap">${secEsc(u.username)}</td>
                <td class="py-2.5 px-3 text-slate-300 whitespace-nowrap">${secEsc(u.series || '—')}</td>
                <td class="py-2.5 px-3 text-right font-mono text-slate-300 whitespace-nowrap">${u.totalAnswers || 0} <span class="text-slate-500">(${u.accuracy !== null && u.accuracy !== undefined ? u.accuracy + '%' : '—'})</span></td>
                <td class="py-2.5 px-3 text-right whitespace-nowrap">
                    <span class="px-2 py-0.5 rounded-md text-[11px] font-semibold ${bkCount > 0 ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30' : 'bg-slate-800 text-slate-500'}">${bkCount} / 7</span>
                </td>
                <td class="py-2.5 px-3 text-right whitespace-nowrap">
                    <div class="inline-flex items-center gap-1.5">
                        <button type="button" onclick="openAdminBackupsModal('${secEsc(u.id)}')" class="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 text-[11px] font-semibold transition-all">
                            <i class="fa-solid fa-clock-rotate-left mr-1"></i> Backup-uri
                        </button>
                        <button type="button" onclick="openAdminForcePinModal('${secEsc(u.id)}')" class="px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 text-[11px] font-semibold transition-all">
                            <i class="fa-solid fa-user-shield mr-1"></i> Deloghează &amp; PIN
                        </button>
                    </div>
                </td>
            </tr>`;
        }).join('')
        : `<tr><td colspan="5" class="py-5 text-center text-xs text-slate-500">Niciun cont găsit pentru filtrul curent.</td></tr>`;

    const card = document.createElement('div');
    card.id = 'admin-security-panel';
    card.className = 'bg-slate-900 border border-slate-800 rounded-2xl p-5 sm:p-6 shadow-xl space-y-4';
    card.innerHTML = `
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
                <h3 class="text-sm sm:text-base font-bold text-white flex items-center gap-2">
                    <i class="fa-solid fa-shield-halved text-amber-400"></i> Securitate conturi &amp; Backup-uri automate (ultimele 7 zile active)
                </h3>
                <p class="text-xs text-slate-400 mt-0.5">Deloghează instant un cont de pe toate dispozitivele prin schimbarea PIN-ului sau restaurează oricare dintre ultimele 7 backup-uri (cu afișarea grilelor și a acurateței).</p>
            </div>
            <input type="search" value="${secEsc(window._adminSecQuery)}" oninput="setAdminSecSearch(this.value)" placeholder="Caută nume sau serie..." class="bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:ring-2 focus:ring-amber-500 outline-none sm:w-56">
        </div>
        <div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/60">
            <table class="w-full text-xs text-left">
                <thead class="text-[11px] text-slate-400 bg-slate-950">
                    <tr>
                        <th class="py-2.5 px-3">Utilizator</th>
                        <th class="py-2.5 px-3">Serie</th>
                        <th class="py-2.5 px-3 text-right">Grile (Acuratețe)</th>
                        <th class="py-2.5 px-3 text-right">Backup-uri</th>
                        <th class="py-2.5 px-3 text-right">Acțiuni securitate</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>`;
    host.appendChild(card);
}

window.openAdminForcePinModal = function (userId) {
    const u = window._adminSecurityUsers.find(x => x.id === userId);
    if (!u) return;
    document.getElementById('afp-user-id').value = u.id;
    document.getElementById('afp-username').textContent = u.username;
    document.getElementById('afp-series').textContent = u.series ? `(${u.series})` : '';
    const pinEl = document.getElementById('afp-pin');
    if (pinEl) pinEl.value = '';
    document.getElementById('admin-force-pin-modal')?.classList.remove('hidden');
    pinEl?.focus();
};

window.closeAdminForcePinModal = function () {
    document.getElementById('admin-force-pin-modal')?.classList.add('hidden');
};

window.generateRandomAdminPin = function () {
    const pin = String(Math.floor(1000 + Math.random() * 9000));
    const el = document.getElementById('afp-pin');
    if (el) el.value = pin;
};

window.submitAdminForcePin = async function (e) {
    e.preventDefault();
    const userId = document.getElementById('afp-user-id')?.value;
    const pin = (document.getElementById('afp-pin')?.value || '').trim();
    if (!/^\d{4}$/.test(pin)) {
        if (typeof showToast === 'function') showToast('PIN-ul trebuie să aibă exact 4 cifre.', 'error');
        return;
    }
    const btn = document.getElementById('btn-afp-submit');
    if (btn) btn.disabled = true;
    try {
        const res = await fetch('/api/quiz', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'adminResetUserPin', userId, pin }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || 'Nu s-a putut schimba PIN-ul.');
        closeAdminForcePinModal();
        if (typeof showToast === 'function') {
            showToast(`PIN-ul pentru „${data.username}” a fost schimbat în ${pin} și toate dispozitivele au fost delogate.`, 'success');
        }
        if (typeof loadAdminAnalytics === 'function') loadAdminAnalytics();
    } catch (err) {
        if (typeof showToast === 'function') showToast(err.message, 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
};

function backupReasonBadge(reason) {
    if (reason === 'pre_pin') return '<span class="px-1.5 py-0.5 rounded bg-red-500/15 text-red-300 border border-red-500/30 text-[10px] font-semibold">Înainte de schimbare PIN</span>';
    if (reason === 'pre_reset') return '<span class="px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 border border-purple-500/30 text-[10px] font-semibold">Înainte de reset</span>';
    if (reason === 'pre_restore') return '<span class="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 text-[10px] font-semibold">Înainte de restaurare</span>';
    return '<span class="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-semibold">Sfârșit zi activă</span>';
}

window.openAdminBackupsModal = async function (userId) {
    const modal = document.getElementById('admin-backups-modal');
    const body = document.getElementById('admin-backups-body');
    if (!modal || !body) return;
    modal.classList.remove('hidden');
    body.innerHTML = `<div class="py-6 text-center text-xs text-slate-400"><i class="fa-solid fa-spinner fa-spin mr-1.5 text-amber-400"></i> Se încarcă backup-urile...</div>`;

    try {
        const res = await fetch('/api/quiz', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'adminListUserBackups', userId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || 'Eroare la citirea backup-urilor.');

        const u = data.user;
        const bks = data.backups || [];
        const listHtml = bks.length
            ? bks.map((b, idx) => `
                <div class="bg-slate-950 border border-slate-800 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div class="space-y-1">
                        <div class="flex flex-wrap items-center gap-2">
                            <span class="font-mono font-bold text-white text-xs">${secEsc(b.dayKey)}</span>
                            ${backupReasonBadge(b.reason)}
                            <span class="text-[10px] text-slate-500">${fmtShortRoDate(b.updatedAt)}</span>
                        </div>
                        <div class="text-xs text-slate-300">
                            Total grile: <strong class="text-white font-mono">${b.answers}</strong>
                            <span class="text-slate-500 mx-1">·</span>
                            Corecte: <strong class="text-emerald-300 font-mono">${b.correct}</strong>
                            <span class="text-slate-500 mx-1">·</span>
                            Acuratețe: <strong class="${b.accuracy !== null ? 'text-amber-300' : 'text-slate-500'}">${b.accuracy !== null ? b.accuracy + '%' : '—'}</strong>
                        </div>
                    </div>
                    <button type="button" onclick="confirmRestoreDailyBackup('${secEsc(u.id)}', ${idx})" class="px-3 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold rounded-xl text-xs transition-all shrink-0">
                        <i class="fa-solid fa-rotate-left mr-1"></i> Restaurează
                    </button>
                </div>`).join('')
            : `<div class="bg-slate-950 border border-slate-800 rounded-xl p-5 text-center text-xs text-slate-400">Încă nu există backup-uri automate pentru acest cont (se creează automat la prima activitate după acest update).</div>`;

        window._adminCurrentBackups = { user: u, backups: bks };
        body.innerHTML = `
            <div class="bg-slate-950 border border-slate-800 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div>
                    <div class="font-bold text-white">${secEsc(u.username)} <span class="text-slate-400 font-normal">(${secEsc(u.series || 'Fără serie')})</span></div>
                    <div class="text-[11px] text-slate-400 mt-0.5">Stare actuală: <strong class="text-white font-mono">${u.currentAnswers} grile</strong> · Acuratețe <strong class="text-emerald-300">${u.currentAccuracy !== null ? u.currentAccuracy + '%' : '—'}</strong></div>
                </div>
                <span class="text-[11px] text-slate-400">${bks.length} / 7 salvări</span>
            </div>
            <div class="space-y-2.5 max-h-96 overflow-y-auto pr-1">${listHtml}</div>
            <p class="text-[11px] text-slate-500">Înainte de restaurare, starea actuală este salvată automat ca backup de siguranță („Înainte de restaurare”).</p>`;
    } catch (err) {
        body.innerHTML = `<div class="bg-red-500/10 border border-red-500/30 rounded-xl p-4 text-xs text-red-300">${secEsc(err.message)}</div>`;
    }
};

window.closeAdminBackupsModal = function () {
    document.getElementById('admin-backups-modal')?.classList.add('hidden');
};

window.confirmRestoreDailyBackup = async function (userId, idx) {
    const ctx = window._adminCurrentBackups;
    const bk = ctx?.backups?.[idx];
    if (!bk || ctx?.user?.id !== userId) return;
    const ok = window.confirm(
        `Restaurezi contul „${ctx.user.username}” la backup-ul din ${bk.dayKey} (${bk.answers} grile, acuratețe ${bk.accuracy !== null ? bk.accuracy + '%' : '—'})?`
    );
    if (!ok) return;

    try {
        const res = await fetch('/api/quiz', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'adminRestoreDailyBackup', userId, slotKey: bk.slotKey }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || 'Restaurarea a eșuat.');
        closeAdminBackupsModal();
        if (typeof showToast === 'function') {
            showToast(`Contul „${data.username}” a fost restaurat la ${data.dayKey} (${data.answers} grile, ${data.accuracy !== null ? data.accuracy + '%' : '—'}).`, 'success');
        }
        if (typeof loadAdminAnalytics === 'function') loadAdminAnalytics();
    } catch (err) {
        if (typeof showToast === 'function') showToast(err.message, 'error');
    }
};


// ---------- Panou Admin: Top capcane pe materii (doar admin, fără impact pe studenți) ----------
const adminTrapsState = {
    items: [],
    selectedIds: new Set(),
};

function resetAdminCommunityTraps() {
    adminTrapsState.items = [];
    adminTrapsState.selectedIds.clear();
    const listEl = document.getElementById('admin-traps-list');
    const statusEl = document.getElementById('admin-traps-status');
    if (listEl) listEl.innerHTML = '';
    if (statusEl) statusEl.textContent = '';
    updateAdminTrapsBulkBar();
}

function getTrapBadge(status) {
    if (status === 'real_trap') {
        return '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Capcană reală</span>';
    }
    if (status === 'ambiguous') {
        return '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30">Posibil ambiguă (verifică)</span>';
    }
    return '<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">De urmărit</span>';
}

function formatOptionsForCopy(options) {
    if (!options) return { text: '', correctLabel: '' };
    let parsed = options;
    if (typeof options === 'string') {
        try { parsed = JSON.parse(options); } catch { return { text: options, correctLabel: '' }; }
    }
    if (!Array.isArray(parsed)) return { text: '', correctLabel: '' };

    const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
    const correctLetters = [];
    const lines = parsed.map((opt, idx) => {
        const letter = letters[idx] || String(idx + 1);
        const optText = typeof opt === 'object' && opt !== null ? (opt.text ?? '') : String(opt);
        if (typeof opt === 'object' && opt !== null && opt.correct) {
            correctLetters.push(letter);
        }
        return `   ${letter}) ${optText}`;
    });

    return {
        text: lines.join('\n'),
        correctLabel: correctLetters.length ? correctLetters.join(', ') : 'Nicio variantă corectă (0 corecte)',
    };
}

function formatTrapsForCaseStudy(items) {
    const subjectLabel = items.length === 1
        ? (items[0].subject_label || items[0].subject || 'General')
        : [...new Set(items.map(i => i.subject_label || i.subject).filter(Boolean))].join(', ') || 'General';

    const header = [
        '=== CAPCANELE COMUNITĂȚII — MATERIAL PENTRU SPEȚĂ ===',
        `Materie: ${subjectLabel}`,
        `Grile incluse: ${items.length}`,
        `Data extragerii: ${new Date().toLocaleDateString('ro-RO')}`,
        '',
    ].join('\n');

    const body = items.map((item, idx) => {
        const { text: optionsText, correctLabel } = formatOptionsForCopy(item.options);
        const metaTag = `${item.subject_label || item.subject || 'Fără materie'} · An ${item.year || 1}, Sem. ${item.semester || 1}`;
        const lines = [
            `${idx + 1}. [${metaTag}]`,
            `Întrebare: ${item.question_text || `(ID #${item.question_id})`}`,
        ];
        if (optionsText) lines.push(`Variante:\n${optionsText}`);
        if (correctLabel) lines.push(`Răspuns corect: ${correctLabel}`);
        if (item.explanation) lines.push(`Explicație: ${item.explanation}`);
        lines.push(
            `Statistici comunitate: Rată greșeală ${item.error_rate}% (${item.wrong_attempts}/${item.total_attempts} încercări, ${item.unique_students} studenți) | Nu știu: ${item.dont_know_count} | Marcate: ${item.trap_flag_count} | Dislike: ${item.dislikes} / Like: ${item.likes}`
        );
        return lines.join('\n');
    }).join('\n\n----------------------------------------\n\n');

    return `${header}${body}`;
}

async function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
}

function updateAdminTrapsBulkBar() {
    const bar = document.getElementById('admin-traps-bulk-bar');
    const countEl = document.getElementById('admin-traps-selected-count');
    if (!bar || !countEl) return;

    const count = adminTrapsState.selectedIds.size;
    bar.classList.toggle('hidden', count === 0);
    countEl.textContent = count === 1 ? '1 grilă selectată' : `${count} grile selectate`;
}

function renderAdminTrapsList() {
    const listEl = document.getElementById('admin-traps-list');
    const statusEl = document.getElementById('admin-traps-status');
    if (!listEl) return;

    if (!adminTrapsState.items.length) {
        listEl.innerHTML = '';
        if (statusEl) {
            statusEl.textContent = 'Nu există încă grile care să îndeplinească filtrele alese. Încearcă un prag mai mic de încercări.';
        }
        updateAdminTrapsBulkBar();
        return;
    }

    if (statusEl) {
        statusEl.textContent = `Afișate ${adminTrapsState.items.length} grile ordonate după rata de greșeală.`;
    }

    listEl.innerHTML = adminTrapsState.items.map((item, idx) => {
        const idStr = String(item.question_id);
        const checked = adminTrapsState.selectedIds.has(idStr) ? 'checked' : '';
        const subjectText = item.subject_label || item.subject || 'General';
        return `
            <article class="admin-trap-item p-4 rounded-xl bg-slate-950/70 border border-slate-800 hover:border-slate-700 transition-colors" data-id="${escapeHtml(idStr)}">
                <div class="flex flex-wrap items-start justify-between gap-3">
                    <label class="flex flex-wrap items-center gap-2 cursor-pointer font-semibold text-sm text-slate-200">
                        <input type="checkbox" class="admin-trap-select rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500" data-id="${escapeHtml(idStr)}" ${checked} />
                        <span class="text-slate-400">#${idx + 1}</span>
                        ${getTrapBadge(item.trap_status)}
                        <span class="text-xs text-slate-400 font-medium">
                            ${escapeHtml(subjectText)} · An ${item.year || 1}, Sem. ${item.semester || 1}
                        </span>
                    </label>

                    <button type="button" class="admin-trap-copy-one px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs font-semibold transition-all" data-id="${escapeHtml(idStr)}">
                        <i class="fa-regular fa-copy mr-1"></i> Copiază pentru speță
                    </button>
                </div>

                <p class="my-2.5 text-sm text-slate-100 leading-relaxed">
                    ${escapeHtml(item.question_text || `Întrebare #${item.question_id}`)}
                </p>

                <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                    <span><strong class="text-rose-400">Eșec:</strong> ${item.error_rate}% (${item.wrong_attempts}/${item.total_attempts})</span>
                    <span><strong class="text-slate-300">Studenți:</strong> ${item.unique_students}</span>
                    <span><strong class="text-slate-300">Nu știu:</strong> ${item.dont_know_count}</span>
                    <span><strong class="text-slate-300">Marcate:</strong> ${item.trap_flag_count}</span>
                    <span><strong class="text-slate-300">Dislike:</strong> ${item.dislikes} · <strong class="text-slate-300">Like:</strong> ${item.likes}</span>
                </div>
            </article>
        `;
    }).join('');

    updateAdminTrapsBulkBar();
}

window.loadAdminCommunityTraps = async function () {
    const subjectEl = document.getElementById('admin-traps-subject');
    const minEl = document.getElementById('admin-traps-min-attempts');
    const modeEl = document.getElementById('admin-traps-filter-mode');
    const limitEl = document.getElementById('admin-traps-limit');
    const statusEl = document.getElementById('admin-traps-status');
    if (!subjectEl) return;

    if (statusEl) statusEl.textContent = 'Se încarcă statisticile comunității...';

    await runAdminAction(async () => {
        try {
            const data = await api('adminCommunityTraps', {
                subject: subjectEl.value || 'all',
                minAttempts: minEl?.value || '3',
                filterMode: modeEl?.value || 'all',
                limit: limitEl?.value || '15',
            });

            if (Array.isArray(data.subjects)) {
                const current = subjectEl.value || 'all';
                subjectEl.innerHTML = '<option value="all">Toate materiile</option>' +
                    data.subjects.map(s => `<option value="${escapeHtml(s.code)}">${escapeHtml(s.label)}</option>`).join('');
                const hasCurrent = current === 'all' || data.subjects.some(s => s.code === current);
                subjectEl.value = hasCurrent ? current : 'all';
            }

            adminTrapsState.items = data.traps || [];
            const visibleIds = new Set(adminTrapsState.items.map(i => String(i.question_id)));
            for (const id of [...adminTrapsState.selectedIds]) {
                if (!visibleIds.has(id)) adminTrapsState.selectedIds.delete(id);
            }

            renderAdminTrapsList();
        } catch (err) {
            if (err.status === 401) throw err;
            if (statusEl) statusEl.textContent = `Eroare: ${err.message || 'Nu s-au putut încărca datele.'}`;
        }
    }, 'Accesul la Top capcane necesită autentificare administrator.');
};

window.initAdminCommunityTraps = function () {
    const card = document.getElementById('admin-community-traps-card');
    if (!card || card.dataset.bound === '1') return;
    card.dataset.bound = '1';

    ['admin-traps-subject', 'admin-traps-min-attempts', 'admin-traps-filter-mode', 'admin-traps-limit']
        .forEach(id => {
            document.getElementById(id)?.addEventListener('change', () => loadAdminCommunityTraps());
        });

    document.getElementById('admin-traps-refresh')?.addEventListener('click', () => loadAdminCommunityTraps());

    document.getElementById('admin-traps-clear-selected')?.addEventListener('click', () => {
        adminTrapsState.selectedIds.clear();
        renderAdminTrapsList();
    });

    document.getElementById('admin-traps-copy-selected')?.addEventListener('click', async e => {
        const btn = e.currentTarget;
        const selectedItems = adminTrapsState.items.filter(i =>
            adminTrapsState.selectedIds.has(String(i.question_id))
        );
        if (!selectedItems.length) return;

        await copyTextToClipboard(formatTrapsForCaseStudy(selectedItems));
        const original = btn.textContent;
        btn.textContent = `Copiat (${selectedItems.length} grile)!`;
        if (typeof showToast === 'function') {
            showToast(`Copiate ${selectedItems.length} grile în format pentru speță.`, 'success');
        }
        setTimeout(() => { btn.textContent = original; }, 1800);
    });

    document.getElementById('admin-traps-list')?.addEventListener('change', e => {
        const cb = e.target.closest('.admin-trap-select');
        if (!cb) return;
        const id = cb.dataset.id;
        if (cb.checked) adminTrapsState.selectedIds.add(id);
        else adminTrapsState.selectedIds.delete(id);
        updateAdminTrapsBulkBar();
    });

    document.getElementById('admin-traps-list')?.addEventListener('click', async e => {
        const btn = e.target.closest('.admin-trap-copy-one');
        if (!btn) return;
        const item = adminTrapsState.items.find(i => String(i.question_id) === btn.dataset.id);
        if (!item) return;

        await copyTextToClipboard(formatTrapsForCaseStudy([item]));
        const original = btn.innerHTML;
        btn.textContent = 'Copiat!';
        if (typeof showToast === 'function') {
            showToast('Grila a fost copiată în format pentru speță.', 'success');
        }
        setTimeout(() => { btn.innerHTML = original; }, 1500);
    });
};

// 14. UTILITARE & PORNIRE
// =========================================================================
function shuffleArray(array) {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
}

function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m]));
}

window.addEventListener('DOMContentLoaded', () => {
    applySavedCfgPrefs();
    applyQuizTextSize();
    applySubjectCatalog(DEFAULT_SUBJECT_CATALOG);
    initAdminCommunityTraps();
    fetchData();
});
