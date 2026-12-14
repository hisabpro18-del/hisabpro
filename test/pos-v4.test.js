// Requirements v4 — POS & sales: round off, discount limit with the admin's password, bill edit (with its history) and
// cancel (stock, khata and money given back), refunds with an approval, cashiers without udhaar balances, own bills only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { prisma } = require('../src/db');

test('POS v4: round off, discount limit, edit and cancel with approvals, refund approval, balances, own bills', async t => {
    const h = await setup({ name: 'POS v4 Shop' });
    const soap = (await h.post('/api/inventory/products', { name: 'Soap', retailPrice: 12333, wholesalePrice: 10000, cost: 8000, openingStock: 50 })).data.id;
    const oil = (await h.post('/api/inventory/products', { name: 'Oil 1L', retailPrice: 55050, cost: 50000, openingStock: 20 })).data.id;
    const cash = (await h.get('/api/pos/bootstrap')).data.accounts.find(a => a.type === 'CASH');
    const cashBalance = async () => Number((await prisma.accountTxn.aggregate({ where: { tenantId: h.tenantId, accountId: cash.id, deletedAt: null }, _sum: { amount: true } }))._sum.amount || 0);
    const stockOf = async id => (await h.get('/api/inventory/products/' + id)).data.stock;
    const cashier = await h.user('CASHIER', ['sales.create']);
    const cashier2 = await h.user('CASHIER', ['sales.create']);
    const ask = (action, extra = {}, tk = cashier) => h.post('/api/approvals', { action, password: 'Owner@12345', reason: 'checked by owner', ...extra }, tk);

    await t.test('round off: only when switched on; the total goes down to a round figure and the khata / cash use it', async () => {
        const off = await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 3 }], roundOff: true, payments: [{ method: 'CASH', amount: 40000 }] });
        assert.equal(off.status, 400, 'round off is off in Settings');
        assert.equal((await h.put('/api/settings/pos', { roundTo: 5 })).status, 200);
        const before = await cashBalance();
        const r = await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 3 }], roundOff: true, payments: [{ method: 'CASH', amount: 40000 }] });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        // 3 × 123.33 = 369.99 → 365.00
        assert.equal(r.data.subtotal, 36999);
        assert.equal(r.data.roundOff, -499);
        assert.equal(r.data.total, 36500);
        assert.equal(r.data.change, 3500);
        assert.equal(await cashBalance() - before, 36500);
        // a client that sends its own figure still gets the server's
        const r2 = await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1 }], roundOff: -1, payments: [{ method: 'CASH', amount: 12000 }] });
        assert.equal(r2.data.total, 12000);
        assert.equal(r2.data.roundOff, -333);
        // credit: the khata gets the rounded total
        const c = (await h.post('/api/pos/customers', { name: 'Round Customer', creditLimit: 0 })).data;
        const r3 = await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: c.id, items: [{ productId: oil, qty: 1 }], roundOff: true, payments: [] });
        assert.equal(r3.data.total, 55000);
        assert.equal((await h.get('/api/pos/customers?q=Round')).data[0].balance, 55000);
        await h.put('/api/settings/pos', { roundTo: 0 });
    });

    await t.test('discount limit: a cashier above it needs the admin password; owners never; the approval is used once', async () => {
        await h.put('/api/settings/pos', { discountLimit: 10 });
        const body = { items: [{ productId: oil, qty: 1 }], discountType: 'PERCENT', discountValue: 20, payments: [{ method: 'CASH', amount: 44040 }] };
        const no = await h.post('/api/pos/sales', body, cashier);
        assert.equal(no.status, 403);
        assert.equal(no.data.needApproval, 'DISCOUNT');
        const within = await h.post('/api/pos/sales', { ...body, discountValue: 10, payments: [{ method: 'CASH', amount: 49545 }] }, cashier);
        assert.equal(within.status, 200, JSON.stringify(within.data));
        assert.equal((await ask('DISCOUNT', { password: 'wrong', pct: 20 })).status, 400);
        assert.equal((await ask('DISCOUNT')).status, 400, 'a discount approval names its percent');
        const small = (await ask('DISCOUNT', { pct: 15 })).data.approval;
        assert.equal((await h.post('/api/pos/sales', { ...body, approval: small }, cashier)).status, 403, 'approved for 15%, the bill gives 20%');
        const ticket = (await ask('DISCOUNT', { pct: 20 })).data.approval;
        const yes = await h.post('/api/pos/sales', { ...body, approval: ticket }, cashier);
        assert.equal(yes.status, 200, JSON.stringify(yes.data));
        assert.equal(yes.data.approvedBy, 'Test Owner');
        assert.equal((await h.post('/api/pos/sales', { ...body, approval: ticket }, cashier)).status, 403, 'a ticket works once');
        assert.equal((await h.post('/api/pos/sales', body)).status, 200, 'the owner is never asked');
        const log = await prisma.auditLog.findFirst({ where: { tenantId: h.tenantId, action: 'sale.discount_approved' } });
        assert.ok(log && log.summary.includes(yes.data.number) && log.summary.includes('Test Owner'));
        await h.put('/api/settings/pos', { discountLimit: 0 });
    });

    let editSale, cust;
    await t.test('edit: stock, khata, cash and the lines are given back and written again; the old bill is kept', async () => {
        cust = (await h.post('/api/pos/customers', { name: 'Edit Customer', creditLimit: 0 })).data;
        const s0 = await stockOf(soap), o0 = await stockOf(oil), c0 = await cashBalance();
        const r = await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: cust.id, items: [{ productId: soap, qty: 4 }], payments: [{ method: 'CASH', amount: 20000 }] }, cashier);
        assert.equal(r.status, 200, JSON.stringify(r.data));
        editSale = r.data;
        assert.equal(await stockOf(soap), s0 - 4);
        const body = { mode: 'CREDIT', customerId: cust.id, items: [{ productId: soap, qty: 2, price: 12333 }, { productId: oil, qty: 1 }], payments: [{ method: 'CASH', amount: 30000 }], reason: 'customer took oil instead of 2 soaps', baseUpdatedAt: (await prisma.sale.findUnique({ where: { id: editSale.id } })).updatedAt };
        // a cashier without sales.edit: the admin's password for THIS bill
        const no = await h.put('/api/pos/sales/' + editSale.id, body, cashier);
        assert.equal(no.status, 403);
        assert.equal(no.data.needApproval, 'SALE_EDIT');
        const wrongBill = (await ask('SALE_EDIT', { refId: '00000000-0000-4000-8000-000000000000' })).data.approval;
        assert.equal((await h.put('/api/pos/sales/' + editSale.id, { ...body, approval: wrongBill }, cashier)).status, 403, 'an approval for another bill');
        assert.equal((await h.put('/api/pos/sales/' + editSale.id, { ...body, reason: '' }, cashier)).status, 400, 'a reason is needed');
        const ticket = (await ask('SALE_EDIT', { refId: editSale.id, ref: editSale.number })).data.approval;
        const e = await h.put('/api/pos/sales/' + editSale.id, { ...body, approval: ticket }, cashier);
        assert.equal(e.status, 200, JSON.stringify(e.data));
        assert.equal(e.data.number, editSale.number);
        assert.equal(new Date(e.data.date).getTime(), new Date(editSale.date).getTime());
        assert.equal(e.data.revision, 1);
        assert.equal(e.data.approvedBy, 'Test Owner');
        assert.equal(e.data.items.length, 2);
        assert.equal(e.data.total, 24666 + 55050);
        assert.equal(await stockOf(soap), s0 - 2);
        assert.equal(await stockOf(oil), o0 - 1);
        assert.equal(await cashBalance() - c0, 30000, 'the cash taken is the edited amount, not both');
        const bal = (await h.get('/api/pos/customers?q=Edit Customer')).data[0].balance;
        assert.equal(bal, 24666 + 55050 - 30000);
        const revs = (await h.get(`/api/pos/sales/${editSale.id}/revisions`)).data;
        assert.equal(revs.length, 1);
        assert.equal(revs[0].before.total, 49332);
        assert.equal(revs[0].before.items.length, 1);
        assert.equal(revs[0].after.items.length, 2);
        assert.equal(revs[0].reason, body.reason);
        assert.equal(revs[0].approvedBy, 'Test Owner');
        // the old screen saves again: refused (the bill changed since it was opened)
        assert.equal((await h.put('/api/pos/sales/' + editSale.id, body)).status, 409);
        // the owner edits without a password; Edited filter finds it
        const e2 = await h.put('/api/pos/sales/' + editSale.id, { ...body, baseUpdatedAt: undefined, items: [{ productId: soap, qty: 2, price: 12333 }], payments: [{ method: 'CASH', amount: 24666 }], reason: 'oil returned before leaving' });
        assert.equal(e2.status, 200, JSON.stringify(e2.data));
        assert.equal(e2.data.revision, 2);
        assert.equal(e2.data.approvedBy, '');
        assert.equal(await stockOf(oil), o0);
        const edited = (await h.get('/api/pos/sales?status=EDITED')).data.sales;
        assert.ok(edited.some(x => x.id === editSale.id && x.revision === 2));
        // reports leave out the old lines: the bill's lines are the edited ones only
        const lines = await prisma.saleItem.count({ where: { saleId: editSale.id, deletedAt: null } });
        assert.equal(lines, 1);
    });

    await t.test('cancel: everything given back, the bill leaves every total, stays on the Cancelled list with who and why', async () => {
        const s0 = await stockOf(soap), c0 = await cashBalance();
        const r = await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 5 }], payments: [{ method: 'CASH', amount: 61665 }] }, cashier);
        assert.equal(r.status, 200);
        const id = r.data.id;
        assert.equal((await h.post(`/api/pos/sales/${id}/cancel`, { reason: 'wrong customer' }, cashier)).data.needApproval, 'SALE_CANCEL');
        // another cashier cannot even reach someone else's bill
        assert.equal((await h.post(`/api/pos/sales/${id}/cancel`, { reason: 'x' }, cashier2)).status, 403);
        const ticket = (await ask('SALE_CANCEL', { refId: id })).data.approval;
        const c = await h.post(`/api/pos/sales/${id}/cancel`, { reason: 'wrong customer', approval: ticket }, cashier);
        assert.equal(c.status, 200, JSON.stringify(c.data));
        assert.equal(c.data.moneyBack, 61665);
        assert.equal(await stockOf(soap), s0);
        assert.equal(await cashBalance(), c0);
        const list = (await h.get('/api/pos/sales')).data.sales;
        assert.ok(!list.some(x => x.id === id), 'gone from the normal list');
        const cancelled = (await h.get('/api/pos/sales?status=CANCELLED')).data.sales;
        const row = cancelled.find(x => x.id === id);
        assert.ok(row);
        assert.equal(row.cancelReason, 'wrong customer');
        assert.equal(row.approvedBy, 'Test Owner');
        const view = (await h.get('/api/pos/sales/' + id)).data;
        assert.equal(view.status, 'CANCELLED');
        assert.equal(view.items.length, 1, 'its lines still show');
        assert.equal((await h.post(`/api/pos/sales/${id}/cancel`, { reason: 'again' })).status, 404, 'already cancelled');
        assert.equal((await h.put('/api/pos/sales/' + id, { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12333 }], reason: 'x' })).status, 404);
        const day = await prisma.sale.aggregate({ where: { tenantId: h.tenantId, deletedAt: null, id }, _count: true });
        assert.equal(day._count, 0);
        const log = await prisma.auditLog.findFirst({ where: { tenantId: h.tenantId, action: 'sale.cancel' } });
        assert.ok(log.summary.includes('wrong customer') && log.summary.includes('Test Owner'));
    });

    await t.test('a bill with a return cannot be edited or cancelled; a cashier refund needs an approval', async () => {
        const r = (await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 2 }], payments: [{ method: 'CASH', amount: 24666 }] }, cashier)).data;
        const item = r.items[0].id;
        const no = await h.post('/api/pos/returns', { saleId: r.id, items: [{ saleItemId: item, qty: 1 }], refundMethod: 'CASH' }, cashier);
        assert.equal(no.status, 403);
        assert.equal(no.data.needApproval, 'REFUND');
        const ticket = (await ask('REFUND', { refId: r.id })).data.approval;
        const ok = await h.post('/api/pos/returns', { saleId: r.id, items: [{ saleItemId: item, qty: 1 }], refundMethod: 'CASH', approval: ticket }, cashier);
        assert.equal(ok.status, 200, JSON.stringify(ok.data));
        assert.equal((await h.put('/api/pos/sales/' + r.id, { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12333 }], reason: 'x' })).status, 400);
        assert.equal((await h.post(`/api/pos/sales/${r.id}/cancel`, { reason: 'x' })).status, 400);
        // the owner (sales.delete) returns without a password
        assert.equal((await h.post('/api/pos/returns', { saleId: r.id, items: [{ saleItemId: item, qty: 1 }], refundMethod: 'CASH' })).status, 200);
    });

    await t.test('a cashier sees no udhaar balances or credit limits; the printed bill keeps the previous balance when the shop prints it', async () => {
        const list = (await h.get('/api/pos/customers?q=Edit Customer', cashier)).data;
        assert.equal(list.length, 1);
        assert.equal(list[0].balance, undefined);
        assert.equal(list[0].creditLimit, undefined);
        const boot = (await h.get('/api/pos/bootstrap', cashier)).data;
        assert.equal(boot.canSeeBalances, false);
        assert.equal((await h.get('/api/pos/bootstrap')).data.canSeeBalances, true);
        // a credit limit typed by a cashier is not saved
        const c = (await h.post('/api/pos/customers', { name: 'Cashier Added', creditLimit: 500000 }, cashier)).data;
        assert.equal((await h.get('/api/pos/customers?q=Cashier Added')).data[0].creditLimit, 0);
        assert.ok(c.id);
        assert.equal((await h.get('/api/pos/sales/' + editSale.id, cashier)).data.customerBalance, undefined);
        await h.put('/api/settings/receipt', { showPrevBalance: true });
        assert.equal(typeof (await h.get('/api/pos/sales/' + editSale.id, cashier)).data.customerBalance, 'number');
        await h.put('/api/settings/receipt', { showPrevBalance: false });
        // over the limit: the cashier is not told the balance figures
        const lim = (await h.post('/api/pos/customers', { name: 'Limit Customer', creditLimit: 10000 })).data;
        const over = await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: lim.id, items: [{ productId: oil, qty: 1 }], payments: [] }, cashier);
        assert.equal(over.status, 400);
        assert.equal(over.data.code, 'CREDIT_LIMIT');
        assert.ok(!/\d/.test(over.data.error), over.data.error);
    });

    await t.test('own bills only for a cashier; all bills for sales.view', async () => {
        await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12333 }] }, cashier2);
        const mine = (await h.get('/api/pos/sales?limit=500', cashier2)).data.sales;
        assert.ok(mine.length >= 1 && mine.every(s => s.cashierName === 'CASHIER'));
        const ids = new Set(mine.map(s => s.id));
        assert.ok(!ids.has(editSale.id), 'not the other cashier\'s bill');
        assert.equal((await h.get('/api/pos/sales/' + editSale.id, cashier2)).status, 403);
        const viewer = await h.user('MANAGER', ['sales.view']);
        assert.ok((await h.get('/api/pos/sales?limit=500', viewer)).data.sales.some(s => s.id === editSale.id));
        assert.equal((await h.get(`/api/pos/sales/${editSale.id}/revisions`, cashier2)).status, 403);
    });
});

// the same on a Windows PC (SQLite): round off, edit (history) and cancel work offline-first and reach the cloud
test('POS v4 on a desktop PC: round off, edit and cancel, synced to the cloud', { timeout: 120000 }, async t => {
    const path = require('path'), fs = require('fs'), os = require('os');
    const { freePort, waitFor, startPC, pcCall } = require('./pc');
    const h = await setup({ name: 'POS v4 PC Shop' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-posv4-'));
    const port = await freePort();
    const pc = startPC(port, path.join(dir, 'pc.db'), h.base);
    t.after(() => { try { pc.kill(); } catch { } });
    const call = (m, p, b, tk) => pcCall(port, m, p, b, tk);
    await waitFor(async () => (await call('GET', '/api/desktop/status').catch(() => null))?.data?.isDesktop);
    const act = await call('POST', '/api/desktop/activate', { serverUrl: h.base, email: h.email, password: 'Owner@12345', name: 'Counter' });
    assert.equal(act.status, 200, JSON.stringify(act.data) + pc.log());
    const tk = (await call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
    const ok = (r, label) => { assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.data)}\n${pc.log().slice(-1500)}`); return r.data; };
    assert.equal((await call('PUT', '/api/settings/pos', { roundTo: 1 }, tk)).status, 200);
    const tea = ok(await call('POST', '/api/inventory/products', { name: 'Tea', retailPrice: 33333, cost: 20000, openingStock: 30 }, tk), 'product').id;
    const s = ok(await call('POST', '/api/pos/sales', { items: [{ productId: tea, qty: 2 }], roundOff: true, payments: [{ method: 'CASH', amount: 70000 }] }, tk), 'sale');
    assert.deepEqual([s.subtotal, s.roundOff, s.total], [66666, -66, 66600]);
    const e = ok(await call('PUT', '/api/pos/sales/' + s.id, { items: [{ productId: tea, qty: 3, price: 33333 }], roundOff: true, payments: [{ method: 'CASH', amount: 100000 }], reason: 'one more' }, tk), 'edit');
    assert.deepEqual([e.number, e.revision, e.total], [s.number, 1, 99900]);
    const c = ok(await call('POST', '/api/pos/sales', { items: [{ productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 33333 }] }, tk), 'sale 2');
    ok(await call('POST', `/api/pos/sales/${c.id}/cancel`, { reason: 'test cancel' }, tk), 'cancel');
    assert.equal(ok(await call('GET', '/api/inventory/products/' + tea, null, tk), 'stock').stock, 27);
    assert.equal(ok(await call('GET', '/api/pos/sales?status=CANCELLED', null, tk), 'cancelled').sales.length, 1);
    assert.equal(ok(await call('GET', `/api/pos/sales/${s.id}/revisions`, null, tk), 'revisions').length, 1);
    // the cloud gets the edited bill, its history and the cancelled one
    await waitFor(async () => {
        const cloud = await prisma.sale.findUnique({ where: { id: s.id }, include: { items: { where: { deletedAt: null } } } });
        return cloud && cloud.revision === 1 && cloud.items.length === 1 && cloud.items[0].qty === 3;
    }, 30000);
    await waitFor(async () => (await prisma.saleRevision.count({ where: { saleId: s.id } })) === 1, 30000);
    await waitFor(async () => { const x = await prisma.sale.findUnique({ where: { id: c.id } }); return x && x.status === 'CANCELLED' && x.deletedAt; }, 30000);
    assert.equal((await h.get('/api/inventory/products/' + tea)).data.stock, 27);
});

// review fixes: round off inside the lines (returns), discount against list price, approvals bound and used up only on
// success, an edit keeps the bill's own cost and tax, closed days, cost hidden, own held carts and returns, guess limits
test('POS v4 review: rounded returns, list-price discount, approvals, carried lines, closed days, privacy', async t => {
    const h = await setup({ name: 'POS v4 Review Shop' });
    const soap = (await h.post('/api/inventory/products', { name: 'Soap', retailPrice: 12333, cost: 8000, openingStock: 200 })).data.id;
    const tea = (await h.post('/api/inventory/products', { name: 'Tea', retailPrice: 50000, cost: 40000, openingStock: 200 })).data.id;
    const cashier = await h.user('CASHIER', ['sales.create']);
    const cashier2 = await h.user('CASHIER', ['sales.create']);
    const ask = (action, extra = {}, tk = cashier) => h.post('/api/approvals', { action, password: 'Owner@12345', reason: 'ok', ...extra }, tk);

    await t.test('round off is shared into the lines: a full cash or credit return gives back exactly the bill', async () => {
        await h.put('/api/settings/pos', { roundTo: 5 });
        const r = (await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 3 }], roundOff: true, payments: [{ method: 'CASH', amount: 36500 }] })).data;
        assert.equal(r.total, 36500);
        assert.equal(r.items.reduce((s, i) => s + i.total, 0), r.total, 'the lines add up to the bill');
        const ret = await h.post('/api/pos/returns', { saleId: r.id, items: [{ saleItemId: r.items[0].id, qty: 3 }], refundMethod: 'CASH' });
        assert.equal(ret.status, 200, JSON.stringify(ret.data));
        assert.equal(ret.data.total, 36500);
        const after = await prisma.sale.findUnique({ where: { id: r.id } });
        assert.ok(Number(after.returnedTotal) <= Number(after.total));
        // two lines, a credit bill: the customer ends at exactly 0
        const c = (await h.post('/api/pos/customers', { name: 'Round Credit', creditLimit: 0 })).data;
        const s2 = (await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: c.id, items: [{ productId: soap, qty: 2 }, { productId: tea, qty: 1 }], roundOff: true, payments: [] })).data;
        assert.equal(s2.total % 500, 0);
        assert.equal(s2.items.reduce((s, i) => s + i.total, 0), s2.total);
        const ret2 = await h.post('/api/pos/returns', { saleId: s2.id, items: s2.items.map(i => ({ saleItemId: i.id, qty: i.qty })), refundMethod: 'CREDIT' });
        assert.equal(ret2.status, 200, JSON.stringify(ret2.data));
        assert.equal((await h.get('/api/pos/customers?q=Round Credit')).data[0].balance, 0);
        const s2b = await prisma.sale.findUnique({ where: { id: s2.id } });
        assert.equal(Number(s2b.returnedTotal), Number(s2b.total));
        // P&L: gross − discounts (the round off counted with them) − returns = revenue
        const pl = (await h.get('/api/reports/profit-loss')).data.pl;
        assert.equal(pl.grossSales - pl.discounts - pl.returns, pl.revenue, JSON.stringify(pl));
        await h.put('/api/settings/pos', { roundTo: 0 });
    });

    await t.test('the discount limit measures against list price: a typed low price needs approval for its percent', async () => {
        await h.put('/api/settings/pos', { discountLimit: 10 });
        const low = { items: [{ productId: soap, qty: 1, price: 100 }], payments: [{ method: 'CASH', amount: 100 }] };
        const no = await h.post('/api/pos/sales', low, cashier);
        assert.equal(no.status, 403);
        assert.equal(no.data.needApproval, 'DISCOUNT');
        assert.equal((await h.post('/api/pos/sales', { ...low, approval: (await ask('DISCOUNT', { pct: 50 })).data.approval }, cashier)).status, 403);
        const ok = await h.post('/api/pos/sales', { ...low, approval: (await ask('DISCOUNT', { pct: 99.19 })).data.approval }, cashier);
        assert.equal(ok.status, 200, JSON.stringify(ok.data));
        // a 40% line discount
        assert.equal((await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1, lineDiscount: 5000 }], payments: [{ method: 'CASH', amount: 7333 }] }, cashier)).status, 403);
        // a higher price than the list is no discount
        assert.equal((await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1, price: 13000 }], payments: [{ method: 'CASH', amount: 13000 }] }, cashier)).status, 200);
    });

    await t.test('an edit approval does not allow a bigger discount; the same discount needs nothing more; tickets survive a failure', async () => {
        // a 20% bill, approved when it was made
        const made = await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 1 }], discountType: 'PERCENT', discountValue: 20, payments: [{ method: 'CASH', amount: 40000 }], approval: (await ask('DISCOUNT', { pct: 20 })).data.approval }, cashier);
        assert.equal(made.status, 200, JSON.stringify(made.data));
        const s = made.data;
        const editTicket = (await ask('SALE_EDIT', { refId: s.id })).data.approval;
        // a failing request (a stale screen: 409) does not use the ticket up
        assert.equal((await h.put('/api/pos/sales/' + s.id, { items: [{ productId: tea, qty: 1 }], discountType: 'PERCENT', discountValue: 20, payments: [{ method: 'CASH', amount: 40000 }], reason: 'note', baseUpdatedAt: '2000-01-01T00:00:00.000Z', approval: editTicket }, cashier)).status, 409);
        // the same 20% with a note: the edit approval is enough
        const same = await h.put('/api/pos/sales/' + s.id, { items: [{ productId: tea, qty: 1, note: 'gift' }], discountType: 'PERCENT', discountValue: 20, payments: [{ method: 'CASH', amount: 40000 }], reason: 'note', approval: editTicket }, cashier);
        assert.equal(same.status, 200, JSON.stringify(same.data));
        // 40%: the edit approval alone is not enough; with a DISCOUNT approval too it saves
        const body = { items: [{ productId: tea, qty: 1 }], discountType: 'PERCENT', discountValue: 40, payments: [{ method: 'CASH', amount: 30000 }], reason: 'more off' };
        const e2 = (await ask('SALE_EDIT', { refId: s.id })).data.approval;
        const no = await h.put('/api/pos/sales/' + s.id, { ...body, approval: e2 }, cashier);
        assert.equal(no.status, 403);
        assert.equal(no.data.needApproval, 'DISCOUNT');
        const d = (await ask('DISCOUNT', { pct: 40 })).data.approval;
        const yes = await h.put('/api/pos/sales/' + s.id, { ...body, approval: [e2, d] }, cashier);
        assert.equal(yes.status, 200, JSON.stringify(yes.data));
        assert.equal(yes.data.total, 30000);
        await h.put('/api/settings/pos', { discountLimit: 0 });
    });

    await t.test('an edit keeps the bill\'s own cost, tax rate and name on lines carried over', async () => {
        const s = (await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 2 }], payments: [{ method: 'CASH', amount: 24666 }] })).data;
        await h.put('/api/inventory/products/' + soap, { ...(await h.get('/api/inventory/products/' + soap)).data, name: 'Soap NEW', cost: 9999, taxRate: 10 });
        const e = await h.put('/api/pos/sales/' + s.id, { items: [{ productId: soap, qty: 2, price: 12333, note: 'checked' }], payments: [{ method: 'CASH', amount: 24666 }], reason: 'note only' });
        assert.equal(e.status, 200, JSON.stringify(e.data));
        assert.equal(e.data.total, s.total, 'no new tax');
        assert.equal(e.data.costTotal, s.costTotal, 'same cost');
        assert.equal(e.data.items[0].name, 'Soap');
        assert.equal(e.data.items[0].cost, 8000);
        // a new line takes today's product data
        const e2 = await h.put('/api/pos/sales/' + s.id, { items: [{ productId: soap, qty: 2, price: 12333 }, { productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 74666 }], reason: 'tea added' });
        assert.equal(e2.status, 200, JSON.stringify(e2.data));
        assert.equal(e2.data.items[0].name, 'Soap');
        await h.put('/api/inventory/products/' + soap, { ...(await h.get('/api/inventory/products/' + soap)).data, name: 'Soap', cost: 8000, taxRate: 0 });
    });

    await t.test('a bill on a closed day cannot be edited or cancelled', async () => {
        const s = (await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 50000 }] })).data;
        const pv = (await h.get('/api/day-close/preview')).data;
        assert.equal((await h.post('/api/day-close', { day: pv.day, counted: pv.expected })).status, 200);
        const e = await h.put('/api/pos/sales/' + s.id, { items: [{ productId: tea, qty: 2 }], payments: [{ method: 'CASH', amount: 100000 }], reason: 'x' });
        assert.equal(e.status, 400);
        assert.match(e.data.error, /closed/);
        assert.match((await h.post(`/api/pos/sales/${s.id}/cancel`, { reason: 'x' })).data.error, /Sales Return/);
        assert.match((await h.get('/api/pos/sales/' + s.id)).data.changeBlock, /closed/);
        // a return is still possible
        assert.equal((await h.post('/api/pos/returns', { saleId: s.id, items: [{ saleItemId: s.items[0].id, qty: 1 }], refundMethod: 'CASH' })).status, 200);
    });

    await t.test('cost is hidden from a cashier; returns and held carts are each user\'s own', async () => {
        const s = (await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12333 }] }, cashier)).data;
        assert.equal(s.costTotal, undefined);
        assert.equal(s.items[0].cost, undefined);
        const v = (await h.get('/api/pos/sales/' + s.id, cashier)).data;
        assert.equal(v.costTotal, undefined);
        assert.equal(v.items[0].cost, undefined);
        assert.equal((await h.get('/api/pos/sales/' + s.id)).data.items[0].cost, 8000, 'the owner sees cost');
        // returns: own only, without cost
        const tk = (await ask('REFUND', { refId: s.id })).data.approval;
        assert.equal((await h.post('/api/pos/returns', { saleId: s.id, items: [{ saleItemId: s.items[0].id, qty: 1 }], refundMethod: 'CASH', approval: tk }, cashier)).status, 200);
        const mine = (await h.get('/api/pos/returns?limit=100', cashier)).data;
        assert.ok(mine.length >= 1 && mine.every(r => r.userName === 'CASHIER'));
        assert.ok(mine.every(r => r.items.every(i => i.cost === undefined)));
        assert.equal((await h.get('/api/pos/returns?limit=100', cashier2)).data.length, 0);
        assert.ok((await h.get('/api/pos/returns?limit=100')).data.length > mine.length, 'the owner sees every return');
        // a REFUND without the bill, or with another bill's approval, is refused
        assert.equal((await h.post('/api/pos/returns', { items: [{ saleItemId: s.items[0].id, qty: 1 }], approval: tk }, cashier)).status, 400);
        const other = (await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12333 }] }, cashier)).data;
        const wrong = (await ask('REFUND', { refId: s.id })).data.approval;
        assert.equal((await h.post('/api/pos/returns', { saleId: other.id, items: [{ saleItemId: other.items[0].id, qty: 1 }], refundMethod: 'CASH', approval: wrong }, cashier)).status, 403);
        // held carts
        const held = (await h.post('/api/pos/held', { label: 'c1 cart', total: 100, cart: { lines: [] } }, cashier)).data;
        assert.equal((await h.get('/api/pos/held', cashier2)).data.length, 0);
        assert.equal((await h.del('/api/pos/held/' + held.id, cashier2)).status, 403);
        assert.equal((await h.get('/api/pos/held', cashier)).data.length, 1);
        assert.equal((await h.get('/api/pos/held')).data.length, 1, 'the owner sees every held cart');
        assert.equal((await h.del('/api/pos/held/' + held.id, cashier)).status, 200);
    });

    await t.test('wrong admin passwords are limited per user and per shop', async () => {
        const users = [await h.user('CASHIER', ['sales.create']), await h.user('CASHIER', ['sales.create']), await h.user('CASHIER', ['sales.create'])];
        const wrong = tk => h.post('/api/approvals', { action: 'DISCOUNT', pct: 5, password: 'nope' }, tk);
        for (let i = 0; i < 4; i++) assert.equal((await wrong(users[0])).data.error, 'Wrong admin password.');
        for (let i = 0; i < 4; i++) assert.equal((await wrong(users[1])).data.error, 'Wrong admin password.');
        for (let i = 0; i < 2; i++) await wrong(users[2]);
        // 10 wrong in the shop: even the right password waits now, for every user
        const r = await h.post('/api/approvals', { action: 'DISCOUNT', pct: 5, password: 'Owner@12345' }, users[2]);
        assert.equal(r.status, 400);
        assert.match(r.data.error, /Too many/);
    });
});

// one place changes a bill: a PC's bill on that PC, a web bill on the web (a revoked PC's bills on the web)
test('POS v4 review: a bill is edited or cancelled only where it was made', { timeout: 120000 }, async t => {
    const path = require('path'), fs = require('fs'), os = require('os');
    const { freePort, waitFor, startPC, pcCall } = require('./pc');
    const h = await setup({ name: 'POS v4 Authority Shop' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-posv4a-'));
    const port = await freePort();
    const pc = startPC(port, path.join(dir, 'pc.db'), h.base);
    t.after(() => { try { pc.kill(); } catch { } });
    const call = (m, p, b, tk) => pcCall(port, m, p, b, tk);
    await waitFor(async () => (await call('GET', '/api/desktop/status').catch(() => null))?.data?.isDesktop);
    const act = await call('POST', '/api/desktop/activate', { serverUrl: h.base, email: h.email, password: 'Owner@12345', name: 'Counter 1' });
    assert.equal(act.status, 200, JSON.stringify(act.data) + pc.log());
    const tk = (await call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
    const tea = (await h.post('/api/inventory/products', { name: 'Tea', retailPrice: 50000, cost: 40000, openingStock: 50 })).data.id;
    const web = (await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 50000 }] })).data;
    // the PC gets the product and the web bill
    await waitFor(async () => (await call('GET', '/api/pos/sales/' + web.id, null, tk)).status === 200, 30000);
    const pcSale = (await call('POST', '/api/pos/sales', { items: [{ productId: tea, qty: 2 }], payments: [{ method: 'CASH', amount: 100000 }] }, tk)).data;
    assert.ok(pcSale.id, JSON.stringify(pcSale));
    // the web bill cannot be changed on the PC
    const onPc = await call('PUT', '/api/pos/sales/' + web.id, { items: [{ productId: tea, qty: 2 }], payments: [{ method: 'CASH', amount: 100000 }], reason: 'x' }, tk);
    assert.equal(onPc.status, 409);
    assert.match(onPc.data.error, /web/);
    assert.match((await call('GET', '/api/pos/sales/' + web.id, null, tk)).data.changeBlock, /web/);
    // the PC's bill cannot be changed on the web while the PC is in use
    await waitFor(async () => !!(await prisma.sale.findUnique({ where: { id: pcSale.id } })), 30000);
    const onWeb = await h.post(`/api/pos/sales/${pcSale.id}/cancel`, { reason: 'x' });
    assert.equal(onWeb.status, 409);
    assert.match(onWeb.data.error, /Counter 1/);
    // the PC itself edits its own bill
    assert.equal((await call('PUT', '/api/pos/sales/' + pcSale.id, { items: [{ productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 50000 }], reason: 'one back' }, tk)).status, 200);
    await waitFor(async () => { const s = await prisma.sale.findUnique({ where: { id: pcSale.id } }); return s && s.revision === 1; }, 30000);
    // the PC is revoked: its bills can now be changed on the web
    const dev = await prisma.device.findFirst({ where: { tenantId: h.tenantId } });
    assert.equal((await h.call('POST', `/api/admin/clients/${h.tenantId}/devices/${dev.id}/revoke`, {}, h.adminToken)).status, 200);
    const after = await h.post(`/api/pos/sales/${pcSale.id}/cancel`, { reason: 'PC gone' });
    assert.equal(after.status, 200, JSON.stringify(after.data));
});
