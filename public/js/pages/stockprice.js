// Stock & Price Management: one page to change the Retail, Wholesale and Cost price and the Stock of one product, of the
// ticked products or of every product, without opening products one by one; with the history of every change.
// Its menu (the shop's requirement): Stock List | Edit SKU / Barcode | Bulk SKU Edit | Stock Adjustment | Low Stock Alert
// | History — each its own address under /stock-price (…/sku, …/bulk-sku, …/adjust, …/low-stock, …/history).
// Cost prices show only with "View cost price & profit"; changes need "Stock edit & adjustment" (inventory.edit).
// Product Cost Price List: every product with what it costs the shop (search, filters, sorting, Excel).
// Both read /api/inventory/stock-price; changes go to /api/inventory/stock-price/save (prices on the product, stock as
// a stock movement, each change also in the history), so the POS, inventory and billing use them at once.
const { html, raw, icon, api, ui, fmt, t } = HP;

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16); }));
const FIELDS = { retailPrice: 'Retail Price', wholesalePrice: 'Wholesale Price', cost: 'Cost Price' };
const LOGFIELD = { RETAIL: 'Retail price', WHOLESALE: 'Wholesale price', COST: 'Cost price', STOCK: 'Stock' };
const REASONS = [['PURCHASE', 'Purchase stock'], ['OPENING', 'Opening stock'], ['RETURN', 'Customer return'], ['DAMAGED', 'Damaged stock'], ['ADJUSTMENT', 'Manual adjustment']];
const rupees = paisa => (paisa === null || paisa === undefined ? '' : (paisa / 100).toFixed(2).replace(/\.00$/, ''));
const hasStock = p => p.type !== 'SERVICE' && p.type !== 'SERIAL';
// every word typed must be somewhere in the name, SKU, barcode or variant (so "juice mango" finds "Juice (Mango)")
const matches = (p, q) => !q || q.split(/\s+/).filter(Boolean).every(w => [p.name, p.sku, p.barcode, p.variantLabel].some(v => String(v || '').toLowerCase().includes(w)));
const byName = (a, b) => a.name.localeCompare(b.name);
// the first alternate unit is edited in the table (1 base unit = factor of it); further ones stay as they are (product form)
const loadData = async () => {
    const d = await api.get('/api/inventory/stock-price');
    for (const p of d.products) { const a = (p.altUnits || [])[0]; p.altUnitId = a ? a.unitId : ''; p.altFactor = a ? Number(a.factor) : null; }
    d.units = d.units || [];
    return d;
};
const TEXTS = { name: 'name', baseUnitId: 'base unit', altUnitId: 'alternate unit', altFactor: 'conversion' };

// save in parts of 400 products (one server transaction each), all under one batch id. The dialog keeps its batch id,
// so when a later part fails and Apply is pressed again, the server skips the products that part 1 already changed
// (an Increase by 10 is never applied twice).
async function saveChanges(changes, { reason = 'ADJUSTMENT', note = '', batchId = uuid() } = {}) {
    let updated = 0;
    for (let i = 0; i < changes.length; i += 400) {
        try {
            const r = await api.post('/api/inventory/stock-price/save', { changes: changes.slice(i, i + 400), reason, note, batchId });
            updated += r.updated;
        } catch (err) {
            if (i) err.message = `${err.message} ${i} of ${changes.length} products were saved; press Apply again to finish the rest.`;
            throw err;
        }
    }
    return updated;
}

// the filters shared by both pages: search, category, brand (and supplier on Stock & Price)
function filterBar(data, f, { supplier } = {}) {
    const opts = (list, cur) => list.map(([v, l]) => html`<option value="${v}" ${v === cur ? raw('selected') : ''}>${l}</option>`);
    const cats = [...new Map(data.products.filter(p => p.categoryId).map(p => [p.categoryId, p.category])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    const brands = [...new Map(data.products.filter(p => p.brandId).map(p => [p.brandId, p.brand])).entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    return html`<div class="relative w-full max-w-sm"><span class="absolute inset-y-0 start-3 flex items-center text-muted">${icon('search')}</span><input class="input ps-9" placeholder="${t('Search name, barcode or SKU')}" data-f="q" value="${f.q}" autocomplete="off" aria-label="Search products"></div>
      <select class="input w-44" data-f="cat" aria-label="Category"><option value="">${t('All categories')}</option>${opts(cats, f.cat)}</select>
      <select class="input w-44" data-f="brand" aria-label="Brand"><option value="">${t('All brands')}</option>${opts(brands, f.brand)}</select>
      ${supplier ? html`<select class="input w-48" data-f="vendor" aria-label="Supplier"><option value="">${t('All suppliers')}</option>${opts(data.vendors.map(v => [v.id, v.name]), f.vendor)}</select>` : ''}`;
}

// ═════════════════════════ Stock & Price Management ═════════════════════════
const TABS = [['products', 'Stock List'], ['sku', 'Edit SKU / Barcode'], ['bulk-sku', 'Bulk SKU Edit'], ['adjust', 'Stock Adjustment'], ['low', 'Low Stock Alert'], ['history', 'Stock & Price History']];
const SECTION = { sku: 'sku', 'bulk-sku': 'bulk-sku', adjust: 'adjust', 'low-stock': 'low', low: 'low', history: 'history' };
const urlOf = tab => (tab === 'products' ? '/stock-price' : tab === 'low' ? '/stock-price/low-stock' : `/stock-price/${tab}`);
// Low Stock Alert: the user's own quantity per product (no automatic one). Status as in the shop's table: In Stock,
// Low Stock (at or below the quantity), Out of Stock (zero or less), Alert Disabled (no quantity, or switched off).
const alertOf = p => (p.stockAlertOn !== false && p.stockAlert !== null && p.stockAlert !== undefined && Number(p.stockAlert) > 0 ? Number(p.stockAlert) : 0);
const STATUS = { IN: ['In Stock', 'good'], LOW: ['Low Stock', 'warn'], OUT: ['Out of Stock', 'bad'], OFF: ['Alert Disabled', 'gray'] };
const statusOf = p => { const a = alertOf(p); return !a ? 'OFF' : p.stock <= 0 ? 'OUT' : p.stock <= a ? 'LOW' : 'IN'; };
const ean13 = () => { const d = '20' + Array.from({ length: 10 }, () => Math.floor(Math.random() * 10)).join(''); const s = d.split('').reduce((a, c, i) => a + Number(c) * (i % 2 ? 3 : 1), 0); return d + ((10 - (s % 10)) % 10); };
const AMBER = '!border-amber-500 ring-2 ring-amber-300/50';
const stockPricePage = {
    title: 'Stock & Price Management', perm: ['inventory.edit', 'inventory.add', 'purchases.manage', 'reports.view'],
    async render(el, params, query) {
        let data = { products: [], vendors: [], canEdit: false };
        const f = { q: '', cat: '', brand: '', vendor: '' };
        let vendorIds = null; // products bought from the chosen supplier
        let tab = SECTION[params.section] || (query.tab === 'history' ? 'history' : 'products');
        if (params.section && !SECTION[params.section]) { HP.router.navigate('/stock-price', { replace: true }); return; }
        const codeEdits = {}; // Edit SKU / Barcode: id → { sku?, barcode? } typed, not saved yet
        const alertEdits = {}; // Low Stock Alert: id → { stockAlert?, stockAlertOn? } typed, not saved yet
        const adjEdits = {}; // Stock Adjustment: id → { op, qty } typed, not saved yet
        const low = { status: query.status && STATUS[query.status] ? query.status : '', sort: 'stock' };
        const bulk = { prefix: '', start: 1, digits: 4, scope: 'picked-empty', find: '', replace: '', barcodes: false, plan: null };
        const picked = new Set(); // ticked product ids
        const edits = {}; // id → { retailPrice, wholesalePrice, cost, stock, name, baseUnitId, altUnitId, altFactor } typed in the table, not saved yet
        let hist = { rows: [], q: '', field: '', from: '', to: '', productId: query.product || '' };

        const list = () => {
            const q = f.q.trim().toLowerCase();
            return data.products.filter(p => matches(p, q) && (!f.cat || p.categoryId === f.cat) && (!f.brand || p.brandId === f.brand) && (!vendorIds || vendorIds.has(p.id)));
        };
        const editCount = () => Object.keys(edits).length;

        const lowCount = () => data.products.filter(p => p.stock !== null && ['LOW', 'OUT'].includes(statusOf(p))).length;
        const tabLabel = ([k, l]) => [k, k === 'low' && lowCount() ? html`${t(l)} <span class="ms-1 rounded-full bg-amber-100 px-1.5 text-xs font-semibold text-amber-800 dark:bg-amber-500/20 dark:text-amber-200">${lowCount()}</span>` : t(l)];
        function frame() {
            ui.mount(el, html`${ui.pageHeader({ title: t('Stock & Price Management'), subtitle: 'Search any product, tick one, several or all, and change names, units, SKU and barcodes, Retail, Wholesale and Cost prices, Stock and low-stock alerts in one place.' })}
              <div class="mb-4 overflow-x-auto thin-scroll" data-tabbar>${ui.tabs('sp', TABS.map(tabLabel), tab)}</div>
              <div data-body></div>`);
            draw();
        }
        const refreshTabs = () => { const bar = el.querySelector('[data-tabbar]'); if (bar) bar.innerHTML = String(ui.tabs('sp', TABS.map(tabLabel), tab)); };
        function draw() { return ({ history: drawHistory, sku: drawSku, 'bulk-sku': drawBulk, adjust: drawAdjust, low: drawLow }[tab] || drawProducts)(); }

        // ── products ──
        function drawProducts() {
            const rows = list();
            const sel = [...picked].filter(id => data.products.some(p => p.id === id)).length;
            const can = data.canEdit;
            const cell = (p, k) => {
                const e = edits[p.id] || {};
                const v = e[k] !== undefined ? e[k] : p[k];
                return html`<input class="input h-8 w-24 text-right tabular-nums ${e[k] !== undefined ? '!border-amber-500 ring-2 ring-amber-300/50' : ''}" type="number" min="0" step="0.01" value="${rupees(v)}" placeholder="${k === 'wholesalePrice' ? '—' : '0'}" data-cell="${k}" data-id="${p.id}" aria-label="${FIELDS[k]} of ${p.name}" ${can ? '' : raw('disabled')}>`;
            };
            const stockCell = p => {
                if (p.stock === null) return html`<span class="text-muted">${t('Service')}</span>`;
                const e = edits[p.id] || {};
                const v = e.stock !== undefined ? e.stock : p.stock;
                return html`<div class="flex items-center justify-end gap-1"><input class="input h-8 w-20 text-right tabular-nums ${e.stock !== undefined ? '!border-amber-500 ring-2 ring-amber-300/50' : ''} ${p.stock < 0 ? 'text-bad' : ''}" type="number" step="any" value="${v}" data-cell="stock" data-id="${p.id}" aria-label="Stock of ${p.name}" title="${p.type === 'SERIAL' ? t('Counted by serial / IMEI: change it on the product') : t('Type the exact stock count')}" ${can && hasStock(p) ? '' : raw('disabled')}><span class="w-9 text-start text-xs text-muted">${p.baseUnit}</span></div>${p.elsewhere ? html`<div class="mt-0.5 text-[11px] text-muted" title="${t('The stock here is the total of every place; an exact count changes the shop counter part.')}">${t('incl.')} ${fmt.qty(p.elsewhere)} ${t('in godowns')}</div>` : ''}`;
            };
            const amber = on => (on ? '!border-amber-500 ring-2 ring-amber-300/50' : '');
            const val = (p, k) => { const e = edits[p.id] || {}; return e[k] !== undefined ? e[k] : p[k]; };
            // the name, typed over in place (Save All Changes); the new name shows in the POS, inventory and reports
            const nameCell = p => (can ? html`<input class="input h-8 w-full min-w-[12rem] font-medium ${p.active ? '' : 'text-muted line-through'} ${amber((edits[p.id] || {}).name !== undefined)}" value="${val(p, 'name')}" maxlength="160" data-cell="name" data-id="${p.id}" aria-label="Name of ${p.name}" title="${t('Type a new name, then Save All Changes')}">`
                : html`<div class="font-medium ${p.active ? '' : 'text-muted line-through'}">${p.name}</div>`);
            const unitOpts = (cur, none) => html`<option value="">${none}</option>${data.units.map(u => html`<option value="${u.id}" ${u.id === cur ? raw('selected') : ''}>${u.shortCode || u.name}</option>`)}`;
            // base unit, and "1 base = [n] [alternate unit]" (as on the product form: 1 Ctn = 12 Dzn)
            const unitsCell = p => {
                const e = edits[p.id] || {}, base = val(p, 'baseUnitId') || '', alt = val(p, 'altUnitId') || '', fac = val(p, 'altFactor');
                const baseName = (data.units.find(u => u.id === base) || {}).shortCode || t('base');
                const more = (p.altUnits || []).length - 1;
                const dis = can ? '' : raw('disabled');
                return html`<div class="flex items-center gap-1"><select class="input h-8 w-20 px-2 text-xs ${amber(e.baseUnitId !== undefined)}" data-cell="baseUnitId" data-id="${p.id}" aria-label="Base unit of ${p.name}" title="${t('Base unit: stock is counted in it')}" ${dis}>${unitOpts(base, '—')}</select></div>
                  <div class="mt-1 flex items-center gap-1 text-xs text-muted" title="${t('Alternate unit: 1 base unit = this many of it (e.g. 1 Ctn = 12 Dzn)')}"><span class="whitespace-nowrap">1 ${baseName} =</span><input class="input h-7 w-16 px-1.5 text-right text-xs tabular-nums ${amber(e.altFactor !== undefined)} ${alt && !(fac > 0) ? '!border-rose-500' : ''}" type="number" min="0" step="any" value="${fac === null || fac === undefined ? '' : fac}" placeholder="${alt ? '?' : ''}" data-cell="altFactor" data-id="${p.id}" aria-label="Conversion for ${p.name}" ${dis}><select class="input h-7 w-20 px-1.5 text-xs ${amber(e.altUnitId !== undefined)}" data-cell="altUnitId" data-id="${p.id}" aria-label="Alternate unit of ${p.name}" ${dis}>${unitOpts(alt, t('none'))}</select>${more > 0 ? html`<span title="${t('More alternate units: change them on the product')}">+${more}</span>` : ''}</div>`;
            };
            const box = el.querySelector('[data-body]');
            const cost = data.canSeeCost;
            ui.mount(box, html`<div class="card card-pad mb-3 flex flex-wrap items-end gap-3">${filterBar(data, f, { supplier: true })}
                <div class="ms-auto flex gap-2"><button class="btn btn-outline" data-excel>${icon('download')}${t('Export to Excel')}</button></div></div>
              <div class="card mb-3 flex flex-wrap items-center gap-2 px-4 py-3">
                <span class="me-2 text-sm"><b>${sel}</b> ${t('selected')} · ${rows.length} ${t('in this list')} · ${data.products.length} ${t('products')}</span>
                ${can ? html`<button class="btn btn-sm btn-outline" data-bulk="retailPrice">${icon('tag')}${t('Update Retail Price')}</button>
                  <button class="btn btn-sm btn-outline" data-bulk="wholesalePrice">${icon('tag')}${t('Update Wholesale Price')}</button>
                  ${cost ? html`<button class="btn btn-sm btn-outline" data-bulk="cost">${icon('coins')}${t('Update Cost Price')}</button>` : ''}
                  <button class="btn btn-sm btn-outline" data-bulk="stock">${icon('package')}${t('Update Stock')}</button>
                  <span class="ms-auto flex gap-2">${editCount() ? html`<button class="btn btn-sm btn-ghost" data-discard>${t('Discard')}</button>` : ''}<button class="btn btn-sm btn-primary" data-saveall ${editCount() ? '' : raw('disabled')}>${icon('check')}<span data-savelabel>${t('Save All Changes')}${editCount() ? ` (${editCount()})` : ''}</span></button></span>`
                : html`<span class="text-sm text-muted">${t('You can view prices and stock. Changing them needs the "Edit products" permission.')}</span>`}
              </div>
              ${rows.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr>
                  <th class="w-10"><input type="checkbox" class="check" data-all aria-label="Select all in this list" ${rows.length && rows.every(p => picked.has(p.id)) ? raw('checked') : ''}></th>
                  <th>${t('Product')}</th><th>${t('Units')}</th><th class="!text-right">${t('Stock')}</th><th class="!text-right">${t('Retail')}</th><th class="!text-right">${t('Wholesale')}</th>${cost ? html`<th class="!text-right">${t('Cost')}</th>` : ''}<th></th></tr></thead>
                <tbody>${rows.map(p => html`<tr class="${picked.has(p.id) ? 'bg-accent-soft' : ''}">
                  <td><input type="checkbox" class="check" data-pick="${p.id}" aria-label="Select ${p.name}" ${picked.has(p.id) ? raw('checked') : ''}></td>
                  <td>${nameCell(p)}<div class="mt-0.5 text-xs text-muted"><span class="font-mono">${[p.sku, p.barcode].filter(Boolean).join(' · ') || '—'}</span>${p.category || p.brand ? html` · ${[p.category, p.brand].filter(Boolean).join(' · ')}` : ''}</div></td>
                  <td>${unitsCell(p)}</td>
                  <td class="num">${stockCell(p)}</td><td class="num">${cell(p, 'retailPrice')}</td><td class="num">${cell(p, 'wholesalePrice')}</td>${cost ? html`<td class="num">${cell(p, 'cost')}</td>` : ''}
                  <td class="whitespace-nowrap">${can ? html`<button class="btn-icon !h-8 !w-8 border-0" data-onecode="${p.id}" title="${t('Edit SKU / Barcode')}" aria-label="Edit SKU of ${p.name}">${icon('barcode')}</button>` : ''}${can && hasStock(p) ? html`<button class="btn-icon !h-8 !w-8 border-0" data-onestock="${p.id}" title="${t('Change stock (+ / − / exact) with a reason')}" aria-label="Change stock of ${p.name}">${icon('package')}</button>` : ''}<button class="btn-icon !h-8 !w-8 border-0" data-hist="${p.id}" title="${t('History')}" aria-label="History of ${p.name}">${icon('clock')}</button></td></tr>`)}</tbody></table></div>`
                : ui.empty({ iconName: 'package', title: data.products.length ? 'No products match' : 'No products yet', text: data.products.length ? 'Try another search or filter.' : 'Add products under Inventory → Products.' })}`);
        }

        // the products a bulk change is for
        const scopeRows = scope => (scope === 'picked' ? data.products.filter(p => picked.has(p.id)) : scope === 'list' ? list() : data.products);
        const scopeField = (scope0) => {
            const n = { picked: picked.size, list: list().length, all: data.products.length };
            return html`<div class="col-span-12"><div class="label">${t('Apply to')}</div><div class="grid gap-2 sm:grid-cols-3">${[['picked', 'Selected products'], ['list', 'All products in this list'], ['all', 'All products']].map(([v, l]) => html`<label class="flex cursor-pointer items-start gap-2 rounded-xl border border-line p-3 text-sm has-[:checked]:border-accent has-[:checked]:bg-accent-soft ${n[v] ? '' : 'opacity-50'}"><input type="radio" name="scope" value="${v}" class="mt-0.5" ${v === scope0 ? raw('checked') : ''} ${n[v] ? '' : raw('disabled')}><span><b>${t(l)}</b><span class="block text-xs text-muted">${n[v]} ${t('products')}</span></span></label>`)}</div></div>`;
        };
        const firstScope = () => (picked.size ? 'picked' : list().length < data.products.length ? 'list' : 'all');
        const radio = (form, name) => (form.querySelector(`[name="${name}"]:checked`) || {}).value;

        // Update Retail / Wholesale / Cost Price for the ticked, the listed or all products
        function priceDialog(field) {
            const METHODS = [['SET', 'Set to this amount (Rs)'], ['ADD', 'Increase by Rs'], ['SUB', 'Decrease by Rs'], ['ADDP', 'Increase by %'], ['SUBP', 'Decrease by %'], ...(field === 'cost' || !data.canSeeCost ? [] : [['MARGIN', 'Cost + margin %']]), ...(field === 'wholesalePrice' ? [['RETAILLESS', 'Retail price − %'], ['CLEAR', 'Remove the wholesale price']] : [])];
            const d = ui.modal({
                title: `${t(`Update ${FIELDS[field]}`)}`, subtitle: field === 'wholesalePrice' ? t('Each product keeps its own wholesale rate: % changes apply to each one\'s own price.') : t('Only this price is changed — nothing else on the products.'), width: 640,
                body: html`<form class="grid grid-cols-12 gap-4" data-form novalidate>${scopeField(firstScope())}
                    ${ui.field({ label: 'How', name: 'method', type: 'select', options: METHODS, half: true })}
                    ${ui.field({ label: 'Amount (Rs) or %', name: 'value', type: 'number', half: true, min: 0, attr: { step: 'any', autofocus: true } })}
                    ${ui.field({ label: 'Round the new price to', name: 'round', type: 'select', half: true, options: [['0', 'No rounding (paisa)'], ['100', 'Whole rupee'], ['500', 'Nearest Rs 5'], ['1000', 'Nearest Rs 10']] })}
                    ${ui.field({ label: 'Note (kept in the history)', name: 'note', half: true, placeholder: 'e.g. company rate list Dec 2026' })}
                    <div class="col-span-12 rounded-xl bg-surface-2 p-3 text-sm" data-preview></div></form>`,
                footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-apply>${icon('check')}${t('Apply')}</button>`,
            });
            const form = d.el.querySelector('[data-form]');
            const batchId = uuid();
            const plan = () => {
                const scope = radio(form, 'scope'), method = form.querySelector('[name=method]').value, v = Number(form.querySelector('[name=value]').value), round = Number(form.querySelector('[name=round]').value);
                const valueNeeded = method !== 'CLEAR';
                if (valueNeeded && !(v >= 0 && form.querySelector('[name=value]').value !== '')) return { error: t('Type the amount or %.') };
                const rnd = x => (round ? Math.round(x / round) * round : Math.round(x));
                const out = [], skipped = [];
                for (const p of scopeRows(scope)) {
                    const cur = p[field];
                    let next;
                    if (method === 'SET') next = fmt.toPaisa(v);
                    else if (method === 'CLEAR') next = null;
                    else if (method === 'MARGIN') next = p.cost ? rnd(p.cost * (1 + v / 100)) : undefined;
                    else if (method === 'RETAILLESS') next = p.retailPrice ? rnd(p.retailPrice * (1 - v / 100)) : undefined;
                    else if (cur === null || cur === undefined) next = undefined; // no wholesale price yet: a +/− has nothing to start from
                    else if (method === 'ADD') next = cur + fmt.toPaisa(v);
                    else if (method === 'SUB') next = cur - fmt.toPaisa(v);
                    else if (method === 'ADDP') next = rnd(cur * (1 + v / 100));
                    else if (method === 'SUBP') next = rnd(cur * (1 - v / 100));
                    if (method !== 'SET' && method !== 'CLEAR' && next !== undefined && round && !['MARGIN', 'RETAILLESS', 'ADDP', 'SUBP'].includes(method)) next = rnd(next);
                    if (next === undefined) { skipped.push(p); continue; }
                    if (next !== null && next < 0) next = 0;
                    if (next === cur || (next === null && (cur === null || cur === undefined))) continue;
                    out.push({ p, cur, next });
                }
                return { out, skipped, scope };
            };
            const preview = () => {
                const r = plan();
                d.el.querySelector('[data-preview]').innerHTML = String(r.error ? html`<span class="text-muted">${r.error}</span>` : html`<b>${r.out.length}</b> ${t('products will change')}${r.skipped.length ? html` · <span class="text-warn">${r.skipped.length} ${t('skipped (no price to start from)')}</span>` : ''}
                    ${r.out.slice(0, 5).map(x => html`<div class="mt-1 flex justify-between gap-3 text-xs"><span class="truncate">${x.p.name}</span><span class="whitespace-nowrap tabular-nums">${x.cur === null || x.cur === undefined ? '—' : fmt.money(x.cur)} → <b>${x.next === null ? '—' : fmt.money(x.next)}</b></span></div>`)}${r.out.length > 5 ? html`<div class="mt-1 text-xs text-muted">… ${r.out.length - 5} ${t('more')}</div>` : ''}`);
            };
            form.addEventListener('input', preview); form.addEventListener('change', preview); preview();
            d.el.querySelector('[data-apply]').addEventListener('click', async e => {
                const r = plan();
                if (r.error) return ui.toast(r.error, 'error');
                if (!r.out.length) return ui.toast(t('Nothing to change: the prices are already like this.'), 'info');
                if (!(await ui.confirm({ title: `${t(`Update ${FIELDS[field]}`)}: ${r.out.length} ${t('products')}?`, message: t('The new prices are used by the POS at once. Every change is kept in the history.'), ok: t('Update prices') }))) return;
                e.target.disabled = true;
                try {
                    const n = await saveChanges(r.out.map(x => ({ productId: x.p.id, [field]: x.next })), { note: form.querySelector('[name=note]').value, batchId });
                    d.close(); ui.toast(`${t(FIELDS[field])}: ${n} ${t('products updated')}`); await reload();
                } catch (err) { e.target.disabled = false; ui.fail(err); }
            });
        }

        // Update Stock: + / − / exact count, for one product, the ticked, the listed or all products, with the reason
        function stockDialog(only) {
            const one = only ? data.products.find(p => p.id === only) : null;
            const d = ui.modal({
                title: one ? `${t('Stock')}: ${one.name}` : t('Update Stock'), subtitle: one ? `${t('Now')}: ${fmt.qty(one.stock)} ${one.baseUnit}` : t('Increase, decrease or set the exact stock of many products at once.'), width: 640,
                body: html`<form class="grid grid-cols-12 gap-4" data-form novalidate>${one ? '' : scopeField(firstScope())}
                    <div class="col-span-12"><div class="label">${t('Change')}</div>${ui.seg('op', [['ADD', t('Increase (+)')], ['REMOVE', t('Decrease (−)')], ['SET', t('Set exact quantity')]], 'ADD')}</div>
                    ${ui.field({ label: one ? `Quantity (${one.baseUnit || 'base unit'})` : 'Quantity (in each product\'s base unit)', name: 'qty', type: 'number', half: true, min: 0, attr: { step: 'any', autofocus: true } })}
                    ${ui.field({ label: 'Reason', name: 'reason', type: 'select', half: true, options: REASONS })}
                    ${ui.field({ label: 'Note (kept in the history)', name: 'note', placeholder: 'e.g. 3 cartons torn in transit' })}
                    <div class="col-span-12 rounded-xl bg-surface-2 p-3 text-sm" data-preview></div></form>`,
                footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-apply>${icon('check')}${t('Apply')}</button>`,
            });
            const form = d.el.querySelector('[data-form]');
            let op = 'ADD';
            const batchId = uuid();
            const reasonFor = { ADD: 'PURCHASE', REMOVE: 'DAMAGED', SET: 'ADJUSTMENT' };
            form.querySelector('[name=reason]').value = reasonFor[op];
            const plan = () => {
                const raw2 = form.querySelector('[name=qty]').value, qty = Number(raw2);
                if (raw2 === '' || !(qty >= 0)) return { error: t('Type the quantity.') };
                const rows = one ? [one] : scopeRows(radio(form, 'scope'));
                const ok = rows.filter(hasStock), skipped = rows.length - ok.length;
                const out = ok.map(p => ({ p, after: op === 'ADD' ? Calc.q3(p.stock + qty) : op === 'REMOVE' ? Calc.q3(p.stock - qty) : Calc.q3(qty) })).filter(x => x.after !== x.p.stock);
                return { out, skipped, qty };
            };
            const preview = () => {
                const r = plan();
                d.el.querySelector('[data-preview]').innerHTML = String(r.error ? html`<span class="text-muted">${r.error}</span>` : html`<b>${r.out.length}</b> ${t('products will change')}${r.skipped ? html` · <span class="text-warn">${r.skipped} ${t('skipped (services and serial / IMEI products)')}</span>` : ''}
                    ${r.out.slice(0, 5).map(x => html`<div class="mt-1 flex justify-between gap-3 text-xs"><span class="truncate">${x.p.name}</span><span class="whitespace-nowrap tabular-nums">${fmt.qty(x.p.stock)} → <b class="${x.after < 0 ? 'text-bad' : ''}">${fmt.qty(x.after)}</b> ${x.p.baseUnit}</span></div>`)}${r.out.length > 5 ? html`<div class="mt-1 text-xs text-muted">… ${r.out.length - 5} ${t('more')}</div>` : ''}`);
            };
            form.addEventListener('click', e => { const b = e.target.closest('[data-seg=op] [data-v]'); if (!b) return; op = b.dataset.v; form.querySelectorAll('[data-seg=op] button').forEach(x => x.classList.toggle('on', x.dataset.v === op)); form.querySelector('[name=reason]').value = reasonFor[op]; preview(); });
            form.addEventListener('input', preview); form.addEventListener('change', preview); preview();
            d.el.querySelector('[data-apply]').addEventListener('click', async e => {
                const r = plan();
                if (r.error) return ui.toast(r.error, 'error');
                if (!r.out.length) return ui.toast(t('Nothing to change.'), 'info');
                if (!one && !(await ui.confirm({ title: `${t('Update Stock')}: ${r.out.length} ${t('products')}?`, message: t('Stock changes at once in inventory and on the POS. Every change is kept in the history.'), ok: t('Update stock') }))) return;
                e.target.disabled = true;
                try {
                    const n = await saveChanges(r.out.map(x => ({ productId: x.p.id, stock: { op, qty: r.qty } })), { reason: form.querySelector('[name=reason]').value, note: form.querySelector('[name=note]').value, batchId });
                    d.close(); ui.toast(`${t('Stock')}: ${n} ${t('products updated')}`); await reload();
                } catch (err) { e.target.disabled = false; ui.fail(err); }
            });
        }

        // Save All Changes typed in the table (prices and exact stock counts)
        // the alternate units a product gets from what was typed: the first one changed or removed, any others kept
        const altUnitsOf = (p, e) => {
            const unitId = e.altUnitId !== undefined ? e.altUnitId : p.altUnitId, factor = e.altFactor !== undefined ? e.altFactor : p.altFactor;
            const first = (p.altUnits || [])[0];
            const rest = (p.altUnits || []).slice(1);
            return unitId ? [{ unitId, factor, price: first && first.unitId === unitId ? first.price : null }, ...rest] : rest;
        };
        const unitName = id => (data.units.find(u => u.id === id) || {}).shortCode || '—';
        const unitsText = (base, alt) => [unitName(base), ...alt.map(a => `1 ${unitName(base)} = ${fmt.qty(a.factor)} ${unitName(a.unitId)}`)].join(', ');
        function saveAll() {
            const ids = Object.keys(edits);
            if (!ids.length) return;
            // a unit needs its number, and cannot be the base unit as well
            for (const id of ids) {
                const p = data.products.find(x => x.id === id), e = edits[id];
                if (e.altUnitId === undefined && e.altFactor === undefined && e.baseUnitId === undefined) continue;
                const base = e.baseUnitId !== undefined ? e.baseUnitId : p.baseUnitId;
                const alt = altUnitsOf(p, e);
                if (alt.some(a => !(Number(a.factor) > 0))) return ui.toast(`"${p.name}": ${t('type how many of the alternate unit make 1 base unit')}`, 'error');
                if (alt.some(a => a.unitId === base)) return ui.toast(`"${p.name}": ${t('an alternate unit cannot be the base unit')}`, 'error');
            }
            const stockN = ids.filter(id => edits[id].stock !== undefined).length;
            const d = ui.modal({
                title: `${t('Save All Changes')}: ${ids.length} ${t('products')}`, subtitle: t('Names, units, prices and stock typed in the table'), width: 560,
                body: html`<form class="grid grid-cols-12 gap-4" data-form novalidate>
                    <div class="col-span-12 max-h-52 overflow-y-auto thin-scroll rounded-xl bg-surface-2 p-3 text-xs">${ids.map(id => { const p = data.products.find(x => x.id === id); const e = edits[id]; const units = e.baseUnitId !== undefined || e.altUnitId !== undefined || e.altFactor !== undefined; return html`<div class="py-0.5"><b>${p.name}</b>: ${[...Object.entries(e).filter(([k]) => !TEXTS[k] || k === 'name').map(([k, v]) => (k === 'name' ? `${t('name')} → "${v}"` : k === 'stock' ? `${t('stock')} ${fmt.qty(p.stock)} → ${fmt.qty(v)}` : `${t(FIELDS[k]).toLowerCase()} ${p[k] === null ? '—' : fmt.money(p[k])} → ${v === null ? '—' : fmt.money(v)}`)),
                        ...(units ? [`${t('units')} ${unitsText(p.baseUnitId, p.altUnits || [])} → ${unitsText(e.baseUnitId !== undefined ? e.baseUnitId : p.baseUnitId, altUnitsOf(p, e))}`] : [])].join(' · ')}</div>`; })}</div>
                    ${stockN ? ui.field({ label: `Reason for the ${stockN} stock change(s)`, name: 'reason', type: 'select', half: true, options: REASONS, value: 'ADJUSTMENT' }) : ''}
                    ${ui.field({ label: 'Note (kept in the history)', name: 'note', half: !!stockN, placeholder: 'optional' })}</form>`,
                footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-apply>${icon('check')}${t('Save All Changes')}</button>`,
            });
            const batchId = uuid();
            d.el.querySelector('[data-apply]').addEventListener('click', async e => {
                const form = d.el.querySelector('[data-form]');
                e.target.disabled = true;
                try {
                    const changes = ids.map(id => {
                        const x = edits[id], p = data.products.find(y => y.id === id); const c = { productId: id };
                        for (const k of Object.keys(FIELDS)) if (x[k] !== undefined) c[k] = x[k];
                        if (x.stock !== undefined) c.stock = { op: 'SET', qty: x.stock };
                        if (x.name !== undefined) c.name = x.name;
                        if (x.baseUnitId !== undefined) c.baseUnitId = x.baseUnitId || null;
                        if (x.baseUnitId !== undefined || x.altUnitId !== undefined || x.altFactor !== undefined) c.altUnits = altUnitsOf(p, x); // (a unit's own price stays as it is, in paisa)
                        return c;
                    });
                    const n = await saveChanges(changes, { reason: form.querySelector('[name=reason]') ? form.querySelector('[name=reason]').value : 'ADJUSTMENT', note: form.querySelector('[name=note]').value, batchId });
                    for (const id of ids) delete edits[id];
                    d.close(); ui.toast(`${n} ${t('products updated')}`); await reload();
                } catch (err) { e.target.disabled = false; ui.fail(err); }
            });
        }

        // ── Edit SKU / Barcode: every product's codes typed over in place, saved together after a check ──
        const codeVal = (p, k) => { const e = codeEdits[p.id] || {}; return e[k] !== undefined ? e[k] : p[k] || ''; };
        const codeCount = () => Object.keys(codeEdits).length;
        function drawSku() {
            const rows = list(), can = data.canEdit;
            const box = el.querySelector('[data-body]');
            ui.mount(box, html`<div class="card card-pad mb-3 flex flex-wrap items-end gap-3">${filterBar(data, f)}</div>
              <div class="card mb-3 flex flex-wrap items-center gap-2 px-4 py-3">
                <span class="me-2 text-sm">${t('Type a new SKU or barcode in the boxes, then Save. Each code must belong to one product only. Stock, prices and history do not change.')}</span>
                ${can ? html`<span class="ms-auto flex gap-2">${codeCount() ? html`<button class="btn btn-sm btn-ghost" data-codediscard>${t('Discard')}</button>` : ''}<button class="btn btn-sm btn-primary" data-codesave ${codeCount() ? '' : raw('disabled')}>${icon('check')}<span data-codelabel>${t('Save SKU / Barcode changes')}${codeCount() ? ` (${codeCount()})` : ''}</span></button></span>`
                : html`<span class="ms-auto text-sm text-muted">${t('Changing codes needs the "Stock edit & adjustment" permission.')}</span>`}
              </div>
              ${rows.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr><th>${t('Product')}</th><th>${t('Category')}</th><th>SKU</th><th>${t('Barcode')}</th></tr></thead>
                <tbody>${rows.map(p => { const e = codeEdits[p.id] || {}; return html`<tr>
                  <td><div class="font-medium ${p.active ? '' : 'text-muted line-through'}">${p.name}</div>${p.variantLabel ? html`<div class="text-xs text-muted">${t('Variant')}: ${p.variantLabel}</div>` : ''}</td>
                  <td class="text-sm text-muted">${p.category || '—'}</td>
                  <td><input class="input h-8 w-40 font-mono ${e.sku !== undefined ? AMBER : ''}" maxlength="60" value="${codeVal(p, 'sku')}" data-code="sku" data-id="${p.id}" aria-label="SKU of ${p.name}" ${can ? '' : raw('disabled')}>${e.sku !== undefined ? html`<div class="mt-0.5 text-[11px] text-muted">${t('was')} ${p.sku || '—'}</div>` : ''}</td>
                  <td><div class="flex items-center gap-1"><input class="input h-8 w-44 font-mono ${e.barcode !== undefined ? AMBER : ''}" maxlength="60" value="${codeVal(p, 'barcode')}" data-code="barcode" data-id="${p.id}" aria-label="Barcode of ${p.name}" ${can ? '' : raw('disabled')}>${can ? html`<button type="button" class="btn-icon !h-8 !w-8 border-0" data-genbar="${p.id}" title="${t('Generate barcode')}" aria-label="Generate barcode">${icon('wand')}</button>` : ''}</div>${e.barcode !== undefined ? html`<div class="mt-0.5 text-[11px] text-muted">${t('was')} ${p.barcode || '—'}</div>` : ''}</td></tr>`; })}</tbody></table></div>`
                : ui.empty({ iconName: 'barcode', title: data.products.length ? 'No products match' : 'No products yet', text: data.products.length ? 'Try another search or filter.' : 'Add products under Inventory → Products.' })}`);
        }
        // the codes after the change, checked here first (the server checks again): every SKU and barcode once
        function codeClash(changes) {
            const next = new Map(data.products.map(p => [p.id, { sku: p.sku || '', barcode: p.barcode || '' }]));
            for (const c of changes) Object.assign(next.get(c.p.id), c.next);
            const changedIds = new Set(changes.map(c => c.p.id));
            for (const [k, label] of [['sku', 'SKU'], ['barcode', t('Barcode')]]) {
                const seen = new Map();
                for (const p of data.products) {
                    const v = next.get(p.id)[k].toLowerCase();
                    if (!v) continue;
                    const o = seen.get(v);
                    if (o && (changedIds.has(p.id) || changedIds.has(o.id))) return `${label} "${next.get(p.id)[k]}": "${o.name}" ${t('and')} "${p.name}". ${t('Each code must belong to one product only.')}`;
                    if (!o) seen.set(v, p);
                }
            }
            return '';
        }
        // old → new for every product, then save (the shop's rule: show old and new before saving)
        function confirmCodes(changes, onSaved) {
            const clash = codeClash(changes);
            if (clash) return ui.toast(clash, 'error');
            const arrow = (a, b) => (a === b ? html`<span class="text-muted">${a || '—'}</span>` : html`<span class="text-muted line-through">${a || '—'}</span> → <b>${b || '—'}</b>`);
            const d = ui.modal({
                title: `${t('Save SKU / Barcode changes')}: ${changes.length} ${t('products')}`, subtitle: t('Check the old and new codes. Stock, prices and sales history stay as they are.'), width: 680,
                body: html`<div class="max-h-[55vh] overflow-y-auto thin-scroll rounded-xl border border-line"><table class="tbl"><thead><tr><th>${t('Product')}</th><th>SKU</th><th>${t('Barcode')}</th></tr></thead><tbody>
                    ${changes.map(c => html`<tr><td class="font-medium">${c.p.name}</td><td class="font-mono text-xs whitespace-nowrap">${arrow(c.p.sku || '', c.next.sku)}</td><td class="font-mono text-xs whitespace-nowrap">${arrow(c.p.barcode || '', c.next.barcode)}</td></tr>`)}</tbody></table></div>`,
                footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-apply>${icon('check')}${t('Save')}</button>`,
            });
            d.el.querySelector('[data-apply]').addEventListener('click', async e => {
                e.target.disabled = true;
                try {
                    let n = 0;
                    for (let i = 0; i < changes.length; i += 1000) n += (await api.post('/api/inventory/stock-price/codes', { changes: changes.slice(i, i + 1000).map(c => ({ productId: c.p.id, sku: c.next.sku, barcode: c.next.barcode })) })).updated;
                    d.close(); ui.toast(`${t('SKU / Barcode')}: ${n} ${t('products updated')}`); onSaved && onSaved(); await reload();
                } catch (err) { e.target.disabled = false; ui.fail(err); }
            });
        }
        const codeChanges = () => Object.entries(codeEdits).map(([id, e]) => { const p = data.products.find(x => x.id === id); return p && { p, next: { sku: e.sku !== undefined ? e.sku : p.sku || '', barcode: e.barcode !== undefined ? e.barcode : p.barcode || '' } }; }).filter(Boolean);
        // one product (the barcode button on the Stock List)
        function oneCodeDialog(id) {
            const p = data.products.find(x => x.id === id);
            if (!p) return;
            const d = ui.modal({
                title: `${t('Edit SKU / Barcode')}: ${p.name}`, width: 480,
                body: html`<form class="grid grid-cols-12 gap-4" data-form novalidate>
                    <div class="col-span-12 sm:col-span-6"><label class="label">SKU</label><input class="input font-mono" name="sku" maxlength="60" value="${p.sku || ''}"><p class="help">${t('Now')}: ${p.sku || '—'}</p></div>
                    <div class="col-span-12 sm:col-span-6"><label class="label">${t('Barcode')}</label><div class="flex gap-2"><input class="input font-mono" name="barcode" maxlength="60" value="${p.barcode || ''}"><button type="button" class="btn-icon" data-gen title="${t('Generate barcode')}">${icon('wand')}</button></div><p class="help">${t('Now')}: ${p.barcode || '—'}</p></div></form>`,
                footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-next>${t('Next')}</button>`,
            });
            const form = d.el.querySelector('[data-form]');
            d.el.querySelector('[data-gen]').addEventListener('click', () => { form.barcode.value = ean13(); });
            const next = e => {
                if (e) e.preventDefault();
                const n = { sku: form.sku.value.trim(), barcode: form.barcode.value.trim() };
                if (n.sku === (p.sku || '') && n.barcode === (p.barcode || '')) return ui.toast(t('Nothing to change.'), 'info');
                d.close(); confirmCodes([{ p, next: n }]);
            };
            d.el.querySelector('[data-next]').addEventListener('click', next);
            form.addEventListener('submit', next);
        }

        // ── Bulk SKU Edit: many products at once — new SKUs from a prefix and a running number, find & replace in SKUs,
        // barcodes for those without one; a preview of old → new, then save ──
        function bulkPlan() {
            const scope = bulk.scope;
            const rows = scope.startsWith('picked') ? data.products.filter(p => picked.has(p.id)) : list();
            const target = scope.endsWith('empty') ? rows.filter(p => !p.sku) : rows;
            const taken = new Set(data.products.filter(p => !target.includes(p)).map(p => String(p.sku || '').toLowerCase()).filter(Boolean));
            const out = [];
            let n = Math.max(0, Math.floor(Number(bulk.start) || 0));
            const digits = Math.min(10, Math.max(1, Math.floor(Number(bulk.digits) || 1)));
            for (const p of target) {
                let sku = p.sku || '';
                if (bulk.prefix.trim()) {
                    // the next number whose SKU no other product has
                    let code;
                    do { code = bulk.prefix.trim() + String(n).padStart(digits, '0'); n++; } while (taken.has(code.toLowerCase()) && n < 1e9);
                    sku = code; taken.add(code.toLowerCase());
                } else if (bulk.find) {
                    sku = sku.split(bulk.find).join(bulk.replace);
                }
                const barcode = bulk.barcodes && !p.barcode ? ean13() : p.barcode || '';
                if (sku !== (p.sku || '') || barcode !== (p.barcode || '')) out.push({ p, next: { sku: sku.slice(0, 60), barcode } });
            }
            return { out, count: target.length };
        }
        function drawBulk() {
            const can = data.canEdit, rows = list(), sel = [...picked].filter(id => data.products.some(p => p.id === id)).length;
            const box = el.querySelector('[data-body]');
            const plan = bulk.plan;
            ui.mount(box, html`<div class="card card-pad mb-3 flex flex-wrap items-end gap-3">${filterBar(data, f)}</div>
              <div class="grid gap-3 lg:grid-cols-[1fr_380px]">
                <div class="card overflow-hidden"><div class="flex items-center gap-2 border-b border-line px-4 py-2.5 text-sm"><b>${sel}</b> ${t('selected')} · ${rows.length} ${t('in this list')}</div>
                  ${rows.length ? html`<div class="max-h-[60vh] overflow-auto thin-scroll"><table class="tbl"><thead><tr><th class="w-10"><input type="checkbox" class="check" data-all aria-label="Select all in this list" ${rows.every(p => picked.has(p.id)) ? raw('checked') : ''}></th><th>${t('Product')}</th><th>SKU</th><th>${t('Barcode')}</th></tr></thead>
                    <tbody>${rows.map(p => html`<tr class="${picked.has(p.id) ? 'bg-accent-soft' : ''}"><td><input type="checkbox" class="check" data-pick="${p.id}" aria-label="Select ${p.name}" ${picked.has(p.id) ? raw('checked') : ''}></td><td class="font-medium">${p.name}</td><td class="font-mono text-xs">${p.sku || html`<span class="text-muted">—</span>`}</td><td class="font-mono text-xs">${p.barcode || html`<span class="text-muted">—</span>`}</td></tr>`)}</tbody></table></div>`
                    : ui.empty({ iconName: 'barcode', title: 'No products match', text: 'Try another search or filter.' })}</div>
                <div class="card card-pad space-y-4" data-bulkform>
                  <div class="font-semibold">${t('Bulk SKU Edit')}</div>
                  <div><div class="label">${t('Apply to')}</div><select class="input" data-b="scope">${[['picked-empty', 'Selected products without a SKU'], ['picked', 'Selected products'], ['list-empty', 'Products in this list without a SKU'], ['list', 'All products in this list']].map(([v, l]) => html`<option value="${v}" ${bulk.scope === v ? raw('selected') : ''}>${t(l)}</option>`)}</select></div>
                  <div class="rounded-xl border border-line p-3"><div class="mb-2 text-sm font-medium">${t('New SKUs: prefix + running number')}</div>
                    <div class="grid grid-cols-3 gap-2"><div><div class="text-xs text-muted">${t('Prefix')}</div><input class="input h-9 font-mono" maxlength="20" data-b="prefix" value="${bulk.prefix}" placeholder="JUC-"></div><div><div class="text-xs text-muted">${t('Start at')}</div><input class="input h-9" type="number" min="0" data-b="start" value="${bulk.start}"></div><div><div class="text-xs text-muted">${t('Digits')}</div><input class="input h-9" type="number" min="1" max="10" data-b="digits" value="${bulk.digits}"></div></div>
                    <p class="help">${t('e.g.')} ${(bulk.prefix || 'JUC-') + String(Math.max(0, Number(bulk.start) || 0)).padStart(Math.min(10, Math.max(1, Number(bulk.digits) || 1)), '0')} · ${t('numbers another product already has are skipped')}</p></div>
                  <div class="rounded-xl border border-line p-3 ${bulk.prefix.trim() ? 'opacity-50' : ''}"><div class="mb-2 text-sm font-medium">${t('Or: find and replace in SKUs')}</div>
                    <div class="grid grid-cols-2 gap-2"><input class="input h-9 font-mono" data-b="find" value="${bulk.find}" placeholder="${t('Find')}" ${bulk.prefix.trim() ? raw('disabled') : ''}><input class="input h-9 font-mono" data-b="replace" value="${bulk.replace}" placeholder="${t('Replace with')}" ${bulk.prefix.trim() ? raw('disabled') : ''}></div></div>
                  <label class="flex items-center gap-2 text-sm"><input type="checkbox" class="check" data-b="barcodes" ${bulk.barcodes ? raw('checked') : ''}>${t('Also make a barcode for products without one')}</label>
                  ${can ? html`<button class="btn btn-primary w-full" data-bulkpreview>${icon('eye')}${t('Preview old → new')}</button>` : html`<p class="text-sm text-muted">${t('Changing codes needs the "Stock edit & adjustment" permission.')}</p>`}
                  ${plan ? html`<div class="rounded-xl bg-surface-2 p-3 text-sm"><b>${plan.out.length}</b> ${t('products will change')}${plan.count > plan.out.length ? html` · <span class="text-muted">${plan.count - plan.out.length} ${t('stay the same')}</span>` : ''}
                    ${plan.out.slice(0, 6).map(x => html`<div class="mt-1 flex justify-between gap-2 text-xs"><span class="truncate">${x.p.name}</span><span class="whitespace-nowrap font-mono">${x.p.sku || '—'} → <b>${x.next.sku || '—'}</b></span></div>`)}${plan.out.length > 6 ? html`<div class="mt-1 text-xs text-muted">… ${plan.out.length - 6} ${t('more')}</div>` : ''}
                    ${plan.out.length ? html`<button class="btn btn-primary btn-sm mt-3 w-full" data-bulksave>${icon('check')}${t('Check and save')}</button>` : ''}</div>` : ''}
                </div></div>`);
        }

        // ── Stock Adjustment: + / − / exact count typed per product, saved together with one reason ──
        const adjCount = () => Object.keys(adjEdits).length;
        const afterAdj = (p, e) => (e.op === 'ADD' ? Calc.q3(p.stock + e.qty) : e.op === 'REMOVE' ? Calc.q3(p.stock - e.qty) : Calc.q3(e.qty));
        function drawAdjust() {
            const can = data.canEdit;
            const rows = list().filter(p => p.stock !== null);
            const box = el.querySelector('[data-body]');
            ui.mount(box, html`<div class="card card-pad mb-3 flex flex-wrap items-end gap-3">${filterBar(data, f)}</div>
              <div class="card mb-3 flex flex-wrap items-end gap-3 px-4 py-3">
                <span class="me-2 text-sm">${t('Choose + / − / = and type the quantity for each product that changed; then Save with a reason. Every change is kept in the history.')}</span>
                ${can ? html`<div class="ms-auto flex flex-wrap items-end gap-2"><select class="input h-9 w-52" data-adjreason aria-label="Reason">${REASONS.map(([v, l]) => html`<option value="${v}" ${v === 'ADJUSTMENT' ? raw('selected') : ''}>${t(l)}</option>`)}</select><input class="input h-9 w-56" data-adjnote placeholder="${t('Note (kept in the history)')}">
                  ${adjCount() ? html`<button class="btn btn-sm btn-ghost" data-adjdiscard>${t('Discard')}</button>` : ''}<button class="btn btn-sm btn-primary" data-adjsave ${adjCount() ? '' : raw('disabled')}>${icon('check')}<span data-adjlabel>${t('Save adjustments')}${adjCount() ? ` (${adjCount()})` : ''}</span></button></div>`
                : html`<span class="ms-auto text-sm text-muted">${t('Adjusting stock needs the "Stock edit & adjustment" permission.')}</span>`}
              </div>
              ${rows.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr><th>${t('Product')}</th><th>${t('Category')}</th><th class="!text-right">${t('Current stock')}</th><th>${t('Change')}</th><th class="!text-right">${t('After')}</th></tr></thead>
                <tbody>${rows.map(p => { const e = adjEdits[p.id]; const serial = p.type === 'SERIAL'; return html`<tr>
                  <td><div class="font-medium">${p.name}</div><div class="text-xs text-muted font-mono">${[p.sku, p.barcode].filter(Boolean).join(' · ') || ''}</div></td><td class="text-sm text-muted">${p.category || '—'}</td>
                  <td class="num tabular-nums ${p.stock < 0 ? 'text-bad' : ''}">${fmt.qty(p.stock)} <span class="text-xs text-muted">${p.baseUnit}</span></td>
                  <td>${serial ? html`<span class="text-xs text-muted">${t('Counted by serial / IMEI: change it on the product')}</span>` : html`<div class="flex items-center gap-1"><select class="input h-8 w-20 px-2" data-adjop="${p.id}" ${can ? '' : raw('disabled')}>${[['ADD', '+'], ['REMOVE', '−'], ['SET', '=']].map(([v, l]) => html`<option value="${v}" ${(e ? e.op : 'ADD') === v ? raw('selected') : ''}>${l}</option>`)}</select><input class="input h-8 w-24 text-right tabular-nums ${e ? AMBER : ''}" type="number" min="0" step="any" value="${e ? e.qty : ''}" data-adjqty="${p.id}" aria-label="Quantity for ${p.name}" ${can ? '' : raw('disabled')}></div>`}</td>
                  <td class="num tabular-nums" data-adjafter="${p.id}">${e ? html`<b class="${afterAdj(p, e) < 0 ? 'text-bad' : ''}">${fmt.qty(afterAdj(p, e))}</b>` : ''}</td></tr>`; })}</tbody></table></div>`
                : ui.empty({ iconName: 'package', title: data.products.length ? 'No products match' : 'No products yet', text: data.products.length ? 'Try another search or filter.' : 'Add products under Inventory → Products.' })}`);
        }

        // ── Low Stock Alert: each product's own alert quantity (none until the user sets it), on / off, status ──
        const alertVal = (p, k) => { const e = alertEdits[p.id] || {}; return e[k] !== undefined ? e[k] : p[k]; };
        const withEdits = p => ({ ...p, stockAlert: alertVal(p, 'stockAlert'), stockAlertOn: alertVal(p, 'stockAlertOn') });
        const alertCount = () => Object.keys(alertEdits).length;
        function lowRows() {
            const out = list().filter(p => p.stock !== null && (!low.status || statusOf(withEdits(p)) === low.status));
            const by = { stock: (a, b) => a.stock - b.stock || byName(a, b), '-stock': (a, b) => b.stock - a.stock || byName(a, b), name: byName, status: (a, b) => ['OUT', 'LOW', 'IN', 'OFF'].indexOf(statusOf(withEdits(a))) - ['OUT', 'LOW', 'IN', 'OFF'].indexOf(statusOf(withEdits(b))) || a.stock - b.stock };
            return out.sort(by[low.sort] || by.stock);
        }
        function drawLow() {
            const can = data.canEdit;
            const rows = lowRows();
            const counts = { IN: 0, LOW: 0, OUT: 0, OFF: 0 };
            for (const p of list()) if (p.stock !== null) counts[statusOf(withEdits(p))]++;
            const sel = rows.filter(p => picked.has(p.id)).length;
            const chip = (k, label, tone) => html`<button type="button" class="rounded-full border px-3 py-1 text-sm ${low.status === k ? 'border-accent bg-accent-soft font-semibold' : 'border-line hover:bg-surface-2'}" data-lowstatus="${k}">${label}${k ? html` <span class="ms-1 badge badge-${tone}">${counts[k]}</span>` : ''}</button>`;
            const box = el.querySelector('[data-body]');
            ui.mount(box, html`<div class="card card-pad mb-3 flex flex-wrap items-end gap-3">${filterBar(data, f)}
                <select class="input w-48" data-lowsort aria-label="Sort">${[['stock', 'Stock (lowest first)'], ['-stock', 'Stock (highest first)'], ['status', 'Status'], ['name', 'Name (A → Z)']].map(([v, l]) => html`<option value="${v}" ${low.sort === v ? raw('selected') : ''}>${t(l)}</option>`)}</select>
                <button class="btn btn-outline ms-auto" data-lowexcel>${icon('download')}${t('Export to Excel')}</button></div>
              <div class="mb-3 flex flex-wrap items-center gap-2">${chip('', t('All'))}${chip('LOW', t('Low Stock'), 'warn')}${chip('OUT', t('Out of Stock'), 'bad')}${chip('IN', t('In Stock'), 'good')}${chip('OFF', t('Alert Disabled'), 'gray')}
                <span class="ms-auto text-xs text-muted">${t('No product has an alert until you set its quantity. Updated each time you open this page.')}</span></div>
              ${can ? html`<div class="card mb-3 flex flex-wrap items-center gap-2 px-4 py-3"><span class="me-2 text-sm"><b>${sel}</b> ${t('selected')}</span>
                <button class="btn btn-sm btn-outline" data-lowbulk="set" ${sel ? '' : raw('disabled')}>${icon('bell')}${t('Set alert quantity')}</button>
                <button class="btn btn-sm btn-outline" data-lowbulk="clear" ${sel ? '' : raw('disabled')}>${t('Clear (not set)')}</button>
                <button class="btn btn-sm btn-outline" data-lowbulk="on" ${sel ? '' : raw('disabled')}>${t('Alert on')}</button>
                <button class="btn btn-sm btn-outline" data-lowbulk="off" ${sel ? '' : raw('disabled')}>${t('Alert off')}</button>
                <span class="ms-auto flex gap-2">${alertCount() ? html`<button class="btn btn-sm btn-ghost" data-alertdiscard>${t('Discard')}</button>` : ''}<button class="btn btn-sm btn-primary" data-alertsave ${alertCount() ? '' : raw('disabled')}>${icon('check')}<span data-alertlabel>${t('Save alerts')}${alertCount() ? ` (${alertCount()})` : ''}</span></button></span></div>` : ''}
              ${rows.length ? html`<div class="card overflow-x-auto thin-scroll"><table class="tbl"><thead><tr>${can ? html`<th class="w-10"><input type="checkbox" class="check" data-lowall aria-label="Select all in this list" ${rows.every(p => picked.has(p.id)) ? raw('checked') : ''}></th>` : ''}<th>${t('Product')}</th><th>${t('Category')}</th><th class="!text-right">${t('Current stock')}</th><th class="!text-right">${t('Alert limit')}</th><th>${t('Alert')}</th><th>${t('Status')}</th></tr></thead>
                <tbody>${rows.map(p => { const e = alertEdits[p.id] || {}; const st = statusOf(withEdits(p)); const lim = alertVal(p, 'stockAlert'); const on = alertVal(p, 'stockAlertOn') !== false; return html`<tr class="${picked.has(p.id) ? 'bg-accent-soft' : ''}" data-lowrow="${p.id}">
                  ${can ? html`<td><input type="checkbox" class="check" data-lowpick="${p.id}" aria-label="Select ${p.name}" ${picked.has(p.id) ? raw('checked') : ''}></td>` : ''}
                  <td><div class="font-medium">${p.name}</div><div class="text-xs text-muted font-mono">${p.sku || ''}</div></td><td class="text-sm text-muted">${p.category || '—'}</td>
                  <td class="num tabular-nums font-semibold ${p.stock <= 0 ? 'text-bad' : ''}">${fmt.qty(p.stock)} <span class="text-xs font-normal text-muted">${p.baseUnit}</span></td>
                  <td class="num"><input class="input ms-auto h-8 w-24 text-right tabular-nums ${e.stockAlert !== undefined ? AMBER : ''}" type="number" min="0" step="any" value="${lim === null || lim === undefined ? '' : lim}" placeholder="${t('Not set')}" data-alertqty="${p.id}" aria-label="Alert limit of ${p.name}" ${can ? '' : raw('disabled')}></td>
                  <td><label class="inline-flex items-center gap-1.5 text-sm ${e.stockAlertOn !== undefined ? 'font-semibold text-amber-700' : ''}"><input type="checkbox" class="check" data-alerton="${p.id}" ${on ? raw('checked') : ''} ${can ? '' : raw('disabled')}>${on ? t('On') : t('Off')}</label></td>
                  <td data-lowstatuscell="${p.id}">${ui.badge(t(STATUS[st][0]), STATUS[st][1])}</td></tr>`; })}</tbody></table></div>`
                : ui.empty({ iconName: 'bell', title: data.products.length ? 'No products match' : 'No products yet', text: data.products.length ? 'Try another status, search or filter.' : 'Add products under Inventory → Products.' })}`);
        }
        const setAlertEdit = (p, k, v) => {
            const e2 = alertEdits[p.id] || {};
            const cur = k === 'stockAlert' ? (p.stockAlert === undefined ? null : p.stockAlert) : p.stockAlertOn !== false;
            if (v === cur) delete e2[k]; else e2[k] = v;
            if (Object.keys(e2).length) alertEdits[p.id] = e2; else delete alertEdits[p.id];
        };
        async function saveAlerts() {
            const ids = Object.keys(alertEdits);
            if (!ids.length) return;
            const changes = ids.map(id => ({ productId: id, ...alertEdits[id] }));
            try {
                let n = 0;
                for (let i = 0; i < changes.length; i += 2000) n += (await api.post('/api/inventory/stock-price/alerts', { changes: changes.slice(i, i + 2000) })).updated;
                for (const id of ids) delete alertEdits[id];
                ui.toast(`${t('Low stock alerts')}: ${n} ${t('products updated')}`); await reload();
            } catch (err) { ui.fail(err); }
        }

        // ── history ──
        async function loadHistory() {
            hist.rows = await api.get('/api/inventory/stock-price/history', { productId: hist.productId, field: hist.field, q: hist.q, from: hist.from, to: hist.to });
            drawHistoryList();
        }
        function drawHistory() {
            const box = el.querySelector('[data-body]');
            const prod = hist.productId && data.products.find(p => p.id === hist.productId);
            ui.mount(box, html`<div class="card card-pad mb-3 flex flex-wrap items-end gap-3">
                ${prod ? html`<span class="badge badge-accent">${prod.name}<button class="ms-1" data-hclear aria-label="Show every product">${icon('x', 'w-3 h-3')}</button></span>` : html`<div class="relative w-full max-w-xs"><span class="absolute inset-y-0 start-3 flex items-center text-muted">${icon('search')}</span><input class="input ps-9" placeholder="${t('Product name')}" data-h="q" value="${hist.q}"></div>`}
                <select class="input w-44" data-h="field" aria-label="What changed"><option value="">${t('Prices and stock')}</option>${Object.entries(LOGFIELD).filter(([k]) => k !== 'COST' || data.canSeeCost).map(([k, l]) => html`<option value="${k}" ${hist.field === k ? raw('selected') : ''}>${t(l)}</option>`)}</select>
                <div class="flex items-center gap-2"><input type="date" class="input h-10" data-h="from" value="${hist.from}" aria-label="From date"><span>–</span><input type="date" class="input h-10" data-h="to" value="${hist.to}" aria-label="To date"></div>
                <button class="btn btn-outline ms-auto" data-hcsv>${icon('download')}${t('Export to Excel')}</button></div>
              <div data-hlist>${ui.loading()}</div>`);
            loadHistory().catch(ui.fail);
        }
        const showVal = (r, which) => (r.field === 'STOCK' ? fmt.qty(r[which === 'old' ? 'oldQty' : 'newQty'] ?? 0) : (r[which === 'old' ? 'oldPrice' : 'newPrice'] === null ? '—' : fmt.money(r[which === 'old' ? 'oldPrice' : 'newPrice'])));
        const diff = r => {
            const a = r.field === 'STOCK' ? r.oldQty : r.oldPrice, b = r.field === 'STOCK' ? r.newQty : r.newPrice;
            if (a === null || b === null || a === undefined || b === undefined) return '';
            const d = r.field === 'STOCK' ? Calc.q3(b - a) : b - a;
            return html`<span class="${d < 0 ? 'text-bad' : 'text-good'}">${d > 0 ? '+' : ''}${r.field === 'STOCK' ? fmt.qty(d) : fmt.money(d)}</span>`;
        };
        function drawHistoryList() {
            ui.mount(el.querySelector('[data-hlist]'), ui.table({
                rows: hist.rows, empty: { iconName: 'clock', title: 'No changes yet', text: 'Price and stock changes made here, on a product or by a stock adjustment are listed with who made them.' },
                columns: [
                    { label: 'Date & time', render: r => html`<span class="whitespace-nowrap text-muted">${fmt.dateTime(r.date)}</span>` },
                    { label: 'Product', render: r => html`<span class="font-medium">${r.productName}</span>` },
                    { label: 'What', render: r => ui.badge(t(LOGFIELD[r.field] || r.field), r.field === 'STOCK' ? 'accent' : r.field === 'COST' ? 'warn' : 'gray') },
                    { label: 'Before', num: true, render: r => showVal(r, 'old') },
                    { label: 'After', num: true, render: r => html`<b>${showVal(r, 'new')}</b>` },
                    { label: 'Change', num: true, render: diff },
                    { label: 'Reason', render: r => html`${t(r.reasonLabel)}${r.note ? html`<div class="text-xs text-muted">${r.note}</div>` : ''}` },
                    { label: 'User', render: r => html`<span class="text-sm">${r.userName || '—'}</span>` },
                ],
            }));
        }

        // ── loading and events ──
        async function reload() {
            data = await loadData();
            for (const id of [...picked]) if (!data.products.some(p => p.id === id)) picked.delete(id);
            for (const edits2 of [codeEdits, alertEdits, adjEdits]) for (const id of Object.keys(edits2)) if (!data.products.some(p => p.id === id)) delete edits2[id];
            if (f.vendor) vendorIds = new Set(await api.get('/api/inventory/stock-price/supplier/' + f.vendor));
            refreshTabs();
            draw();
        }
        let tm;
        ui.on(el, 'click', '[data-tabs=sp] [data-v]', (e, b) => {
            if (tab === b.dataset.v) return;
            tab = b.dataset.v;
            el.querySelectorAll('[data-tabs=sp] button').forEach(x => x.classList.toggle('on', x.dataset.v === tab));
            history.replaceState({}, '', urlOf(tab));
            // Low Stock Alert always shows the stock as it is now (sales and purchases since the page was opened)
            if (tab === 'low' && !alertCount()) reload().catch(ui.fail); else draw();
        });
        ui.on(el, 'input', '[data-f]', (e, i) => {
            const k = i.dataset.f;
            f[k] = i.value;
            clearTimeout(tm);
            tm = setTimeout(async () => {
                if (k === 'vendor') { try { vendorIds = f.vendor ? new Set(await api.get('/api/inventory/stock-price/supplier/' + f.vendor)) : null; } catch (err) { ui.fail(err); } }
                const focus = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.f : null;
                const pos = document.activeElement && document.activeElement.selectionStart;
                draw();
                if (focus) { const again = el.querySelector(`[data-f="${focus}"]`); if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { } } }
            }, k === 'q' ? 180 : 0);
        });
        ui.on(el, 'change', '[data-pick]', (e, c) => { c.checked ? picked.add(c.dataset.pick) : picked.delete(c.dataset.pick); if (tab === 'bulk-sku') bulk.plan = null; draw(); });
        ui.on(el, 'change', '[data-all]', (e, c) => { for (const p of list()) c.checked ? picked.add(p.id) : picked.delete(p.id); if (tab === 'bulk-sku') bulk.plan = null; draw(); });
        // a price or stock typed in the table waits for Save All Changes (the box turns amber)
        ui.on(el, 'input', '[data-cell]', (e, i) => {
            const p = data.products.find(x => x.id === i.dataset.id), k = i.dataset.cell;
            if (!p) return;
            const raw2 = String(i.value).trim();
            let v;
            if (k === 'name') v = raw2.replace(/\s+/g, ' ') || p.name; // an emptied box keeps the old name
            else if (k === 'baseUnitId' || k === 'altUnitId') v = i.value || (k === 'baseUnitId' ? p.baseUnitId || '' : '');
            else if (k === 'altFactor') { v = raw2 === '' ? null : Number(raw2); if (v !== null && !(v > 0)) return; }
            else if (k === 'stock') v = raw2 === '' ? p.stock : Calc.q3(Number(raw2));
            else if (k === 'wholesalePrice') v = raw2 === '' || Number(raw2) === 0 ? null : fmt.toPaisa(raw2);
            else v = raw2 === '' ? 0 : fmt.toPaisa(raw2);
            if (FIELDS[k] && v !== null && !(v >= 0)) return;
            if (k === 'stock' && !Number.isFinite(v)) return;
            const e2 = edits[p.id] || {};
            if (v === p[k] || (k === 'baseUnitId' && v === (p.baseUnitId || ''))) delete e2[k]; else e2[k] = v;
            if (Object.keys(e2).length) edits[p.id] = e2; else delete edits[p.id];
            i.classList.toggle('!border-amber-500', e2[k] !== undefined); i.classList.toggle('ring-2', e2[k] !== undefined); i.classList.toggle('ring-amber-300/50', e2[k] !== undefined);
            const btn = el.querySelector('[data-saveall]');
            if (btn) { btn.disabled = !editCount(); btn.querySelector('[data-savelabel]').textContent = `${t('Save All Changes')}${editCount() ? ` (${editCount()})` : ''}`; }
            if (k === 'baseUnitId' || k === 'altUnitId') { // "1 PCS =" follows the base unit; a unit with no number turns red
                const fac = el.querySelector(`[data-cell="altFactor"][data-id="${p.id}"]`), cur = edits[p.id] || {};
                const alt = cur.altUnitId !== undefined ? cur.altUnitId : p.altUnitId, f2 = cur.altFactor !== undefined ? cur.altFactor : p.altFactor;
                if (fac) { fac.classList.toggle('!border-rose-500', !!alt && !(f2 > 0)); fac.placeholder = alt ? '?' : ''; }
                const base = cur.baseUnitId !== undefined ? cur.baseUnitId : p.baseUnitId;
                const lab = fac && fac.previousElementSibling; if (lab) lab.textContent = `1 ${(data.units.find(u => u.id === base) || {}).shortCode || t('base')} =`;
            }
            if (k === 'altFactor') { const a = (edits[p.id] || {}).altUnitId; i.classList.toggle('!border-rose-500', !!(a !== undefined ? a : p.altUnitId) && !(v > 0)); }
        });
        // Enter in a price / stock box goes to the same box of the next product
        ui.on(el, 'keydown', '[data-cell]', (e, i) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const all = [...el.querySelectorAll(`[data-cell="${i.dataset.cell}"]`)].filter(x => x.offsetParent);
            const n = all[all.indexOf(i) + (e.shiftKey ? -1 : 1)];
            if (n) { n.focus(); if (n.select) n.select(); }
        });
        ui.on(el, 'click', '[data-bulk]', (e, b) => { const k = b.dataset.bulk; if (k === 'stock') stockDialog(); else priceDialog(k); });
        ui.on(el, 'click', '[data-onestock]', (e, b) => stockDialog(b.dataset.onestock));
        ui.on(el, 'click', '[data-saveall]', saveAll);
        ui.on(el, 'click', '[data-discard]', async () => { if (await ui.confirm({ title: t('Discard the changes typed in the table?'), ok: t('Discard'), danger: true })) { for (const k of Object.keys(edits)) delete edits[k]; drawProducts(); } });
        ui.on(el, 'click', '[data-hist]', (e, b) => { hist = { ...hist, productId: b.dataset.hist, q: '' }; tab = 'history'; history.replaceState({}, '', urlOf(tab)); frame(); });
        ui.on(el, 'click', '[data-onecode]', (e, b) => oneCodeDialog(b.dataset.onecode));

        // Enter in a box goes to the same box of the next row (codes, alert limits, adjustments)
        ui.on(el, 'keydown', '[data-code], [data-alertqty], [data-adjqty]', (e, i) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const sel = i.dataset.code ? `[data-code="${i.dataset.code}"]` : i.matches('[data-alertqty]') ? '[data-alertqty]' : '[data-adjqty]';
            const all = [...el.querySelectorAll(sel)].filter(x => x.offsetParent && !x.disabled);
            const n = all[all.indexOf(i) + (e.shiftKey ? -1 : 1)];
            if (n) { n.focus(); if (n.select) n.select(); }
        });
        // ── Edit SKU / Barcode events ──
        const codeButton = () => { const b = el.querySelector('[data-codesave]'); if (b) { b.disabled = !codeCount(); b.querySelector('[data-codelabel]').textContent = `${t('Save SKU / Barcode changes')}${codeCount() ? ` (${codeCount()})` : ''}`; } };
        const typedCode = (i, v) => {
            const p = data.products.find(x => x.id === i.dataset.id), k = i.dataset.code;
            if (!p) return;
            const e2 = codeEdits[p.id] || {};
            if (v === (p[k] || '')) delete e2[k]; else e2[k] = v;
            if (Object.keys(e2).length) codeEdits[p.id] = e2; else delete codeEdits[p.id];
            i.classList.toggle('!border-amber-500', e2[k] !== undefined); i.classList.toggle('ring-2', e2[k] !== undefined); i.classList.toggle('ring-amber-300/50', e2[k] !== undefined);
            codeButton();
        };
        ui.on(el, 'input', '[data-code]', (e, i) => typedCode(i, String(i.value).trim()));
        ui.on(el, 'click', '[data-genbar]', (e, b) => { const i = el.querySelector(`[data-code="barcode"][data-id="${b.dataset.genbar}"]`); if (i) { i.value = ean13(); typedCode(i, i.value); } });
        ui.on(el, 'click', '[data-codesave]', () => confirmCodes(codeChanges(), () => { for (const k of Object.keys(codeEdits)) delete codeEdits[k]; }));
        ui.on(el, 'click', '[data-codediscard]', async () => { if (await ui.confirm({ title: t('Discard the codes typed?'), ok: t('Discard'), danger: true })) { for (const k of Object.keys(codeEdits)) delete codeEdits[k]; draw(); } });
        // ── Bulk SKU Edit events ──
        const bulkField = i => { const k = i.dataset.b; bulk[k] = i.type === 'checkbox' ? i.checked : i.value; bulk.plan = null; };
        ui.on(el, 'input', '[data-b]', (e, i) => {
            if (i.tagName === 'SELECT' || i.type === 'checkbox') return;
            bulkField(i);
            const k = i.dataset.b, pos = i.selectionStart;
            drawBulk();
            const again = el.querySelector(`[data-b="${k}"]`); if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch { } }
        });
        ui.on(el, 'change', '[data-b]', (e, i) => { if (i.tagName === 'SELECT' || i.type === 'checkbox') { bulkField(i); drawBulk(); } });
        ui.on(el, 'click', '[data-bulkpreview]', () => {
            if (!bulk.prefix.trim() && !bulk.find && !bulk.barcodes) return ui.toast(t('Type a prefix, or what to find, or tick the barcode box.'), 'error');
            bulk.plan = bulkPlan();
            if (!bulk.plan.count) ui.toast(bulk.scope.startsWith('picked') ? t('Tick the products first.') : t('No products to change.'), 'info');
            drawBulk();
        });
        ui.on(el, 'click', '[data-bulksave]', () => { if (bulk.plan && bulk.plan.out.length) confirmCodes(bulk.plan.out, () => { bulk.plan = null; }); });
        // ── Stock Adjustment events ──
        const adjButton = () => { const b = el.querySelector('[data-adjsave]'); if (b) { b.disabled = !adjCount(); b.querySelector('[data-adjlabel]').textContent = `${t('Save adjustments')}${adjCount() ? ` (${adjCount()})` : ''}`; } };
        const typedAdj = id => {
            const p = data.products.find(x => x.id === id);
            const q = el.querySelector(`[data-adjqty="${id}"]`), op = el.querySelector(`[data-adjop="${id}"]`);
            if (!p || !q || !op) return;
            const v = String(q.value).trim(), n = Number(v);
            if (v === '' || !(n >= 0) || (op.value !== 'SET' && n === 0) || (op.value === 'SET' && Calc.q3(n) === p.stock)) delete adjEdits[id]; else adjEdits[id] = { op: op.value, qty: Calc.q3(n) };
            const e2 = adjEdits[id];
            q.classList.toggle('!border-amber-500', !!e2); q.classList.toggle('ring-2', !!e2); q.classList.toggle('ring-amber-300/50', !!e2);
            const cell = el.querySelector(`[data-adjafter="${id}"]`);
            if (cell) cell.innerHTML = e2 ? String(html`<b class="${afterAdj(p, e2) < 0 ? 'text-bad' : ''}">${fmt.qty(afterAdj(p, e2))}</b>`) : '';
            adjButton();
        };
        ui.on(el, 'input', '[data-adjqty]', (e, i) => typedAdj(i.dataset.adjqty));
        ui.on(el, 'change', '[data-adjop]', (e, i) => typedAdj(i.dataset.adjop));
        ui.on(el, 'click', '[data-adjdiscard]', () => { for (const k of Object.keys(adjEdits)) delete adjEdits[k]; draw(); });
        ui.on(el, 'click', '[data-adjsave]', async (e, b) => {
            const ids = Object.keys(adjEdits);
            if (!ids.length) return;
            const reason = (el.querySelector('[data-adjreason]') || {}).value || 'ADJUSTMENT', note = (el.querySelector('[data-adjnote]') || {}).value || '';
            const lines = ids.map(id => { const p = data.products.find(x => x.id === id); return p && html`<div class="flex justify-between gap-3 py-0.5"><span class="truncate">${p.name}</span><span class="whitespace-nowrap tabular-nums">${fmt.qty(p.stock)} → <b>${fmt.qty(afterAdj(p, adjEdits[id]))}</b> ${p.baseUnit}</span></div>`; }).filter(Boolean);
            if (!(await ui.confirm({ title: `${t('Save adjustments')}: ${ids.length} ${t('products')}?`, message: html`<div class="max-h-60 overflow-y-auto thin-scroll text-xs">${lines}</div><div class="mt-2 text-xs text-muted">${t('Reason')}: ${t((REASONS.find(r => r[0] === reason) || [])[1] || reason)}${note ? ` · ${note}` : ''}</div>`, ok: t('Save adjustments') }))) return;
            b.disabled = true;
            try {
                const n = await saveChanges(ids.map(id => ({ productId: id, stock: { op: adjEdits[id].op, qty: adjEdits[id].qty } })), { reason, note });
                for (const id of ids) delete adjEdits[id];
                ui.toast(`${t('Stock')}: ${n} ${t('products updated')}`); await reload();
            } catch (err) { b.disabled = false; ui.fail(err); }
        });
        // ── Low Stock Alert events ──
        const alertButton = () => { const b = el.querySelector('[data-alertsave]'); if (b) { b.disabled = !alertCount(); b.querySelector('[data-alertlabel]').textContent = `${t('Save alerts')}${alertCount() ? ` (${alertCount()})` : ''}`; } };
        const restatus = p => { const c = el.querySelector(`[data-lowstatuscell="${p.id}"]`); if (c) { const st = statusOf(withEdits(p)); c.innerHTML = String(ui.badge(t(STATUS[st][0]), STATUS[st][1])); } };
        ui.on(el, 'input', '[data-alertqty]', (e, i) => {
            const p = data.products.find(x => x.id === i.dataset.alertqty);
            if (!p) return;
            const v = String(i.value).trim(), n = Number(v);
            if (v !== '' && !(n >= 0)) return;
            setAlertEdit(p, 'stockAlert', v === '' || n === 0 ? null : Calc.q3(n));
            const on = (alertEdits[p.id] || {}).stockAlert !== undefined;
            i.classList.toggle('!border-amber-500', on); i.classList.toggle('ring-2', on); i.classList.toggle('ring-amber-300/50', on);
            restatus(p); alertButton();
        });
        ui.on(el, 'change', '[data-alerton]', (e, c) => {
            const p = data.products.find(x => x.id === c.dataset.alerton);
            if (!p) return;
            setAlertEdit(p, 'stockAlertOn', c.checked);
            const lab = c.closest('label');
            if (lab) { lab.lastChild.textContent = c.checked ? t('On') : t('Off'); lab.classList.toggle('font-semibold', (alertEdits[p.id] || {}).stockAlertOn !== undefined); lab.classList.toggle('text-amber-700', (alertEdits[p.id] || {}).stockAlertOn !== undefined); }
            restatus(p); alertButton();
        });
        ui.on(el, 'click', '[data-lowstatus]', (e, b) => { low.status = b.dataset.lowstatus; draw(); });
        ui.on(el, 'change', '[data-lowsort]', (e, s2) => { low.sort = s2.value; draw(); });
        ui.on(el, 'change', '[data-lowpick]', (e, c) => { c.checked ? picked.add(c.dataset.lowpick) : picked.delete(c.dataset.lowpick); draw(); });
        ui.on(el, 'change', '[data-lowall]', (e, c) => { for (const p of lowRows()) c.checked ? picked.add(p.id) : picked.delete(p.id); draw(); });
        ui.on(el, 'click', '[data-alertsave]', saveAlerts);
        ui.on(el, 'click', '[data-alertdiscard]', () => { for (const k of Object.keys(alertEdits)) delete alertEdits[k]; draw(); });
        // set / clear / on / off for the ticked products (saved at once, after a yes)
        ui.on(el, 'click', '[data-lowbulk]', async (e, b) => {
            const rows = lowRows().filter(p => picked.has(p.id));
            if (!rows.length) return;
            const what = b.dataset.lowbulk;
            let qty = null;
            if (what === 'set') {
                let res;
                const answer = new Promise(r => { res = r; });
                const d = ui.modal({
                    title: `${t('Set alert quantity')}: ${rows.length} ${t('products')}`, width: 420, onClose: () => res(null),
                    body: html`<form data-form novalidate>${ui.field({ label: 'Alert when the stock is at or below', name: 'qty', type: 'number', min: 0, attr: { step: 'any', autofocus: true } })}<p class="help">${t('Each product\'s own base unit. The alert is switched on as well.')}</p></form>`,
                    footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-apply>${icon('check')}${t('Apply')}</button>`,
                });
                const go = ev => { if (ev) ev.preventDefault(); const v = Number(d.el.querySelector('[name=qty]').value); if (!(v > 0)) return ui.toast(t('Type a quantity above zero.'), 'error'); res(v); d.close(); };
                d.el.querySelector('[data-apply]').addEventListener('click', go);
                d.el.querySelector('[data-form]').addEventListener('submit', go);
                qty = await answer;
                if (qty === null) return;
            } else if (!(await ui.confirm({ title: `${{ clear: t('Clear the alert quantity'), on: t('Switch the alert on'), off: t('Switch the alert off') }[what]}: ${rows.length} ${t('products')}?`, message: what === 'clear' ? t('These products will have no alert until a quantity is set again.') : '', ok: t('Apply') }))) return;
            const change = { set: { stockAlert: qty, stockAlertOn: true }, clear: { stockAlert: null }, on: { stockAlertOn: true }, off: { stockAlertOn: false } }[what];
            try {
                const r = await api.post('/api/inventory/stock-price/alerts', { changes: rows.map(p => ({ productId: p.id, ...change })) });
                for (const p of rows) delete alertEdits[p.id];
                ui.toast(`${t('Low stock alerts')}: ${r.updated} ${t('products updated')}`); await reload();
            } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'click', '[data-lowexcel]', () => ui.csv(`low-stock-alerts-${fmt.ymd(new Date())}.csv`, ['Product', 'SKU', 'Category', 'Current Stock', 'Unit', 'Alert Limit', 'Alert', 'Status'],
            lowRows().map(p => { const w = withEdits(p); return [p.name, p.sku, p.category, p.stock, p.baseUnit, w.stockAlert === null || w.stockAlert === undefined ? 'Not set' : w.stockAlert, w.stockAlertOn === false ? 'Off' : 'On', STATUS[statusOf(w)][0]]; })));
        ui.on(el, 'click', '[data-hclear]', () => { hist.productId = ''; drawHistory(); });
        ui.on(el, 'input', '[data-h]', (e, i) => { hist[i.dataset.h] = i.value; clearTimeout(tm); tm = setTimeout(() => loadHistory().catch(ui.fail), 250); });
        ui.on(el, 'change', '[data-h]', (e, i) => { if (i.tagName === 'SELECT') { hist[i.dataset.h] = i.value; loadHistory().catch(ui.fail); } });
        ui.on(el, 'click', '[data-excel]', () => { const c = data.canSeeCost; ui.csv(`stock-and-prices-${fmt.ymd(new Date())}.csv`, ['Product', 'SKU', 'Barcode', 'Category', 'Brand', 'Stock', 'Unit', 'Retail Price', 'Wholesale Price', ...(c ? ['Cost Price'] : [])],
            list().map(p => [p.name, p.sku, p.barcode, p.category, p.brand, p.stock === null ? '' : p.stock, p.baseUnit, p.retailPrice / 100, p.wholesalePrice === null ? '' : p.wholesalePrice / 100, ...(c ? [p.cost / 100] : [])])); });
        ui.on(el, 'click', '[data-hcsv]', () => ui.csv(`stock-price-history-${fmt.ymd(new Date())}.csv`, ['Date', 'Product', 'What', 'Before', 'After', 'Reason', 'Note', 'User'],
            hist.rows.map(r => [fmt.dateTime(r.date), r.productName, LOGFIELD[r.field] || r.field, r.field === 'STOCK' ? r.oldQty : r.oldPrice === null ? '' : r.oldPrice / 100, r.field === 'STOCK' ? r.newQty : r.newPrice === null ? '' : r.newPrice / 100, r.reasonLabel, r.note, r.userName])));

        data = await loadData();
        frame();
        if (tab !== 'history') setTimeout(() => el.querySelector('[data-f=q]')?.focus(), 30);
        // back on this window (after a sale or a purchase elsewhere): fresh stock, unless something typed is not saved yet;
        // the Low Stock Alert tab also refreshes every minute while it is open
        const pending = () => editCount() + codeCount() + alertCount() + adjCount();
        let busy = false;
        const fresh = async () => { if (busy || pending() || document.hidden || document.querySelector('#overlay-root [role=dialog]')) return; busy = true; try { await reload(); } catch { } finally { busy = false; } };
        const onFocus = () => fresh();
        const onVisible = () => { if (!document.hidden) fresh(); };
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onVisible);
        const every = setInterval(() => { if (tab === 'low') fresh(); }, 60000);
        // leaving with unsaved typing: say so (the edits are only on this screen)
        return () => {
            window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onVisible); clearInterval(every);
            if (pending()) ui.toast(`${pending()} ${t('unsaved Stock & Price change(s) were discarded')}`, 'error');
        };
    },
};
HP.page('/stock-price', stockPricePage);
HP.page('/stock-price/:section', stockPricePage);

// ═════════════════════════ Product Cost Price List ═════════════════════════
HP.page('/cost-prices', {
    title: 'Product Cost Price List', perm: 'cost.view',
    async render(el) {
        const data = await api.get('/api/inventory/stock-price');
        const f = { q: '', cat: '', brand: '' };
        let sort = 'name';
        const SORTS = [['name', 'Name (A → Z)'], ['-name', 'Name (Z → A)'], ['cost', 'Cost (lowest first)'], ['-cost', 'Cost (highest first)']];
        const rows = () => {
            const q = f.q.trim().toLowerCase();
            const out = data.products.filter(p => matches(p, q) && (!f.cat || p.categoryId === f.cat) && (!f.brand || p.brandId === f.brand));
            const dir = sort.startsWith('-') ? -1 : 1, key = sort.replace('-', '');
            return out.sort((a, b) => (key === 'cost' ? (a.cost - b.cost) || byName(a, b) : byName(a, b)) * dir);
        };
        const th = (key, label, num) => html`<button type="button" class="inline-flex items-center gap-1 uppercase ${num ? 'w-full justify-end' : ''}" data-sort="${key}">${label}${icon(sort === key ? 'chevronUp' : sort === '-' + key ? 'chevronDown' : 'chevronDown', `w-3 h-3 ${sort.replace('-', '') === key ? 'text-ink' : 'text-faint'}`)}</button>`;
        const draw = () => {
            const list = rows();
            const box = el.querySelector('[data-list]');
            el.querySelector('[data-count]').textContent = `${list.length} ${t('of')} ${data.products.length} ${t('products')}`;
            ui.mount(box, ui.table({
                rows: list, empty: { iconName: 'coins', title: data.products.length ? 'No products match' : 'No products yet', text: data.products.length ? 'Try another search or filter.' : 'Add products under Inventory → Products.' },
                columns: [
                    { label: th('name', 'Product Name'), render: p => html`<span class="font-medium">${p.name}</span>` },
                    { label: 'SKU', render: p => html`<span class="font-mono text-xs">${p.sku || '—'}</span>` },
                    { label: 'Barcode', render: p => html`<span class="font-mono text-xs">${p.barcode || '—'}</span>` },
                    { label: 'Category', render: p => p.category || '—' },
                    { label: 'Brand', render: p => p.brand || '—' },
                    { label: th('cost', 'Cost Price', true), num: true, render: p => html`<b class="text-base">${fmt.money(p.cost)}</b>${p.baseUnit ? html`<div class="text-xs text-muted">${t('per')} ${p.baseUnit}</div>` : ''}` },
                ],
            }));
        };
        ui.mount(el, html`${ui.pageHeader({ title: t('Product Cost Price List'), subtitle: 'What every product costs your business — the latest saved cost price, without opening products one by one.' })}
          <div class="card card-pad mb-3 flex flex-wrap items-end gap-3" data-filters>${filterBar(data, f)}
            <select class="input w-52" data-sortsel aria-label="Sort">${SORTS.map(([v, l]) => html`<option value="${v}">${t(l)}</option>`)}</select>
            <div class="ms-auto flex items-center gap-3"><span class="text-sm text-muted" data-count></span><button class="btn btn-outline" data-excel>${icon('download')}${t('Export to Excel')}</button></div></div>
          <div data-list></div>`);
        let tm;
        ui.on(el, 'input', '[data-f]', (e, i) => { f[i.dataset.f] = i.value; clearTimeout(tm); tm = setTimeout(draw, i.dataset.f === 'q' ? 150 : 0); });
        ui.on(el, 'change', '[data-f]', (e, i) => { f[i.dataset.f] = i.value; draw(); });
        ui.on(el, 'change', '[data-sortsel]', (e, s) => { sort = s.value; draw(); });
        ui.on(el, 'click', '[data-sort]', (e, b) => { const k = b.dataset.sort; sort = sort === k ? '-' + k : k; el.querySelector('[data-sortsel]').value = sort; draw(); });
        ui.on(el, 'click', '[data-excel]', () => ui.csv(`product-cost-prices-${fmt.ymd(new Date())}.csv`, ['Product Name', 'SKU', 'Barcode', 'Category', 'Brand', 'Unit', 'Cost Price'], rows().map(p => [p.name, p.sku, p.barcode, p.category, p.brand, p.baseUnit, p.cost / 100])));
        draw();
        setTimeout(() => el.querySelector('[data-f=q]')?.focus(), 30);
    },
});
