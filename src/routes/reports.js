// Reports: dashboard, the Reports tabs (Sales, Purchases, Inventory, Expenses, Financial & Khata, Tax & Audit), Profit & Loss,
// Product Performance and Reminders. Every figure comes from src/services/reports.js (one engine for every screen).
// Period endpoints take ?preset=today|week|month|last30|lastMonth|year|fiscal|custom&from=YYYY-MM-DD&to=YYYY-MM-DD (shop time zone).
const express = require('express');
const { prisma } = require('../db');
const { N } = require('../lib/money');
const { HttpError } = require('../lib/http');
const { authenticate, can } = require('../auth');
const dates = require('../lib/dates');
const reports = require('../services/reports');
const ledger = require('../services/ledger');
const settings = require('../services/settings');
const syncState = require('../sync/state');
const config = require('../config');
const Calc = require('../../public/js/shared/calc');
const Perms = require('../../public/js/shared/permissions');

const router = express.Router();
router.use(authenticate);
const VIEW = can('reports.view');
// cost prices and profit are only for users with "View cost price & profit" (cost.view): without it the same reports
// come without those figures (taken out here, on the server, not only hidden on the screen)
const seesCost = req => Perms.has(req.user, 'cost.view');
const COST = (req, res, next) => (seesCost(req) ? next() : next(new HttpError(403, 'You do not have permission to see cost prices and profit. Ask the shop owner.')));
// customers' udhaar balances only with "Udhar ledger & customer balances" (khata.view); what the shop owes its vendors
// only with "Vendor details" (vendors.manage)
const seesKhata = req => Perms.has(req.user, 'khata.view');
const seesVendors = req => Perms.has(req.user, 'vendors.manage');
const VENDORS = (req, res, next) => (seesVendors(req) ? next() : next(new HttpError(403, 'You do not have permission to see vendor details and balances. Ask the shop owner.')));
const PROFIT_KEYS = ['cogs', 'netProfit', 'margin', 'avgCost', 'grossProfit', 'profit', 'cost', 'value', 'restockCapital', 'valueRisk'];
const noCost = row => { const o = { ...row }; for (const k of PROFIT_KEYS) if (k in o) o[k] = null; return o; };

const within = r => ({ gte: r.from, lt: r.to });
const rangeView = r => ({ preset: r.preset, fromDay: r.fromDay, toDay: r.toDay, days: r.days.length });
const sumBy = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
const TXN_LABEL = {
    OPENING: 'Opening balance', SALE: 'Sales', SALE_RETURN: 'Sale refunds', PURCHASE: 'Purchases', PURCHASE_RETURN: 'Purchase refunds', PAYMENT_IN: 'Payments in',
    PAYMENT_OUT: 'Payments out', EXPENSE: 'Expenses', TRANSFER_IN: 'Transfers in', TRANSFER_OUT: 'Transfers out', CAPITAL_IN: 'Capital', DRAWING: 'Drawings',
    CHEQUE: 'Cheques', PAYROLL: 'Payroll', ADVANCE: 'Salary advances',
};
const NOT_CASHFLOW = ['TRANSFER_IN', 'TRANSFER_OUT', 'OPENING'];

async function purchasesTotal(tenantId, r) {
    const a = await prisma.purchase.aggregate({ where: { tenantId, deletedAt: null, date: within(r) }, _sum: { total: true }, _count: { _all: true } });
    return { total: N(a._sum.total), count: a._count._all };
}

// ── dashboard ──
router.get('/dashboard', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const p = reports.previousOf(r);
    const [pl, plPrev, pur, purPrev, series, sold, recv, pay, cash, valuation, txns] = await Promise.all([
        reports.profitAndLoss(t, r), reports.profitAndLoss(t, p), purchasesTotal(t, r), purchasesTotal(t, p), reports.dailySeries(t, r),
        reports.productSales(t, r), reports.receivables(t), reports.payables(t), reports.cashAndBank(t), reports.stockValuation(t),
        prisma.accountTxn.findMany({ where: { tenantId: t, deletedAt: null, type: { notIn: ['TRANSFER_IN', 'TRANSFER_OUT'] } }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 5 }),
    ]);
    // Profit and Gross Profit leave the dashboard when the shop turns them off (Settings → POS: Show Profit on the
    // Dashboard) and for users without cost.view; the reports keep them
    const showProfit = (await settings.get(t, 'pos')).showProfitOnDashboard !== false && seesCost(req);
    const fig = (x, pu) => ({ salesTotal: x.salesTotal, netSales: x.salesTotal - x.returnsTotal, salesCount: x.salesCount, volume: x.salesTotal, returnsTotal: x.returnsTotal, purchases: pu.total, expenses: x.expenses, revenue: x.revenue,
        ...(showProfit ? { netProfit: x.netProfit, grossProfit: x.grossProfit } : {}) });
    const period = fig(pl, pur), previous = fig(plPrev, purPrev);
    const reminderDays = Number(r.loc.expiryReminderDays) || 30;
    const [low, exp, cashflow] = await Promise.all([reports.lowStock(t, { valuation }), reports.expiring(t, { withinDays: reminderDays, valuation }), cashflowRows(t, txns)]);
    res.json({
        range: rangeView(r), showProfit,
        period, previous,
        deltas: reports.deltas(period, previous, ['salesTotal', 'netSales', 'purchases', 'expenses', 'revenue', ...(showProfit ? ['netProfit', 'grossProfit'] : [])]),
        live: { receivable: seesKhata(req) ? recv.total : null, payable: seesVendors(req) ? pay.total : null, cashBank: cash.total },
        trend: series.map(d => ({ day: d.day, revenue: d.revenue, ...(showProfit ? { netProfit: d.netProfit } : {}) })),
        categories: reports.byCategory(sold).filter(c => c.revenue > 0).map(c => ({ name: c.name, revenue: c.revenue })),
        cashflow,
        lowStock: low.slice(0, 10).map(x => ({ id: x.id, name: x.name, stock: x.stock, unit: x.unit, reorderLevel: x.reorderLevel, status: x.status })),
        lowStockCount: low.length,
        health: [
            { id: 'sync', ok: !(config.isDesktop && syncState.get().pending), count: config.isDesktop ? syncState.get().pending : 0 },
            { id: 'vendors', ok: !pay.parties.some(v => v.oldestDays > 30), count: pay.parties.filter(v => v.oldestDays > 30).length },
            { id: 'receivables', ok: recv.total <= 0, count: recv.count, amount: recv.total },
            { id: 'restock', ok: low.length === 0, count: low.length },
            { id: 'expiry', ok: exp.length === 0, count: exp.length, days: reminderDays },
        ].filter(h => (h.id !== 'vendors' || seesVendors(req)) && (h.id !== 'receivables' || seesKhata(req))),
    });
});

// recent money movements for "Cashflow Activity": title by direction, who, and how (account / kind)
async function cashflowRows(t, txns) {
    if (!txns.length) return [];
    const partyIds = [...new Set(txns.map(x => x.partyId).filter(Boolean))];
    const [parties, accounts, expenses, salePays] = await Promise.all([
        prisma.party.findMany({ where: { tenantId: t, id: { in: partyIds } }, select: { id: true, name: true, type: true } }),
        prisma.account.findMany({ where: { tenantId: t }, select: { id: true, name: true, type: true } }),
        prisma.expense.findMany({ where: { tenantId: t, id: { in: txns.filter(x => x.type === 'EXPENSE' && x.refId).map(x => x.refId) } }, select: { id: true, categoryName: true, payee: true } }),
        prisma.salePayment.findMany({ where: { tenantId: t, saleId: { in: txns.filter(x => x.type === 'SALE' && x.refId).map(x => x.refId) } }, select: { saleId: true, accountId: true, method: true } }),
    ]);
    const P = Object.fromEntries(parties.map(x => [x.id, x])), A = Object.fromEntries(accounts.map(x => [x.id, x])), E = Object.fromEntries(expenses.map(x => [x.id, x]));
    const via = a => ({ CASH: 'Cash', BANK: 'Bank', WALLET: 'Wallet' }[a && a.type] || 'Cash');
    const METHOD = { CASH: 'Cash', CARD: 'Card', BANK: 'Bank' };
    return txns.map(x => {
        const amount = N(x.amount), party = x.partyId && P[x.partyId], acct = A[x.accountId], exp = x.refId && E[x.refId];
        let who = party ? party.name : '';
        if (!who) who = x.type === 'SALE' ? 'Walk-in sale' : x.type === 'SALE_RETURN' ? 'Walk-in refund' : x.type === 'EXPENSE' ? ((exp && (exp.categoryName || exp.payee)) || x.note || 'Expense') : (x.note || x.refNo || TXN_LABEL[x.type] || x.type);
        let kind;
        if (x.type === 'SALE') { const sp = salePays.find(s => s.saleId === x.refId && s.accountId === x.accountId); kind = sp ? METHOD[sp.method] || via(acct) : via(acct); }
        else if (amount < 0 && x.type === 'EXPENSE') kind = 'Expense';
        else if (amount < 0 && (x.type === 'PURCHASE' || (party && party.type === 'VENDOR'))) kind = 'Vendor';
        else if (amount < 0 && x.type === 'SALE_RETURN') kind = 'Refund';
        else if (amount < 0 && (x.type === 'PAYROLL' || x.type === 'ADVANCE')) kind = 'Salary';
        else if (x.type === 'CAPITAL_IN') kind = 'Capital';
        else if (x.type === 'DRAWING') kind = 'Drawing';
        else kind = via(acct);
        return { id: x.id, date: x.date, type: x.type, title: amount >= 0 ? 'Payment In' : 'Payment Out', party: who, kind, amount, account: acct ? acct.name : '' };
    });
}

// ── Reports › Sales (Sales Analytics, Product-wise, Category-wise) ──
router.get('/sales', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const p = reports.previousOf(r);
    const [series, prevAgg, sold, pays, dueAgg] = await Promise.all([
        reports.dailySeries(t, r),
        prisma.sale.aggregate({ where: { tenantId: t, deletedAt: null, date: within(p) }, _sum: { total: true, tax: true, due: true }, _count: { _all: true } }),
        reports.productSales(t, r),
        prisma.salePayment.groupBy({ by: ['method'], where: { tenantId: t, deletedAt: null, sale: { is: { deletedAt: null, date: within(r) } } }, _sum: { amount: true } }),
        prisma.sale.aggregate({ where: { tenantId: t, deletedAt: null, date: within(r) }, _sum: { due: true } }),
    ]);
    const kpis = { count: sumBy(series, 'count'), total: sumBy(series, 'total'), tax: sumBy(series, 'tax'), due: sumBy(series, 'due') };
    const previous = { count: prevAgg._count._all, total: N(prevAgg._sum.total), tax: N(prevAgg._sum.tax), due: N(prevAgg._sum.due) };
    const LABEL = { CASH: 'Cash', CARD: 'Card', BANK: 'Bank' };
    const payments = pays.map(x => ({ method: x.method, label: LABEL[x.method] || x.method, amount: N(x._sum.amount) })).filter(x => x.amount > 0);
    if (N(dueAgg._sum.due) > 0) payments.push({ method: 'CREDIT', label: 'Credit (Udhar)', amount: N(dueAgg._sum.due) });
    payments.sort((a, b) => b.amount - a.amount);
    const byRevenue = [...sold].sort((a, b) => b.revenue - a.revenue);
    const cost = seesCost(req);
    res.json({
        range: rangeView(r), seesCost: cost, kpis, previous, deltas: reports.deltas(kpis, previous, ['count', 'total', 'tax', 'due']),
        daily: series.map(d => ({ day: d.day, count: d.count, subtotal: d.subtotal, discount: d.discount, tax: d.tax, total: d.total, due: d.due })),
        top: byRevenue.filter(x => x.revenue > 0).slice(0, 10).map(x => ({ name: x.name, revenue: x.revenue })),
        payments, products: cost ? byRevenue : byRevenue.map(noCost), categories: cost ? reports.byCategory(sold) : reports.byCategory(sold).map(noCost),
    });
});

// ── Reports › Purchases (Summary, Supplier-wise, Outstanding Payables) ──
router.get('/purchases', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const p = reports.previousOf(r);
    const [cur, prev, pay] = await Promise.all([reports.purchaseSummary(t, r), reports.purchaseSummary(t, p), reports.payables(t)]);
    const days = new Map(r.days.map(d => [d, { day: d, count: 0, subtotal: 0, discount: 0, tax: 0, total: 0, paid: 0, due: 0 }]));
    for (const x of cur.list) {
        const k = dates.ymd(x.date, r.tz);
        if (!days.has(k)) days.set(k, { day: k, count: 0, subtotal: 0, discount: 0, tax: 0, total: 0, paid: 0, due: 0 });
        const o = days.get(k); o.count++; for (const f of ['subtotal', 'discount', 'tax', 'total', 'paid', 'due']) o[f] += N(x[f]);
    }
    const sup = new Map();
    const vendorRow = (id, name) => { if (!sup.has(id)) sup.set(id, { vendorId: id, name, count: 0, total: 0, paid: 0, due: 0, returns: 0 }); return sup.get(id); };
    for (const x of cur.list) { const o = vendorRow(x.vendorId, x.vendorName); o.count++; o.total += N(x.total); o.paid += N(x.paid); o.due += N(x.due); }
    for (const x of cur.returnsList) vendorRow(x.vendorId, x.vendorName).returns += N(x.total);
    const k = ['count', 'total', 'tax', 'due', 'returns'];
    const pick = s => Object.fromEntries(k.map(f => [f, s[f]]));
    res.json({
        range: rangeView(r), kpis: pick(cur), previous: pick(prev), deltas: reports.deltas(pick(cur), pick(prev), k),
        daily: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
        suppliers: [...sup.values()].sort((a, b) => b.total - a.total),
        payables: seesVendors(req) ? pay : null,
    });
});

// ── Reports › Inventory (Analytics Overview, Current Stock & Value, Low-Stock, Expiry, Non-Moving) ──
router.get('/inventory', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const valuation = await reports.stockValuation(t);
    const reminderDays = Number(r.loc.expiryReminderDays) || 30;
    const [low, exp, soldInRange, lastSold] = await Promise.all([
        reports.lowStock(t, { valuation }),
        reports.expiring(t, { withinDays: 36500, valuation }),
        prisma.stockMovement.groupBy({ by: ['productId'], where: { tenantId: t, deletedAt: null, type: 'SALE', date: within(r) }, _sum: { qty: true } }),
        prisma.stockMovement.groupBy({ by: ['productId'], where: { tenantId: t, deletedAt: null, type: 'SALE' }, _max: { date: true } }),
    ]);
    const moved = new Set(soldInRange.map(x => x.productId));
    const last = Object.fromEntries(lastSold.map(x => [x.productId, x._max.date]));
    const now = Date.now();
    const nonMoving = valuation.products.filter(x => x.stock > 0 && !moved.has(x.id))
        .map(x => ({ ...x, lastSold: last[x.id] || null, daysIdle: last[x.id] ? Math.floor((now - new Date(last[x.id])) / 86400000) : null }))
        .sort((a, b) => b.value - a.value);
    const cost = seesCost(req), hide = list => (cost ? list : list.map(noCost));
    res.json({
        range: rangeView(r), seesCost: cost,
        kpis: { value: cost ? valuation.value : null, retailValue: valuation.retailValue, activeProducts: valuation.activeCount, units: valuation.units, lowStock: low.length },
        byCategory: cost ? valuation.byCategory : [],
        lowStock: hide(low), register: hide(valuation.products),
        expiry: hide(exp.map(x => ({ ...x, status: x.daysLeft < 0 ? 'Expired' : x.daysLeft <= reminderDays ? 'Expiring soon' : 'OK' }))),
        reminderDays, nonMoving: hide(nonMoving),
    });
});

// ── Reports › Expenses (Summary, Category-wise) ──
router.get('/expenses', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const p = reports.previousOf(r);
    const [rows, prev] = await Promise.all([
        prisma.expense.findMany({ where: { tenantId: t, deletedAt: null, date: within(r) }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 5000 }),
        prisma.expense.aggregate({ where: { tenantId: t, deletedAt: null, date: within(p) }, _sum: { amount: true }, _count: { _all: true } }),
    ]);
    const total = rows.reduce((a, x) => a + N(x.amount), 0);
    const cats = new Map();
    for (const x of rows) { const k = (x.categoryName || '').trim() || 'Uncategorized'; const o = cats.get(k) || { name: k, count: 0, amount: 0 }; o.count++; o.amount += N(x.amount); cats.set(k, o); }
    const daily = new Map(r.days.map(d => [d, { day: d, count: 0, amount: 0 }]));
    for (const x of rows) { const k = dates.ymd(x.date, r.tz); const o = daily.get(k) || { day: k, count: 0, amount: 0 }; o.count++; o.amount += N(x.amount); daily.set(k, o); }
    const kpis = { total, count: rows.length, perDay: r.days.length ? Calc.round(total / r.days.length) : 0 };
    const previous = { total: N(prev._sum.amount), count: prev._count._all };
    res.json({
        range: rangeView(r), kpis, previous, deltas: reports.deltas(kpis, previous, ['total', 'count']),
        byCategory: [...cats.values()].map(o => ({ ...o, share: reports.pct(o.amount, total) })).sort((a, b) => b.amount - a.amount),
        daily: [...daily.values()].sort((a, b) => (a.day < b.day ? -1 : 1)),
        rows: rows.map(x => ({ id: x.id, date: x.date, category: x.categoryName || 'Uncategorized', payee: x.payee, method: x.method, reference: x.reference, note: x.note, amount: N(x.amount) })),
    });
});

// ── Reports › Financial & Khata ──
router.get('/financial', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const [txns, recv, pay, pl, valuation, cash, capital, customers, ledgerSums, pos] = await Promise.all([
        prisma.accountTxn.groupBy({ by: ['type'], where: { tenantId: t, deletedAt: null, date: within(r), type: { notIn: NOT_CASHFLOW } }, _sum: { amount: true } }),
        reports.receivables(t), reports.payables(t), reports.profitAndLoss(t, r), reports.stockValuation(t), reports.cashAndBank(t),
        prisma.capitalTxn.groupBy({ by: ['type'], where: { tenantId: t, deletedAt: null }, _sum: { amount: true } }),
        prisma.party.findMany({ where: { tenantId: t, type: 'CUSTOMER', deletedAt: null }, select: { id: true, name: true, phone: true } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { tenantId: t, deletedAt: null }, _sum: { debit: true, credit: true }, _max: { date: true } }),
        // money in / out by kind (positive and negative sums are kept apart: a type can hold both, e.g. cheques)
        prisma.accountTxn.groupBy({ by: ['type'], where: { tenantId: t, deletedAt: null, date: within(r), type: { notIn: NOT_CASHFLOW }, amount: { gt: 0 } }, _sum: { amount: true } }),
    ]);
    const byType = txns.map(x => { const plus = N((pos.find(p => p.type === x.type) || { _sum: {} })._sum.amount); const net = N(x._sum.amount); return { type: x.type, label: TXN_LABEL[x.type] || x.type, in: plus, out: plus - net }; })
        .sort((a, b) => (b.in + b.out) - (a.in + a.out));
    const moneyIn = sumBy(byType, 'in'), moneyOut = sumBy(byType, 'out');
    const cap = Object.fromEntries(capital.map(x => [x.type, N(x._sum.amount)]));
    const invested = (cap.SETUP || 0) + (cap.INJECTION || 0), withdrawn = (cap.DRAWING || 0) + (cap.DIVIDEND || 0);
    const sums = Object.fromEntries(ledgerSums.map(x => [x.partyId, x]));
    const khata = customers.map(c => {
        const s = sums[c.id];
        const debit = s ? N(s._sum.debit) : 0, credit = s ? N(s._sum.credit) : 0;
        return { id: c.id, name: c.name, phone: c.phone, debit, credit, balance: debit - credit, lastDate: s ? s._max.date : null };
    }).filter(c => c.debit || c.credit).sort((a, b) => b.balance - a.balance);
    const K = seesKhata(req), V = seesVendors(req), C = seesCost(req);
    // net worth needs every part: without one of them only the parts the user may see are sent
    const whole = K && V && C;
    const assets = cash.total + valuation.value + recv.total, liabilities = pay.total;
    res.json({
        range: rangeView(r), sees: { khata: K, vendors: V, cost: C },
        cashflow: { in: moneyIn, out: moneyOut, net: moneyIn - moneyOut, byType },
        receivables: K ? recv : null, payables: V ? pay : null, pl: C ? pl : null,
        netWorth: { cashBank: cash.total, accounts: cash.accounts, stockValue: C ? valuation.value : null, receivables: K ? recv.total : null, payables: V ? pay.total : null,
            assets: whole ? assets : null, liabilities: V ? liabilities : null, netWorth: whole ? assets - liabilities : null, invested, withdrawn },
        khata: K ? khata : [],
    });
});

// ── Reports › Tax & Audit (FBR / Sales Tax, Voided / Deleted Bills) ──
router.get('/tax', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const [series, rates, purchaseTax, purchaseRets, voidSales, voidPurchases, refunds] = await Promise.all([
        reports.dailySeries(t, r),
        prisma.saleItem.groupBy({ by: ['taxRate'], where: { tenantId: t, deletedAt: null, sale: { is: { deletedAt: null, date: within(r) } } }, _sum: { total: true, tax: true }, _count: { _all: true } }),
        prisma.purchase.aggregate({ where: { tenantId: t, deletedAt: null, date: within(r) }, _sum: { tax: true } }),
        prisma.purchaseReturn.findMany({ where: { tenantId: t, deletedAt: null, date: within(r) }, select: { purchaseId: true, total: true } }),
        // a bill the owner deleted (a dummy / test bill: status DELETED) is not a voided bill; the activity log keeps it
        prisma.sale.findMany({ where: { tenantId: t, NOT: { deletedAt: null }, status: { not: 'DELETED' }, OR: [{ date: within(r) }, { deletedAt: within(r) }] }, orderBy: { deletedAt: 'desc' }, take: 1000 }),
        prisma.purchase.findMany({ where: { tenantId: t, NOT: { deletedAt: null }, OR: [{ date: within(r) }, { deletedAt: within(r) }] }, orderBy: { deletedAt: 'desc' }, take: 1000 }),
        prisma.saleReturn.findMany({ where: { tenantId: t, deletedAt: null, date: within(r) }, orderBy: { date: 'desc' }, take: 1000 }),
    ]);
    // a debit note gives back its share of the purchase's tax (a return carries the purchase's tax ÷ total), so it lowers input tax
    const retPurchases = purchaseRets.length ? await prisma.purchase.findMany({ where: { tenantId: t, id: { in: [...new Set(purchaseRets.map(x => x.purchaseId))] } }, select: { id: true, tax: true, total: true } }) : [];
    const PUR = Object.fromEntries(retPurchases.map(x => [x.id, x]));
    const inputTaxReturns = purchaseRets.reduce((a, x) => { const p = PUR[x.purchaseId]; return a + (p && N(p.total) > 0 ? Calc.round(N(x.total) * N(p.tax) / N(p.total)) : 0); }, 0);
    const outputTax = sumBy(series, 'tax'), returnsTax = sumBy(series, 'returnsTax'), grossInputTax = N(purchaseTax._sum.tax), inputTax = grossInputTax - inputTaxReturns;
    const taxable = sumBy(series, 'total') - outputTax;
    res.json({
        range: rangeView(r),
        kpis: { taxableSales: taxable, outputTax, returnsTax, netOutputTax: outputTax - returnsTax, grossInputTax, inputTaxReturns, inputTax, netTax: outputTax - returnsTax - inputTax, invoices: sumBy(series, 'count') },
        byRate: rates.map(x => ({ rate: x.taxRate, lines: x._count._all, taxable: N(x._sum.total) - N(x._sum.tax), tax: N(x._sum.tax) })).sort((a, b) => b.rate - a.rate),
        daily: series.map(d => ({ day: d.day, count: d.count, taxable: d.total - d.tax, tax: d.tax, returnsTax: d.returnsTax, net: d.tax - d.returnsTax })),
        voided: [
            ...voidSales.map(s => ({ kind: 'Sale', id: s.id, number: s.number, date: s.date, deletedAt: s.deletedAt, party: s.customerName, total: N(s.total), by: s.cashierName })),
            ...voidPurchases.map(s => ({ kind: 'Purchase', id: s.id, number: s.number, date: s.date, deletedAt: s.deletedAt, party: s.vendorName, total: N(s.total), by: s.userName })),
        ].sort((a, b) => new Date(b.deletedAt) - new Date(a.deletedAt)),
        refunds: refunds.map(x => ({ id: x.id, number: x.number, date: x.date, saleNumber: x.saleNumber, customerName: x.customerName, total: N(x.total), tax: N(x.tax), refundMethod: x.refundMethod, userName: x.userName, reason: x.reason })),
    });
});

// ── Profit & Loss ──
router.get('/profit-loss', VIEW, COST, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    res.json({ range: rangeView(r), pl: await reports.profitAndLoss(t, r) });
});

// ── Product Performance ──
router.get('/product-performance', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const [products, cats] = await Promise.all([
        reports.productSales(t, r),
        prisma.category.findMany({ where: { tenantId: t, deletedAt: null }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    ]);
    const revenue = sumBy(products, 'revenue'), profit = sumBy(products, 'netProfit');
    const topProfit = products.length ? products.reduce((a, b) => (b.netProfit > a.netProfit ? b : a)) : null;
    const topVolume = products.length ? products.reduce((a, b) => (b.qty > a.qty ? b : a)) : null;
    if (!seesCost(req)) return res.json({ range: rangeView(r), seesCost: false, products: products.map(noCost), categories: cats, summary: { revenue, profit: null, avgMargin: null, topProfit: null, topVolume: topVolume && noCost(topVolume) } });
    res.json({ range: rangeView(r), seesCost: true, products, categories: cats, summary: { revenue, profit, avgMargin: reports.pct(profit, revenue), topProfit, topVolume } });
});

// ── Reminders (Action Center & Alert Dashboard) ──
router.get('/reminders', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const loc = await settings.get(t, 'localization');
    const days = Math.max(1, Number(loc.expiryReminderDays) || 30);
    const valuation = await reports.stockValuation(t);
    const [low, exp, recv, pay] = await Promise.all([
        reports.lowStock(t, { valuation }), reports.expiring(t, { withinDays: days * 2, valuation }), reports.receivables(t), reports.payables(t),
    ]);
    const lowIds = new Set(low.map(x => x.id)), expIds = new Set(exp.map(x => x.id));
    const risk = { healthy: 0, low: 0, out: 0, expiring: 0 };
    for (const x of valuation.products) {
        if (expIds.has(x.id) && x.stock > 0) risk.expiring += x.value;
        else if (x.stock <= 0) risk.out += x.value;
        else if (lowIds.has(x.id)) risk.low += x.value;
        else risk.healthy += x.value;
    }
    const old = o => o.buckets['61-90'] + o.buckets['90+'] > 0;
    const score = Math.max(0, 100 - Math.min(30, low.length) - Math.min(20, 5 * exp.length) - Math.min(25, 5 * recv.parties.filter(old).length) - Math.min(25, 5 * pay.parties.filter(old).length));
    const cost = seesCost(req);
    res.json({
        window: { days, upTo: days * 2 }, seesCost: cost,
        kpis: { overdueCollect: seesKhata(req) ? recv.total : null, olderThan30: seesKhata(req) ? recv.buckets['31-60'] + recv.buckets['61-90'] + recv.buckets['90+'] : null, payablesDue: seesVendors(req) ? pay.total : null, atRisk: new Set([...lowIds, ...expIds]).size, healthScore: score },
        aging: { receivables: seesKhata(req) ? recv.buckets : null, payables: seesVendors(req) ? pay.buckets : null },
        valueAtRisk: cost ? { total: valuation.value, ...risk } : null,
        lowStock: cost ? low : low.map(noCost),
        expiring: exp.map(x => ({ ...x, tier: x.daysLeft < 0 ? 'expired' : x.daysLeft <= days ? 'urgent' : 'upcoming', valueRisk: x.value })).map(x => (cost ? x : noCost(x))),
        customers: seesKhata(req) ? recv.parties : null, suppliers: seesVendors(req) ? pay.parties : null,
    });
});

// ── bill-wise profit: every bill in the period — what it sold, what those goods cost, and the profit ──
// The same rules as Profit & Loss, but per bill: sales without tax, less this bill's returns (whenever they happened);
// cost = the cost of the goods at the time of sale, less goods that came back to stock.
const costOfLine = (cost, baseQty) => Calc.round(N(cost) * (Number(baseQty) || 0));
async function returnsOf(t, saleIds) {
    const by = new Map();
    for (let i = 0; i < saleIds.length; i += 500) {
        const rets = await prisma.saleReturn.findMany({ where: { tenantId: t, deletedAt: null, saleId: { in: saleIds.slice(i, i + 500) } }, select: { saleId: true, total: true, tax: true, items: { where: { deletedAt: null }, select: { cost: true, baseQty: true, restock: true } } } });
        for (const r of rets) {
            const o = by.get(r.saleId) || { revenue: 0, cost: 0 };
            o.revenue += N(r.total) - N(r.tax);
            for (const it of r.items) if (it.restock) o.cost += costOfLine(it.cost, it.baseQty);
            by.set(r.saleId, o);
        }
    }
    return by;
}
const pctOf = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
router.get('/bill-profit', VIEW, COST, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
    let sales = await prisma.sale.findMany({ where: { tenantId: t, deletedAt: null, date: { gte: r.from, lt: r.to } }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 5000,
        select: { id: true, number: true, date: true, customerName: true, total: true, tax: true, costTotal: true, returnedTotal: true, itemsCount: true, status: true, mode: true } });
    if (q) sales = sales.filter(s => s.number.toLowerCase().includes(q) || String(s.customerName || '').toLowerCase().includes(q));
    const rets = await returnsOf(t, sales.map(s => s.id));
    const bills = sales.map(s => {
        const ret = rets.get(s.id) || { revenue: 0, cost: 0 };
        const revenue = N(s.total) - N(s.tax) - ret.revenue, cost = N(s.costTotal) - ret.cost, profit = revenue - cost;
        return { id: s.id, number: s.number, date: s.date, customerName: s.customerName, items: s.itemsCount, mode: s.mode, status: s.status,
            sales: N(s.total), returned: N(s.returnedTotal), revenue, cost, profit, margin: pctOf(profit, revenue) };
    });
    const sum = k => bills.reduce((a, b) => a + b[k], 0);
    const revenue = sum('revenue'), profit = sum('profit');
    res.json({ range: rangeView(r), totals: { bills: bills.length, sales: sum('sales'), returned: sum('returned'), revenue, cost: sum('cost'), profit, margin: pctOf(profit, revenue), loss: bills.filter(b => b.profit < 0).length },
        bills, more: sales.length === 5000 });
});
// one bill, product by product: quantity, purchase price, selling price, profit (returns taken off each line)
router.get('/bill-profit/:id', VIEW, COST, async (req, res) => {
    const t = req.user.tenantId;
    const s = await prisma.sale.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null }, include: { items: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' } } } });
    if (!s) throw new HttpError(404, 'Bill not found.');
    const back = new Map();
    const retItems = s.items.length ? await prisma.saleReturnItem.findMany({ where: { tenantId: t, deletedAt: null, saleItemId: { in: s.items.map(i => i.id) }, ret: { is: { deletedAt: null } } } }) : [];
    for (const ri of retItems) {
        const o = back.get(ri.saleItemId) || { qty: 0, revenue: 0, cost: 0 };
        o.qty += ri.qty; o.revenue += N(ri.total) - N(ri.tax); if (ri.restock) o.cost += costOfLine(ri.cost, ri.baseQty);
        back.set(ri.saleItemId, o);
    }
    const items = s.items.map(i => {
        const b = back.get(i.id) || { qty: 0, revenue: 0, cost: 0 };
        const factor = Number(i.factor) || 1;
        const lineRevenue = N(i.total) - N(i.tax), qty = Number(i.qty) || 0;
        const revenue = lineRevenue - b.revenue, cost = costOfLine(i.cost, i.baseQty) - b.cost, profit = revenue - cost;
        return {
            id: i.id, name: i.variantLabel ? `${i.name} (${i.variantLabel})` : i.name, unit: i.unitName, qty, returnedQty: Calc.q3(b.qty), netQty: Calc.q3(qty - b.qty),
            purchasePrice: Calc.round(N(i.cost) / factor), // per sale unit (cost is kept per base unit)
            sellingPrice: qty ? Calc.round(lineRevenue / qty) : 0, // what was actually charged per unit, after discounts, without tax
            listPrice: N(i.price), revenue, cost, profit, margin: pctOf(profit, revenue), noCost: !N(i.cost),
        };
    });
    const sum = k => items.reduce((a, x) => a + x[k], 0);
    const revenue = sum('revenue'), profit = sum('profit');
    res.json({
        bill: { id: s.id, number: s.number, date: s.date, customerName: s.customerName, cashierName: s.cashierName, mode: s.mode, status: s.status, sales: N(s.total), tax: N(s.tax), discount: N(s.discount), returned: N(s.returnedTotal) },
        items, totals: { revenue, cost: sum('cost'), profit, margin: pctOf(profit, revenue), noCost: items.filter(x => x.noCost).length },
    });
});

// ── vendor report (the Android app's "Vendor Reports"): per vendor, within the period, what was bought, returned and
// paid, and what is owed now. Vendor khata: credit = we owe more (purchase), debit = we owe less (payment, return).
router.get('/vendors', VIEW, VENDORS, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const vendors = await prisma.party.findMany({ where: { tenantId: t, type: 'VENDOR', deletedAt: null }, select: { id: true, name: true, phone: true, contactPerson: true, city: true }, orderBy: { name: 'asc' } });
    const ids = vendors.map(v => v.id);
    const [bal, sums] = ids.length ? await Promise.all([
        ledger.balances(t, { partyIds: ids, type: 'VENDOR' }),
        prisma.ledgerEntry.groupBy({ by: ['partyId', 'type'], where: { tenantId: t, deletedAt: null, partyId: { in: ids }, date: { gte: r.from, lt: r.to } }, _sum: { debit: true, credit: true } }),
    ]) : [{}, []];
    const per = new Map(ids.map(id => [id, { purchased: 0, returned: 0, paid: 0 }]));
    for (const s of sums) {
        const v = per.get(s.partyId);
        const debit = N(s._sum.debit || 0), credit = N(s._sum.credit || 0);
        if (s.type === 'PURCHASE' || s.type === 'BILL') v.purchased += credit - debit; // BILL: goods received entered on the phone (amount only)
        else if (s.type === 'PURCHASE_RETURN' || s.type === 'CREDIT') v.returned += debit - credit; // CREDIT: return / credit entered on the phone
        else if (s.type === 'PAYMENT_OUT' || s.type === 'CHEQUE') v.paid += debit - credit;
        else if (s.type === 'PAYMENT_IN') v.paid -= credit - debit; // money the vendor gave back (refund of an advance)
    }
    const rows = vendors.map(v => ({ id: v.id, name: v.name, phone: v.phone, contactPerson: v.contactPerson, city: v.city, ...per.get(v.id), balance: bal[v.id] || 0 }))
        .filter(v => v.purchased || v.returned || v.paid || v.balance)
        .sort((a, b) => b.balance - a.balance || b.purchased - a.purchased);
    const sum = k => rows.reduce((a, v) => a + v[k], 0);
    res.json({
        range: rangeView(r),
        totals: { purchased: sum('purchased'), returned: sum('returned'), paid: sum('paid'), payable: rows.reduce((a, v) => a + Math.max(0, v.balance), 0), advance: rows.reduce((a, v) => a + Math.max(0, -v.balance), 0), vendors: rows.length },
        vendors: rows,
    });
});

// ── phone app reports ──

// All customers / all vendors over a period: opening balance, what went out and came in, closing balance, today's
// balance, the last payment and the next promise / pay-by date. Customer: out = udhaar / sales (debit), in = money
// received / returns (credit), balance = they owe. Vendor: out = bills / purchases (credit), in = paid / returns
// (debit), balance = the shop owes.
router.get('/parties', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const type = String(req.query.type || '').toUpperCase() === 'VENDOR' ? 'VENDOR' : 'CUSTOMER';
    if (type === 'VENDOR' ? !seesVendors(req) : !seesKhata(req)) throw new HttpError(403, type === 'VENDOR' ? 'You do not have permission to see vendor details and balances. Ask the shop owner.' : 'You do not have permission to see customer balances (udhaar). Ask the shop owner.');
    const vendor = type === 'VENDOR';
    const r = await reports.rangeFor(t, req.query);
    const parties = await prisma.party.findMany({ where: { tenantId: t, type, deletedAt: null }, orderBy: { name: 'asc' } });
    const ids = parties.map(p => p.id);
    if (!ids.length) return res.json({ range: rangeView(r), type, rows: [], totals: { opening: 0, out: 0, in: 0, closing: 0, receivable: 0, advance: 0, balance: 0 } });
    const base = { tenantId: t, deletedAt: null, partyId: { in: ids } };
    const [before, during, all, lastPay, open] = await Promise.all([
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { ...base, date: { lt: r.from } }, _sum: { debit: true, credit: true } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { ...base, date: within(r) }, _sum: { debit: true, credit: true } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: base, _sum: { debit: true, credit: true } }),
        prisma.ledgerEntry.groupBy({ by: ['partyId'], where: { ...base, type: { in: vendor ? ['PAYMENT_OUT', 'CHEQUE'] : ['PAYMENT_IN', 'CHEQUE'] } }, _max: { date: true } }),
        vendor ? prisma.vendorDue.findMany({ where: { tenantId: t, deletedAt: null, status: 'PENDING', partyId: { in: ids } }, orderBy: { dueDate: 'asc' } })
            : prisma.paymentPromise.findMany({ where: { tenantId: t, deletedAt: null, status: 'PENDING', partyId: { in: ids } }, orderBy: { promisedDate: 'asc' } }),
    ]);
    const net = row => (row ? (vendor ? N(row._sum.credit) - N(row._sum.debit) : N(row._sum.debit) - N(row._sum.credit)) : 0);
    const of = (list, id) => list.find(x => x.partyId === id);
    const rows = parties.map(p => {
        const d = of(during, p.id), opening = net(of(before, p.id));
        const out = d ? N(vendor ? d._sum.credit : d._sum.debit) : 0, inn = d ? N(vendor ? d._sum.debit : d._sum.credit) : 0;
        const next = open.find(x => x.partyId === p.id);
        const lp = of(lastPay, p.id);
        return {
            id: p.id, name: p.name, contactPerson: p.contactPerson, phone: p.phone, city: p.city,
            opening, out, in: inn, closing: opening + out - inn, balance: net(of(all, p.id)),
            lastPaymentAt: lp ? lp._max.date : null, nextDate: next ? (vendor ? next.dueDate : next.promisedDate) : null, nextAmount: next ? N(next.amount) : 0,
        };
    }).filter(x => x.opening || x.out || x.in || x.balance);
    const sum = k => rows.reduce((a, x) => a + x[k], 0);
    res.json({
        range: rangeView(r), type, rows,
        totals: { opening: sum('opening'), out: sum('out'), in: sum('in'), closing: sum('closing'), balance: sum('balance'),
            receivable: rows.reduce((a, x) => a + Math.max(0, x.balance), 0), advance: rows.reduce((a, x) => a + Math.max(0, -x.balance), 0) },
    });
});

// All payments in and out over a period (customers, vendors and others), with cash vs online and photo markers
router.get('/payments', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const where = { tenantId: t, deletedAt: null, date: within(r) };
    if (['IN', 'OUT'].includes(req.query.direction)) where.direction = req.query.direction;
    if (req.query.mode === 'CASH') where.method = 'CASH';
    else if (req.query.mode === 'ONLINE') where.method = { not: 'CASH' };
    const list = await prisma.payment.findMany({ where, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 3000 });
    const pids = [...new Set(list.map(p => p.partyId).filter(Boolean))];
    const [parties, photos, all] = await Promise.all([
        pids.length ? prisma.party.findMany({ where: { tenantId: t, id: { in: pids } }, select: { id: true, type: true } }) : [],
        prisma.attachment && list.length ? prisma.attachment.findMany({ where: { tenantId: t, deletedAt: null, refId: { in: list.map(p => p.id) } }, select: { id: true, refId: true, kind: true } }) : [],
        // the totals count every payment of the period, not only the listed ones
        prisma.payment.groupBy({ by: ['direction', 'method'], where: { tenantId: t, deletedAt: null, date: within(r) }, _sum: { amount: true } }),
    ]);
    const typeOf = Object.fromEntries(parties.map(p => [p.id, p.type]));
    const hidden = new Set([...(seesKhata(req) ? [] : ['CUSTOMER']), ...(seesVendors(req) ? [] : ['VENDOR'])]);
    let groups = all;
    if (hidden.size) {
        // the totals without the hidden parties' payments: grouped by party as well, then those parties left out
        groups = await prisma.payment.groupBy({ by: ['direction', 'method', 'partyId'], where: { tenantId: t, deletedAt: null, date: within(r) }, _sum: { amount: true } });
        const ids = [...new Set(groups.map(g => g.partyId).filter(id => id && !typeOf[id]))];
        for (let i = 0; i < ids.length; i += 500) for (const p of await prisma.party.findMany({ where: { tenantId: t, id: { in: ids.slice(i, i + 500) } }, select: { id: true, type: true } })) typeOf[p.id] = p.type;
        groups = groups.filter(g => !(g.partyId && hidden.has(typeOf[g.partyId])));
    }
    const tot = { cashIn: 0, onlineIn: 0, cashOut: 0, onlineOut: 0 };
    for (const g of groups) tot[`${g.method === 'CASH' ? 'cash' : 'online'}${g.direction === 'IN' ? 'In' : 'Out'}`] += N(g._sum.amount);
    res.json({
        range: rangeView(r), hiddenParties: [...hidden],
        totals: { ...tot, in: tot.cashIn + tot.onlineIn, out: tot.cashOut + tot.onlineOut, net: tot.cashIn + tot.onlineIn - tot.cashOut - tot.onlineOut },
        rows: list.filter(p => !(p.partyId && hidden.has(typeOf[p.partyId]))).map(p => ({ id: p.id, number: p.number, date: p.date, direction: p.direction, partyId: p.partyId, partyName: p.partyName, partyType: p.partyId ? typeOf[p.partyId] || '' : '',
            method: p.method, mode: p.method === 'CASH' ? 'CASH' : 'ONLINE', amount: N(p.amount), reference: p.reference, note: p.note, photos: photos.filter(a => a.refId === p.id).map(a => ({ id: a.id, kind: a.kind })) })),
    });
});

// Godown-wise stock: for every place (godowns, addas and the shop counter) and product, the stock at the start of the
// period, what came in, what went out, and the stock now. ?at=<locationId> | SHOP | ALL
router.get('/location-stock', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const at = String(req.query.at || 'ALL');
    const locs = await prisma.location.findMany({ where: { tenantId: t, deletedAt: null }, orderBy: [{ kind: 'asc' }, { name: 'asc' }] });
    if (at !== 'ALL' && at !== 'SHOP' && !locs.some(l => l.id === at)) throw new HttpError(400, 'That godown / adda was not found.');
    const where = { tenantId: t, deletedAt: null, ...(at === 'ALL' ? {} : { locationId: at === 'SHOP' ? null : at }) };
    const [before, inn, out, now, products] = await Promise.all([
        prisma.stockMovement.groupBy({ by: ['productId', 'locationId'], where: { ...where, date: { lt: r.from } }, _sum: { qty: true } }),
        prisma.stockMovement.groupBy({ by: ['productId', 'locationId'], where: { ...where, date: within(r), qty: { gt: 0 } }, _sum: { qty: true } }),
        prisma.stockMovement.groupBy({ by: ['productId', 'locationId'], where: { ...where, date: within(r), qty: { lt: 0 } }, _sum: { qty: true } }),
        prisma.stockMovement.groupBy({ by: ['productId', 'locationId'], where, _sum: { qty: true } }),
        prisma.product.findMany({ where: { tenantId: t, deletedAt: null, type: { notIn: ['SERVICE', 'VARIANT'] } }, select: { id: true, name: true, stockAlert: true, stockAlertOn: true, baseUnitId: true } }),
    ]);
    const units = Object.fromEntries((await prisma.unit.findMany({ where: { tenantId: t }, select: { id: true, shortCode: true } })).map(u => [u.id, u.shortCode]));
    const key = (p, l) => `${p}|${l || ''}`;
    const m = new Map();
    const add = (rows, field, sign = 1) => { for (const x of rows) { const k = key(x.productId, x.locationId); const row = m.get(k) || { productId: x.productId, locationId: x.locationId || null, opening: 0, in: 0, out: 0, current: 0 }; row[field] = Calc.q3(row[field] + sign * (x._sum.qty || 0)); m.set(k, row); } };
    add(before, 'opening'); add(inn, 'in'); add(out, 'out', -1); add(now, 'current');
    const prod = Object.fromEntries(products.map(p => [p.id, p]));
    const placeName = id => (id ? (locs.find(l => l.id === id) || {}).name || '—' : 'Shop counter');
    // the shop counter is listed only when asked for, or for products that are kept in godowns too
    const rows = [...m.values()].filter(x => prod[x.productId] && (x.opening || x.in || x.out || x.current)).map(x => {
        const p = prod[x.productId];
        return { ...x, name: p.name, unit: units[p.baseUnitId] || '', place: placeName(x.locationId), status: x.current <= 0 ? 'OUT' : reports.alertLevel(p) > 0 && x.current <= reports.alertLevel(p) ? 'LOW' : 'OK' };
    }).filter(x => at !== 'ALL' || x.locationId).sort((a, b) => a.place.localeCompare(b.place) || a.name.localeCompare(b.name));
    res.json({ range: rangeView(r), at, locations: locs.map(l => ({ id: l.id, kind: l.kind, name: l.name, address: l.address, city: l.city })), rows });
});

module.exports = { router, mount: '/api/reports' };
