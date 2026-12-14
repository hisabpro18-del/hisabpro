// Admin password approval at the counter (src/routes/approvals.js). A user without the permission for a sensitive
// action (edit / cancel a bill, a discount above the limit, a return) asks the shop owner (the admin) to type their
// password; the answer is a one-time ticket for that action, sent with the request that does the work.
//   const ticket = await HP.approve('SALE_CANCEL', { refId: sale.id, ref: sale.number }); // null = cancelled
//   await HP.approve.run(approval => api.post(url, { ...body, approval }), 'SALE_CANCEL', { refId, ref })
//     → runs the request; when the server answers "needs the admin password" it asks and runs it again (with every
//       ticket given so far: an edit can need SALE_EDIT and, for a bigger discount, DISCOUNT too).
// A DISCOUNT approval is for the percent shown to the admin (opts.pct, opts.amount in paisa); opts may be a function
// (action) → opts, to give each action its own details.
(function () {
    'use strict';
    const { html, icon, t } = HP;

    const LABEL = { SALE_EDIT: 'Edit a bill', SALE_CANCEL: 'Cancel a bill', DISCOUNT: 'Discount above the limit', REFUND: 'Return / refund' };
    const NEEDS_REASON = { SALE_EDIT: true, SALE_CANCEL: true, REFUND: true, DISCOUNT: false };

    function approve(action, { refId = null, ref = '', reason = '', message = '', pct = null, amount = null } = {}) {
        const disc = action === 'DISCOUNT' && pct !== null ? html`<div class="mt-1 text-base font-bold">${t('Discount')} ${pct}%${amount ? html` · ${HP.fmt.money(amount)}` : ''}</div>` : '';
        return new Promise(resolve => {
            let done = false;
            const finish = v => { if (!done) { done = true; resolve(v); } };
            const m = HP.ui.modal({
                title: html`<span class="inline-flex items-center gap-2">${icon('lock', 'w-4 h-4')}${t('Admin approval')}</span>`, width: 420,
                body: html`<form data-approve class="space-y-3" autocomplete="off">
                    <div class="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-500/10 dark:text-amber-200"><b>${t(LABEL[action] || action)}</b>${ref ? html` · ${ref}` : ''}${disc}<div class="text-xs opacity-80">${message || t('This needs the shop owner\'s (admin) password.')}</div></div>
                    <div><label class="label">${t('Admin password')}</label><input class="input" type="password" name="password" autocomplete="off" required autofocus></div>
                    <div><label class="label">${t('Reason')}${NEEDS_REASON[action] ? ' *' : ''}</label><input class="input" name="reason" maxlength="300" value="${reason}" placeholder="${t('Why is this needed?')}"></div>
                    <div class="text-xs text-red-600" data-err></div>
                  </form>`,
                footer: html`<button class="btn btn-outline" data-cancel>${t('Cancel')}</button><button class="btn btn-primary" data-ok>${icon('check')}${t('Approve')}</button>`,
                onClose: () => finish(null),
            });
            const form = m.el.querySelector('[data-approve]'), err = m.el.querySelector('[data-err]'), ok = m.el.querySelector('[data-ok]');
            setTimeout(() => { const p = form.querySelector('[name=password]'); if (p) p.focus(); });
            const submit = async e => {
                if (e) e.preventDefault();
                const password = form.password.value, why = form.reason.value.trim();
                if (!password) { form.password.focus(); return; }
                if (NEEDS_REASON[action] && !why) { err.textContent = t('Write the reason.'); form.reason.focus(); return; }
                ok.disabled = true; err.textContent = '';
                try {
                    const r = await HP.api.post('/api/approvals', { action, password, reason: why, refId, ref, ...(action === 'DISCOUNT' ? { pct, amount } : {}) });
                    finish(r.approval); m.close();
                    HP.ui.toast(`${t('Approved by')} ${r.approvedBy}`);
                } catch (x) { err.textContent = x.message; form.password.select(); }
                finally { ok.disabled = false; }
            };
            form.addEventListener('submit', submit);
            ok.addEventListener('click', submit);
            m.el.querySelector('[data-cancel]').addEventListener('click', () => m.close());
        });
    }

    // run a request; each time the server says it needs the admin password for an action, ask and run it again with
    // every ticket so far (at most three approvals)
    approve.run = async (request, action, opts = {}) => {
        const tickets = [];
        const asked = new Set();
        for (;;) {
            try { return await request(tickets.length ? (tickets.length === 1 ? tickets[0] : [...tickets]) : undefined); } catch (e) {
                if (!(e && e.status === 403 && e.data && e.data.needApproval)) throw e;
                const a = e.data.needApproval || action;
                // asked for the same action again: the approval given was not enough (e.g. the discount grew); ask again once
                if (asked.has(a + '!') || tickets.length >= 3) throw e;
                if (asked.has(a)) asked.add(a + '!');
                asked.add(a);
                const ticket = await approve(a, typeof opts === 'function' ? opts(a) || {} : opts);
                if (!ticket) { const c = new Error(t('Not approved.')); c.cancelled = true; throw c; }
                tickets.push(ticket);
            }
        }
    };
    approve.label = a => LABEL[a] || a;
    HP.approve = approve;
})();
