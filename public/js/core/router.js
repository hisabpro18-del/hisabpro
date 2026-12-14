// Pages register themselves: HP.page('/products', { title, perm, render(el, params, query) → cleanup? }).
// Paths may hold parameters: '/admin/clients/:id'. Links with data-link navigate without reloading.
(function () {
    'use strict';
    const pages = [];
    HP.page = (path, def) => {
        const keys = [];
        const re = new RegExp('^' + path.replace(/:[a-zA-Z]+/g, m => { keys.push(m.slice(1)); return '([^/]+)'; }) + '/?$');
        pages.push({ path, re, keys, def });
    };
    const match = path => {
        for (const p of pages) {
            const m = path.match(p.re);
            if (m) return { ...p, params: Object.fromEntries(p.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
        }
        return null;
    };

    let cleanup = null, seq = 0;
    function navigate(path, { replace } = {}) {
        if (path === location.pathname + location.search && !replace) return render();
        // prev (the phone app's back arrow) only on a new entry; a replace keeps the entry's own state
        if (replace) history.replaceState(history.state, '', path); else history.pushState({ prev: current }, '', path);
        render();
    }
    async function render() {
        if (typeof cleanup === 'function') { try { cleanup(); } catch { } }
        cleanup = null;
        const my = ++seq;
        HP.ui.closeMenus();
        if (!HP.session) return;
        const path = location.pathname;
        const m = match(path);
        if (!m) {
            if (path !== HP.app.home() && match(HP.app.home())) return navigate(HP.app.home(), { replace: true });
            HP.shell.render(path);
            const el0 = document.getElementById('page');
            el0.innerHTML = String(HP.html`<div class="card card-pad text-sm text-muted">This page is not available.</div>`);
            return;
        }
        const def = m.def;
        const s = HP.session;
        // the phone app shows only its own ledger screens (pages/mobile.js); the full app never shows them
        if (!!(HP.mobile && HP.mobile.on()) !== !!def.mobile) return navigate(HP.app.home(), { replace: true });
        const allowed = def.super ? s.role === 'SUPER_ADMIN' : (s.role !== 'SUPER_ADMIN' || s.impersonatedBy || s.tenantId)
            && (!def.perm || [].concat(def.perm).some(k => Perms.has(s, k)));
        if (!allowed) {
            // an address typed or bookmarked for a screen this user may not open: say so (never show the screen; the
            // server refuses its data too). The super admin outside a workspace goes back to administration.
            if (def.super || s.role === 'SUPER_ADMIN') return navigate(HP.app.home(), { replace: true });
            HP.shell.render(path);
            document.title = `${HP.t('No access')} · ${s.tenant ? s.tenant.name : 'HisabPro'}`;
            const home = HP.app.home();
            document.getElementById('page').innerHTML = String(HP.html`<div class="card card-pad mx-auto mt-10 max-w-lg text-center">
                <div class="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-bad-soft text-bad">${HP.icon('lock', 'w-6 h-6')}</div>
                <div class="text-lg font-semibold">${HP.t('You do not have access to this page')}</div>
                <p class="mt-1 text-sm text-muted">${HP.t('Ask the shop owner (admin) to give you this permission in Administration → Users.')}</p>
                ${home !== path ? HP.html`<a href="${home}" data-link class="btn btn-primary mt-5">${HP.t('Go to my start page')}</a>` : ''}</div>`);
            return;
        }
        HP.shell.render(path, def);
        document.title = `${HP.t(def.title)} · ${s.tenant ? s.tenant.name : 'HisabPro'}`;
        // a fresh element per page, so listeners a page attached never pile up on the next one
        const old = document.getElementById('page');
        const el = old.cloneNode(false);
        old.replaceWith(el);
        el.innerHTML = String(HP.ui.loading());
        try {
            const c = await def.render(el, m.params, Object.fromEntries(new URLSearchParams(location.search)));
            // the user moved on while this page was still loading: tidy it up now, never over the newer page's cleanup
            if (my !== seq) { if (typeof c === 'function') { try { c(); } catch { } } return; }
            cleanup = c;
        } catch (e) {
            console.error(e);
            el.innerHTML = String(HP.html`<div class="card card-pad text-sm text-rose-600">${e.message}</div>`);
        }
    }
    // the address the user is on (kept up to date when pages change it themselves with history.replaceState)
    let current = location.pathname + location.search, currentState = history.state;
    for (const fn of ['pushState', 'replaceState']) {
        const orig = history[fn].bind(history);
        history[fn] = (...a) => { const r = orig(...a); current = location.pathname + location.search; currentState = a[0]; return r; };
    }
    window.addEventListener('popstate', () => {
        // back with a dialog open closes the dialog and stays on the page (Android back button, browser back)
        if (HP.ui.backPressed && HP.ui.backPressed()) { history.pushState(currentState, '', current); return; }
        current = location.pathname + location.search; currentState = history.state;
        render();
    });
    document.addEventListener('click', e => {
        const a = e.target.closest('a[data-link]');
        if (!a || e.ctrlKey || e.metaKey || e.shiftKey || a.target) return;
        e.preventDefault();
        navigate(a.getAttribute('href'));
    });
    HP.router = { navigate, render, match };
})();
