// Reports added for the shops' requirements of December 2026: Inactive Customers (with follow-ups), Best Selling
// Products and User-wise Sales. Same rules as every other report (src/services/reports.js): a period is the shop's days
// in its time zone, money is paisa, and a cancelled bill (deletedAt set) is out of every total — it is only listed, as
// cancelled. Everything here also runs on the Windows app (SQLite): plain Prisma queries, no SQL of one database only.
const express = require('express');
const { prisma } = require('../db');
const { N } = require('../lib/money');
const { HttpError, str, oneOf, date } = require('../lib/http');
const { authenticate, can } = require('../auth');
const dates = require('../lib/dates');
const reports = require('../services/reports');
const stock = require('../services/stock');
const syncState = require('../sync/state');
const Calc = require('../../public/js/shared/calc');
const Perms = require('../../public/js/shared/permissions');

const router = express.Router();
// only this file's paths: the other /api/reports requests go on to reports.js, which signs them in itself
router.use(['/inactive-customers', '/followups', '/best-sellers', '/user-sales'], authenticate);

const DAY = 86400000;
const within = r => ({ gte: r.from, lt: r.to });
const rangeView = r => ({ preset: r.preset, fromDay: r.fromDay, toDay: r.toDay, days: r.days.length });
const chunks = (list, n = 500) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };
const costOf = (cost, baseQty) => Calc.round(N(cost) * (Number(baseQty) || 0));
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const seesCost = req => Perms.has(req.user, 'cost.view');

// ═════════════ Inactive / Lost Customers ═════════════
// A customer's visits are their bills; the last visit is their latest bill. Inactive = no bill for `days` days (or, when
// asked, a customer older than that who never bought at all). Follow-ups (call, WhatsApp, visit, note) are kept per
// customer so the shop sees who was already contacted and who is due again.
const CUSTOMERS = can('reports.view', 'parties.manage');
const KINDS = ['CALL', 'WHATSAPP', 'SMS', 'VISIT', 'NOTE'];

router.get('/inactive-customers', CUSTOMERS, async (req, res) => {
    const t = req.user.tenantId;
    const days = Math.min(3650, Math.max(1, Math.round(Number(req.query.days) || 30)));
    const includeNever = ['1', 'true'].includes(String(req.query.never || ''));
    const now = new Date(), cutoff = new Date(now.getTime() - days * DAY);
    const [customers, stats] = await Promise.all([
        prisma.party.findMany({ where: { tenantId: t, type: 'CUSTOMER', deletedAt: null }, select: { id: true, name: true, phone: true, group: true, city: true, active: true, createdAt: true } }),
        prisma.sale.groupBy({ by: ['customerId'], where: { tenantId: t, deletedAt: null, customerId: { not: null } }, _count: { _all: true }, _max: { date: true }, _sum: { total: true } }),
    ]);
    const S = new Map(stats.map(s => [s.customerId, s]));
    const lapsed = customers.filter(c => {
        const s = S.get(c.id);
        if (s && s._max.date) return new Date(s._max.date) < cutoff;
        return includeNever && new Date(c.createdAt) < cutoff; // a customer added today is not lost yet
    });
    // the amount of each one's last bill: their bills on their last day, the latest of them
    const last = new Map();
    const visited = lapsed.filter(c => S.get(c.id));
    for (const part of chunks(visited)) {
        const rows = await prisma.sale.findMany({
            where: { tenantId: t, deletedAt: null, customerId: { in: part.map(c => c.id) }, date: { in: [...new Set(part.map(c => +new Date(S.get(c.id)._max.date)))].map(x => new Date(x)) } },
            select: { customerId: true, date: true, total: true, number: true, createdAt: true }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        });
        for (const s of rows) if (!last.has(s.customerId) && +new Date(s.date) === +new Date(S.get(s.customerId)._max.date)) last.set(s.customerId, s);
    }
    const fu = new Map();
    for (const part of chunks(lapsed.map(c => c.id))) {
        const rows = await prisma.followUp.findMany({ where: { tenantId: t, deletedAt: null, partyId: { in: part } }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], select: { partyId: true, kind: true, note: true, status: true, nextDate: true, date: true, userName: true } });
        for (const f of rows) { if (!fu.has(f.partyId)) fu.set(f.partyId, []); fu.get(f.partyId).push(f); }
    }
    const loc = await reports.rangeFor(t, { preset: 'today' });
    const endOfToday = loc.to;
    const rows = lapsed.map(c => {
        const s = S.get(c.id), l = last.get(c.id), list = fu.get(c.id) || [];
        const lastVisit = s ? s._max.date : null;
        const open = list.filter(f => f.status === 'OPEN' && f.nextDate).sort((a, b) => new Date(a.nextDate) - new Date(b.nextDate));
        const latest = list[0] || null;
        return {
            id: c.id, name: c.name, phone: c.phone, group: c.group, city: c.city, active: c.active,
            visits: s ? s._count._all : 0, spent: s ? N(s._sum.total) : 0, lastVisit, lastAmount: l ? N(l.total) : 0, lastBill: l ? l.number : '',
            daysSince: lastVisit ? Math.floor((now - new Date(lastVisit)) / DAY) : null,
            followUps: list.length,
            lastFollowUp: latest ? { date: latest.date, kind: latest.kind, note: latest.note, status: latest.status, userName: latest.userName } : null,
            // contacted after their last visit (so the shop already did something since they stopped coming)
            contacted: !!(latest && (!lastVisit || new Date(latest.date) > new Date(lastVisit))),
            nextDate: open.length ? open[0].nextDate : null,
            due: open.some(f => new Date(f.nextDate) < endOfToday),
        };
    }).sort((a, b) => (a.daysSince === null) - (b.daysSince === null) || (a.daysSince ?? 0) - (b.daysSince ?? 0) || b.spent - a.spent);
    res.json({
        days, includeNever, asOf: now,
        totals: { customers: rows.length, neverVisited: rows.filter(r => !r.visits).length, contacted: rows.filter(r => r.contacted).length, due: rows.filter(r => r.due).length, lifetime: rows.reduce((a, r) => a + r.spent, 0), all: customers.length },
        groups: [...new Set(customers.map(c => c.group).filter(Boolean))].sort(),
        cities: [...new Set(customers.map(c => (c.city || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
        rows,
    });
});

const followUpView = f => ({ id: f.id, partyId: f.partyId, kind: f.kind, note: f.note, status: f.status, nextDate: f.nextDate, date: f.date, userName: f.userName });
async function customerOf(t, id) {
    const p = await prisma.party.findFirst({ where: { id: str(id, 60), tenantId: t, type: 'CUSTOMER', deletedAt: null }, select: { id: true, name: true } });
    if (!p) throw new HttpError(404, 'Customer not found.');
    return p;
}
router.get('/followups', CUSTOMERS, async (req, res) => {
    const t = req.user.tenantId;
    const p = await customerOf(t, req.query.partyId);
    const list = await prisma.followUp.findMany({ where: { tenantId: t, deletedAt: null, partyId: p.id }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 200 });
    res.json(list.map(followUpView));
});
router.post('/followups', CUSTOMERS, async (req, res) => {
    const t = req.user.tenantId, b = req.body || {};
    const p = await customerOf(t, b.partyId);
    const kind = oneOf(String(b.kind || 'NOTE').toUpperCase(), KINDS, 'Follow-up type');
    const note = str(b.note, 500);
    const nextDate = b.nextDate ? date(b.nextDate) : null;
    if (!note && !nextDate && kind === 'NOTE') throw new HttpError(400, 'Write a note or choose the next follow-up date.');
    const f = await prisma.followUp.create({ data: { tenantId: t, partyId: p.id, kind, note, nextDate, status: nextDate ? 'OPEN' : (b.status === 'OPEN' ? 'OPEN' : 'DONE'), userId: req.user.id, userName: req.user.name || req.user.email } });
    // a follow-up done now closes the earlier ones still waiting for this customer
    if (f.status === 'DONE' || nextDate) await prisma.followUp.updateMany({ where: { tenantId: t, partyId: p.id, deletedAt: null, status: 'OPEN', id: { not: f.id } }, data: { status: 'DONE', updatedAt: new Date() } });
    res.json(followUpView(f));
});
router.patch('/followups/:id', CUSTOMERS, async (req, res) => {
    const t = req.user.tenantId, b = req.body || {};
    const cur = await prisma.followUp.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!cur) throw new HttpError(404, 'Follow-up not found.');
    const data = { updatedAt: new Date() };
    if (b.status !== undefined) data.status = oneOf(String(b.status).toUpperCase(), ['OPEN', 'DONE'], 'Status');
    if (b.note !== undefined) data.note = str(b.note, 500);
    if (b.nextDate !== undefined) data.nextDate = b.nextDate ? date(b.nextDate) : null;
    res.json(followUpView(await prisma.followUp.update({ where: { id: cur.id }, data })));
});

// ═════════════ Best Selling Products ═════════════
// The products sold most in the period (quantity in base units, after returns), ranked by quantity or by sales amount
// (net, without tax, as on every other report), with their picture, category, stock now, and the profit (cost.view only).
router.get('/best-sellers', can('reports.view'), async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const by = req.query.sort === 'amount' ? 'revenue' : 'qty';
    const limit = ['10', '25', '50', '100'].includes(String(req.query.limit)) ? Number(req.query.limit) : String(req.query.limit) === 'all' ? 0 : 50;
    const cost = seesCost(req);
    const sold = (await reports.productSales(t, r)).filter(x => x.qty > 0 || x.revenue > 0);
    sold.sort((a, b) => b[by] - a[by] || b[by === 'qty' ? 'revenue' : 'qty'] - a[by === 'qty' ? 'revenue' : 'qty'] || a.name.localeCompare(b.name));
    const list = limit ? sold.slice(0, limit) : sold;
    const ids = list.map(x => x.productId);
    const products = [];
    for (const part of chunks(ids)) products.push(...await prisma.product.findMany({ where: { tenantId: t, id: { in: part } }, select: { id: true, name: true, imageUrl: true, variantLabel: true, flavorId: true, parentId: true, type: true } }));
    const P = new Map(products.map(p => [p.id, p]));
    const [levels, flavors] = await Promise.all([
        ids.length ? stock.levels(t, ids) : {},
        prisma.flavor ? prisma.flavor.findMany({ where: { tenantId: t }, select: { id: true, name: true } }) : [],
    ]);
    const F = new Map(flavors.map(f => [f.id, f.name]));
    const revenue = sold.reduce((a, x) => a + x.revenue, 0);
    const rows = list.map((x, i) => {
        const p = P.get(x.productId) || {};
        return {
            rank: i + 1, productId: x.productId, name: p.name || x.name, sku: x.sku, category: x.category || 'Other', unit: x.unit,
            // pictures of the first 100 only: a shop's photos are up to 60 KB each
            image: i < 100 ? p.imageUrl || '' : '', variant: p.variantLabel || '', flavor: (p.flavorId && F.get(p.flavorId)) || '',
            qty: x.qty, soldQty: x.soldQty, returnedQty: x.returnedQty, revenue: x.revenue, share: pct(x.revenue, revenue), avgPrice: x.avgPrice,
            stock: p.type === 'SERVICE' ? null : levels[x.productId] || 0,
            ...(cost ? { cogs: x.cogs, profit: x.netProfit, margin: x.margin } : {}),
        };
    });
    res.json({
        range: rangeView(r), sort: by === 'qty' ? 'qty' : 'amount', limit: limit || 'all', seesCost: cost,
        totals: { products: sold.length, units: Calc.q3(sold.reduce((a, x) => a + x.qty, 0)), revenue, ...(cost ? { profit: sold.reduce((a, x) => a + x.netProfit, 0) } : {}) },
        rows,
    });
});

// ═════════════ User-wise Sales ═════════════
// Every bill carries the user who made it (cashierId) and the PC it was made on (deviceId; none = the web / phone).
// The admin (sales.view) sees every user; anyone else only their own figures. Refunds are the returns a user gave.
const USER_SALES = can('sales.create', 'sales.view', 'reports.view');
const allUsers = req => Perms.has(req.user, 'sales.view');
// a deleted bill (the owner's Delete, status DELETED) is on no list, the Cancelled one included
const isCancelled = { status: { not: 'DELETED' }, OR: [{ status: 'CANCELLED' }, { NOT: { cancelledAt: null } }] };

function filters(req, r) {
    const deviceId = str(req.query.deviceId, 60);
    const where = { tenantId: req.user.tenantId, date: within(r) };
    if (deviceId) where.deviceId = deviceId === 'WEB' ? null : deviceId;
    return { where, deviceId };
}
// the PCs / terminals: names from the Device table in the cloud; on a PC, this PC by name and the others by "PC"
async function terminalNames(t) {
    const names = new Map();
    if (prisma.device) for (const d of await prisma.device.findMany({ where: { tenantId: t }, select: { id: true, name: true, code: true } })) names.set(d.id, `${d.name}${d.code ? ` (${d.code})` : ''}`);
    const me = syncState.get().device;
    if (me) names.set(me.id, `${me.name || 'This PC'} (${'This PC'})`);
    return names;
}
const terminalLabel = (names, id) => (id ? names.get(id) || 'Another PC' : 'Web / phone');
async function userNames(t) {
    const users = await prisma.user.findMany({ where: { tenantId: t }, select: { id: true, name: true, email: true, role: true, active: true, deletedAt: true } });
    return new Map(users.map(u => [u.id, u]));
}
const blank = () => ({ bills: 0, gross: 0, discount: 0, tax: 0, sales: 0, cash: 0, card: 0, bank: 0, credit: 0, paid: 0, roundOff: 0, cancelledCount: 0, cancelledAmount: 0, editedBills: 0, edits: 0, refundsCount: 0, refunds: 0, net: 0 });
const METHOD_KEY = { CASH: 'cash', CARD: 'card', BANK: 'bank' };

router.get('/user-sales', USER_SALES, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const all = allUsers(req);
    const { where, deviceId } = filters(req, r);
    if (!all) where.cashierId = req.user.id;
    const own = all ? {} : { userId: req.user.id };
    const [sold, edited, cancelled, revs, rets, names, terms, users] = await Promise.all([
        prisma.sale.groupBy({ by: ['cashierId', 'cashierName'], where: { ...where, deletedAt: null }, _count: { _all: true }, _sum: { subtotal: true, discount: true, tax: true, total: true, due: true, paid: true, roundOff: true } }),
        prisma.sale.groupBy({ by: ['cashierId'], where: { ...where, deletedAt: null, revision: { gt: 0 } }, _count: { _all: true } }),
        prisma.sale.groupBy({ by: ['cashierId'], where: { ...where, NOT: { deletedAt: null }, ...isCancelled }, _count: { _all: true }, _sum: { total: true } }),
        prisma.saleRevision.groupBy({ by: ['userId'], where: { tenantId: t, deletedAt: null, createdAt: within(r), ...own, ...(deviceId ? { deviceId: deviceId === 'WEB' ? null : deviceId } : {}) }, _count: { _all: true } }),
        prisma.saleReturn.groupBy({ by: ['userId'], where: { tenantId: t, deletedAt: null, date: within(r), ...own }, _count: { _all: true }, _sum: { total: true } }),
        terminalNames(t),
        prisma.sale.groupBy({ by: ['deviceId'], where: { ...where, deletedAt: null }, _count: { _all: true }, _sum: { total: true } }),
        userNames(t),
    ]);
    const rows = new Map();
    const row = (id, name) => {
        const k = id || '';
        if (!rows.has(k)) { const u = id && users.get(id); rows.set(k, { id: id || null, name: (u && (u.name || u.email)) || name || 'Unknown user', role: u ? u.role : '', removed: !!(u && (u.deletedAt || !u.active)), ...blank() }); }
        return rows.get(k);
    };
    for (const g of sold) {
        const o = row(g.cashierId, g.cashierName);
        o.bills += g._count._all; o.gross += N(g._sum.subtotal); o.discount += N(g._sum.discount); o.tax += N(g._sum.tax); o.sales += N(g._sum.total);
        o.credit += N(g._sum.due); o.paid += N(g._sum.paid); o.roundOff += N(g._sum.roundOff);
    }
    for (const g of edited) row(g.cashierId).editedBills += g._count._all;
    for (const g of cancelled) { const o = row(g.cashierId); o.cancelledCount += g._count._all; o.cancelledAmount += N(g._sum.total); }
    for (const g of revs) row(g.userId).edits += g._count._all;
    for (const g of rets) { const o = row(g.userId); o.refundsCount += g._count._all; o.refunds += N(g._sum.total); }
    // how each user's bills were paid (cash / card / online); udhaar = what was left due on the bill
    await Promise.all([...rows.values()].filter(o => o.bills).map(async o => {
        const pays = await prisma.salePayment.groupBy({ by: ['method'], where: { tenantId: t, deletedAt: null, sale: { is: { ...where, deletedAt: null, cashierId: o.id } } }, _sum: { amount: true } });
        for (const p of pays) o[METHOD_KEY[p.method] || 'bank'] += N(p._sum.amount);
    }));
    const list = [...rows.values()].map(o => ({ ...o, net: o.sales - o.refunds })).sort((a, b) => b.sales - a.sales || a.name.localeCompare(b.name));
    const totals = blank();
    for (const o of list) for (const k of Object.keys(totals)) totals[k] += o[k];
    totals.users = list.filter(o => o.bills || o.cancelledCount || o.refundsCount || o.edits).length;
    res.json({
        range: rangeView(r), all, seesCost: seesCost(req), canExport: Perms.has(req.user, 'data.export'),
        users: list, totals,
        terminals: terms.map(g => ({ id: g.deviceId || 'WEB', label: terminalLabel(names, g.deviceId), bills: g._count._all, sales: N(g._sum.total) })).sort((a, b) => b.sales - a.sales),
        // the choices for the filters
        userOptions: all ? [...users.values()].filter(u => u.role !== 'SUPER_ADMIN').map(u => ({ id: u.id, name: u.name || u.email, removed: !!(u.deletedAt || !u.active) })).sort((a, b) => a.name.localeCompare(b.name)) : [{ id: req.user.id, name: req.user.name || req.user.email }],
        terminalOptions: [{ id: 'WEB', label: 'Web / phone' }, ...[...names.entries()].map(([id, label]) => ({ id, label }))],
    });
});

// one bill as it was (SaleRevision before / after JSON, written by the POS): the lines and totals, whatever the shape
function snapshot(json) {
    let o;
    try { o = typeof json === 'string' ? JSON.parse(json || 'null') : json; } catch { return null; }
    if (!o || typeof o !== 'object') return null;
    const s = o.sale && typeof o.sale === 'object' ? { ...o.sale, items: o.items || o.sale.items, payments: o.payments || o.sale.payments } : o;
    const items = (Array.isArray(s.items) ? s.items : Array.isArray(s.lines) ? s.lines : []).filter(i => i && !i.deletedAt).map(i => ({
        name: i.variantLabel && !String(i.name || '').includes(i.variantLabel) ? `${i.name} (${i.variantLabel})` : String(i.name || ''),
        qty: Number(i.qty) || 0, unit: i.unitName || '', price: N(i.price || 0), discount: N(i.discount || 0), total: N(i.total || 0),
    }));
    return {
        customerName: s.customerName || '', items,
        subtotal: N(s.subtotal || 0), discount: N(s.discount || 0), tax: N(s.tax || 0), roundOff: N(s.roundOff || 0), total: N(s.total || 0), paid: N(s.paid || 0), due: N(s.due || 0),
        payments: (Array.isArray(s.payments) ? s.payments : []).filter(p => p && !p.deletedAt).map(p => ({ method: p.method, amount: N(p.amount || 0) })),
    };
}

router.get('/user-sales/:userId', USER_SALES, async (req, res) => {
    const t = req.user.tenantId;
    const userId = str(req.params.userId, 60);
    if (!allUsers(req) && userId !== req.user.id) throw new HttpError(403, 'You can only see your own sales.');
    const r = await reports.rangeFor(t, req.query);
    const { where } = filters(req, r);
    // ALL: every user's bills (the admin's invoice-number search); NONE: bills made without a signed-in user
    if (userId !== 'ALL') where.cashierId = userId === 'NONE' ? null : userId;
    const q = str(req.query.q, 60).toLowerCase();
    const [users, names] = await Promise.all([userNames(t), terminalNames(t)]);
    const u = users.get(userId);
    const LIMIT = 5000;
    let bills = await prisma.sale.findMany({
        where: { ...where, OR: [{ deletedAt: null }, isCancelled] }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: LIMIT,
        select: { id: true, number: true, date: true, customerName: true, itemsCount: true, subtotal: true, discount: true, tax: true, total: true, paid: true, due: true, roundOff: true, status: true, mode: true, revision: true, editedAt: true, cancelledAt: true, cancelledBy: true, cancelReason: true, approvedBy: true, deviceId: true, costTotal: true, returnedTotal: true, deletedAt: true, cashierName: true },
    });
    const more = bills.length === LIMIT;
    if (q) bills = bills.filter(b => b.number.toLowerCase().includes(q) || String(b.customerName || '').toLowerCase().includes(q));
    const live = bills.filter(b => !b.deletedAt), ids = live.map(b => b.id);
    const pays = new Map(), retBy = new Map();
    const items = [], retItems = [];
    for (const part of chunks(ids)) {
        const [p, it, ri] = await Promise.all([
            prisma.salePayment.findMany({ where: { tenantId: t, deletedAt: null, saleId: { in: part } }, select: { saleId: true, method: true, amount: true } }),
            prisma.saleItem.findMany({ where: { tenantId: t, deletedAt: null, saleId: { in: part } }, select: { productId: true, name: true, variantLabel: true, baseQty: true, total: true, tax: true, cost: true } }),
            prisma.saleReturnItem.findMany({ where: { tenantId: t, deletedAt: null, ret: { is: { deletedAt: null, saleId: { in: part } } } }, select: { productId: true, baseQty: true, total: true, tax: true, cost: true, restock: true, ret: { select: { saleId: true } } } }),
        ]);
        for (const x of p) { if (!pays.has(x.saleId)) pays.set(x.saleId, []); pays.get(x.saleId).push({ method: x.method, amount: N(x.amount) }); }
        items.push(...it); retItems.push(...ri);
    }
    for (const x of retItems) { const o = retBy.get(x.ret.saleId) || { revenue: 0, cost: 0 }; o.revenue += N(x.total) - N(x.tax); if (x.restock) o.cost += costOf(x.cost, x.baseQty); retBy.set(x.ret.saleId, o); }
    const [refunds, revisions] = await Promise.all([
        prisma.saleReturn.findMany({ where: { tenantId: t, deletedAt: null, date: within(r), ...(userId === 'ALL' ? {} : { userId: userId === 'NONE' ? null : userId }) }, orderBy: { date: 'desc' }, take: 1000, select: { id: true, number: true, date: true, saleNumber: true, customerName: true, total: true, refundMethod: true, reason: true } }),
        (async () => {
            const editedIds = bills.filter(b => b.revision > 0).map(b => b.id), out = [];
            for (const part of chunks(editedIds)) out.push(...await prisma.saleRevision.findMany({ where: { tenantId: t, deletedAt: null, saleId: { in: part } }, orderBy: [{ revision: 'asc' }, { createdAt: 'asc' }] }));
            return out;
        })(),
    ]);
    const cost = seesCost(req);
    const totals = blank();
    const tz = r.tz;
    const daily = new Map();
    let revenue = 0, cogs = 0;
    const billRows = bills.map(b => {
        const cancelled = !!b.deletedAt;
        const pay = pays.get(b.id) || [];
        if (!cancelled) {
            totals.bills++; totals.gross += N(b.subtotal); totals.discount += N(b.discount); totals.tax += N(b.tax); totals.sales += N(b.total);
            totals.credit += N(b.due); totals.paid += N(b.paid); totals.roundOff += N(b.roundOff);
            for (const p of pay) totals[METHOD_KEY[p.method] || 'bank'] += p.amount;
            if (b.revision > 0) totals.editedBills++;
            const ret = retBy.get(b.id) || { revenue: 0, cost: 0 };
            revenue += N(b.total) - N(b.tax) - ret.revenue; cogs += N(b.costTotal) - ret.cost;
            const k = dates.ymd(b.date, tz);
            const d = daily.get(k) || { day: k, bills: 0, sales: 0, discount: 0, credit: 0 };
            d.bills++; d.sales += N(b.total); d.discount += N(b.discount); d.credit += N(b.due);
            daily.set(k, d);
        } else { totals.cancelledCount++; totals.cancelledAmount += N(b.total); }
        return {
            id: b.id, number: b.number, date: b.date, customerName: b.customerName, items: b.itemsCount, gross: N(b.subtotal), discount: N(b.discount), tax: N(b.tax), roundOff: N(b.roundOff),
            total: N(b.total), paid: N(b.paid), due: N(b.due), returned: N(b.returnedTotal), mode: b.mode, status: cancelled ? 'CANCELLED' : b.status,
            methods: [...new Set(pay.map(p => p.method))], revision: b.revision, editedAt: b.editedAt,
            cancelledAt: b.cancelledAt || (cancelled ? b.deletedAt : null), cancelledBy: b.cancelledBy, cancelReason: b.cancelReason, approvedBy: b.approvedBy,
            terminal: terminalLabel(names, b.deviceId), user: b.cashierName,
        };
    });
    totals.edits = revisions.length;
    totals.refundsCount = refunds.length; totals.refunds = refunds.reduce((a, x) => a + N(x.total), 0);
    totals.net = totals.sales - totals.refunds;
    // product-wise: what this user sold (base units), less what came back on their bills
    const prod = new Map();
    for (const i of items) {
        const o = prod.get(i.productId) || { productId: i.productId, name: i.variantLabel && !i.name.includes(i.variantLabel) ? `${i.name} (${i.variantLabel})` : i.name, qty: 0, revenue: 0, cogs: 0 };
        o.qty += Number(i.baseQty) || 0; o.revenue += N(i.total) - N(i.tax); o.cogs += costOf(i.cost, i.baseQty); prod.set(i.productId, o);
    }
    for (const i of retItems) { const o = prod.get(i.productId); if (!o) continue; o.qty -= Number(i.baseQty) || 0; o.revenue -= N(i.total) - N(i.tax); if (i.restock) o.cogs -= costOf(i.cost, i.baseQty); }
    const products = [...prod.values()].map(o => ({ productId: o.productId, name: o.name, qty: Calc.q3(o.qty), revenue: o.revenue, ...(cost ? { profit: o.revenue - o.cogs, margin: pct(o.revenue - o.cogs, o.revenue) } : {}) }))
        .filter(o => o.qty || o.revenue).sort((a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name));
    res.json({
        range: rangeView(r), seesCost: cost, canExport: Perms.has(req.user, 'data.export'), more,
        user: { id: userId === 'NONE' ? null : userId, name: (u && (u.name || u.email)) || (bills[0] && bills[0].cashierName) || 'Unknown user', role: u ? u.role : '' },
        totals: { ...totals, ...(cost ? { revenue, cogs, profit: revenue - cogs, margin: pct(revenue - cogs, revenue) } : {}) },
        bills: billRows.filter(b => b.status !== 'CANCELLED'),
        cancelled: billRows.filter(b => b.status === 'CANCELLED'),
        edited: billRows.filter(b => b.revision > 0 && b.status !== 'CANCELLED').map(b => ({
            ...b,
            revisions: revisions.filter(x => x.saleId === b.id).map(x => ({ revision: x.revision, date: x.createdAt, userName: x.userName, approvedBy: x.approvedBy, reason: x.reason, before: snapshot(x.before), after: x.after ? snapshot(x.after) : null })),
        })),
        refunds: refunds.map(x => ({ id: x.id, number: x.number, date: x.date, saleNumber: x.saleNumber, customerName: x.customerName, total: N(x.total), refundMethod: x.refundMethod, reason: x.reason })),
        daily: [...daily.values()].sort((a, b) => (a.day < b.day ? 1 : -1)),
        products,
    });
});

module.exports = { router, mount: '/api/reports', snapshot };
