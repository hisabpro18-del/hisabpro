// My Profile: every signed-in user's own account — name and photo, login email (owner / User management), password,
// two-step sign-in with an authenticator app, the last sign-ins with the device each came from, the shop's PCs (for
// those who look after the shop) and "sign out from all other devices". Users sync down to the Windows PCs, so changes
// are made on the web; on a PC the page shows the account and says where to change it.
const { html, raw, icon, api, ui, fmt, t } = HP;

const ACTION_LABEL = {
    'auth.login': 'Signed in', 'auth.login_failed': 'Wrong password or code', 'auth.password_change': 'Password changed', 'auth.logout_others': 'Signed out other devices',
    'auth.2fa_on': 'Two-step sign-in on', 'auth.2fa_off': 'Two-step sign-in off', 'auth.email_change': 'Login email changed',
};

// a picture → a small square JPEG (160 px, centre cut), a few KB, as a data: URL
function squarePhoto(file) {
    return new Promise((resolve, reject) => {
        if (!file) return resolve('');
        if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) return reject(new Error(t('Choose a PNG or JPG picture.')));
        if (file.size > 15 * 1024 * 1024) return reject(new Error(t('That picture is too large.')));
        const img = new Image();
        img.onload = () => {
            const side = Math.min(img.width, img.height), out = 160;
            const c = document.createElement('canvas'); c.width = out; c.height = out;
            const g = c.getContext('2d');
            g.fillStyle = '#ffffff'; g.fillRect(0, 0, out, out);
            g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, out, out);
            URL.revokeObjectURL(img.src);
            resolve(c.toDataURL('image/jpeg', 0.85));
        };
        img.onerror = () => reject(new Error(t('That picture could not be read.')));
        img.src = URL.createObjectURL(file);
    });
}

const card = (title, sub, body, iconName) => html`<div class="card card-pad">
    <div class="mb-4 flex items-start gap-3">${iconName ? html`<div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">${icon(iconName, 'w-4 h-4')}</div>` : ''}
      <div><div class="font-semibold">${title}</div>${sub ? html`<div class="text-xs text-muted">${sub}</div>` : ''}</div></div>${body}</div>`;

function twoStepSetup(onDone) {
    return api.post('/api/auth/2fa/setup').then(s => {
        let qr = '';
        try { const q = window.qrcode(0, 'M'); q.addData(s.uri); q.make(); qr = q.createSvgTag({ cellSize: 4, margin: 2 }); } catch { qr = ''; }
        const secret = s.secret.replace(/(.{4})/g, '$1 ').trim();
        const m = ui.modal({
            title: t('Turn on two-step sign-in'), width: 460,
            body: html`<ol class="list-decimal space-y-3 ps-5 text-sm">
                <li>${t('Install an authenticator app on your phone (Google Authenticator, Microsoft Authenticator or Authy).')}</li>
                <li>${t('In the app, add an account and scan this code:')}
                  <div class="my-3 flex justify-center"><div class="rounded-xl border border-line bg-white p-2">${raw(qr)}</div></div>
                  <div class="text-xs text-muted">${t('Cannot scan? Type this key in the app:')}</div><div class="mt-1 select-all rounded-lg bg-surface-2 px-3 py-2 text-center font-mono text-sm tracking-wider">${secret}</div></li>
                <li>${t('Type the 6-digit code the app shows:')}
                  <input class="input mt-2 h-11 text-center text-xl tracking-[0.4em]" inputmode="numeric" maxlength="6" autocomplete="one-time-code" data-code placeholder="••••••"></li></ol>
              <div class="mt-3 text-xs text-red-600" data-err></div>`,
            footer: html`<button class="btn btn-outline" data-cancel>${t('Cancel')}</button><button class="btn btn-primary" data-ok>${icon('shield')}${t('Turn on')}</button>`,
        });
        const code = m.el.querySelector('[data-code]'), err = m.el.querySelector('[data-err]'), ok = m.el.querySelector('[data-ok]');
        setTimeout(() => code.focus());
        code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); });
        m.el.querySelector('[data-cancel]').addEventListener('click', () => m.close());
        const go = async () => {
            if (!/^\d{6}$/.test(code.value)) { err.textContent = t('Type the 6 digits.'); return code.focus(); }
            ok.disabled = true; err.textContent = '';
            try { const r = await api.post('/api/auth/2fa/enable', { code: code.value }); api.setToken(r.token); m.close(); ui.toast(t('Two-step sign-in is on')); onDone(); }
            catch (e) { err.textContent = e.message; code.select(); } finally { ok.disabled = false; }
        };
        ok.addEventListener('click', go);
        code.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    });
}

HP.page('/profile', {
    title: 'My Profile',
    async render(el) {
        const draw = async () => {
            const p = await api.get('/api/auth/profile');
            const pc = p.onPc;
            const ro = pc ? raw('disabled') : '';
            const pcNote = pc ? html`<div class="mb-6 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">${icon('info', 'w-4 h-4 mt-0.5 shrink-0')}<span>${t('Your name, photo, password and two-step sign-in are changed on the web (HisabPro online). This PC receives the changes with the next sync.')}</span></div>` : '';
            const photo = p.photoUrl
                ? html`<img src="${p.photoUrl}" alt="" class="h-24 w-24 rounded-full border border-line object-cover">`
                : html`<div class="flex h-24 w-24 items-center justify-center rounded-full bg-accent-soft text-3xl font-bold text-accent">${(p.name || p.email).charAt(0).toUpperCase()}</div>`;
            ui.mount(el, html`${ui.pageHeader({ title: t('My Profile'), subtitle: t('Your own account: name, photo, login, password, two-step sign-in and devices.') })}
              ${pcNote}
              <div class="card card-pad mb-6 flex flex-wrap items-center gap-6">
                <div class="relative">${photo}${pc ? '' : html`<label class="absolute -bottom-1 -end-1 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-line bg-surface shadow-sm hover:bg-surface-2" title="${t('Change photo')}">${icon('camera', 'w-4 h-4')}<input type="file" accept="image/png,image/jpeg,image/webp" class="hidden" data-photo></label>`}</div>
                <div class="min-w-0 flex-1"><div class="text-xl font-bold">${p.name || p.email}</div><div class="text-sm text-muted">${p.email}</div>
                  <div class="mt-2 flex flex-wrap gap-2">${ui.badge(t(p.roleLabel), p.role === 'OWNER' ? 'accent' : 'gray', false)}${p.totpOn ? ui.badge(t('Two-step sign-in on'), 'good', false) : ''}</div></div>
                <div class="text-sm"><div class="eyebrow">${t('LAST SIGN-IN')}</div><div class="font-semibold">${p.lastLoginAt ? fmt.dateTime(p.lastLoginAt) : '—'}</div>
                  ${p.photoUrl && !pc ? html`<button class="mt-2 text-xs text-rose-600 hover:underline" data-photo-remove>${t('Remove photo')}</button>` : ''}</div>
              </div>
              <div class="grid gap-6 lg:grid-cols-2">
                ${card(t('Profile'), t('Your name as it shows on bills (cashier) and in the menu'), html`<form data-name class="space-y-3">
                    <div><label class="label">${t('Full Name')}</label><input class="input" name="name" value="${p.name}" maxlength="100" ${ro}></div>
                    <div><label class="label">${t('Login email (username)')}</label><input class="input" value="${p.email}" disabled>
                      <p class="help">${p.canChangeEmail ? t('Change it below with your current password.') : t('Ask the shop owner (admin) to change your login email.')}</p></div>
                    ${pc ? '' : html`<button class="btn btn-primary">${t('Save')}</button>`}</form>
                  ${p.canChangeEmail && !pc ? html`<form data-email class="mt-5 space-y-3 border-t border-line pt-5">
                    <div class="text-sm font-medium">${t('Change login email')}</div>
                    <div><label class="label">${t('New login email')}</label><input class="input" type="email" name="email" autocomplete="off" required></div>
                    <div><label class="label">${t('Current password')}</label><input class="input" type="password" name="password" autocomplete="current-password" required></div>
                    <button class="btn btn-outline">${t('Change email')}</button></form>` : ''}`, 'user')}
                ${card(t('Password'), t('At least 8 characters. Changing it signs you out on every other device.'), pc ? html`<p class="text-sm text-muted">${t('Change your password on the web (HisabPro online).')}</p>` : html`<form data-pw class="space-y-3">
                    <div><label class="label">${t('Current password')}</label><input class="input" type="password" name="current" autocomplete="current-password" required></div>
                    <div><label class="label">${t('New password')}</label><input class="input" type="password" name="password" autocomplete="new-password" required></div>
                    <div><label class="label">${t('Confirm new password')}</label><input class="input" type="password" name="again" autocomplete="new-password" required></div>
                    <button class="btn btn-primary">${icon('lock')}${t('Update password')}</button></form>`, 'lock')}
                ${card(t('Two-step sign-in'), t('After the password, a 6-digit code from an authenticator app on your phone. A stolen password alone is then not enough.'), html`
                    <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-4 py-3">
                      <div class="text-sm">${p.totpOn ? html`<span class="font-semibold text-good">${t('On')}</span> · ${t('a code is asked at every sign-in')}` : html`<span class="font-semibold text-muted">${t('Off')}</span> · ${t('password only')}`}</div>
                      ${pc ? '' : p.totpOn ? html`<button class="btn btn-outline text-rose-600" data-2fa-off>${t('Turn off')}</button>` : html`<button class="btn btn-primary" data-2fa-on>${icon('shield')}${t('Turn on')}</button>`}</div>
                    <p class="help mt-2">${t('The code is asked when you sign in on the web or the phone, and when a shop PC is set up. On a PC set up that way, the password is enough. Lost your phone? The shop owner (or HisabPro, for an owner) resets your password, which also turns two-step sign-in off.')}</p>`, 'shield')}
                ${card(t('Devices & sign-ins'), t('Where your account was used lately'), html`
                    <div class="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-2 px-4 py-3 text-sm"><span>${icon('monitor', 'w-4 h-4 inline')} ${t('This device')}: <b>${p.thisDevice || '—'}</b></span>
                      ${pc ? '' : html`<button class="btn btn-sm btn-outline" data-others>${icon('logout')}${t('Sign out from all other devices')}</button>`}</div>
                    ${p.pcs.length ? html`<div class="mb-3"><div class="eyebrow mb-1">${t('SHOP PCs (WINDOWS APP)')}</div>${p.pcs.map(d => html`<div class="flex items-center justify-between gap-3 border-b border-line-soft py-1.5 text-sm last:border-0"><span>${d.name} <span class="text-xs text-muted">${d.code}${d.appVersion ? ' · v' + d.appVersion : ''}</span></span><span class="text-xs text-muted">${d.lastSeenAt ? fmt.dateTime(d.lastSeenAt) : '—'}</span></div>`)}</div>` : ''}
                    <div class="eyebrow mb-1">${t('RECENT ACTIVITY')}</div>
                    <div class="max-h-72 overflow-y-auto thin-scroll">${p.history.length ? p.history.map(h => html`<div class="flex items-start justify-between gap-3 border-b border-line-soft py-1.5 text-sm last:border-0">
                        <div class="min-w-0"><div class="${h.ok ? '' : 'text-rose-600'}">${t(ACTION_LABEL[h.action] || h.action)}</div><div class="truncate text-xs text-muted">${[h.device, h.ip].filter(Boolean).join(' · ') || '—'}</div></div>
                        <div class="whitespace-nowrap text-xs text-muted">${fmt.dateTime(h.at)}</div></div>`) : html`<p class="text-sm text-muted">${t('Nothing yet.')}</p>`}</div>`, 'monitor')}
              </div>`);
        };
        // listeners once on the page (draw() only replaces what is inside it)
        const after = async () => { await HP.app.refresh(); await draw(); };
        ui.on(el, 'change', '[data-photo]', async (e, photoIn) => {
            try { const url = await squarePhoto(photoIn.files[0]); if (!url) return; await api.patch('/api/auth/profile', { photoUrl: url }); ui.toast(t('Photo saved')); await after(); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'click', '[data-photo-remove]', async () => { try { await api.patch('/api/auth/profile', { photoUrl: '' }); ui.toast(t('Photo removed')); await after(); } catch (e) { ui.fail(e); } });
        ui.on(el, 'submit', '[data-name]', async (e, f) => {
            e.preventDefault();
            try { await api.patch('/api/auth/profile', { name: f.name.value }); ui.toast(t('Saved')); await after(); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'submit', '[data-email]', async (e, f) => {
            e.preventDefault();
            try { const r = await api.post('/api/auth/email', { email: f.email.value.trim(), password: f.password.value }); api.setToken(r.token); ui.toast(t('Login email changed. Use it next time you sign in.')); await after(); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'submit', '[data-pw]', async (e, f) => {
            e.preventDefault();
            if (f.password.value !== f.again.value) return ui.toast(t('The two new passwords are not the same.'), 'error');
            try { const r = await api.post('/api/auth/password', { current: f.current.value, password: f.password.value }); api.setToken(r.token); f.reset(); ui.toast(t('Password changed. Other devices are signed out.')); await after(); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'click', '[data-others]', async () => {
            if (!(await ui.confirm({ title: t('Sign out from all other devices?'), message: t('Every other browser, phone and shop PC signed in with your account must sign in again. This one stays signed in.'), ok: t('Sign out others') }))) return;
            try { const r = await api.post('/api/auth/logout-others'); api.setToken(r.token); ui.toast(t('Other devices are signed out')); await draw(); } catch (err) { ui.fail(err); }
        });
        ui.on(el, 'click', '[data-2fa-on]', () => twoStepSetup(after).catch(ui.fail));
        ui.on(el, 'click', '[data-2fa-off]', () => ui.formDrawer({
            title: t('Turn off two-step sign-in'), subtitle: t('Only the password will be asked at sign-in.'), submit: t('Turn off'),
            body: ui.grid(ui.field({ label: 'Current password', name: 'password', type: 'password', required: true, attr: { autocomplete: 'current-password' } }),
                ui.field({ label: 'Code from your authenticator app', name: 'code', required: true, attr: { inputmode: 'numeric', maxlength: 6, autocomplete: 'one-time-code' }, help: 'Every other device is signed out.' })),
            async onSubmit(v, d) { const r = await api.post('/api/auth/2fa/disable', { password: v.password, code: v.code }); api.setToken(r.token); d.close(); ui.toast(t('Two-step sign-in is off')); await after(); },
        }));
        await draw();
    },
});
