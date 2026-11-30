// The HisabPro phone app (Android, for the shop OWNER only): a simple ledger app instead of the full system.
// Home: Payment · Receipt · Reports · All Accounts · Stock · Vendor Reports, and Reminders.
// Shown when HP.mobile.on() (the Android app, see core/native.js). Every screen uses the same APIs as the web app —
// nothing here has its own money logic. The full app (POS, HR, settings …) stays on the web and the Windows app.
const { html, raw, icon, api, ui, fmt, t } = HP;
const go = p => HP.router.navigate(p);
const can = k => Perms.has(HP.session, k);
const isUr = () => HP.lang() === 'ur';
const shopName = () => (HP.session.settings && HP.session.settings.company && HP.session.settings.company.name) || (HP.session.tenant && HP.session.tenant.name) || 'HisabPro';
const COLS = { 1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4', 5: 'grid-cols-5' };
const TONE = { good: 'bg-good-soft text-good', bad: 'bg-bad-soft text-bad', warn: 'bg-warn-soft text-warn', accent: 'bg-accent-soft text-accent' };
const methodFor = type => (type === 'CASH' ? 'CASH' : type === 'WALLET' ? 'WALLET' : 'BANK');
const PERIODS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month'], ['lastMonth', 'Last month']];

// ── building blocks ──
const card = (inner, extra = '') => html`<div class="rounded-2xl border border-line bg-surface p-4 shadow-sm ${extra}">${inner}</div>`;
const stat = (label, value, tone = '', sub = '') => html`<div class="rounded-2xl border border-line bg-surface p-3.5 shadow-sm"><div class="text-xs text-muted">${t(label)}</div>
    <div class="mt-0.5 text-lg font-bold ${tone ? 'text-' + tone : ''}">${value}</div>${sub ? html`<div class="text-xs text-muted">${sub}</div>` : ''}</div>`;
const chips = (name, options, cur) => html`<div class="thin-scroll -mx-4 flex gap-2 overflow-x-auto px-4 pb-1" data-chips="${name}">${options.map(([v, l]) => html`<button type="button" class="chip shrink-0 normal-case ${v === cur ? 'chip-on' : ''}" data-v="${v}">${t(l)}</button>`)}</div>`;
const seg2 = (name, options, cur) => html`<div class="grid ${COLS[options.length]} gap-1 rounded-xl bg-surface-2 p-1" data-seg2="${name}">${options.map(([v, l]) => html`<button type="button" data-v="${v}" class="h-10 rounded-lg text-sm font-semibold ${v === cur ? 'bg-surface shadow-sm text-ink' : 'text-muted'}">${t(l)}</button>`)}</div>`;
const empty = text => html`<div class="rounded-2xl border border-dashed border-line px-4 py-10 text-center text-sm text-muted">${t(text)}</div>`;
const initial = name => String(name || '?').trim().charAt(0).toUpperCase();
const avatar = (name, tone = 'accent') => html`<span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full font-bold ${TONE[tone]}">${initial(name)}</span>`;
// what a balance means, in words: a customer's positive balance is owed TO us, a vendor's positive balance is owed BY us
function balanceWords(type, balance) {
    if (!balance) return { label: 'Settled', tone: 'muted' };
    if (type === 'VENDOR') return balance > 0 ? { label: 'You pay', tone: 'bad' } : { label: 'Advance paid', tone: 'good' };
    return balance > 0 ? { label: 'You receive', tone: 'warn' } : { label: 'Advance received', tone: 'good' };
}
const amountRow = (type, balance) => { const w = balanceWords(type, balance); return html`<div class="text-end"><div class="font-bold text-${w.tone}">${fmt.money(Math.abs(balance))}</div><div class="text-[11px] text-muted">${t(w.label)}</div></div>`; };

// ── long lists ──
// The first `step` rows, then "Show more" adds `step` more. Search and filters run over the whole list before it is
// drawn, so a match shows up wherever it is in the list. row(item, index) draws one row (index = place in `rows`).
const LIST = 'divide-y divide-line-soft rounded-2xl border border-line bg-surface shadow-sm';
function longList(box, rows, row, { step = 50, wrap = LIST, none = '' } = {}) {
    let shown = Math.min(step, rows.length);
    const draw = () => {
        box.innerHTML = String(rows.length ? html`<div class="${wrap}">${rows.slice(0, shown).map(row)}</div>
            ${shown < rows.length ? html`<button type="button" class="btn btn-outline mt-3 h-11 w-full justify-center" data-show-more>${t('Show more')} (${rows.length - shown})</button>` : ''}` : none);
    };
    box.onclick = e => { if (e.target.closest('[data-show-more]')) { shown = Math.min(rows.length, shown + step); draw(); } };
    draw();
}
// khata entries: a search box once there are enough to need one; it matches the remark, reference, type, date or amount
const entrySearch = (n, q) => (n > 20 ? html`<input class="input mb-3 h-11 w-full" type="search" placeholder="${t('Search entries: remark, amount or date')}" data-eq value="${q}" autocomplete="off">` : '');
function entryMatcher(q, label) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) return () => true;
    const num = s.replace(/[,\s]/g, '');
    const isNum = /^\d+(\.\d+)?$/.test(num);
    return e => [label(e), e.refNo, e.note, fmt.date(e.date)].some(x => String(x || '').toLowerCase().includes(s))
        || (isNum && [e.debit, e.credit].some(v => v && String(v / 100).includes(num)));
}

// choose a customer or vendor (search by name or phone); resolves the party or null
async function pickParty(type) {
    let list;
    try { list = await api.get('/api/parties', { type }); } catch (e) { ui.fail(e); return null; }
    list.sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.name.localeCompare(b.name));
    return new Promise(resolve => {
        let picked = null;
        const m = ui.modal({
            title: type === 'VENDOR' ? t('Choose vendor') : t('Choose customer'), width: 520,
            body: html`<input class="input h-11" type="search" placeholder="${t('Search name or phone')}" data-q autocomplete="off"><div class="mt-3" data-list></div>`,
            footer: html`<button class="btn btn-outline me-auto" data-new>${icon('userPlus')}${type === 'VENDOR' ? t('New vendor') : t('New customer')}</button><button class="btn btn-outline" data-close>${t('Cancel')}</button>`,
            onClose: () => resolve(picked),
        });
        const box = m.el.querySelector('[data-list]');
        const draw = q => {
            q = (q || '').toLowerCase();
            const rows = list.filter(p => !q || p.name.toLowerCase().includes(q) || String(p.phone || '').includes(q));
            longList(box, rows, p => html`<button type="button" class="flex w-full items-center gap-3 px-1 py-3 text-start" data-pick="${p.id}">
                ${avatar(p.name, type === 'VENDOR' ? 'bad' : 'warn')}<span class="min-w-0 flex-1"><span class="block truncate font-medium">${p.name}</span><span class="block text-xs text-muted">${p.phone || '—'}</span></span>${amountRow(type, p.balance)}</button>`, { wrap: 'divide-y divide-line-soft', none: empty(list.length ? 'Nothing matches.' : 'No accounts yet. Add one with the button below.') });
        };
        draw('');
        m.el.querySelector('[data-q]').addEventListener('input', e => draw(e.target.value));
        ui.on(m.el, 'click', '[data-pick]', (e, b) => { picked = list.find(p => p.id === b.dataset.pick); m.close(); });
        m.el.querySelector('[data-new]').addEventListener('click', async () => { const p = await newParty(type); if (p) { picked = p; m.close(); } });
    });
}

// every add, change and delete on the phone asks first (the shop owner asked for "Are you sure?" on everything)
const sure = (message, { ok = t('Yes, save'), danger = false } = {}) => ui.confirm({ title: t('Are you sure?'), message, ok, danger });
// a profile's Delete button (customer / vendor): only when its balance is 0 — the server says so plainly otherwise
async function deleteParty(p, after) {
    if (!(await sure(`${t('Delete')} ${p.type === 'VENDOR' ? t('vendor') : t('customer')} "${p.name}"? ${t('Its khata history is kept. The balance must be 0.')}`, { ok: t('Delete'), danger: true }))) return false;
    try { await api.del('/api/parties/' + p.id); ui.toast(t('Deleted')); after(); return true; } catch (err) { ui.fail(err); return false; }
}
const deleteButton = label => html`<button type="button" class="btn btn-outline me-auto text-bad" data-delete>${icon('trash')}${t(label || 'Delete')}</button>`;

// a mobile number as typed: '' (none), a Pakistani mobile (03xx… / 923xx…) or a number with its country code (+…)
function phoneProblem(v) {
    const raw = String(v || '').trim();
    if (!raw) return '';
    const d = raw.replace(/\D/g, '');
    if (/^\s*(\+|00)/.test(raw)) return d.replace(/^00/, '').length >= 10 && d.replace(/^00/, '').length <= 15 ? '' : t('Enter the number with its country code, e.g. +971 50 123 4567.');
    return /^(03\d{9}|923\d{9}|3\d{9})$/.test(d) ? '' : t('Enter an 11-digit mobile like 0300-1234567.');
}
const sameDigits = (a, b) => { const x = String(a || '').replace(/\D/g, '').replace(/^(0092|92|0)/, ''), y = String(b || '').replace(/\D/g, '').replace(/^(0092|92|0)/, ''); return x.length >= 7 && x === y; };
// city box with suggestions: the shop's own customers' / vendors' cities first, then common ones
const CITIES = ['Sahiwal', 'Lahore', 'Karachi', 'Faisalabad', 'Multan', 'Okara', 'Pakpattan', 'Arifwala', 'Chichawatni', 'Harappa', 'Rawalpindi', 'Islamabad', 'Gujranwala', 'Sialkot', 'Bahawalpur', 'Sargodha', 'Kasur', 'Sheikhupura', 'Vehari', 'Burewala'];
const cityField = (value, known = [], half = true) => html`<div class="col-span-12 ${half ? 'sm:col-span-6' : ''}"><label class="label" for="m-city">${t('City')}</label>
    <input id="m-city" class="input" name="city" value="${value || ''}" list="m-cities" autocomplete="off" placeholder="${t('e.g. Sahiwal')}">
    <datalist id="m-cities">${[...new Set([...known.filter(Boolean), ...CITIES])].map(c => html`<option value="${c}"></option>`)}</datalist></div>`;
// "they owe / advance" for an opening balance (the sign the server stores: + owed, − advance)
const directionSeg = (type, owed = true) => html`<div class="col-span-12"><div class="label">${t('This old balance is')}</div>${seg2('dir', type === 'VENDOR' ? [['OWE', 'I owe them (payable)'], ['ADV', 'Advance with them']] : [['OWE', 'They owe me (udhaar)'], ['ADV', 'Advance (I owe them)']], owed ? 'OWE' : 'ADV')}</div>`;
function bindSeg2(root, name, onPick) {
    root.addEventListener('click', e => {
        const b = e.target.closest(`[data-seg2="${name}"] [data-v]`);
        if (!b) return;
        root.querySelectorAll(`[data-seg2="${name}"] [data-v]`).forEach(x => { const on = x === b; x.classList.toggle('bg-surface', on); x.classList.toggle('shadow-sm', on); x.classList.toggle('text-ink', on); x.classList.toggle('text-muted', !on); });
        root.dataset[`seg${name}`] = b.dataset.v;
        if (onPick) onPick(b.dataset.v);
    });
}
const segValue = (root, name, dflt) => root.dataset[`seg${name}`] || dflt;

// add a customer or vendor; resolves the new party (with its balance) or null
function newParty(type) {
    const vendor = type === 'VENDOR';
    return new Promise(resolve => {
        let made = null, existing = [];
        api.get('/api/parties', { type }).then(l => { existing = l; const dl = document.getElementById('m-cities'); if (dl) for (const c of [...new Set(l.map(p => p.city).filter(Boolean))]) if (![...dl.options].some(o => o.value === c)) dl.insertAdjacentHTML('afterbegin', `<option value="${HP.esc(c)}"></option>`); }).catch(() => {});
        ui.formDrawer({
            title: vendor ? t('New vendor') : t('New customer'), subtitle: vendor ? t('Company, contact person and old balance') : t('Customer details and old balance'), submit: t('Save'),
            body: html`<div class="grid grid-cols-12 gap-4">
                ${ui.field({ label: vendor ? 'Company name' : 'Customer name', name: 'name', required: true, placeholder: vendor ? 'e.g. National Foods' : '', attr: { autofocus: true } })}
                ${vendor ? ui.field({ label: 'Vendor name (contact person)', name: 'contactPerson', placeholder: 'e.g. Asif (salesman)' }) : ''}
                ${ui.field({ label: 'Phone no', name: 'phone', type: 'tel', placeholder: '0300-1234567', half: true, attr: { inputmode: 'tel' } })}
                ${cityField('')}
                ${ui.field({ label: 'Address', name: 'address', type: 'textarea', rows: 2, placeholder: vendor ? 'Market, street or warehouse' : 'Street, area or landmark' })}
                ${ui.field({ label: vendor ? 'Old balance (optional)' : 'Opening balance (optional)', name: 'openingBalance', money: true, attr: { inputmode: 'decimal' }, help: 'Leave empty for 0.' })}
                ${directionSeg(type, true)}</div>`,
            onMount: form => bindSeg2(form, 'dir'),
            async onSubmit(v, d, form) {
                const bad = phoneProblem(v.phone);
                if (bad) throw new Error(bad);
                // the same name is refused (two khatas with one name get mixed up); the same phone only asks
                const named = existing.find(p => p.name.trim().toLowerCase() === v.name.trim().toLowerCase());
                if (named) throw new Error(`${vendor ? t('A vendor') : t('A customer')} "${named.name}" ${t('already exists. Use that one, or add something to the name (e.g. the area).')}`);
                const twin = v.phone && existing.find(p => sameDigits(p.phone, v.phone));
                if (twin && !(await ui.confirm({ title: t('This may be a duplicate'), message: `${vendor ? t('A vendor') : t('A customer')} "${twin.name}" (${twin.phone}) ${t('has the same phone number. Save a new one anyway?')}`, ok: t('Save anyway') }))) return;
                const sign = segValue(form, 'dir', 'OWE') === 'ADV' ? -1 : 1;
                if (!(await sure(`${vendor ? t('Add vendor') : t('Add customer')} "${v.name}"${v.openingBalance ? ` ${t('with old balance')} ${fmt.money(v.openingBalance)} (${sign < 0 ? t('advance') : vendor ? t('you owe them') : t('they owe you')})` : ''}?`))) return;
                made = await api.post('/api/parties', { type, name: v.name, contactPerson: v.contactPerson, phone: v.phone, city: v.city, address: v.address, openingBalance: sign * (v.openingBalance || 0) });
                d.close(); ui.toast(t('Saved'));
            },
            onClose: () => resolve(made),
        });
    });
}

// ── photos (bill image, bank slip, bilty): taken or picked on the phone, shrunk to a small JPEG, sent after saving ──
async function shrinkPhoto(file) {
    if (!file || !/^image\//.test(file.type)) throw new Error(t('Choose a photo.'));
    const url = URL.createObjectURL(file);
    try {
        const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error(t('That photo could not be read.'))); i.src = url; });
        // about 60–150 KB: readable bills, without filling the shop's photo space
        for (const [max, q] of [[1280, 0.7], [1100, 0.6], [900, 0.55], [720, 0.5]]) {
            const k = Math.min(1, max / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
            const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
            const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
            const d = c.toDataURL('image/jpeg', q);
            if (d.length * 0.75 <= 150 * 1024 || max === 720) return d;
        }
    } finally { URL.revokeObjectURL(url); }
}
// a photo box: Camera / Gallery buttons, thumbnails with ✕. Read the chosen photos with photosOf(root, name).
const photoBox = (name, label, help = '') => html`<div class="col-span-12" data-photos="${name}"><div class="label">${t(label)}</div>
    <div class="flex flex-wrap gap-2" data-thumbs></div>
    <div class="mt-1 grid grid-cols-2 gap-2">
      <label class="btn btn-outline h-11 cursor-pointer justify-center">${icon('camera')}${t('Camera')}<input type="file" accept="image/*" capture="environment" class="hidden" data-photo-in="${name}"></label>
      <label class="btn btn-outline h-11 cursor-pointer justify-center">${icon('image')}${t('Gallery')}<input type="file" accept="image/*" class="hidden" data-photo-in="${name}"></label></div>
    ${help ? html`<p class="help">${t(help)}</p>` : ''}</div>`;
function bindPhotos(root) {
    root._photos = root._photos || {};
    const draw = name => {
        const box = root.querySelector(`[data-photos="${name}"] [data-thumbs]`);
        if (box) box.innerHTML = String(html`${(root._photos[name] || []).map((d, i) => html`<div class="relative"><img src="${d}" class="h-20 w-20 rounded-lg border border-line object-cover" alt="">
            <button type="button" class="absolute -end-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full bg-bad text-white" data-photo-rm="${name}:${i}" aria-label="${t('Remove photo')}">${icon('x', 'w-3.5 h-3.5')}</button></div>`)}`);
    };
    root.addEventListener('change', async e => {
        const inp = e.target.closest('[data-photo-in]');
        if (!inp || !inp.files || !inp.files[0]) return;
        const name = inp.dataset.photoIn;
        try {
            const list = root._photos[name] = root._photos[name] || [];
            if (list.length >= 4) throw new Error(t('At most 4 photos.'));
            list.push(await shrinkPhoto(inp.files[0]));
            draw(name);
        } catch (err) { ui.fail(err); }
        inp.value = '';
    });
    root.addEventListener('click', e => {
        const b = e.target.closest('[data-photo-rm]');
        if (!b) return;
        const [name, i] = b.dataset.photoRm.split(':');
        (root._photos[name] || []).splice(Number(i), 1);
        draw(name);
    });
    for (const name of Object.keys(root._photos)) draw(name); // photos kept from before a redraw
}
const photosOf = (root, name) => ((root && root._photos && root._photos[name]) || []).slice();
// after the entry is saved: its photos go up one by one (the entry stays saved even if a photo fails)
async function uploadPhotos(refType, refId, kind, list) {
    let n = 0;
    for (const dataUrl of list) {
        try { await api.post('/api/attachments', { kind, refType, refId, dataUrl }); n++; }
        catch (err) { ui.toast(`${t('Photo not saved')}: ${err.message}`, 'error'); }
    }
    return n;
}
// show one saved photo: share it (phone) or remove it
async function viewPhoto(id, onRemoved) {
    let a;
    try { a = await api.get('/api/attachments/' + id); } catch (err) { return ui.fail(err); }
    const m = ui.modal({
        title: a.kind === 'SLIP' ? t('Bank slip') : a.kind === 'BILTY' ? t('Bilty') : t('Bill image'), subtitle: fmt.dateTime(a.createdAt), width: 560,
        body: html`<img src="${a.dataUrl}" class="mx-auto max-h-[70vh] w-full rounded-lg object-contain" alt="">`,
        footer: html`<button class="btn btn-outline me-auto text-bad" data-rm>${icon('trash')}${t('Remove')}</button><button class="btn btn-outline" data-share>${icon('arrowRight')}${t('Share')}</button><button class="btn btn-primary" data-close>${t('Close')}</button>`,
    });
    m.el.querySelector('[data-share]').addEventListener('click', async () => {
        try { const blob = await (await fetch(a.dataUrl)).blob(); await ui.saveBlob(blob, `${a.kind.toLowerCase()}-${a.id.slice(0, 8)}.jpg`); } catch (err) { ui.fail(err); }
    });
    m.el.querySelector('[data-rm]').addEventListener('click', async () => {
        if (!(await ui.confirm({ title: t('Remove this photo?'), ok: t('Remove'), danger: true }))) return;
        try { await api.del('/api/attachments/' + id); m.close(); ui.toast(t('Removed')); if (onRemoved) onRemoved(); } catch (err) { ui.fail(err); }
    });
}
// (a span, not a button: it sits inside a history row that is itself a button, and a button in a button breaks the row)
const photoIcons = photos => (photos && photos.length ? html`${photos.map(p => html`<span role="button" tabindex="0" class="ms-1 inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-1.5 py-0.5 align-middle text-[10px] font-semibold text-accent" data-photo="${p.id}">${icon('image', 'w-3 h-3')}${p.kind === 'SLIP' ? t('Slip') : p.kind === 'BILTY' ? t('Bilty') : t('Bill')}</span>`)}` : '');

// ── payment method chips (Cash, Bank transfer, Mobile wallet, Cheque) ──
const METHODS = [['CASH', 'Cash'], ['BANK', 'Bank transfer'], ['WALLET', 'Mobile wallet'], ['CHEQUE', 'Cheque']];
const METHOD_TEXT = { CASH: 'Cash', BANK: 'Bank transfer', WALLET: 'Mobile wallet', CHEQUE: 'Cheque', CARD: 'Card' };
const methodChips = (cur = 'CASH', list = METHODS) => html`<div class="col-span-12"><div class="label">${t('Payment method')}</div><div class="flex flex-wrap gap-2" data-chips="method">${list.map(([v, l]) => html`<button type="button" class="chip normal-case ${v === cur ? 'chip-on' : ''}" data-v="${v}">${t(l)}</button>`)}</div></div>`;
const accountsFor = (accounts, method) => accounts.filter(a => a.type === (method === 'CASH' ? 'CASH' : method === 'WALLET' ? 'WALLET' : 'BANK'));

// ── slips: sabqa (previous) balance, this entry, naya (new) balance — printed, shared on WhatsApp or as a picture ──
// rows: [label, value, bold?]; the slip is shop name, title, number, date & time, party, rows, note
function slipHtml({ title, number, date, partyLabel, partyName, rows, note }) {
    const r = (HP.session.settings && HP.session.settings.receipt) || {};
    const c = (HP.session.settings && HP.session.settings.company) || {};
    const row = (l, v, bold) => html`<div style="display:flex;justify-content:space-between;gap:8px;${bold ? 'font-weight:700' : ''}"><span>${l}</span><span style="text-align:right">${v}</span></div>`;
    return html`<div class="receipt ${r.width === '80' ? 'w80' : 'w58'}" style="padding:4px">
        <div style="text-align:center;font-weight:700;font-size:14px">${shopName()}</div>
        ${c.address ? html`<div style="text-align:center">${c.address}</div>` : ''}${c.phone ? html`<div style="text-align:center">Tel: ${c.phone}</div>` : ''}
        <hr><div style="text-align:center;font-weight:700">${title}</div><hr>
        ${number ? row('No', number) : ''}${row('Date', fmt.dateTime(date || new Date()))}${partyName ? row(partyLabel, partyName) : ''}<hr>
        ${rows.filter(Boolean).map(([l, v, b]) => row(l, v, b))}
        ${note ? html`<hr><div>${note}</div>` : ''}
        <hr><div style="text-align:center">Thank you! · شکریہ</div></div>`;
}
function slipText({ title, number, date, partyLabel, partyName, rows, note }) {
    return [`*${shopName()}*`, `*${title}*`, number ? `No: ${number}` : '', `${t('Date')}: ${fmt.dateTime(date || new Date())}`, partyName ? `${partyLabel}: ${partyName}` : '', '',
        ...rows.filter(Boolean).map(([l, v, b]) => (b ? `*${l}: ${v}*` : `${l}: ${v}`)), note ? `\n${note}` : '', '', 'Thank you! · شکریہ'].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n').trim();
}
// ask for a WhatsApp number when the party has none (or it is not a mobile)
function askPhone(current) {
    return new Promise(resolve => {
        let got = null;
        const m = ui.modal({ title: t('WhatsApp number'), width: 400, body: html`<input class="input h-11" type="tel" inputmode="tel" placeholder="0300-1234567" value="${current || ''}" data-ph autofocus>`,
            footer: html`<button class="btn btn-outline" data-close>${t('Cancel')}</button><button class="btn btn-primary" data-ok>${icon('arrowRight')}WhatsApp</button>`, onClose: () => resolve(got) });
        m.el.querySelector('[data-ok]').addEventListener('click', () => { const v = m.el.querySelector('[data-ph]').value.trim(); if (!HP.wa.number(v)) return ui.toast(t('Enter a mobile like 0300-1234567.'), 'error'); got = v; m.close(); });
    });
}
// the slip after saving (or from the history): preview, WhatsApp, Print, Picture
function showSlip(slip, phone, { onNew } = {}) {
    const m = ui.modal({
        title: slip.title, subtitle: slip.partyName || '', width: 470,
        body: html`<div class="rounded-xl bg-slate-200 p-3 dark:bg-slate-800"><div class="mx-auto bg-white p-2 shadow" style="width:fit-content" data-slip>${slipHtml(slip)}</div></div>`,
        // a 2 × 2 grid: four buttons do not fit side by side on a phone
        footer: html`<div class="grid w-full grid-cols-2 gap-2"><button class="btn btn-primary justify-center" data-wa>${icon('arrowRight')}WhatsApp</button><button class="btn btn-outline justify-center" data-print>${icon('printer')}${t('Print')}</button>${HP.native ? html`<button class="btn btn-outline justify-center" data-pic>${icon('image')}${t('Picture')}</button>` : ''}<button class="btn btn-outline justify-center ${HP.native ? '' : 'col-span-2'}" data-done>${onNew ? t('New entry') : t('Close')}</button></div>`,
    });
    m.el.querySelector('[data-wa]').addEventListener('click', async () => {
        const to = HP.wa.number(phone) ? phone : await askPhone(phone);
        if (to) HP.wa.open(to, slipText(slip));
    });
    m.el.querySelector('[data-print]').addEventListener('click', () => HP.ui.print(slipHtml(slip)));
    const pic = m.el.querySelector('[data-pic]');
    if (pic) pic.addEventListener('click', async () => { try { await HP.native.shareReceipt(m.el.querySelector('[data-slip] .receipt'), `${slip.number || 'slip'}`); } catch (err) { ui.fail(err); } });
    m.el.querySelector('[data-done]').addEventListener('click', () => { m.close(); if (onNew) onNew(); });
    return m;
}
const money = v => fmt.money(Math.abs(v || 0));
// how a balance reads on a slip: "Rs 5,000 (to pay)" / "Rs 1,000 (advance)"
function balText(type, v) {
    if (!v) return fmt.money(0);
    const vendor = type === 'VENDOR';
    return `${money(v)} ${v > 0 ? (vendor ? '(to pay)' : '(to receive)') : '(advance)'}`;
}

// a small slip for the Bluetooth receipt printer (or Android printing): payment made / payment received
function printSlip({ title, number, partyLabel, partyName, amount, method, balance, balanceLabel, note }) {
    const r = (HP.session.settings && HP.session.settings.receipt) || {};
    const c = (HP.session.settings && HP.session.settings.company) || {};
    const row = (l, v, bold) => html`<div style="display:flex;justify-content:space-between;gap:8px;${bold ? 'font-weight:700' : ''}"><span>${l}</span><span style="text-align:right">${v}</span></div>`;
    HP.ui.print(html`<div class="receipt ${r.width === '80' ? 'w80' : 'w58'}" style="padding:4px">
        <div style="text-align:center;font-weight:700;font-size:14px">${shopName()}</div>
        ${c.address ? html`<div style="text-align:center">${c.address}</div>` : ''}${c.phone ? html`<div style="text-align:center">Tel: ${c.phone}</div>` : ''}
        <hr><div style="text-align:center;font-weight:700">${title}</div><hr>
        ${number ? row('No', number) : ''}${row('Date', fmt.dateTime(new Date()))}${partyName ? row(partyLabel, partyName) : ''}
        <hr>${row('Amount / رقم', fmt.money(amount), true)}${method ? row('Method', method) : ''}
        ${balance !== undefined && balance !== null ? row(balanceLabel, fmt.money(Math.abs(balance)), true) : ''}
        ${note ? html`<div style="margin-top:4px">${note}</div>` : ''}
        <hr><div style="text-align:center">Thank you! · شکریہ</div></div>`);
}
const METHOD_LABEL = { CASH: 'Cash', BANK: 'Bank', WALLET: 'JazzCash / Easypaisa', CARD: 'Card' };

// "done" screen after saving a payment or receipt
function done(el, { title, lines, actions }) {
    ui.mount(el, html`<div class="flex flex-col items-center pt-6 text-center">
        <span class="flex h-16 w-16 items-center justify-center rounded-full bg-good-soft text-good">${icon('checkCircle', 'w-9 h-9')}</span>
        <div class="mt-4 text-xl font-bold">${title}</div>
        <div class="mt-1 space-y-0.5 text-sm text-muted">${lines.map(l => html`<div>${l}</div>`)}</div></div>
      <div class="mt-8 grid gap-2.5">${actions.map(([key, label, iconName, primary]) => html`<button type="button" class="btn ${primary ? 'btn-primary' : 'btn-outline'} h-12 w-full justify-center text-base" data-done="${key}">${icon(iconName)}${t(label)}</button>`)}</div>`);
}

// ── dates, due badges, small form pieces ──
const today = () => fmt.ymd(new Date());
const plusDays = n => fmt.ymd(new Date(Date.now() + n * 86400000));
const dueBadge = days => (days < 0 ? ui.badge(`${-days} ${t('days late')}`, 'bad') : days === 0 ? ui.badge(t('Today'), 'warn') : ui.badge(`${t('in')} ${days} ${t('days')}`, 'accent'));
// quick "+3 days" … buttons that fill a date field
const dayChips = name => html`<div class="flex flex-wrap gap-2">${[3, 7, 15, 30].map(n => html`<button type="button" class="chip normal-case" data-days="${n}" data-for="${name}">+${n} ${t('days')}</button>`)}</div>`;
function bindDayChips(root) {
    root.addEventListener('click', e => { const b = e.target.closest('[data-days]'); if (!b) return; const f = root.querySelector(`[name="${b.dataset.for}"]`); if (f) f.value = plusDays(Number(b.dataset.days)); });
}
// the big "choose customer / vendor" button at the top of a form
const partyButton = (party, type) => html`<button type="button" class="flex w-full items-center gap-3 rounded-2xl border border-line bg-surface p-4 text-start shadow-sm" data-choose>
    ${party ? html`${avatar(party.name, type === 'VENDOR' ? 'bad' : 'warn')}<span class="min-w-0 flex-1"><span class="block truncate font-semibold">${party.name}</span><span class="block text-xs text-muted">${t('Tap to change')}</span></span>${amountRow(type, party.balance)}`
      : html`<span class="flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-muted">${icon(type === 'VENDOR' ? 'truck' : 'user')}</span><span class="flex-1 font-medium text-muted">${type === 'VENDOR' ? t('Choose vendor') : t('Choose customer')}</span>${icon('chevronRight', 'w-5 h-5 text-muted rtl:rotate-180')}`}</button>`;
// "paid from / received in" account (cash, bank, wallet)
const accountField = (accounts, label, value) => (accounts.length ? ui.field({ label, name: 'accountId', type: 'select', value: value || (accounts.find(a => a.type === 'CASH') || accounts[0]).id, options: accounts.map(a => [a.id, `${a.name} — ${fmt.money(a.balance)}`]) }) : '');
const liveAccounts = async () => (await api.get('/api/finance/accounts').catch(() => [])).filter(a => a.active !== false);

// ═════════════════════════ Home ═════════════════════════
HP.page('/m', {
    title: 'Home', mobile: true,
    async render(el) {
        const [k, v] = await Promise.all([api.get('/api/khata/summary').catch(() => null), api.get('/api/parties/stats', { type: 'VENDOR' }).catch(() => null)]);
        const kp = (k && k.kpis) || {};
        if (HP.native && HP.native.refreshAlarms) HP.native.refreshAlarms(); // payment alarms for vendor dues
        // what the tiles open next, fetched in the background so they open at once
        api.prefetch([['/api/parties', { type: 'CUSTOMER' }], ['/api/parties', { type: 'VENDOR' }], ['/api/khata/dues', { view: 'pending' }], ['/api/inventory/catalog']]);
        const tile = (href, iconName, label, urdu, tone, caption) => html`<a href="${href}" data-link class="flex min-h-[124px] flex-col justify-between rounded-2xl border border-line bg-surface p-4 shadow-sm transition active:scale-[.98]">
            <span class="flex h-11 w-11 items-center justify-center rounded-xl ${TONE[tone]}">${icon(iconName, 'w-6 h-6')}</span>
            <span><span class="block text-base font-bold leading-tight">${t(label)}</span>${isUr() ? '' : html`<span class="block text-sm text-muted">${urdu}</span>`}${caption ? html`<span class="mt-0.5 block text-[11px] leading-tight text-muted">${caption}</span>` : ''}</span></a>`;
        const collect = (kp.dueToday || 0) + (kp.overdue || 0), pay = (kp.vendorDueToday || 0) + (kp.vendorOverdue || 0);
        ui.mount(el, html`
          <div class="rounded-2xl bg-primary p-5 text-primary-fg shadow-sm">
            <div class="text-xs opacity-80">${fmt.longDate(new Date())}</div>
            <div class="mt-1 text-2xl font-bold leading-tight">${shopName()}</div>
            <div class="mt-4 grid grid-cols-2 gap-3">
              <a href="/m/accounts?tab=CUSTOMER" data-link class="rounded-xl bg-white/15 px-3 py-2"><div class="text-xs opacity-80">${t('To receive')}</div><div class="whitespace-nowrap text-base font-bold">${fmt.money(kp.totalReceivable || 0)}</div></a>
              <a href="/m/vendors" data-link class="rounded-xl bg-white/15 px-3 py-2"><div class="text-xs opacity-80">${t('To pay')}</div><div class="whitespace-nowrap text-base font-bold">${fmt.money((v && v.payables) || 0)}</div></a></div></div>
          <div class="mb-2 mt-5 text-xs font-semibold uppercase tracking-wide text-muted">${t('Customers')}${isUr() ? '' : ' · گاہک'}</div>
          <div class="grid grid-cols-2 gap-3">
            ${tile('/m/entry?type=PAY', 'arrowUp', 'Payment', 'ادھار دیا', 'warn', t('Customer took on udhaar'))}${tile('/m/entry?type=REC', 'arrowDown', 'Receipt', 'وصولی', 'good', t('Customer paid you'))}</div>
          <div class="mt-3 grid grid-cols-2 gap-3">
            ${tile('/m/reports', 'chart', 'Reports', 'رپورٹس', 'accent')}${tile('/m/accounts', 'users', 'All Accounts', 'تمام کھاتے', 'accent')}
            ${tile('/m/stock', 'package', 'Godowns', 'گودام', 'warn', t('Stock in & out'))}${tile('/m/vendors', 'truck', 'Vendors', 'سپلائرز', 'bad', pay ? html`<span class="font-semibold text-bad">${pay} ${t('to pay now')}</span>` : t('Goods & payments'))}</div>
          <div class="mt-3 grid grid-cols-2 gap-3">
            <a href="/m/stock/add" data-link class="flex items-center gap-3 rounded-2xl border border-line bg-surface p-3.5 shadow-sm transition active:scale-[.98]"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${TONE.accent}">${icon('plus', 'w-5 h-5')}</span><span class="min-w-0"><span class="block text-sm font-bold leading-tight">${t('Add Godown Stock')}</span><span class="block text-[11px] text-muted">${t('Product + stock in seconds')}</span></span></a>
            <a href="/m/addas" data-link class="flex items-center gap-3 rounded-2xl border border-line bg-surface p-3.5 shadow-sm transition active:scale-[.98]"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${TONE.bad}">${icon('truck', 'w-5 h-5')}</span><span class="min-w-0"><span class="block text-sm font-bold leading-tight">${t('Transport Adda')}</span><span class="block text-[11px] text-muted">${t('Goods at the adda · loader slip')}</span></span></a></div>
          <a href="/m/reminders${!collect && pay ? '?view=vendors' : ''}" data-link class="mt-3 flex items-center gap-4 rounded-2xl border border-line bg-surface p-4 shadow-sm transition active:scale-[.98]">
            <span class="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-warn-soft text-warn">${icon('bell', 'w-6 h-6')}${collect + pay ? html`<span class="absolute -end-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-bad px-1 text-[11px] font-bold text-white">${collect + pay}</span>` : ''}</span>
            <span class="min-w-0 flex-1"><span class="block text-base font-bold">${t('Reminders')}${isUr() ? '' : html` <span class="font-normal text-muted">· یاد دہانی</span>`}</span>
              <span class="block text-sm text-muted">${kp.dueToday || 0} ${t('to collect today')} · ${kp.overdue || 0} ${t('late')} · ${pay} ${t('vendors to pay')}</span></span>
            ${icon('chevronRight', 'w-5 h-5 text-muted rtl:rotate-180')}</a>
          <a href="/m/expense" data-link class="mt-3 flex h-12 items-center justify-center gap-2 rounded-xl border border-dashed border-line text-sm font-medium text-muted">${icon('wallet', 'w-4 h-4')}${t('Kharcha / Expense')}${isUr() ? '' : ' · خرچہ'}</a>`);
    },
});

// ═════════════════════════ Kharcha / Expense ═════════════════════════
HP.page('/m/expense', {
    title: 'Kharcha / Expense', mobile: true, perm: 'finance.manage',
    async render(el) {
        const [live, cats] = await Promise.all([liveAccounts(), api.get('/api/finance/expense-categories').catch(() => [])]);
        ui.mount(el, html`<form class="space-y-4" data-form novalidate>${ui.grid(
                ui.field({ label: 'Expense type', name: 'categoryId', type: 'select', options: [['', t('Choose…')], ...cats.map(c => [c.id, c.name])] }),
                ui.field({ label: 'Paid to (optional)', name: 'payee', placeholder: 'e.g. LESCO, landlord' }),
                ui.field({ label: 'Amount', name: 'amount', money: true, required: true, attr: { inputmode: 'decimal' } }),
                accountField(live, 'Paid from'),
                ui.field({ label: 'Date', name: 'date', type: 'date', value: today(), half: true, attr: { max: today() } }),
                ui.field({ label: 'Note', name: 'note', half: true, placeholder: 'optional' }))}
            <button class="btn btn-primary h-12 w-full justify-center text-base" data-save>${icon('check')}${t('Save expense')}</button></form>`);
        ui.on(el, 'submit', '[data-form]', e => e.preventDefault());
        ui.on(el, 'click', '[data-save]', async (e, btn) => {
            e.preventDefault();
            const v = ui.readForm(el.querySelector('[data-form]'));
            if (!(v.amount > 0)) return ui.toast(t('Enter the amount.'), 'error');
            const acc = live.find(a => a.id === v.accountId);
            const method = acc ? methodFor(acc.type) : 'CASH';
            if (!(await sure(`${t('Save expense')}: ${fmt.money(v.amount)}${v.payee ? ' · ' + v.payee : ''}?`))) return;
            btn.disabled = true;
            try {
                const r = await api.post('/api/finance/expenses', { categoryId: v.categoryId || null, payee: v.payee, amount: v.amount, method, accountId: v.accountId || null, date: v.date, note: v.note });
                const cat = cats.find(c => c.id === v.categoryId);
                const slip = { title: 'EXPENSE / خرچہ', number: r.reference, partyLabel: 'Paid to', partyName: v.payee || (cat ? cat.name : ''), amount: v.amount, method: METHOD_LABEL[method], note: v.note };
                done(el, { title: `${fmt.money(v.amount)} ${t('expense saved')}`, lines: [[cat ? cat.name : t('Expense'), v.payee, r.reference].filter(Boolean).join(' · ')],
                    actions: [['print', 'Print slip', 'printer'], ['again', 'New expense', 'plus', true], ['home', 'Home', 'grid']] });
                ui.on(el, 'click', '[data-done]', (ev, b) => { const k = b.dataset.done; if (k === 'print') printSlip(slip); else if (k === 'again') go('/m/expense'); else go('/m'); });
            } catch (err) { ui.fail(err); btn.disabled = false; }
        });
    },
});

// ═════════════════════════ Customer Payment & Receipt (one screen) ═════════════════════════
// Payment (udhaar / given to the customer: their balance goes up) and Receipt (money received: it goes down) with the
// same fields: customer, amount, how (goods on credit / cash in hand / online + bank slip), will-pay-by date, a note
// about the bill and its photo; then a slip with the sabqa and naya balance (WhatsApp / print).
async function customerEntry(el, query, startType) {
    const live = await liveAccounts();
    let party = query.party ? await api.get('/api/parties/' + query.party).catch(() => null) : null;
    if (party && party.type !== 'CUSTOMER') party = null;
    let type = startType || (query.type === 'REC' ? 'REC' : 'PAY');
    let mode = type === 'PAY' ? 'GOODS' : 'CASH', kept = {};
    const keep = () => { const f = el.querySelector('[data-form]'); if (f) { kept = ui.readForm(f); kept._photos = f._photos; } };
    const draw = () => {
        const pay = type === 'PAY';
        const modes = pay ? [['GOODS', 'Goods on credit'], ['CASH', 'Cash in Hand'], ['ONLINE', 'Online']] : [['CASH', 'Cash in Hand'], ['ONLINE', 'Online']];
        if (!modes.some(m => m[0] === mode)) mode = modes[0][0];
        const online = mode === 'ONLINE';
        const accounts = online ? live.filter(a => a.type !== 'CASH') : [];
        ui.mount(el, html`${seg2('type', [['PAY', 'Payment · ادھار'], ['REC', 'Receipt · وصولی']], type)}
          <p class="mt-2 rounded-xl ${pay ? 'bg-warn-soft text-warn' : 'bg-good-soft text-good'} px-4 py-2.5 text-sm">${pay ? t('Customer took goods or money: their balance goes up (New balance = Sabqa + amount).') : t('Customer paid you: their balance goes down (New balance = Sabqa − amount).')}</p>
          <form class="mt-4 space-y-4" data-form novalidate>
            ${partyButton(party, 'CUSTOMER')}
            <div class="grid grid-cols-12 gap-4">
              ${ui.field({ label: pay ? 'Amount given' : 'Amount received', name: 'amount', money: true, required: true, value: kept.amount || '', attr: { inputmode: 'decimal', autofocus: !!party } })}
              <p class="col-span-12 -mt-2 text-xs text-muted" data-preview></p>
              ${party && !pay && party.balance > 0 ? html`<div class="col-span-12 -mt-2"><button type="button" class="chip normal-case" data-full>${t('Full balance')} ${fmt.money(party.balance)}</button></div>` : ''}
              <div class="col-span-12"><div class="label">${pay ? t('Given as') : t('Received in')}</div>${seg2('mode', modes, mode)}</div>
              ${accounts.length ? ui.field({ label: pay ? 'Paid from' : 'Received in account', name: 'accountId', type: 'select', value: kept.accountId, options: accounts.map(a => [a.id, `${a.name} — ${fmt.money(a.balance)}`]) }) : ''}
              ${online ? html`${ui.field({ label: 'Transaction id / reference', name: 'reference', value: kept.reference || '', placeholder: 'optional' })}${photoBox('slip', 'Bank slip', 'Choose from Gallery for a screenshot.')}` : ''}
              ${pay ? html`${ui.field({ label: 'Will pay by (optional)', name: 'dueDate', type: 'date', value: kept.dueDate || '', attr: { min: today() } })}<div class="col-span-12 -mt-2">${dayChips('dueDate')}</div>` : ''}
              ${ui.field({ label: 'Note about the bill', name: 'note', value: kept.note || '', placeholder: 'e.g. invoice no, items' })}
              ${photoBox('bill', 'Bill image')}
              ${ui.field({ label: 'Date', name: 'date', type: 'date', value: kept.date || today(), attr: { max: today() } })}</div>
            <button class="btn btn-primary h-12 w-full justify-center text-base" data-save>${icon('check')}${pay ? t('Save payment') : t('Save receipt')}</button></form>`);
        const f = el.querySelector('[data-form]');
        if (kept._photos) f._photos = kept._photos;
        bindPhotos(f); bindDayChips(f);
        preview();
    };
    const preview = () => {
        const f = el.querySelector('[data-form]'), box = f && f.querySelector('[data-preview]');
        if (!box || !party) return;
        const a = fmt.toPaisa(f.querySelector('[name=amount]').value || 0);
        box.textContent = a ? `${t('Sabqa')} ${balText('CUSTOMER', party.balance)} → ${t('Naya')} ${balText('CUSTOMER', party.balance + (type === 'PAY' ? a : -a))}` : `${t('Sabqa balance')}: ${balText('CUSTOMER', party.balance)}`;
    };
    draw();
    ui.on(el, 'click', '[data-seg2="type"] [data-v]', (e, b) => { keep(); type = b.dataset.v; history.replaceState(history.state, '', `/m/entry?type=${type}${party ? '&party=' + party.id : ''}`); draw(); });
    ui.on(el, 'click', '[data-seg2="mode"] [data-v]', (e, b) => { keep(); mode = b.dataset.v; draw(); });
    ui.on(el, 'click', '[data-choose]', async () => { keep(); const p = await pickParty('CUSTOMER'); if (p) { party = p; draw(); } });
    ui.on(el, 'click', '[data-full]', () => { el.querySelector('[name=amount]').value = (party.balance / 100).toFixed(2); preview(); });
    ui.on(el, 'input', '[name=amount]', preview);
    ui.on(el, 'submit', '[data-form]', e => e.preventDefault());
    ui.on(el, 'click', '[data-save]', async (e, btn) => {
        e.preventDefault();
        const f = el.querySelector('[data-form]');
        const v = ui.readForm(f);
        if (!party) return ui.toast(t('Choose the customer first.'), 'error');
        if (!(v.amount > 0)) return ui.toast(t('Enter the amount.'), 'error');
        const pay = type === 'PAY';
        if (!(await sure(`${pay ? t('Save payment (given)') : t('Save receipt (received)')}: ${fmt.money(v.amount)} · ${party.name} · ${mode === 'GOODS' ? t('Goods on credit') : mode === 'CASH' ? t('Cash in Hand') : t('Online')}?`))) return;
        const method = mode === 'ONLINE' ? (live.find(a => a.id === v.accountId) || {}).type === 'WALLET' ? 'WALLET' : 'BANK' : 'CASH';
        btn.disabled = true;
        try {
            let r, refType, refId;
            if (pay && mode === 'GOODS') {
                r = await api.post('/api/khata/entries', { kind: 'UDHAAR', partyId: party.id, amount: v.amount, date: v.date, note: v.note, dueDate: v.dueDate || null });
                refType = 'LEDGER'; refId = r.id;
            } else if (!pay && v.date === today()) {
                // received today: the khata receipt (settles promises, optional thank-you SMS)
                r = await api.post('/api/khata/receive', { partyId: party.id, amount: v.amount, method, accountId: v.accountId || null, note: [v.reference, v.note].filter(Boolean).join(' · ') });
                refType = 'PAYMENT'; refId = r.id;
            } else {
                r = await api.post('/api/finance/payments', { direction: pay ? 'OUT' : 'IN', partyId: party.id, amount: v.amount, method, accountId: v.accountId || null, reference: v.reference || '', date: v.date, note: v.note });
                refType = 'PAYMENT'; refId = r.id;
                if (pay && v.dueDate) await api.post('/api/khata/promises', { partyId: party.id, amount: v.amount, promisedDate: v.dueDate, note: r.number }).catch(err => ui.toast(err.message, 'error'));
            }
            const slips = await uploadPhotos(refType, refId, 'SLIP', photosOf(f, 'slip'));
            const bills = await uploadPhotos(refType, refId, 'BILL', photosOf(f, 'bill'));
            const modeText = mode === 'GOODS' ? t('Goods on credit') : mode === 'CASH' ? t('Cash in Hand') : `${t('Online')}${v.reference ? ' · ' + v.reference : ''}`;
            const slip = {
                title: pay ? 'PAYMENT · ادھار' : 'RECEIPT · وصولی', number: r.number, date: new Date(), partyLabel: 'Customer', partyName: party.name,
                rows: [[t('Sabqa balance'), balText('CUSTOMER', r.balanceBefore)], [t('Mode'), modeText], [pay ? t('Payment (given)') : t('Receipt (received)'), money(v.amount)],
                    [t('Naya total balance'), balText('CUSTOMER', r.balance), true], pay && v.dueDate ? [t('Will pay by'), fmt.date(v.dueDate)] : null,
                    mode === 'ONLINE' ? [t('Bank slip attached'), slips ? t('Yes') : t('No')] : null, bills ? [t('Bill image attached'), t('Yes')] : null],
                note: v.note,
            };
            const saved = { ...party, balance: r.balance };
            kept = {}; party = saved; draw();
            showSlip(slip, saved.phone, { onNew: () => { const a = el.querySelector('[name=amount]'); if (a) a.focus(); } });
        } catch (err) { ui.fail(err); btn.disabled = false; }
    });
}
HP.page('/m/entry', { title: 'Payment & Receipt', mobile: true, perm: 'parties.manage', render: (el, params, query) => customerEntry(el, query) });
// the home tiles: Payment (udhaar) and Receipt open the same screen
HP.page('/m/payment', { title: 'Payment & Receipt', mobile: true, perm: 'parties.manage', render: (el, params, query) => customerEntry(el, query, 'PAY') });
HP.page('/m/receipt', { title: 'Payment & Receipt', mobile: true, perm: 'parties.manage', render: (el, params, query) => customerEntry(el, query, 'REC') });

// ═════════════════════════ All Accounts (customers + vendors) ═════════════════════════
HP.page('/m/accounts', {
    title: 'All Accounts', mobile: true, perm: 'parties.manage',
    async render(el, params, query) {
        let tab = ['ALL', 'CUSTOMER', 'VENDOR'].includes(query.tab) ? query.tab : 'ALL', q = '';
        let list = [];
        const load = async () => {
            const [c, v] = await Promise.all([api.get('/api/parties', { type: 'CUSTOMER' }), api.get('/api/parties', { type: 'VENDOR' })]);
            list = [...c, ...v];
        };
        await load();
        const sumPos = type => list.filter(p => p.type === type && p.balance > 0).reduce((a, p) => a + p.balance, 0);
        const drawList = () => {
            const s = q.toLowerCase();
            const rows = list.filter(p => (tab === 'ALL' || p.type === tab) && (!s || p.name.toLowerCase().includes(s) || String(p.phone || '').includes(s)))
                .sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.name.localeCompare(b.name));
            longList(el.querySelector('[data-list]'), rows, p => html`
                <a href="${p.type === 'VENDOR' ? '/m/vendors/' : '/m/accounts/'}${p.id}" data-link class="flex items-center gap-3 px-4 py-3">${avatar(p.name, p.type === 'VENDOR' ? 'bad' : 'warn')}
                  <span class="min-w-0 flex-1"><span class="block truncate font-medium">${p.name}</span><span class="block text-xs text-muted">${p.type === 'VENDOR' ? t('Vendor') : t('Customer')}${p.phone ? ' · ' + p.phone : ''}</span></span>${amountRow(p.type, p.balance)}</a>`, { none: empty(list.length ? 'Nothing matches.' : 'No customers or vendors yet.') });
        };
        ui.mount(el, html`<div class="grid grid-cols-2 gap-3">
              <button type="button" data-tabjump="CUSTOMER" class="text-start">${stat('To receive', fmt.money(sumPos('CUSTOMER')), 'warn')}</button>
              <button type="button" data-tabjump="VENDOR" class="text-start">${stat('To pay', fmt.money(sumPos('VENDOR')), 'bad')}</button></div>
            <div class="mt-4">${seg2('tab', [['ALL', 'All'], ['CUSTOMER', 'Customers'], ['VENDOR', 'Vendors']], tab)}</div>
            <div class="mt-3 flex gap-2"><input class="input h-11 flex-1" type="search" placeholder="${t('Search name or phone')}" data-q autocomplete="off">
              <button type="button" class="btn btn-primary h-11" data-add aria-label="${t('Add')}">${icon('userPlus')}</button></div>
            <div class="mt-3" data-list></div>`);
        drawList();
        const setTab = v => { tab = v; history.replaceState(history.state, '', '/m/accounts' + (tab === 'ALL' ? '' : '?tab=' + tab)); el.querySelectorAll('[data-seg2="tab"] [data-v]').forEach(b => { const on = b.dataset.v === tab; b.classList.toggle('bg-surface', on); b.classList.toggle('shadow-sm', on); b.classList.toggle('text-ink', on); b.classList.toggle('text-muted', !on); }); drawList(); };
        ui.on(el, 'click', '[data-seg2="tab"] [data-v]', (e, b) => setTab(b.dataset.v));
        ui.on(el, 'click', '[data-tabjump]', (e, b) => setTab(b.dataset.tabjump));
        el.querySelector('[data-q]').addEventListener('input', e => { q = e.target.value; drawList(); });
        ui.on(el, 'click', '[data-add]', () => {
            const m = ui.modal({ title: t('Add account'), width: 400, body: html`<div class="grid gap-2"><button class="btn btn-outline h-12 justify-start" data-type="CUSTOMER">${icon('user')}${t('Customer')}</button><button class="btn btn-outline h-12 justify-start" data-type="VENDOR">${icon('truck')}${t('Vendor')}</button></div>` });
            ui.on(m.el, 'click', '[data-type]', async (e, b) => { m.close(); const p = await newParty(b.dataset.type); if (p) go('/m/accounts/' + p.id); });
        });
    },
});

// one customer's khata: balance, actions, every entry with the running balance (tap: slip, edit, delete, photos)
HP.page('/m/accounts/:id', {
    title: 'Khata', mobile: true, perm: 'parties.manage',
    async render(el, params) {
        let d = await api.get(`/api/parties/${params.id}/ledger`);
        if (d.party.type === 'VENDOR') return HP.router.navigate('/m/vendors/' + params.id, { replace: true }); // vendors have their own screen
        const lang = HP.lang() === 'ur' ? 'ur' : 'en';
        let eq = '';
        const party = () => ({ ...d.party, balance: d.balance });
        const drawEntries = () => { const entries = [...d.entries].reverse(); longList(el.querySelector('[data-entries]'), entries.filter(entryMatcher(eq, e => entryLabel(e, lang))), e => historyRow(e, false, lang), { step: 60, none: empty(entries.length ? 'Nothing matches.' : 'No entries yet.') }); };
        const draw = () => {
            const p = d.party, w = balanceWords(p.type, d.balance), entries = d.entries;
            const actions = [['pay', 'Payment', 'arrowUp', 'warn'], ['rec', 'Receipt', 'arrowDown', 'good'], ['remind', 'Reminder', 'bell', 'warn'], ['promise', 'Promise', 'calendar', 'accent'], ['statement', 'Statement', 'file', 'accent']];
            ui.mount(el, html`
              <div class="rounded-2xl border border-line bg-surface p-4 shadow-sm">
                <div class="flex items-start gap-3">${avatar(p.name, 'warn')}<div class="min-w-0 flex-1"><div class="truncate text-lg font-bold">${p.name}</div><div class="text-xs text-muted">${t('Customer')}${p.phone ? ' · ' + p.phone : ''}</div>${p.address || p.city ? html`<div class="text-xs text-muted">${[p.address, p.city].filter(Boolean).join(', ')}</div>` : ''}</div>
                  ${p.phone ? html`<a class="btn-icon !h-10 !w-10 bg-good-soft text-good" href="tel:${String(p.phone).replace(/[^\d+]/g, '')}" aria-label="${t('Call')}">${icon('smartphone', 'w-5 h-5')}</a>` : ''}
                  <button type="button" class="btn-icon !h-10 !w-10" data-act="edit" aria-label="${t('Edit profile')}">${icon('edit')}</button></div>
                <div class="mt-4 rounded-xl ${w.tone === 'muted' ? 'bg-surface-2' : 'bg-' + w.tone + '-soft'} px-4 py-3"><div class="text-xs text-muted">${t('Sabqa balance')} · ${t(w.label)}</div><div class="text-2xl font-bold ${w.tone === 'muted' ? '' : 'text-' + w.tone}">${fmt.money(Math.abs(d.balance))}</div></div>
                <div class="mt-4 grid grid-cols-5 gap-1">${actions.map(([k, l, ic, tone]) => html`<button type="button" class="flex flex-col items-center gap-1 rounded-xl px-1 py-2 text-xs font-medium hover:bg-surface-2" data-act="${k}"><span class="flex h-10 w-10 items-center justify-center rounded-full ${TONE[tone]}">${icon(ic, 'w-5 h-5')}</span>${t(l)}</button>`)}</div></div>
              <div class="eyebrow mb-2 mt-5">${t('Khata entries')} (${entries.length}) · <span class="normal-case">${t('tap one to share, edit or delete')}</span></div>
              ${entrySearch(entries.length, eq)}<div data-entries></div>`);
            drawEntries();
        };
        const reload = async () => { d = await api.get(`/api/parties/${params.id}/ledger`); draw(); };
        draw();
        ui.on(el, 'input', '[data-eq]', (e, i) => { eq = i.value; drawEntries(); });
        ui.on(el, 'click', '[data-entry]', (e, b) => { if (e.target.closest('[data-photo]')) return; const x = d.entries.find(y => y.id === b.dataset.entry); if (x) entryActions(party(), x, lang, reload); });
        ui.on(el, 'click', '[data-photo]', (e, b) => { e.stopPropagation(); viewPhoto(b.dataset.photo, reload); });
        ui.on(el, 'click', '[data-act]', async (e, b) => {
            const k = b.dataset.act, p = party();
            if (k === 'pay') go('/m/entry?type=PAY&party=' + p.id);
            else if (k === 'rec') go('/m/entry?type=REC&party=' + p.id);
            else if (k === 'remind') HP.khata.sendReminder(p, { kind: 'BALANCE_REMINDER' });
            else if (k === 'promise') HP.khata.promiseDialog(p, () => ui.toast(t('Promise saved')));
            else if (k === 'statement') go('/m/statement/' + p.id);
            else if (k === 'edit') ui.formDrawer({
                title: t('Edit profile'), subtitle: p.name, submit: t('Save'), extraFooter: deleteButton('Delete customer'),
                onMount: (form, dr) => dr.el.querySelector('[data-delete]').addEventListener('click', () => deleteParty(p, () => { dr.close(); go('/m/accounts?tab=CUSTOMER'); })),
                body: html`<div class="grid grid-cols-12 gap-4">${ui.field({ label: 'Customer name', name: 'name', required: true, value: p.name })}
                    ${ui.field({ label: 'Phone no', name: 'phone', type: 'tel', value: p.phone || '', half: true, attr: { inputmode: 'tel' } })}${cityField(p.city || '')}
                    ${ui.field({ label: 'Address', name: 'address', type: 'textarea', rows: 2, value: p.address || '' })}</div>`,
                async onSubmit(v, dr) { const bad = phoneProblem(v.phone); if (bad) throw new Error(bad); if (!(await sure(`${t('Save the changes to')} "${v.name}"?`))) return; await api.put('/api/parties/' + p.id, v); dr.close(); ui.toast(t('Saved')); await reload(); },
            });
        });
    },
});

// ═════════════════════════ Vendors (the people goods come from) ═════════════════════════
// List with what is owed and the next payment date; each vendor's profile, goods received, payments, due dates, khata.
function vendorReport(box, preset) {
    ui.mount(box, html`${chips('period', PERIODS, preset)}<div class="mt-4" data-rbody>${ui.loading()}</div>`);
    const body = box.querySelector('[data-rbody]');
    api.get('/api/reports/vendors', { preset }).then(r => {
        ui.mount(body, html`<div class="grid grid-cols-2 gap-3">${stat('Purchased', fmt.money(r.totals.purchased))}${stat('Paid', fmt.money(r.totals.paid), 'good')}</div>
          ${card(html`<div class="flex items-center justify-between"><span class="text-sm text-muted">${t('You still owe vendors')}</span><span class="text-xl font-bold text-bad">${fmt.money(r.totals.payable)}</span></div>
            ${r.totals.returned ? html`<div class="mt-1 text-xs text-muted">${t('Returned to vendors')}: ${fmt.money(r.totals.returned)}</div>` : ''}`, 'mt-3')}
          <div class="eyebrow mb-2 mt-5">${t('Vendors')} (${r.vendors.length})</div>
          ${r.vendors.length ? html`<div class="divide-y divide-line-soft rounded-2xl border border-line bg-surface shadow-sm">${r.vendors.map(v => html`
            <a href="/m/vendors/${v.id}" data-link class="flex items-center gap-3 px-4 py-3">${avatar(v.name, 'bad')}
              <span class="min-w-0 flex-1"><span class="block truncate font-medium">${v.name}</span>
                <span class="block text-xs text-muted">${t('Bought')} ${fmt.money(v.purchased)}</span><span class="block text-xs text-muted">${t('Paid')} ${fmt.money(v.paid)}</span></span>${amountRow('VENDOR', v.balance)}</a>`)}</div>`
            : empty('No vendor activity in this period.')}
          <p class="mt-4 text-center text-xs text-muted" dir="ltr">${r.range.fromDay === r.range.toDay ? fmt.date(r.range.fromDay) : `${fmt.date(r.range.fromDay)} – ${fmt.date(r.range.toDay)}`}</p>`);
    }).catch(e => ui.mount(body, html`<div class="text-sm text-bad">${e.message}</div>`));
}

HP.page('/m/vendors', {
    title: 'Vendors', mobile: true, perm: 'parties.manage', // vendor list, dues; Report needs reports.view
    async render(el, params, query) {
        let tab = query.tab === 'report' ? 'REPORT' : 'LIST', q = '', preset = 'month';
        const [list, dues] = await Promise.all([api.get('/api/parties', { type: 'VENDOR' }), api.get('/api/khata/dues', { view: 'pending' })]);
        if (HP.native && HP.native.syncAlarms) HP.native.syncAlarms(dues.rows, { complete: dues.complete !== false });
        const next = {};
        for (const d of dues.rows) if (!next[d.partyId]) next[d.partyId] = d; // rows come soonest first
        const payable = list.filter(p => p.balance > 0).reduce((a, p) => a + p.balance, 0);
        const late = dues.counts.vendorOverdue || 0;
        const drawList = () => {
            const s = q.toLowerCase();
            const rows = list.filter(p => !s || p.name.toLowerCase().includes(s) || String(p.phone || '').includes(s))
                .sort((a, b) => (next[a.id] ? next[a.id].dueDate : '9999') .localeCompare(next[b.id] ? next[b.id].dueDate : '9999') || b.balance - a.balance || a.name.localeCompare(b.name));
            longList(el.querySelector('[data-list]'), rows, p => {
                const d = next[p.id];
                return html`<a href="/m/vendors/${p.id}" data-link class="flex items-center gap-3 px-4 py-3">${avatar(p.name, 'bad')}
                  <span class="min-w-0 flex-1"><span class="block truncate font-medium">${p.name}</span>
                    ${d ? html`<span class="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">${t('Pay')} ${fmt.money(d.amount)} ${dueBadge(d.daysLeft)}</span>` : html`<span class="block text-xs text-muted">${p.phone || '—'}</span>`}</span>${amountRow('VENDOR', p.balance)}</a>`;
            }, { none: empty(list.length ? 'Nothing matches.' : 'No vendors yet. Add the people you buy goods from.') });
        };
        const draw = () => {
            ui.mount(el, html`<div class="grid grid-cols-2 gap-3">${stat('To pay vendors', fmt.money(payable), 'bad')}${stat('Due in 7 days', fmt.money(dues.counts.vendorDueWeek || 0), late ? 'bad' : 'warn', late ? `${late} ${t('late')}` : '')}</div>
              ${can('reports.view') ? html`<div class="mt-4">${seg2('tab', [['LIST', 'Vendors'], ['REPORT', 'Report']], tab)}</div>` : ''}
              <div class="mt-3" data-tabbody></div>`);
            const box = el.querySelector('[data-tabbody]');
            if (tab === 'REPORT' && can('reports.view')) return vendorReport(box, preset);
            ui.mount(box, html`<div class="flex gap-2"><input class="input h-11 flex-1" type="search" placeholder="${t('Search name or phone')}" data-q autocomplete="off" value="${q}">
                <button type="button" class="btn btn-primary h-11" data-add aria-label="${t('New vendor')}">${icon('userPlus')}</button></div><div class="mt-3" data-list></div>`);
            box.querySelector('[data-q]').addEventListener('input', e => { q = e.target.value; drawList(); });
            drawList();
        };
        draw();
        ui.on(el, 'click', '[data-seg2="tab"] [data-v]', (e, b) => { tab = b.dataset.v; history.replaceState(history.state, '', '/m/vendors' + (tab === 'REPORT' ? '?tab=report' : '')); draw(); });
        ui.on(el, 'click', '[data-chips="period"] [data-v]', (e, b) => { preset = b.dataset.v; vendorReport(el.querySelector('[data-tabbody]'), preset); });
        ui.on(el, 'click', '[data-add]', async () => { const p = await newParty('VENDOR'); if (p) go('/m/vendors/' + p.id); });
    },
});

// ── khata entries in the history: what they are, and which ones can be changed on the phone ──
const ENTRY_EDIT = { BILL: 'entry', CREDIT: 'entry', UDHAAR: 'entry' }; // amount-only entries (PUT /api/khata/entries)
const isPayment = e => (e.type === 'PAYMENT_IN' || e.type === 'PAYMENT_OUT') && e.paymentId;
const entryLabel = (e, lang) => (e.type === 'CREDIT' ? t('Return / credit') : HP.khata && HP.khata.typeLabel ? HP.khata.typeLabel(e.type, lang) : e.type);
// a khata entry as a slip again (from the history): its sabqa balance is the running balance before it
function entrySlip(party, e, lang) {
    const vendor = party.type === 'VENDOR';
    const effect = vendor ? e.credit - e.debit : e.debit - e.credit;
    const amount = Math.abs(effect);
    const via = e.method ? `${t(METHOD_TEXT[e.method] || e.method)}${e.reference ? ` · ${e.reference}` : ''}` : '';
    return {
        title: entryLabel(e, lang).toUpperCase(), number: e.refNo, date: e.date, partyLabel: vendor ? 'Vendor' : 'Customer', partyName: party.name,
        rows: [[t('Sabqa balance'), balText(party.type, e.balance - effect)], e.docNo ? [t('Bill / invoice no'), e.docNo] : null, via ? [t('Paid via'), via] : null,
            [entryLabel(e, lang), money(amount)], [t('Naya balance'), balText(party.type, e.balance), true], e.photos && e.photos.length ? [t('Photo attached'), t('Yes')] : null],
        note: e.note && e.note !== e.refNo && !/^(payment received|payment made|goods received|udhaar given)$/i.test(e.note) ? e.note : '',
    };
}
// one row of a khata history (vendor or customer): tap for its slip, edit, remove, photo
function historyRow(e, vendor, lang) {
    const up = vendor ? e.credit - e.debit : e.debit - e.credit;
    const tone = up > 0 ? (vendor ? 'text-bad' : 'text-warn') : 'text-good';
    const via = e.method ? `${t(METHOD_TEXT[e.method] || e.method)}${e.reference ? ' · ' + e.reference : ''}` : '';
    return html`<button type="button" class="flex w-full items-start gap-3 px-4 py-3 text-start" data-entry="${e.id}"><span class="min-w-0 flex-1">
        <span class="block font-medium">${entryLabel(e, lang)} <span class="text-xs font-normal text-muted">${e.refNo || ''}</span>${photoIcons(e.photos)}</span>
        <span class="block text-xs text-muted"><bdi>${fmt.date(e.date)}</bdi>${e.docNo ? ` · ${t('Bill')} ${e.docNo}` : ''}${via ? ' · ' + via : ''}</span>
        ${e.note && e.note !== e.refNo && e.note !== e.reference && !/^(payment received|payment made|goods received|udhaar given|opening balance|opening advance|return \/ credit from vendor)$/i.test(e.note) ? html`<span class="block truncate text-xs text-muted">${e.note}</span>` : ''}</span>
      <span class="text-end"><span class="block font-semibold ${tone}">${up > 0 ? '+' : '−'}${fmt.money(Math.abs(up))}</span><span class="block text-[11px] text-muted">${t('Bal')} ${fmt.money(e.balance)}</span></span></button>`;
}
// tap on a history row: slip, edit, remove (entries made on the phone and payments), photos
function entryActions(party, e, lang, reload) {
    const edit = ENTRY_EDIT[e.type] ? 'entry' : isPayment(e) && can('finance.manage') ? 'payment' : null;
    const m = ui.modal({
        title: entryLabel(e, lang), subtitle: `${e.refNo || ''} · ${fmt.date(e.date)}`, width: 420,
        body: html`<div class="grid gap-2">
            <button class="btn btn-outline h-12 justify-start" data-a="slip">${icon('receipt')}${t('Slip · WhatsApp / Print')}</button>
            ${(e.photos || []).map(p => html`<button class="btn btn-outline h-12 justify-start" data-a="photo" data-id="${p.id}">${icon('image')}${t('View photo')} · ${p.kind === 'SLIP' ? t('Bank slip') : p.kind === 'BILTY' ? t('Bilty') : t('Bill image')}</button>`)}
            ${edit ? html`<button class="btn btn-outline h-12 justify-start" data-a="edit">${icon('edit')}${t('Edit entry')}</button><button class="btn btn-outline h-12 justify-start text-bad" data-a="delete">${icon('trash')}${t('Delete entry')}</button>`
                : html`<p class="px-1 text-xs text-muted">${t('This entry belongs to a sale, purchase or payment made on the shop computer. Change it there.')}</p>`}</div>`,
    });
    ui.on(m.el, 'click', '[data-a]', async (ev, b) => {
        const a = b.dataset.a;
        if (a === 'slip') { m.close(); showSlip(entrySlip(party, e, lang), party.phone); }
        else if (a === 'photo') { m.close(); viewPhoto(b.dataset.id, reload); }
        else if (a === 'edit') { m.close(); edit === 'entry' ? editEntryForm(party, e, reload) : editPaymentForm(party, e, reload); }
        else if (a === 'delete') {
            if (!(await ui.confirm({ title: t('Delete this entry?'), message: `${entryLabel(e, lang)} ${e.refNo || ''} · ${fmt.money(e.debit || e.credit)}. ${t('The balance and every later balance are worked out again. This cannot be undone.')}`, ok: t('Delete'), danger: true }))) return;
            try { await api.del(edit === 'entry' ? '/api/khata/entries/' + e.id : '/api/finance/payments/' + e.paymentId); m.close(); ui.toast(t('Deleted')); await reload(); } catch (err) { ui.fail(err); }
        }
    });
}
// change an amount-only entry (bill, return / credit, udhaar): the same number, the balances follow by themselves
function editEntryForm(party, e, reload) {
    const bill = e.type === 'BILL';
    ui.formDrawer({
        title: t('Edit entry'), subtitle: `${party.name} · ${e.refNo}`, submit: t('Save'),
        body: ui.grid(
            ui.field({ label: 'Amount', name: 'amount', money: true, required: true, value: e.debit || e.credit, attr: { inputmode: 'decimal' } }),
            bill ? ui.field({ label: 'Bill / invoice no', name: 'docNo', value: e.docNo || '', half: true }) : '',
            ui.field({ label: bill ? 'Bill date' : 'Date', name: 'date', type: 'date', value: fmt.ymd(e.date), half: true, attr: { max: today() } }),
            e.type !== 'CREDIT' ? ui.field({ label: bill ? 'Pay by (reminder)' : 'Will pay by', name: 'dueDate', type: 'date', half: true, attr: { min: today() } }) : '',
            ui.field({ label: 'Note', name: 'note', value: /^(goods received|udhaar given|return \/ credit from vendor)$/i.test(e.note) ? '' : e.note }),
            html`<p class="col-span-12 text-xs text-muted">${t('Photos stay with the entry. A pay-by / promise date has to be set again if needed.')}</p>`),
        async onSubmit(v, d) {
            if (!(await sure(`${t('Save the changes to')} ${e.refNo}? ${fmt.money(e.debit || e.credit)} → ${fmt.money(v.amount)}. ${t('Every later balance is worked out again.')}`))) return;
            const r = await api.put('/api/khata/entries/' + e.id, { amount: v.amount, docNo: v.docNo, date: v.date, dueDate: v.dueDate || null, note: v.note });
            d.close(); ui.toast(`${t('Saved')} · ${t('balance')} ${fmt.money(r.balance)}`); await reload();
        },
    });
}
async function editPaymentForm(party, e, reload) {
    let accounts = [];
    try { accounts = await liveAccounts(); } catch { }
    ui.formDrawer({
        title: t('Edit payment'), subtitle: `${party.name} · ${e.refNo}`, submit: t('Save'),
        body: ui.grid(
            ui.field({ label: 'Amount', name: 'amount', money: true, required: true, value: Math.abs(e.debit - e.credit), attr: { inputmode: 'decimal' } }),
            ui.field({ label: 'Payment method', name: 'method', type: 'select', half: true, value: e.method || 'CASH', options: METHODS.map(([v, l]) => [v, t(l)]) }),
            accounts.length ? ui.field({ label: 'Account', name: 'accountId', type: 'select', half: true, options: [['', t('Same / default account')], ...accounts.map(a => [a.id, a.name])] }) : '',
            ui.field({ label: 'Reference (cheque no / transaction id)', name: 'reference', value: e.reference || '' }),
            ui.field({ label: 'Date', name: 'date', type: 'date', value: fmt.ymd(e.date), half: true, attr: { max: today() } }),
            ui.field({ label: 'Note', name: 'note', half: true, value: /^(payment received|payment made)$/i.test(e.note) ? '' : e.note })),
        async onSubmit(v, d) {
            if (!(await sure(`${t('Save the changes to')} ${e.refNo}? ${fmt.money(Math.abs(e.debit - e.credit))} → ${fmt.money(v.amount)} (${t(METHOD_TEXT[v.method] || v.method)}). ${t('Every later balance is worked out again.')}`))) return;
            const body = { amount: v.amount, method: v.method, reference: v.reference, date: v.date, note: v.note };
            if (v.accountId) body.accountId = v.accountId;
            const r = await api.put('/api/finance/payments/' + e.paymentId, body);
            d.close(); ui.toast(`${t('Saved')} · ${r.number}`); await reload();
        },
    });
}

// one vendor: New Bill, Payment Out and Payment In on one screen, the sabqa (previous) balance on top, call button,
// pay-by dates (phone alarms), a slip after every entry (WhatsApp / print) and the khata history
HP.page('/m/vendors/:id', {
    title: 'Vendor', mobile: true, perm: 'parties.manage', // paying needs finance.manage
    async render(el, params, query) {
        const id = params.id;
        let d, dues, live = [];
        const load = async changed => {
            [d, dues] = await Promise.all([api.get(`/api/parties/${id}/ledger`), api.get('/api/khata/dues', { view: 'pending', partyId: id })]);
            if (HP.native && HP.native.refreshAlarms) HP.native.refreshAlarms(changed); // just changed: alarms at once
        };
        await load();
        if (d.party.type !== 'VENDOR') return HP.router.navigate('/m/accounts/' + id, { replace: true });
        live = await liveAccounts();
        const canPay = can('finance.manage');
        const lang = isUr() ? 'ur' : 'en';
        let mode = ['BILL', 'OUT', 'IN'].includes(query.mode) && (query.mode === 'BILL' || canPay) ? query.mode : 'BILL';
        let method = 'CASH', inKind = 'CREDIT', eq = '';
        const party = () => ({ ...d.party, balance: d.balance });

        const formHtml = () => {
            if (mode === 'BILL') return html`<div class="grid grid-cols-12 gap-4">
                ${ui.field({ label: 'Bill amount', name: 'amount', money: true, required: true, attr: { inputmode: 'decimal' } })}
                <p class="col-span-12 -mt-2 text-xs text-muted" data-preview></p>
                ${ui.field({ label: 'Bill / invoice no', name: 'docNo', half: true, placeholder: 'e.g. INV-1023' })}
                ${ui.field({ label: 'Bill date', name: 'date', type: 'date', value: today(), half: true, attr: { max: today() } })}
                ${ui.field({ label: 'Pay by (reminder)', name: 'dueDate', type: 'date', attr: { min: today() } })}
                <div class="col-span-12 -mt-2">${dayChips('dueDate')}</div>
                ${photoBox('bill', 'Bill image')}
                ${ui.field({ label: 'Note', name: 'note', placeholder: 'optional' })}
                <p class="col-span-12 rounded-xl bg-warn-soft px-3 py-2 text-xs text-warn">${t('Amount only: stock does not change. If this bill is also entered as a purchase on the shop computer, do not enter it here too.')}</p></div>`;
            const refund = mode === 'IN' && inKind === 'REFUND';
            const money2 = mode === 'OUT' || refund;
            return html`<div class="grid grid-cols-12 gap-4">
                ${mode === 'IN' ? html`<div class="col-span-12">${seg2('inkind', [['CREDIT', 'Return / credit'], ['REFUND', 'Refund received']], inKind)}<p class="mt-1.5 text-xs text-muted">${inKind === 'CREDIT' ? t('Goods sent back or a credit note: you owe the vendor less. No money moves.') : t('The vendor gave money back (e.g. an advance): it comes into your cash / bank.')}</p></div>` : ''}
                ${ui.field({ label: mode === 'OUT' ? 'Amount paid' : refund ? 'Amount received' : 'Return / credit amount', name: 'amount', money: true, required: true, attr: { inputmode: 'decimal' } })}
                <p class="col-span-12 -mt-2 text-xs text-muted" data-preview></p>
                ${money2 ? methodChips(method) : ''}
                ${money2 && accountsFor(live, method).length ? ui.field({ label: mode === 'OUT' ? 'Paid from' : 'Received in', name: 'accountId', type: 'select', options: accountsFor(live, method).map(a => [a.id, `${a.name} — ${fmt.money(a.balance)}`]) }) : ''}
                ${money2 && method === 'CHEQUE' ? html`${ui.field({ label: 'Cheque no', name: 'chequeNo', half: true })}${ui.field({ label: 'Cheque date', name: 'chequeDate', type: 'date', half: true, value: today() })}` : ''}
                ${money2 && method !== 'CASH' ? html`${ui.field({ label: 'Transaction id / reference', name: 'reference', placeholder: 'optional' })}${photoBox('slip', 'Bank slip / transfer receipt', 'Choose from Gallery for a screenshot.')}` : ''}
                ${!money2 ? photoBox('bill', 'Return note / bill image') : ''}
                ${ui.field({ label: 'Date', name: 'date', type: 'date', value: today(), half: true, attr: { max: today() } })}
                ${ui.field({ label: 'Note', name: 'note', half: true, placeholder: 'optional' })}</div>`;
        };
        const preview = () => {
            const f = el.querySelector('[data-mform]'), box = f && f.querySelector('[data-preview]');
            if (!box) return;
            const a = fmt.toPaisa(f.querySelector('[name=amount]').value || 0);
            const sign = mode === 'BILL' ? 1 : mode === 'OUT' ? -1 : inKind === 'CREDIT' ? -1 : 1;
            box.textContent = a ? `${t('Sabqa')} ${balText('VENDOR', d.balance)} → ${t('Naya')} ${balText('VENDOR', d.balance + sign * a)}` : '';
        };
        const draw = () => {
            const p = d.party, w = balanceWords('VENDOR', d.balance);
            const entries = [...d.entries].reverse();
            const tabs = [['BILL', 'New Bill'], ...(canPay ? [['OUT', 'Payment Out'], ['IN', 'Payment In']] : [])];
            ui.mount(el, html`
              <div class="rounded-2xl border border-line bg-surface p-4 shadow-sm">
                <div class="flex items-start gap-3">${avatar(p.name, 'bad')}<div class="min-w-0 flex-1"><div class="truncate text-lg font-bold">${p.name}</div>
                  <div class="text-xs text-muted">${[p.contactPerson, p.phone].filter(Boolean).join(' · ') || t('Vendor')}</div>${p.address || p.city ? html`<div class="text-xs text-muted">${[p.address, p.city].filter(Boolean).join(', ')}</div>` : ''}</div>
                  ${p.phone ? html`<a class="btn-icon !h-10 !w-10 bg-good-soft text-good" href="tel:${String(p.phone).replace(/[^\d+]/g, '')}" aria-label="${t('Call')}">${icon('smartphone', 'w-5 h-5')}</a>` : ''}
                  <button type="button" class="btn-icon !h-10 !w-10" data-act="edit" aria-label="${t('Edit profile')}">${icon('edit')}</button></div>
                <div class="mt-3 flex items-center justify-between rounded-xl ${w.tone === 'muted' ? 'bg-surface-2' : 'bg-' + w.tone + '-soft'} px-4 py-3"><div><div class="text-xs text-muted">${t('Sabqa balance')} · ${t(w.label)}</div><div class="text-2xl font-bold ${w.tone === 'muted' ? '' : 'text-' + w.tone}">${fmt.money(Math.abs(d.balance))}</div></div>
                  <a href="/m/statement/${p.id}" data-link class="btn btn-outline btn-sm">${icon('file')}${t('Statement')}</a></div></div>
              <div class="mt-4">${seg2('mode', tabs, mode)}</div>
              <form class="mt-3 rounded-2xl border border-line bg-surface p-4 shadow-sm" data-mform novalidate>${formHtml()}
                <button class="btn btn-primary mt-4 h-12 w-full justify-center text-base" data-save>${icon('check')}${mode === 'BILL' ? t('Save bill') : mode === 'OUT' ? t('Save payment') : inKind === 'CREDIT' ? t('Save return / credit') : t('Save refund')}</button></form>
              <div class="eyebrow mb-2 mt-5">${t('Payments due')} (${dues.rows.length})</div>
              ${dues.rows.length ? html`<div class="space-y-2">${dues.rows.map(x => html`<div class="rounded-2xl border border-line bg-surface p-3.5 shadow-sm">
                  <div class="flex items-center justify-between gap-3"><div><div class="font-bold">${fmt.money(x.amount)}</div><div class="text-xs text-muted"><bdi>${fmt.date(x.dueDate)}</bdi>${x.note ? ' · ' + x.note : ''}</div></div>${dueBadge(x.daysLeft)}</div>
                  <div class="mt-3 grid ${canPay ? 'grid-cols-3' : 'grid-cols-2'} gap-2">${canPay ? html`<button type="button" class="btn btn-primary h-9 justify-center" data-pay="${x.id}">${t('Pay')}</button>` : ''}
                    <button type="button" class="btn btn-outline h-9 justify-center" data-due="${x.id}">${icon('calendar')}${t('Date')}</button>
                    <button type="button" class="btn btn-outline h-9 justify-center text-bad" data-cancel="${x.id}">${icon('x')}${t('Remove')}</button></div></div>`)}</div>
                <p class="mt-2 text-xs text-muted">${t('Payments clear these dates by themselves, oldest first.')}</p>`
                : html`<button type="button" class="w-full rounded-2xl border border-dashed border-line px-4 py-4 text-center text-sm text-muted" data-act="due">${icon('calendar', 'w-4 h-4 inline')} ${t('Set a pay-by date')}</button>`}
              <div class="eyebrow mb-2 mt-5">${t('Khata entries')} (${entries.length})</div>
              ${entrySearch(entries.length, eq)}<div data-entries></div>`);
            const f = el.querySelector('[data-mform]');
            bindPhotos(f); bindDayChips(f);
            drawEntries(entries);
        };
        const drawEntries = (entries = [...d.entries].reverse()) => longList(el.querySelector('[data-entries]'), entries.filter(entryMatcher(eq, e => entryLabel(e, lang))), e => historyRow(e, true, lang), { step: 60, none: empty(entries.length ? 'Nothing matches.' : 'No entries yet.') });
        const reload = async () => { await load(true); draw(); };
        draw();

        // save the entry of the chosen tab, then its photos, then show its slip
        const save = async btn => {
            const f = el.querySelector('[data-mform]');
            const v = ui.readForm(f);
            if (!(v.amount > 0)) return ui.toast(t('Enter the amount.'), 'error');
            const what = mode === 'BILL' ? `${t('Save new bill')}${v.docNo ? ' ' + v.docNo : ''}` : mode === 'OUT' ? `${t('Save payment out')} (${t(METHOD_TEXT[method])})` : inKind === 'CREDIT' ? t('Save return / credit') : `${t('Save refund received')} (${t(METHOD_TEXT[method])})`;
            if (!(await sure(`${what}: ${fmt.money(v.amount)} · ${d.party.name}?`))) return;
            btn.disabled = true;
            try {
                const p = d.party;
                let slip;
                if (mode === 'BILL' || (mode === 'IN' && inKind === 'CREDIT')) {
                    const kind = mode === 'BILL' ? 'BILL' : 'CREDIT';
                    const r = await api.post('/api/khata/entries', { kind, partyId: id, amount: v.amount, docNo: v.docNo, date: v.date, dueDate: kind === 'BILL' ? v.dueDate || null : null, note: v.note });
                    const n = await uploadPhotos('LEDGER', r.id, 'BILL', photosOf(f, 'bill'));
                    slip = { title: kind === 'BILL' ? 'NEW BILL · مال آیا' : 'RETURN / CREDIT · واپسی', number: r.number, date: new Date(), partyLabel: 'Vendor', partyName: p.name,
                        rows: [[t('Sabqa balance'), balText('VENDOR', r.balanceBefore)], kind === 'BILL' && v.docNo ? [t('Bill / invoice no'), v.docNo] : null, kind === 'BILL' ? [t('Bill date'), fmt.date(v.date)] : null,
                            [kind === 'BILL' ? t('New bill') : t('Return / credit'), money(r.amount)], [t('Naya balance'), balText('VENDOR', r.balance), true],
                            r.dueDate ? [t('Pay by'), fmt.date(r.dueDate)] : null, n ? [t('Bill image attached'), t('Yes')] : null], note: v.note };
                } else {
                    const out = mode === 'OUT';
                    // the method already says "Cheque": the reference is its number and date
                    const reference = method === 'CHEQUE' ? [v.chequeNo ? `#${v.chequeNo}` : '', v.chequeDate ? fmt.date(v.chequeDate) : '', v.reference].filter(Boolean).join(' · ') : v.reference || '';
                    const r = await api.post('/api/finance/payments', { direction: out ? 'OUT' : 'IN', partyId: id, amount: v.amount, method, accountId: v.accountId || null, reference, date: v.date, note: v.note });
                    const n = await uploadPhotos('PAYMENT', r.id, 'SLIP', photosOf(f, 'slip'));
                    slip = { title: out ? 'PAYMENT MADE · ادائیگی' : 'REFUND RECEIVED · واپس وصول', number: r.number, date: new Date(), partyLabel: 'Vendor', partyName: p.name,
                        rows: [[t('Sabqa balance'), balText('VENDOR', r.balanceBefore)], [t(out ? 'Paid via' : 'Received via'), `${t(METHOD_TEXT[method])}${reference ? ' · ' + reference : ''}`],
                            [out ? t('Payment out') : t('Payment in'), money(r.amount)], [t('Naya balance'), balText('VENDOR', r.balance), true], method !== 'CASH' ? [t('Bank slip attached'), n ? t('Yes') : t('No')] : null], note: v.note };
                }
                await reload();
                showSlip(slip, p.phone);
            } catch (err) { ui.fail(err); btn.disabled = false; }
        };

        ui.on(el, 'click', '[data-seg2="mode"] [data-v]', (e, b) => { mode = b.dataset.v; history.replaceState(history.state, '', `/m/vendors/${id}?mode=${mode}`); draw(); });
        ui.on(el, 'click', '[data-seg2="inkind"] [data-v]', (e, b) => { inKind = b.dataset.v; draw(); });
        ui.on(el, 'click', '[data-chips="method"] [data-v]', (e, b) => { const keep = ui.readForm(el.querySelector('[data-mform]')); method = b.dataset.v; draw(); const f = el.querySelector('[data-mform]'); for (const k of ['amount', 'date', 'note']) if (keep[k] !== undefined && f.querySelector(`[name=${k}]`)) f.querySelector(`[name=${k}]`).value = k === 'amount' ? (keep.amount ? (keep.amount / 100).toFixed(2) : '') : keep[k]; preview(); });
        ui.on(el, 'input', '[data-mform] [name=amount]', preview);
        ui.on(el, 'submit', '[data-mform]', e => e.preventDefault());
        ui.on(el, 'click', '[data-save]', (e, b) => { e.preventDefault(); save(b); });
        ui.on(el, 'input', '[data-eq]', (e, i) => { eq = i.value; drawEntries(); });
        ui.on(el, 'click', '[data-entry]', (e, b) => { if (e.target.closest('[data-photo]')) return; const x = d.entries.find(y => y.id === b.dataset.entry); if (x) entryActions(party(), x, lang, reload); });
        ui.on(el, 'click', '[data-photo]', (e, b) => { e.stopPropagation(); viewPhoto(b.dataset.photo, reload); });

        // pay-by dates (phone alarms)
        const setDue = existing => {
            // only what is not already scheduled (a second date for the same money would remind twice)
            const left = Math.max(0, d.balance - dues.rows.reduce((a, x) => a + x.amount, 0));
            if (!existing && dues.rows.length && !left) return ui.toast(t('The whole balance already has a pay-by date. Change that date instead.'), 'info');
            ui.formDrawer({
                title: existing ? t('Change payment date') : t('Pay-by date'), subtitle: d.party.name, submit: t('Save'),
                body: html`${ui.grid(
                    existing ? '' : ui.field({ label: 'Amount to pay', name: 'amount', money: true, required: true, value: left || Math.max(0, d.balance) || '', attr: { inputmode: 'decimal' } }),
                    ui.field({ label: 'Pay by', name: 'dueDate', type: 'date', required: true, value: existing ? (existing.dueDate >= today() ? existing.dueDate : today()) : plusDays(3), attr: { min: today() } }),
                    existing ? '' : ui.field({ label: 'Note', name: 'note', placeholder: 'optional' }))}<div class="mt-3">${dayChips('dueDate')}</div>
                  <p class="help mt-3">${t('On that day the phone shows a reminder to pay this vendor.')}</p>`,
                onMount: form => bindDayChips(form),
                async onSubmit(v, dr) {
                    if (!(await sure(existing ? `${t('Move this payment date to')} ${fmt.date(v.dueDate)}?` : `${t('Pay')} ${d.party.name} ${fmt.money(v.amount)} ${t('by')} ${fmt.date(v.dueDate)}?`))) return;
                    if (existing) await api.patch('/api/khata/dues/' + existing.id, { dueDate: v.dueDate });
                    else await api.post('/api/khata/dues', { partyId: id, amount: v.amount, dueDate: v.dueDate, note: v.note });
                    dr.close(); ui.toast(t('Saved')); await reload();
                },
            });
        };
        const edit = () => ui.formDrawer({
            title: t('Edit profile'), subtitle: d.party.name, submit: t('Save'), extraFooter: deleteButton('Delete vendor'),
            onMount: (form, dr) => dr.el.querySelector('[data-delete]').addEventListener('click', () => deleteParty({ ...d.party, balance: d.balance }, () => { dr.close(); go('/m/vendors'); })),
            body: html`<div class="grid grid-cols-12 gap-4">
                ${ui.field({ label: 'Company name', name: 'name', required: true, value: d.party.name })}
                ${ui.field({ label: 'Vendor name (contact person)', name: 'contactPerson', value: d.party.contactPerson || '' })}
                ${ui.field({ label: 'Phone no', name: 'phone', type: 'tel', value: d.party.phone || '', half: true, attr: { inputmode: 'tel' } })}
                ${cityField(d.party.city || '')}
                ${ui.field({ label: 'Address', name: 'address', type: 'textarea', rows: 2, value: d.party.address || '' })}
                ${ui.field({ label: 'Notes', name: 'notes', value: d.party.notes || '', placeholder: 'e.g. supplies flour, sugar' })}</div>`,
            async onSubmit(v, dr) { const bad = phoneProblem(v.phone); if (bad) throw new Error(bad); if (!(await sure(`${t('Save the changes to')} "${v.name}"?`))) return; await api.put('/api/parties/' + id, v); dr.close(); ui.toast(t('Saved')); await reload(); },
        });
        ui.on(el, 'click', '[data-act]', (e, b) => { const k = b.dataset.act; if (k === 'edit') edit(); else if (k === 'due') setDue(); });
        ui.on(el, 'click', '[data-pay]', (e, b) => { const x = dues.rows.find(r => r.id === b.dataset.pay); mode = 'OUT'; draw(); const a = el.querySelector('[data-mform] [name=amount]'); if (a && x) { a.value = (x.amount / 100).toFixed(2); preview(); a.scrollIntoView({ block: 'center' }); } });
        ui.on(el, 'click', '[data-cancel]', async (e, b) => {
            if (!(await ui.confirm({ title: t('Remove this pay-by date?'), message: t('Only the reminder is removed — the khata does not change. To record a payment, use "Pay".'), ok: t('Remove'), danger: true }))) return;
            try { await api.patch('/api/khata/dues/' + b.dataset.cancel, { status: 'CANCELLED' }); await reload(); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'click', '[data-due]', (e, b) => setDue(dues.rows.find(r => r.id === b.dataset.due)));
        if (query.pay && canPay) { const x = dues.rows.find(r => r.id === query.pay); if (x) { mode = 'OUT'; draw(); const a = el.querySelector('[data-mform] [name=amount]'); if (a) { a.value = (x.amount / 100).toFixed(2); preview(); } } }
    },
});

// ═════════════════════════ Reminders ═════════════════════════
// customers: promises due today / late / upcoming and everyone who owes; vendors: what to pay, by when
HP.page('/m/reminders', {
    title: 'Reminders', mobile: true, perm: 'parties.manage',
    async render(el, params, query) {
        const VIEWS = [['today', 'Due today'], ['overdue', 'Late'], ['upcoming', 'Upcoming'], ['owing', 'All who owe'], ['vendors', 'Pay vendors']];
        let view = VIEWS.some(v => v[0] === query.view) ? query.view : 'today';
        const load = async () => {
            ui.mount(el, html`${chips('view', VIEWS, view)}<div class="mt-4" data-body>${ui.loading()}</div>`);
            const body = el.querySelector('[data-body]');
            try {
                if (view === 'vendors') return await vendorsToPay(body);
                let rows;
                if (view === 'owing') {
                    const s = await api.get('/api/khata/summary');
                    rows = s.rows.filter(r => r.balance > 0).sort((a, b) => b.balance - a.balance).map(r => ({ party: { id: r.id, name: r.name, phone: r.phone, balance: r.balance }, promise: r.promise, sub: r.daysSincePayment === null ? t('No payment yet') : r.daysSincePayment === 0 ? t('Paid something today') : `${t('Last payment')}: ${r.daysSincePayment} ${t('days ago')}` }));
                } else {
                    const s = await api.get('/api/khata/promises', { view });
                    rows = s.rows.map(r => ({ party: { id: r.partyId, name: r.name, phone: r.phone, balance: r.balance }, promise: r, sub: `${t('Promised')} ${fmt.money(r.amount)} · ${fmt.date(r.promisedDate)}${r.remindCount ? ` · ${t('reminded')} ${r.remindCount}×` : ''}` }));
                }
                longList(body, rows, (r, i) => html`<div class="rounded-2xl border border-line bg-surface p-4 shadow-sm">
                    <a href="/m/accounts/${r.party.id}" data-link class="flex items-start gap-3">${avatar(r.party.name, 'warn')}
                      <span class="min-w-0 flex-1"><span class="block truncate font-semibold">${r.party.name}</span><span class="block text-xs text-muted">${r.sub}</span></span>
                      <span class="text-end"><span class="block font-bold text-warn">${fmt.money(r.party.balance)}</span>${r.promise && r.promise.daysLeft !== undefined ? dueBadge(r.promise.daysLeft) : ''}</span></a>
                    <div class="mt-3 grid grid-cols-3 gap-2">
                      <button type="button" class="btn btn-primary h-10 justify-center" data-remind="${i}">${icon('bell')}${t('Remind')}</button>
                      <button type="button" class="btn btn-outline h-10 justify-center" data-promise="${i}">${icon('calendar')}${t('Promise')}</button>
                      <button type="button" class="btn btn-outline h-10 justify-center" data-rec="${i}">${icon('arrowDown')}${t('Receive')}</button></div></div>`, { step: 30, wrap: 'space-y-3', none: empty(view === 'owing' ? 'Nobody owes you money.' : view === 'today' ? 'No promises due today.' : view === 'overdue' ? 'No late promises.' : 'No upcoming promises.') });
                ui.on(body, 'click', '[data-remind]', (e, b) => { const r = rows[+b.dataset.remind]; const pr = r.promise && r.promise.promisedDate ? r.promise : null; HP.khata.sendReminder(r.party, pr && view !== 'owing' ? { kind: 'PROMISE_REMINDER', promise: pr, onDone: load } : { kind: 'BALANCE_REMINDER', onDone: load }); });
                ui.on(body, 'click', '[data-promise]', (e, b) => HP.khata.promiseDialog(rows[+b.dataset.promise].party, load));
                ui.on(body, 'click', '[data-rec]', (e, b) => go('/m/receipt?party=' + rows[+b.dataset.rec].party.id));
            } catch (e) { ui.mount(body, html`<div class="text-sm text-bad">${e.message}</div>`); }
        };
        // vendors to pay, soonest first
        async function vendorsToPay(body) {
            const s = await api.get('/api/khata/dues', { view: 'pending' });
            if (HP.native && HP.native.syncAlarms) HP.native.syncAlarms(s.rows, { complete: s.complete !== false });
            const total = s.rows.reduce((a, r) => a + r.amount, 0);
            ui.mount(body, s.rows.length ? html`${card(html`<div class="flex items-center justify-between"><span class="text-sm text-muted">${t('To pay on the dates below')}</span><span class="text-lg font-bold text-bad">${fmt.money(total)}</span></div>`)}
                <div class="mt-3 space-y-3">${s.rows.map(r => html`<div class="rounded-2xl border border-line bg-surface p-4 shadow-sm">
                  <a href="/m/vendors/${r.partyId}" data-link class="flex items-start gap-3">${avatar(r.name, 'bad')}
                    <span class="min-w-0 flex-1"><span class="block truncate font-semibold">${r.name}</span><span class="block text-xs text-muted"><bdi>${fmt.date(r.dueDate)}</bdi>${r.note ? ' · ' + r.note : ''}</span></span>
                    <span class="text-end"><span class="block font-bold text-bad">${fmt.money(r.amount)}</span>${dueBadge(r.daysLeft)}</span></a>
                  <div class="mt-3 grid grid-cols-2 gap-2"><a href="/m/vendors/${r.partyId}${can('finance.manage') ? '?pay=' + r.id : ''}" data-link class="btn btn-primary h-10 justify-center">${icon('arrowUp')}${t('Pay now')}</a>
                    <a href="/m/vendors/${r.partyId}" data-link class="btn btn-outline h-10 justify-center">${t('Open vendor')}</a></div></div>`)}</div>`
                : empty('No vendor payments are due. Set a pay-by date when goods are received.'));
        }
        ui.on(el, 'click', '[data-chips="view"] [data-v]', (e, b) => { view = b.dataset.v; history.replaceState(history.state, '', '/m/reminders?view=' + view); load(); });
        await load();
    },
});

// ═════════════════════════ Phone settings ═════════════════════════
HP.page('/m/settings', {
    title: 'Settings', mobile: true,
    async render(el) {
        const s = HP.session;
        ui.mount(el, html`${card(html`<div class="flex items-center gap-3">${avatar(s.name || s.email)}<div class="min-w-0"><div class="truncate font-semibold">${s.name || s.email}</div><div class="truncate text-xs text-muted">${s.email} · ${shopName()}</div></div></div>`)}
          <div class="mt-4 rounded-2xl border border-line bg-surface p-4 shadow-sm"><div class="mb-2 text-sm font-semibold">${t('Language')}</div>${seg2('lang', [['en', 'English'], ['ur', 'اردو']], HP.lang())}
            <div class="mb-2 mt-4 text-sm font-semibold">${t('Night mode')}</div>${seg2('dark', [['0', 'Off'], ['1', 'On']], document.documentElement.classList.contains('dark') ? '1' : '0')}</div>
          <div class="mt-4 rounded-2xl border border-line bg-surface p-4 shadow-sm" data-phone></div>
          <button type="button" class="btn btn-outline mt-4 h-12 w-full justify-center text-bad" data-signout>${icon('logout')}${t('Sign out')}</button>
          <p class="mt-4 text-center text-xs text-muted">${t('Everything else (POS, staff, full settings) is on the HisabPro website and the shop computer.')}</p>`);
        if (HP.native && HP.native.isApp()) HP.native.settingsCard(el.querySelector('[data-phone]'));
        else el.querySelector('[data-phone]').remove();
        ui.on(el, 'click', '[data-seg2="lang"] [data-v]', (e, b) => { HP.setLang(b.dataset.v); HP.router.render(); });
        ui.on(el, 'click', '[data-seg2="dark"] [data-v]', (e, b) => { localStorage.setItem('hp.dark', b.dataset.v); HP.shell.applyTheme(); HP.router.render(); });
    },
});

// the phone app's building blocks, for the screens in mobile2-*.js (godowns, addas, reports)
HP.mob = { go, can, isUr, shopName, COLS, TONE, PERIODS, card, stat, chips, seg2, empty, avatar, balanceWords, amountRow, longList, pickParty, newParty,
    phoneProblem, cityField, bindSeg2, segValue, photoBox, bindPhotos, photosOf, uploadPhotos, viewPhoto, photoIcons, METHODS, METHOD_TEXT, methodChips, accountsFor,
    slipHtml, slipText, showSlip, askPhone, money, balText, today, plusDays, dueBadge, entryLabel, historyRow, entryActions, liveAccounts, sure, deleteButton };
