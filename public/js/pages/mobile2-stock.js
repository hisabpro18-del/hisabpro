// Phone app — stock places: Godown Management (stock by godown, + / − on every product, "Update many" with one slip),
// Add Godown Stock (home quick action: a product, new or existing, and its stock in seconds) and Transport Adda (goods
// arriving at a transport station from another city, picked up to a godown / the shop, loader slip on WhatsApp).
// Their stock is part of the shop's total stock (server: src/routes/stock.js). Building blocks: HP.mob (mobile.js).
const { html, raw, icon, api, ui, fmt, t } = HP;
const M = () => HP.mob;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }));
const SHOP = 'SHOP';
const LAST = 'hp.lastGodown';
const lastPlace = () => { try { return localStorage.getItem(LAST) || ''; } catch { return ''; } };
const setLastPlace = v => { try { localStorage.setItem(LAST, v); } catch { } };
const unitsOf = p => [{ unitId: p.baseUnitId || '', name: p.baseUnit || t('unit'), factor: 1 }, ...(p.altUnits || []).map(u => ({ unitId: u.unitId, name: u.name, factor: Number(u.factor) || 1 }))];
// no unit picked = the product's own (base) unit
const unitName = (p, uid) => ((uid ? unitsOf(p).find(u => u.unitId === uid) : unitsOf(p)[0]) || {}).name || '';
const unitOptions = (p, cur) => html`${unitsOf(p).map(u => html`<option value="${u.unitId}" ${(u.unitId || '') === (cur || '') ? raw('selected') : ''}>${u.name}</option>`)}`;
// p.unitId (when set) is the unit chosen before, e.g. on the "Update many" list
const unitSelect = (p, name = 'unitId') => html`<select class="input h-12" name="${name}" aria-label="${t('Unit')}">${unitOptions(p, p.unitId)}</select>`;
const num = v => Number(String(v || '').trim().replace(',', '.'));
// the driver / loader's mobile (remembered for the next slip) and the one written on a slip ("name · 0300-…")
const LOADER = 'hp.lastLoader';
const lastLoader = () => { try { return localStorage.getItem(LOADER) || ''; } catch { return ''; } };
const setLastLoader = v => { try { if (v) localStorage.setItem(LOADER, v); } catch { } };
const phoneIn = text => { const m = String(text || '').match(/(\+?\d[\d\s-]{8,16}\d)/); return m && HP.wa.number(m[1]) ? m[1] : ''; };
const placeLabel = (l, locs) => (!l || l === SHOP ? t('Shop counter') : (locs.find(x => x.id === l) || {}).name || '—');
const placeLine = loc => (loc ? [loc.name, [loc.address, loc.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ') : t('Shop counter'));

// add / change a godown or adda
function placeForm(kind, existing, onSaved, onDeleted) {
    const adda = kind === 'ADDA';
    ui.formDrawer({
        title: existing ? t(adda ? 'Edit adda' : 'Edit godown') : t(adda ? 'New transport adda' : 'New godown'), submit: t('Save'),
        extraFooter: existing ? M().deleteButton(adda ? 'Delete adda' : 'Delete godown') : '',
        onMount: (form, d) => {
            const del = d.el.querySelector('[data-delete]');
            if (del) del.addEventListener('click', async () => {
                if (!(await M().sure(`${t('Delete')} "${existing.name}"? ${t('It must be empty: move its stock out first. Its slips are kept.')}`, { ok: t('Delete'), danger: true }))) return;
                try { await api.del('/api/stock/locations/' + existing.id); d.close(); ui.toast(t('Deleted')); if (onDeleted) onDeleted(existing); } catch (err) { ui.fail(err); }
            });
        },
        body: html`<div class="grid grid-cols-12 gap-4">
            ${ui.field({ label: adda ? 'Adda / transport name' : 'Godown name', name: 'name', required: true, value: existing ? existing.name : '', placeholder: adda ? 'e.g. Niazi Express Adda' : 'e.g. City Road Godown', attr: { autofocus: true } })}
            ${M().cityField(existing ? existing.city : '')}
            ${ui.field({ label: adda ? 'Location / area' : 'Location / address', name: 'address', half: true, value: existing ? existing.address : '', placeholder: adda ? 'e.g. Multan Road terminal' : 'Street, area' })}
            ${ui.field({ label: 'Contact person', name: 'contact', half: true, value: existing ? existing.contact : '', placeholder: adda ? 'Booking clerk' : 'Storekeeper' })}
            ${ui.field({ label: 'Phone no', name: 'phone', type: 'tel', half: true, value: existing ? existing.phone : '', attr: { inputmode: 'tel' } })}
            ${ui.field({ label: 'Notes', name: 'notes', value: existing ? existing.notes : '', placeholder: 'optional' })}</div>`,
        async onSubmit(v, d) {
            const bad = M().phoneProblem(v.phone);
            if (bad) throw new Error(bad);
            if (!(await M().sure(existing ? `${t('Save the changes to')} "${v.name}"?` : `${t(adda ? 'Add transport adda' : 'Add godown')} "${v.name}"?`))) return;
            const r = existing ? await api.put('/api/stock/locations/' + existing.id, v) : await api.post('/api/stock/locations', { ...v, kind });
            d.close(); ui.toast(t('Saved')); onSaved(r);
        },
    });
}

// a stock slip (dispatch / loader / stock in) as a slip: place, items, bilty, note — WhatsApp / print
function stockSlip(s, { loader } = {}) {
    const title = loader ? 'LOADER SLIP · ADDA PICKUP' : s.kind === 'IN' ? 'STOCK IN · مال آیا' : s.kind === 'OUT' ? 'STOCK OUT · DISPATCH SLIP' : 'STOCK MOVED · TRANSFER';
    const from = s.location || null;
    return {
        title, number: s.number, date: s.date, partyLabel: s.kind === 'IN' ? t('Into') : loader ? t('Pick up at') : t('From'), partyName: placeLine(s.location),
        rows: [
            loader && from && (from.phone || from.contact) ? [t('Adda contact'), [from.contact, from.phone].filter(Boolean).join(' · ')] : null,
            s.kind === 'TRANSFER' ? [loader ? t('Deliver to') : t('To'), placeLine(s.toLocation)] : null,
            s.destination ? [loader ? t('Driver / loader') : t('Destination'), s.destination] : null, s.sender ? [t('Sender'), s.sender] : null, s.biltyNo ? [t('Bilty no'), s.biltyNo] : null,
            ...s.items.map(i => [i.name, `${fmt.qty(i.qty)} ${i.unitName || ''}${i.left !== undefined && s.kind !== 'IN' ? ` (${t('left')} ${fmt.qty(i.left)})` : ''}`, true]),
            [t('Items'), String(s.items.length)],
        ],
        note: s.note,
    };
}

// after stock comes in: "Make the slip?" — yes shows it (only the items of this entry) for WhatsApp / print
async function offerSlip(s, { loader, phone = '' } = {}) {
    const n = s.items.length;
    const ok = await ui.confirm({ title: t('Make the slip?'), message: `${s.number} · ${n} ${n === 1 ? t('item') : t('items')}: ${s.items.slice(0, 10).map(i => `${i.name} ${fmt.qty(i.qty)} ${i.unitName || ''}`.trim()).join(', ')}${n > 10 ? ` … +${n - 10}` : ''}`, ok: t('Make slip'), cancel: t('No') });
    if (ok) M().showSlip(stockSlip(s, { loader }), phone);
}

// one product's stock in / out at a place (+ / − on a row), or several products out together (dispatch)
async function stockMoveForm({ place, locs, items, dir, onDone, loader }) {
    const adda = place && place !== SHOP && (locs.find(l => l.id === place) || {}).kind === 'ADDA';
    const targets = [[SHOP, t('Shop counter')], ...locs.filter(l => l.id !== place && l.active !== false).map(l => [l.id, `${l.kind === 'ADDA' ? '🚚 ' : ''}${l.name}`])].filter(x => x[0] !== place);
    const outTo = adda ? [...targets.filter(x => x[0] !== SHOP || true), ['OUT', t('Handed over / out of the business')]] : [...targets, ['OUT', t('Out — customer / other')]];
    ui.formDrawer({
        title: dir === 'IN' ? t('Stock in') : adda ? t('Pick up from the adda') : t('Stock out / dispatch'), subtitle: placeLabel(place, locs), submit: dir === 'IN' ? t('Save stock in') : t('Save & make slip'),
        body: html`<div class="grid grid-cols-12 gap-4">
            ${items.map((p, i) => html`<div class="col-span-12 rounded-xl border border-line p-3"><div class="flex items-center justify-between gap-2"><span class="truncate font-semibold">${p.name}</span><span class="text-xs text-muted">${t('Here')}: ${fmt.qty(p.stock)} ${p.baseUnit || ''}</span></div>
                <div class="mt-2 grid grid-cols-2 gap-2"><input class="input h-12 text-lg font-bold" name="qty_${i}" inputmode="decimal" placeholder="${t('Quantity')}" value="${p.qty || ''}" ${i === 0 ? raw('autofocus') : ''}>${unitSelect(p, `unit_${i}`)}</div></div>`)}
            ${dir === 'OUT' ? html`${ui.field({ label: 'Goes to', name: 'to', type: 'select', options: outTo, value: adda ? (lastPlace() && targets.some(x => x[0] === lastPlace()) ? lastPlace() : SHOP) : SHOP })}
                ${ui.field({ label: adda ? 'Rickshaw driver / loader name' : 'Destination / taken by (optional)', name: 'destination', half: true, placeholder: adda ? 'e.g. Ahmad, rickshaw LES-1234' : 'e.g. Shop B, driver Akram' })}
                ${ui.field({ label: 'Driver mobile (for WhatsApp)', name: 'loaderPhone', type: 'tel', half: true, value: lastLoader(), placeholder: '0300-1234567', attr: { inputmode: 'tel' } })}
                ${adda ? ui.field({ label: 'Bilty no', name: 'biltyNo', half: true, placeholder: 'optional' }) : ''}` : ''}
            ${ui.field({ label: 'Note', name: 'note', placeholder: 'optional', half: adda && dir === 'OUT' })}</div>`,
        async onSubmit(v, d) {
            const lines = items.map((p, i) => ({ productId: p.id, qty: num(v[`qty_${i}`]), unitId: v[`unit_${i}`] || null })).filter(x => x.qty > 0);
            if (!lines.length) throw new Error(t('Type the quantity.'));
            const list = lines.map(l => { const p = items.find(x => x.id === l.productId); return `${p.name} ${fmt.qty(l.qty)} ${unitName(p, l.unitId)}`; }).join(', ');
            const where = dir === 'IN' ? `${t('into')} ${placeLabel(place, locs)}` : v.to === 'OUT' ? `${t('out of')} ${placeLabel(place, locs)}${v.destination ? ' → ' + v.destination : ''}` : `${placeLabel(place, locs)} → ${placeLabel(v.to, locs)}`;
            if (!(await M().sure(`${dir === 'IN' ? t('Stock in') : t('Stock out')}: ${list} · ${where}?`))) return;
            if (v.loaderPhone && !HP.wa.number(v.loaderPhone)) throw new Error(t('Enter the driver mobile like 0300-1234567.'));
            const taker = [v.destination, v.loaderPhone].filter(Boolean).join(' · ');
            const base = { locationId: place === SHOP ? null : place, items: lines, note: v.note, clientId: uuid() };
            let body;
            if (dir === 'IN') body = { ...base, kind: 'IN' };
            else if (v.to === 'OUT') body = { ...base, kind: 'OUT', destination: taker, biltyNo: v.biltyNo };
            else body = { ...base, kind: 'TRANSFER', toLocationId: v.to === SHOP ? null : v.to, destination: taker, biltyNo: v.biltyNo };
            let s;
            try { s = await api.post('/api/stock/slips', body); }
            catch (err) {
                if (!(err.data && err.data.code === 'SHORT')) throw err;
                if (!(await ui.confirm({ title: t('Not enough stock here'), message: `${err.message} ${t('Save anyway? The stock here goes below zero.')}`, ok: t('Save anyway'), danger: true }))) return;
                s = await api.post('/api/stock/slips', { ...body, force: true });
            }
            d.close();
            if (dir === 'OUT' && v.to !== 'OUT' && v.to !== SHOP) setLastPlace(v.to);
            if (v.loaderPhone) setLastLoader(v.loaderPhone);
            ui.toast(dir === 'IN' ? `${t('Stock in')} ${s.number}` : `${s.number} ${t('saved')}`);
            await onDone();
            // going out: the slip is the point (driver / loader takes it); coming in: asked
            if (dir === 'OUT') M().showSlip(stockSlip(s, { loader: loader || adda }), v.loaderPhone || '');
            else await offerSlip(s);
        },
    });
}

// slips at a place, newest first; tap one for its slip again
async function slipHistory(place, locs, onChanged) {
    let list;
    try { list = await api.get('/api/stock/slips', { at: place === 'ALL' ? '' : place, limit: 100 }); } catch (err) { return ui.fail(err); }
    const m = ui.modal({
        title: t('Stock slips'), subtitle: place === 'ALL' ? t('All places') : placeLabel(place, locs), width: 520,
        body: list.length ? html`<div class="divide-y divide-line-soft">${list.map(s => html`<div class="flex items-start gap-2 py-3"><button type="button" class="min-w-0 flex-1 text-start" data-slip="${s.id}">
            <span class="block font-medium">${s.kind === 'IN' ? t('Stock in') : s.kind === 'OUT' ? t('Stock out') : t('Moved')} <span class="text-xs text-muted">${s.number}</span></span>
            <span class="block text-xs text-muted">${fmt.dateTime(s.date)} · ${placeLine(s.location)}${s.kind === 'TRANSFER' ? ` → ${placeLine(s.toLocation)}` : ''}${s.destination ? ' · ' + s.destination : ''}</span>
            <span class="block truncate text-xs text-muted">${s.items.map(i => `${i.name} ${fmt.qty(i.qty)} ${i.unitName || ''}`).join(', ')}</span></button>
            <button type="button" class="btn-icon !h-9 !w-9 shrink-0 text-bad" data-delslip="${s.id}" aria-label="${t('Delete slip')}">${icon('trash')}</button></div>`)}</div>`
            : M().empty('No stock slips yet.'),
    });
    ui.on(m.el, 'click', '[data-slip]', (e, b) => { const s = list.find(x => x.id === b.dataset.slip); m.close(); M().showSlip(stockSlip(s, { loader: s.location && s.location.kind === 'ADDA' && s.kind !== 'IN' }), phoneIn(s.destination)); });
    // a slip made by mistake: deleting it undoes its stock moves (to change one, delete it and make it again)
    ui.on(m.el, 'click', '[data-delslip]', async (e, b) => {
        const s = list.find(x => x.id === b.dataset.delslip);
        if (!(await M().sure(`${t('Delete slip')} ${s.number}? ${t('Its stock moves are undone')}: ${s.items.map(i => `${i.name} ${fmt.qty(i.qty)} ${i.unitName || ''}`).join(', ')}.`, { ok: t('Delete'), danger: true }))) return;
        try {
            try { await api.del('/api/stock/slips/' + s.id); }
            catch (err) {
                if (!(err.data && err.data.code === 'SHORT')) throw err;
                if (!(await M().sure(`${err.message} ${t('Delete anyway? The stock there goes below zero.')}`, { ok: t('Delete anyway'), danger: true }))) return;
                await api.del('/api/stock/slips/' + s.id + '?force=1');
            }
            ui.toast(t('Deleted')); m.close(); if (onChanged) await onChanged();
        } catch (err) { ui.fail(err); }
    });
}

// a product's own details from the phone: name, codes and prices (units, photos and the rest stay as they are), or delete it
async function productActions(id, onDone) {
    let p;
    try { p = await api.get('/api/inventory/products/' + id); } catch (err) { return ui.fail(err); }
    ui.formDrawer({
        title: t('Edit product'), subtitle: p.name, submit: t('Save'), extraFooter: M().deleteButton('Delete product'),
        body: ui.grid(
            ui.field({ label: 'Product name', name: 'name', required: true, value: p.name }),
            ui.field({ label: 'SKU', name: 'sku', value: p.sku || '', half: true }),
            ui.field({ label: 'Barcode', name: 'barcode', value: p.barcode || '', half: true }),
            ui.field({ label: 'Purchase rate', name: 'cost', money: true, value: p.cost, half: true, attr: { inputmode: 'decimal' } }),
            ui.field({ label: 'Sale price', name: 'retailPrice', money: true, value: p.retailPrice, half: true, attr: { inputmode: 'decimal' } }),
            ui.field({ label: 'Wholesale price', name: 'wholesalePrice', money: true, value: p.wholesalePrice || '', half: true, attr: { inputmode: 'decimal' } }),
            // low-stock alert: empty = no alert (there is no automatic quantity)
            ui.field({ label: 'Low stock alert', name: 'stockAlert', type: 'number', value: p.stockAlert === null || p.stockAlert === undefined ? '' : p.stockAlert, half: true, placeholder: 'Not set', attr: { step: 'any', min: '0', inputmode: 'decimal' } }),
            ui.field({ label: 'Alert on', name: 'stockAlertOn', type: 'switch', value: p.stockAlertOn !== false, half: true })),
        onMount: (form, d) => d.el.querySelector('[data-delete]').addEventListener('click', async () => {
            if (!(await M().sure(`${t('Delete product')} "${p.name}"? ${t('It is no longer sold or listed; its sales and stock history are kept.')}`, { ok: t('Delete'), danger: true }))) return;
            try { await api.del('/api/inventory/products/' + p.id); d.close(); ui.toast(t('Deleted')); await onDone(); } catch (err) { ui.fail(err); }
        }),
        async onSubmit(v, d) {
            if (!(await M().sure(`${t('Save the changes to')} "${v.name}"?`))) return;
            await api.put('/api/inventory/products/' + p.id, { ...p, expiryDate: p.expiryDate ? String(p.expiryDate).slice(0, 10) : '', name: v.name, sku: v.sku, barcode: v.barcode, cost: v.cost, retailPrice: v.retailPrice, wholesalePrice: v.wholesalePrice || null, stockAlert: v.stockAlert === '' || v.stockAlert === undefined ? null : Number(v.stockAlert), stockAlertOn: v.stockAlertOn !== false,
                altUnits: (p.altUnits || []).map(u => ({ unitId: u.unitId, factor: u.factor, price: u.price })), variants: (p.variants || []).map(x => ({ id: x.id, colorId: x.colorId, sizeId: x.sizeId, flavorId: x.flavorId, sku: x.sku, barcode: x.barcode, active: x.active })), serials: '' });
            d.close(); ui.toast(t('Saved')); await onDone();
        },
    });
}

// ═════════════════════════ Godown Management ═════════════════════════
// "Update many": every product gets a quantity box (− / +). Search, type 2, 3, 4 for the items that came (or go out),
// then Update at the bottom: stock in is saved as ONE entry and its slip (only those items) is offered for WhatsApp /
// print; stock out opens the dispatch form with those items filled in (where to, driver's mobile).
HP.page('/m/stock', {
    title: 'Godowns', mobile: true, perm: 'godowns.manage',
    async render(el, params, query) {
        let locs = (await api.get('/api/stock/locations')).filter(l => l.active !== false);
        const godowns = () => locs.filter(l => l.kind === 'GODOWN');
        let place = query.at && (query.at === 'ALL' || query.at === SHOP || locs.some(l => l.id === query.at)) ? query.at : (godowns().some(g => g.id === lastPlace()) ? lastPlace() : 'ALL');
        let data, q = '', filter = query.filter === 'LOW' || query.filter === 'OUT' ? query.filter : 'ALL';
        let bulk = null; // while "Update many" is on: { dir: 'IN' | 'OUT', items: { productId: { qty, unitId } } } — kept across searches
        let everything = false; // a godown lists what is kept there; "Show all products" lists the rest too
        const load = async () => { data = await api.get('/api/stock/at', { at: place }); };
        await load();
        const isOut = p => p.stock <= 0, isLow = p => !isOut(p) && p.reorderLevel > 0 && p.stock <= p.reorderLevel;
        const breakdown = p => Object.entries(p.byPlace || {}).filter(([, v]) => v).map(([k, v]) => `${placeLabel(k || SHOP, locs)} ${fmt.qty(v)}`).join(' · ');
        const product = id => data.products.find(p => p.id === id);
        // the items with a quantity typed, in the order they were typed
        const chosen = () => (bulk ? Object.entries(bulk.items).map(([id, x]) => ({ p: product(id), qty: num(x.qty), unitId: x.unitId || '' })).filter(x => x.p && !x.p.serial && x.qty > 0) : []);
        const row = p => {
            const tone = isOut(p) ? 'bad' : isLow(p) ? 'warn' : '';
            return html`<div class="flex items-center gap-3 px-4 py-3">
                <button type="button" class="min-w-0 flex-1 text-start" data-prod="${p.id}"><div class="truncate font-medium">${p.name}</div><div class="truncate text-xs text-muted">${place === 'ALL' ? breakdown(p) || t('No stock anywhere') : [p.sku || p.barcode, p.category].filter(Boolean).join(' · ') || '—'}</div></button>
                <div class="text-end"><div class="text-lg font-bold ${tone ? 'text-' + tone : ''}">${fmt.qty(p.stock)}</div><div class="text-[11px] text-muted">${p.baseUnit || ''}</div></div>
                ${place !== 'ALL' && !p.serial ? html`<div class="flex flex-col gap-1"><button type="button" class="btn-icon !h-8 !w-8 bg-good-soft text-good" data-in="${p.id}" aria-label="${t('Stock in')}">${icon('plus', 'w-4 h-4')}</button><button type="button" class="btn-icon !h-8 !w-8 bg-bad-soft text-bad" data-out="${p.id}" aria-label="${t('Stock out')}">${icon('minus', 'w-4 h-4')}</button></div>` : ''}</div>`;
        };
        // a row on the "Update many" list: name and what is here, then − [qty] + and the unit
        const bulkRow = p => {
            const cur = bulk.items[p.id] || {};
            return html`<div class="flex items-center gap-2 px-4 py-2.5 ${num(cur.qty) > 0 ? 'bg-accent-soft' : ''}" data-row="${p.id}">
                <div class="min-w-0 flex-1"><div class="line-clamp-2 text-sm font-medium leading-tight">${p.name}</div><div class="truncate text-xs text-muted">${t('Here')} ${fmt.qty(p.stock)} ${p.baseUnit || ''}</div></div>
                ${p.serial ? html`<span class="w-28 text-end text-[11px] text-muted">${t('Serial / IMEI: use the shop computer')}</span>` : html`<div class="flex shrink-0 items-center gap-1">
                    <button type="button" class="btn-icon !h-9 !w-9 bg-surface-2" data-step="-1" data-id="${p.id}" aria-label="${t('Less')}">${icon('minus', 'w-4 h-4')}</button>
                    <input class="input !h-9 w-14 scroll-mb-40 !px-1 text-center text-base font-bold" inputmode="decimal" autocomplete="off" placeholder="0" value="${cur.qty || ''}" data-bq="${p.id}" aria-label="${t('Quantity')}: ${p.name}">
                    <button type="button" class="btn-icon !h-9 !w-9 bg-surface-2" data-step="1" data-id="${p.id}" aria-label="${t('More')}">${icon('plus', 'w-4 h-4')}</button>
                    ${unitsOf(p).length > 1 ? html`<select class="input !h-9 w-16 !px-1 text-xs" data-bu="${p.id}" aria-label="${t('Unit')}">${unitOptions(p, cur.unitId)}</select>` : html`<span class="w-16 truncate text-[11px] text-muted">${p.baseUnit || ''}</span>`}</div>`}</div>`;
        };
        const drawList = () => {
            const s = q.toLowerCase();
            let rows = data.products.filter(p => (!s || [p.name, p.sku, p.barcode, p.category].some(x => String(x || '').toLowerCase().includes(s))) && (filter === 'ALL' || (filter === 'LOW' ? isLow(p) || isOut(p) : isOut(p))));
            // a godown lists what is kept there; "Update many" lists every product (new goods may not be here yet)
            const hidden = place !== 'ALL' && !everything && !bulk && !s ? rows.filter(p => !p.stock).length : 0;
            if (hidden) rows = rows.filter(p => p.stock);
            if (place !== 'ALL') rows = [...rows].sort((a, b) => (b.stock !== 0) - (a.stock !== 0) || a.name.localeCompare(b.name)); // what is here first
            M().longList(el.querySelector('[data-list]'), rows, bulk ? bulkRow : row, { none: M().empty(data.products.length ? (hidden ? 'Nothing is kept here yet. Use "Add stock".' : 'Nothing matches.') : 'No products yet. Use "Add Godown Stock" on the home screen.') });
            if (hidden) el.querySelector('[data-list]').insertAdjacentHTML('beforeend', String(html`<button type="button" class="btn btn-ghost mt-2 w-full justify-center" data-everything>${t('Show all products')} (${hidden} ${t('not here')})</button>`));
            drawBar();
        };
        // the Update bar at the bottom (typing a quantity only updates this; the list keeps its place and the keyboard)
        const drawBar = () => {
            const bar = el.querySelector('[data-bulkbar]');
            if (!bar) return;
            bar.classList.toggle('hidden', !bulk);
            if (!bulk) return;
            const n = chosen().length;
            bar.querySelector('[data-n]').textContent = n ? `${n} ${n === 1 ? t('item') : t('items')}` : t('Type quantities');
            bar.querySelector('[data-update]').disabled = !n;
        };
        const draw = () => {
            const loc = locs.find(l => l.id === place);
            const value = data.products.reduce((a, p) => a + Math.max(0, p.stock) * (p.cost || 0), 0);
            ui.mount(el, html`<div class="thin-scroll -mx-4 flex gap-2 overflow-x-auto px-4 pb-1">${[['ALL', t('All')], [SHOP, t('Shop counter')], ...godowns().map(g => [g.id, g.name])].map(([v, l]) => html`<button type="button" class="chip shrink-0 normal-case ${v === place ? 'chip-on' : ''}" data-place="${v}">${l}</button>`)}
                <button type="button" class="chip shrink-0 normal-case" data-newplace>${icon('plus', 'w-3.5 h-3.5')}${t('Godown')}</button></div>
              ${loc ? html`<div class="mt-3 flex items-start gap-3 rounded-2xl border border-line bg-surface p-3.5 shadow-sm"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-warn-soft text-warn">${icon('package', 'w-5 h-5')}</span>
                  <div class="min-w-0 flex-1"><div class="font-bold">${loc.name}</div><div class="text-xs text-muted">${[loc.address, loc.city].filter(Boolean).join(', ') || '—'}</div>${loc.contact || loc.phone ? html`<div class="text-xs text-muted">${[loc.contact, loc.phone].filter(Boolean).join(' · ')}</div>` : ''}</div>
                  ${loc.phone ? html`<a class="btn-icon !h-9 !w-9" href="tel:${String(loc.phone).replace(/[^\d+]/g, '')}" aria-label="${t('Call')}">${icon('smartphone')}</a>` : ''}<button type="button" class="btn-icon !h-9 !w-9" data-editplace aria-label="${t('Edit')}">${icon('edit')}</button></div>` : ''}
              <div class="mt-3 grid grid-cols-3 gap-2">${M().stat('Items', String(data.products.filter(p => p.stock).length))}${M().stat('Low', String(data.products.filter(isLow).length), 'warn')}${M().stat('Value', fmt.short ? fmt.short(value) : fmt.money(value))}</div>
              <div class="mt-3 grid grid-cols-3 gap-2">
                <a href="/m/stock/add${place !== 'ALL' ? '?at=' + place : ''}" data-link class="btn btn-primary h-11 justify-center px-2">${icon('plus')}${t('Add stock')}</a>
                <button type="button" class="btn ${bulk ? 'btn-primary' : 'btn-outline'} h-11 justify-center px-2" data-bulk>${icon('layers')}${t('Update many')}</button>
                <button type="button" class="btn btn-outline h-11 justify-center px-2" data-history>${icon('receipt')}${t('Slips')}</button></div>
              ${bulk ? html`<p class="mt-3 rounded-xl bg-accent-soft px-3 py-2 text-xs text-accent">${t('Search, type the quantity of each item, then tap Update at the bottom. Only these items go on the slip.')}</p>` : ''}
              <div class="mt-3">${M().seg2('filter', [['ALL', 'All'], ['LOW', 'Low stock'], ['OUT', 'Out of stock']], filter)}</div>
              <div class="mt-3 flex gap-2"><input class="input h-11 flex-1" type="search" placeholder="${t('Search name, code or category')}" data-q value="${q}" autocomplete="off">
                ${HP.native && HP.native.isApp() ? html`<button type="button" class="btn btn-outline h-11" data-cam aria-label="${t('Scan with camera')}">${icon('camera')}</button>` : ''}</div>
              <div class="mt-3" data-list></div>
              <div class="sticky bottom-0 -mx-4 mt-3 hidden border-t border-line bg-surface/95 px-4 pb-3 pt-2 backdrop-blur" data-bulkbar>
                ${M().seg2('bulkdir', [['IN', 'Stock in'], ['OUT', 'Stock out']], bulk ? bulk.dir : 'IN')}
                <div class="mt-2 flex items-center gap-2"><span class="flex-1 text-sm font-semibold" data-n></span>
                  <button type="button" class="btn btn-outline h-11" data-cancelbulk>${t('Cancel')}</button><button type="button" class="btn btn-primary h-11 px-6" data-update>${icon('check')}${t('Update')}</button></div></div>`);
            drawList();
        };
        const reload = async () => { await load(); draw(); };
        draw();
        // typed quantities are lost only after asking
        const dropBulk = async () => {
            const n = chosen().length;
            if (n && !(await M().sure(`${t('Clear the quantities typed for')} ${n} ${n === 1 ? t('item') : t('items')}?`, { ok: t('Clear'), danger: true }))) return false;
            bulk = null;
            return true;
        };
        // switching godown keeps "Update many" and its quantities (they go to the godown picked); "All" ends it
        const setPlace = async v => {
            if (bulk && v === 'ALL' && !(await dropBulk())) return;
            place = v; if (v !== 'ALL' && v !== SHOP) setLastPlace(v); history.replaceState(history.state, '', '/m/stock?at=' + v); await reload();
        };
        ui.on(el, 'click', '[data-place]', (e, b) => setPlace(b.dataset.place).catch(ui.fail));
        ui.on(el, 'click', '[data-newplace]', () => placeForm('GODOWN', null, async l => { locs.push(l); await setPlace(l.id); }));
        ui.on(el, 'click', '[data-editplace]', () => placeForm('GODOWN', locs.find(l => l.id === place), async l => { locs = locs.map(x => (x.id === l.id ? l : x)); draw(); }, async l => { locs = locs.filter(x => x.id !== l.id); bulk = null; await setPlace('ALL'); }));
        ui.on(el, 'click', '[data-seg2="filter"] [data-v]', (e, b) => { filter = b.dataset.v; draw(); });
        ui.on(el, 'input', '[data-q]', (e, i) => { q = i.value; drawList(); });
        ui.on(el, 'click', '[data-cam]', async () => { try { const code = await HP.native.scan(); if (code) { q = code; el.querySelector('[data-q]').value = code; drawList(); } } catch (err) { ui.fail(err); } });
        ui.on(el, 'click', '[data-in]', (e, b) => stockMoveForm({ place, locs, items: [product(b.dataset.in)], dir: 'IN', onDone: reload }));
        ui.on(el, 'click', '[data-out]', (e, b) => stockMoveForm({ place, locs, items: [product(b.dataset.out)], dir: 'OUT', onDone: reload }));
        ui.on(el, 'click', '[data-history]', () => slipHistory(place, locs, reload));
        ui.on(el, 'click', '[data-everything]', () => { everything = true; drawList(); });
        ui.on(el, 'click', '[data-prod]', (e, b) => productActions(b.dataset.prod, reload));

        // ── Update many ──
        ui.on(el, 'click', '[data-bulk]', () => {
            if (bulk) return;
            if (place === 'ALL') return ui.toast(t('First pick the place: Shop counter or a godown (at the top).'), 'info');
            bulk = { dir: 'IN', items: {} };
            draw();
        });
        ui.on(el, 'click', '[data-cancelbulk]', async () => { if (await dropBulk()) draw(); });
        const setQty = (id, value) => {
            bulk.items[id] = { ...(bulk.items[id] || {}), qty: value };
            const r = el.querySelector(`[data-row="${id}"]`);
            if (r) r.classList.toggle('bg-accent-soft', num(value) > 0);
            drawBar();
        };
        ui.on(el, 'input', '[data-bq]', (e, i) => { if (bulk) setQty(i.dataset.bq, i.value); });
        ui.on(el, 'click', '[data-step]', (e, b) => {
            const inp = el.querySelector(`[data-bq="${b.dataset.id}"]`);
            if (!bulk || !inp) return;
            const v = Math.max(0, Math.round(((num(inp.value) || 0) + Number(b.dataset.step)) * 1000) / 1000);
            inp.value = v ? String(v) : '';
            setQty(b.dataset.id, inp.value);
        });
        ui.on(el, 'change', '[data-bu]', (e, s) => { if (bulk) { bulk.items[s.dataset.bu] = { ...(bulk.items[s.dataset.bu] || {}), unitId: s.value }; drawBar(); } });
        ui.on(el, 'click', '[data-seg2="bulkdir"] [data-v]', (e, b) => {
            if (!bulk) return;
            bulk.dir = b.dataset.v;
            for (const x of b.parentElement.querySelectorAll('[data-v]')) { const on = x === b; x.classList.toggle('bg-surface', on); x.classList.toggle('shadow-sm', on); x.classList.toggle('text-ink', on); x.classList.toggle('text-muted', !on); }
        });
        ui.on(el, 'click', '[data-update]', async (e, btn) => {
            const list = chosen();
            if (!bulk || !list.length) return ui.toast(t('Type the quantity of at least one item.'), 'error');
            // going out: the dispatch form asks where to and the driver's mobile, then makes the slip
            if (bulk.dir === 'OUT') return stockMoveForm({ place, locs, items: list.map(x => ({ ...x.p, qty: x.qty, unitId: x.unitId })), dir: 'OUT', onDone: async () => { bulk = null; await reload(); } });
            const words = list.map(x => `${x.p.name} ${fmt.qty(x.qty)} ${unitName(x.p, x.unitId)}`.trim()).join(', ');
            if (!(await M().sure(`${t('Stock in')} → ${placeLabel(place, locs)} · ${list.length} ${list.length === 1 ? t('item') : t('items')}: ${words}?`))) return;
            const items = list.map(x => ({ productId: x.p.id, qty: x.qty, unitId: x.unitId || null }));
            const sig = JSON.stringify([place, items]);
            if (bulk.sig !== sig) { bulk.sig = sig; bulk.clientId = uuid(); } // tapped again after a lost answer: not saved twice
            btn.disabled = true;
            let s;
            try { s = await api.post('/api/stock/slips', { kind: 'IN', locationId: place === SHOP ? null : place, items, clientId: bulk.clientId }); }
            catch (err) { btn.disabled = false; return ui.fail(err); }
            bulk = null;
            ui.toast(`${t('Stock in')} ${s.number}: ${s.items.length} ${s.items.length === 1 ? t('item') : t('items')}`);
            try { await reload(); } catch (err) { ui.fail(err); }
            await offerSlip(s);
        });
    },
});

// a product box with suggestions: pick an existing product or type a new name
function productPicker(root, products, onPick) {
    const inp = root.querySelector('[data-pname]'), box = root.querySelector('[data-psugg]');
    const show = () => {
        const s = inp.value.trim().toLowerCase();
        const hits = s ? products.filter(p => [p.name, p.sku, p.barcode].some(x => String(x || '').toLowerCase().includes(s))).slice(0, 8) : [];
        const exact = products.find(p => p.name.trim().toLowerCase() === s);
        box.innerHTML = String(s ? html`${hits.map(p => html`<button type="button" class="flex w-full items-center justify-between gap-2 border-b border-line-soft px-3 py-2.5 text-start text-sm last:border-0" data-pp="${p.id}"><span class="truncate">${p.name}</span><span class="shrink-0 text-xs text-muted">${fmt.qty(p.stock)} ${p.baseUnit || ''}</span></button>`)}
            ${exact ? '' : html`<div class="px-3 py-2 text-xs text-accent">${icon('plus', 'w-3.5 h-3.5 inline')} ${t('New product')}: “${inp.value.trim()}”</div>`}` : '');
        box.classList.toggle('hidden', !s);
        onPick(exact || null, inp.value.trim());
    };
    inp.addEventListener('input', show);
    box.addEventListener('click', e => { const b = e.target.closest('[data-pp]'); if (!b) return; const p = products.find(x => x.id === b.dataset.pp); inp.value = p.name; box.classList.add('hidden'); onPick(p, p.name); });
}

// ═════════════════════════ Add Godown Stock (home quick action) ═════════════════════════
HP.page('/m/stock/add', {
    title: 'Add Godown Stock', mobile: true, perm: 'godowns.manage',
    async render(el, params, query) {
        let [locs, units] = await Promise.all([api.get('/api/stock/locations'), api.get('/api/inventory/master/units').catch(() => [])]);
        locs = locs.filter(l => l.active !== false && l.kind === 'GODOWN');
        let place = query.at && (query.at === SHOP || locs.some(l => l.id === query.at)) ? query.at : locs.some(l => l.id === lastPlace()) ? lastPlace() : locs[0] ? locs[0].id : SHOP;
        let data = await api.get('/api/stock/at', { at: place });
        let picked = null;
        let run = []; // what was added in a row here (Save & Add Next): one slip of all of it at the end
        // one slip of the run: its items together, numbered first – last
        const runSlip = () => ({ ...run[run.length - 1], number: run.length > 1 ? `${run[0].number} – ${run[run.length - 1].number}` : run[0].number, items: run.flatMap(s => s.items), sender: "", biltyNo: "", note: "" });
        const draw = () => {
            ui.mount(el, html`<div class="label">${t('Godown')}</div>
              <div class="thin-scroll -mx-4 flex gap-2 overflow-x-auto px-4 pb-1">${[...locs.map(l => [l.id, l.name]), [SHOP, t('Shop counter')]].map(([v, l]) => html`<button type="button" class="chip shrink-0 normal-case ${v === place ? 'chip-on' : ''}" data-place="${v}">${l}</button>`)}
                <button type="button" class="chip shrink-0 normal-case" data-newplace>${icon('plus', 'w-3.5 h-3.5')}${t('New godown')}</button></div>
              <form class="mt-4 space-y-4" data-form novalidate autocomplete="off">
                <div class="relative"><label class="label" for="m-pname">${t('Product name')} *</label><input id="m-pname" class="input h-12" data-pname placeholder="${t('Type to find or add a product')}" autofocus>
                  <div class="absolute inset-x-0 z-20 mt-1 hidden max-h-64 overflow-y-auto rounded-xl border border-line bg-surface shadow-lg" data-psugg></div>
                  <p class="mt-1 text-xs text-muted" data-pinfo></p></div>
                <div class="grid grid-cols-2 gap-3"><div><label class="label">${t('Add stock')} *</label><input class="input h-12 text-lg font-bold" name="qty" inputmode="decimal" placeholder="0"></div>
                  <div><label class="label">${t('Unit')}</label><select class="input h-12" name="unitId" data-unit></select></div></div>
                <details class="rounded-xl border border-line px-3 py-2"><summary class="cursor-pointer text-sm font-medium">${t('More details (optional)')}</summary>
                  <div class="mt-3 grid grid-cols-12 gap-3">${ui.field({ label: 'SKU / barcode', name: 'sku', half: true })}${ui.field({ label: 'Purchase rate', name: 'cost', money: true, half: true, attr: { inputmode: 'decimal' } })}
                    ${ui.field({ label: 'Sale price', name: 'retailPrice', money: true, half: true, attr: { inputmode: 'decimal' } })}${ui.field({ label: 'Note', name: 'note', half: true })}</div></details>
                <div class="grid grid-cols-2 gap-2"><button type="button" class="btn btn-outline h-12 justify-center" data-save="next">${icon('plus')}${t('Save & Add Next')}</button><button type="button" class="btn btn-primary h-12 justify-center" data-save="done">${icon('check')}${t('Save')}</button></div>
                ${run.length ? html`<div class="flex items-center gap-2 rounded-xl bg-good-soft px-3 py-2 text-sm text-good"><span class="flex-1">${run.length} ${t('added in a row')}: ${run.map(s => s.items[0] ? s.items[0].name : '').join(', ')}</span><button type="button" class="btn btn-outline btn-sm shrink-0" data-runslip>${icon('receipt')}${t('Slip')}</button></div>` : ''}</form>`);
            const f = el.querySelector('[data-form]');
            const unit = f.querySelector('[data-unit]');
            const info = f.querySelector('[data-pinfo]');
            const fillUnits = p => {
                unit.innerHTML = String(p ? html`${unitsOf(p).map(u => html`<option value="${u.unitId}">${u.name}</option>`)}`
                    : html`${units.map(u => html`<option value="${u.id}" ${u.shortCode === 'Pcs' ? raw('selected') : ''}>${u.shortCode}</option>`)}`);
            };
            fillUnits(null);
            productPicker(f, data.products, (p, name) => {
                picked = p; fillUnits(p);
                info.textContent = p ? `${t('In this godown')}: ${fmt.qty(p.stock)} ${p.baseUnit || ''} · ${t('Total')}: ${fmt.qty(p.total)}` : name ? t('A new product will be made with this name.') : '';
                f.querySelector('details').open = !p && !!name;
            });
        };
        draw();
        // another godown starts a new run (its slip is for one place)
        const setPlace = async v => { place = v; if (v !== SHOP) setLastPlace(v); data = await api.get('/api/stock/at', { at: place }); picked = null; run = []; draw(); };
        ui.on(el, 'click', '[data-runslip]', () => { if (run.length) M().showSlip(stockSlip(runSlip()), ''); });
        ui.on(el, 'click', '[data-place]', (e, b) => setPlace(b.dataset.place).catch(ui.fail));
        ui.on(el, 'click', '[data-newplace]', () => placeForm('GODOWN', null, async l => { locs.push(l); await setPlace(l.id); }));
        ui.on(el, 'click', '[data-save]', async (e, btn) => {
            const f = el.querySelector('[data-form]');
            const v = ui.readForm(f);
            const name = f.querySelector('[data-pname]').value.trim();
            const qty = Number(String(v.qty || '').replace(',', '.'));
            if (!name) return ui.toast(t('Type the product name.'), 'error');
            if (!(qty > 0)) return ui.toast(t('Type the quantity.'), 'error');
            const unitTxt = (el.querySelector('[data-unit]').selectedOptions[0] || {}).textContent || '';
            if (!(await M().sure(`${picked ? '' : t('New product') + ' · '}${name}: +${fmt.qty(qty)} ${unitTxt} → ${placeLabel(place, locs)}?`))) return;
            btn.disabled = true;
            try {
                const body = { locationId: place === SHOP ? null : place, qty, unitId: v.unitId || null, note: v.note, clientId: uuid() };
                if (picked) body.productId = picked.id;
                else body.product = { name, baseUnitId: v.unitId || null, sku: v.sku, cost: v.cost, retailPrice: v.retailPrice };
                const r = await api.post('/api/stock/quick-add', body);
                const line = r.slip.items[0];
                ui.toast(`${r.product.name}: +${fmt.qty(line.qty)} ${line.unitName || ''} → ${placeLabel(place, locs)} (${t('now')} ${fmt.qty(line.left)})`);
                if (!run.some(x => x.id === r.slip.id)) run.push(r.slip);
                // Save: to the godown screen, then "Make the slip?" with everything added in this run
                if (btn.dataset.save === 'done') { const all = runSlip(); run = []; await M().go('/m/stock?at=' + place); return offerSlip(all); }
                data = await api.get('/api/stock/at', { at: place }); picked = null; draw();
            } catch (err) { ui.fail(err); btn.disabled = false; }
        });
    },
});

// ═════════════════════════ Transport Adda (stations / cargo terminals) ═════════════════════════
HP.page('/m/addas', {
    title: 'Transport Adda', mobile: true, perm: 'godowns.manage',
    async render(el, params, query) {
        let locs = (await api.get('/api/stock/locations')).filter(l => l.active !== false);
        const addas = () => locs.filter(l => l.kind === 'ADDA');
        let place = query.at && addas().some(l => l.id === query.at) ? query.at : addas()[0] ? addas()[0].id : '';
        let data = place ? await api.get('/api/stock/at', { at: place }) : { products: [] };
        let all = data.products;
        const draw = () => {
            const loc = locs.find(l => l.id === place);
            const held = data.products.filter(p => p.stock);
            ui.mount(el, html`<div class="thin-scroll -mx-4 flex gap-2 overflow-x-auto px-4 pb-1">${addas().map(a => html`<button type="button" class="chip shrink-0 normal-case ${a.id === place ? 'chip-on' : ''}" data-place="${a.id}">${a.name}</button>`)}
                <button type="button" class="chip shrink-0 normal-case" data-newplace>${icon('plus', 'w-3.5 h-3.5')}${t('New adda')}</button></div>
              ${loc ? html`<div class="mt-3 flex items-start gap-3 rounded-2xl border border-line bg-surface p-3.5 shadow-sm"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-bad-soft text-bad">${icon('truck', 'w-5 h-5')}</span>
                  <div class="min-w-0 flex-1"><div class="font-bold">${loc.name}</div><div class="text-xs text-muted">${[loc.address, loc.city].filter(Boolean).join(', ') || '—'}</div>${loc.contact || loc.phone ? html`<div class="text-xs text-muted">${[loc.contact, loc.phone].filter(Boolean).join(' · ')}</div>` : ''}</div>
                  ${loc.phone ? html`<a class="btn-icon !h-9 !w-9" href="tel:${String(loc.phone).replace(/[^\d+]/g, '')}" aria-label="${t('Call')}">${icon('smartphone')}</a>` : ''}<button type="button" class="btn-icon !h-9 !w-9" data-editplace aria-label="${t('Edit')}">${icon('edit')}</button></div>
                <div class="mt-3 grid grid-cols-2 gap-2"><button type="button" class="btn btn-primary h-12 justify-center" data-arrived>${icon('arrowDown')}${t('Goods arrived')}</button><button type="button" class="btn btn-outline h-12 justify-center" data-pickup ${held.length ? '' : raw('disabled')}>${icon('truck')}${t('Pick up · loader slip')}</button></div>
                <div class="mt-2 flex justify-end"><button type="button" class="btn btn-ghost btn-sm" data-history>${icon('receipt')}${t('Slips')}</button></div>
                <div class="eyebrow mb-2 mt-2">${t('Goods at this adda')} (${held.length})</div>
                <div data-list></div>`
                : M().empty('Add your first transport adda (cargo terminal) with the button above.')}`);
            if (loc) M().longList(el.querySelector('[data-list]'), held, p => html`<div class="flex items-center gap-3 px-4 py-3"><div class="min-w-0 flex-1"><div class="truncate font-medium">${p.name}</div><div class="text-xs text-muted">${t('Total stock')} ${fmt.qty(p.total)} ${p.baseUnit || ''}</div></div>
                <div class="text-end"><div class="text-lg font-bold ${p.stock < 0 ? 'text-bad' : ''}">${fmt.qty(p.stock)}</div><div class="text-[11px] text-muted">${p.baseUnit || ''}</div></div>
                <div class="flex flex-col gap-1"><button type="button" class="btn-icon !h-8 !w-8 bg-good-soft text-good" data-in="${p.id}" aria-label="${t('Stock in')}">${icon('plus', 'w-4 h-4')}</button><button type="button" class="btn-icon !h-8 !w-8 bg-bad-soft text-bad" data-out="${p.id}" aria-label="${t('Pick up')}">${icon('minus', 'w-4 h-4')}</button></div></div>`,
                { none: M().empty('Nothing is waiting at this adda.') });
        };
        const reload = async () => { data = place ? await api.get('/api/stock/at', { at: place }) : { products: [] }; all = data.products; draw(); };
        draw();
        const setPlace = async v => { place = v; history.replaceState(history.state, '', '/m/addas?at=' + v); await reload(); };
        ui.on(el, 'click', '[data-place]', (e, b) => setPlace(b.dataset.place).catch(ui.fail));
        ui.on(el, 'click', '[data-newplace]', () => placeForm('ADDA', null, async l => { locs.push(l); await setPlace(l.id); }));
        ui.on(el, 'click', '[data-editplace]', () => placeForm('ADDA', locs.find(l => l.id === place), async l => { locs = locs.map(x => (x.id === l.id ? l : x)); draw(); }, async l => { locs = locs.filter(x => x.id !== l.id); place = addas()[0] ? addas()[0].id : ''; await reload(); }));
        ui.on(el, 'click', '[data-history]', () => slipHistory(place, locs, reload));
        const product = id => all.find(p => p.id === id);
        ui.on(el, 'click', '[data-in]', (e, b) => stockMoveForm({ place, locs, items: [product(b.dataset.in)], dir: 'IN', onDone: reload }));
        ui.on(el, 'click', '[data-out]', (e, b) => stockMoveForm({ place, locs, items: [product(b.dataset.out)], dir: 'OUT', onDone: reload, loader: true }));
        ui.on(el, 'click', '[data-pickup]', () => stockMoveForm({ place, locs, items: all.filter(p => p.stock > 0).map(p => ({ ...p, qty: p.stock })), dir: 'OUT', onDone: reload, loader: true }));
        // goods arrived from another city: product (new or existing), quantity, sender, bilty no and its photo
        ui.on(el, 'click', '[data-arrived]', () => {
            let picked = null;
            ui.formDrawer({
                title: t('Goods arrived at the adda'), subtitle: placeLabel(place, locs), submit: t('Save stock in'),
                body: html`<div class="grid grid-cols-12 gap-4">
                    <div class="relative col-span-12"><label class="label">${t('Product name')} *</label><input class="input h-12" data-pname placeholder="${t('Type to find or add a product')}" autocomplete="off" autofocus>
                      <div class="absolute inset-x-0 z-20 mt-1 hidden max-h-56 overflow-y-auto rounded-xl border border-line bg-surface shadow-lg" data-psugg></div></div>
                    <div class="col-span-6"><label class="label">${t('Quantity')} *</label><input class="input h-12 text-lg font-bold" name="qty" inputmode="decimal" placeholder="0"></div>
                    <div class="col-span-6"><label class="label">${t('Unit')}</label><select class="input h-12" name="unitId" data-unit></select></div>
                    ${ui.field({ label: 'Sender city / vendor', name: 'sender', placeholder: 'e.g. Karachi · Lever Brothers' })}
                    ${ui.field({ label: 'Bilty / receipt no', name: 'biltyNo', half: true })}
                    ${ui.field({ label: 'Note', name: 'note', half: true, placeholder: 'optional' })}
                    ${M().photoBox('bilty', 'Bilty photo')}</div>`,
                async onMount(form) {
                    M().bindPhotos(form);
                    const units = await api.get('/api/inventory/master/units').catch(() => []);
                    const unit = form.querySelector('[data-unit]');
                    const fill = p => { unit.innerHTML = String(p ? html`${unitsOf(p).map(u => html`<option value="${u.unitId}">${u.name}</option>`)}` : html`${units.map(u => html`<option value="${u.id}" ${u.shortCode === 'Ctn' ? raw('selected') : ''}>${u.shortCode}</option>`)}`); };
                    fill(null);
                    productPicker(form, all, p => { picked = p; fill(p); });
                },
                async onSubmit(v, d, form) {
                    const name = form.querySelector('[data-pname]').value.trim();
                    const qty = Number(String(v.qty || '').replace(',', '.'));
                    if (!name) throw new Error(t('Type the product name.'));
                    if (!(qty > 0)) throw new Error(t('Type the quantity.'));
                    if (!(await M().sure(`${picked ? '' : t('New product') + ' · '}${name}: +${fmt.qty(qty)} ${(form.querySelector('[data-unit]').selectedOptions[0] || {}).textContent || ''} ${t('at')} ${placeLabel(place, locs)}${v.biltyNo ? ` · ${t('Bilty')} ${v.biltyNo}` : ''}?`))) return;
                    const body = { locationId: place, qty, unitId: v.unitId || null, sender: v.sender, biltyNo: v.biltyNo, note: v.note, clientId: uuid(), ...(picked ? { productId: picked.id } : { product: { name, baseUnitId: v.unitId || null } }) };
                    const r = await api.post('/api/stock/quick-add', body);
                    await M().uploadPhotos('STOCK_SLIP', r.slip.id, 'BILTY', M().photosOf(form, 'bilty'));
                    d.close(); ui.toast(`${r.product.name}: +${fmt.qty(r.slip.items[0].qty)} ${r.slip.items[0].unitName || ''} ${t('at')} ${placeLabel(place, locs)}`);
                    await reload();
                },
            });
        });
    },
});
