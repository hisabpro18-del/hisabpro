// Godown Management (full app — the phone has its own stock screens in mobile2-stock.js): godowns and what is kept in
// each, the slip every change makes (80 mm thermal print), and godown reports.
// Stock is never stored: a godown's stock is Σ its stock movements (src/routes/stock.js). Adding, correcting or removing
// stock is always a new IN / OUT slip for the difference — nothing is edited in place, so every change has a slip.
const { html, raw, icon, api, ui, fmt, t } = HP;

// Godown Management is its own permission ("Godown management"): the admin ticks it per user
const VIEW_PERMS = ['godowns.manage'];
const canEdit = () => Perms.has(HP.session, 'godowns.manage');
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }));
const Q = v => fmt.qty(v);
const q3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const num = v => { const n = Number(String(v ?? '').replace(/,/g, '').trim()); return Number.isFinite(n) ? n : NaN; };
const dayText = d => fmt.date(d + 'T12:00:00Z'); // a 'YYYY-MM-DD' day, never shifted by the time zone
const unitsOf = p => [{ unitId: p.baseUnitId || '', name: p.baseUnit || t('unit'), factor: 1 }, ...(p.altUnits || []).map(u => ({ unitId: u.unitId, name: u.name, factor: Number(u.factor) || 1 }))];
const byUnitText = list => (list || []).map(u => `${Q(u.qty)} ${u.unit || ''}`.trim()).join(' · ');
const KIND_LABEL = { IN: 'Stock In', OUT: 'Stock Out', TRANSFER: 'Transfer', TRANSFER_IN: 'Transfer in', TRANSFER_OUT: 'Transfer out' };
const KIND_TONE = { IN: 'good', OUT: 'bad', TRANSFER: 'accent' };
const searchBox = (attr, placeholder, value = '') => html`<div class="relative max-w-md flex-1"><span class="absolute inset-y-0 start-3 flex items-center text-muted">${icon('search')}</span><input class="input ps-9" placeholder="${placeholder}" value="${value}" ${raw(attr)} autocomplete="off"></div>`;
const TF = 'px-4 py-3 border-t border-line'; // a table's total row
const errorBox = e => html`<div class="card card-pad text-sm text-bad">${e.message}</div>`;

// ───────── the slip (80 mm thermal) ─────────
// s: a slip from /api/stock/slips or /api/stock/quick-add — { number, kind, date, location, toLocation, items: [{ name,
// qty, unitName }], destination, sender, biltyNo, note, userName }. A slip read back later lists base units.
function slipHtml(s) {
    const st = (HP.session && HP.session.settings) || {};
    const c = st.company || {};
    const shop = c.name || (HP.session.tenant && HP.session.tenant.name) || '';
    const place = l => (l ? l.name : 'Shop counter');
    const title = s.kind === 'IN' ? 'STOCK IN SLIP' : s.kind === 'OUT' ? 'STOCK OUT SLIP' : 'STOCK TRANSFER SLIP';
    const row = (l, v) => html`<div style="display:flex;justify-content:space-between;gap:8px"><span>${l}</span><span style="text-align:right">${v}</span></div>`;
    const units = {};
    for (const i of s.items || []) units[i.unitName || ''] = q3((units[i.unitName || ''] || 0) + Number(i.qty || 0));
    return html`<div class="receipt w80" style="padding:4px">
        ${shop ? html`<div style="text-align:center;font-weight:700;font-size:15px">${shop}</div>` : ''}
        ${c.address ? html`<div style="text-align:center">${c.address}</div>` : ''}${c.phone ? html`<div style="text-align:center">Tel: ${c.phone}</div>` : ''}
        <div style="text-align:center;font-weight:700;margin-top:4px">${title}</div><hr>
        ${row('Slip No', s.number)}${row('Date', fmt.date(s.date))}${row('Time', fmt.time(s.date))}
        ${s.kind === 'TRANSFER' ? html`${row('From', place(s.location))}${row('To', place(s.toLocation))}` : row('Godown', place(s.location))}
        <hr>
        <div style="display:flex;justify-content:space-between"><span>Product</span><span>Qty</span></div>
        ${(s.items || []).map((i, k) => html`<div style="display:flex;justify-content:space-between;gap:8px;margin-top:3px"><span style="font-weight:700">${k + 1}. ${i.name}</span><span style="white-space:nowrap">${Q(i.qty)} ${i.unitName || ''}</span></div>`)}
        <hr>
        ${row('Items', String((s.items || []).length))}${row('Total qty', Object.entries(units).map(([u, v]) => `${Q(v)} ${u}`.trim()).join(' · '))}
        ${s.destination ? row('Sent to', s.destination) : ''}${s.sender ? row('Sender', s.sender) : ''}${s.biltyNo ? row('Bilty no', s.biltyNo) : ''}
        ${s.note ? html`<div style="margin-top:4px">Remarks: ${s.note}</div>` : ''}
        ${s.userName ? row('By', s.userName) : ''}
        <div style="margin-top:22px;display:flex;justify-content:space-between;gap:16px"><span style="flex:1;border-top:1px solid #000;text-align:center;padding-top:2px">Issued by</span><span style="flex:1;border-top:1px solid #000;text-align:center;padding-top:2px">Received by</span></div>
      </div>`;
}
const printSlip = s => HP.ui.print(slipHtml(s));
// the slip on screen, with Print (right after saving, and from the Slips list)
function showSlip(s, { saved } = {}) {
    const m = ui.modal({
        title: saved ? `${t('Saved')} · ${s.number}` : s.number, subtitle: `${t(KIND_LABEL[s.kind] || s.kind)} · ${fmt.dateTime(s.date)}`, width: 420,
        body: html`<div class="flex justify-center"><div class="rounded-lg border border-line bg-white p-2" data-no-tr>${slipHtml(s)}</div></div>`,
        footer: html`<button class="btn btn-outline" data-close>${t('Close')}</button><button class="btn btn-primary" data-print-slip>${icon('printer')}${t('Print')}</button>`,
    });
    m.el.querySelector('[data-print-slip]').addEventListener('click', () => printSlip(s));
    return m;
}

// save a slip; "not enough stock in this godown" asks first and then saves anyway (force)
async function saveSlip(body) {
    try { return await api.post('/api/stock/slips', body); }
    catch (err) {
        if (!(err.data && err.data.code === 'SHORT')) throw err;
        if (!(await ui.confirm({ title: t('Not enough stock in this godown'), message: `${err.message} ${t('Save anyway? The stock here goes below zero.')}`, ok: t('Save anyway'), danger: true }))) return null;
        return api.post('/api/stock/slips', { ...body, force: true });
    }
}

// ───────── godown setup: add / edit ─────────
function godownForm(g, onSaved) {
    ui.formDrawer({
        title: g ? t('Edit godown') : t('Add godown'), subtitle: g ? g.name : t('A place where stock is kept, apart from the shop counter.'), submit: g ? t('Save') : t('Add godown'),
        body: ui.grid(
            ui.field({ label: 'Godown name', name: 'name', value: g ? g.name : '', required: true, placeholder: 'e.g. Main godown' }),
            ui.field({ label: 'Address', name: 'address', value: g ? g.address : '' }),
            ui.field({ label: 'City', name: 'city', value: g ? g.city : '', half: true }),
            ui.field({ label: 'Contact person', name: 'contact', value: g ? g.contact : '', half: true }),
            ui.field({ label: 'Phone', name: 'phone', value: g ? g.phone : '', half: true }),
            ui.field({ label: 'Notes', name: 'notes', type: 'textarea', rows: 2, value: g ? g.notes : '' }),
            ui.field({ label: 'Active', name: 'active', type: 'switch', value: g ? g.active !== false : true, help: 'An inactive godown keeps its stock and slips but is marked as not in use.' }),
        ),
        async onSubmit(v, d) {
            const body = { kind: 'GODOWN', name: v.name, address: v.address, city: v.city, contact: v.contact, phone: v.phone, notes: v.notes, active: v.active };
            const saved = g ? await api.put('/api/stock/locations/' + g.id, body) : await api.post('/api/stock/locations', body);
            d.close();
            ui.toast(g ? t('Godown saved.') : `${t('Godown added')}: ${saved.name}`);
            await onSaved(saved);
        },
    });
}
async function deleteGodown(g, onDone) {
    if (!(await ui.confirm({ title: t('Delete godown?'), message: `${g.name}: ${t('An empty godown can be deleted. Its slips stay in the Slips list.')}`, ok: t('Delete'), danger: true }))) return;
    try { await api.del('/api/stock/locations/' + g.id); ui.toast(t('Godown deleted.')); await onDone(); }
    catch (e) { ui.toast(e.message, 'error'); } // e.g. "Main still has stock of 3 product(s). Move it out first."
}

// ───────── /godowns: Godowns · Slips · Reports ─────────
const TABS = [['list', 'Godowns'], ['slips', 'Slips'], ['reports', 'Reports']];
HP.page('/godowns', {
    title: 'Godown Management', perm: VIEW_PERMS,
    async render(el, params, query) {
        let tab = TABS.some(x => x[0] === query.tab) ? query.tab : 'list';
        let godowns = await api.get('/api/stock/locations', { kind: 'GODOWN' });
        const setUrl = extra => {
            const sp = new URLSearchParams({ ...(tab === 'list' ? {} : { tab }), ...extra });
            for (const [k, v] of [...sp.entries()]) if (!v) sp.delete(k);
            history.replaceState(history.state, '', '/godowns' + (sp.toString() ? '?' + sp : ''));
        };
        ui.mount(el, html`${ui.pageHeader({
                title: t('Godown Management'), subtitle: t('Godowns, the stock kept in each, their slips and reports.'), iconName: 'building',
                actions: canEdit() ? html`<button class="btn btn-primary" data-add-godown>${icon('plus')}${t('Add godown')}</button>` : '' })}
            <div class="mb-5">${ui.tabs('gtab', TABS.map(([v, l]) => [v, t(l)]), tab)}</div>
            <div data-tab></div>`);
        const box = el.querySelector('[data-tab]');
        let cleanup = null;
        const show = async () => {
            if (cleanup) { cleanup(); cleanup = null; }
            box.innerHTML = String(ui.loading());
            try {
                if (tab === 'list') await listTab(box, { godowns: () => godowns, reloadGodowns });
                else if (tab === 'slips') cleanup = await slipsTab(box, { godowns, query, setUrl });
                else cleanup = await reportsTab(box, { godowns, query, setUrl });
            } catch (e) { ui.mount(box, errorBox(e)); }
        };
        async function reloadGodowns() { godowns = await api.get('/api/stock/locations', { kind: 'GODOWN' }); if (tab === 'list') await show(); }
        ui.on(el, 'click', '[data-tabs=gtab] [data-v]', (e, b) => {
            if (b.dataset.v === tab) return;
            tab = b.dataset.v;
            el.querySelectorAll('[data-tabs=gtab] [data-v]').forEach(x => x.classList.toggle('on', x === b));
            for (const k of Object.keys(query)) delete query[k]; // filters of one tab are not carried to another
            setUrl({});
            show();
        });
        ui.on(el, 'click', '[data-add-godown]', () => godownForm(null, async g => { await reloadGodowns(); HP.router.navigate('/godowns/' + g.id); }));
        await show();
        return () => { if (cleanup) cleanup(); };
    },
});

// the list of godowns: products and total quantity in each, and all of them together
async function listTab(box, { godowns, reloadGodowns }) {
    const rep = await api.get('/api/stock/report', { preset: 'today' });
    const sum = Object.fromEntries(rep.godowns.map(g => [g.locationId, g]));
    const list = godowns();
    const T = rep.totals;
    const edit = canEdit();
    ui.mount(box, html`
        <div class="grid gap-4 sm:grid-cols-3">
          ${ui.statCard({ label: t('Godowns'), value: String(list.length), iconName: 'building', tone: 'accent', sub: list.some(g => g.active === false) ? `${list.filter(g => g.active === false).length} ${t('inactive')}` : '' })}
          ${ui.statCard({ label: t('Products in godowns'), value: String(T.products), iconName: 'package', tone: 'blue' })}
          ${ui.statCard({ label: t('Total quantity'), value: Q(T.quantity), iconName: 'layers', tone: 'good', sub: byUnitText(T.byUnit) })}
        </div>
        <div class="mt-6">${list.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr>
              <th>${t('Godown')}</th><th>${t('City')}</th><th class="!text-right">${t('Products')}</th><th class="!text-right">${t('Total quantity')}</th><th>${t('Status')}</th><th class="!text-right">${t('Actions')}</th></tr></thead>
            <tbody>${list.map(g => {
                const s = sum[g.id] || { products: 0, quantity: 0, byUnit: [] };
                return html`<tr class="cursor-pointer hover:bg-surface-2" data-open="${g.id}">
                  <td><div class="font-medium text-accent">${g.name}</div>${g.address ? html`<div class="text-xs text-muted">${g.address}</div>` : ''}</td>
                  <td>${g.city || '—'}</td><td class="num">${String(s.products)}</td>
                  <td class="num"><div class="font-semibold">${Q(s.quantity)}</div>${s.byUnit.length > 1 || (s.byUnit[0] && s.byUnit[0].unit) ? html`<div class="text-xs text-muted">${byUnitText(s.byUnit)}</div>` : ''}</td>
                  <td>${g.active === false ? ui.badge(t('Inactive'), 'gray') : ui.badge(t('Active'), 'good')}</td>
                  <td class="num whitespace-nowrap">${edit ? html`<button class="btn btn-ghost btn-sm" data-edit="${g.id}" title="${t('Edit')}">${icon('edit', 'w-4 h-4')}</button><button class="btn btn-ghost btn-sm text-bad" data-del="${g.id}" title="${t('Delete')}">${icon('trash', 'w-4 h-4')}</button>` : ''}
                    <a class="btn btn-outline btn-sm" href="/godowns/${g.id}" data-link>${t('View')}</a></td></tr>`;
            })}</tbody>
            <tfoot><tr class="font-semibold"><td class="${TF}" colspan="2">${t('All godowns')} (${list.length})</td><td class="num ${TF}">${String(T.products)}</td><td class="num ${TF}">${Q(T.quantity)}${T.byUnit.length > 1 ? html`<div class="text-xs font-normal text-muted">${byUnitText(T.byUnit)}</div>` : ''}</td><td class="${TF}" colspan="2"></td></tr></tfoot></table></div>
            <p class="mt-2 text-xs text-muted">${t('Products counts the products with stock in the godown. Godown stock is part of the shop\'s total stock.')}</p>`
        : ui.empty({ iconName: 'building', title: t('No godowns yet'), text: t('Add a godown to keep track of the stock kept there.'), action: edit ? html`<button class="btn btn-primary" data-add-godown>${icon('plus')}${t('Add godown')}</button>` : '' })}</div>`);
    const byId = id => list.find(g => g.id === id);
    box.onclick = e => {
        const ed = e.target.closest('[data-edit]'), del = e.target.closest('[data-del]');
        if (ed) { e.stopPropagation(); return godownForm(byId(ed.dataset.edit), reloadGodowns); }
        if (del) { e.stopPropagation(); return deleteGodown(byId(del.dataset.del), reloadGodowns); }
        if (e.target.closest('a[data-link]')) return;
        const row = e.target.closest('[data-open]');
        if (row) HP.router.navigate('/godowns/' + row.dataset.open);
    };
}

// ───────── /godowns/:id — one godown: its products, and every change as a slip ─────────
HP.page('/godowns/:id', {
    title: 'Godown', perm: VIEW_PERMS,
    async render(el, params) {
        const id = params.id;
        let g, data, units = [], q = '';
        const edit = canEdit();
        const load = async () => {
            const [locs, at] = await Promise.all([api.get('/api/stock/locations', { kind: 'GODOWN' }), api.get('/api/stock/at', { at: id })]);
            g = locs.find(l => l.id === id);
            data = at;
        };
        try { await load(); } catch (e) { g = null; }
        if (!g) {
            ui.mount(el, html`<a class="btn btn-ghost mb-4" href="/godowns" data-link>${icon('chevronLeft')}${t('Godowns')}</a>${ui.empty({ iconName: 'building', title: t('Godown not found'), text: t('It may have been deleted.') })}`);
            return;
        }
        if (edit) units = await api.get('/api/inventory/master/units').catch(() => []);
        const here = () => data.products.filter(p => Math.abs(p.stock) > 1e-9);
        const product = pid => data.products.find(p => p.id === pid);
        const draw = () => {
            const list = here();
            const s = q.toLowerCase();
            const rows = list.filter(p => !s || [p.name, p.sku, p.barcode, p.category].some(x => String(x || '').toLowerCase().includes(s)));
            const byU = {};
            for (const p of list) byU[p.baseUnit || ''] = q3((byU[p.baseUnit || ''] || 0) + p.stock);
            const total = q3(list.reduce((a, p) => a + p.stock, 0));
            ui.mount(el, html`
              <a class="btn btn-ghost btn-sm mb-3" href="/godowns" data-link>${icon('chevronLeft', 'w-4 h-4')}${t('Godowns')}</a>
              ${ui.pageHeader({
                  title: g.name, iconName: 'building',
                  subtitle: [g.address, g.city, g.contact, g.phone].filter(Boolean).join(' · ') || t('Godown'),
                  actions: html`${edit ? html`<button class="btn btn-primary" data-add-product>${icon('plus')}${t('Add product')}</button>
                      <button class="btn btn-outline" data-stock-in>${icon('arrowDown')}${t('Add stock')}</button>
                      <button class="btn btn-outline" data-stock-out>${icon('arrowUp')}${t('Stock out')}</button>` : ''}
                    <a class="btn btn-outline" href="/godowns?tab=slips&at=${g.id}" data-link>${icon('receipt')}${t('Slips')}</a>
                    <a class="btn btn-outline" href="/godowns?tab=reports&at=${g.id}" data-link>${icon('chart')}${t('Report')}</a>
                    ${edit ? html`<button class="btn btn-ghost" data-edit-godown title="${t('Edit godown')}">${icon('edit')}</button>` : ''}` })}
              ${g.active === false ? html`<div class="mb-4 rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">${t('This godown is marked inactive.')}</div>` : ''}
              <div class="grid gap-4 sm:grid-cols-2">
                ${ui.statCard({ label: t('Products'), value: String(list.length), iconName: 'package', tone: 'accent' })}
                ${ui.statCard({ label: t('Total quantity'), value: Q(total), iconName: 'layers', tone: 'good', sub: Object.entries(byU).map(([u, v]) => `${Q(v)} ${u}`.trim()).join(' · ') })}
              </div>
              <div class="mt-6 mb-3 flex flex-wrap items-center gap-3">${searchBox('data-q', t('Search product, SKU or barcode'), q)}</div>
              <div data-rows></div>`);
            drawRows(rows);
            const input = el.querySelector('[data-q]');
            input.addEventListener('input', () => { q = input.value.trim(); const s2 = q.toLowerCase(); drawRows(here().filter(p => !s2 || [p.name, p.sku, p.barcode, p.category].some(x => String(x || '').toLowerCase().includes(s2)))); });
        };
        const drawRows = rows => {
            ui.mount(el.querySelector('[data-rows]'), rows.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr>
                  <th>${t('Product')}</th><th>${t('Category')}</th><th class="!text-right">${t('Quantity')}</th><th>${t('Unit')}</th>${edit ? html`<th class="!text-right">${t('Actions')}</th>` : ''}</tr></thead>
                <tbody>${rows.map(p => html`<tr>
                    <td><div class="font-medium">${p.name}</div>${p.sku || p.barcode ? html`<div class="text-xs text-muted">${[p.sku, p.barcode].filter(Boolean).join(' · ')}</div>` : ''}</td>
                    <td>${p.category || '—'}</td>
                    <td class="num"><div class="font-semibold ${p.stock < 0 ? 'text-bad' : ''}">${Q(p.stock)}</div>${(p.altUnits || []).length ? html`<div class="text-xs text-muted">${p.altUnits.map(u => `= ${Q(p.stock * (Number(u.factor) || 1))} ${u.name}`).join(' · ')}</div>` : ''}</td>
                    <td>${p.baseUnit || '—'}</td>
                    ${edit ? html`<td class="num whitespace-nowrap">${p.serial ? html`<span class="text-xs text-muted">${t('Serial / IMEI: use Stock & Price')}</span>` : html`
                      <button class="btn btn-ghost btn-sm text-good" data-in="${p.id}" title="${t('Add stock')}">${icon('plus', 'w-4 h-4')}</button>
                      <button class="btn btn-ghost btn-sm" data-qty="${p.id}" title="${t('Edit quantity')}">${icon('edit', 'w-4 h-4')}</button>
                      <button class="btn btn-ghost btn-sm text-warn" data-out="${p.id}" title="${t('Stock out')}">${icon('minus', 'w-4 h-4')}</button>
                      <button class="btn btn-ghost btn-sm text-bad" data-remove="${p.id}" title="${t('Remove product')}">${icon('trash', 'w-4 h-4')}</button>`}</td>` : ''}</tr>`)}</tbody></table></div>`
                : here().length ? html`<div class="card py-12 text-center text-sm text-muted">${t('Nothing matches.')}</div>`
                : ui.empty({ iconName: 'package', title: t('Nothing is kept here yet'), text: t('Add a product or add stock to this godown.'), action: edit ? html`<button class="btn btn-primary" data-add-product>${icon('plus')}${t('Add product')}</button>` : '' }));
        };
        const reload = async () => { await load(); draw(); };
        const done = async s => { if (s) { showSlip(s, { saved: true }); await reload(); } };
        draw();
        if (!edit) return;
        ui.on(el, 'click', '[data-edit-godown]', () => godownForm(g, async () => reload()));
        ui.on(el, 'click', '[data-add-product]', () => addProductForm({ g, data, units, onDone: done }));
        ui.on(el, 'click', '[data-stock-in]', () => linesForm({ kind: 'IN', g, data, onDone: done }));
        ui.on(el, 'click', '[data-stock-out]', () => linesForm({ kind: 'OUT', g, data, onDone: done }));
        ui.on(el, 'click', '[data-in]', (e, b) => linesForm({ kind: 'IN', g, data, first: product(b.dataset.in), onDone: done }));
        ui.on(el, 'click', '[data-out]', (e, b) => linesForm({ kind: 'OUT', g, data, first: product(b.dataset.out), onDone: done }));
        ui.on(el, 'click', '[data-qty]', (e, b) => quantityForm({ g, p: product(b.dataset.qty), onDone: done }));
        ui.on(el, 'click', '[data-remove]', (e, b) => removeProduct({ g, p: product(b.dataset.remove), onDone: done }));
    },
});

// a product picker over the products list: type a name, SKU or barcode
function pickerSearch(products, g) {
    return async s => {
        const k = s.toLowerCase();
        return products.filter(p => !p.serial && (!k || [p.name, p.sku, p.barcode].some(x => String(x || '').toLowerCase().includes(k))))
            .slice(0, 12).map(p => ({ label: p.name, sub: `${[p.sku, p.category].filter(Boolean).join(' · ')}${p.sku || p.category ? ' · ' : ''}${g.name}: ${Q(p.stock)} ${p.baseUnit || ''}`, p }));
    };
}

// Add product: a product (an existing one, or a new one by name) and its first stock into this godown, in one step
function addProductForm({ g, data, units, onDone }) {
    let picked = null, ac = null;
    const unitOpts = p => (p ? unitsOf(p).map(u => [u.unitId, u.name]) : [['', '—'], ...units.map(u => [u.id, u.shortCode || u.name])]);
    ui.formDrawer({
        title: t('Add product'), subtitle: g.name, submit: t('Save & make slip'),
        onClose: () => ac && ac.destroy(),
        body: html`<div class="grid grid-cols-12 gap-4">
            <div class="col-span-12"><label class="label">${t('Product name')}<span class="text-rose-500"> *</span></label><input class="input" data-pname placeholder="${t('Type to find a product, or a new name to add one')}" autocomplete="off" autofocus>
              <p class="help" data-phelp>${t('A new name makes a new product.')}</p></div>
            ${ui.field({ label: 'Quantity', name: 'qty', type: 'number', required: true, half: true, attr: { step: 'any', min: '0' } })}
            <div class="col-span-12 sm:col-span-6"><label class="label">${t('Unit')}</label><select class="input" name="unitId" data-unit></select></div>
            <div class="col-span-12 grid grid-cols-12 gap-4" data-newonly>
              ${Perms.has(HP.session, 'cost.view') ? ui.field({ label: 'Purchase rate', name: 'cost', money: true, half: true }) : ''}
              ${ui.field({ label: 'Sale price', name: 'retailPrice', money: true, half: true })}</div>
            ${ui.field({ label: 'Sender / vendor', name: 'sender', placeholder: 'optional' })}
            ${ui.field({ label: 'Remarks', name: 'note', placeholder: 'optional' })}</div>`,
        onMount(form) {
            const input = form.querySelector('[data-pname]'), unit = form.querySelector('[data-unit]'), help = form.querySelector('[data-phelp]'), newOnly = form.querySelector('[data-newonly]');
            const fill = () => {
                const ctn = units.find(u => u.shortCode === 'Ctn');
                unit.innerHTML = String(html`${unitOpts(picked).map(([v, l]) => html`<option value="${v}" ${!picked && ctn && v === ctn.id ? raw('selected') : ''}>${l}</option>`)}`);
                newOnly.classList.toggle('hidden', !!picked);
                help.textContent = picked ? `${t('Existing product')} · ${g.name}: ${Q(picked.stock)} ${picked.baseUnit || ''}` : t('A new name makes a new product.');
            };
            fill();
            ac = ui.autocomplete(input, { search: pickerSearch(data.products, g), onPick: it => { picked = it.p; input.value = it.p.name; fill(); form.querySelector('[name=qty]').focus(); } });
            input.addEventListener('input', () => { if (picked && input.value.trim() !== picked.name) { picked = null; fill(); } });
        },
        async onSubmit(v, d, form) {
            const name = form.querySelector('[data-pname]').value.trim();
            const qty = num(v.qty);
            if (!name) throw new Error(t('Type the product name.'));
            if (!(qty > 0)) throw new Error(t('Type the quantity.'));
            const body = { locationId: g.id, qty, unitId: v.unitId || null, sender: v.sender, note: v.note, clientId: uuid(),
                ...(picked ? { productId: picked.id } : { product: { name, baseUnitId: v.unitId || null, cost: v.cost, retailPrice: v.retailPrice } }) };
            const r = await api.post('/api/stock/quick-add', body);
            d.close();
            ui.toast(`${r.created ? t('New product') + ' · ' : ''}${r.product.name}: +${Q(r.slip.items[0].qty)} ${r.slip.items[0].unitName || ''}`);
            await onDone(r.slip);
        },
    });
}

// Add stock (IN) or Stock out (OUT): one or more products of this godown, each in its own unit; stock out needs a reason
function linesForm({ kind, g, data, first, onDone }) {
    const out = kind === 'OUT';
    const lines = []; // { p, qty, unitId }
    let ac = null;
    if (first && !first.serial) lines.push({ p: first, qty: '', unitId: first.baseUnitId || '' });
    const choices = out ? data.products.filter(p => Math.abs(p.stock) > 1e-9) : data.products;
    ui.formDrawer({
        title: out ? t('Stock out') : t('Add stock'), subtitle: g.name, wide: true, submit: t('Save & make slip'),
        onClose: () => ac && ac.destroy(),
        body: html`<div class="grid grid-cols-12 gap-4">
            <div class="col-span-12"><label class="label">${t('Add a product')}</label><input class="input" data-pick placeholder="${t('Type a product name, SKU or barcode')}" autocomplete="off" ${first ? '' : raw('autofocus')}></div>
            <div class="col-span-12" data-lines></div>
            ${out ? ui.field({ label: 'Reason / remarks', name: 'note', required: true, placeholder: 'e.g. Sent to Lahore branch · Damaged', help: 'Required: why the stock is going out.' })
                : ui.field({ label: 'Sender / vendor', name: 'sender', half: true, placeholder: 'optional' })}
            ${out ? ui.field({ label: 'Sent to', name: 'destination', half: true, placeholder: 'optional' }) : ui.field({ label: 'Remarks', name: 'note', half: true, placeholder: 'optional' })}
            ${out ? ui.field({ label: 'Bilty / receipt no', name: 'biltyNo', half: true, placeholder: 'optional' }) : ''}</div>`,
        onMount(form) {
            const box = form.querySelector('[data-lines]');
            const read = () => {
                box.querySelectorAll('[data-lq]').forEach(i => { lines[+i.dataset.lq].qty = i.value; });
                box.querySelectorAll('[data-lu]').forEach(s => { lines[+s.dataset.lu].unitId = s.value; });
            };
            const draw = () => {
                box.innerHTML = String(lines.length ? html`<div class="overflow-x-auto rounded-xl border border-line"><table class="tbl" data-nopage><thead><tr><th>${t('Product')}</th><th class="!text-right">${t('In godown')}</th><th>${t('Quantity')}</th><th>${t('Unit')}</th><th></th></tr></thead>
                    <tbody>${lines.map((l, i) => html`<tr><td class="font-medium">${l.p.name}</td><td class="num text-muted">${Q(l.p.stock)} ${l.p.baseUnit || ''}</td>
                      <td><input class="input !h-9 w-28" type="number" step="any" min="0" inputmode="decimal" value="${l.qty}" data-lq="${i}" aria-label="${t('Quantity')}: ${l.p.name}"></td>
                      <td>${unitsOf(l.p).length > 1 ? html`<select class="input !h-9 w-24" data-lu="${i}">${unitsOf(l.p).map(u => html`<option value="${u.unitId}" ${(u.unitId || '') === (l.unitId || '') ? raw('selected') : ''}>${u.name}</option>`)}</select>` : html`<span class="text-sm text-muted">${l.p.baseUnit || ''}</span>`}</td>
                      <td class="num"><button type="button" class="btn btn-ghost btn-sm text-bad" data-rm="${i}" aria-label="${t('Remove')}">${icon('x', 'w-4 h-4')}</button></td></tr>`)}</tbody></table></div>`
                    : html`<div class="rounded-xl border border-dashed border-line py-6 text-center text-sm text-muted">${out ? t('Pick the products going out.') : t('Pick the products coming in.')}</div>`);
            };
            draw();
            box.addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (b) { read(); lines.splice(+b.dataset.rm, 1); draw(); } });
            box.addEventListener('input', read);
            box.addEventListener('change', read);
            const input = form.querySelector('[data-pick]');
            ac = ui.autocomplete(input, {
                search: pickerSearch(choices, g),
                onPick: it => {
                    read();
                    let i = lines.findIndex(l => l.p.id === it.p.id);
                    if (i < 0) { lines.push({ p: it.p, qty: '', unitId: it.p.baseUnitId || '' }); i = lines.length - 1; }
                    draw(); input.value = '';
                    const q = box.querySelector(`[data-lq="${i}"]`); if (q) q.focus();
                },
            });
            if (first) setTimeout(() => { const q = box.querySelector('[data-lq="0"]'); if (q) q.focus(); }, 60);
            form._read = read;
        },
        async onSubmit(v, d, form) {
            form._read();
            if (!lines.length) throw new Error(t('Add at least one product.'));
            const bad = lines.find(l => !(num(l.qty) > 0));
            if (bad) throw new Error(`${t('Type the quantity')}: ${bad.p.name}`);
            const body = { kind, locationId: g.id, items: lines.map(l => ({ productId: l.p.id, qty: num(l.qty), unitId: l.unitId || null })), note: v.note, clientId: uuid(),
                ...(out ? { destination: v.destination, biltyNo: v.biltyNo } : { sender: v.sender }) };
            const s = await saveSlip(body);
            if (!s) return;
            d.close();
            ui.toast(`${s.number} ${t('saved')}`);
            await onDone(s);
        },
    });
}

// Edit quantity: type what is really there; the difference is saved as an IN or OUT slip
function quantityForm({ g, p, onDone }) {
    const unit = p.baseUnit || '';
    ui.formDrawer({
        title: t('Edit quantity'), subtitle: `${p.name} · ${g.name}`, submit: t('Save & make slip'),
        body: html`<div class="mb-4 rounded-xl border border-line p-3"><div class="text-xs text-muted">${t('Now in this godown')}</div><div class="text-2xl font-bold">${Q(p.stock)} <span class="text-base font-normal text-muted">${unit}</span></div></div>
            ${ui.grid(
                ui.field({ label: `${t('Correct quantity')}${unit ? ` (${unit})` : ''}`, name: 'qty', type: 'number', value: p.stock, required: true, attr: { step: 'any', min: '0', autofocus: true }, help: 'The difference is saved as a Stock In or Stock Out slip.' }),
                ui.field({ label: 'Reason', name: 'reason', placeholder: 'optional' }),
            )}`,
        async onSubmit(v, d) {
            const want = num(v.qty);
            if (!(want >= 0)) throw new Error(t('Type the quantity.'));
            const diff = q3(want - p.stock);
            if (Math.abs(diff) < 0.0005) throw new Error(t('The quantity is the same as now.'));
            // stored as written (English), like the phone's slips, so the note reads the same in every language
            const note = [`Quantity corrected (was ${Q(p.stock)}${unit ? ' ' + unit : ''})`, v.reason].filter(Boolean).join(' · ');
            const s = await saveSlip({ kind: diff > 0 ? 'IN' : 'OUT', locationId: g.id, items: [{ productId: p.id, qty: Math.abs(diff), unitId: p.baseUnitId || null }], note, clientId: uuid() });
            if (!s) return;
            d.close();
            ui.toast(`${p.name}: ${Q(p.stock)} → ${Q(want)} ${unit}`);
            await onDone(s);
        },
    });
}

// Remove product: all of its stock here goes out on an OUT slip (it then no longer shows in this godown)
async function removeProduct({ g, p, onDone }) {
    const unit = p.baseUnit || '';
    if (!(await ui.confirm({ title: t('Remove product from godown?'), message: `${p.name}: ${Q(p.stock)} ${unit} — ${t('a Stock Out slip is made for all of it.')}`, ok: t('Remove'), danger: true }))) return;
    try {
        const s = await saveSlip({ kind: p.stock > 0 ? 'OUT' : 'IN', locationId: g.id, items: [{ productId: p.id, qty: Math.abs(p.stock), unitId: p.baseUnitId || null }], note: 'Removed from godown', clientId: uuid() });
        if (s) { ui.toast(`${p.name} ${t('removed from')} ${g.name}`); await onDone(s); }
    } catch (e) { ui.toast(e.message, 'error'); }
}

// ───────── Slips tab: every slip of the godowns, with filters and reprint ─────────
async function slipsTab(box, { godowns, query, setUrl }) {
    const today = fmt.ymd();
    const f = {
        at: godowns.some(g => g.id === query.at) ? query.at : '',
        kind: ['IN', 'OUT', 'TRANSFER'].includes(query.kind) ? query.kind : '',
        from: /^\d{4}-\d{2}-\d{2}$/.test(query.from || '') ? query.from : today.slice(0, 8) + '01',
        to: /^\d{4}-\d{2}-\d{2}$/.test(query.to || '') ? query.to : today,
    };
    let slips = [], q = '';
    const LIMIT = 500;
    ui.mount(box, html`<div class="card card-pad mb-4 flex flex-wrap items-end gap-3">
          <div><label class="label">${t('Godown')}</label><select class="input" data-f="at"><option value="">${t('All godowns')}</option>${godowns.map(g => html`<option value="${g.id}" ${g.id === f.at ? raw('selected') : ''}>${g.name}</option>`)}</select></div>
          <div><label class="label">${t('Type')}</label>${ui.seg('skind', [['', t('All')], ['IN', t('Stock In')], ['OUT', t('Stock Out')], ['TRANSFER', t('Transfer')]], f.kind)}</div>
          <div><label class="label">${t('From')}</label><input type="date" class="input" data-f="from" value="${f.from}"></div>
          <div><label class="label">${t('To')}</label><input type="date" class="input" data-f="to" value="${f.to}"></div>
          ${searchBox('data-sq', t('Search slip no, product or remarks'))}
        </div><div data-slips></div>`);
    const list = box.querySelector('[data-slips]');
    const placeOf = s => (s.kind === 'TRANSFER' ? `${s.location ? s.location.name : t('Shop counter')} → ${s.toLocation ? s.toLocation.name : t('Shop counter')}` : s.location ? s.location.name : t('Shop counter'));
    const qtyOf = s => { const u = {}; for (const i of s.items) u[i.unitName || ''] = q3((u[i.unitName || ''] || 0) + i.qty); return Object.entries(u).map(([k, v]) => `${Q(v)} ${k}`.trim()).join(' · '); };
    const draw = () => {
        const k = q.toLowerCase();
        const rows = slips.filter(s => !k || [s.number, s.note, s.destination, s.sender, s.biltyNo, ...s.items.map(i => i.name)].some(x => String(x || '').toLowerCase().includes(k)));
        ui.mount(list, html`${ui.table({
            columns: [
                { label: t('Slip No'), cls: 'whitespace-nowrap', render: s => html`<span class="font-medium text-accent">${s.number}</span>` },
                { label: t('Date'), cls: 'whitespace-nowrap', render: s => fmt.dateTime(s.date) },
                { label: t('Type'), cls: 'whitespace-nowrap', render: s => ui.badge(t(KIND_LABEL[s.kind] || s.kind), KIND_TONE[s.kind] || 'gray') },
                { label: t('Godown'), cls: 'whitespace-nowrap', render: s => placeOf(s) },
                { label: t('Products'), render: s => html`<div class="max-w-xs truncate">${s.items.slice(0, 3).map(i => i.name).join(', ')}${s.items.length > 3 ? ` +${s.items.length - 3}` : ''}</div>` },
                { label: t('Quantity'), num: true, cls: 'whitespace-nowrap', render: s => qtyOf(s) },
                { label: t('Remarks'), render: s => html`<div class="max-w-xs truncate text-muted">${[s.destination, s.note].filter(Boolean).join(' · ') || '—'}</div>` },
                { label: t('By'), cls: 'whitespace-nowrap', render: s => s.userName || '—' },
                { label: '', num: true, render: s => html`<button class="btn btn-outline btn-sm" data-reprint="${s.id}">${icon('printer', 'w-4 h-4')}${t('Reprint')}</button>` },
            ],
            rows, rowAttr: s => `class="cursor-pointer hover:bg-surface-2" data-slip="${HP.esc(s.id)}"`,
            empty: { iconName: 'receipt', title: t('No slips'), text: t('No godown slips match these filters.') },
        })}${slips.length >= LIMIT ? html`<p class="mt-2 text-xs text-warn">${t('The latest 500 slips are listed. Choose shorter dates to see older ones.')}</p>` : ''}`);
    };
    const load = async () => {
        list.innerHTML = String(ui.loading());
        setUrl({ at: f.at, kind: f.kind, from: f.from, to: f.to });
        try {
            slips = await api.get('/api/stock/slips', { ...(f.at ? { at: f.at } : { places: 'GODOWN' }), ...(f.kind ? { kind: f.kind } : {}), from: f.from, to: f.to, limit: LIMIT });
            draw();
        } catch (e) { ui.mount(list, errorBox(e)); }
    };
    box.onchange = e => { const x = e.target.closest('[data-f]'); if (!x) return; f[x.dataset.f] = x.value; load(); };
    box.oninput = e => { if (e.target.matches('[data-sq]')) { q = e.target.value.trim(); draw(); } };
    box.onclick = e => {
        const seg = e.target.closest('[data-seg=skind] [data-v]');
        if (seg) { f.kind = seg.dataset.v; box.querySelectorAll('[data-seg=skind] [data-v]').forEach(b => b.classList.toggle('on', b === seg)); return load(); }
        const re = e.target.closest('[data-reprint]');
        if (re) { e.stopPropagation(); const s = slips.find(x => x.id === re.dataset.reprint); if (s) printSlip(s); return; }
        const row = e.target.closest('[data-slip]');
        if (row) { const s = slips.find(x => x.id === row.dataset.slip); if (s) showSlip(s); }
    };
    await load();
    return () => { box.onchange = box.oninput = box.onclick = null; };
}

// ───────── Reports tab ─────────
const REPORTS = [
    ['godown', 'Godown-wise stock'], ['product', 'Product-wise stock'], ['in', 'Stock In'], ['out', 'Stock Out'],
    ['daily', 'Date-wise'], ['opening', 'Opening vs current'], ['total', 'Total stock quantity'],
];
const NOW_ONLY = ['godown', 'product', 'total']; // stock as it is now; the dates do not change these
const col = (label, n) => ({ label, num: !!n }); // English: Excel and paper say the same in every language; the screen translates
// one report as columns + rows of plain values (the same rows go on screen, into Excel and on paper; written in English)
// rows: { cells, strong?, slipId? }
function buildReport(key, d) {
    const T = d.totals;
    const kindText = k => KIND_LABEL[k] || k;
    switch (key) {
        case 'godown': {
            const rows = [];
            for (const g of d.godowns) {
                const mine = d.rows.filter(x => x.locationId === g.locationId && x.current);
                if (!mine.length) continue;
                for (const x of mine) rows.push({ cells: [g.name, x.name, x.sku, x.current, x.unit] });
                if (d.godowns.length > 1) rows.push({ strong: true, cells: [`${g.name} — Total`, `${g.products} products`, '', g.quantity, byUnitText(g.byUnit)] });
            }
            return { columns: [col('Godown'), col('Product'), col('SKU'), col('Quantity', 1), col('Unit')], rows, foot: ['All godowns', `${T.products} products`, '', T.quantity, byUnitText(T.byUnit)] };
        }
        case 'product': {
            const gs = d.godowns.filter(g => d.products.some(p => p.byPlace[g.locationId])); // godowns holding some stock
            const rows = d.products.filter(p => p.current || Object.values(p.byPlace).some(Boolean))
                .map(p => ({ cells: [p.name, p.sku, p.unit, ...gs.map(g => p.byPlace[g.locationId] || 0), p.current] }));
            return { columns: [col('Product'), col('SKU'), col('Unit'), ...gs.map(g => ({ label: g.name, num: true })), col('Total', 1)], rows, foot: ['Total', '', '', ...gs.map(g => g.quantity), T.quantity] };
        }
        case 'in': case 'out': {
            const inn = key === 'in';
            const rows = d.moves.filter(m => (inn ? m.qty > 0 : m.qty < 0)).map(m => ({ slipId: m.slipId, cells: [fmt.dateTime(m.date), m.number, kindText(m.kind), m.place, m.name, Math.abs(m.qty), m.unit, m.note] }));
            return { columns: [col('Date'), col('Slip No'), col('Type'), col('Godown'), col('Product'), col('Quantity', 1), col('Unit'), col('Remarks')], rows, foot: ['Total', `${rows.length} entries`, '', '', '', inn ? T.in : T.out, '', ''] };
        }
        case 'daily': {
            const rows = [];
            for (const day of [...d.days].sort((a, b) => a.day.localeCompare(b.day))) {
                const mine = d.daily.filter(x => x.day === day.day);
                for (const x of mine) rows.push({ cells: [dayText(x.day), x.place, x.name, x.in, x.out, q3(x.in - x.out), x.unit] });
                rows.push({ strong: true, cells: [`${dayText(day.day)} — Total`, '', `${day.moves} entries`, day.in, day.out, day.net, ''] });
            }
            return { columns: [col('Date'), col('Godown'), col('Product'), col('Stock In', 1), col('Stock Out', 1), col('Net', 1), col('Unit')], rows, foot: ['Total', '', '', T.in, T.out, q3(T.in - T.out), ''] };
        }
        case 'opening': {
            const rows = d.rows.map(x => ({ cells: [x.place, x.name, x.unit, x.opening, x.in, x.out, x.closing, x.current] }));
            return { columns: [col('Godown'), col('Product'), col('Unit'), col('Opening', 1), col('Stock In', 1), col('Stock Out', 1), col('Closing', 1), col('Current now', 1)], rows, foot: ['Total', '', '', T.opening, T.in, T.out, T.closing, T.current] };
        }
        case 'total': default: {
            const rows = d.godowns.map(g => ({ cells: [g.name, g.city || '', g.products, g.quantity, byUnitText(g.byUnit)] }));
            return { columns: [col('Godown'), col('City'), col('Products', 1), col('Total quantity', 1), col('By unit')], rows, foot: ['All godowns', '', T.products, T.quantity, byUnitText(T.byUnit)] };
        }
    }
}
const cellText = (v, c) => (c.num && typeof v === 'number' ? Q(v) : String(v ?? ''));

async function reportsTab(box, { godowns, query, setUrl }) {
    let key = REPORTS.some(r => r[0] === query.r) ? query.r : 'godown';
    let at = godowns.some(g => g.id === query.at) ? query.at : 'ALL';
    let range = query.from && query.to ? { preset: 'custom', from: query.from, to: query.to } : { preset: query.preset || 'month' };
    let data = null;
    // tr = t on screen; Excel and paper stay in English (tr = String)
    const label = (tr = t) => tr((REPORTS.find(r => r[0] === key) || REPORTS[0])[1]);
    const placeLabel = (tr = t) => (at === 'ALL' ? tr('All godowns') : (godowns.find(g => g.id === at) || {}).name || '');
    const period = (tr = t) => (NOW_ONLY.includes(key) ? `${tr('As of')} ${fmt.dateTime(new Date())}` : data ? (data.range.fromDay === data.range.toDay ? dayText(data.range.fromDay) : `${dayText(data.range.fromDay)} – ${dayText(data.range.toDay)}`) : '');
    ui.mount(box, html`<div class="card card-pad mb-4 flex flex-wrap items-end gap-3">
          <div><label class="label">${t('Report')}</label><select class="input" data-rkey>${REPORTS.map(([v, l]) => html`<option value="${v}" ${v === key ? raw('selected') : ''}>${t(l)}</option>`)}</select></div>
          <div><label class="label">${t('Godown')}</label><select class="input" data-rat><option value="ALL">${t('All godowns')}</option>${godowns.map(g => html`<option value="${g.id}" ${g.id === at ? raw('selected') : ''}>${g.name}</option>`)}</select></div>
          <div data-rangewrap>${ui.rangeButton(range)}</div>
          <div class="ms-auto flex gap-2"><button class="btn btn-outline" data-excel>${icon('download')}${t('Excel')}</button><button class="btn btn-outline" data-rprint>${icon('printer')}${t('Print')}</button></div>
        </div><div data-rbody></div>`);
    const body = box.querySelector('[data-rbody]');
    const draw = () => {
        const rep = buildReport(key, data);
        const T = data.totals;
        ui.mount(body, html`
          <div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            ${ui.statCard({ label: t('Products in stock'), value: String(T.products), iconName: 'package', tone: 'accent', sub: placeLabel() })}
            ${ui.statCard({ label: t('Total quantity now'), value: Q(T.quantity), iconName: 'layers', tone: 'good', sub: byUnitText(T.byUnit) })}
            ${ui.statCard({ label: t('Stock in (period)'), value: Q(T.in), iconName: 'arrowDown', tone: 'good' })}
            ${ui.statCard({ label: t('Stock out (period)'), value: Q(T.out), iconName: 'arrowUp', tone: 'bad' })}
          </div>
          <div class="mt-6 mb-2 flex flex-wrap items-center justify-between gap-2"><div class="font-semibold">${label()} · <span class="font-normal text-muted">${placeLabel()} · ${period()}</span></div>
            ${data.more && (key === 'in' || key === 'out') ? html`<div class="text-xs text-warn">${t('Showing the latest 5,000 entries — choose shorter dates to see all.')}</div>` : ''}</div>
          ${rep.rows.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr>${rep.columns.map(c => html`<th class="${c.num ? '!text-right' : ''}">${t(c.label)}</th>`)}</tr></thead>
              <tbody>${rep.rows.map(r => html`<tr class="${r.strong ? 'bg-surface-2 font-semibold' : r.slipId ? 'cursor-pointer hover:bg-surface-2' : ''}" ${r.slipId ? raw(`data-rslip="${HP.esc(r.slipId)}"`) : ''}>${r.cells.map((v, i) => html`<td class="${rep.columns[i].num ? 'num' : ''}">${cellText(v, rep.columns[i])}</td>`)}</tr>`)}</tbody>
              <tfoot><tr class="font-semibold">${rep.foot.map((v, i) => html`<td class="${rep.columns[i].num ? 'num' : ''} ${TF}">${cellText(v, rep.columns[i])}</td>`)}</tr></tfoot></table></div>
              ${!NOW_ONLY.includes(key) ? '' : html`<p class="mt-2 text-xs text-muted">${t('Quantities are in each product\'s base unit. Totals add up every unit; "By unit" splits them.')}</p>`}`
            : html`<div class="card py-12 text-center text-sm text-muted">${NOW_ONLY.includes(key) ? t('No stock in the godowns.') : t('Nothing in this period.')}</div>`}`);
    };
    const load = async () => {
        setUrl({ r: key === 'godown' ? '' : key, at: at === 'ALL' ? '' : at, ...(range.preset === 'custom' ? { from: range.from, to: range.to } : { preset: range.preset === 'month' ? '' : range.preset }) });
        body.innerHTML = String(ui.loading());
        try { data = await api.get('/api/stock/report', { ...range, at }); draw(); } catch (e) { ui.mount(body, errorBox(e)); }
    };
    const csvRows = rep => [...rep.rows.map(r => r.cells), rep.foot];
    box.onchange = e => {
        if (e.target.matches('[data-rkey]')) { key = e.target.value; if (data) { setUrl({ r: key === 'godown' ? '' : key, at: at === 'ALL' ? '' : at }); draw(); } }
        if (e.target.matches('[data-rat]')) { at = e.target.value; load(); }
    };
    box.onclick = e => {
        const rb = e.target.closest('[data-range]');
        if (rb) return ui.rangePopover(rb, range, r => { range = r; box.querySelector('[data-rangewrap]').innerHTML = String(ui.rangeButton(range)); load(); });
        const sl = e.target.closest('[data-rslip]');
        if (sl) return api.get('/api/stock/slips/' + sl.dataset.rslip).then(s => showSlip(s)).catch(ui.fail);
        if (!data) return;
        const rep = buildReport(key, data);
        const name = `godown-${key}-${placeLabel(String).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${NOW_ONLY.includes(key) ? fmt.ymd() : `${data.range.fromDay}-to-${data.range.toDay}`}.csv`;
        if (e.target.closest('[data-excel]')) return ui.csv(name, rep.columns.map(c => c.label), csvRows(rep).map(r => r.map(v => (typeof v === 'number' ? v : String(v ?? '')))));
        if (e.target.closest('[data-rprint]')) {
            const shop = ((HP.session.settings || {}).company || {}).name || (HP.session.tenant && HP.session.tenant.name) || '';
            const td = (v, c, b) => html`<td style="padding:4px 5px;${c.num ? 'text-align:right;' : ''}${b ? 'font-weight:700;' : ''}">${cellText(v, c)}</td>`;
            HP.ui.print(html`<div class="receipt a4"><div style="font-size:18px;font-weight:700">${shop} — ${label(String)}</div><div>${placeLabel(String)} · ${period(String)}</div>
              <table style="width:100%;border-collapse:collapse;margin-top:10px;font-size:12px"><thead><tr style="background:#f1f5f9">${rep.columns.map(c => html`<th style="padding:5px;text-align:${c.num ? 'right' : 'left'}">${c.label}</th>`)}</tr></thead>
              <tbody>${rep.rows.map(r => html`<tr style="border-bottom:1px solid #e5e7eb;${r.strong ? 'background:#f8fafc' : ''}">${r.cells.map((v, i) => td(v, rep.columns[i], r.strong))}</tr>`)}</tbody>
              <tfoot><tr style="border-top:2px solid #000">${rep.foot.map((v, i) => td(v, rep.columns[i], true))}</tr></tfoot></table>
              <div style="margin-top:8px;font-size:11px;color:#555">Printed ${fmt.dateTime(new Date())}</div></div>`);
        }
    };
    await load();
    return () => { box.onchange = box.onclick = null; };
}
