// Phone app — Reports & Statements: Overview, Customers (all customers; receivable vs advance balances), Vendors (all
// vendors), Godown stock (stock in / out / now per godown), Payments (in / out, cash vs online) — each with a period,
// Print / PDF and WhatsApp — and the statement of one customer or vendor (opening balance, every entry with its running
// balance, payment mode, notes and photos, closing balance). Server: /api/reports/*, /api/parties/:id/ledger.
const { html, raw, icon, api, ui, fmt, t } = HP;
const M = () => HP.mob;
// customers' balances need khata.view and vendors' need vendors.manage (the server refuses them too)
const ALL_TABS = [['overview', 'Overview'], ['customers', 'Customers', 'khata.view'], ['vendors', 'Vendors', 'vendors.manage'], ['stock', 'Godown stock'], ['payments', 'Payments']];
const tabsNow = () => ALL_TABS.filter(x => !x[2] || Perms.has(HP.session, x[2]));
const rangeLine = r => (r ? (r.fromDay === r.toDay ? fmt.date(r.fromDay) : `${fmt.date(r.fromDay)} – ${fmt.date(r.toDay)}`) : '');
const daysAgo = d => Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 86400000));
// WhatsApp with a text and no number yet: WhatsApp asks whom to send it to
function waShare(text) {
    const url = `https://wa.me/?text=${encodeURIComponent(text)}`;
    if (HP.native && HP.native.isApp()) window.open(url, '_blank');
    else window.open(`https://web.whatsapp.com/send?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
}
// a report as a printable page (Android: print or Save as PDF, then share)
function printReport(title, sub, head, rows, foot) {
    HP.ui.print(html`<div style="font-family:Arial,sans-serif;font-size:12px;color:#000;padding:8mm">
        <div style="font-size:18px;font-weight:700">${M().shopName()}</div><div style="font-size:15px;font-weight:700;margin-top:4px">${title}</div><div style="color:#555">${sub}</div>
        <table style="width:100%;border-collapse:collapse;margin-top:10px"><thead><tr>${head.map(h => html`<th style="text-align:${h.r ? 'right' : 'left'};border-bottom:2px solid #000;padding:4px">${h.l}</th>`)}</tr></thead>
          <tbody>${rows.map(r => html`<tr>${r.map((c, i) => html`<td style="text-align:${head[i] && head[i].r ? 'right' : 'left'};border-bottom:1px solid #ddd;padding:4px">${c}</td>`)}</tr>`)}</tbody>
          ${foot ? html`<tfoot><tr>${foot.map((c, i) => html`<td style="text-align:${head[i] && head[i].r ? 'right' : 'left'};font-weight:700;border-top:2px solid #000;padding:4px">${c}</td>`)}</tr></tfoot>` : ''}</table>
        <div style="margin-top:8px;color:#777">${t('Printed')} ${fmt.dateTime(new Date())} · HisabPro</div></div>`);
}
// WhatsApp / Print / PDF of a report only for "CSV / Excel / PDF export"
const shareBar = () => (!Perms.has(HP.session, 'data.export') ? '' : html`<div class="mt-3 grid grid-cols-2 gap-2"><button type="button" class="btn btn-outline h-10 justify-center" data-share>${icon('arrowRight')}WhatsApp</button><button type="button" class="btn btn-outline h-10 justify-center" data-printr>${icon('printer')}${t('Print / PDF')}</button></div>`);
// the search above a report's list
const searchBox = (placeholder, value) => html`<div class="relative mt-3"><span class="pointer-events-none absolute inset-y-0 start-3 flex items-center text-muted">${icon('search', 'w-4 h-4')}</span><input class="input h-11 w-full ps-9" type="search" data-rq value="${value}" placeholder="${t(placeholder)}" autocomplete="off" aria-label="${t('Search')}"></div>`;
// does a row match the search? Words match anywhere; a number (0300-12…, 0300 12…) also matches a phone written with or without dashes
function matches(q, ...vals) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) return true;
    const digits = /^[\d\s+-]+$/.test(s) ? s.replace(/\D/g, '') : '';
    return vals.some(v => { const x = String(v || '').toLowerCase(); return x.includes(s) || (digits.length >= 3 && x.replace(/\D/g, '').includes(digits)); });
}
const partyHit = (q, x) => matches(q, x.name, x.phone, x.city, x.contactPerson);
const stockHit = (q, x) => matches(q, x.name, x.place);
const payHit = (q, x) => matches(q, x.partyName, x.number, x.reference);

HP.page('/m/reports', {
    title: 'Reports', mobile: true, perm: 'reports.view',
    async render(el, params, query) {
        let tab = tabsNow().some(x => x[0] === query.tab) ? query.tab : 'overview';
        let preset = M().PERIODS.some(p => p[0] === query.preset) ? query.preset : tab === 'overview' ? 'today' : 'month';
        let sub = 'all', dir = '', mode = '', at = 'ALL', bal = 'RECV';
        let last = null; // the data on screen (for WhatsApp / print)
        let rq = '', drawRows = null; // the search on the list, and redrawing just the list (the keyboard stays open)
        const frame = () => {
            ui.mount(el, html`<div class="thin-scroll -mx-4 flex gap-2 overflow-x-auto px-4 pb-1" data-tabsm>${tabsNow().map(([v, l]) => html`<button type="button" class="chip shrink-0 normal-case ${v === tab ? 'chip-on' : ''}" data-tab="${v}">${t(l)}</button>`)}</div>
              <div class="mt-3">${M().chips('period', [...M().PERIODS, ['year', 'This year']], preset)}</div>
              <div class="mt-4" data-body>${ui.loading()}</div>`);
            load().catch(e => ui.mount(el.querySelector('[data-body]'), html`<div class="text-sm text-bad">${e.message}</div>`));
        };
        const body = () => el.querySelector('[data-body]');
        const load = async () => {
            history.replaceState(history.state, '', `/m/reports?tab=${tab}&preset=${preset}`);
            if (tab === 'overview') return overview();
            if (tab === 'customers' || tab === 'vendors') return parties(tab === 'vendors' ? 'VENDOR' : 'CUSTOMER');
            if (tab === 'stock') return stockReport();
            return payments();
        };
        async function overview() {
            const [d, f] = await Promise.all([api.get('/api/reports/dashboard', { preset }), api.get('/api/reports/financial', { preset })]);
            const p = d.period, cf = f.cashflow || { in: 0, out: 0, net: 0 };
            const profit = Perms.has(HP.session, 'cost.view') && f.pl ? f.pl.netProfit : null;
            last = null;
            ui.mount(body(), html`<div class="eyebrow mb-2">${t('Sales & profit')}</div>
              <div class="grid grid-cols-2 gap-3">${M().stat('Sales', fmt.money(p.netSales), '', `${p.salesCount} ${t('bills')}`)}${profit === null ? M().stat('Bills', String(p.salesCount || 0)) : M().stat('Profit', fmt.money(profit), profit < 0 ? 'bad' : 'good')}
                ${M().stat('Expenses', fmt.money(p.expenses), 'bad')}${M().stat('Purchases', fmt.money(p.purchases))}</div>
              <div class="eyebrow mb-2 mt-5">${t('Cash in & out')}</div>
              <div class="grid grid-cols-2 gap-3">${M().stat('Money in', fmt.money(cf.in), 'good')}${M().stat('Money out', fmt.money(cf.out), 'bad')}</div>
              ${M().card(html`<div class="flex items-center justify-between"><span class="text-sm text-muted">${t('Net cash flow')}</span><span class="text-lg font-bold ${cf.net < 0 ? 'text-bad' : 'text-good'}">${fmt.money(cf.net)}</span></div>`, 'mt-3')}
              <div class="eyebrow mb-2 mt-5">${t('Right now')}</div>
              <div class="grid grid-cols-2 gap-3">${M().stat('Cash & bank', fmt.money(d.live.cashBank))}
                <a href="/m/stock?filter=LOW" data-link>${M().stat('Low stock items', String(d.lowStockCount || 0), d.lowStockCount ? 'warn' : '')}</a>
                ${d.live.receivable === null ? '' : html`<button type="button" class="text-start" data-tab="customers">${M().stat('To receive', fmt.money(d.live.receivable), 'warn')}</button>`}
                ${d.live.payable === null ? '' : html`<button type="button" class="text-start" data-tab="vendors">${M().stat('To pay', fmt.money(d.live.payable), 'bad')}</button>`}</div>
              <p class="mt-4 text-center text-xs text-muted" dir="ltr">${rangeLine(d.range)}</p>`);
        }
        async function parties(type) {
            const vendor = type === 'VENDOR';
            const r = await api.get('/api/reports/parties', { type, preset });
            last = r;
            const T = r.totals;
            const all = vendor || sub === 'all' ? r.rows.slice().sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.name.localeCompare(b.name))
                : r.rows.filter(x => (bal === 'RECV' ? x.balance > 0 : x.balance < 0)).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
            ui.mount(body(), html`${vendor ? '' : M().seg2('sub', [['all', 'All customers'], ['bal', 'Due & advance']], sub)}
              ${vendor ? html`<div class="grid grid-cols-3 gap-2">${M().stat('Total billed', fmt.money(T.out))}${M().stat('Total paid', fmt.money(T.in), 'good')}${M().stat('Remaining', fmt.money(T.receivable), 'bad')}</div>`
                : sub === 'all' ? html`<div class="mt-3 grid grid-cols-3 gap-2">${M().stat('Payments out', fmt.money(T.out), 'warn')}${M().stat('Receipts in', fmt.money(T.in), 'good')}${M().stat('Net balance', fmt.money(T.balance))}</div>`
                : html`<div class="mt-3 grid grid-cols-2 gap-2"><button type="button" class="text-start" data-bal="RECV">${M().stat('Due · لینا ہے', fmt.money(T.receivable), 'warn', `${r.rows.filter(x => x.balance > 0).length} ${t('customers')}`)}</button>
                    <button type="button" class="text-start" data-bal="ADV">${M().stat('Advance · دینا ہے', fmt.money(T.advance), 'good', `${r.rows.filter(x => x.balance < 0).length} ${t('customers')}`)}</button></div>
                  <div class="mt-3">${M().seg2('bal', [['RECV', 'Due / receivable'], ['ADV', 'Advance / payable']], bal)}</div>`}
              ${shareBar()}${searchBox(vendor ? 'Search vendor: name, phone or city' : 'Search customer: name, phone or city', rq)}
              <div class="mt-3" data-list></div><p class="mt-4 text-center text-xs text-muted" dir="ltr">${rangeLine(r.range)}</p>`);
            drawRows = () => M().longList(el.querySelector('[data-list]'), all.filter(x => partyHit(rq, x)), x => {
                const extra = vendor ? `${t('Billed')} ${fmt.money(x.out)} · ${t('Paid')} ${fmt.money(x.in)}`
                    : sub === 'all' ? `${t('Out')} ${fmt.money(x.out)} · ${t('In')} ${fmt.money(x.in)}`
                    : x.nextDate ? `${t('Will pay by')} ${fmt.date(x.nextDate)}` : x.lastPaymentAt ? `${t('Last payment')} ${daysAgo(x.lastPaymentAt)} ${t('days ago')}` : t('No payment yet');
                return html`<a href="/m/statement/${x.id}?preset=${preset}" data-link class="flex items-center gap-3 px-4 py-3">${M().avatar(x.name, vendor ? 'bad' : 'warn')}
                    <span class="min-w-0 flex-1"><span class="block truncate font-medium">${x.name}</span><span class="block truncate text-xs text-muted">${[vendor ? x.contactPerson : '', x.phone, x.city].filter(Boolean).join(' · ') || '—'}</span><span class="block text-xs text-muted">${extra}</span></span>${M().amountRow(type, x.balance)}</a>`;
            }, { none: M().empty(rq.trim() ? 'Nothing matches.' : vendor ? 'No vendor activity yet.' : 'No customers in this list.') });
            drawRows();
        }
        async function stockReport() {
            const [locs, r] = await Promise.all([api.get('/api/stock/locations'), api.get('/api/reports/location-stock', { preset, at })]);
            last = r;
            ui.mount(body(), html`<div class="thin-scroll -mx-4 flex gap-2 overflow-x-auto px-4 pb-1">${[['ALL', t('All godowns & addas')], ['SHOP', t('Shop counter')], ...locs.map(l => [l.id, l.name])].map(([v, l]) => html`<button type="button" class="chip shrink-0 normal-case ${v === at ? 'chip-on' : ''}" data-at="${v}">${l}</button>`)}</div>
              <div class="mt-3 grid grid-cols-3 gap-2">${M().stat('Products', String(r.rows.length))}${M().stat('Low', String(r.rows.filter(x => x.status === 'LOW').length), 'warn')}${M().stat('Zero', String(r.rows.filter(x => x.status === 'OUT').length), 'bad')}</div>
              ${shareBar()}${searchBox('Search product or place', rq)}<div class="mt-3" data-list></div><p class="mt-4 text-center text-xs text-muted" dir="ltr">${rangeLine(r.range)}</p>`);
            drawRows = () => M().longList(el.querySelector('[data-list]'), r.rows.filter(x => stockHit(rq, x)), x => html`<div class="px-4 py-3"><div class="flex items-center justify-between gap-2"><span class="min-w-0 truncate font-medium">${x.name}</span>
                <span class="font-bold ${x.status === 'OUT' ? 'text-bad' : x.status === 'LOW' ? 'text-warn' : ''}">${fmt.qty(x.current)} ${x.unit}</span></div>
                <div class="text-xs text-muted">${at === 'ALL' ? x.place + ' · ' : ''}${t('Opening')} ${fmt.qty(x.opening)} · ${t('In')} +${fmt.qty(x.in)} · ${t('Out')} −${fmt.qty(x.out)}${x.status !== 'OK' ? html` · <span class="font-semibold ${x.status === 'OUT' ? 'text-bad' : 'text-warn'}">${x.status === 'OUT' ? t('Zero') : t('Low')}</span>` : ''}</div></div>`,
                { none: M().empty(rq.trim() ? 'Nothing matches.' : 'No stock moved in godowns or addas yet.') });
            drawRows();
        }
        async function payments() {
            const r = await api.get('/api/reports/payments', { preset, direction: dir, mode });
            last = r;
            const T = r.totals;
            ui.mount(body(), html`<div class="grid grid-cols-2 gap-2">${M().seg2('dir', [['', 'All'], ['IN', 'In'], ['OUT', 'Out']], dir)}${M().seg2('mode', [['', 'All'], ['CASH', 'Cash'], ['ONLINE', 'Online']], mode)}</div>
              <div class="mt-3 grid grid-cols-2 gap-2">${M().stat('Cash in', fmt.money(T.cashIn), 'good')}${M().stat('Online in', fmt.money(T.onlineIn), 'good')}${M().stat('Total out', fmt.money(T.out), 'bad', `${t('Cash')} ${fmt.money(T.cashOut)} · ${t('Online')} ${fmt.money(T.onlineOut)}`)}${M().stat('Net cash flow', fmt.money(T.net), T.net < 0 ? 'bad' : 'good')}</div>
              ${shareBar()}${searchBox('Search name, number or reference', rq)}<div class="mt-3" data-list></div><p class="mt-4 text-center text-xs text-muted" dir="ltr">${rangeLine(r.range)}</p>`);
            drawRows = () => M().longList(el.querySelector('[data-list]'), r.rows.filter(x => payHit(rq, x)), x => html`<div class="flex items-start gap-3 px-4 py-3"><span class="min-w-0 flex-1">
                <span class="block truncate font-medium">${x.partyName || (x.direction === 'IN' ? t('Other income') : t('Other payout'))}</span>
                <span class="block text-xs text-muted">${fmt.dateTime(x.date)} · ${x.number} · ${t(M().METHOD_TEXT[x.method] || x.method)}${x.reference ? ' · ' + x.reference : ''}${M().photoIcons(x.photos)}</span></span>
                <span class="text-end"><span class="block font-semibold ${x.direction === 'IN' ? 'text-good' : 'text-bad'}">${x.direction === 'IN' ? '+' : '−'}${fmt.money(x.amount)}</span><span class="block text-[11px] text-muted">${x.mode === 'CASH' ? t('Cash') : t('Online')}</span></span></div>`,
                { none: M().empty(rq.trim() ? 'Nothing matches.' : 'No payments in this period.') });
            drawRows();
        }
        // WhatsApp / print what is on screen
        const share = asPrint => {
            if (!last) return;
            const range = rangeLine(last.range);
            if (tab === 'customers' || tab === 'vendors') {
                const vendor = tab === 'vendors';
                const rows = (vendor || sub === 'all' ? last.rows : last.rows.filter(x => (bal === 'RECV' ? x.balance > 0 : x.balance < 0))).filter(x => partyHit(rq, x));
                const sum = k => rows.reduce((a, x) => a + (x[k] || 0), 0);
                const T = { out: sum('out'), in: sum('in'), balance: sum('balance') };
                const title = (vendor ? t('All vendors') : sub === 'all' ? t('All customers') : bal === 'RECV' ? t('Customers who owe (due)') : t('Customers with advance')) + (rq.trim() ? ` · ${t('Search')}: ${rq.trim()}` : '');
                if (asPrint) return printReport(title, range, [{ l: t('Name') }, { l: t('Phone') }, { l: t('City') }, { l: vendor ? t('Billed') : t('Out'), r: 1 }, { l: vendor ? t('Paid') : t('In'), r: 1 }, { l: t('Balance'), r: 1 }],
                    rows.map(x => [x.name + (vendor && x.contactPerson ? ` (${x.contactPerson})` : ''), x.phone || '', x.city || '', fmt.money(x.out), fmt.money(x.in), fmt.money(x.balance)]), ['', '', '', fmt.money(T.out), fmt.money(T.in), fmt.money(T.balance)]);
                return waShare([`*${M().shopName()} — ${title}*`, range, '', ...rows.slice(0, 60).map(x => `${x.name}${x.phone ? ' · ' + x.phone : ''}: ${fmt.money(x.balance)}`), rows.length > 60 ? `… ${rows.length - 60} ${t('more')}` : '', '', `*${t('Total')}: ${fmt.money(T.balance)}*`].join('\n'));
            }
            if (tab === 'stock') {
                const rows = last.rows.filter(x => stockHit(rq, x));
                if (asPrint) return printReport(t('Godown stock'), range, [{ l: t('Place') }, { l: t('Product') }, { l: t('Opening'), r: 1 }, { l: t('In'), r: 1 }, { l: t('Out'), r: 1 }, { l: t('Now'), r: 1 }],
                    rows.map(x => [x.place, x.name, fmt.qty(x.opening), fmt.qty(x.in), fmt.qty(x.out), `${fmt.qty(x.current)} ${x.unit}`]));
                return waShare([`*${M().shopName()} — ${t('Godown stock')}*`, range, '', ...rows.slice(0, 80).map(x => `${x.place} · ${x.name}: ${fmt.qty(x.current)} ${x.unit}${x.status === 'OUT' ? ' ❌' : x.status === 'LOW' ? ' ⚠️' : ''}`)].join('\n'));
            }
            if (tab === 'payments') {
                const T = last.totals;
                const rows = last.rows.filter(x => payHit(rq, x));
                const net = rows.reduce((a, x) => a + (x.direction === 'IN' ? x.amount : -x.amount), 0);
                if (asPrint) return printReport(t('All payments'), range, [{ l: t('Date') }, { l: t('No') }, { l: t('Party') }, { l: t('Type') }, { l: t('Mode') }, { l: t('Amount'), r: 1 }],
                    rows.map(x => [fmt.dateTime(x.date), x.number, x.partyName || '—', x.direction === 'IN' ? t('In') : t('Out'), x.mode === 'CASH' ? t('Cash') : t('Online'), fmt.money(x.amount)]), ['', '', '', '', t('Net'), fmt.money(net)]);
                return waShare([`*${M().shopName()} — ${t('Payments')}*`, range, '', `${t('Cash in')}: ${fmt.money(T.cashIn)}`, `${t('Online in')}: ${fmt.money(T.onlineIn)}`, `${t('Total out')}: ${fmt.money(T.out)}`, `*${t('Net cash flow')}: ${fmt.money(T.net)}*`].join('\n'));
            }
        };
        frame();
        ui.on(el, 'click', '[data-tab]', (e, b) => { tab = b.dataset.tab; rq = ''; drawRows = null; if (tab !== 'overview' && preset === 'today' && !query.preset) preset = 'month'; frame(); });
        ui.on(el, 'click', '[data-chips="period"] [data-v]', (e, b) => { preset = b.dataset.v; frame(); });
        ui.on(el, 'click', '[data-seg2="sub"] [data-v]', (e, b) => { sub = b.dataset.v; load(); });
        ui.on(el, 'click', '[data-seg2="bal"] [data-v]', (e, b) => { bal = b.dataset.v; load(); });
        ui.on(el, 'click', '[data-bal]', (e, b) => { bal = b.dataset.bal; load(); });
        ui.on(el, 'click', '[data-seg2="dir"] [data-v]', (e, b) => { dir = b.dataset.v; load(); });
        ui.on(el, 'click', '[data-seg2="mode"] [data-v]', (e, b) => { mode = b.dataset.v; load(); });
        ui.on(el, 'click', '[data-at]', (e, b) => { at = b.dataset.at; load(); });
        ui.on(el, 'click', '[data-photo]', (e, b) => M().viewPhoto(b.dataset.photo));
        ui.on(el, 'input', '[data-rq]', (e, i) => { rq = i.value; if (drawRows) drawRows(); });
        ui.on(el, 'click', '[data-share]', () => share(false));
        ui.on(el, 'click', '[data-printr]', () => share(true));
    },
});

// ═════════════════════════ Statement of one customer / vendor ═════════════════════════
const PRESET_DAYS = {
    today: () => { const d = fmt.ymd(new Date()); return [d, d]; },
    yesterday: () => { const d = fmt.ymd(new Date(Date.now() - 86400000)); return [d, d]; },
    week: () => { const n = new Date(); const day = (n.getDay() + 6) % 7; return [fmt.ymd(new Date(n.getTime() - day * 86400000)), fmt.ymd(n)]; },
    month: () => { const d = fmt.ymd(new Date()); return [d.slice(0, 8) + '01', d]; },
    lastMonth: () => { const n = new Date(); const first = new Date(n.getFullYear(), n.getMonth() - 1, 1), last = new Date(n.getFullYear(), n.getMonth(), 0); return [fmt.ymd(first), fmt.ymd(last)]; },
    year: () => { const d = fmt.ymd(new Date()); return [d.slice(0, 5) + '01-01', d]; },
    all: () => [null, null],
};
HP.page('/m/statement/:id', {
    title: 'Statement', mobile: true, perm: 'parties.manage',
    async render(el, params, query) {
        let d = await api.get(`/api/parties/${params.id}/ledger`);
        const vendor = d.party.type === 'VENDOR';
        const lang = HP.lang() === 'ur' ? 'ur' : 'en';
        let preset = PRESET_DAYS[query.preset] ? query.preset : 'all';
        let [from, to] = PRESET_DAYS[preset]();
        const view = () => {
            const inRange = e => (!from || fmt.ymd(e.date) >= from) && (!to || fmt.ymd(e.date) <= to);
            const before = from ? d.entries.filter(e => fmt.ymd(e.date) < from) : [];
            const opening = before.length ? before[before.length - 1].balance : 0;
            const rows = d.entries.filter(inRange);
            const closing = rows.length ? rows[rows.length - 1].balance : opening;
            const out = rows.reduce((a, e) => a + (vendor ? e.credit : e.debit), 0), inn = rows.reduce((a, e) => a + (vendor ? e.debit : e.credit), 0);
            return { opening, rows, closing, out, inn };
        };
        const draw = () => {
            const v = view(), p = d.party;
            ui.mount(el, html`<div class="rounded-2xl border border-line bg-surface p-4 shadow-sm"><div class="flex items-center gap-3">${M().avatar(p.name, vendor ? 'bad' : 'warn')}<div class="min-w-0 flex-1"><div class="truncate text-lg font-bold">${p.name}</div><div class="text-xs text-muted">${[vendor ? p.contactPerson : '', p.phone, p.city].filter(Boolean).join(' · ') || (vendor ? t('Vendor') : t('Customer'))}</div></div></div></div>
              <div class="mt-3">${M().chips('period', [['all', 'All'], ['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['lastMonth', 'Last month'], ['year', 'This year'], ['custom', 'Dates']], preset)}</div>
              ${preset === 'custom' ? html`<div class="mt-2 grid grid-cols-2 gap-2"><input type="date" class="input h-11" data-from value="${from || ''}" aria-label="${t('From')}"><input type="date" class="input h-11" data-to value="${to || ''}" aria-label="${t('To')}"></div>` : ''}
              <div class="mt-3 grid grid-cols-2 gap-2">${M().stat('Opening / Sabqa', M().balText(p.type, v.opening))}${M().stat('Closing balance', M().balText(p.type, v.closing), v.closing > 0 ? (vendor ? 'bad' : 'warn') : 'good')}
                ${M().stat(vendor ? 'New bills' : 'Payments out (udhaar)', fmt.money(v.out), vendor ? 'bad' : 'warn')}${M().stat(vendor ? 'Paid / returned' : 'Receipts in', fmt.money(v.inn), 'good')}</div>
              <div class="mt-3 grid grid-cols-2 gap-2"><button type="button" class="btn btn-primary h-11 justify-center" data-wa>${icon('arrowRight')}WhatsApp</button><button type="button" class="btn btn-outline h-11 justify-center" data-print>${icon('printer')}${t('Print / PDF')}</button></div>
              <div class="eyebrow mb-2 mt-5">${t('Entries')} (${v.rows.length})</div><div data-entries></div>`);
            M().longList(el.querySelector('[data-entries]'), [...v.rows].reverse(), e => M().historyRow(e, vendor, lang), { step: 80, none: M().empty('No entries in this period.') });
        };
        draw();
        const reload = async () => { d = await api.get(`/api/parties/${params.id}/ledger`); draw(); };
        ui.on(el, 'click', '[data-chips="period"] [data-v]', (e, b) => { preset = b.dataset.v; if (preset !== 'custom') [from, to] = PRESET_DAYS[preset](); draw(); });
        ui.on(el, 'change', '[data-from], [data-to]', () => { from = el.querySelector('[data-from]').value || null; to = el.querySelector('[data-to]').value || null; draw(); });
        ui.on(el, 'click', '[data-entry]', (e, b) => { if (e.target.closest('[data-photo]')) return; const x = d.entries.find(y => y.id === b.dataset.entry); if (x) M().entryActions({ ...d.party, balance: d.balance }, x, lang, reload); });
        ui.on(el, 'click', '[data-photo]', (e, b) => { e.stopPropagation(); M().viewPhoto(b.dataset.photo, reload); });
        ui.on(el, 'click', '[data-print]', () => {
            if (HP.khata && HP.khata.printStatement) return HP.khata.printStatement(d, lang === 'ur' ? 'ur' : 'en', { from, to });
        });
        ui.on(el, 'click', '[data-wa]', async () => {
            const v = view(), p = d.party;
            const lines = [`*${M().shopName()}*`, `*${t('Statement')} — ${p.name}*`, from || to ? `${from ? fmt.date(from) : '…'} – ${to ? fmt.date(to) : fmt.date(new Date())}` : t('All entries'), '',
                `${t('Opening / Sabqa')}: ${M().balText(p.type, v.opening)}`,
                ...v.rows.slice(-25).map(e => `${fmt.date(e.date)} · ${M().entryLabel(e, lang)}${e.docNo ? ' #' + e.docNo : ''}: ${fmt.money(Math.abs(vendor ? e.credit - e.debit : e.debit - e.credit))}${e.method ? ` (${t(M().METHOD_TEXT[e.method] || e.method)})` : ''} → ${fmt.money(e.balance)}`),
                v.rows.length > 25 ? `(${t('last 25 of')} ${v.rows.length})` : '', '', `*${t('Closing balance')}: ${M().balText(p.type, v.closing)}*`];
            const to2 = HP.wa.number(p.phone) ? p.phone : await M().askPhone(p.phone);
            if (to2) HP.wa.open(to2, lines.filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n'));
        });
    },
});
