// Database Backups: Cloud backup (automatic daily encrypted copies on the server, Back up now, download / restore a
// copy), storage health donut, Download Backup (one JSON file of the shop's data) and Import Backup (merge only: new
// records are added, existing ones are skipped). Layout follows reference/REFERENCE.md › Database Backups.
const { html, icon, api, ui, fmt, t } = HP;

const maxImport = () => (HP.isDesktop ? 250 : 15) * 1024 * 1024; // the PC's own monthly files can be big
const BACKUP_TYPE = 'application/vnd.hisabpro.backup+json'; // lets the server take files above the normal 3 MB limit
const size = b => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const label = m => m.replace(/([a-z])([A-Z])/g, '$1 $2');

// the result of an import or a restore: records added / already there, per table
function importResult(r, title) {
    const rows = Object.keys(r.added).filter(k => r.added[k] || r.skipped[k]);
    ui.modal({
        title, subtitle: `${r.totalAdded.toLocaleString('en-US')} ${t('records added')} · ${r.totalSkipped.toLocaleString('en-US')} ${t('already present (skipped)')}`, width: 560,
        body: rows.length ? html`<div class="overflow-hidden rounded-xl border border-line"><table class="tbl"><thead><tr><th>Table</th><th class="!text-right">Added</th><th class="!text-right">Skipped</th></tr></thead>
          <tbody>${rows.map(k => html`<tr><td>${label(k)}</td><td class="num ${r.added[k] ? 'text-good font-semibold' : ''}">${r.added[k]}</td><td class="num text-muted">${r.skipped[k]}</td></tr>`)}</tbody></table></div>` : html`<p class="text-sm text-muted">${t('The file had no records.')}</p>`,
        footer: html`<button class="btn btn-primary" data-close>${t('Done')}</button>`,
    });
}

// ── Cloud backup ──
const DAY = 86400000;
function cloudBanner(s) {
    if (s.failing) return html`<div class="flex items-start gap-2 rounded-xl border border-rose-200 bg-bad-soft px-4 py-3 text-sm text-bad dark:border-rose-900">${icon('alert', 'w-4 h-4 mt-0.5 shrink-0')}<span><b>${t('The last cloud backup failed')}</b> (${fmt.dateTime(s.lastFailedAt)}): ${s.lastError}${s.lastOkAt ? html`<br>${t('Last good copy')}: ${fmt.dateTime(s.lastOkAt)}` : ''}</span></div>`;
    if (!s.lastOkAt) return html`<div class="flex items-start gap-2 rounded-xl border border-amber-200 bg-warn-soft px-4 py-3 text-sm text-warn dark:border-amber-900">${icon('info', 'w-4 h-4 mt-0.5 shrink-0')}<span>${s.auto ? t('No cloud backup yet. The first one is made tonight, or press Back up now.') : t('Automatic backup is off and there is no cloud backup yet.')}</span></div>`;
    if (Date.now() - new Date(s.lastOkAt) > 2 * DAY) return html`<div class="flex items-start gap-2 rounded-xl border border-amber-200 bg-warn-soft px-4 py-3 text-sm text-warn dark:border-amber-900">${icon('alert', 'w-4 h-4 mt-0.5 shrink-0')}<span>${t('No cloud backup for more than 2 days.')} ${t('Last good copy')}: ${fmt.dateTime(s.lastOkAt)}${s.auto ? '' : html` · ${t('Automatic backup is off.')}`}</span></div>`;
    return html`<div class="flex items-start gap-2 rounded-xl border border-emerald-200 bg-good-soft px-4 py-3 text-sm text-good dark:border-emerald-900">${icon('shield', 'w-4 h-4 mt-0.5 shrink-0')}<span><b>${t('Your data is backed up.')}</b> ${t('Last cloud backup')}: ${fmt.dateTime(s.lastOkAt)} · ${s.count} ${s.count === 1 ? t('copy kept') : t('copies kept')}</span></div>`;
}
function cloudCard(c) {
    const s = c.status;
    const kind = x => (x.kind === 'AUTO' ? t('Daily') : html`${t('Manual')}${x.userName ? html`<div class="text-xs text-muted">${x.userName}</div>` : ''}`);
    const state = x => (x.status === 'OK' ? ui.badge(t('OK'), 'good') : x.status === 'RUNNING' ? ui.badge(t('Running'), 'accent') : html`${ui.badge(t('Failed'), 'bad')}<div class="mt-1 max-w-[260px] whitespace-normal text-xs text-muted">${x.error}</div>`);
    return html`<div class="card card-pad">
      <div class="flex flex-wrap items-start justify-between gap-3"><div class="flex items-start gap-3"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">${icon('cloud', 'w-5 h-5')}</span>
        <div><div class="font-semibold">${t('Cloud backup')}</div><p class="mt-1 max-w-xl text-sm text-muted">${t('Every night a full copy of your business data is saved on the HisabPro cloud server, compressed and encrypted (AES-256). Nothing to do on your side.')}</p></div></div>
        <button class="btn btn-primary" data-run ${s.running ? 'disabled' : ''}>${icon('refresh')}${s.running ? t('Backing up…') : t('Back up now')}</button></div>
      <div class="mt-4">${cloudBanner(s)}</div>
      <div class="mt-4 grid grid-cols-12 gap-3">
        <div class="col-span-12 flex items-center justify-between gap-4 rounded-xl border border-line px-4 py-3 sm:col-span-6"><div><div class="text-sm font-medium">${t('Automatic daily backup')}</div><div class="text-xs text-muted">${t('Every night after 2 AM')}</div></div>
          <button type="button" class="switch ${s.auto ? 'on' : ''}" data-auto aria-pressed="${s.auto ? 'true' : 'false'}" aria-label="${t('Automatic daily backup')}"></button></div>
        <div class="col-span-12 flex items-center justify-between gap-4 rounded-xl border border-line px-4 py-3 sm:col-span-6"><div><div class="text-sm font-medium">${t('Keep daily copies for')}</div><div class="text-xs text-muted">${t('Older copies are removed (plus up to 3 manual ones)')}</div></div>
          <select class="input w-32" data-keep aria-label="${t('Keep daily copies for')}">${[3, 7, 14, 30].map(d => html`<option value="${d}" ${d === s.keepDays ? 'selected' : ''}>${d} ${t('days')}</option>`)}</select></div>
      </div>
      <div class="mt-4 overflow-x-auto rounded-xl border border-line"><table class="tbl"><thead><tr><th>${t('Date')}</th><th>${t('Kind')}</th><th class="!text-right">${t('Records')}</th><th class="!text-right">${t('Size')}</th><th>${t('Status')}</th><th></th></tr></thead>
        <tbody>${c.items.length ? c.items.map(x => html`<tr>
          <td class="whitespace-nowrap">${fmt.dateTime(x.createdAt)}</td><td>${kind(x)}</td>
          <td class="num">${x.status === 'OK' ? x.rows.toLocaleString('en-US') : '—'}</td><td class="num">${x.status === 'OK' ? size(x.bytes) : '—'}</td><td>${state(x)}</td>
          <td class="whitespace-nowrap text-right">${x.status === 'OK' ? html`<button class="btn btn-sm btn-ghost" data-get="${x.id}" title="${t('Download this copy as a backup file')}">${icon('download')}${t('Download')}</button><button class="btn btn-sm btn-outline" data-restore="${x.id}" data-at="${x.createdAt}">${icon('rotate')}${t('Restore')}</button>` : ''}</td></tr>`)
          : html`<tr><td colspan="6" class="py-6 text-center text-sm text-muted">${t('No cloud backups yet.')}</td></tr>`}</tbody></table></div>
      <div class="mt-4 grid gap-3 text-xs text-muted sm:grid-cols-2">
        <div class="flex items-start gap-2">${icon('monitor', 'w-4 h-4 shrink-0')}<span><b class="text-ink">${t('If the computer breaks or the app is deleted')}:</b> ${t('install HisabPro on a new PC and activate it with the owner\'s sign-in. All your data comes back from the cloud.')}</span></div>
        <div class="flex items-start gap-2">${icon('rotate', 'w-4 h-4 shrink-0')}<span><b class="text-ink">${t('Restore')}:</b> ${t('adds back records that are missing (lost or damaged data). Records that are still here are left exactly as they are — nothing is overwritten or deleted.')}</span></div>
      </div></div>`;
}
// on a Windows PC: the copies are made on the server from what this PC sends; download / restore on the web
function desktopCloudCard() {
    const d = (HP.app && HP.app.desktop && HP.app.desktop()) || {};
    return html`<div class="card card-pad"><div class="flex items-start gap-3"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">${icon('cloud', 'w-5 h-5')}</span>
      <div><div class="font-semibold">${t('Cloud backup')}</div>
        <p class="mt-1 text-sm text-muted">${t('This PC sends every sale, purchase and change to the HisabPro cloud whenever it is online, and the cloud makes an encrypted backup of your shop every night.')}</p>
        <p class="mt-2 text-sm text-muted">${t('To see, download or restore cloud backups, sign in to HisabPro online (the web) as the owner: Administration → Database Backups.')}</p>
        ${d.online === false ? html`<p class="mt-2 text-sm text-warn">${t('This PC is offline right now: its newest changes reach the cloud when the internet is back.')}</p>` : ''}
        <p class="mt-2 text-xs text-muted">${t('If this computer breaks: install HisabPro on a new PC and activate it — all your data comes back from the cloud.')}</p></div></div></div>`;
}

// Windows app: backup files on this PC (one by itself every month, or Save backup now)
function pcCard(s) {
    const last = s.files[0];
    return html`<div class="card card-pad mb-6"><div class="flex flex-wrap items-start justify-between gap-3"><div class="flex items-start gap-3"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-good-soft text-good">${icon('database', 'w-5 h-5')}</span>
        <div><div class="font-semibold">${t('Monthly backup on this PC')}</div><p class="mt-1 max-w-xl text-sm text-muted">${t('Every month a copy of all your data is saved by itself in the folder below. Copy it to a USB now and then: if this computer breaks, its files are lost with it.')}</p></div></div>
        <div class="flex gap-2">${window.hpDesktop && window.hpDesktop.openBackupFolder ? html`<button class="btn btn-outline" data-pcopen>${icon('file')}${t('Open folder')}</button>` : ''}<button class="btn btn-primary" data-pcsave>${icon('download')}${t('Save backup now')}</button></div></div>
      <div class="mt-4 break-all rounded-xl bg-surface-2 px-4 py-3 text-sm"><div class="font-mono text-xs">${s.folder}</div>
        <div class="mt-1">${last ? html`${t('Last backup')}: <b>${fmt.dateTime(last.at)}</b> · ${last.name} · ${size(last.bytes)} · ${s.count} ${t('files')}` : html`<span class="text-warn">${t('No backup file yet.')}</span>`}</div>
        ${s.lastError ? html`<div class="mt-1 text-bad">${t('The last backup failed')}: ${s.lastError}</div>` : ''}</div></div>`;
}

async function postBackup(text) {
    let res;
    try { res = await fetch('/api/backup/import', { method: 'POST', headers: { 'Content-Type': BACKUP_TYPE, Authorization: 'Bearer ' + api.token() }, body: text }); }
    catch { throw new Error('Cannot reach the server. Check the connection and try again.'); }
    let data = null;
    try { data = await res.json(); } catch { }
    if (!res.ok) throw new Error((data && data.error) || `Import failed (${res.status}).`);
    return data;
}

HP.page('/administration/backups', {
    title: 'Database Backups', perm: 'settings.manage',
    async render(el) {
        const charts = [];
        const desktop = !!HP.isDesktop;
        const [st, cloud, pc] = await Promise.all([api.get('/api/backup/storage'), desktop ? null : api.get('/api/backups'), desktop ? api.get('/api/pc-backup') : null]);
        const used = Math.max(st.usedPct, st.usedBytes ? 0.1 : 0);
        ui.mount(el, html`<div class="mx-auto max-w-5xl">
          <div class="mb-6 flex items-start gap-3"><div class="mt-0.5 flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent">${icon('database', 'w-5 h-5')}</div>
            <div><h1 class="text-2xl font-bold tracking-tight">Database Backups</h1><p class="mt-1 text-sm text-muted">Enterprise-grade data protection and recovery controls</p></div></div>

          ${desktop ? html`<div data-pc>${pcCard(pc)}</div>` : ''}
          <div class="mb-6" data-cloud>${desktop ? desktopCloudCard() : cloudCard(cloud)}</div>

          <div class="card card-pad"><div class="font-semibold">Database Health & Storage</div><div class="mt-0.5 text-xs text-muted">Live storage allocation — 2.5D depth view</div>
            <div class="mt-4 flex flex-wrap items-center gap-8 py-4">
              <div class="relative h-[190px] w-[190px] shrink-0"><canvas data-donut aria-label="Storage used"></canvas>
                <div class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center"><span class="text-[10px] font-semibold tracking-wider text-muted">STORAGE</span><span class="text-lg font-bold">${fmt.pct(used, used < 1 ? 1 : 0)} Used</span></div></div>
              <div class="min-w-[240px] flex-1 space-y-4">
                <div><div class="mb-1.5 flex items-center justify-between text-sm"><span class="flex items-center gap-2 font-medium"><span class="h-2.5 w-2.5 rounded-full bg-indigo-500"></span>Used Space</span><span class="text-muted">${fmt.pct(used, used < 1 ? 1 : 0)}</span></div>
                  <div class="h-2 overflow-hidden rounded-full bg-surface-2"><div class="h-full rounded-full bg-indigo-500" style="width:${Math.max(used, 0.5)}%"></div></div></div>
                <div><div class="mb-1.5 flex items-center justify-between text-sm"><span class="flex items-center gap-2 font-medium"><span class="h-2.5 w-2.5 rounded-full bg-emerald-500"></span>Free Space</span><span class="text-muted">${fmt.pct(100 - used, used < 1 ? 1 : 0)}</span></div>
                  <div class="h-2 overflow-hidden rounded-full bg-surface-2"><div class="h-full rounded-full bg-emerald-500" style="width:${100 - used}%"></div></div></div>
                <p class="text-xs text-muted">${st.healthy ? 'Database is healthy. Recommended to schedule regular backups.' : 'Storage is filling up. Download a backup and contact HisabPro about a bigger plan.'}</p>
                <details class="text-xs text-muted"><summary class="cursor-pointer select-none">About ${size(st.usedBytes)} of ${size(st.quotaBytes)} · ${st.rows.toLocaleString('en-US')} records — show tables</summary>
                  <div class="mt-2 max-h-56 overflow-y-auto thin-scroll rounded-lg border border-line"><table class="tbl"><thead><tr><th>Table</th><th class="!text-right">Records</th><th class="!text-right">Approx. size</th></tr></thead>
                    <tbody>${st.tables.filter(x => x.rows).map(x => html`<tr><td>${label(x.name)}</td><td class="num">${x.rows.toLocaleString('en-US')}</td><td class="num">${size(x.bytes)}</td></tr>`)}</tbody></table></div></details>
              </div></div></div>

          <div class="mt-6 grid gap-6 md:grid-cols-2">
            <div class="card card-pad flex flex-col"><div class="flex items-start gap-3"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-good-soft text-good">${icon('download', 'w-5 h-5')}</span>
              <div><div class="font-semibold">Download Backup</div><p class="mt-1 text-sm text-muted">Download a full copy of your business data or import records from a backup file.</p></div></div>
              <div class="mt-4 flex items-start gap-2 rounded-xl border border-emerald-200 bg-good-soft px-4 py-3 text-sm text-good dark:border-emerald-900">${icon('shield', 'w-4 h-4 mt-0.5 shrink-0')}<span>Creates a full JSON snapshot of products, sales, parties, and configuration. Store offline in a secure location.</span></div>
              <div class="flex-1"></div><button class="btn btn-primary mt-5 w-full" data-download>${icon('download')}Download Backup</button></div>
            <div class="card card-pad flex flex-col"><div class="flex items-start gap-3"><span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-warn-soft text-warn">${icon('upload', 'w-5 h-5')}</span>
              <div><div class="font-semibold">Import Backup</div><p class="mt-1 text-sm text-muted">Choose a .json backup file. Existing records (same name, SKU, username, etc.) are skipped; new records are added.</p></div></div>
              <div class="mt-4 flex items-start gap-2 rounded-xl border border-amber-200 bg-warn-soft px-4 py-3 text-sm text-warn dark:border-amber-900">${icon('alert', 'w-4 h-4 mt-0.5 shrink-0')}<span>Import merges new records only. Existing records with matching identifiers are skipped — review the file before importing production data.</span></div>
              <div class="flex-1"></div><label class="btn btn-outline mt-5 self-start">${icon('file')}Choose file<input type="file" accept=".json,application/json" class="hidden" data-file></label></div>
          </div></div>`);

        charts.push(ui.chart(el.querySelector('[data-donut]'), {
            type: 'doughnut',
            data: { labels: ['Used Space', 'Free Space'], datasets: [{ data: [Math.max(used, 0.6), 100 - used], backgroundColor: ['#6366f1', '#10b981'], borderColor: ui.css('--color-surface'), borderWidth: 4 }] },
            options: { responsive: true, maintainAspectRatio: false, cutout: '68%', plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ` ${c.label}: ${c.dataIndex ? fmt.pct(100 - used) : fmt.pct(used)}` } } } },
        }));

        // ── cloud backup actions ──
        const redrawCloud = async () => {
            const box = el.querySelector('[data-cloud]');
            if (box && !desktop) ui.mount(box, cloudCard(await api.get('/api/backups')));
        };
        const saveCloud = async body => {
            try { await api.put('/api/settings/backup', body); ui.toast(t('Saved')); } catch (err) { ui.fail(err); }
            await redrawCloud().catch(ui.fail);
        };
        ui.on(el, 'click', '[data-auto]', (e, btn) => saveCloud({ auto: !btn.classList.contains('on') }));
        ui.on(el, 'change', '[data-keep]', (e, sel) => saveCloud({ keepDays: Number(sel.value) }));
        ui.on(el, 'click', '[data-run]', async (e, btn) => {
            btn.disabled = true; btn.textContent = t('Backing up…');
            try {
                const r = await api.post('/api/backups/run');
                r.status === 'OK' ? ui.toast(`${t('Cloud backup made')}: ${r.rows.toLocaleString('en-US')} ${t('records')}, ${size(r.bytes)}`) : ui.toast(`${t('Cloud backup failed')}: ${r.error}`, 'error');
            } catch (err) { ui.fail(err); }
            await redrawCloud().catch(ui.fail);
        });
        ui.on(el, 'click', '[data-get]', async (e, btn) => {
            btn.disabled = true;
            try { await api.download(`/api/backups/${btn.dataset.get}/download`); ui.toast(t('Backup downloaded')); } catch (err) { ui.fail(err); } finally { btn.disabled = false; }
        });
        ui.on(el, 'click', '[data-restore]', async (e, btn) => {
            const ok = await ui.confirm({
                title: t('Restore from this backup?'), ok: t('Restore missing records'),
                message: `${t('Cloud backup of')} ${fmt.dateTime(btn.dataset.at)}. ${t('Records that are missing now (lost or damaged) are added back from this copy. Records that are still here are left exactly as they are: nothing is overwritten or deleted, and records deleted on purpose in the app stay deleted.')}`,
            });
            if (!ok) return;
            btn.disabled = true;
            try { importResult(await api.post(`/api/backups/${btn.dataset.restore}/restore`), t('Restore finished')); } catch (err) { ui.fail(err); } finally { btn.disabled = false; }
        });

        ui.on(el, 'click', '[data-pcopen]', () => window.hpDesktop.openBackupFolder());
        ui.on(el, 'click', '[data-pcsave]', async (e, btn) => {
            btn.disabled = true;
            try { const r = await api.post('/api/pc-backup'); ui.toast(`${t('Backup saved')}: ${r.name}`); } catch (err) { ui.fail(err); }
            try { ui.mount(el.querySelector('[data-pc]'), pcCard(await api.get('/api/pc-backup'))); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'click', '[data-download]', async (e, btn) => {
            btn.disabled = true;
            try { await api.download('/api/backup/download'); ui.toast('Backup downloaded'); } catch (err) { ui.fail(err); } finally { btn.disabled = false; }
        });
        ui.on(el, 'change', '[data-file]', async (e, input) => {
            const file = input.files[0];
            input.value = '';
            if (!file) return;
            try {
                if (file.size > maxImport()) throw new Error(`The file is larger than ${maxImport() / 1048576} MB.`);
                const text = await file.text();
                let meta;
                try { meta = JSON.parse(text); } catch { throw new Error('This file is not a HisabPro backup (it is not JSON).'); }
                if (!meta || meta.app !== 'HisabPro' || meta.kind !== 'backup') throw new Error('This file is not a HisabPro backup.');
                const records = Object.values(meta.counts || {}).reduce((a, n) => a + (Number(n) || 0), 0) || Object.values(meta.tables || {}).reduce((a, r) => a + (Array.isArray(r) ? r.length : 0), 0);
                const ok = await ui.confirm({
                    title: 'Import this backup?', ok: 'Import new records',
                    message: `${file.name}: ${records.toLocaleString('en-US')} records from "${(meta.tenant && meta.tenant.name) || 'unknown shop'}", made ${meta.exportedAt ? fmt.dateTime(meta.exportedAt) : 'at an unknown time'}. Records already here are skipped; nothing is changed or deleted.`,
                });
                if (!ok) return;
                ui.toast('Importing…', 'info');
                const r = await postBackup(text);
                importResult(r, t('Import finished'));
            } catch (err) { ui.fail(err); }
        });
        return () => charts.forEach(c => { try { c && c.destroy(); } catch { } });
    },
});
