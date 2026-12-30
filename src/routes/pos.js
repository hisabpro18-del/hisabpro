// POS: what the cashier screen needs, sales (one transaction: stock, payments, khata, serials), held carts, returns.
const express = require('express');
const { prisma, withTx, ci } = require('../db');
const { HttpError, str, need, num, bool, oneOf } = require('../lib/http');
const { B, N, paisa } = require('../lib/money');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const stock = require('../services/stock');
const ledger = require('../services/ledger');
const treasury = require('../services/treasury');
const numbering = require('../services/numbering');
const settings = require('../services/settings');
const state = require('../sync/state');
const config = require('../config');
const dates = require('../lib/dates');
const Calc = require('../../public/js/shared/calc');
const Perms = require('../../public/js/shared/permissions');
const { approve } = require('./approvals');

const router = express.Router();
router.use(authenticate);

const SELL = can('sales.create');
const VIEW = can('sales.view', 'sales.create', 'sales.delete');
// a return / refund: sales.delete, or a user who sells with the admin's password for that bill (REFUND approval)
const RETURN = can('sales.delete', 'sales.create');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// ── items typed on the bill (not in the product list) ──
// Every bill line belongs to a product, so each shop has one hidden SERVICE product for them: service = no stock, deleted =
// never listed anywhere. The line keeps the name and price typed at the counter. Made on first use; syncs like any product.
const customItemId = t => `custom-item-${t}`;
const isCustomItem = id => String(id || '').startsWith('custom-item-');
async function customItem(tx, t) {
    const id = customItemId(t);
    return (await tx.product.findFirst({ where: { id, tenantId: t } }))
        || tx.product.create({ data: { id, tenantId: t, type: 'SERVICE', name: 'Custom item', active: false, stockAlertOn: false, deletedAt: new Date() } });
}
const parseUnits = s => { try { return JSON.parse(s || '[]'); } catch { return []; } };
// a cashier (sales.create only) opens just their own sales; returns staff must open any sale to return it
// child rows of a sale, only this client's (a row pushed by another client's PC under this sale's id never shows)
const withLines = t => ({ items: { where: { tenantId: t } }, payments: { where: { tenantId: t } } });
const seesAllSales = u => Perms.has(u, 'sales.view') || Perms.has(u, 'sales.delete');

async function activeTaxes(tenantId, db = prisma) {
    return db.tax.findMany({ where: { tenantId, deletedAt: null, active: true }, orderBy: { createdAt: 'asc' } });
}

// ── what the POS screen loads once ──
router.get('/bootstrap', SELL, async (req, res) => {
    const t = req.user.tenantId;
    const [taxes, accounts, cats, all] = await Promise.all([
        activeTaxes(t),
        prisma.account.findMany({ where: { tenantId: t, deletedAt: null, active: true }, orderBy: [{ type: 'asc' }, { isDefault: 'desc' }, { name: 'asc' }] }),
        prisma.category.findMany({ where: { tenantId: t, deletedAt: null, active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
        settings.getAll(t),
    ]);
    res.json({
        taxes: taxes.map(x => ({ id: x.id, name: x.name, rate: x.rate, combine: x.combine, active: x.active })),
        defaultRate: Calc.effectiveRate(taxes),
        accounts: accounts.map(a => ({ id: a.id, name: a.name, type: a.type, isDefault: a.isDefault })),
        categories: cats.map(c => ({ id: c.id, name: c.name, parentId: c.parentId })),
        pos: all.pos, receipt: all.receipt, numbering: all.numbering, company: all.company,
        canOverrideLimit: Perms.has(req.user, 'parties.manage'),
        // what this user may do at the counter (the server checks each again)
        canSeeBalances: Perms.has(req.user, 'khata.view'), canEditSales: Perms.has(req.user, 'sales.edit'), canCancelSales: Perms.has(req.user, 'sales.cancel'),
        canSetCreditLimit: Perms.has(req.user, 'khata.view') || Perms.has(req.user, 'parties.manage'),
    });
});

// ── customers for credit sales (search + quick add) ──
router.get('/customers', can('sales.create', 'parties.manage'), async (req, res) => {
    const t = req.user.tenantId;
    const q = str(req.query.q, 80);
    const where = { tenantId: t, type: 'CUSTOMER', deletedAt: null, active: true };
    if (q) where.OR = [{ name: ci(q) }, { phone: { contains: q } }];
    const list = await prisma.party.findMany({ where, orderBy: { name: 'asc' }, take: 30 });
    // udhaar balances and credit limits are for those who may see the khata (a cashier picks the customer by name / phone)
    const seeKhata = Perms.has(req.user, 'khata.view');
    const bal = seeKhata ? await ledger.balances(t, { partyIds: list.map(p => p.id), type: 'CUSTOMER' }) : {};
    res.json(list.map(p => ({ id: p.id, name: p.name, phone: p.phone, address: p.address, city: p.city, group: p.group, notes: p.notes, ...(seeKhata ? { creditLimit: N(p.creditLimit), balance: bal[p.id] || 0 } : {}) })));
});
router.post('/customers', can('sales.create', 'parties.manage'), async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const name = need(b.name, 'Customer name', 120);
    const dupe = await prisma.party.findFirst({ where: { tenantId: t, type: 'CUSTOMER', deletedAt: null, name: ci(name) } });
    if (dupe && dupe.name.toLowerCase() === name.toLowerCase()) throw new HttpError(400, `A customer named "${dupe.name}" already exists.`);
    // a credit limit is udhaar policy: set only by those who manage customers or see the khata
    const limitOk = Perms.has(req.user, 'khata.view') || Perms.has(req.user, 'parties.manage');
    const p = await prisma.party.create({ data: { tenantId: t, type: 'CUSTOMER', name, phone: str(b.phone, 30), group: oneOf(b.group, ['RETAIL', 'WHOLESALE', 'VIP'], 'Group', 'RETAIL'), creditLimit: B(limitOk ? paisa(b.creditLimit, 'Credit limit') : 0) } });
    await audit(req, { action: 'party.create', summary: `Customer "${name}" added from the POS` });
    res.json({ id: p.id, name: p.name, phone: p.phone, address: '', city: '', group: p.group, notes: '', ...(Perms.has(req.user, 'khata.view') ? { creditLimit: N(p.creditLimit), balance: 0 } : {}) });
});

// the price this customer last paid for each product (wholesale shops quote "same rate as last time")
router.get('/customers/:id/last-prices', can('sales.create', 'parties.manage'), async (req, res) => {
    const t = req.user.tenantId;
    const sales = await prisma.sale.findMany({ where: { tenantId: t, customerId: req.params.id, deletedAt: null }, orderBy: { date: 'desc' }, take: 60, select: { id: true, date: true } });
    const items = sales.length ? await prisma.saleItem.findMany({ where: { tenantId: t, saleId: { in: sales.map(s => s.id) }, deletedAt: null } }) : [];
    const dateOf = Object.fromEntries(sales.map(s => [s.id, s.date]));
    const out = {};
    for (const it of items.sort((a, b) => dateOf[b.saleId] - dateOf[a.saleId])) {
        if (isCustomItem(it.productId)) continue; // typed items have no "last price": they are all different things
        const key = `${it.productId}:${it.unitId || ''}`;
        if (!out[key]) out[key] = { productId: it.productId, unitId: it.unitId, price: N(it.price), unitName: it.unitName, date: dateOf[it.saleId] };
    }
    res.json(Object.values(out));
});

// ── sale ──
// a sale as the screens get it; the cost figures (costTotal, each line's cost) only for those who may see cost and profit
function saleView(s, user) {
    const seeCost = !user || Perms.has(user, 'cost.view');
    const item = i => { const o = { ...i }; if (!seeCost) delete o.cost; return o; };
    const v = { ...s, items: (s.items || []).filter(i => !i.deletedAt).map(item), payments: (s.payments || []).filter(p => !p.deletedAt).map(p => ({ ...p })) };
    if (!seeCost) delete v.costTotal;
    return v;
}

// the bill a request describes, read and checked before the database is touched (new sale and bill edit share it)
function readBill(b) {
    const mode = oneOf(b.mode, ['WALKIN', 'CREDIT'], 'Customer mode', 'WALKIN');
    const priceMode = oneOf(b.priceMode, ['RETAIL', 'WHOLESALE'], 'Price mode', 'RETAIL');
    const items = Array.isArray(b.items) ? b.items.slice(0, 500) : [];
    if (!items.length) throw new HttpError(400, 'The cart is empty.');
    if (items.some(i => !i || typeof i !== 'object')) throw new HttpError(400, 'A cart line could not be read.');
    const payments = (Array.isArray(b.payments) ? b.payments : []).filter(p => p && typeof p === 'object').map(p => ({ method: oneOf(p.method, ['CASH', 'CARD', 'BANK'], 'Payment method'), amount: paisa(p.amount, 'Payment'), accountId: str(p.accountId, 60) || null })).filter(p => p.amount > 0);
    const discountType = oneOf(b.discountType, ['AMOUNT', 'PERCENT'], 'Discount type', 'AMOUNT');
    // AMOUNT discounts arrive in paisa from the POS; Calc.bill takes rupees for AMOUNT
    const discountValue = discountType === 'PERCENT' ? num(b.discountValue, 'Discount %', { max: 100 }) : paisa(b.discountValue, 'Discount') / 100;
    // Round off: the POS sends roundOff (its own figure, or true); the server works the amount out again from the total
    const round = b.roundOff === true || (b.roundOff !== undefined && b.roundOff !== null && b.roundOff !== false && b.roundOff !== '' && Number(b.roundOff) !== 0);
    return { mode, priceMode, items, payments, discountType, discountValue, round, customerId: b.customerId, customerName: b.customerName, note: b.note, overrideLimit: bool(b.overrideLimit) };
}

// a product's list price per sale unit for a price mode: wholesale when chosen and set, else the alternate unit's own price,
// else the base price ÷ the unit's factor (the price a line gets when no price is typed)
function listPrice(p, unitId, factor, mode) {
    const wholesale = mode === 'WHOLESALE' && p.wholesalePrice !== null && N(p.wholesalePrice) > 0;
    const base = wholesale ? N(p.wholesalePrice) : N(p.retailPrice);
    const alt = factor !== 1 ? parseUnits(p.altUnits).find(x => x.unitId === unitId) : null;
    return alt && alt.price && !wholesale ? Number(alt.price) : Math.round(base / factor * 10000) / 10000;
}

// everything a bill needs before it is written: its lines at their prices, the totals (with round off), what is paid and
// due, the udhaar customer (credit limit), stock and serial checks, and the discount limit (an admin approval above it).
// edit: the bill being changed (its stock, khata, money and serials were already given back, so they count as free here).
// A line carried over from it (same product and unit) keeps the bill's own name, cost, MRP and tax rate, so changing a
// note does not change the bill's profit or tax; a new line takes today's product data.
async function prepareBill(tx, t, req, d, { edit = null } = {}) {
    const all = await settings.getAll(t, tx);
    const oldItems = edit ? (edit.items || []).filter(i => !i.deletedAt) : [];
    if (d.items.some(i => i.custom === true)) await customItem(tx, t);
    const sent = d.items.map(i => (i.custom === true ? { ...i, productId: customItemId(t), unitId: null, serial: '' } : i));
    const ids = [...new Set([...sent.map(i => String(i.productId)), ...oldItems.map(i => i.productId)])];
    const products = await tx.product.findMany({ where: { tenantId: t, id: { in: ids } } });
    const byId = Object.fromEntries(products.map(p => [p.id, p]));
    const pool = {};
    for (const i of oldItems) (pool[`${i.productId}:${i.unitId || ''}`] = pool[`${i.productId}:${i.unitId || ''}`] || []).push(i);
    const lines = sent.map((it, i) => {
        const p = byId[it.productId];
        const custom = !!p && p.id === customItemId(t);
        if (!p || (p.deletedAt && !custom)) throw new HttpError(400, `Line ${i + 1}: that product no longer exists.`);
        if (p.type === 'VARIANT') throw new HttpError(400, `Line ${i + 1}: choose a colour/size/flavour of "${p.name}".`);
        const qty = Calc.q3(num(it.qty, `Line ${i + 1} quantity`, { min: 0.001, max: 1e7, allowEmpty: false }));
        let factor = 1, unitName = '', unitId = p.baseUnitId;
        if (it.unitId && it.unitId !== p.baseUnitId) {
            const u = parseUnits(p.altUnits).find(x => x.unitId === it.unitId);
            if (!u) throw new HttpError(400, `Line ${i + 1}: that unit is not set up for "${p.name}".`);
            factor = Number(u.factor) || 1; unitId = u.unitId;
        }
        // a price may carry fractions of a paisa (e.g. a carton price ÷ 12 pieces): the line total is rounded, not the unit price
        const price = it.price === undefined || it.price === null || it.price === '' ? null : (() => {
            const n = Number(it.price);
            if (!Number.isFinite(n) || n < 0 || n > 1e14) throw new HttpError(400, `Line ${i + 1}: the price is not valid.`);
            return Math.round(n * 10000) / 10000;
        })();
        const serial = p.type === 'SERIAL' ? str(it.serial, 120) : '';
        if (p.type === 'SERIAL') {
            if (!serial) throw new HttpError(400, `Line ${i + 1}: pick the serial / IMEI of "${p.name}".`);
            if (qty !== 1) throw new HttpError(400, `Line ${i + 1}: a serialized item is sold one serial per line.`);
        }
        // each line may be sold at retail or wholesale (the POS W button); a line that says nothing follows the bill
        const linePrice = it.priceMode === 'WHOLESALE' || it.priceMode === 'RETAIL' ? it.priceMode : d.priceMode;
        const left = pool[`${p.id}:${unitId || ''}`];
        // typed items share one product: an edited bill's line is found again by its name
        const name = custom ? str(it.name, 120) : '';
        if (custom && !name) throw new HttpError(400, `Line ${i + 1}: write the item's name.`);
        if (custom && price === null) throw new HttpError(400, `Line ${i + 1}: write the price of "${name}".`);
        const at = left && left.length ? (custom ? left.findIndex(o => o.name === name) : 0) : -1;
        const orig = at >= 0 ? left.splice(at, 1)[0] : null;
        return { p, orig, custom, name, qty, factor, unitId, unitName, price, linePrice, lineDiscount: paisa(it.lineDiscount, `Line ${i + 1} discount`), serial, note: str(it.note, 200) };
    });
    // unit names for the receipt
    const unitIds = [...new Set(lines.map(l => l.unitId).filter(Boolean))];
    const units = Object.fromEntries((await tx.unit.findMany({ where: { tenantId: t, id: { in: unitIds } } })).map(u => [u.id, u.shortCode]));
    for (const l of lines) {
        l.unitName = units[l.unitId] || '';
        l.list = l.custom ? l.price : listPrice(l.p, l.unitId, l.factor, l.linePrice);
        if (l.price === null) l.price = l.list;
    }
    const taxes = await activeTaxes(t, tx);
    const roundTo = Number(all.pos.roundTo) || 0;
    if (d.round && !roundTo) throw new HttpError(400, 'Round off is switched off in Settings → Receipt & POS.');
    const calc = Calc.bill(lines.map(l => ({ qty: l.qty, price: l.price, lineDiscount: l.lineDiscount, taxRate: l.orig ? l.orig.taxRate : l.p.taxRate, fixedRate: !!l.orig })), { discountType: d.discountType, discountValue: d.discountValue, defaultRate: Calc.effectiveRate(taxes), round: d.round, roundTo });
    // a typo like a price of 1e14 × 1e7 pieces would overflow the database's money column (a 500): refuse it plainly
    if (!(calc.subtotal <= 1e15)) throw new HttpError(400, 'The bill total is too large. Check the quantities and prices.');

    // discount limit (Settings → POS): the discount the bill really gives against the list prices — line discounts, the
    // bill discount, a typed lower price and the round off — above the limit needs the admin's password (owners are never
    // asked). An edit asks only when it gives more than the bill already did (that was approved when it was made).
    const limit = Number(all.pos.discountLimit) || 0;
    const eff = Calc.listDiscount(lines.map(l => Calc.round(l.qty * l.list)), calc);
    let before = null;
    if (edit) {
        const mode = edit.priceMode || 'RETAIL';
        const listOf = i => { const p = isCustomItem(i.productId) ? null : byId[i.productId]; return p ? Calc.round(i.qty * listPrice(p, i.unitId || p.baseUnitId, Number(i.factor) || 1, mode)) : N(i.total) - N(i.tax); };
        before = Calc.listDiscount(oldItems.map(listOf), { lines: oldItems.map(i => ({ total: N(i.total), tax: N(i.tax) })) });
    }
    const overLimit = limit > 0 && eff.pct > limit && !(before && eff.pct <= before.pct + 0.01);
    const discountOk = approve(req, 'DISCOUNT', null, { permitted: !overLimit || req.user.role === 'OWNER', pct: eff.pct });

    const pay = Calc.settle(calc.total, d.payments);
    const cashTendered = d.payments.filter(p => p.method === 'CASH').reduce((s, p) => s + p.amount, 0);
    if (pay.change > cashTendered) throw new HttpError(400, 'Change can only be given back on a cash payment. Lower the card/bank amount.');

    let customer = null;
    if (d.mode === 'CREDIT') {
        if (!d.customerId) throw new HttpError(400, 'Choose the credit (udhar) customer.');
        customer = await tx.party.findFirst({ where: { id: String(d.customerId), tenantId: t, type: 'CUSTOMER', deletedAt: null } });
        if (!customer) throw new HttpError(400, 'That customer was not found.');
        const limitRs = N(customer.creditLimit);
        if (limitRs > 0 && pay.due > 0) {
            const bal = await ledger.balance(t, customer.id, false, tx);
            if (bal + pay.due > limitRs && !(d.overrideLimit && Perms.has(req.user, 'parties.manage'))) {
                // the balance is udhaar information: only those who may see the khata are told the figures
                const msg = Perms.has(req.user, 'khata.view')
                    ? `This sale takes ${customer.name} over the credit limit (${Calc.toRupees(limitRs).toLocaleString('en-US')}): balance would be ${Calc.toRupees(bal + pay.due).toLocaleString('en-US')}.`
                    : `This sale takes ${customer.name} over their credit limit. Ask the shop owner.`;
                throw new HttpError(400, msg, { code: 'CREDIT_LIMIT' });
            }
        }
    } else if (pay.due > 0) {
        throw new HttpError(400, 'A walk-in sale must be paid in full. Take the full amount, or choose Credit (Udhar) and a customer.');
    }

    if (!all.pos.allowNegativeStock) {
        const lv = await stock.levels(t, lines.map(l => l.p.id), tx);
        // the same product on several lines (or in several units) counts together
        const wanted = {};
        for (const l of lines) if (l.p.type !== 'SERVICE') wanted[l.p.id] = Calc.q3((wanted[l.p.id] || 0) + Calc.q3(l.qty / l.factor));
        for (const l of lines) if (wanted[l.p.id] !== undefined && (lv[l.p.id] || 0) < wanted[l.p.id] - 1e-9) throw new HttpError(400, `Not enough stock of "${l.p.name}" (${lv[l.p.id] || 0} left).`);
    }
    const serialsTaken = new Set();
    for (const l of lines.filter(l => l.serial)) {
        const key = `${l.p.id}:${l.serial.toLowerCase()}`;
        if (serialsTaken.has(key)) throw new HttpError(400, `Serial ${l.serial} of "${l.p.name}" is on two lines.`);
        serialsTaken.add(key);
        const s = await tx.productSerial.findFirst({ where: { tenantId: t, productId: l.p.id, serial: l.serial, deletedAt: null } });
        if (!s || s.status !== 'IN_STOCK') throw new HttpError(400, `Serial ${l.serial} of "${l.p.name}" is not in stock.`);
        l.serialId = s.id;
    }

    const itemRows = lines.map((l, i) => {
        const c = calc.lines[i];
        const baseQty = Calc.q3(l.qty / l.factor);
        const o = l.orig;
        return {
            tenantId: t, productId: l.p.id, name: l.custom ? l.name : o ? o.name : l.p.name, variantLabel: o ? o.variantLabel : l.p.variantLabel, unitId: l.unitId, unitName: l.unitName, factor: l.factor,
            qty: l.qty, baseQty, price: B(Calc.round(l.price)), mrp: o ? o.mrp : l.custom ? B(Calc.round(l.price)) : l.p.retailPrice && l.factor === 1 ? l.p.retailPrice : B(Calc.round(N(l.p.retailPrice) / l.factor)),
            gross: B(c.gross), discount: B(c.discount), taxRate: c.taxRate, tax: B(c.tax), total: B(c.total), cost: o ? o.cost : l.p.cost, serial: l.serial, note: l.note,
        };
    });
    const costTotal = itemRows.reduce((s, r) => s + Calc.round(N(r.cost) * r.baseQty), 0);
    const kept = d.payments.map(p => ({ ...p }));
    let changeLeft = pay.change;
    for (const p of kept) if (p.method === 'CASH' && changeLeft) { const c = Math.min(changeLeft, p.amount); p.amount -= c; changeLeft -= c; }
    const accounts = [];
    for (const p of kept) accounts.push(p.amount ? await treasury.accountFor(tx, t, p.method, p.accountId) : null);
    return { all, byId, lines, calc, pay, customer, itemRows, costTotal, kept, accounts, overLimit, discountOk, eff, before, limit };
}

// the money, stock, khata and serial side of a bill (new, or edited: written again after the old one was given back)
async function postBill(tx, t, req, sale, pb, date) {
    for (const it of sale.items.filter(i => !i.deletedAt)) {
        const p = pb.byId[it.productId];
        if (p.type !== 'SERVICE') await stock.move(tx, { tenantId: t, productId: p.id, qty: -it.baseQty, type: 'SALE', unitCost: N(it.cost), refId: sale.id, refNo: sale.number, date, userId: req.user.id });
    }
    for (const l of pb.lines.filter(l => l.serialId)) await tx.productSerial.update({ where: { id: l.serialId }, data: { status: 'SOLD', saleId: sale.id } });
    for (const p of sale.payments.filter(x => !x.deletedAt)) await treasury.post(tx, { tenantId: t, accountId: p.accountId, type: 'SALE', amount: N(p.amount), partyId: pb.customer ? pb.customer.id : null, refId: sale.id, refNo: sale.number, date });
    if (pb.customer) {
        await ledger.post(tx, { tenantId: t, partyId: pb.customer.id, type: 'SALE', debit: pb.calc.total, refId: sale.id, refNo: sale.number, date });
        if (pb.pay.paid) await ledger.post(tx, { tenantId: t, partyId: pb.customer.id, type: 'PAYMENT_IN', credit: pb.pay.paid, refId: sale.id, refNo: sale.number, note: 'Paid at the counter', date });
    }
}

// the bill's own fields from a prepared bill (the same for a new sale and an edit). discount = the discounts given (line
// + bill); the round off is its own field: subtotal − discount + tax + roundOff = total, and the lines add up to total.
function billFields(pb, d) {
    const { calc, pay, customer } = pb;
    return {
        status: pay.due > 0 ? 'DUE' : 'COMPLETED', mode: d.mode, priceMode: d.priceMode,
        customerId: customer ? customer.id : null, customerName: customer ? customer.name : (str(d.customerName, 120) || 'Walk-in Customer'),
        subtotal: B(calc.subtotal), discountType: d.discountType, discountValue: d.discountType === 'PERCENT' ? d.discountValue : d.discountValue * 100, discount: B(calc.discount), tax: B(calc.tax),
        roundOff: B(calc.roundOff), total: B(calc.total),
        paid: B(pay.paid), tendered: B(pay.tendered), change: B(pay.change), due: B(pay.due), costTotal: B(pb.costTotal), itemsCount: pb.lines.length, note: str(d.note, 300),
    };
}
const paymentRows = (t, pb) => pb.kept.filter(p => p.amount > 0).map(p => ({ tenantId: t, method: p.method, amount: B(p.amount), accountId: pb.accounts[pb.kept.indexOf(p)] }));
const rsText = p => 'Rs ' + Calc.toRupees(p).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function discountAudit(req, sale, pb) {
    if (!pb || !pb.overLimit || !pb.discountOk.approvedBy) return;
    await audit(req, { action: 'sale.discount_approved', summary: `Bill ${sale.number}: discount ${rsText(pb.eff.amount)} (${pb.eff.pct}% of the list price) is above the ${pb.limit}% limit — approved by ${pb.discountOk.approvedBy} for ${req.user.name || req.user.email}`, details: { saleId: sale.id, number: sale.number, discount: pb.eff.amount, pct: pb.eff.pct, list: pb.eff.list, limit: pb.limit, approvedBy: pb.discountOk.approvedBy } });
}

router.post('/sales', SELL, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    // the cart's own id makes a resend (double click, lost answer, offline retry) return the same sale
    const id = b.clientId && UUID.test(b.clientId) ? b.clientId.toLowerCase() : undefined;
    if (id) {
        const prev = await prisma.sale.findFirst({ where: { id, tenantId: t }, include: withLines(t) });
        if (prev) return res.json({ ...saleView(prev, req.user), duplicate: true });
    }
    const d = readBill(b);
    let pbOut = null;
    try {
        const sale = await withTx(t, async tx => {
            // checked again under the client lock: two copies of the same cart sent at once must not make a second sale (or a 500)
            if (id) {
                const again = await tx.sale.findFirst({ where: { id }, include: withLines(t) });
                if (again) {
                    if (again.tenantId !== t) throw new HttpError(400, 'That cart id cannot be used.');
                    return { ...again, duplicate: true };
                }
            }
            const pb = pbOut = await prepareBill(tx, t, req, d);
            const number = await numbering.number(tx, t, 'INV', pb.all.numbering.invoicePrefix || 'INV-');
            const date = new Date();
            const created = await tx.sale.create({
                data: {
                    ...(id ? { id } : {}), tenantId: t, number, date, ...billFields(pb, d), approvedBy: pb.discountOk.approvedBy || '',
                    cashierId: req.user.id, cashierName: req.user.name || req.user.email, deviceId: state.deviceId(),
                    items: { create: pb.itemRows },
                    payments: { create: paymentRows(t, pb) },
                },
                include: withLines(t),
            });
            await postBill(tx, t, req, created, pb, date);
            return created;
        });
        if (sale.duplicate) return res.json(saleView(sale, req.user));
        if (pbOut) pbOut.discountOk.consume(); // the approval is used up only now that the sale is saved
        // no activity-log row per sale: the sale itself records who made it and when (and the log would grow by every bill);
        // only a discount above the limit, approved by the admin, is written down
        await discountAudit(req, sale, pbOut);
        res.json(saleView(sale, req.user));
    } finally { if (pbOut) pbOut.discountOk.release(); }
});

// ── edit and cancel a bill (admin approval for a user without the permission) ──
// One place changes a bill: where it was made. Two places changing the same bill (a PC offline and the web, or two clocks
// that disagree) would each give back its stock and money. A PC's bill on that PC; a web bill on the web; on the web, a
// PC's bill only once that PC is revoked or removed. Returns are new rows, so they stay possible anywhere.
async function lockedElsewhere(t, s, verb = 'Edit or cancel') {
    if (config.isDesktop) {
        if ((s.deviceId || null) === (state.deviceId() || null)) return null;
        return s.deviceId ? `This bill was made on another PC. ${verb} it on that PC.` : `This bill was made on HisabPro online (the web). ${verb} it there.`;
    }
    if (!s.deviceId) return null;
    const dev = await prisma.device.findFirst({ where: { id: s.deviceId, tenantId: t } });
    if (!dev || dev.revokedAt) return null;
    return `This bill was made on PC '${dev.name}' (${dev.code}). ${verb} it on that PC.`;
}
// a bill on a day already closed (Day Close) stays as it is: changing it would change the closed day's cash and sales
async function closedDayOf(t, s, db = prisma) {
    const tz = (await settings.get(t, 'localization', db)).timezone;
    const day = dates.ymd(s.date, tz);
    const c = await db.dayClose.findFirst({ where: { tenantId: t, deletedAt: null, day: { gte: day } }, orderBy: { day: 'asc' }, select: { day: true } });
    return c ? `This day is closed (Day Close ${c.day}). Make a Sales Return instead.` : null;
}
// why this bill cannot be edited or cancelled here (null = it can): cancelled, a return against it, made elsewhere, a closed day
async function blockReason(t, s, db = prisma) {
    if (s.status === 'CANCELLED' || s.deletedAt) return { status: 400, message: `${s.number} is cancelled.` };
    if (N(s.returnedTotal) > 0 || await db.saleReturn.count({ where: { tenantId: t, saleId: s.id, deletedAt: null } })) return { status: 400, message: `${s.number} has a return (credit note), so it cannot be changed. Use Sales Return for the rest.` };
    const where = await lockedElsewhere(t, s);
    if (where) return { status: 409, message: where, code: 'OTHER_PLACE' };
    const closed = await closedDayOf(t, s, db);
    if (closed) return { status: 400, message: closed, code: 'DAY_CLOSED' };
    return null;
}
async function changeableSale(tx, t, s) {
    const r = await blockReason(t, s, tx);
    if (r) throw new HttpError(r.status, r.message, r.code ? { code: r.code } : undefined);
}
// a bill as it stands, for its edit history (money in paisa)
function snapshot(s) {
    return {
        number: s.number, date: s.date, mode: s.mode, priceMode: s.priceMode, customerId: s.customerId, customerName: s.customerName,
        subtotal: N(s.subtotal), discountType: s.discountType, discountValue: s.discountValue, discount: N(s.discount), tax: N(s.tax), roundOff: N(s.roundOff), total: N(s.total),
        paid: N(s.paid), change: N(s.change), due: N(s.due), note: s.note, cashierName: s.cashierName,
        items: (s.items || []).filter(i => !i.deletedAt).map(i => ({ productId: i.productId, name: i.name, variantLabel: i.variantLabel, qty: i.qty, unitName: i.unitName, price: N(i.price), gross: N(i.gross), discount: N(i.discount), tax: N(i.tax), total: N(i.total), serial: i.serial, note: i.note })),
        payments: (s.payments || []).filter(p => !p.deletedAt).map(p => ({ method: p.method, amount: N(p.amount) })),
    };
}
// give back what a bill did: its stock, the customer's khata entries, the money it brought into the accounts, its serials.
// Rows are soft-deleted (deletedAt), so every PC learns of it through the sync. Returns the money taken back out (paisa).
async function undoBill(tx, t, s, now) {
    const ref = { tenantId: t, refId: s.id, deletedAt: null };
    const back = (await tx.accountTxn.findMany({ where: ref, select: { amount: true } })).reduce((a, x) => a + N(x.amount), 0);
    await tx.stockMovement.updateMany({ where: { ...ref, type: 'SALE' }, data: { deletedAt: now } });
    await tx.ledgerEntry.updateMany({ where: ref, data: { deletedAt: now } });
    await tx.accountTxn.updateMany({ where: ref, data: { deletedAt: now } });
    await tx.productSerial.updateMany({ where: { tenantId: t, saleId: s.id, deletedAt: null, status: 'SOLD' }, data: { status: 'IN_STOCK', saleId: null } });
    return back;
}
async function openForChange(t, req, id) {
    const s = await prisma.sale.findFirst({ where: { tenantId: t, id: String(id || ''), deletedAt: null } });
    if (!s) throw new HttpError(404, 'Sale not found.');
    if (!seesAllSales(req.user) && s.cashierId !== req.user.id) throw new HttpError(403, 'You can only open your own sales.');
    await changeableSale(prisma, t, s); // before any password is asked for
    return s;
}

// edit: the same body as a new sale + reason. Same id, number, date and cashier; the bill as it was is kept (SaleRevision).
router.put('/sales/:id', can('sales.create', 'sales.edit'), async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const reason = str(b.reason, 300);
    if (!reason) throw new HttpError(400, 'Write why the bill is being changed.');
    const d = readBill(b);
    const prev = await openForChange(t, req, req.params.id);
    const ok = approve(req, 'SALE_EDIT', prev.id); // own permission, or the admin's password for this bill
    let pbOut = null;
    try {
        const out = await withTx(t, async tx => {
            const s = await tx.sale.findFirst({ where: { id: prev.id, tenantId: t, deletedAt: null }, include: withLines(t) });
            if (!s) throw new HttpError(404, 'Sale not found.');
            // someone else saved this bill after it was opened here: do not overwrite their change
            if (b.baseUpdatedAt && new Date(b.baseUpdatedAt).getTime() !== new Date(s.updatedAt).getTime()) throw new HttpError(409, `${s.number} was changed on another screen after you opened it. Open it again.`);
            await changeableSale(tx, t, s);
            const before = snapshot(s);
            const now = new Date();
            await undoBill(tx, t, s, now);
            await tx.saleItem.updateMany({ where: { tenantId: t, saleId: s.id, deletedAt: null }, data: { deletedAt: now } });
            await tx.salePayment.updateMany({ where: { tenantId: t, saleId: s.id, deletedAt: null }, data: { deletedAt: now } });
            const pb = pbOut = await prepareBill(tx, t, req, d, { edit: s });
            const upd = await tx.sale.update({
                where: { id: s.id },
                data: {
                    ...billFields(pb, d), revision: (s.revision || 0) + 1, editedAt: now, approvedBy: ok.approvedBy || pb.discountOk.approvedBy || '',
                    items: { create: pb.itemRows }, payments: { create: paymentRows(t, pb) },
                },
                include: withLines(t),
            });
            upd.items = upd.items.filter(i => !i.deletedAt);
            upd.payments = upd.payments.filter(p => !p.deletedAt);
            await postBill(tx, t, req, upd, pb, s.date);
            await tx.saleRevision.create({ data: {
                tenantId: t, saleId: s.id, revision: upd.revision, before: JSON.stringify(before), after: JSON.stringify(snapshot(upd)), reason,
                userId: req.user.id, userName: req.user.name || req.user.email, approvedBy: ok.approvedBy || '', deviceId: state.deviceId(),
            } });
            return { upd, before };
        });
        ok.consume();
        if (pbOut) pbOut.discountOk.consume();
        const { upd, before } = out;
        await audit(req, {
            action: 'sale.edit',
            summary: `Bill ${upd.number} edited (edit ${upd.revision}): total ${rsText(before.total)} → ${rsText(N(upd.total))}, ${before.items.length} → ${upd.items.length} line(s) — ${reason}${ok.approvedBy ? ` (approved by ${ok.approvedBy})` : ''}`,
            details: { saleId: upd.id, number: upd.number, revision: upd.revision, before: before.total, after: N(upd.total), reason, approvedBy: ok.approvedBy || '' },
        });
        await discountAudit(req, upd, pbOut);
        res.json(saleView(upd, req.user));
    } finally { ok.release(); if (pbOut) pbOut.discountOk.release(); }
});

// cancel: the bill and all it did go (stock back, khata entries and the money taken off); the row stays, marked CANCELLED
router.post('/sales/:id/cancel', can('sales.create', 'sales.cancel'), async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const reason = str(b.reason, 300);
    if (!reason) throw new HttpError(400, 'Write why the bill is being cancelled.');
    const prev = await openForChange(t, req, req.params.id);
    const ok = approve(req, 'SALE_CANCEL', prev.id);
    try {
        const out = await withTx(t, async tx => {
            const s = await tx.sale.findFirst({ where: { id: prev.id, tenantId: t, deletedAt: null } });
            if (!s) throw new HttpError(404, 'Sale not found.');
            await changeableSale(tx, t, s);
            const now = new Date();
            const back = await undoBill(tx, t, s, now);
            // deletedAt leaves it out of every total and report; status CANCELLED + who / when / why keep it on the Cancelled list
            await tx.sale.update({ where: { id: s.id }, data: { deletedAt: now, status: 'CANCELLED', cancelledAt: now, cancelledBy: req.user.name || req.user.email, cancelReason: reason, approvedBy: ok.approvedBy || '' } });
            return { s, back };
        });
        ok.consume();
        const { s, back } = out;
        await audit(req, {
            action: 'sale.cancel',
            summary: `Bill ${s.number} cancelled (${s.customerName}, ${rsText(N(s.total))})${back ? `: ${rsText(back)} taken back out of the account(s)` : ''} — ${reason}${ok.approvedBy ? ` (approved by ${ok.approvedBy})` : ''}`,
            details: { saleId: s.id, number: s.number, total: N(s.total), moneyBack: back, reason, approvedBy: ok.approvedBy || '' },
        });
        res.json({ ok: true, id: s.id, number: s.number, moneyBack: back, approvedBy: ok.approvedBy || '' });
    } finally { ok.release(); }
});

// ── delete a bill: the shop owner only, for a dummy / test bill ──
// Everything the bill did is undone as on Cancel, and so is every return made on it; the bill then shows nowhere (not on
// the Cancelled list either: status DELETED, cancelledAt cleared so older PC versions leave it off theirs too). The activity
// log keeps a line. Unlike Cancel it works on a closed day (that Day Close keeps the figures it counted) and on a bill with
// returns. A live bill is deleted only where it was made, like an edit (two places undoing it would leave rows behind);
// a cancelled one anywhere (its stock and money were already given back).
const isOwner = u => !!u && u.role === 'OWNER';
async function deleteBlock(t, s) {
    if (s.status === 'DELETED') return { status: 404, message: 'Sale not found.' };
    if (s.status === 'CANCELLED') return null;
    const where = await lockedElsewhere(t, s, 'Delete');
    return where ? { status: 409, message: where, code: 'OTHER_PLACE' } : null;
}
router.post('/sales/:id/delete', SELL, async (req, res) => {
    const t = req.user.tenantId;
    if (!isOwner(req.user)) throw new HttpError(403, 'Only the shop owner can delete a bill.');
    const reason = str((req.body || {}).reason, 300) || 'Dummy / test bill';
    const id = String(req.params.id || '');
    const out = await withTx(t, async tx => {
        const s = await tx.sale.findFirst({ where: { tenantId: t, id, OR: [{ deletedAt: null }, { status: 'CANCELLED' }] } });
        if (!s) throw new HttpError(404, 'Sale not found.');
        const block = await deleteBlock(t, s);
        if (block) throw new HttpError(block.status, block.message, block.code ? { code: block.code } : undefined);
        const now = new Date();
        // its returns first: the stock they put back, the khata credit or cash refund, and the credit notes themselves
        const rets = await tx.saleReturn.findMany({ where: { tenantId: t, saleId: s.id, deletedAt: null }, select: { id: true, number: true } });
        let money = 0;
        for (const r of rets) {
            const ref = { tenantId: t, refId: r.id, deletedAt: null };
            money += (await tx.accountTxn.findMany({ where: ref, select: { amount: true } })).reduce((a, x) => a + N(x.amount), 0);
            await tx.stockMovement.updateMany({ where: { ...ref, type: 'SALE_RETURN' }, data: { deletedAt: now } });
            await tx.ledgerEntry.updateMany({ where: ref, data: { deletedAt: now } });
            await tx.accountTxn.updateMany({ where: ref, data: { deletedAt: now } });
            await tx.saleReturnItem.updateMany({ where: { tenantId: t, returnId: r.id, deletedAt: null }, data: { deletedAt: now } });
            await tx.saleReturn.update({ where: { id: r.id }, data: { deletedAt: now } });
        }
        // the bill: what Cancel gives back (nothing is left of a cancelled one), then its lines, payments and edit history
        money += await undoBill(tx, t, s, now);
        const own = { tenantId: t, saleId: s.id, deletedAt: null };
        await tx.saleItem.updateMany({ where: own, data: { deletedAt: now } });
        await tx.salePayment.updateMany({ where: own, data: { deletedAt: now } });
        await tx.saleRevision.updateMany({ where: own, data: { deletedAt: now } });
        await tx.sale.update({ where: { id: s.id }, data: { deletedAt: now, status: 'DELETED', cancelledAt: null } });
        return { s, rets, money };
    });
    const { s, rets, money } = out;
    const was = s.status === 'CANCELLED' ? ' (it was cancelled)' : '';
    await audit(req, {
        action: 'sale.delete',
        summary: `Bill ${s.number} deleted${was}: ${s.customerName}, ${rsText(N(s.total))}${rets.length ? `, with its return(s) ${rets.map(r => r.number).join(', ')}` : ''}${money ? `; ${rsText(money)} taken out of the account(s)` : ''} — ${reason}`,
        details: { saleId: s.id, number: s.number, total: N(s.total), wasCancelled: s.status === 'CANCELLED', returns: rets.map(r => r.number), moneyBack: money, reason },
    });
    res.json({ ok: true, id: s.id, number: s.number, returns: rets.map(r => r.number), moneyBack: money });
});

// an edited bill's history: each earlier version and the one its edit saved
router.get('/sales/:id/revisions', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const s = await prisma.sale.findFirst({ where: { tenantId: t, id: req.params.id }, select: { id: true, cashierId: true } });
    if (!s) throw new HttpError(404, 'Sale not found.');
    if (!seesAllSales(req.user) && s.cashierId !== req.user.id) throw new HttpError(403, 'You can only open your own sales.');
    const list = await prisma.saleRevision.findMany({ where: { tenantId: t, saleId: s.id, deletedAt: null }, orderBy: { revision: 'asc' } });
    const parse = x => { try { return JSON.parse(x || 'null'); } catch { return null; } };
    res.json(list.map(r => ({ id: r.id, revision: r.revision, date: r.createdAt, userName: r.userName, approvedBy: r.approvedBy, reason: r.reason, before: parse(r.before), after: parse(r.after) })));
});

// balance of the sale's customer before and after (for "Show Previous Balance" on the receipt), and the customer's phone,
// address and city (the A4 "Classic" invoice prints them under Bill to)
// The balance is udhaar information: it goes to users who may see the khata, or to anyone when the shop prints the previous
// balance on its bills (the printed bill must stay right whoever prints it).
async function withBalance(t, s, user) {
    if (!s.customerId) return s;
    const show = !user || Perms.has(user, 'khata.view') || (await settings.get(t, 'receipt')).showPrevBalance;
    const [now, party] = await Promise.all([show ? ledger.balance(t, s.customerId, false) : null, prisma.party.findFirst({ where: { id: s.customerId, tenantId: t }, select: { phone: true, address: true, city: true } })]);
    return { ...s, ...(show ? { customerBalance: now } : {}), customerPhone: party ? party.phone : '', customerAddress: party ? party.address : '', customerCity: party ? party.city : '' };
}

router.get('/sales', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const where = { tenantId: t, deletedAt: null };
    const q = str(req.query.q, 80);
    if (q) {
        // invoice number, customer name, or part of the customer's mobile (0300-1234567 / 03001234567 / 1234567 all match)
        where.OR = [{ number: ci(q) }, { customerName: ci(q) }];
        // only a query made of digits (and + - spaces) is a phone number: "INV-1023" must not find phones with 1023 in them.
        // Both sides drop a leading 0 / 92 / 0092 before a mobile's 3, so 0300…, 92300… and +92 300… all match.
        const digits = q.replace(/\D/g, '');
        if (/^[\d\s+()-]+$/.test(q) && digits.length >= 4) {
            const local = d => d.replace(/^(0092|92|0)(?=3)/, '');
            const want = local(digits);
            const phones = await prisma.party.findMany({ where: { tenantId: t, type: 'CUSTOMER', deletedAt: null, phone: { not: '' } }, select: { id: true, phone: true } });
            const ids = phones.filter(p => local(String(p.phone).replace(/\D/g, '')).includes(want)).map(p => p.id);
            if (ids.length) where.OR.push({ customerId: { in: ids.slice(0, 5000) } });
        }
    }
    const st = String(req.query.status || '');
    // Cancelled: the cancelled bills only (they are left out of everything else); Edited: bills changed after saving
    if (st === 'CANCELLED') { where.deletedAt = { not: null }; where.status = 'CANCELLED'; }
    else if (st === 'EDITED') where.revision = { gt: 0 };
    else if (st) where.status = st === 'REFUNDED' ? { in: ['REFUNDED', 'PARTIAL_REFUND'] } : st;
    if (req.query.from || req.query.to) {
        const tz = (await settings.get(t, 'localization')).timezone;
        const { range } = require('../lib/dates');
        const r = range('custom', { from: req.query.from, to: req.query.to || req.query.from, tz });
        where.date = { gte: r.from, lt: r.to };
    }
    if (!seesAllSales(req.user)) where.cashierId = req.user.id; // a cashier sees only their own sales (returns staff see all, as on lookup)
    const list = await prisma.sale.findMany({ where, orderBy: { date: 'desc' }, take: Math.min(Number(req.query.limit) || 1000, 5000) });
    // the totals count every matching sale, not only the ones listed (the list stops at its limit)
    const all = await prisma.sale.aggregate({ where, _count: true, _sum: { total: true, returnedTotal: true, due: true } });
    const custIds = [...new Set(list.map(s => s.customerId).filter(Boolean))];
    const phoneOf = Object.fromEntries((custIds.length ? await prisma.party.findMany({ where: { tenantId: t, id: { in: custIds } }, select: { id: true, phone: true } }) : []).map(p => [p.id, p.phone]));
    res.json({
        sales: list.map(s => ({ id: s.id, number: s.number, date: s.date, customerId: s.customerId, customerName: s.customerName, customerPhone: s.customerId ? phoneOf[s.customerId] || '' : '', status: s.status, mode: s.mode, total: N(s.total), due: N(s.due), paid: N(s.paid), returnedTotal: N(s.returnedTotal), cashierName: s.cashierName, itemsCount: s.itemsCount, roundOff: N(s.roundOff), revision: s.revision || 0, editedAt: s.editedAt, cancelledAt: s.cancelledAt, cancelledBy: s.cancelledBy, cancelReason: s.cancelReason, approvedBy: s.approvedBy })),
        summary: { count: all._count, revenue: N(all._sum.total) - N(all._sum.returnedTotal), due: N(all._sum.due), listed: list.length },
    });
});

router.get('/sales/lookup', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const code = str(req.query.code, 80);
    if (!code) throw new HttpError(400, 'Enter an invoice number.');
    let s = UUID.test(code) ? await prisma.sale.findFirst({ where: { tenantId: t, id: code.toLowerCase(), deletedAt: null }, include: withLines(t) }) : null;
    // "contains" can also match longer numbers (INV-0001 inside XINV-0001): take the exact one
    if (!s) s = (await prisma.sale.findMany({ where: { tenantId: t, deletedAt: null, number: ci(code) }, include: withLines(t), take: 50 })).find(x => x.number.toLowerCase() === code.toLowerCase()) || null;
    if (!s) throw new HttpError(404, `No sale found with number ${code}.`);
    if (!seesAllSales(req.user) && s.cashierId !== req.user.id) throw new HttpError(403, 'You can only open your own sales.');
    res.json(await withBalance(t, saleView(s, req.user), req.user));
});

router.get('/sales/:id', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    // a cancelled bill still opens (read only: to see or reprint it, with who cancelled it and why)
    const s = await prisma.sale.findFirst({ where: { tenantId: t, id: req.params.id, OR: [{ deletedAt: null }, { status: 'CANCELLED' }] }, include: withLines(t) });
    if (!s) throw new HttpError(404, 'Sale not found.');
    if (!seesAllSales(req.user) && s.cashierId !== req.user.id) throw new HttpError(403, 'You can only open your own sales.');
    const returns = await prisma.saleReturn.findMany({ where: { tenantId: t, saleId: s.id, deletedAt: null }, orderBy: { date: 'asc' } });
    // changeBlock: why it cannot be edited or cancelled here (cancelled, a return, made on another PC / the web, a closed day)
    const block = await blockReason(t, s);
    // the owner's Delete: why it cannot be deleted here (made on another PC / the web), and the closed day it would change
    const del = isOwner(req.user) ? { canDelete: true, deleteBlock: ((await deleteBlock(t, s)) || {}).message || null, closedDay: s.status === 'CANCELLED' ? null : await closedDayOf(t, s) } : {};
    res.json({ ...(await withBalance(t, saleView(s, req.user), req.user)), returns: returns.map(r => ({ id: r.id, number: r.number, date: r.date, total: N(r.total) })), changeBlock: block ? block.message : null, ...del });
});

// ── held carts ──
// a held cart is the cashier's own: others' carts only for the owner and those who see every user's sales
const seesAllHeld = u => u.role === 'OWNER' || Perms.has(u, 'sales.view');
router.get('/held', SELL, async (req, res) => {
    const list = await prisma.heldSale.findMany({ where: { tenantId: req.user.tenantId, deletedAt: null, ...(seesAllHeld(req.user) ? {} : { userId: req.user.id }) }, orderBy: { createdAt: 'desc' }, take: 100 });
    res.json(list.map(h => ({ id: h.id, label: h.label, total: N(h.total), userName: h.userName, createdAt: h.createdAt, cart: JSON.parse(h.cart || '{}') })));
});
router.post('/held', SELL, async (req, res) => {
    const b = req.body || {};
    const cart = JSON.stringify(b.cart || {});
    if (cart.length > 60000) throw new HttpError(400, 'That cart is too large to hold.');
    const h = await prisma.heldSale.create({ data: { tenantId: req.user.tenantId, label: str(b.label, 80), cart, total: B(paisa(b.total, 'Total')), userId: req.user.id, userName: req.user.name || req.user.email } });
    res.json({ id: h.id });
});
router.delete('/held/:id', SELL, async (req, res) => {
    const h = await prisma.heldSale.findFirst({ where: { id: req.params.id, tenantId: req.user.tenantId, deletedAt: null } });
    if (!h) throw new HttpError(404, 'That held sale was already resumed or removed.');
    if (!seesAllHeld(req.user) && h.userId !== req.user.id) throw new HttpError(403, 'That held sale belongs to another user.');
    await prisma.heldSale.update({ where: { id: h.id }, data: { deletedAt: new Date() } });
    res.json({ ok: true });
});

// ── returns (refund & credit note) ──
router.post('/returns', RETURN, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const lines = Array.isArray(b.items) ? b.items : [];
    // the return form's own id makes a double click / resend give back the same credit note instead of a second one
    const rid = b.clientId && UUID.test(b.clientId) ? b.clientId.toLowerCase() : undefined;
    if (rid) { const prev = await prisma.saleReturn.findFirst({ where: { id: rid, tenantId: t } }); if (prev) return res.json({ ...prev, duplicate: true }); }
    if (!b.saleId) throw new HttpError(400, 'Choose the bill the goods came back on.');
    const ok = approve(req, 'REFUND', String(b.saleId)); // sales.delete, or the admin's password for this bill
    try {
        const ret = await withTx(t, async tx => {
            if (rid) { const prev = await tx.saleReturn.findFirst({ where: { id: rid, tenantId: t } }); if (prev) return { ...prev, duplicate: true }; }
            const sale = await tx.sale.findFirst({ where: { tenantId: t, id: String(b.saleId || ''), deletedAt: null }, include: { items: { where: { tenantId: t } } } });
            if (!sale) throw new HttpError(404, 'Sale not found.');
            const prevItems = await tx.saleReturnItem.findMany({ where: { tenantId: t, saleItemId: { in: sale.items.map(i => i.id) }, deletedAt: null } });
            // what each sale line has already given back. The return lines are the record (they add up across PCs after a
            // sync, where the saleItem.returnedQty counter is last-change-wins), so the larger of the two is trusted. Lines of
            // this request count too, so the same sale line sent twice cannot be refunded twice.
            const done = {};
            for (const it of sale.items) {
                const before = prevItems.filter(p => p.saleItemId === it.id);
                const qty = Calc.q3(before.reduce((s, p) => s + p.qty, 0));
                done[it.id] = { qty: Math.max(qty, it.returnedQty || 0), total: before.reduce((s, p) => s + N(p.total), 0), tax: before.reduce((s, p) => s + N(p.tax), 0) };
            }
            const rows = [];
            for (const l of lines) {
                if (!l || typeof l !== 'object') continue;
                const qty = Calc.q3(Number(l.qty) || 0);
                if (!(qty > 0)) continue;
                const item = sale.items.find(i => i.id === l.saleItemId && !i.deletedAt);
                if (!item) throw new HttpError(400, 'A returned line is not on this sale.');
                const d = done[item.id];
                const left = Calc.q3(item.qty - d.qty);
                if (qty > left + 1e-9) throw new HttpError(400, `"${item.name}": only ${Math.max(left, 0)} can still be returned.`);
                // the last of a line takes exactly what is left, so the returns add up to the line to the paisa
                const all = Math.abs(qty - left) < 1e-9;
                const restTotal = Math.max(N(item.total) - d.total, 0), restTax = Math.max(N(item.tax) - d.tax, 0);
                const total = all ? restTotal : Math.min(Calc.round(N(item.total) * qty / item.qty), restTotal);
                const tax = all ? restTax : Math.min(Calc.round(N(item.tax) * qty / item.qty), restTax);
                d.qty = Calc.q3(d.qty + qty); d.total += total; d.tax += tax;
                rows.push({ item, qty, baseQty: Calc.q3(qty / (item.factor || 1)), total, tax, restock: l.restock !== false });
            }
            if (!rows.length) throw new HttpError(400, 'Enter a return quantity for at least one line.');
            const refund = rows.reduce((s, r) => s + r.total, 0);
            const refundMethod = oneOf(b.refundMethod, ['CASH', 'CREDIT'], 'Refund method', sale.customerId ? 'CREDIT' : 'CASH');
            if (refundMethod === 'CREDIT' && !sale.customerId) throw new HttpError(400, 'A walk-in sale is refunded in cash.');
            if (refundMethod === 'CASH') {
                // cash back can never be more than the customer actually paid on this bill (the rest was udhaar: credit it instead)
                const cashBefore = (await tx.saleReturn.findMany({ where: { tenantId: t, saleId: sale.id, deletedAt: null, refundMethod: 'CASH' }, select: { total: true } })).reduce((a, x) => a + N(x.total), 0);
                const left = N(sale.paid) - cashBefore;
                if (refund > left) throw new HttpError(400, sale.customerId ? `Only ${Calc.toRupees(Math.max(left, 0)).toFixed(2)} of this bill was paid in cash. Refund the rest to the customer's khata (credit note).` : 'This refund is more than was paid on the bill.');
            }
            const number = await numbering.number(tx, t, 'RET', 'RET-');
            const date = new Date();
            const accountId = refundMethod === 'CASH' ? await treasury.accountFor(tx, t, 'CASH', str(b.accountId, 60) || null) : null;
            const r = await tx.saleReturn.create({
                data: {
                    ...(rid ? { id: rid } : {}), tenantId: t, number, date, saleId: sale.id, saleNumber: sale.number, customerId: sale.customerId, customerName: sale.customerName, total: B(refund), tax: B(rows.reduce((s, x) => s + x.tax, 0)),
                    refundMethod, accountId, reason: str(b.reason, 300), userId: req.user.id, userName: req.user.name || req.user.email,
                    items: { create: rows.map(x => ({ tenantId: t, saleItemId: x.item.id, productId: x.item.productId, name: x.item.name, qty: x.qty, baseQty: x.baseQty, price: x.item.price, total: B(x.total), tax: B(x.tax), cost: x.item.cost, restock: x.restock })) },
                },
            });
            for (const id of new Set(rows.map(x => x.item.id))) await tx.saleItem.update({ where: { id }, data: { returnedQty: done[id].qty } });
            for (const x of rows) {
                const p = await tx.product.findFirst({ where: { id: x.item.productId, tenantId: t } });
                if (x.restock && p && p.type !== 'SERVICE') await stock.move(tx, { tenantId: t, productId: x.item.productId, qty: x.baseQty, type: 'SALE_RETURN', unitCost: N(x.item.cost), refId: r.id, refNo: number, date, userId: req.user.id });
                if (x.item.serial) await tx.productSerial.updateMany({ where: { tenantId: t, productId: x.item.productId, serial: x.item.serial }, data: { status: x.restock ? 'IN_STOCK' : 'SOLD', saleId: x.restock ? null : sale.id } });
            }
            if (refundMethod === 'CASH') await treasury.post(tx, { tenantId: t, accountId, type: 'SALE_RETURN', amount: -refund, partyId: sale.customerId, refId: r.id, refNo: number, date });
            else await ledger.post(tx, { tenantId: t, partyId: sale.customerId, type: 'SALE_RETURN', credit: refund, refId: r.id, refNo: number, note: `Return on ${sale.number}`, date });
            // Σ of the sale's returns (this one included): additive across PCs, unlike a running total
            const returnedTotal = N((await tx.saleReturn.aggregate({ where: { tenantId: t, saleId: sale.id, deletedAt: null }, _sum: { total: true } }))._sum.total);
            const fresh = await tx.saleItem.findMany({ where: { tenantId: t, saleId: sale.id, deletedAt: null } });
            const allBack = fresh.every(i => i.returnedQty >= i.qty - 1e-9);
            await tx.sale.update({ where: { id: sale.id }, data: { returnedTotal: B(returnedTotal), status: allBack ? 'REFUNDED' : 'PARTIAL_REFUND' } });
            return r;
        });
        if (ret.duplicate) return res.json(ret);
        ok.consume();
        await audit(req, { action: 'sale.return', summary: `Return ${ret.number} on ${ret.saleNumber}: ${Calc.toRupees(N(ret.total)).toFixed(2)} refunded (${ret.refundMethod === 'CASH' ? 'cash' : 'to the customer\'s khata'})${ok.approvedBy ? ` — approved by ${ok.approvedBy}${ok.reason ? `: ${ok.reason}` : ''}` : ''}`, details: ok.approvedBy ? { saleId: ret.saleId, approvedBy: ok.approvedBy, reason: ok.reason } : undefined });
        res.json(ret);
    } finally { ok.release(); }
});

// recent returns: a user's own unless they see every user's sales; cost only with cost.view
router.get('/returns', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const seeCost = Perms.has(req.user, 'cost.view');
    const list = await prisma.saleReturn.findMany({ where: { tenantId: t, deletedAt: null, ...(Perms.has(req.user, 'sales.view') ? {} : { userId: req.user.id }) }, orderBy: { date: 'desc' }, take: Math.min(Number(req.query.limit) || 15, 1000), include: { items: { where: { tenantId: t } } } });
    res.json(list.map(r => ({ ...r, total: N(r.total), tax: N(r.tax), items: r.items.map(i => { const o = { ...i }; if (!seeCost) delete o.cost; return o; }) })));
});

module.exports = { router, mount: '/api/pos', activeTaxes };
