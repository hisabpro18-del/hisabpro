// Administration → Users: the shop owner (and anyone given "User management") adds staff, sets each one's role and
// permissions module by module, switches a user off (signed out at once) or resets a password; and reads the
// approvals log (every admin-password approval at the counter: who asked, who approved, when and why).
// The rules are kept by the server (src/services/staff-users.js): nobody changes their own access, the shop keeps an
// owner, a manager cannot give what they do not have. Users sync down to the Windows PCs, so they change on the web.
const { html, raw, icon, api, ui, fmt, t } = HP;

const AVATAR = ['bg-violet-500', 'bg-indigo-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-sky-500'];
const initials = u => (u.name || u.email || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const ROLE_ROWS = [['OWNER', 'Admins', '#7c3aed'], ['MANAGER', 'Managers', '#6366f1'], ['CASHIER', 'Cashiers', '#10b981']];
const ROLE_HELP = { OWNER: 'Full control of every module', MANAGER: 'Only the permissions ticked below', CASHIER: 'Sale, billing and own sales; more only if ticked' };
const userAvatar = u => (u.photoUrl
    ? html`<img src="${u.photoUrl}" alt="" class="h-10 w-10 shrink-0 rounded-full border border-line object-cover">`
    : html`<span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white ${AVATAR[(u.email || '').length % AVATAR.length]}">${initials(u)}</span>`);
const onPc = () => !!(HP.app.desktop && HP.app.desktop());
const PC_NOTE = 'Users are added and changed on the web (HisabPro online). This PC receives the changes with the next sync.';

// the permission editor: every module with its actions; keys this user may not hand out stay greyed
function matrix(role, perms, canGive) {
    const give = new Set(canGive);
    if (role === 'OWNER') return html`<div class="rounded-xl border border-line bg-surface-2 p-4 text-sm text-muted">${icon('shield', 'w-4 h-4 inline')} ${t('An owner (admin) always has every permission.')}</div>`;
    return html`<div class="grid gap-3 sm:grid-cols-2">${Perms.GROUPS.map(g => {
        const keys = g.keys.filter(([k]) => give.has(k) || perms.has(k));
        if (!keys.length) return '';
        return html`<div class="rounded-xl border border-line p-3">
          <div class="mb-1 flex items-center justify-between gap-2"><div class="eyebrow">${t(g.label)}</div>
            <button type="button" class="text-xs text-accent hover:underline" data-group-all="${g.id}">${t('All')}</button></div>
          ${keys.map(([k, l]) => html`<label class="flex items-center justify-between gap-3 py-1 text-sm ${give.has(k) ? 'cursor-pointer' : 'opacity-60'}"><span>${t(l)}</span>
            <input type="checkbox" class="check" data-perm="${k}" data-group="${g.id}" ${perms.has(k) ? raw('checked') : ''} ${give.has(k) ? '' : raw('disabled')}></label>`)}</div>`;
    })}</div>`;
}

function userDrawer(d, user, onDone) {
    const editing = !!user;
    let role = (user && user.role) || 'CASHIER';
    const perms = new Set((user && user.permissions) || Perms.PRESETS[role]);
    const roles = Perms.ROLES.filter(r => r !== 'OWNER' || d.isOwner || (user && user.role === 'OWNER'));
    ui.formDrawer({
        title: editing ? t('Edit user') : t('Add New User'), subtitle: editing ? user.email : t('Start from the role, then tick exactly what this person may do.'), wide: true,
        submit: editing ? t('Update User') : t('Create User'),
        body: html`<div class="grid grid-cols-12 gap-4">
            ${ui.field({ label: 'Full Name', name: 'name', value: user ? user.name : '', required: true, half: true })}
            ${ui.field({ label: 'Email (login)', name: 'email', type: 'email', value: user ? user.email : '', required: true, half: true, attr: { autocomplete: 'off' } })}
            ${editing ? '' : ui.field({ label: 'Temporary password', name: 'password', type: 'text', required: true, half: true, help: 'At least 8 characters. They choose their own at the first sign-in.', attr: { autocomplete: 'off' } })}
            ${ui.field({ label: 'Role', name: 'role', type: 'select', value: role, half: true, options: roles.map(r => [r, r === 'OWNER' ? t('Owner (admin)') : t(Perms.ROLE_LABEL[r])]), help: t(ROLE_HELP[role]) })}
            ${editing ? ui.field({ label: 'Active', name: 'active', type: 'switch', value: user.active, help: 'Switched off: signed out at once and cannot sign in.' }) : ''}
          </div>
          <div class="mt-6"><div class="font-semibold">${t('Permissions')}</div><p class="mb-3 text-xs text-muted">${t('Everything sensitive is off until you tick it: udhaar ledger and balances, cost prices and profit, stock editing, godowns, purchases, vendors, export, reports, settings and users. Without "Edit sales" or "Cancel / delete sales" the counter asks for the admin password.')}</p>
            <div data-matrix-box>${matrix(role, perms, d.canGive)}</div></div>`,
        onMount(form) {
            const box = form.querySelector('[data-matrix-box]');
            const redraw = () => { box.innerHTML = String(matrix(role, perms, d.canGive)); };
            form.querySelector('[name=role]').addEventListener('change', e => {
                role = e.target.value;
                perms.clear(); (Perms.PRESETS[role] || []).filter(k => d.canGive.includes(k)).forEach(k => perms.add(k));
                const help = e.target.closest('div').querySelector('.help'); if (help) help.textContent = t(ROLE_HELP[role]);
                redraw();
            });
            box.addEventListener('change', e => { const c = e.target.closest('[data-perm]'); if (c) { if (c.checked) perms.add(c.dataset.perm); else perms.delete(c.dataset.perm); } });
            box.addEventListener('click', e => {
                const b = e.target.closest('[data-group-all]');
                if (!b) return;
                const boxes = ui.$$(`[data-group="${b.dataset.groupAll}"]:not([disabled])`, box);
                const on = !boxes.every(c => c.checked);
                boxes.forEach(c => { c.checked = on; if (on) perms.add(c.dataset.perm); else perms.delete(c.dataset.perm); });
            });
        },
        async onSubmit(v, dr) {
            const permissions = [...perms];
            if (editing) await api.patch(`/api/settings/users/${user.id}`, { name: v.name, email: v.email, role: v.role, permissions, active: v.active });
            else await api.post('/api/settings/users', { name: v.name, email: v.email, password: v.password, role: v.role, permissions });
            dr.close(); ui.toast(editing ? t('User updated') : t('User created')); onDone();
        },
    });
}

function resetDrawer(u, onDone) {
    ui.formDrawer({
        title: t('Reset password'), subtitle: u.email, submit: t('Reset'),
        body: ui.grid(ui.field({ label: 'New temporary password', name: 'password', required: true, attr: { autocomplete: 'off' }, help: 'They must change it at the next sign-in. Signs them out everywhere and unlocks the account.' })),
        async onSubmit(v, dr) { await api.post(`/api/settings/users/${u.id}/reset-password`, v); dr.close(); ui.toast(t('Password reset')); onDone(); },
    });
}

const summary = u => (u.role === 'OWNER' ? html`<span class="text-sm">${t('Everything')}</span>`
    : html`<span class="text-sm">${u.permissions.length} / ${Perms.ALL.length}</span><div class="max-w-[220px] truncate text-xs text-muted" title="${u.permissions.map(k => labelOf(k)).join(', ')}">${u.permissions.map(k => labelOf(k)).join(' · ') || t('Nothing ticked')}</div>`);
const labelOf = k => { for (const g of Perms.GROUPS) for (const [key, l] of g.keys) if (key === k) return t(l); return k; };

async function usersTab(box, rerender) {
    const d = await api.get('/api/settings/users');
    const charts = [];
    let q = '';
    const total = d.users.filter(u => u.active).length;
    const pc = onPc();
    const rows = () => {
        const list = d.users.filter(u => !q || `${u.name} ${u.email}`.toLowerCase().includes(q));
        if (!list.length) return html`<tr><td colspan="6" class="py-10 text-center text-sm text-muted">${t('No users match.')}</td></tr>`;
        return html`${list.map(u => html`<tr class="${u.active ? '' : 'opacity-60'}">
            <td><div class="flex items-center gap-3">${userAvatar(u)}
              <div class="min-w-0"><div class="font-medium">${u.name || '—'} ${u.self ? ui.badge(t('You'), 'accent', false) : ''}</div><div class="truncate text-xs text-muted">${u.email}</div></div></div></td>
            <td class="whitespace-nowrap">${ui.badge(u.role === 'OWNER' ? t('Owner') : t(u.roleLabel), u.role === 'OWNER' ? 'accent' : u.role === 'MANAGER' ? 'good' : 'gray', false)}</td>
            <td>${summary(u)}</td>
            <td><div class="flex flex-col items-start gap-1 whitespace-nowrap">${u.active ? ui.badge(t('Active'), 'good') : ui.badge(t('Off'), 'bad')} ${u.locked ? ui.badge(t('Locked'), 'warn') : ''} ${u.mustChangePassword ? ui.badge(t('Temp. password'), 'gray', false) : ''} ${u.totpOn ? ui.badge(t('2-step'), 'good', false) : ''}</div></td>
            <td class="whitespace-nowrap">${u.lastLoginAt ? fmt.dateTime(u.lastLoginAt) : html`<span class="text-muted">${t('Never')}</span>`}</td>
            <td><div class="flex justify-end gap-1 whitespace-nowrap">${u.self ? html`<a href="/profile" data-link class="btn btn-sm btn-ghost">${icon('user')}${t('My Profile')}</a>`
                : !u.canTouch || pc ? '' : html`<button class="btn btn-sm btn-ghost" data-edit="${u.id}">${icon('edit')}${t('Edit')}</button><button class="btn btn-sm btn-ghost" data-reset="${u.id}" title="${t('Reset password')}" aria-label="${t('Reset password')}">${icon('lock')}</button>
                  <button class="btn btn-sm btn-ghost ${u.active ? 'text-rose-600' : 'text-emerald-600'}" data-toggle="${u.id}" title="${u.active ? t('Switch off') : t('Switch on')}" aria-label="${u.active ? t('Switch off') : t('Switch on')}">${icon(u.active ? 'eyeOff' : 'check')}</button>`}</div></td></tr>`)}`;
    };
    const roleRows = ROLE_ROWS.filter(([k]) => d.roles[k] || k === 'OWNER');
    const lim = d.limit && d.limit.limit ? html`<span class="text-sm text-muted">${d.limit.used} / ${d.limit.limit} ${t('users in your plan')}</span>` : '';
    ui.mount(box, html`<div class="grid gap-6 lg:grid-cols-2">
        <div class="card card-pad"><div class="font-semibold">${t('Staff Role Distribution')}</div><div class="mt-0.5 text-xs text-muted">${t('Active admins, managers, and cashiers')}</div>
          <div class="mt-4 flex flex-wrap items-center gap-8" style="min-height:200px"><div class="relative h-[160px] w-[160px] shrink-0"><canvas data-roles aria-label="Users by role"></canvas>
            <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center"><span class="text-2xl font-bold">${total}</span><span class="text-[10px] font-semibold tracking-wider text-muted">${t('ACTIVE')}</span></div></div>
            <div class="min-w-0 flex-1 space-y-3">${roleRows.map(([k, l, c]) => html`<div class="flex items-center gap-3 text-sm"><span class="h-2.5 w-2.5 rounded-full" style="background:${c}"></span><span class="flex-1">${t(l)}</span><span class="font-semibold">${d.roles[k] || 0}</span></div>`)}</div></div></div>
        <div class="card card-pad"><div class="font-semibold">${t('System Activity')}</div><div class="mt-0.5 text-xs text-muted">${t('Sign-ins and sales recorded over the past week')}</div>
          <div class="relative mt-4 h-[200px]"><canvas data-activity aria-label="Sign-ins and sales per day"></canvas></div></div>
      </div>
      <div class="card mt-6">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4"><input class="input max-w-md" placeholder="${t('Search users…')}" data-q aria-label="Search users">
          <div class="flex items-center gap-3">${lim}${pc ? html`<span class="flex items-center gap-2 text-sm text-muted">${icon('info', 'w-4 h-4')}${t(PC_NOTE)}</span>` : html`<button class="btn btn-primary" data-add>${icon('userPlus')}${t('Add New User')}</button>`}</div></div>
        <div class="overflow-x-auto thin-scroll"><table class="tbl"><thead><tr><th>${t('USER')}</th><th>${t('ROLE')}</th><th>${t('PERMISSIONS')}</th><th>${t('STATUS')}</th><th>${t('LAST SIGN-IN')}</th><th></th></tr></thead><tbody data-rows>${rows()}</tbody></table></div>
      </div>`);
    const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`; };
    charts.push(ui.chart(box.querySelector('[data-roles]'), {
        type: 'doughnut',
        data: { labels: roleRows.map(r => t(r[1])), datasets: [{ data: roleRows.map(r => d.roles[r[0]] || 0), backgroundColor: roleRows.map(r => r[2]), borderColor: ui.css('--color-surface'), borderWidth: 3 }] },
        options: { responsive: true, maintainAspectRatio: false, cutout: '70%', plugins: { legend: { display: false } } },
    }));
    charts.push(ui.chart(box.querySelector('[data-activity]'), {
        type: 'line',
        data: { labels: d.activity.map(a => a.label), datasets: [
            { label: t('Sign-ins'), data: d.activity.map(a => a.signIns), borderColor: '#6366f1', borderWidth: 2, tension: 0.4, pointRadius: 0, pointHoverRadius: 4, fill: true,
                backgroundColor: c => { const a = c.chart.chartArea; if (!a) return rgba('#6366f1', 0.2); const g = c.chart.ctx.createLinearGradient(0, a.top, 0, a.bottom); g.addColorStop(0, rgba('#6366f1', 0.35)); g.addColorStop(1, rgba('#6366f1', 0.02)); return g; } },
            { label: t('Sales'), data: d.activity.map(a => a.sales), borderColor: '#10b981', borderWidth: 2, tension: 0.4, pointRadius: 0, pointHoverRadius: 4, fill: false },
        ] },
        options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, plugins: { legend: { display: true, labels: { usePointStyle: true, boxWidth: 8 } } },
            scales: { x: { grid: { display: false }, border: { display: false } }, y: { beginAtZero: true, grid: { color: ui.css('--color-line') }, border: { display: false, dash: [4, 4] }, ticks: { precision: 0, maxTicksLimit: 5 } } } },
    }));
    const find = id => d.users.find(u => u.id === id);
    ui.on(box, 'input', '[data-q]', (e, i) => { q = i.value.trim().toLowerCase(); const tb = box.querySelector('[data-rows]'); tb.innerHTML = String(rows()); ui.repage(tb); });
    ui.on(box, 'click', '[data-add]', () => userDrawer(d, null, rerender));
    ui.on(box, 'click', '[data-edit]', (e, b) => userDrawer(d, find(b.dataset.edit), rerender));
    ui.on(box, 'click', '[data-reset]', (e, b) => resetDrawer(find(b.dataset.reset), rerender));
    ui.on(box, 'click', '[data-toggle]', async (e, b) => {
        const u = find(b.dataset.toggle);
        if (u.active && !(await ui.confirm({ title: `${t('Switch off')} ${u.name || u.email}?`, message: t('They are signed out at once (web, phone and shop PCs at their next sync) and cannot sign in until switched on again.'), ok: t('Switch off'), danger: true }))) return;
        try { await api.patch(`/api/settings/users/${u.id}`, { active: !u.active }); ui.toast(u.active ? t('User switched off') : t('User switched on')); rerender(); } catch (err) { ui.fail(err); }
    });
    return () => charts.forEach(c => { try { c && c.destroy(); } catch { } });
}

async function approvalsTab(box, users) {
    const today = fmt.ymd(new Date());
    const f = { from: fmt.ymd(new Date(Date.now() - 29 * 86400000)), to: today, status: '', kind: '', userId: '' };
    const KINDS = [['', 'All actions'], ['SALE_EDIT', 'Edit a bill'], ['SALE_CANCEL', 'Cancel a bill'], ['DISCOUNT', 'Discount above the limit'], ['REFUND', 'Return / refund']];
    const draw = async () => {
        const list = box.querySelector('[data-list]');
        list.innerHTML = String(ui.loading());
        let d;
        try { d = await api.get('/api/settings/users/approvals', f); } catch (err) { list.innerHTML = ''; return ui.fail(err); }
        box.querySelector('[data-counts]').innerHTML = String(html`${ui.badge(`${d.counts.granted} ${t('approved')}`, 'good', false)} ${d.counts.failed ? ui.badge(`${d.counts.failed} ${t('wrong password')}`, 'bad', false) : ''}`);
        ui.mount(list, ui.table({
            rows: d.rows, empty: { iconName: 'shield', title: t('No approvals in these dates'), text: t('When a cashier edits or cancels a bill, gives a bigger discount or does a return with the admin password, it is listed here.') },
            columns: [
                { label: t('Date & time'), render: r => html`<div class="whitespace-nowrap">${fmt.dateTime(r.at)}</div>${r.onPc ? html`<div class="text-xs text-muted">${t('Shop PC')}</div>` : ''}` },
                { label: t('Action'), render: r => html`<div class="font-medium">${t(r.label)}</div>${r.ref ? html`<div class="text-xs text-muted">${r.ref}</div>` : ''}` },
                { label: t('Requested by'), render: r => r.requestedBy || '—' },
                { label: t('Approved by'), render: r => (r.granted ? r.approvedBy || '—' : html`<span class="text-muted">—</span>`) },
                { label: t('Reason'), render: r => html`<div class="max-w-xs text-sm">${r.reason || html`<span class="text-muted">—</span>`}</div>` },
                { label: t('Result'), render: r => (r.granted ? ui.badge(t('Approved'), 'good') : ui.badge(t('Wrong password'), 'bad')) },
            ],
        }));
    };
    ui.mount(box, html`<div class="card card-pad mb-4"><div class="flex flex-wrap items-end gap-3">
        <div><label class="label">${t('From')}</label><input type="date" class="input" data-f="from" value="${f.from}" max="${today}"></div>
        <div><label class="label">${t('To')}</label><input type="date" class="input" data-f="to" value="${f.to}" max="${today}"></div>
        <div><label class="label">${t('Action')}</label><select class="input" data-f="kind">${KINDS.map(([v, l]) => html`<option value="${v}">${t(l)}</option>`)}</select></div>
        <div><label class="label">${t('Requested by')}</label><select class="input" data-f="userId"><option value="">${t('All users')}</option>${users.map(u => html`<option value="${u.id}">${u.name || u.email}</option>`)}</select></div>
        <div><label class="label">${t('Result')}</label><select class="input" data-f="status"><option value="">${t('All')}</option><option value="granted">${t('Approved')}</option><option value="failed">${t('Wrong password')}</option></select></div>
        <div class="ms-auto flex gap-2" data-counts></div></div></div>
      <div data-list></div>`);
    ui.on(box, 'change', '[data-f]', (e, i) => { f[i.dataset.f] = i.value; draw(); });
    await draw();
}

HP.page('/users', {
    title: 'Users', perm: 'users.manage',
    async render(el, params, query) {
        let tab = query.tab === 'approvals' ? 'approvals' : 'users';
        let cleanup = null;
        const draw = async () => {
            if (typeof cleanup === 'function') { try { cleanup(); } catch { } }
            cleanup = null;
            ui.mount(el, html`${ui.pageHeader({ title: t('Users'), subtitle: t('Add staff, choose exactly what each one may do, and see every admin-password approval.') })}
              <div class="mb-6">${ui.tabs('tab', [['users', t('Users & permissions')], ['approvals', t('Approvals log')]], tab)}</div><div data-tab>${ui.loading()}</div>`);
            const box = el.querySelector('[data-tab]');
            try {
                if (tab === 'users') cleanup = await usersTab(box, () => draw().catch(ui.fail));
                else await approvalsTab(box, (await api.get('/api/settings/users')).users);
            } catch (err) { box.innerHTML = ''; ui.fail(err); }
        };
        ui.on(el, 'click', '[data-tabs] [data-v]', (e, b) => { tab = b.dataset.v; history.replaceState({}, '', `/users${tab === 'approvals' ? '?tab=approvals' : ''}`); draw().catch(ui.fail); });
        await draw();
        return () => { if (typeof cleanup === 'function') { try { cleanup(); } catch { } } };
    },
});
