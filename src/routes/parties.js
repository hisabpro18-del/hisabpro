// Parties: customers and vendors (one table, type), their opening balances, live khata balances and statements.
// Customers need parties.manage (the POS, sales.create, may search and quick-add them); vendors need vendors.manage
// ("Vendor details"). Balances, opening balances, over-limit flags and statements of customers are the udhaar ledger:
// only with khata.view.
const express = require('express');
const { prisma, withTx, ci } = require('../db');
const { HttpError, str, need, oneOf, isEmail } = require('../lib/http');
const { B, N, paisa } = require('../lib/money');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const Perms = require('../../public/js/shared/permissions');
const ledger = require('../services/ledger');
const settings = require('../services/settings');
const dates = require('../lib/dates');

const router = express.Router();
router.use(authenticate);

const TYPES = ['CUSTOMER', 'VENDOR'];
const GROUPS = ['RETAIL', 'WHOLESALE', 'VIP'];
const TERMS = ['COD', 'DUE_ON_RECEIPT', 'NET_15', 'NET_30', 'NET_45', 'NET_60', 'PREPAID'];
// the permission each kind of party needs: to manage it, and (customers) to see it from the POS
const KEY = { CUSTOMER: 'parties.manage', VENDOR: 'vendors.manage' };
const may = (req, type, pos = false) => Perms.has(req.user, KEY[type]) || (pos && type === 'CUSTOMER' && Perms.has(req.user, 'sales.create'));
const deny = () => new HttpError(403, 'You do not have permission for this. Ask the shop owner or HisabPro to change your access.');
const MANAGE = can('parties.manage', 'vendors.manage'); // the route checks the party's type itself (typed())
const typed = (req, type) => { if (!may(req, type)) throw deny(); };
// a customer's balance belongs to the udhaar ledger: hidden (null) for users without khata.view
const seesBalance = (req, type) => type === 'VENDOR' || Perms.has(req.user, 'khata.view');
function hideBalance(req, p) {
    if (!p || seesBalance(req, p.type)) return p;
    const o = { ...p, balance: null, overLimit: false };
    if ('openingBalance' in o) o.openingBalance = null;
    return o;
}
const rs = p => 'Rs ' + (Number(p || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const label = type => (type === 'VENDOR' ? 'Vendor' : 'Customer');

// customers can be read / added from the POS too
const typeOf = v => (String(v || '').toUpperCase() === 'VENDOR' ? 'VENDOR' : String(v || '').toUpperCase() === 'CUSTOMER' ? 'CUSTOMER' : '');
const READ = (req, res, next) => (typeOf(req.query.type) === 'CUSTOMER' ? can('sales.create', 'parties.manage') : typeOf(req.query.type) === 'VENDOR' ? can('vendors.manage') : can('parties.manage', 'vendors.manage'))(req, res, next);
const CREATE = (req, res, next) => ((typeOf(req.body && req.body.type) || 'CUSTOMER') === 'CUSTOMER' ? can('sales.create', 'parties.manage') : can('vendors.manage'))(req, res, next);

function view(p, balance = 0) {
    const creditLimit = N(p.creditLimit);
    return {
        id: p.id, type: p.type, name: p.name, contactPerson: p.contactPerson, phone: p.phone, email: p.email, group: p.group,
        taxId: p.taxId, creditLimit, paymentTerms: p.paymentTerms, notes: p.notes, address: p.address, city: p.city, bankDetails: p.bankDetails,
        active: p.active, createdAt: p.createdAt, balance, overLimit: p.type === 'CUSTOMER' && creditLimit > 0 && balance > creditLimit,
    };
}

// parties with their live balances (used by this file, purchases and finance)
async function listParties(tenantId, { type, q, take = 5000 } = {}) {
    const where = { tenantId, deletedAt: null };
    if (type) where.type = type;
    if (q) where.OR = [{ name: ci(q) }, { phone: ci(q) }, { contactPerson: ci(q) }, { email: ci(q) }];
    const rows = await prisma.party.findMany({ where, orderBy: { name: 'asc' }, take });
    const bal = {};
    for (const ty of TYPES) {
        const ids = rows.filter(r => r.type === ty).map(r => r.id);
        if (ids.length) Object.assign(bal, await ledger.balances(tenantId, { partyIds: ids, type: ty }));
    }
    return rows.map(r => view(r, bal[r.id] || 0));
}

async function findParty(tenantId, id, db = prisma) {
    const p = await db.party.findFirst({ where: { id, tenantId, deletedAt: null } });
    if (!p) throw new HttpError(404, 'Party not found.');
    return p;
}

async function assertNameFree(tenantId, type, name, exceptId) {
    const where = { tenantId, type, deletedAt: null, name: ci(name) };
    if (exceptId) where.id = { not: exceptId };
    const hits = await prisma.party.findMany({ where, select: { name: true } });
    if (hits.some(h => h.name.trim().toLowerCase() === name.toLowerCase())) throw new HttpError(400, `A ${label(type).toLowerCase()} named "${name}" already exists.`);
}

// the fields a form sends; `full` = may set money fields (opening balance, credit limit)
function readParty(b, type, full) {
    const email = str(b.email, 120);
    if (email && !isEmail(email)) throw new HttpError(400, 'The email address does not look right.');
    const d = {
        name: need(b.name, type === 'VENDOR' ? 'Company name' : 'Name', 160),
        phone: str(b.phone, 40), email, taxId: str(b.taxId, 60), notes: str(b.notes, 1000), address: str(b.address, 300), city: str(b.city, 80),
    };
    if (type === 'CUSTOMER') {
        d.group = oneOf(String(b.group || '').toUpperCase() || undefined, GROUPS, 'Customer group', 'RETAIL');
        if (full) d.creditLimit = B(paisa(b.creditLimit, 'Credit limit'));
    } else {
        d.contactPerson = str(b.contactPerson, 120);
        d.paymentTerms = oneOf(b.paymentTerms || undefined, TERMS, 'Payment terms', 'NET_30');
        d.bankDetails = str(b.bankDetails, 500);
    }
    return d;
}

// opening balance of a party = its OPENING ledger rows (customer: debit, vendor: credit)
async function openingOf(tenantId, party, db = prisma) {
    const rows = await db.ledgerEntry.findMany({ where: { tenantId, partyId: party.id, type: 'OPENING', deletedAt: null } });
    return rows.reduce((s, r) => s + (party.type === 'VENDOR' ? N(r.credit) - N(r.debit) : N(r.debit) - N(r.credit)), 0);
}
// amount > 0: the customer owes the shop / the shop owes the vendor. amount < 0: an advance (the other way round).
const postOpening = (tx, tenantId, party, amount) => {
    const owed = amount > 0, abs = Math.abs(amount);
    const side = (party.type === 'VENDOR') === owed ? { credit: abs } : { debit: abs };
    return ledger.post(tx, { tenantId, partyId: party.id, type: 'OPENING', refId: party.id, refNo: 'Opening balance', note: owed ? 'Opening balance' : 'Opening advance', ...side, date: party.createdAt });
};
// the opening balance as sent: a number of paisa, negative for an advance
const openingIn = (v, label) => paisa(v, label, { allowNegative: true });

// ── customers / vendors from a spreadsheet (core/importer.js), with their old balances ──
// A balance becomes the opening khata entry (customers: what they owe you; vendors: what you owe them; a minus amount is
// an advance). Names are unique in the file and in HisabPro (existing ones are skipped when asked).
router.post('/import', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const type = typeOf(req.query.type) || 'CUSTOMER';
    typed(req, type);
    // old balances become opening khata entries: the udhaar ledger
    if (type === 'CUSTOMER' && !Perms.has(req.user, 'khata.view') && (req.body?.rows || []).some(r => r && r.balance !== undefined && r.balance !== null && String(r.balance).trim() !== '' && Number(r.balance) !== 0)) throw new HttpError(403, 'Importing old balances needs "Udhar ledger & customer balances". Leave the balance column empty or ask the shop owner.');
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 5000) : [];
    if (!rows.length) throw new HttpError(400, 'The file has no rows.');
    const skipExisting = req.body.skipExisting === true;
    const existing = new Set((await prisma.party.findMany({ where: { tenantId: t, type, deletedAt: null }, select: { name: true } })).map(p => p.name.trim().toLowerCase()));
    const blank = v => v === undefined || v === null || String(v).trim() === '';
    const problems = [], todo = [], seen = new Map();
    let skipped = 0;
    rows.forEach((r, i) => {
        const line = Number.isInteger(r.line) && r.line > 0 ? r.line : i + 1;
        const name = str(r.name, 160);
        if (!name) return problems.push(`Line ${line}: the name is empty.`);
        const k = name.toLowerCase();
        if (seen.has(k)) return problems.push(`Lines ${seen.get(k)} and ${line} have the same name "${name}".`);
        seen.set(k, line);
        if (existing.has(k)) { if (skipExisting) { skipped++; return; } return problems.push(`Line ${line}: a ${label(type).toLowerCase()} named "${name}" already exists.`); }
        const balance = blank(r.balance) ? 0 : Number(r.balance);
        if (!Number.isFinite(balance) || Math.abs(balance) > 1e13) problems.push(`Line ${line}: the old balance "${String(r.balance).slice(0, 30)}" is not a number.`);
        const limit = blank(r.creditLimit) ? 0 : Number(r.creditLimit);
        if (type === 'CUSTOMER' && (!Number.isFinite(limit) || limit < 0 || limit > 1e13)) problems.push(`Line ${line}: the credit limit "${String(r.creditLimit).slice(0, 30)}" is not a number.`);
        const g = String(r.group || '').toLowerCase();
        try {
            const data = readParty({ name, phone: r.phone, email: r.email, notes: r.notes, address: r.address, city: r.city, contactPerson: r.contactPerson,
                group: /whole|ہول/.test(g) ? 'WHOLESALE' : /vip/.test(g) ? 'VIP' : 'RETAIL', creditLimit: Number.isFinite(limit) ? Math.round(limit) : 0 }, type, true);
            todo.push({ line, data, balance: Number.isFinite(balance) ? Math.round(balance) : 0 });
        } catch (e) { problems.push(`Line ${line}: ${e.message}`); }
    });
    if (problems.length) throw new HttpError(400, problems.slice(0, 15).join(' ') + (problems.length > 15 ? ` … and ${problems.length - 15} more.` : ''));
    if (!todo.length) return res.json({ imported: 0, skipped });
    const n = await withTx(t, async tx => {
        for (const r of todo) {
            const p = await tx.party.create({ data: { ...r.data, tenantId: t, type } });
            if (r.balance > 0) await postOpening(tx, t, p, r.balance);
            else if (r.balance < 0) await ledger.post(tx, { tenantId: t, partyId: p.id, type: 'OPENING', refId: p.id, refNo: 'Opening balance', note: 'Opening balance (advance)',
                ...(type === 'VENDOR' ? { debit: -r.balance } : { credit: -r.balance }), date: p.createdAt });
        }
        return todo.length;
    }, { timeout: 180000 });
    const total = todo.reduce((a, r) => a + r.balance, 0);
    await audit(req, { action: 'parties.import', summary: `${n} ${label(type).toLowerCase()}(s) imported from a file, opening ${type === 'VENDOR' ? 'payable' : 'receivable'} ${rs(total)}${skipped ? `, ${skipped} already in HisabPro skipped` : ''}` });
    res.json({ imported: n, skipped });
});

// ── list (POS search uses ?type=CUSTOMER&q=) ──
router.get('/', READ, async (req, res) => {
    const type = typeOf(req.query.type) || undefined;
    const q = str(req.query.q, 100);
    const list = await listParties(req.user.tenantId, { type, q, take: q ? 200 : 5000 });
    res.json(list.filter(p => may(req, p.type, true)).map(p => hideBalance(req, p)));
});

// KPI figures of the Customers / Vendors screens
router.get('/stats', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const type = typeOf(req.query.type) || 'CUSTOMER';
    typed(req, type);
    const list = await listParties(t, { type });
    const outstanding = list.reduce((s, p) => s + Math.max(p.balance, 0), 0);
    if (type === 'CUSTOMER') return res.json(seesBalance(req, type) ? { total: list.length, receivables: outstanding, overLimit: list.filter(p => p.overLimit).length } : { total: list.length, receivables: null, overLimit: null });
    const loc = await settings.get(t, 'localization');
    const month = dates.range('month', { tz: loc.timezone });
    res.json({ total: list.length, payables: outstanding, recentInwards: list.filter(p => new Date(p.createdAt) >= month.from).length });
});

router.get('/:id', async (req, res, next) => {
    const p = await findParty(req.user.tenantId, req.params.id);
    if (!may(req, p.type, true)) return next(deny());
    const balance = await ledger.balance(req.user.tenantId, p.id, p.type === 'VENDOR');
    res.json(hideBalance(req, { ...view(p, balance), openingBalance: await openingOf(req.user.tenantId, p) }));
});

router.post('/', CREATE, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const type = typeOf(b.type) || 'CUSTOMER';
    const full = Perms.has(req.user, KEY[type]); // a cashier's quick-add cannot set balances or limits
    const data = readParty(b, type, full);
    // an opening balance is an udhaar-ledger entry (customers)
    const opening = full && seesBalance(req, type) ? openingIn(b.openingBalance, type === 'VENDOR' ? 'Opening payable' : 'Opening receivable') : 0;
    await assertNameFree(t, type, data.name);
    const party = await withTx(t, async tx => {
        const p = await tx.party.create({ data: { ...data, tenantId: t, type } });
        if (opening) await postOpening(tx, t, p, opening);
        return p;
    });
    await audit(req, { action: 'parties.create', summary: `${label(type)} "${party.name}" added${opening ? ` with opening ${opening < 0 ? 'advance' : type === 'VENDOR' ? 'payable' : 'receivable'} ${rs(Math.abs(opening))}` : ''}` });
    res.json(hideBalance(req, view(party, opening)));
});

router.put('/:id', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const cur = await findParty(t, req.params.id);
    typed(req, cur.type);
    const b = { ...view(cur), ...(req.body || {}) };
    const data = readParty(b, cur.type, true);
    if (cur.type === 'VENDOR') delete data.creditLimit;
    await assertNameFree(t, cur.type, data.name, cur.id);
    const before = await openingOf(t, cur);
    const opening = req.body && req.body.openingBalance !== undefined && req.body.openingBalance !== null && seesBalance(req, cur.type) ? openingIn(req.body.openingBalance, 'Opening balance') : before;
    await withTx(t, async tx => {
        await tx.party.update({ where: { id: cur.id }, data });
        if (opening !== before) {
            // corrections are new rows: the old opening entry is marked deleted and a new one written
            await tx.ledgerEntry.updateMany({ where: { tenantId: t, partyId: cur.id, type: 'OPENING', deletedAt: null }, data: { deletedAt: new Date() } });
            if (opening) await postOpening(tx, t, cur, opening);
        }
    });
    const changes = ['name', 'phone', 'email', 'group', 'creditLimit', 'paymentTerms'].filter(k => data[k] !== undefined && String(cur[k]) !== String(data[k]));
    await audit(req, { action: 'parties.update', summary: `${label(cur.type)} "${cur.name}" changed${changes.length ? ': ' + changes.join(', ') : ''}${opening !== before ? `; opening balance ${rs(before)} → ${rs(opening)}` : ''}` });
    const balance = await ledger.balance(t, cur.id, cur.type === 'VENDOR');
    res.json(hideBalance(req, view(await findParty(t, cur.id), balance)));
});

router.delete('/:id', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const cur = await findParty(t, req.params.id);
    typed(req, cur.type);
    // checked under the client's lock, so a sale or payment saved at the same moment cannot slip past the zero check
    await withTx(t, async tx => {
        const balance = await ledger.balance(t, cur.id, cur.type === 'VENDOR', tx);
        if (balance !== 0) throw new HttpError(400, `"${cur.name}" still has a balance of ${rs(balance)}. Settle it to zero before deleting.`);
        // a pending cheque would post to the khata of a deleted party when it clears
        const pending = await tx.cheque.count({ where: { tenantId: t, partyId: cur.id, status: 'PENDING', deletedAt: null } });
        if (pending) throw new HttpError(400, `"${cur.name}" has ${pending} pending cheque(s). Clear, bounce or cancel them before deleting.`);
        await tx.party.update({ where: { id: cur.id }, data: { deletedAt: new Date() } });
    });
    await audit(req, { action: 'parties.delete', summary: `${label(cur.type)} "${cur.name}" deleted (the khata history is kept)` });
    res.json({ ok: true });
});

// statement: every khata entry with the running balance
router.get('/:id/ledger', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const p = await findParty(t, req.params.id);
    typed(req, p.type);
    if (!seesBalance(req, p.type)) throw new HttpError(403, 'A customer\'s khata needs "Udhar ledger & customer balances". Ask the shop owner.');
    const entries = await ledger.statement(t, p);
    // how each payment was made (cash / bank / wallet / cheque) and which entries have photos (phone app)
    const refIds = [...new Set(entries.map(e => e.refId).filter(Boolean))];
    const [pays, photos] = await Promise.all([
        refIds.length ? prisma.payment.findMany({ where: { tenantId: t, id: { in: refIds } }, select: { id: true, method: true, reference: true, accountId: true } }) : [],
        prisma.attachment ? prisma.attachment.findMany({ where: { tenantId: t, deletedAt: null, refId: { in: [...refIds, ...entries.map(e => e.id)] } }, select: { id: true, refId: true, kind: true } }) : [],
    ]);
    const payOf = Object.fromEntries(pays.map(x => [x.id, x]));
    for (const e of entries) {
        const pay = e.refId && payOf[e.refId];
        if (pay) { e.method = pay.method; e.reference = pay.reference; e.paymentId = pay.id; }
        e.photos = photos.filter(a => a.refId === e.id || (e.refId && a.refId === e.refId)).map(a => ({ id: a.id, kind: a.kind }));
    }
    const totals = entries.reduce((s, e) => ({ debit: s.debit + e.debit, credit: s.credit + e.credit }), { debit: 0, credit: 0 });
    res.json({ party: view(p, entries.length ? entries[entries.length - 1].balance : 0), entries, totals, balance: entries.length ? entries[entries.length - 1].balance : 0 });
});

module.exports = { router, mount: '/api/parties', listParties, partyView: view, TERMS };
