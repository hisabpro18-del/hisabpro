// Reports for the December 2026 requirements: Inactive Customers (+ follow-ups), Best Selling Products, User-wise
// Sales, the dashboard's Profit switch, and cost / profit hidden from users without "View cost price & profit".
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { prisma } = require('../src/db');

const DAY = 86400000;
const ago = n => new Date(Date.now() - n * DAY);
const backdate = (id, n) => prisma.sale.update({ where: { id }, data: { date: ago(n), createdAt: ago(n) } }).then(() =>
    prisma.stockMovement.updateMany({ where: { refId: id }, data: { date: ago(n) } }));

test('reports v4: inactive customers, best sellers, user-wise sales, profit and cost rules', async t => {
    const h = await setup();
    const A = (await h.post('/api/inventory/products', { name: 'Alpha Juice', retailPrice: 10000, cost: 6000, openingStock: 100 })).data.id;
    const B = (await h.post('/api/inventory/products', { name: 'Bravo Soap', retailPrice: 5000, cost: 2000, openingStock: 100 })).data.id;
    const cust = async (name, phone, group) => (await h.post('/api/pos/customers', { name, phone, group })).data;
    const old = await cust('Old Friend', '03001112233', 'WHOLESALE');
    const regular = await cust('Daily Buyer', '03004445566');
    const never = await cust('Never Came', '03007778899');
    const fresh = await cust('Brand New', '03009990000');
    await prisma.party.update({ where: { id: never.id }, data: { createdAt: ago(60) } });
    const sell = async (body, tk) => { const r = await h.post('/api/pos/sales', body, tk); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
    const cash = amount => [{ method: 'CASH', amount }];

    // Old Friend: two bills, 45 and 40 days ago; Daily Buyer: today
    const s1 = await sell({ mode: 'CREDIT', customerId: old.id, items: [{ productId: A, qty: 2 }], payments: cash(20000) });
    const s2 = await sell({ mode: 'CREDIT', customerId: old.id, items: [{ productId: B, qty: 1 }], payments: cash(5000) });
    await backdate(s1.id, 45); await backdate(s2.id, 40);
    await sell({ mode: 'CREDIT', customerId: regular.id, items: [{ productId: A, qty: 1 }], payments: cash(10000) });
    // today, walk-in: Alpha ×3, Bravo ×9 (2 Bravo come back)
    await sell({ items: [{ productId: A, qty: 3 }], payments: cash(30000) });
    const big = await sell({ items: [{ productId: B, qty: 9 }], payments: cash(45000) });
    const ret = await h.post('/api/pos/returns', { saleId: big.id, items: [{ saleItemId: big.items[0].id, qty: 2 }] });
    assert.equal(ret.status, 200, JSON.stringify(ret.data));

    const cashier = await h.user('CASHIER', ['sales.create']);
    const manager = await h.user('MANAGER', ['reports.view']); // reports, but no cost / profit and no export

    await t.test('inactive customers: not seen for N days, visits, last purchase; never-bought only when asked', async () => {
        const r = (await h.get('/api/reports/inactive-customers?days=30')).data;
        const names = r.rows.map(x => x.name);
        assert.deepEqual(names, ['Old Friend']);
        const o = r.rows[0];
        assert.equal(o.visits, 2);
        assert.equal(o.lastAmount, 5000, 'the bill of the last visit');
        assert.equal(o.daysSince, 40);
        assert.equal(o.spent, 25000);
        assert.equal(o.group, 'WHOLESALE');
        const withNever = (await h.get('/api/reports/inactive-customers?days=30&never=1')).data;
        assert.deepEqual(withNever.rows.map(x => x.name).sort(), ['Never Came', 'Old Friend'], 'a customer added today is not lost yet');
        assert.equal(withNever.totals.neverVisited, 1);
        assert.equal((await h.get('/api/reports/inactive-customers?days=45')).data.rows.length, 0, '40 days < 45');
        assert.equal((await h.get('/api/reports/inactive-customers', cashier)).status, 403);
        assert.equal((await h.get('/api/reports/inactive-customers', manager)).status, 200);
        assert.ok(fresh.id);
    });

    await t.test('follow-ups: written per customer, due when the next date has passed, done closes it', async () => {
        const f = await h.post('/api/reports/followups', { partyId: old.id, kind: 'CALL', note: 'Will come on Friday', nextDate: new Date(Date.now() - DAY).toISOString() });
        assert.equal(f.status, 200, JSON.stringify(f.data));
        assert.equal(f.data.status, 'OPEN');
        let o = (await h.get('/api/reports/inactive-customers?days=30')).data.rows[0];
        assert.equal(o.contacted, true);
        assert.equal(o.due, true);
        assert.equal(o.lastFollowUp.kind, 'CALL');
        assert.equal((await h.patch('/api/reports/followups/' + f.data.id, { status: 'DONE' })).data.status, 'DONE');
        o = (await h.get('/api/reports/inactive-customers?days=30')).data.rows[0];
        assert.equal(o.due, false);
        const list = (await h.get('/api/reports/followups?partyId=' + old.id)).data;
        assert.equal(list.length, 1);
        assert.equal(list[0].note, 'Will come on Friday');
        assert.equal((await h.post('/api/reports/followups', { partyId: 'nope', note: 'x' })).status, 404);
        assert.equal((await h.post('/api/reports/followups', { partyId: old.id, kind: 'NOTE' })).status, 400, 'a note or a date');
        assert.equal((await h.post('/api/reports/followups', { partyId: old.id, kind: 'WHATSAPP', note: 'sent' }, cashier)).status, 403);
    });

    await t.test('best sellers: ranked by quantity or amount, returns taken off, the period chosen, profit only with cost.view', async () => {
        const month = (await h.get('/api/reports/best-sellers?preset=month')).data;
        assert.deepEqual(month.rows.map(r => [r.name, r.qty]), [['Bravo Soap', 7], ['Alpha Juice', 4]], 'by quantity: 9 − 2 returned');
        assert.equal(month.rows[0].rank, 1);
        assert.equal(month.rows[0].returnedQty, 2);
        assert.equal(month.rows[1].revenue, 40000);
        assert.equal(month.rows[1].stock, 94, '100 − 2 − 1 − 3 (the 45-day-old bill is out of this month only)');
        assert.equal(month.rows[1].profit, 16000);
        assert.equal(month.totals.revenue, 75000);
        const byAmount = (await h.get('/api/reports/best-sellers?preset=month&sort=amount')).data;
        assert.deepEqual(byAmount.rows.map(r => r.name), ['Alpha Juice', 'Bravo Soap']);
        const year = (await h.get('/api/reports/best-sellers?preset=year')).data;
        const qty = Object.fromEntries(year.rows.map(r => [r.name, r.qty]));
        // the 45 / 40-day-old bills fall in this year unless today is early January
        if (new Date(ago(45)).getFullYear() === new Date().getFullYear()) assert.deepEqual(qty, { 'Bravo Soap': 8, 'Alpha Juice': 6 });
        const top1 = (await h.get('/api/reports/best-sellers?preset=month&limit=10')).data;
        assert.equal(top1.limit, 10);
        const m = (await h.get('/api/reports/best-sellers?preset=month', manager)).data;
        assert.equal(m.seesCost, false);
        assert.ok(!('profit' in m.rows[0]) && !('profit' in m.totals), 'no profit without cost.view');
    });

    // the cashier's bills today: cash, card, and udhaar (credit); one of them edited (the earlier version kept)
    const c1 = await sell({ items: [{ productId: A, qty: 1 }], payments: cash(10000) }, cashier);
    await sell({ items: [{ productId: B, qty: 1 }], payments: [{ method: 'CARD', amount: 5000 }] }, cashier);
    await sell({ mode: 'CREDIT', customerId: regular.id, items: [{ productId: B, qty: 2 }], payments: [] }, cashier);
    await prisma.sale.update({ where: { id: c1.id }, data: { revision: 1, editedAt: new Date() } });
    await prisma.saleRevision.create({ data: { tenantId: h.tenantId, saleId: c1.id, revision: 1, before: JSON.stringify({ items: [{ name: 'Alpha Juice', qty: 2, price: 10000, total: 20000 }], total: 20000, payments: [{ method: 'CASH', amount: 20000 }] }), after: JSON.stringify({ sale: { total: 10000 }, items: [{ name: 'Alpha Juice', qty: 1, price: 10000, total: 10000 }] }), reason: 'Customer took one', userName: 'Cashier', approvedBy: 'Test Owner' } });
    // one of the owner's bills today is cancelled
    const gone = await sell({ items: [{ productId: A, qty: 1 }], payments: cash(10000) });
    await prisma.sale.update({ where: { id: gone.id }, data: { deletedAt: new Date(), status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'Test Owner', cancelReason: 'Wrong bill' } });

    await t.test('user-wise sales: per user bills, payment split, udhaar, cancelled, edited and refunds', async () => {
        const r = (await h.get('/api/reports/user-sales?preset=today')).data;
        assert.equal(r.all, true);
        const ow = r.users.find(u => u.role === 'OWNER'), ca = r.users.find(u => u.role === 'CASHIER');
        assert.equal(ca.bills, 3);
        assert.equal(ca.sales, 25000);
        assert.equal(ca.cash, 10000);
        assert.equal(ca.card, 5000);
        assert.equal(ca.credit, 10000);
        assert.equal(ca.editedBills, 1);
        assert.equal(ow.bills, 3, 'Daily Buyer, Alpha ×3, Bravo ×9 — the cancelled one is not a bill');
        assert.equal(ow.cancelledCount, 1);
        assert.equal(ow.cancelledAmount, 10000);
        assert.equal(ow.refundsCount, 1);
        assert.equal(ow.refunds, 10000);
        assert.equal(ow.net, ow.sales - 10000);
        assert.equal(r.totals.bills, 6);
        assert.ok(r.terminals.some(x => x.id === 'WEB' && x.bills === 6));
        assert.equal((await h.get('/api/reports/user-sales?preset=today&deviceId=some-pc')).data.totals.bills, 0, 'a PC filter');
    });

    await t.test('user-wise detail: bills, products, cancelled list, edited with its earlier version; invoice search', async () => {
        const users = (await h.get('/api/reports/user-sales?preset=today')).data.users;
        const ca = users.find(u => u.role === 'CASHIER'), ow = users.find(u => u.role === 'OWNER');
        const d = (await h.get(`/api/reports/user-sales/${ca.id}?preset=today`)).data;
        assert.equal(d.bills.length, 3);
        assert.equal(d.totals.sales, 25000);
        assert.equal(d.totals.profit, 25000 - 6000 - 3 * 2000, 'profit for the admin (cost.view)');
        assert.equal(d.edited.length, 1);
        assert.equal(d.edited[0].revisions[0].before.items[0].qty, 2);
        assert.equal(d.edited[0].revisions[0].after.total, 10000);
        assert.equal(d.edited[0].revisions[0].approvedBy, 'Test Owner');
        assert.deepEqual(d.products.map(p => [p.name, p.qty]).sort(), [['Alpha Juice', 1], ['Bravo Soap', 3]]);
        const o = (await h.get(`/api/reports/user-sales/${ow.id}?preset=today`)).data;
        assert.equal(o.cancelled.length, 1);
        assert.equal(o.cancelled[0].cancelReason, 'Wrong bill');
        assert.equal(o.refunds.length, 1);
        const found = (await h.get(`/api/reports/user-sales/ALL?preset=today&q=${encodeURIComponent(gone.number)}`)).data;
        assert.equal(found.cancelled.length + found.bills.length, 1);
    });

    await t.test('a cashier sees only their own figures, without profit', async () => {
        const r = await h.get('/api/reports/user-sales?preset=today', cashier);
        assert.equal(r.status, 200);
        assert.equal(r.data.all, false);
        assert.equal(r.data.users.length, 1);
        assert.equal(r.data.users[0].bills, 3);
        const me = r.data.users[0].id;
        const mine = (await h.get(`/api/reports/user-sales/${me}?preset=today`, cashier)).data;
        assert.equal(mine.bills.length, 3);
        assert.ok(!('profit' in mine.totals));
        const owner = (await h.get('/api/reports/user-sales?preset=today')).data.users.find(u => u.role === 'OWNER');
        assert.equal((await h.get(`/api/reports/user-sales/${owner.id}?preset=today`, cashier)).status, 403);
        assert.equal((await h.get('/api/reports/user-sales/ALL?preset=today', cashier)).status, 403);
    });

    await t.test('without cost.view: no cost or profit in reports; Bill-Wise Profit closed', async () => {
        const pp = (await h.get('/api/reports/product-performance?preset=month', manager)).data;
        assert.equal(pp.seesCost, false);
        assert.equal(pp.products[0].netProfit, null);
        assert.equal(pp.products[0].cogs, null);
        assert.equal(pp.summary.profit, null);
        assert.ok(pp.products[0].revenue > 0);
        assert.equal((await h.get('/api/reports/bill-profit?preset=month', manager)).status, 403);
        const inv = (await h.get('/api/reports/inventory', manager)).data;
        assert.equal(inv.kpis.value, null);
        assert.equal(inv.register[0].cost, null);
        const sales = (await h.get('/api/reports/sales?preset=month', manager)).data;
        assert.equal(sales.categories[0].netProfit, null);
        const own = (await h.get('/api/reports/product-performance?preset=month')).data;
        assert.ok(own.products[0].netProfit !== null, 'the owner sees them');
        assert.equal((await h.get('/api/reports/bill-profit?preset=month')).status, 200);
    });

    await t.test('reports.view alone: no customer or vendor balances, no cost or profit, no payables; Profit & Loss closed', async () => {
        const vend = (await h.post('/api/parties', { type: 'VENDOR', name: 'Supplier Co', openingBalance: 300000 })).data;
        assert.equal((await h.post('/api/finance/payments', { direction: 'IN', partyId: regular.id, amount: 2000, method: 'CASH' })).status, 200);
        assert.equal((await h.post('/api/finance/payments', { direction: 'OUT', partyId: vend.id, amount: 3000, method: 'CASH' })).status, 200);
        assert.equal((await h.post('/api/finance/payments', { direction: 'IN', amount: 500, method: 'CASH', note: 'Scrap sold' })).status, 200);
        const fin = (await h.get('/api/reports/financial?preset=month', manager)).data;
        assert.equal(fin.receivables, null);
        assert.equal(fin.payables, null);
        assert.equal(fin.pl, null);
        assert.deepEqual(fin.khata, []);
        assert.equal(fin.netWorth.stockValue, null);
        assert.equal(fin.netWorth.receivables, null);
        assert.equal(fin.netWorth.payables, null);
        assert.equal(fin.netWorth.netWorth, null);
        assert.equal(typeof fin.cashflow.net, 'number', 'cash flow stays');
        const own = (await h.get('/api/reports/financial?preset=month')).data;
        assert.ok(own.receivables.total > 0 && own.payables.total > 0 && own.khata.length && typeof own.netWorth.netWorth === 'number', 'the owner sees all of it');
        assert.equal((await h.get('/api/reports/profit-loss?preset=month', manager)).status, 403);
        assert.equal((await h.get('/api/reports/parties?type=CUSTOMER&preset=month', manager)).status, 403);
        assert.equal((await h.get('/api/reports/parties?type=VENDOR&preset=month', manager)).status, 403);
        assert.equal((await h.get('/api/reports/vendors?preset=month', manager)).status, 403);
        assert.equal((await h.get('/api/reports/parties?type=CUSTOMER&preset=month')).status, 200);
        assert.equal((await h.get('/api/reports/purchases?preset=month', manager)).data.payables, null);
        assert.ok((await h.get('/api/reports/purchases?preset=month')).data.payables);
        const dash = (await h.get('/api/reports/dashboard?preset=month', manager)).data;
        assert.equal(dash.live.receivable, null);
        assert.equal(dash.live.payable, null);
        assert.ok(!dash.health.some(x => x.id === 'vendors' || x.id === 'receivables'));
        assert.equal(typeof (await h.get('/api/reports/dashboard?preset=month')).data.live.receivable, 'number');
        const rem = (await h.get('/api/reports/reminders', manager)).data;
        assert.equal(rem.kpis.overdueCollect, null);
        assert.equal(rem.kpis.payablesDue, null);
        assert.equal(rem.customers, null);
        assert.equal(rem.suppliers, null);
        assert.equal(rem.aging.receivables, null);
        const pay = (await h.get('/api/reports/payments?preset=month', manager)).data;
        assert.deepEqual(pay.rows.map(r => r.note), ['Scrap sold'], 'only payments of no customer or vendor');
        assert.equal(pay.totals.in, 500);
        assert.equal(pay.totals.out, 0);
        const all = (await h.get('/api/reports/payments?preset=month')).data;
        assert.equal(all.rows.length, 3);
        assert.equal(all.totals.in, 2500);
        // with the keys, each part comes back
        const khataOnly = await h.user('MANAGER', ['reports.view', 'khata.view']);
        const k = (await h.get('/api/reports/financial?preset=month', khataOnly)).data;
        assert.ok(k.receivables && k.khata.length && k.payables === null && k.pl === null);
        assert.equal((await h.get('/api/reports/parties?type=CUSTOMER&preset=month', khataOnly)).status, 200);
        assert.equal((await h.get('/api/reports/payments?preset=month', khataOnly)).data.totals.in, 2500);
    });

    await t.test('dashboard: Profit and Gross Profit leave it when the shop turns them off (reports keep them)', async () => {
        let d = (await h.get('/api/reports/dashboard?preset=month')).data;
        assert.equal(d.showProfit, true);
        assert.equal(typeof d.period.netProfit, 'number');
        assert.equal(typeof d.period.grossProfit, 'number');
        assert.equal((await h.put('/api/settings/pos', { showProfitOnDashboard: false })).status, 200);
        d = (await h.get('/api/reports/dashboard?preset=month')).data;
        assert.equal(d.showProfit, false);
        assert.ok(!('netProfit' in d.period) && !('grossProfit' in d.period));
        assert.ok(!('netProfit' in d.deltas) && !('netProfit' in d.trend[0]));
        assert.equal(typeof d.period.netSales, 'number', 'sales stay');
        const pl = (await h.get('/api/reports/profit-loss?preset=month')).data.pl;
        assert.equal(typeof pl.netProfit, 'number', 'Profit & Loss keeps it');
        await h.put('/api/settings/pos', { showProfitOnDashboard: true });
        const m = (await h.get('/api/reports/dashboard?preset=month', manager)).data;
        assert.equal(m.showProfit, false, 'never for a user without cost.view');
        assert.ok(!('netProfit' in m.period));
    });
});

// the same three reports on a Windows PC (SQLite): they must answer with the same figures there
test('reports v4 on a desktop PC (SQLite)', { timeout: 120000 }, async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { freePort, waitFor, startPC, pcCall } = require('./pc');
    const h = await setup({ name: 'Reports PC Shop' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-rv4-'));
    const port = await freePort();
    const pc = startPC(port, path.join(dir, 'pc.db'), h.base);
    try {
        const call = (method, p, body, token) => pcCall(port, method, p, body, token);
        await waitFor(async () => (await call('GET', '/api/desktop/status').catch(() => null))?.data?.isDesktop, 30000).catch(e => { throw new Error(e.message + '\n' + pc.log().slice(-3000)); });
        const act = await call('POST', '/api/desktop/activate', { serverUrl: h.base, email: h.email, password: 'Owner@12345', name: 'Counter 1' });
        assert.equal(act.status, 200, JSON.stringify(act.data) + pc.log());
        const tk = (await call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
        const ok = (r, label) => { assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.data)}\n${pc.log().slice(-1500)}`); return r.data; };
        const A = ok(await call('POST', '/api/inventory/products', { name: 'PC Juice', retailPrice: 10000, cost: 6000, openingStock: 50 }, tk), 'product').id;
        const c = ok(await call('POST', '/api/pos/customers', { name: 'PC Customer', phone: '03001231231' }, tk), 'customer');
        ok(await call('POST', '/api/pos/sales', { mode: 'CREDIT', customerId: c.id, items: [{ productId: A, qty: 3 }], payments: [{ method: 'CASH', amount: 30000 }] }, tk), 'sale');
        ok(await call('POST', '/api/pos/sales', { items: [{ productId: A, qty: 1 }], payments: [{ method: 'CARD', amount: 10000 }] }, tk), 'sale 2');
        const bs = ok(await call('GET', '/api/reports/best-sellers?preset=today', null, tk), 'best sellers');
        assert.equal(bs.rows[0].qty, 4);
        assert.equal(bs.rows[0].stock, 46);
        const us = ok(await call('GET', '/api/reports/user-sales?preset=today', null, tk), 'user sales');
        assert.equal(us.totals.bills, 2);
        assert.equal(us.totals.cash, 30000);
        assert.equal(us.totals.card, 10000);
        assert.ok(us.terminals[0].label.includes('This PC'), JSON.stringify(us.terminals));
        const me = us.users[0].id;
        const d = ok(await call('GET', `/api/reports/user-sales/${me}?preset=today`, null, tk), 'user detail');
        assert.equal(d.bills.length, 2);
        const ic = ok(await call('GET', '/api/reports/inactive-customers?days=30&never=1', null, tk), 'inactive');
        assert.equal(ic.rows.length, 0, 'bought today');
        ok(await call('POST', '/api/reports/followups', { partyId: c.id, kind: 'NOTE', note: 'Asked about mango' }, tk), 'follow-up');
        assert.equal(ok(await call('GET', '/api/reports/followups?partyId=' + c.id, null, tk), 'follow-ups').length, 1);
        ok(await call('GET', '/api/reports/dashboard?preset=today', null, tk), 'dashboard');
        ok(await call('GET', '/api/reports/location-stock?preset=today', null, tk), 'godown stock');
    } finally { try { pc.kill(); } catch { } }
});
