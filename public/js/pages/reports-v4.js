// Reports for the shops' December 2026 requirements: Inactive Customers (with follow-ups), Best Selling Products and
// User-wise Sales. Figures from /api/reports/inactive-customers | best-sellers | user-sales (src/routes/reports-v4.js).
// Cost and profit only reach users with "View cost price & profit"; Print / CSV only for "CSV / Excel / PDF export".
const { html, icon, api, ui, fmt, t } = HP;

const M = v => fmt.money(v);
const R = v => (Number(v) || 0) / 100; // paisa → rupees for CSV
const has = k => Perms.has(HP.session, k);
const canExport = () => has('data.export');
const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`; };
const shopName = () => (HP.session.tenant && HP.session.tenant.name) || '';
const pills = (list, cur, attr = 'data-preset') => list.map(([v, l]) => html`<button type="button" ${HP.raw(attr)}="${v}" class="h-9 rounded-full border px-4 text-sm transition ${cur === v ? 'border-indigo-200 bg-accent-soft font-medium text-accent dark:border-indigo-900' : 'border-line hover:bg-surface-2'}">${t(l)}</button>`);
const exportButtons = (disabled) => (canExport() ? html`<button class="btn btn-outline" data-print ${disabled ? 'disabled' : ''}>${icon('printer')}${t('Print')}</button><button class="btn btn-outline" data-csv ${disabled ? 'disabled' : ''}>${icon('download')}CSV</button>` : '');
const daysAgo = n => (n === null || n === undefined ? t('Never bought') : n === 0 ? t('Today') : n === 1 ? t('1 day ago') : `${n} ${t('days ago')}`);

// a plain printable page: shop, title, period, key figures and one table
function printTable(title, sub, kpis, header, rows) {
    const th = 'text-align:left;padding:6px 8px;border-bottom:1px solid #999;font-size:11px;text-transform:uppercase';
    const td = 'padding:5px 8px;border-bottom:1px solid #ddd;font-size:12px';
    ui.print(html`<div style="font-family:system-ui,Arial,sans-serif;color:#000;padding:8px">
        <div style="font-size:12px;color:#555">${shopName()}</div><div style="font-size:20px;font-weight:700">${title}</div>
        ${sub ? html`<div style="font-size:12px;color:#555;margin-bottom:12px">${sub}</div>` : ''}
        ${kpis && kpis.length ? html`<table style="border-collapse:collapse;margin:8px 0 16px">${kpis.map(([l, v]) => html`<tr><td style="${td}">${l}</td><td style="${td};text-align:right;font-weight:600">${v}</td></tr>`)}</table>` : ''}
        <table style="width:100%;border-collapse:collapse"><thead><tr>${header.map(h => html`<th style="${th}">${h}</th>`)}</tr></thead>
          <tbody>${rows.map(r => html`<tr>${r.map(c => html`<td style="${td}">${c}</td>`)}</tr>`)}</tbody></table>
        <div style="margin-top:14px;font-size:10px;color:#777">${t('Printed')} ${fmt.dateTime(new Date())} · HisabPro</div></div>`);
}

let CHARTS = [];
const killCharts = () => { while (CHARTS.length) { try { CHARTS.pop().destroy(); } catch { } } };
function hbar(canvas, labels, sets, { money = true } = {}) {
    if (!canvas) return;
    const c = ui.chart(canvas, {
        type: 'bar',
        data: { labels, datasets: sets.map(s => ({ label: s.label, data: s.data, backgroundColor: rgba(s.color, 0.85), borderRadius: 6, borderSkipped: false, maxBarThickness: 22 })) },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: sets.length > 1, labels: { usePointStyle: true, boxWidth: 8 } }, tooltip: { callbacks: { label: x => ` ${x.dataset.label}: ${money ? M(x.parsed.x) : fmt.qty(x.parsed.x)}` } } },
            scales: {
                x: { grid: { color: ui.css('--color-line') }, border: { display: false }, ticks: { maxTicksLimit: 6, callback: v => (money ? fmt.short(v) : fmt.qty(v)) } },
                y: { grid: { display: false }, border: { display: false }, ticks: { autoSkip: false, callback: (v, i) => { const s = String(labels[i] || ''); return s.length > 22 ? s.slice(0, 21) + '…' : s; } } },
            },
        },
    });
    if (c) CHARTS.push(c);
}

// ═════════════════════════ Inactive Customers ═════════════════════════
const DAY_CHOICES = [['30', '30 days'], ['60', '60 days'], ['90', '90 days'], ['180', '180 days']];
const KIND_LABEL = { CALL: 'Call', WHATSAPP: 'WhatsApp', SMS: 'SMS', VISIT: 'Visit', NOTE: 'Note' };
const MISS_YOU = {
    ur: 'السلام علیکم {name}! 🌹\n\n{shop} میں آپ کو کافی دنوں سے نہیں دیکھا، ہمیں آپ کی کمی محسوس ہو رہی ہے۔ 🙏\n\nنیا مال آ چکا ہے — جب چاہیں تشریف لائیں، آپ کی خدمت ہمارے لیے خوشی ہے۔\n\nشکریہ!\n{shop}',
    en: 'Dear {name},\n\nWe have not seen you at {shop} for a while, and we miss you!\n\nNew stock has arrived — please visit us any time.\n\nThank you,\n{shop}',
};
const fill = (tpl, c) => tpl.replace(/\{name\}/g, c.name).replace(/\{shop\}/g, shopName());

// the follow-up drawer: the customer's history, and a new follow-up (what was done, a note, when to contact again)
function followUpDrawer(c, { kind = 'NOTE', onSaved } = {}) {
    const today = fmt.ymd(new Date());
    const d = ui.formDrawer({
        title: t('Follow-up'), subtitle: html`${c.name}${c.phone ? html` · <span dir="ltr">${c.phone}</span>` : ''}`, submit: html`${icon('check')}${t('Save follow-up')}`,
        body: html`<div class="mb-5 grid grid-cols-3 gap-2 text-center">
              <div class="rounded-xl border border-line p-2"><div class="text-[11px] text-muted">${t('Last visit')}</div><div class="text-sm font-semibold">${c.lastVisit ? fmt.date(c.lastVisit) : '—'}</div></div>
              <div class="rounded-xl border border-line p-2"><div class="text-[11px] text-muted">${t('Visits')}</div><div class="text-sm font-semibold">${c.visits}</div></div>
              <div class="rounded-xl border border-line p-2"><div class="text-[11px] text-muted">${t('Last purchase')}</div><div class="text-sm font-semibold">${c.visits ? M(c.lastAmount) : '—'}</div></div></div>
            ${ui.grid(
                ui.field({ label: 'What did you do?', name: 'kind', type: 'select', value: kind, half: true, options: Object.entries(KIND_LABEL).map(([v, l]) => [v, t(l)]) }),
                ui.field({ label: 'Contact again on', name: 'nextDate', type: 'date', half: true, attr: { min: today }, help: 'Empty = nothing more to do' }),
                ui.field({ label: 'Note', name: 'note', type: 'textarea', placeholder: 'e.g. Will come on Friday; asked for the new price list' }))}
            <div class="mt-6 eyebrow mb-2">${t('History')}</div><div data-history>${ui.spinner()}</div>`,
        async onSubmit(v, dr) {
            await api.post('/api/reports/followups', { partyId: c.id, kind: v.kind, note: v.note, nextDate: v.nextDate || null });
            dr.close(); ui.toast(t('Follow-up saved')); if (onSaved) onSaved();
        },
    });
    const box = d.el.querySelector('[data-history]');
    const draw = list => {
        ui.mount(box, list.length ? html`<div class="space-y-2">${list.map(f => html`<div class="rounded-xl border border-line px-3 py-2">
            <div class="flex items-center justify-between gap-2 text-sm"><span class="font-medium">${t(KIND_LABEL[f.kind] || f.kind)}</span><span class="text-xs text-muted">${fmt.dateTime(f.date)}${f.userName ? ` · ${f.userName}` : ''}</span></div>
            ${f.note ? html`<div class="mt-1 whitespace-pre-line text-sm">${f.note}</div>` : ''}
            ${f.status === 'OPEN' && f.nextDate ? html`<div class="mt-1.5 flex items-center justify-between gap-2"><span class="text-xs ${new Date(f.nextDate) < new Date(today + 'T23:59:59') ? 'text-bad font-medium' : 'text-warn'}">${t('Contact again on')} ${fmt.date(f.nextDate)}</span>
              <button type="button" class="btn btn-outline btn-sm" data-done="${f.id}">${icon('check', 'w-3.5 h-3.5')}${t('Done')}</button></div>` : ''}</div>`)}</div>`
            : html`<div class="text-sm text-muted">${t('No follow-up yet.')}</div>`);
    };
    const load = () => api.get('/api/reports/followups', { partyId: c.id }).then(draw).catch(e => ui.mount(box, html`<div class="text-sm text-bad">${e.message}</div>`));
    box.addEventListener('click', async e => {
        const b = e.target.closest('[data-done]'); if (!b) return;
        b.disabled = true;
        try { await api.patch('/api/reports/followups/' + b.dataset.done, { status: 'DONE' }); await load(); if (onSaved) onSaved(); } catch (x) { ui.fail(x); b.disabled = false; }
    });
    load();
    return d;
}

// "We miss you" on WhatsApp: the text can be changed before the chat opens; it is written down as a follow-up
// the language the shop sends its WhatsApp messages in (Khata › Messaging: Urdu unless changed), read once
let msgLang = null;
const shopMsgLang = async () => {
    if (msgLang) return msgLang;
    try { msgLang = (await api.get('/api/khata/messaging')).language === 'en' ? 'en' : 'ur'; } catch { msgLang = 'ur'; }
    return msgLang;
};
async function missYou(c, onSaved) {
    let lang = await shopMsgLang();
    const m = ui.modal({
        title: html`<span class="inline-flex items-center gap-2">${icon('arrowRight', 'w-4 h-4')}WhatsApp · ${c.name}</span>`, width: 480,
        body: html`<div class="mb-2 flex items-center justify-between gap-2"><span class="text-xs text-muted" dir="ltr">${c.phone}</span>${ui.seg('lang', [['ur', 'اردو'], ['en', 'English']], lang)}</div>
          <textarea class="input min-h-[190px] w-full" data-text dir="auto">${fill(MISS_YOU[lang], c)}</textarea>
          <p class="help mt-1">${t('The chat opens with this message typed; nothing is sent until you press send.')}</p>`,
        footer: html`<button class="btn btn-outline" data-x>${t('Cancel')}</button><button class="btn btn-primary" data-go>${icon('arrowRight')}${t('Open WhatsApp')}</button>`,
    });
    const ta = m.el.querySelector('[data-text]');
    m.el.querySelector('[data-seg="lang"]').addEventListener('click', e => {
        const b = e.target.closest('[data-v]'); if (!b) return;
        lang = b.dataset.v; ta.value = fill(MISS_YOU[lang], c);
        m.el.querySelectorAll('[data-seg="lang"] [data-v]').forEach(x => x.classList.toggle('on', x.dataset.v === lang));
    });
    m.el.querySelector('[data-x]').addEventListener('click', () => m.close());
    m.el.querySelector('[data-go]').addEventListener('click', async () => {
        if (!HP.wa.open(c.phone, ta.value)) return;
        m.close();
        try { await api.post('/api/reports/followups', { partyId: c.id, kind: 'WHATSAPP', note: t('WhatsApp message sent') }); ui.toast(t('Written down as a follow-up')); if (onSaved) onSaved(); } catch (e) { ui.fail(e); }
    });
}

HP.page('/reports/inactive-customers', {
    title: 'Inactive Customers', perm: ['reports.view', 'parties.manage'],
    async render(el) {
        let days = '30', custom = '', never = false, group = '', city = '', minVisits = '', q = '', sort = 'recent', data = null;
        const SORTS = [['recent', 'Stopped most recently'], ['oldest', 'Not seen the longest'], ['lastAmount', 'Last purchase (biggest)'], ['visits', 'Most visits'], ['spent', 'Spent the most'], ['name', 'Name']];

        const rowsNow = () => {
            if (!data) return [];
            const s = q.trim().toLowerCase(), digits = /^[\d\s+-]+$/.test(s) ? s.replace(/\D/g, '') : '';
            const list = data.rows.filter(c => (!group || c.group === group) && (!city || (c.city || '').trim() === city) && (!minVisits || c.visits >= Number(minVisits))
                && (!s || c.name.toLowerCase().includes(s) || (c.city || '').toLowerCase().includes(s) || (digits.length >= 3 && String(c.phone || '').replace(/\D/g, '').includes(digits))));
            const by = {
                recent: (a, b) => (a.daysSince ?? 1e9) - (b.daysSince ?? 1e9), oldest: (a, b) => (b.daysSince ?? 1e9) - (a.daysSince ?? 1e9),
                lastAmount: (a, b) => b.lastAmount - a.lastAmount, visits: (a, b) => b.visits - a.visits, spent: (a, b) => b.spent - a.spent, name: (a, b) => a.name.localeCompare(b.name),
            }[sort];
            return list.sort((a, b) => by(a, b) || a.name.localeCompare(b.name));
        };
        const status = c => html`<div class="flex flex-wrap items-center gap-1">${c.due ? ui.badge(t('Follow-up due'), 'bad') : c.nextDate ? ui.badge(`${t('Next')}: ${fmt.date(c.nextDate)}`, 'warn') : c.contacted ? ui.badge(t('Contacted'), 'good') : ui.badge(t('Not contacted'), 'gray')}</div>
            ${c.lastFollowUp ? html`<div class="mt-1 max-w-[220px] truncate text-[11px] text-muted" title="${c.lastFollowUp.note}">${t(KIND_LABEL[c.lastFollowUp.kind] || c.lastFollowUp.kind)} · ${fmt.date(c.lastFollowUp.date)}${c.lastFollowUp.note ? ` · ${c.lastFollowUp.note}` : ''}</div>` : ''}`;
        const tableRows = () => {
            const list = rowsNow();
            if (!list.length) return html`<tr><td colspan="7" class="py-12 text-center text-sm text-muted">${data && data.rows.length ? t('No customer matches.') : t('Every customer has bought within this time. 🎉')}</td></tr>`;
            return html`${list.map(c => html`<tr>
                <td><div class="font-medium">${c.name}</div><div class="text-[11px] text-muted">${[c.group && c.group !== 'RETAIL' ? t(c.group[0] + c.group.slice(1).toLowerCase()) : '', c.city].filter(Boolean).join(' · ')}</div></td>
                <td dir="ltr" class="whitespace-nowrap">${c.phone || '—'}</td>
                <td class="whitespace-nowrap">${c.lastVisit ? html`<div>${fmt.date(c.lastVisit)}</div><div class="text-[11px] ${c.daysSince > 90 ? 'text-bad' : 'text-warn'}">${daysAgo(c.daysSince)}</div>` : html`<span class="text-muted">${t('Never bought')}</span>`}</td>
                <td class="num">${c.visits}</td>
                <td class="num">${c.visits ? M(c.lastAmount) : '—'}${c.lastBill ? html`<div class="text-[11px] text-muted">${c.lastBill}</div>` : ''}</td>
                <td>${status(c)}</td>
                <td class="text-end whitespace-nowrap"><div class="inline-flex gap-1">
                  <button type="button" class="btn btn-outline btn-sm" data-wa="${c.id}" ${HP.wa.number(c.phone) ? '' : 'disabled'} title="${t('WhatsApp')}">${icon('arrowRight', 'w-3.5 h-3.5')}WhatsApp</button>
                  ${c.phone ? html`<a class="btn btn-outline btn-sm" href="tel:${String(c.phone).replace(/[^\d+]/g, '')}" data-call="${c.id}" title="${t('Call')}">${icon('smartphone', 'w-3.5 h-3.5')}${t('Call')}</a>` : ''}
                  <button type="button" class="btn btn-primary btn-sm" data-fu="${c.id}">${icon('clock', 'w-3.5 h-3.5')}${t('Follow-up')}</button></div></td></tr>`)}`;
        };
        const kpis = () => html`<div class="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            ${ui.statCard({ label: t('Inactive customers'), value: data.totals.customers, iconName: 'users', tone: 'warn', sub: `${t('of')} ${data.totals.all} ${t('customers')} · ${t('no bill for')} ${data.days}+ ${t('days')}` })}
            ${ui.statCard({ label: t('Never bought'), value: data.totals.neverVisited, iconName: 'user', tone: 'gray', sub: never ? t('Included in the list') : t('Not in the list (tick to include)') })}
            ${ui.statCard({ label: t('Contacted'), value: data.totals.contacted, iconName: 'checkCircle', tone: 'good', sub: t('Followed up after their last visit') })}
            ${ui.statCard({ label: t('Follow-ups due'), value: data.totals.due, iconName: 'bell', tone: data.totals.due ? 'bad' : 'gray', valueTone: data.totals.due ? 'bad' : '', sub: t('To contact today or earlier') })}</div>`;
        const filters = () => html`<div class="card card-pad mt-6">
            <div class="flex flex-wrap items-center gap-2"><span class="me-2 flex items-center gap-2 text-sm text-muted">${icon('clock')}${t('Not seen for')}</span>${pills(DAY_CHOICES, custom ? '' : days, 'data-days')}
              <div class="flex items-center gap-1.5"><input class="input h-9 w-24" type="number" min="1" max="3650" placeholder="${t('Days')}" data-customdays value="${custom}"><span class="text-xs text-muted">${t('days')}</span></div>
              <label class="ms-2 flex items-center gap-2 text-sm"><input type="checkbox" data-never ${never ? 'checked' : ''}>${t('Include customers who never bought')}</label></div>
            <div class="mt-4 flex flex-wrap items-end gap-3">
              <div class="min-w-[220px] flex-1"><label class="label">${t('Search')}</label><input class="input" type="search" data-q value="${q}" placeholder="${t('Name, mobile or city')}"></div>
              <div class="w-40"><label class="label">${t('Group')}</label><select class="input" data-group><option value="">${t('All')}</option>${data.groups.map(g => html`<option value="${g}" ${g === group ? 'selected' : ''}>${t(g[0] + g.slice(1).toLowerCase())}</option>`)}</select></div>
              <div class="w-44"><label class="label">${t('City')}</label><select class="input" data-city><option value="">${t('All')}</option>${data.cities.map(c => html`<option value="${c}" ${c === city ? 'selected' : ''}>${c}</option>`)}</select></div>
              <div class="w-28"><label class="label">${t('Min. visits')}</label><input class="input" type="number" min="0" data-min value="${minVisits}"></div>
              <div class="w-56"><label class="label">${t('Sort')}</label><select class="input" data-sort>${SORTS.map(([v, l]) => html`<option value="${v}" ${v === sort ? 'selected' : ''}>${t(l)}</option>`)}</select></div>
            </div></div>`;
        function view() {
            return html`${ui.pageHeader({ title: html`<span class="inline-flex items-center gap-3">${icon('users', 'w-6 h-6 text-muted')}${t('Inactive Customers')}</span>`, subtitle: t('Customers who stopped coming — contact them and bring them back'), actions: exportButtons(!data.rows.length) })}
              ${kpis()}${filters()}
              <div class="card mt-6 overflow-x-auto thin-scroll"><table class="tbl [&_td.num]:whitespace-nowrap"><thead><tr><th>${t('Customer')}</th><th>${t('Mobile')}</th><th>${t('Last visit')}</th><th class="!text-right">${t('Visits')}</th><th class="!text-right">${t('Last purchase')}</th><th>${t('Follow-up')}</th><th></th></tr></thead>
                <tbody data-rows>${tableRows()}</tbody></table></div>`;
        }
        const redrawRows = () => { const tb = el.querySelector('[data-rows]'); if (tb) { tb.innerHTML = String(tableRows()); ui.repage(tb); } };
        async function load() {
            const n = custom ? Number(custom) : Number(days);
            data = await api.get('/api/reports/inactive-customers', { days: n, never: never ? 1 : 0 });
            ui.mount(el, view());
        }
        const byId = id => data.rows.find(c => c.id === id);
        const refresh = () => load().catch(ui.fail);

        ui.on(el, 'click', '[data-days]', (e, b) => { days = b.dataset.days; custom = ''; refresh(); });
        ui.on(el, 'change', '[data-customdays]', (e, i) => { const v = Math.round(Number(i.value)); if (v >= 1) { custom = String(Math.min(v, 3650)); refresh(); } });
        ui.on(el, 'change', '[data-never]', (e, i) => { never = i.checked; refresh(); });
        ui.on(el, 'change', '[data-group]', (e, s) => { group = s.value; redrawRows(); });
        ui.on(el, 'change', '[data-city]', (e, s) => { city = s.value; redrawRows(); });
        ui.on(el, 'input', '[data-min]', (e, i) => { minVisits = i.value; redrawRows(); });
        ui.on(el, 'change', '[data-sort]', (e, s) => { sort = s.value; redrawRows(); });
        ui.on(el, 'input', '[data-q]', (e, i) => { q = i.value; redrawRows(); });
        ui.on(el, 'click', '[data-wa]', (e, b) => missYou(byId(b.dataset.wa), refresh));
        ui.on(el, 'click', '[data-call]', (e, a) => { const c = byId(a.dataset.call); setTimeout(() => followUpDrawer(c, { kind: 'CALL', onSaved: refresh }), 300); });
        ui.on(el, 'click', '[data-fu]', (e, b) => followUpDrawer(byId(b.dataset.fu), { onSaved: refresh }));
        const header = ['Customer', 'Mobile', 'Group', 'City', 'Last visit', 'Days since', 'Visits', 'Last purchase', 'Lifetime spent', 'Follow-up', 'Next follow-up'];
        const line = c => [c.name, c.phone || '', c.group || '', c.city || '', c.lastVisit ? fmt.date(c.lastVisit) : 'Never', c.daysSince ?? '', c.visits, c.lastAmount, c.spent,
            c.due ? 'Due' : c.contacted ? 'Contacted' : 'Not contacted', c.nextDate ? fmt.date(c.nextDate) : ''];
        ui.on(el, 'click', '[data-csv]', () => ui.csv(`inactive-customers-${custom || days}-days.csv`, header, rowsNow().map(line).map(r => r.map((v, i) => (i === 7 || i === 8 ? R(v) : v)))));
        ui.on(el, 'click', '[data-print]', () => printTable(t('Inactive Customers'), `${t('No bill for')} ${custom || days}+ ${t('days')} · ${fmt.date(data.asOf)}`,
            [[t('Inactive customers'), data.totals.customers], [t('Contacted'), data.totals.contacted], [t('Follow-ups due'), data.totals.due]],
            header.slice(0, 10), rowsNow().map(line).map(r => r.slice(0, 10).map((v, i) => (i === 7 || i === 8 ? M(v) : v)))));
        ui.mount(el, ui.loading());
        await load();
    },
});

// ═════════════════════════ Best Selling Products ═════════════════════════
const BS_PRESETS = [['today', 'Daily'], ['week', 'Weekly'], ['month', 'Monthly'], ['year', 'Yearly'], ['custom', 'Custom']];
const BS_HINT = { today: 'Today', week: 'This week', month: 'This month', year: 'This year' };
const medal = n => (n === 1 ? '🥇' : n === 2 ? '🥈' : n === 3 ? '🥉' : n);

HP.page('/reports/best-sellers', {
    title: 'Best Selling Products', perm: 'reports.view',
    async render(el) {
        let range = { preset: 'month' }, sort = 'qty', limit = '50', data = null, category = '', q = '';
        const rowsNow = () => (data ? data.rows.filter(r => (!category || r.category === category) && (!q || `${r.name} ${r.sku} ${r.flavor}`.toLowerCase().includes(q))) : []);
        const thumb = r => (r.image ? html`<img src="${r.image}" alt="" loading="lazy" class="h-10 w-10 rounded-lg border border-line object-cover">` : html`<div class="flex h-10 w-10 items-center justify-center rounded-lg bg-surface-2 text-faint">${icon('package', 'w-5 h-5')}</div>`);
        const tableRows = () => {
            const list = rowsNow(), cost = data.seesCost;
            if (!list.length) return html`<tr><td colspan="${cost ? 9 : 8}" class="py-12 text-center text-sm text-muted">${t('No products sold in this period.')}</td></tr>`;
            return html`${list.map(r => html`<tr>
                <td class="text-center text-base font-semibold ${r.rank > 3 ? 'text-muted !text-sm' : ''}">${medal(r.rank)}</td>
                <td>${thumb(r)}</td>
                <td><div class="font-medium">${r.name}</div><div class="flex flex-wrap items-center gap-1 text-[11px] text-muted">${r.flavor ? html`<span class="rounded-full bg-accent-soft px-1.5 text-accent">${r.flavor}</span>` : r.variant ? html`<span class="rounded-full bg-surface-2 px-1.5">${r.variant}</span>` : ''}${r.sku ? html`<span>${r.sku}</span>` : ''}</div></td>
                <td class="text-muted">${r.category}</td>
                <td class="num font-semibold">${fmt.qty(r.qty)} ${r.unit ? html`<span class="text-xs font-normal text-muted">${r.unit}</span>` : ''}${r.returnedQty ? html`<div class="text-[11px] font-normal text-muted">${fmt.qty(r.returnedQty)} ${t('returned')}</div>` : ''}</td>
                <td class="num">${M(r.revenue)}<div class="text-[11px] text-muted">${fmt.pct(r.share)}</div></td>
                <td class="num">${r.stock === null ? '—' : html`<span class="${r.stock <= 0 ? 'font-semibold text-bad' : ''}">${fmt.qty(r.stock)}</span>`}</td>
                ${cost ? html`<td class="num font-semibold ${r.profit < 0 ? 'text-bad' : 'text-good'}">${M(r.profit)}<div class="text-[11px] font-normal text-muted">${fmt.pct(r.margin)}</div></td>` : ''}</tr>`)}`;
        };
        function view() {
            const T = data.totals, top = rowsNow().slice(0, 10), r = data.range;
            return html`${ui.pageHeader({ title: html`<span class="inline-flex items-center gap-3">${icon('award', 'w-6 h-6 text-muted')}${t('Best Selling Products')}</span>`, subtitle: t('Which products sell the most, and which are in demand'), actions: exportButtons(!data.rows.length) })}
              <div class="card card-pad"><div class="flex flex-wrap items-center gap-2"><span class="me-2 flex items-center gap-2 text-sm text-muted">${icon('calendar')}${t('Period')}</span>${pills(BS_PRESETS, range.preset)}
                ${range.preset === 'custom' ? html`<div class="flex items-end gap-2"><input type="date" class="input h-9 w-40" data-from value="${r.fromDay}"><input type="date" class="input h-9 w-40" data-to value="${r.toDay}"></div>` : html`<span class="text-xs text-muted">${t(BS_HINT[range.preset] || '')}: ${fmt.date(r.fromDay + 'T12:00:00')}${r.fromDay !== r.toDay ? ` – ${fmt.date(r.toDay + 'T12:00:00')}` : ''}</span>`}</div>
                <div class="mt-4 flex flex-wrap items-end gap-3">
                  <div><label class="label">${t('Rank by')}</label>${ui.seg('sort', [['qty', t('Quantity sold')], ['amount', t('Sales amount')]], sort)}</div>
                  <div><label class="label">${t('Show')}</label><select class="input w-32" data-limit>${[['10', 'Top 10'], ['25', 'Top 25'], ['50', 'Top 50'], ['100', 'Top 100'], ['all', 'All']].map(([v, l]) => html`<option value="${v}" ${v === limit ? 'selected' : ''}>${t(l)}</option>`)}</select></div>
                  <div><label class="label">${t('Category')}</label><select class="input w-48" data-cat><option value="">${t('All categories')}</option>${[...new Set(data.rows.map(x => x.category))].sort().map(c => html`<option value="${c}" ${c === category ? 'selected' : ''}>${c}</option>`)}</select></div>
                  <div class="min-w-[200px] flex-1"><label class="label">${t('Search')}</label><input class="input" type="search" data-q value="${q}" placeholder="${t('Product, SKU or flavour')}"></div></div></div>
              <div class="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                ${ui.statCard({ label: t('Products sold'), value: T.products, iconName: 'package', tone: 'accent' })}
                ${ui.statCard({ label: t('Units sold'), value: fmt.qty(T.units), iconName: 'layers', tone: 'accent', sub: t('After returns') })}
                ${ui.statCard({ label: t('Sales amount'), value: M(T.revenue), iconName: 'trending', tone: 'good', sub: t('After discounts and returns, without tax') })}
                ${data.seesCost ? ui.statCard({ label: t('Profit'), value: M(T.profit), iconName: 'coins', tone: T.profit < 0 ? 'bad' : 'good', valueTone: T.profit < 0 ? 'bad' : 'good' }) : ui.statCard({ label: t('Top seller'), value: data.rows[0] ? data.rows[0].name : '—', iconName: 'award', tone: 'warn' })}</div>
              <div class="card card-pad mt-6"><div class="font-semibold">${t('Top 10')} — ${sort === 'qty' ? t('Quantity sold') : t('Sales amount')}</div>
                ${top.length ? html`<div class="relative mt-4" style="height:${Math.max(160, 40 + top.length * 34)}px"><canvas data-chart="top"></canvas></div>` : html`<div class="py-10 text-center text-sm text-muted">${t('No products sold in this period.')}</div>`}</div>
              <div class="card mt-6 overflow-x-auto thin-scroll"><table class="tbl [&_td.num]:whitespace-nowrap"><thead><tr><th class="w-14 !text-center">${t('Rank')}</th><th class="w-14"></th><th>${t('Product')}</th><th>${t('Category')}</th><th class="!text-right">${t('Qty sold')}</th><th class="!text-right">${t('Sales amount')}</th><th class="!text-right">${t('Stock now')}</th>${data.seesCost ? html`<th class="!text-right">${t('Profit')}</th>` : ''}</tr></thead>
                <tbody data-rows>${tableRows()}</tbody></table></div>`;
        }
        function draw() {
            const top = rowsNow().slice(0, 10);
            hbar(el.querySelector('[data-chart=top]'), top.map(x => x.name), [sort === 'qty' ? { label: t('Quantity sold'), data: top.map(x => x.qty), color: '#6366f1' } : { label: t('Sales amount'), data: top.map(x => x.revenue), color: '#10b981' }], { money: sort !== 'qty' });
        }
        const redraw = () => { killCharts(); ui.mount(el, view()); draw(); };
        async function load() {
            const p = { sort, limit, preset: range.preset === 'custom' ? 'custom' : range.preset, from: range.from, to: range.to };
            data = await api.get('/api/reports/best-sellers', p);
            redraw();
        }
        ui.on(el, 'click', '[data-preset]', (e, b) => {
            if (b.dataset.preset === 'custom') { range = { preset: 'custom', from: data.range.fromDay, to: data.range.toDay }; redraw(); return; }
            range = { preset: b.dataset.preset }; load().catch(ui.fail);
        });
        ui.on(el, 'change', '[data-from],[data-to]', () => { const f = el.querySelector('[data-from]').value, to = el.querySelector('[data-to]').value; if (f && to) { range = { preset: 'custom', from: f, to }; load().catch(ui.fail); } });
        ui.on(el, 'click', '[data-seg="sort"] [data-v]', (e, b) => { sort = b.dataset.v; load().catch(ui.fail); });
        ui.on(el, 'change', '[data-limit]', (e, s) => { limit = s.value; load().catch(ui.fail); });
        ui.on(el, 'change', '[data-cat]', (e, s) => { category = s.value; redraw(); });
        ui.on(el, 'input', '[data-q]', (e, i) => { q = i.value.trim().toLowerCase(); const tb = el.querySelector('[data-rows]'); tb.innerHTML = String(tableRows()); ui.repage(tb); });
        const header = () => ['Rank', 'Product', 'Flavour / variant', 'SKU', 'Category', 'Qty sold', 'Returned', 'Sales amount', 'Share %', 'Stock now', ...(data.seesCost ? ['Profit', 'Margin %'] : [])];
        const line = (r, money) => [r.rank, r.name, r.flavor || r.variant, r.sku, r.category, r.qty, r.returnedQty, money(r.revenue), r.share, r.stock ?? '', ...(data.seesCost ? [money(r.profit), r.margin] : [])];
        ui.on(el, 'click', '[data-csv]', () => ui.csv(`best-selling-products-${data.range.fromDay}-to-${data.range.toDay}.csv`, header(), rowsNow().map(r => line(r, R))));
        ui.on(el, 'click', '[data-print]', () => printTable(t('Best Selling Products'), `${data.range.fromDay} — ${data.range.toDay} · ${sort === 'qty' ? t('Quantity sold') : t('Sales amount')}`,
            [[t('Products sold'), data.totals.products], [t('Units sold'), fmt.qty(data.totals.units)], [t('Sales amount'), M(data.totals.revenue)], ...(data.seesCost ? [[t('Profit'), M(data.totals.profit)]] : [])],
            header(), rowsNow().map(r => line(r, M))));
        ui.mount(el, ui.loading());
        await load();
        return killCharts;
    },
});

// ═════════════════════════ User-wise Sales ═════════════════════════
const US_PRESETS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This Week'], ['month', 'This Month'], ['custom', 'Custom']];
const METHOD = { CASH: 'Cash', CARD: 'Card', BANK: 'Online' };
const roleLabel = r => (r === 'OWNER' ? t('Admin') : r === 'MANAGER' ? t('Manager') : r === 'CASHIER' ? t('Cashier') : '');

async function openBill(id) {
    try { HP.receipt.preview(await api.get('/api/pos/sales/' + id)); } catch (e) { ui.fail(e); }
}
// one bill before and after an edit, side by side
function revisionBox(x) {
    const side = (title, s) => html`<div class="min-w-0 flex-1 rounded-xl border border-line"><div class="border-b border-line bg-surface-2 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted">${title}</div>
        ${s ? html`<table class="w-full text-sm"><tbody>${s.items.map(i => html`<tr class="border-b border-line-soft"><td class="px-3 py-1.5">${i.name}<div class="text-[11px] text-muted">${fmt.qty(i.qty)}${i.unit ? ' ' + i.unit : ''} × ${M(i.price)}${i.discount ? ` − ${M(i.discount)}` : ''}</div></td><td class="px-3 py-1.5 text-end tabular-nums">${M(i.total)}</td></tr>`)}</tbody></table>
          <div class="space-y-0.5 px-3 py-2 text-xs">${s.discount ? html`<div class="flex justify-between"><span class="text-muted">${t('Discount')}</span><span>−${M(s.discount)}</span></div>` : ''}${s.roundOff ? html`<div class="flex justify-between"><span class="text-muted">${t('Round off')}</span><span>${M(s.roundOff)}</span></div>` : ''}
            <div class="flex justify-between font-semibold"><span>${t('Total')}</span><span>${M(s.total)}</span></div>${s.payments.length ? html`<div class="text-muted">${s.payments.map(p => `${t(METHOD[p.method] || p.method)} ${M(p.amount)}`).join(' · ')}${s.due ? ` · ${t('Udhar')} ${M(s.due)}` : ''}</div>` : ''}</div>`
        : html`<div class="px-3 py-4 text-xs text-muted">${t('Not recorded')}</div>`}</div>`;
    return html`<div class="rounded-2xl border border-line p-3"><div class="mb-2 flex flex-wrap items-center gap-2 text-sm"><b>${t('Edit')} ${x.revision}</b><span class="text-muted">${fmt.dateTime(x.date)}</span>
        <span>· ${t('by')} ${x.userName || '—'}</span>${x.approvedBy ? ui.badge(`${t('Approved by')} ${x.approvedBy}`, 'warn', false) : ''}</div>
        ${x.reason ? html`<div class="mb-2 text-sm"><span class="text-muted">${t('Reason')}:</span> ${x.reason}</div>` : ''}
        <div class="flex flex-col gap-3 md:flex-row">${side(t('Before'), x.before)}${side(t('After'), x.after)}</div></div>`;
}

HP.page('/reports/user-sales', {
    title: 'User-wise Sales', perm: ['sales.create', 'sales.view', 'reports.view'],
    async render(el, params, query) {
        let range = { preset: 'today' }, deviceId = '', q = '', userId = query.user || '', tab = 'bills', data = null, detail = null, found = null;
        const all = () => has('sales.view');
        if (!all()) userId = HP.session.id;
        const params2 = () => ({ preset: range.preset, from: range.from, to: range.to, deviceId: deviceId || undefined });

        const filterBar = (r, opts) => html`<div class="card card-pad"><div class="flex flex-wrap items-center gap-2"><span class="me-2 flex items-center gap-2 text-sm text-muted">${icon('calendar')}${t('Period')}</span>${pills(US_PRESETS, range.preset)}
            ${range.preset === 'custom' ? html`<div class="flex items-end gap-2"><input type="date" class="input h-9 w-40" data-from value="${r.fromDay}"><input type="date" class="input h-9 w-40" data-to value="${r.toDay}"></div>` : html`<span class="text-xs text-muted">${fmt.date(r.fromDay + 'T12:00:00')}${r.fromDay !== r.toDay ? ` – ${fmt.date(r.toDay + 'T12:00:00')}` : ''}</span>`}</div>
          <div class="mt-4 grid gap-3 sm:grid-cols-3">
            ${all() ? html`<div><label class="label">${t('User')}</label><select class="input" data-user><option value="">${t('All users')}</option>${opts.users.map(u => html`<option value="${u.id}" ${u.id === userId ? 'selected' : ''}>${u.name}${u.removed ? ` (${t('removed')})` : ''}</option>`)}</select></div>` : ''}
            <div><label class="label">${t('PC / terminal')}</label><select class="input" data-device><option value="">${t('All')}</option>${opts.terminals.map(d => html`<option value="${d.id}" ${d.id === deviceId ? 'selected' : ''}>${d.label}</option>`)}</select></div>
            <div><label class="label">${t('Invoice number')}</label><input class="input" type="search" data-q value="${q}" placeholder="${t('e.g. INV-0005')}"></div></div></div>`;

        // ── all users ──
        function summaryView() {
            const d = data, T = d.totals;
            const users = d.users.filter(u => u.bills || u.cancelledCount || u.refundsCount || u.edits);
            return html`${ui.pageHeader({ title: html`<span class="inline-flex items-center gap-3">${icon('users', 'w-6 h-6 text-muted')}${t('User-wise Sales')}</span>`, subtitle: t('Every cashier\'s sales, discounts, cancelled bills and refunds, side by side'), actions: exportButtons(!users.length) })}
              ${filterBar(d.range, { users: d.userOptions, terminals: d.terminalOptions })}
              ${found ? foundView() : ''}
              <div class="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                ${ui.statCard({ label: t('Users who sold'), value: users.filter(u => u.bills).length, iconName: 'users', tone: 'accent' })}
                ${ui.statCard({ label: t('Bills'), value: T.bills, iconName: 'file', tone: 'accent', sub: `${t('Gross')} ${M(T.gross)} · ${t('Discount')} ${M(T.discount)}` })}
                ${ui.statCard({ label: t('Total sales'), value: M(T.sales), iconName: 'trending', tone: 'good', sub: `${t('Net after refunds')} ${M(T.net)}` })}
                ${ui.statCard({ label: t('Cancelled bills'), value: T.cancelledCount, iconName: 'x', tone: T.cancelledCount ? 'bad' : 'gray', sub: `${M(T.cancelledAmount)} · ${t('Refunds')} ${M(T.refunds)}` })}</div>
              <div class="mt-6 grid gap-6 lg:grid-cols-3">
                <div class="card card-pad lg:col-span-2"><div class="font-semibold">${t('Comparison')}</div><div class="mt-0.5 text-xs text-muted">${t('Sales, discount given and cancelled bills per user')}</div>
                  ${users.length ? html`<div class="relative mt-4" style="height:${Math.max(180, 60 + users.length * 54)}px"><canvas data-chart="cmp"></canvas></div>` : html`<div class="py-12 text-center text-sm text-muted">${t('No sales in this period.')}</div>`}</div>
                <div class="card card-pad"><div class="font-semibold">${t('PC / terminal')}</div><div class="mt-0.5 text-xs text-muted">${t('Where the bills were made')}</div>
                  <div class="mt-3 divide-y divide-line-soft">${d.terminals.length ? d.terminals.map(x => html`<div class="flex items-center justify-between gap-3 py-2.5 text-sm"><span class="flex min-w-0 items-center gap-2">${icon(x.id === 'WEB' ? 'globe' : 'monitor', 'w-4 h-4 text-muted')}<span class="truncate">${x.label}</span></span><span class="text-end"><span class="font-semibold">${M(x.sales)}</span><span class="block text-[11px] text-muted">${x.bills} ${t('bills')}</span></span></div>`) : html`<div class="py-6 text-center text-sm text-muted">—</div>`}</div></div>
              </div>
              <div class="card mt-6 overflow-x-auto thin-scroll"><table class="tbl [&_td.num]:whitespace-nowrap"><thead><tr><th>${t('User')}</th><th class="!text-right">${t('Bills')}</th><th class="!text-right">${t('Gross')}</th><th class="!text-right">${t('Discount')}</th><th class="!text-right">${t('Cash')}</th><th class="!text-right">${t('Card')}</th><th class="!text-right">${t('Online')}</th><th class="!text-right">${t('Udhar')}</th><th class="!text-right">${t('Cancelled')}</th><th class="!text-right">${t('Edited')}</th><th class="!text-right">${t('Refunds')}</th><th class="!text-right">${t('Net sales')}</th></tr></thead>
                <tbody>${users.length ? users.map(u => html`<tr class="cursor-pointer hover:bg-surface-2" data-open="${u.id || 'NONE'}">
                    <td><div class="font-medium text-accent">${u.name}</div><div class="text-[11px] text-muted">${roleLabel(u.role)}${u.removed ? ` · ${t('removed')}` : ''}</div></td>
                    <td class="num">${u.bills}</td><td class="num">${M(u.gross)}</td><td class="num ${u.discount ? 'text-warn' : ''}">${M(u.discount)}</td><td class="num">${M(u.cash)}</td><td class="num">${M(u.card)}</td><td class="num">${M(u.bank)}</td><td class="num">${M(u.credit)}</td>
                    <td class="num ${u.cancelledCount ? 'text-bad' : ''}">${u.cancelledCount}${u.cancelledCount ? html`<div class="text-[11px]">${M(u.cancelledAmount)}</div>` : ''}</td>
                    <td class="num">${u.editedBills || '—'}</td><td class="num ${u.refunds ? 'text-bad' : ''}">${u.refundsCount ? html`${M(u.refunds)}<div class="text-[11px] text-muted">${u.refundsCount}</div>` : '—'}</td>
                    <td class="num font-semibold">${M(u.net)}</td></tr>`) : html`<tr><td colspan="12" class="py-12 text-center text-sm text-muted">${t('No sales in this period.')}</td></tr>`}</tbody>
                ${users.length > 1 ? html`<tfoot><tr class="font-semibold"><td>${t('Total')}</td><td class="num">${T.bills}</td><td class="num">${M(T.gross)}</td><td class="num">${M(T.discount)}</td><td class="num">${M(T.cash)}</td><td class="num">${M(T.card)}</td><td class="num">${M(T.bank)}</td><td class="num">${M(T.credit)}</td><td class="num">${T.cancelledCount}</td><td class="num">${T.editedBills}</td><td class="num">${M(T.refunds)}</td><td class="num">${M(T.net)}</td></tr></tfoot>` : ''}</table></div>
              <p class="mt-3 text-xs text-muted">${t('Udhar = what was left unpaid on the bills. Refunds = returns given by that user. Cancelled bills are not in any total.')}</p>`;
        }
        // invoice search across every user (from the summary)
        function foundView() {
            return html`<div class="card mt-6 overflow-x-auto thin-scroll"><div class="px-5 pt-4 font-semibold">${t('Invoices found')} (${found.length})</div><table class="tbl [&_td.num]:whitespace-nowrap"><thead><tr><th>${t('Invoice')}</th><th>${t('Date')}</th><th>${t('User')}</th><th>${t('Customer')}</th><th class="!text-right">${t('Total')}</th><th>${t('Status')}</th></tr></thead>
              <tbody>${found.length ? found.map(b => html`<tr class="cursor-pointer hover:bg-surface-2" ${b.status === 'CANCELLED' ? '' : HP.raw(`data-bill="${b.id}"`)}><td class="font-medium">${b.number}</td><td>${fmt.dateTime(b.date)}</td><td>${b.user || '—'}</td><td>${b.customerName}</td><td class="num">${M(b.total)}</td><td>${statusBadges(b)}</td></tr>`) : html`<tr><td colspan="6" class="py-8 text-center text-sm text-muted">${t('No invoice matches.')}</td></tr>`}</tbody></table></div>`;
        }
        const statusBadges = b => html`${b.status === 'CANCELLED' ? ui.badge(t('Cancelled'), 'bad') : b.due ? ui.badge(t('Udhar'), 'warn') : ui.badge(t('Paid'), 'good')}${b.revision ? html` ${ui.badge(`${t('Edited')} ×${b.revision}`, 'accent', false)}` : ''}`;

        // ── one user ──
        const TABS = () => [['bills', `${t('Bills')} (${detail.bills.length})`], ['daily', t('Date-wise')], ['products', t('Product-wise')], ['cancelled', `${t('Cancelled')} (${detail.cancelled.length})`], ['edited', `${t('Edited')} (${detail.edited.length})`], ['refunds', `${t('Refunds')} (${detail.refunds.length})`]];
        function tabTable() {
            const d = detail, cost = d.seesCost;
            if (tab === 'bills') return { header: ['Invoice', 'Date', 'Customer', 'Items', 'Discount', 'Total', 'Paid', 'Udhar', 'Payment', 'PC / terminal'], money: [4, 5, 6, 7],
                rows: d.bills.map(b => [b.number, fmt.dateTime(b.date), b.customerName, b.items, b.discount, b.total, b.paid, b.due, b.methods.map(m => t(METHOD[m] || m)).join(', ') || (b.due ? t('Udhar') : '—'), b.terminal]),
                body: d.bills.length ? html`${d.bills.map(b => html`<tr class="cursor-pointer hover:bg-surface-2" data-bill="${b.id}"><td class="font-medium">${b.number}${b.revision ? html` ${ui.badge(`${t('Edited')} ×${b.revision}`, 'accent', false)}` : ''}</td><td class="whitespace-nowrap">${fmt.dateTime(b.date)}</td><td>${b.customerName}</td><td class="num">${b.items}</td>
                    <td class="num ${b.discount ? 'text-warn' : ''}">${b.discount ? M(b.discount) : '—'}</td><td class="num font-semibold">${M(b.total)}</td><td class="num">${M(b.paid)}</td><td class="num ${b.due ? 'text-warn' : ''}">${b.due ? M(b.due) : '—'}</td>
                    <td>${b.methods.map(m => t(METHOD[m] || m)).join(', ') || (b.due ? t('Udhar') : '—')}</td><td class="text-xs text-muted">${b.terminal}</td></tr>`)}` : null };
            if (tab === 'daily') return { header: ['Date', 'Bills', 'Sales', 'Discount', 'Udhar'], money: [2, 3, 4], rows: d.daily.map(x => [x.day, x.bills, x.sales, x.discount, x.credit]),
                body: d.daily.length ? html`${d.daily.map(x => html`<tr><td>${fmt.date(x.day + 'T12:00:00')}</td><td class="num">${x.bills}</td><td class="num font-semibold">${M(x.sales)}</td><td class="num">${x.discount ? M(x.discount) : '—'}</td><td class="num">${x.credit ? M(x.credit) : '—'}</td></tr>`)}` : null };
            if (tab === 'products') return { header: ['Product', 'Qty', 'Sales', ...(cost ? ['Profit', 'Margin %'] : [])], money: cost ? [2, 3] : [2], rows: d.products.map(p => [p.name, p.qty, p.revenue, ...(cost ? [p.profit, p.margin] : [])]),
                body: d.products.length ? html`${d.products.map(p => html`<tr><td class="font-medium">${p.name}</td><td class="num">${fmt.qty(p.qty)}</td><td class="num">${M(p.revenue)}</td>${cost ? html`<td class="num font-semibold ${p.profit < 0 ? 'text-bad' : 'text-good'}">${M(p.profit)}</td><td class="num">${fmt.pct(p.margin)}</td>` : ''}</tr>`)}` : null };
            if (tab === 'cancelled') return { header: ['Invoice', 'Bill date', 'Customer', 'Amount', 'Cancelled on', 'Cancelled by', 'Approved by', 'Reason'], money: [3],
                rows: d.cancelled.map(b => [b.number, fmt.dateTime(b.date), b.customerName, b.total, fmt.dateTime(b.cancelledAt), b.cancelledBy || '—', b.approvedBy || '—', b.cancelReason || '—']),
                body: d.cancelled.length ? html`${d.cancelled.map(b => html`<tr><td class="font-medium">${b.number}</td><td class="whitespace-nowrap">${fmt.dateTime(b.date)}</td><td>${b.customerName}</td><td class="num text-bad">${M(b.total)}</td><td class="whitespace-nowrap">${fmt.dateTime(b.cancelledAt)}</td><td>${b.cancelledBy || '—'}</td><td>${b.approvedBy ? ui.badge(b.approvedBy, 'warn', false) : '—'}</td><td class="max-w-[260px]">${b.cancelReason || '—'}</td></tr>`)}` : null };
            if (tab === 'edited') return { header: ['Invoice', 'Date', 'Customer', 'Total now', 'Edits', 'Last edit by', 'Approved by', 'Reason'], money: [3],
                rows: d.edited.map(b => { const x = b.revisions[b.revisions.length - 1] || {}; return [b.number, fmt.dateTime(b.date), b.customerName, b.total, b.revision, x.userName || '', x.approvedBy || '', x.reason || '']; }),
                cards: d.edited.length ? html`<div class="space-y-4">${d.edited.map(b => html`<div class="card card-pad"><div class="mb-3 flex flex-wrap items-center justify-between gap-2"><div><span class="font-semibold">${b.number}</span> <span class="text-sm text-muted">· ${fmt.dateTime(b.date)} · ${b.customerName}</span></div>
                    <div class="flex items-center gap-2"><span class="text-sm">${t('Total now')} <b>${M(b.total)}</b></span><button class="btn btn-outline btn-sm" data-bill="${b.id}">${icon('eye', 'w-3.5 h-3.5')}${t('View bill')}</button></div></div>
                    <div class="space-y-3">${b.revisions.length ? b.revisions.map(revisionBox) : html`<div class="text-sm text-muted">${t('The earlier version was not recorded.')}</div>`}</div></div>`)}</div>` : null };
            return { header: ['Return', 'Date', 'Bill', 'Customer', 'Amount', 'Refund', 'Reason'], money: [4], rows: d.refunds.map(x => [x.number, fmt.dateTime(x.date), x.saleNumber, x.customerName, x.total, x.refundMethod === 'CREDIT' ? 'Khata' : 'Cash', x.reason]),
                body: d.refunds.length ? html`${d.refunds.map(x => html`<tr><td class="font-medium">${x.number}</td><td class="whitespace-nowrap">${fmt.dateTime(x.date)}</td><td>${x.saleNumber}</td><td>${x.customerName}</td><td class="num text-bad">${M(x.total)}</td><td>${x.refundMethod === 'CREDIT' ? t('Khata') : t('Cash')}</td><td>${x.reason || '—'}</td></tr>`)}` : null };
        }
        function detailView() {
            const d = detail, T = d.totals, tb = tabTable();
            const mini = (l, v, cls = '') => html`<div class="rounded-xl border border-line p-3"><div class="text-xs text-muted">${l}</div><div class="mt-1 text-lg font-bold tabular-nums ${cls}">${v}</div></div>`;
            return html`${ui.pageHeader({ title: html`<span class="inline-flex items-center gap-3">${all() ? html`<button type="button" class="btn btn-ghost btn-sm" data-back title="${t('All users')}">${icon('chevronLeft')}</button>` : ''}${icon('user', 'w-6 h-6 text-muted')}${all() ? d.user.name : t('My sales')}</span>`,
                    subtitle: html`${roleLabel(d.user.role)}${d.more ? html` · <span class="text-warn">${t('Showing the latest 5,000 bills: choose a shorter period')}</span>` : ''}`, actions: exportButtons(false) })}
              ${filterBar(d.range, { users: data ? data.userOptions : [], terminals: data ? data.terminalOptions : [] })}
              <div class="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                ${ui.statCard({ label: t('Total sales'), value: M(T.sales), iconName: 'trending', tone: 'good', sub: `${T.bills} ${t('bills')} · ${t('Net after refunds')} ${M(T.net)}` })}
                ${ui.statCard({ label: t('Discount given'), value: M(T.discount), iconName: 'percent', tone: T.discount ? 'warn' : 'gray', sub: `${t('Gross')} ${M(T.gross)}` })}
                ${ui.statCard({ label: t('Cancelled bills'), value: T.cancelledCount, iconName: 'x', tone: T.cancelledCount ? 'bad' : 'gray', sub: M(T.cancelledAmount) })}
                ${d.seesCost ? ui.statCard({ label: t('Profit'), value: M(T.profit), iconName: 'coins', tone: T.profit < 0 ? 'bad' : 'good', valueTone: T.profit < 0 ? 'bad' : 'good', sub: `${t('Margin')} ${fmt.pct(T.margin)}` }) : ui.statCard({ label: t('Refunds'), value: M(T.refunds), iconName: 'rotate', tone: T.refunds ? 'bad' : 'gray', sub: `${T.refundsCount} ${t('returns')}` })}</div>
              <div class="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">${mini(t('Cash'), M(T.cash))}${mini(t('Card'), M(T.card))}${mini(t('Online'), M(T.bank))}${mini(t('Udhar'), M(T.credit), T.credit ? 'text-warn' : '')}${mini(t('Edited bills'), T.editedBills)}${mini(t('Refunds'), M(T.refunds), T.refunds ? 'text-bad' : '')}</div>
              <div class="mt-6 overflow-x-auto thin-scroll">${ui.tabs('utab', TABS(), tab)}</div>
              <div class="mt-4">${tb.cards !== undefined ? (tb.cards || html`<div class="card py-12 text-center text-sm text-muted">${t('No edited bills in this period.')}</div>`)
                : html`<div class="card overflow-x-auto thin-scroll"><table class="tbl [&_td.num]:whitespace-nowrap"><thead><tr>${tb.header.map((h, i) => html`<th class="${tb.money.includes(i) || h === 'Items' || h === 'Bills' || h === 'Qty' || h === 'Margin %' ? '!text-right' : ''}">${t(h)}</th>`)}</tr></thead>
                  <tbody>${tb.body || html`<tr><td colspan="${tb.header.length}" class="py-12 text-center text-sm text-muted">${t('Nothing in this period.')}</td></tr>`}</tbody></table></div>`}</div>`;
        }
        function drawSummaryChart() {
            const users = data.users.filter(u => u.bills || u.cancelledCount);
            hbar(el.querySelector('[data-chart=cmp]'), users.map(u => u.name), [
                { label: t('Sales'), data: users.map(u => u.sales), color: '#6366f1' },
                { label: t('Discount'), data: users.map(u => u.discount), color: '#f59e0b' },
                { label: t('Cancelled'), data: users.map(u => u.cancelledAmount), color: '#ef4444' },
            ]);
        }
        const url = () => history.replaceState(history.state, '', `/reports/user-sales${userId && all() ? `?user=${encodeURIComponent(userId)}` : ''}`);
        async function load() {
            killCharts(); url();
            if (userId) {
                const [d, s] = await Promise.all([api.get('/api/reports/user-sales/' + encodeURIComponent(userId), { ...params2(), q: q || undefined }), data && data.range && data._key === JSON.stringify(params2()) ? data : api.get('/api/reports/user-sales', params2())]);
                detail = d; data = { ...s, _key: JSON.stringify(params2()) };
                ui.mount(el, detailView());
            } else {
                data = { ...(await api.get('/api/reports/user-sales', params2())), _key: JSON.stringify(params2()) };
                found = null;
                if (q) { const d = await api.get('/api/reports/user-sales/ALL', { ...params2(), q }); found = [...d.bills, ...d.cancelled]; }
                ui.mount(el, summaryView());
                drawSummaryChart();
            }
        }
        const go = () => load().catch(ui.fail);
        ui.on(el, 'click', '[data-preset]', (e, b) => {
            if (b.dataset.preset === 'custom') { const r = (detail && userId ? detail : data).range; range = { preset: 'custom', from: r.fromDay, to: r.toDay }; go(); return; }
            range = { preset: b.dataset.preset }; go();
        });
        ui.on(el, 'change', '[data-from],[data-to]', () => { const f = el.querySelector('[data-from]').value, to = el.querySelector('[data-to]').value; if (f && to) { range = { preset: 'custom', from: f, to }; go(); } });
        ui.on(el, 'change', '[data-user]', (e, s) => { userId = s.value; tab = 'bills'; go(); });
        ui.on(el, 'change', '[data-device]', (e, s) => { deviceId = s.value; go(); });
        let timer;
        ui.on(el, 'input', '[data-q]', (e, i) => { clearTimeout(timer); timer = setTimeout(() => { q = i.value.trim(); go().then(() => { const n = el.querySelector('[data-q]'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }); }, 400); });
        ui.on(el, 'click', '[data-open]', (e, tr) => { userId = tr.dataset.open; tab = 'bills'; q = ''; go(); });
        ui.on(el, 'click', '[data-back]', () => { userId = ''; q = ''; detail = null; go(); });
        ui.on(el, 'click', '[data-tabs="utab"] [data-v]', (e, b) => { tab = b.dataset.v; ui.mount(el, detailView()); });
        ui.on(el, 'click', '[data-bill]', (e, tr) => openBill(tr.dataset.bill));
        ui.on(el, 'click', '[data-csv]', () => {
            if (userId && detail) { const tb = tabTable(); return ui.csv(`user-sales-${detail.user.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${tab}-${detail.range.fromDay}-to-${detail.range.toDay}.csv`, tb.header, tb.rows.map(r => r.map((v, i) => (tb.money.includes(i) ? R(v) : v)))); }
            const users = data.users.filter(u => u.bills || u.cancelledCount || u.refundsCount || u.edits);
            ui.csv(`user-wise-sales-${data.range.fromDay}-to-${data.range.toDay}.csv`, ['User', 'Role', 'Bills', 'Gross', 'Discount', 'Sales', 'Cash', 'Card', 'Online', 'Udhar', 'Cancelled bills', 'Cancelled amount', 'Edited bills', 'Refunds', 'Net sales'],
                users.map(u => [u.name, roleLabel(u.role), u.bills, R(u.gross), R(u.discount), R(u.sales), R(u.cash), R(u.card), R(u.bank), R(u.credit), u.cancelledCount, R(u.cancelledAmount), u.editedBills, R(u.refunds), R(u.net)]));
        });
        ui.on(el, 'click', '[data-print]', () => {
            if (userId && detail) {
                const tb = tabTable(), T = detail.totals;
                return printTable(`${t('User-wise Sales')} — ${detail.user.name}`, `${detail.range.fromDay} — ${detail.range.toDay}`,
                    [[t('Bills'), T.bills], [t('Total sales'), M(T.sales)], [t('Discount given'), M(T.discount)], [t('Cash'), M(T.cash)], [t('Card'), M(T.card)], [t('Online'), M(T.bank)], [t('Udhar'), M(T.credit)], [t('Cancelled bills'), `${T.cancelledCount} · ${M(T.cancelledAmount)}`], [t('Refunds'), M(T.refunds)], [t('Net sales'), M(T.net)], ...(detail.seesCost ? [[t('Profit'), M(T.profit)]] : [])],
                    tb.header.map(h => t(h)), tb.rows.map(r => r.map((v, i) => (tb.money.includes(i) ? M(v) : v))));
            }
            const users = data.users.filter(u => u.bills || u.cancelledCount || u.refundsCount || u.edits);
            printTable(t('User-wise Sales'), `${data.range.fromDay} — ${data.range.toDay}`, [[t('Bills'), data.totals.bills], [t('Total sales'), M(data.totals.sales)], [t('Net sales'), M(data.totals.net)]],
                ['User', 'Bills', 'Discount', 'Sales', 'Cash', 'Card', 'Online', 'Udhar', 'Cancelled', 'Refunds', 'Net'].map(h => t(h)),
                users.map(u => [u.name, u.bills, M(u.discount), M(u.sales), M(u.cash), M(u.card), M(u.bank), M(u.credit), `${u.cancelledCount} · ${M(u.cancelledAmount)}`, M(u.refunds), M(u.net)]));
        });
        ui.mount(el, ui.loading());
        await load();
        return killCharts;
    },
});
