// Khata (udhaar) recovery: the khata book, a customer's statement, receiving payments, payment promises (وعدے),
// reminders by WhatsApp (one click) or SMS (gateway), the message log and the messaging settings.
const express = require('express');
const { prisma, withTx, ci, isDesktop } = require('../db');
const { HttpError, str, need, oneOf } = require('../lib/http');
const { N, paisa } = require('../lib/money');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const ledger = require('../services/ledger');
const settings = require('../services/settings');
const sms = require('../services/sms');
const K = require('../services/khata');
const dates = require('../lib/dates');

const router = express.Router();
router.use(authenticate);

// The udhaar ledger and customer balances are for users given "Udhar ledger & customer balances" (khata.view) — not
// for a cashier by default. A cashier still shares a bill on WhatsApp from the POS (message templates and the message
// log only, no balances). Vendor entries and pay-by dates need "Vendor details" (vendors.manage).
const VIEW = can('khata.view');
const MANAGE = can('khata.view');
const RECEIVE = can('khata.view');
const SHARE = can('khata.view', 'sales.create');
const tzOf = async t => (await settings.get(t, 'localization')).timezone || 'Asia/Karachi';

async function vendor(t, id) {
    const p = await prisma.party.findFirst({ where: { id: String(id || ''), tenantId: t, type: 'VENDOR', deletedAt: null } });
    if (!p) throw new HttpError(404, 'Vendor not found.');
    return p;
}
const numbering = require('../services/numbering');
const Perms = require('../../public/js/shared/permissions');
// khata entries: a customer's (udhaar given) needs the khata and customers or finance; a vendor's (goods received, return
// / credit) needs Vendor details — checked per entry by entryAllowed()
const LEDGER = can('parties.manage', 'finance.manage', 'vendors.manage');
const DUES = can('vendors.manage');
function entryAllowed(req, type) {
    const ok = type === 'VENDOR' ? Perms.has(req.user, 'vendors.manage')
        : Perms.has(req.user, 'khata.view') && (Perms.has(req.user, 'parties.manage') || Perms.has(req.user, 'finance.manage'));
    if (!ok) throw new HttpError(403, 'You do not have permission for this. Ask the shop owner or HisabPro to change your access.');
}

async function customer(t, id) {
    const p = await prisma.party.findFirst({ where: { id: String(id || ''), tenantId: t, type: 'CUSTOMER', deletedAt: null } });
    if (!p) throw new HttpError(404, 'Customer not found.');
    return p;
}

// vendors to pay: due today / late / within 7 days (and how much) — after settling, so paid dues do not count
async function dueCounts(t, today, settled = false) {
    if (!settled) await K.settleAllDues(t);
    const dues = await prisma.vendorDue.findMany({ where: { tenantId: t, status: 'PENDING', deletedAt: null }, select: { dueDate: true, amount: true } });
    const week = dates.addDays(today, 7);
    return {
        vendorDueToday: dues.filter(d => d.dueDate === today).length, vendorOverdue: dues.filter(d => d.dueDate < today).length,
        vendorDueWeek: dues.filter(d => d.dueDate <= week).reduce((s, d) => s + N(d.amount), 0), vendorDuePending: dues.length,
    };
}

// ── khata book ──
router.get('/summary', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const tz = await tzOf(t);
    const today = K.today(tz);
    const dayRange = dates.range('today', { tz });
    const seesDues = ['vendors.manage', 'finance.manage'].some(k => Perms.has(req.user, k));
    // independent reads go together (each one is a trip to the database)
    const [parties, sums, lastPay, lastSale, promises, collected, sentToday, dues] = await Promise.all([
        prisma.party.findMany({ where: { tenantId: t, type: 'CUSTOMER', deletedAt: null }, orderBy: { name: 'asc' } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { tenantId: t, deletedAt: null }, _sum: { debit: true, credit: true } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { tenantId: t, deletedAt: null, type: { in: ['PAYMENT_IN', 'CHEQUE'] }, credit: { gt: 0 } }, _max: { date: true } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { tenantId: t, deletedAt: null, type: 'SALE' }, _max: { date: true } }),
        prisma.paymentPromise.findMany({ where: { tenantId: t, status: 'PENDING', deletedAt: null }, orderBy: { promisedDate: 'asc' } }),
        prisma.ledgerEntry.aggregate({ where: { tenantId: t, deletedAt: null, type: { in: ['PAYMENT_IN', 'CHEQUE'] }, credit: { gt: 0 }, date: { gte: dayRange.from, lt: dayRange.to } }, _sum: { credit: true } }),
        prisma.messageLog.count({ where: { tenantId: t, deletedAt: null, createdAt: { gte: dayRange.from, lt: dayRange.to } } }),
        seesDues ? dueCounts(t, today) : {},
    ]);
    // a customer's balance = Σ(debit − credit) of their khata (the same rule as ledger.balances)
    const bal = Object.fromEntries(sums.map(r => [r.partyId, N(r._sum.debit) - N(r._sum.credit)]));
    const rows = parties.map(p => {
        const pr = promises.find(x => x.partyId === p.id);
        const lp = (lastPay.find(x => x.partyId === p.id) || {})._max, ls = (lastSale.find(x => x.partyId === p.id) || {})._max;
        return {
            id: p.id, name: p.name, phone: p.phone, group: p.group, creditLimit: N(p.creditLimit), balance: bal[p.id] || 0,
            lastPaymentAt: lp ? lp.date : null, lastSaleAt: ls ? ls.date : null,
            daysSincePayment: lp && lp.date ? K.daysBetween(dates.ymd(lp.date, tz), today) : null,
            promise: pr ? { id: pr.id, amount: N(pr.amount), promisedDate: pr.promisedDate, daysLeft: K.daysBetween(today, pr.promisedDate) } : null,
        };
    });
    const owing = rows.filter(r => r.balance > 0);
    res.json({
        today,
        kpis: {
            totalReceivable: owing.reduce((s, r) => s + r.balance, 0), customersOwing: owing.length,
            dueToday: promises.filter(p => p.promisedDate === today).length, overdue: promises.filter(p => p.promisedDate < today).length,
            collectedToday: N(collected._sum.credit), messagesToday: sentToday,
            overLimit: owing.filter(r => r.creditLimit > 0 && r.balance > r.creditLimit).length,
            // what the shop owes vendors is for those who manage the khata or money, not for cashiers
            ...dues,
        },
        rows,
    });
});

router.get('/customers/:id', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const [p, tz] = await Promise.all([customer(t, req.params.id), tzOf(t)]);
    await K.settlePromises(t, p.id);
    const [entries, promises, messages] = await Promise.all([
        ledger.statement(t, p),
        prisma.paymentPromise.findMany({ where: { tenantId: t, partyId: p.id, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 50 }),
        prisma.messageLog.findMany({ where: { tenantId: t, partyId: p.id, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 50 }),
    ]);
    const today = K.today(tz);
    res.json({
        party: { id: p.id, name: p.name, phone: p.phone, address: p.address, city: p.city, group: p.group, creditLimit: N(p.creditLimit), notes: p.notes, createdAt: p.createdAt },
        balance: entries.length ? entries[entries.length - 1].balance : 0,
        entries,
        promises: promises.map(x => ({ id: x.id, amount: N(x.amount), promisedDate: x.promisedDate, note: x.note, status: x.status === 'PENDING' && x.promisedDate < today ? 'OVERDUE' : x.status, remindCount: x.remindCount, remindedAt: x.remindedAt, createdAt: x.createdAt, daysLeft: K.daysBetween(today, x.promisedDate) })),
        messages: messages.map(m => ({ id: m.id, channel: m.channel, kind: m.kind, to: m.to, body: m.body, status: m.status, error: m.error, createdAt: m.createdAt })),
        today,
    });
});

// receive a payment towards the khata (counter or khata page)
router.post('/receive', RECEIVE, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const party = await customer(t, b.partyId);
    const amount = paisa(b.amount, 'Amount');
    if (!amount) throw new HttpError(400, 'Enter the amount received.');
    const method = oneOf(String(b.method || 'CASH').toUpperCase(), ['CASH', 'BANK', 'CARD', 'WALLET', 'CHEQUE'], 'Method');
    const p = await withTx(t, async tx => {
        const pay = await K.receive(tx, { tenantId: t, party, amount, method, accountId: str(b.accountId, 60) || null, note: str(b.note, 200), userId: req.user.id });
        await K.settlePromises(t, party.id, tx);
        return pay;
    });
    const balance = await ledger.balance(t, party.id, false);
    await audit(req, { action: 'khata.receive', summary: `Received ${K.rs(amount)} from "${party.name}" (${p.number}, ${method.toLowerCase()}); balance now ${K.rs(balance)}` });
    // optional automatic thank-you SMS
    const m = await settings.get(t, 'messaging');
    if (m.autoThanks && m.smsEnabled && sms.msisdn(party.phone)) {
        const company = await settings.get(t, 'company');
        const body = sms.fill(m.language === 'en' ? m.thanksEn : m.thanksUr, { name: party.name, shop: company.name || req.tenant.name, amount: K.ltr(K.rs(amount)), balance: K.ltr(K.rs(balance)), phone: company.phone ? K.ltr(company.phone) : null });
        await queueOrSend(t, { partyId: party.id, kind: 'PAYMENT_THANKS', to: party.phone, body, refId: p.id, userId: req.user.id });
    }
    res.json({ id: p.id, number: p.number, amount, method, balanceBefore: balance + amount, balance, date: p.date });
});

// ── promises (وعدے) ──
router.get('/promises', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const tz = await tzOf(t);
    const today = K.today(tz);
    const view = oneOf(req.query.view || 'due', ['due', 'today', 'overdue', 'next7', 'upcoming', 'all', 'kept', 'broken'], 'View');
    const where = { tenantId: t, deletedAt: null };
    const in7 = dates.addDays(today, 7);
    if (view === 'kept') where.status = 'KEPT';
    else if (view === 'broken') where.status = 'BROKEN';
    else if (view !== 'all') {
        where.status = 'PENDING';
        if (view === 'today') where.promisedDate = today;
        if (view === 'overdue') where.promisedDate = { lt: today };
        if (view === 'next7') where.promisedDate = { gt: today, lte: in7 };
        if (view === 'due') where.promisedDate = { lte: in7 };
        if (view === 'upcoming') where.promisedDate = { gt: today };
    }
    let list = await prisma.paymentPromise.findMany({ where, orderBy: [{ promisedDate: 'asc' }, { createdAt: 'asc' }], take: 1000 });
    // pending promises that have been paid become KEPT on the way
    const pendingParties = [...new Set(list.filter(p => p.status === 'PENDING').map(p => p.partyId))];
    let changed = 0;
    for (const pid of pendingParties) changed += await K.settlePromises(t, pid);
    if (changed) list = await prisma.paymentPromise.findMany({ where, orderBy: [{ promisedDate: 'asc' }, { createdAt: 'asc' }], take: 1000 });
    const parties = Object.fromEntries((await prisma.party.findMany({ where: { tenantId: t, id: { in: [...new Set(list.map(p => p.partyId))] } } })).map(p => [p.id, p]));
    const bal = await ledger.balances(t, { partyIds: Object.keys(parties), type: 'CUSTOMER' });
    const q = str(req.query.q, 80).toLowerCase();
    const rows = [];
    for (const p of list) {
        const party = parties[p.partyId];
        if (!party || (q && !party.name.toLowerCase().includes(q) && !String(party.phone).includes(q))) continue;
        rows.push({
            id: p.id, partyId: p.partyId, name: party.name, phone: party.phone, amount: N(p.amount), promisedDate: p.promisedDate, note: p.note,
            status: p.status === 'PENDING' && p.promisedDate < today ? 'OVERDUE' : p.status, daysLeft: K.daysBetween(today, p.promisedDate),
            remindCount: p.remindCount, remindedAt: p.remindedAt, balance: bal[p.partyId] || 0, paid: p.status === 'PENDING' ? await K.paidSince(t, p.partyId, p.createdAt) : null, createdAt: p.createdAt,
        });
    }
    const all = await prisma.paymentPromise.findMany({ where: { tenantId: t, deletedAt: null, status: 'PENDING' }, select: { promisedDate: true, amount: true } });
    res.json({
        today, rows,
        counts: {
            today: all.filter(p => p.promisedDate === today).length, overdue: all.filter(p => p.promisedDate < today).length,
            next7: all.filter(p => p.promisedDate > today && p.promisedDate <= in7).length, pending: all.length,
            pendingAmount: all.reduce((s, p) => s + N(p.amount), 0),
        },
    });
});

router.post('/promises', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const party = await customer(t, b.partyId);
    const amount = paisa(b.amount, 'Amount');
    if (!amount) throw new HttpError(400, 'Enter the promised amount.');
    const day = need(b.promisedDate, 'Promised date', 10);
    if (!dates.isDay(day)) throw new HttpError(400, 'Choose the promised date.');
    const today = K.today(await tzOf(t));
    if (day < today) throw new HttpError(400, 'The promised date cannot be in the past.');
    const p = await prisma.paymentPromise.create({ data: { tenantId: t, partyId: party.id, amount: BigInt(amount), promisedDate: day, note: str(b.note, 300), createdById: req.user.id } });
    await audit(req, { action: 'khata.promise', summary: `"${party.name}" promised to pay ${K.rs(amount)} by ${day}` });
    res.json({ id: p.id });
});

router.patch('/promises/:id', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const p = await prisma.paymentPromise.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!p) throw new HttpError(404, 'Promise not found.');
    const b = req.body || {};
    const data = {};
    if (b.status !== undefined) {
        data.status = oneOf(b.status, ['PENDING', 'KEPT', 'BROKEN', 'CANCELLED'], 'Status');
        if (data.status === 'KEPT') data.keptAt = new Date();
    }
    if (b.promisedDate !== undefined) {
        if (!dates.isDay(String(b.promisedDate))) throw new HttpError(400, 'Choose the new date.');
        data.promisedDate = String(b.promisedDate); data.status = 'PENDING'; data.lastAutoDay = '';
    }
    if (b.snoozeDays !== undefined) {
        const today = K.today(await tzOf(t));
        data.promisedDate = dates.addDays(p.promisedDate > today ? p.promisedDate : today, Math.max(1, Math.min(90, Number(b.snoozeDays) || 1)));
        data.status = 'PENDING'; data.lastAutoDay = '';
    }
    if (b.amount !== undefined) { const a = paisa(b.amount, 'Amount'); if (!a) throw new HttpError(400, 'Enter the amount.'); data.amount = BigInt(a); }
    if (b.note !== undefined) data.note = str(b.note, 300);
    const upd = await prisma.paymentPromise.update({ where: { id: p.id }, data });
    const party = await prisma.party.findFirst({ where: { id: p.partyId } });
    await audit(req, { action: 'khata.promise_update', summary: `Promise of "${party ? party.name : ''}" (${K.rs(N(p.amount))}, ${p.promisedDate}): ${[data.status && `status → ${data.status.toLowerCase()}`, data.promisedDate && `date → ${data.promisedDate}`, data.amount && `amount → ${K.rs(N(data.amount))}`].filter(Boolean).join(', ') || 'note changed'}` });
    res.json({ id: upd.id, status: upd.status, promisedDate: upd.promisedDate });
});

// ── messages ──
async function queueOrSend(t, { partyId, kind, to, body, refId, userId }) {
    const log = await prisma.messageLog.create({ data: { tenantId: t, partyId, channel: 'SMS', kind, to, body, status: 'QUEUED', refId: refId || null, userId } });
    if (isDesktop) return log; // the cloud sends it once this row has synced up
    const r = await sms.send(t, to, body);
    return prisma.messageLog.update({ where: { id: log.id }, data: { status: r.status, provider: r.provider, error: r.error } });
}
const KINDS = ['PROMISE_REMINDER', 'BALANCE_REMINDER', 'PAYMENT_THANKS', 'RECEIPT', 'STATEMENT', 'CUSTOM'];
async function bumpPromise(t, kind, refId) {
    if (kind !== 'PROMISE_REMINDER' || !refId) return;
    await prisma.paymentPromise.updateMany({ where: { id: refId, tenantId: t }, data: { remindedAt: new Date(), remindCount: { increment: 1 } } });
}

// a WhatsApp chat was opened with this message (it is sent from the shop's own WhatsApp)
router.post('/messages/log', SHARE, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const kind = oneOf(b.kind, KINDS, 'Kind', 'CUSTOM');
    const log = await prisma.messageLog.create({ data: { tenantId: t, partyId: str(b.partyId, 60) || null, channel: 'WHATSAPP', kind, to: str(b.to, 30), body: need(b.body, 'Message', 4000), status: 'OPENED', provider: 'whatsapp', refId: str(b.refId, 60) || null, userId: req.user.id } });
    await bumpPromise(t, kind, log.refId);
    res.json({ id: log.id });
});

router.post('/messages/sms', can('parties.manage', 'finance.manage'), async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const kind = oneOf(b.kind, KINDS, 'Kind', 'CUSTOM');
    const party = b.partyId ? await customer(t, b.partyId) : null;
    const to = str(b.to, 30) || (party ? party.phone : '');
    if (!sms.msisdn(to)) throw new HttpError(400, 'This customer has no valid Pakistani mobile number (e.g. 0300-1234567).');
    const m = await settings.get(t, 'messaging');
    if (!m.smsEnabled) throw new HttpError(400, 'SMS is switched off. Turn it on under Promises & Reminders → Messaging settings, or send on WhatsApp.');
    const log = await queueOrSend(t, { partyId: party ? party.id : null, kind, to, body: need(b.body, 'Message', 1000), refId: str(b.refId, 60) || null, userId: req.user.id });
    if (log.status !== 'FAILED') await bumpPromise(t, kind, log.refId);
    res.json({ id: log.id, status: log.status, error: log.error });
});

router.get('/messages', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const where = { tenantId: t, deletedAt: null };
    if (req.query.partyId) where.partyId = String(req.query.partyId);
    if (req.query.channel) where.channel = String(req.query.channel);
    const list = await prisma.messageLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(Number(req.query.limit) || 200, 1000) });
    const names = Object.fromEntries((await prisma.party.findMany({ where: { tenantId: t, id: { in: [...new Set(list.map(m => m.partyId).filter(Boolean))] } }, select: { id: true, name: true } })).map(p => [p.id, p.name]));
    res.json(list.map(m => ({ id: m.id, partyId: m.partyId, name: names[m.partyId] || '', channel: m.channel, kind: m.kind, to: m.to, body: m.body, status: m.status, error: m.error, createdAt: m.createdAt })));
});

// ── messaging settings (templates, SMS gateway) ──
const pub = async t => {
    const m = await settings.get(t, 'messaging');
    return { ...m, hasApiKey: !!(await sms.secret(t, 'smsApiKey')), hasApiSecret: !!(await sms.secret(t, 'smsApiSecret')), defaults: settings.DEFAULTS.messaging, desktop: isDesktop };
};
// templates for everyone who sends a bill or reminder; the SMS gateway set-up only for those who change settings
const TEMPLATE_KEYS = ['language', 'smsEnabled', 'provider', 'promiseUr', 'promiseEn', 'balanceUr', 'balanceEn', 'thanksUr', 'thanksEn', 'billUr', 'billEn'];
router.get('/messaging', can('khata.view', 'sales.create', 'settings.manage'), async (req, res) => {
    const m = await pub(req.user.tenantId);
    if (Perms.has(req.user, 'settings.manage')) return res.json(m);
    res.json({ ...Object.fromEntries(TEMPLATE_KEYS.filter(k => m[k] !== undefined).map(k => [k, m[k]])), defaults: m.defaults });
});
router.put('/messaging', can('settings.manage'), async (req, res) => {
    const t = req.user.tenantId;
    const b = { ...(req.body || {}) };
    if (b.provider !== undefined) oneOf(b.provider, ['LOG', 'HTTP'], 'Provider');
    if (b.httpMethod !== undefined) oneOf(b.httpMethod, ['GET', 'POST'], 'Method');
    if (b.urlTemplate && !/^https?:\/\//.test(b.urlTemplate)) throw new HttpError(400, 'The gateway URL must start with https://');
    if (b.language !== undefined) oneOf(b.language, ['ur', 'en'], 'Language');
    if (b.sendHour !== undefined && !(Number(b.sendHour) >= 0 && Number(b.sendHour) <= 23)) throw new HttpError(400, 'Send hour must be 0–23.');
    const keyChange = !isDesktop && ((b.apiKey !== undefined && b.apiKey !== '••••') || (b.apiSecret !== undefined && b.apiSecret !== '••••'));
    if (!isDesktop) {
        if (b.apiKey !== undefined && b.apiKey !== '••••') await sms.setSecret(t, 'smsApiKey', str(b.apiKey, 500));
        if (b.apiSecret !== undefined && b.apiSecret !== '••••') await sms.setSecret(t, 'smsApiSecret', str(b.apiSecret, 500));
    }
    delete b.apiKey; delete b.apiSecret;
    const saved = await settings.put(t, 'messaging', b);
    // keys typed now go to this gateway address only (changing the address later needs the key typed again)
    if (keyChange) await sms.bindKeys(t, saved.urlTemplate);
    await audit(req, { action: 'settings.messaging', summary: 'Messaging settings (templates / SMS gateway) changed' });
    res.json(await pub(t));
});
router.post('/messaging/test', can('settings.manage'), async (req, res) => {
    if (isDesktop) throw new HttpError(400, 'Test the SMS gateway from the web app (the gateway key stays on the server).');
    const t = req.user.tenantId;
    const to = str(req.body?.to, 30);
    if (!sms.msisdn(to)) throw new HttpError(400, 'Enter a Pakistani mobile number, e.g. 03001234567.');
    const company = await settings.get(t, 'company');
    const body = `HisabPro: SMS test from ${company.name || req.tenant.name}.`;
    const r = await sms.send(t, to, body);
    await prisma.messageLog.create({ data: { tenantId: t, channel: 'SMS', kind: 'CUSTOM', to, body, status: r.status, provider: r.provider, error: r.error, userId: req.user.id } });
    res.json(r);
});

// ── amount-only khata entries (the phone app): "udhaar given" to a customer, "goods received" (a bill) from a vendor,
// "return / credit" from a vendor ──
// They change the khata only — no stock, no cash, no sale or purchase document. Goods that are also entered as a
// purchase on the shop computer must not be entered here as well (the vendor balance would count them twice).
const ENTRY_KINDS = {
    UDHAAR: { type: 'CUSTOMER', prefix: 'UDH-', key: 'udhaar', label: 'Udhaar given', side: 'debit' },
    BILL: { type: 'VENDOR', prefix: 'BIL-', key: 'bill', label: 'Goods received', side: 'credit' },
    // goods sent back or a credit note from the vendor: the shop owes them less (no money changes hands)
    CREDIT: { type: 'VENDOR', prefix: 'VCR-', key: 'vcredit', label: 'Return / credit from vendor', side: 'debit' },
};
// photos (phone) belong to the entry: when an entry is replaced (edited), they move to the new one
async function moveAttachments(tx, tenantId, fromId, toId) {
    if (tx.attachment) await tx.attachment.updateMany({ where: { tenantId, refId: fromId, deletedAt: null }, data: { refId: toId } });
}
// the fields of an entry, checked (shared by add and edit)
async function readEntry(t, b, def) {
    const amount = paisa(b.amount, 'Amount');
    if (!amount) throw new HttpError(400, 'Enter the amount.');
    const tz = await tzOf(t);
    const today = K.today(tz);
    const day = b.date ? String(b.date) : today;
    if (!dates.isDay(day)) throw new HttpError(400, 'Choose a valid date.');
    if (day > today) throw new HttpError(400, 'The date cannot be in the future.');
    const when = day === today ? new Date() : dates.range('custom', { from: day, to: day, tz }).from;
    const due = b.dueDate ? String(b.dueDate) : '';
    if (due && def.side === 'debit' && def.type === 'VENDOR') throw new HttpError(400, 'A return / credit has no payment date.');
    if (due && (!dates.isDay(due) || due < today)) throw new HttpError(400, def.type === 'VENDOR' ? 'Choose a payment date from today on.' : 'Choose a promise date from today on.');
    return { amount, when, due, note: str(b.note, 200), docNo: str(b.docNo, 60) };
}
// write one entry (and its pay-by date / promise) inside a transaction; number: keep the old one when editing
async function writeEntry(tx, t, kind, party, v, userId, number) {
    const def = ENTRY_KINDS[kind];
    number = number || await numbering.number(tx, t, def.key, def.prefix);
    const e = await ledger.post(tx, { tenantId: t, partyId: party.id, type: kind, [def.side]: v.amount, refNo: number, docNo: v.docNo, note: v.note || def.label, date: v.when });
    let dueId = null;
    if (v.due && kind === 'BILL') dueId = (await tx.vendorDue.create({ data: { tenantId: t, partyId: party.id, amount: BigInt(v.amount), dueDate: v.due, note: v.note || (v.docNo ? `Bill ${v.docNo}` : number), refId: e.id, createdById: userId } })).id;
    if (v.due && kind === 'UDHAAR') dueId = (await tx.paymentPromise.create({ data: { tenantId: t, partyId: party.id, amount: BigInt(v.amount), promisedDate: v.due, note: v.note || number, refId: e.id, createdById: userId } })).id;
    return { id: e.id, number, dueId };
}
// what this kind of entry does to the balance as read for the party (customer: they owe; vendor: the shop owes)
const effect = (kind, amount) => ((ENTRY_KINDS[kind].type === 'VENDOR') === (ENTRY_KINDS[kind].side === 'credit') ? amount : -amount);

router.post('/entries', LEDGER, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const kind = oneOf(String(b.kind || '').toUpperCase() || undefined, Object.keys(ENTRY_KINDS), 'Entry type');
    const def = ENTRY_KINDS[kind];
    entryAllowed(req, def.type);
    const party = def.type === 'CUSTOMER' ? await customer(t, b.partyId) : await vendor(t, b.partyId);
    const v = await readEntry(t, b, def);
    const out = await withTx(t, tx => writeEntry(tx, t, kind, party, v, req.user.id));
    const balance = await ledger.balance(t, party.id, def.type === 'VENDOR');
    await audit(req, { action: kind === 'UDHAAR' ? 'khata.udhaar' : kind === 'BILL' ? 'khata.bill' : 'khata.vendor_credit', summary: `${def.label} ${out.number}${v.docNo ? ` (bill ${v.docNo})` : ''}: ${K.rs(v.amount)} ${kind === 'UDHAAR' ? 'to' : 'from'} "${party.name}"${v.due ? `, ${kind === 'BILL' ? 'to pay' : 'promised'} by ${v.due}` : ''}; balance ${K.rs(balance)}` });
    // the balance before this entry (the slip's "sabqa" balance) and after it
    res.json({ ...out, kind, amount: v.amount, docNo: v.docNo, dueDate: v.due || null, note: v.note, balanceBefore: balance - effect(kind, v.amount), balance, date: v.when });
});

// edit an amount-only entry: the old one is marked deleted and a corrected one written with the same number, in one
// transaction (balances are sums, so every later running balance follows by itself). Its photos move along.
router.put('/entries/:id', LEDGER, async (req, res) => {
    const t = req.user.tenantId;
    const old = await prisma.ledgerEntry.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!old) throw new HttpError(404, 'Entry not found.');
    const def = ENTRY_KINDS[old.type];
    if (!def) throw new HttpError(400, 'Only "udhaar given", "goods received" and "return / credit" entries can be changed here. Correct the sale, purchase or payment instead.');
    entryAllowed(req, def.type);
    const party = def.type === 'CUSTOMER' ? await customer(t, old.partyId) : await vendor(t, old.partyId);
    const b = req.body || {};
    const v = await readEntry(t, { amount: b.amount, date: b.date, dueDate: b.dueDate, note: b.note !== undefined ? b.note : old.note === def.label ? '' : old.note, docNo: b.docNo !== undefined ? b.docNo : old.docNo }, def);
    // the same day as before: the entry keeps its place in the history (its exact time), so every running balance and
    // "sabqa" balance around it stays as it was
    if (!b.date || String(b.date) === dates.ymd(old.date, await tzOf(t))) v.when = old.date;
    const out = await withTx(t, async tx => {
        const again = await tx.ledgerEntry.findFirst({ where: { id: old.id, deletedAt: null } });
        if (!again) throw new HttpError(409, 'This entry was just changed or removed. Open the khata again.');
        await tx.ledgerEntry.update({ where: { id: old.id }, data: { deletedAt: new Date() } });
        // its pay-by date goes too, paid or not (a PAID one would keep using up payments meant for the new date)
        await tx.vendorDue.updateMany({ where: { tenantId: t, refId: old.id, deletedAt: null, status: { in: ['PENDING', 'PAID'] } }, data: { status: 'CANCELLED' } });
        await tx.paymentPromise.updateMany({ where: { tenantId: t, refId: old.id, deletedAt: null, status: 'PENDING' }, data: { status: 'CANCELLED' } });
        const w = await writeEntry(tx, t, old.type, party, v, req.user.id, old.refNo);
        // the corrected entry keeps the old one's "made at" time: pay-by dates are settled by entries made after them
        await tx.ledgerEntry.update({ where: { id: w.id }, data: { createdAt: old.createdAt } });
        await moveAttachments(tx, t, old.id, w.id);
        return w;
    });
    const balance = await ledger.balance(t, party.id, def.type === 'VENDOR');
    const was = N(old.debit) || N(old.credit);
    await audit(req, { action: 'khata.entry_edit', summary: `${def.label} ${old.refNo} of "${party.name}" changed: ${K.rs(was)} → ${K.rs(v.amount)}; balance ${K.rs(balance)}` });
    res.json({ ...out, kind: old.type, amount: v.amount, docNo: v.docNo, dueDate: v.due || null, note: v.note, balanceBefore: balance - effect(old.type, v.amount), balance, date: v.when });
});

// remove an amount-only entry made by mistake (other khata entries belong to documents and are corrected there)
router.delete('/entries/:id', LEDGER, async (req, res) => {
    const t = req.user.tenantId;
    const e = await prisma.ledgerEntry.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!e) throw new HttpError(404, 'Entry not found.');
    if (!ENTRY_KINDS[e.type]) throw new HttpError(400, 'Only "udhaar given", "goods received" and "return / credit" entries can be removed here. Correct the sale, purchase or payment instead.');
    entryAllowed(req, ENTRY_KINDS[e.type].type);
    const now = new Date();
    await withTx(t, async tx => {
        await tx.ledgerEntry.update({ where: { id: e.id }, data: { deletedAt: now } });
        // its pay-by date / promise goes with it (no reminders for money that was never owed)
        await tx.vendorDue.updateMany({ where: { tenantId: t, refId: e.id, deletedAt: null, status: 'PENDING' }, data: { status: 'CANCELLED' } });
        await tx.paymentPromise.updateMany({ where: { tenantId: t, refId: e.id, deletedAt: null, status: 'PENDING' }, data: { status: 'CANCELLED' } });
        if (tx.attachment) await tx.attachment.deleteMany({ where: { tenantId: t, refId: e.id } }); // photos go for good (space freed)
    });
    const party = await prisma.party.findFirst({ where: { id: e.partyId } });
    await audit(req, { action: 'khata.entry_delete', summary: `${ENTRY_KINDS[e.type].label} ${e.refNo} (${K.rs(N(e.debit) || N(e.credit))}) removed from "${party ? party.name : ''}"` });
    res.json({ ok: true, balance: party ? await ledger.balance(t, party.id, party.type === 'VENDOR') : 0 });
});

// ── vendor dues: what to pay whom, by when ──
const dueView = (d, party, balance, today) => ({
    id: d.id, partyId: d.partyId, name: party ? party.name : '', phone: party ? party.phone : '', amount: N(d.amount), dueDate: d.dueDate, note: d.note,
    status: d.status === 'PENDING' && d.dueDate < today ? 'OVERDUE' : d.status, daysLeft: K.daysBetween(today, d.dueDate), balance, refId: d.refId, paidAt: d.paidAt, createdAt: d.createdAt,
});
router.get('/dues', DUES, async (req, res) => {
    const t = req.user.tenantId;
    const today = K.today(await tzOf(t));
    const view = oneOf(req.query.view || 'pending', ['pending', 'today', 'overdue', 'upcoming', 'paid', 'all'], 'View');
    const where = { tenantId: t, deletedAt: null };
    if (req.query.partyId) where.partyId = String(req.query.partyId);
    // settle first: payments recorded anywhere (web, PC, phone) clear the dues they cover
    await K.settleAllDues(t);
    if (view === 'paid') where.status = 'PAID';
    else if (view !== 'all') {
        where.status = 'PENDING';
        if (view === 'today') where.dueDate = today;
        else if (view === 'overdue') where.dueDate = { lt: today };
        else if (view === 'upcoming') where.dueDate = { gt: today };
    }
    const take = view === 'pending' ? 10000 : 500; // the phone schedules alarms from the whole pending list
    const list = await prisma.vendorDue.findMany({ where, orderBy: [{ dueDate: view === 'paid' ? 'desc' : 'asc' }, { createdAt: 'asc' }], take });
    const ids = [...new Set(list.map(d => d.partyId))];
    const [partyRows, bal, counts] = await Promise.all([
        prisma.party.findMany({ where: { tenantId: t, id: { in: ids } } }),
        ids.length ? ledger.balances(t, { partyIds: ids, type: 'VENDOR' }) : {},
        dueCounts(t, today, true), // settled just above
    ]);
    const parties = Object.fromEntries(partyRows.map(p => [p.id, p]));
    res.json({ today, rows: list.map(d => dueView(d, parties[d.partyId], bal[d.partyId] || 0, today)), complete: list.length < take, counts });
});
router.post('/dues', DUES, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const party = await vendor(t, b.partyId);
    const amount = paisa(b.amount, 'Amount');
    if (!amount) throw new HttpError(400, 'Enter the amount to pay.');
    const today = K.today(await tzOf(t));
    const day = need(b.dueDate, 'Payment date', 10);
    if (!dates.isDay(day) || day < today) throw new HttpError(400, 'Choose a payment date from today on.');
    // nothing is owed: there is nothing to pay (record the goods received first; a due would be paid off at once)
    if (await ledger.balance(t, party.id, true) <= 0) throw new HttpError(400, 'You owe this vendor nothing. Record the goods received first.');
    const d = await prisma.vendorDue.create({ data: { tenantId: t, partyId: party.id, amount: BigInt(amount), dueDate: day, note: str(b.note, 200), createdById: req.user.id } });
    await audit(req, { action: 'khata.vendor_due', summary: `Pay "${party.name}" ${K.rs(amount)} by ${day}` });
    res.json({ id: d.id });
});
router.patch('/dues/:id', DUES, async (req, res) => {
    const t = req.user.tenantId;
    const d = await prisma.vendorDue.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!d) throw new HttpError(404, 'Payment reminder not found.');
    const b = req.body || {};
    const data = {};
    if (b.status !== undefined) {
        // PAID is never set by hand: payments clear dues by themselves (a hand-marked due would make a later payment
        // count twice). A reminder that is not needed any more is cancelled.
        data.status = oneOf(String(b.status).toUpperCase(), ['PENDING', 'CANCELLED'], 'Status');
        data.paidAt = null;
    }
    if (b.dueDate !== undefined) {
        const today = K.today(await tzOf(t));
        if (!dates.isDay(String(b.dueDate)) || String(b.dueDate) < today) throw new HttpError(400, 'Choose a payment date from today on.');
        data.dueDate = String(b.dueDate); data.status = 'PENDING'; data.paidAt = null;
    }
    if (b.amount !== undefined) { const a = paisa(b.amount, 'Amount'); if (!a) throw new HttpError(400, 'Enter the amount.'); data.amount = BigInt(a); }
    if (b.note !== undefined) data.note = str(b.note, 200);
    await prisma.vendorDue.update({ where: { id: d.id }, data });
    const party = await prisma.party.findFirst({ where: { id: d.partyId } });
    await audit(req, { action: 'khata.vendor_due_update', summary: `Payment reminder for "${party ? party.name : ''}" (${K.rs(N(d.amount))}, ${d.dueDate}) ${data.status ? data.status.toLowerCase() : 'changed'}${data.dueDate ? ` → ${data.dueDate}` : ''}` });
    res.json({ ok: true });
});

module.exports = { router, mount: '/api/khata', queueOrSend };
