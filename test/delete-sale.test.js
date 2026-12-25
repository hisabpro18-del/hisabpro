// The shop owner's Delete bill (for dummy / test bills): everything the bill did is undone, its returns too, and the bill
// shows nowhere afterwards (not on the Cancelled list or report either). Owner only; a live bill only where it was made.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { prisma } = require('../src/db');
const Perms = require('../public/js/shared/permissions');

test('Delete bill: the owner removes a dummy bill and everything it did', async t => {
    const h = await setup({ name: 'Delete Bill Shop' });
    const tea = (await h.post('/api/inventory/products', { name: 'Tea', retailPrice: 50000, cost: 40000, openingStock: 50 })).data.id;
    const cash = (await h.get('/api/pos/bootstrap')).data.accounts.find(a => a.type === 'CASH');
    const cashBalance = async () => Number((await prisma.accountTxn.aggregate({ where: { tenantId: h.tenantId, accountId: cash.id, deletedAt: null }, _sum: { amount: true } }))._sum.amount || 0);
    const stockOf = async () => (await h.get('/api/inventory/products/' + tea)).data.stock;
    const khataOf = async id => (await h.get('/api/pos/customers?q=Dummy')).data.find(c => c.id === id).balance;
    const listed = async (id, q = '') => (await h.get('/api/pos/sales?limit=500' + q)).data.sales.some(s => s.id === id);
    const reportHas = async id => {
        const d = (await h.get('/api/reports/user-sales/ALL?preset=today')).data;
        return { bill: d.bills.some(b => b.id === id), cancelled: d.cancelled.some(b => b.id === id), cancelledCount: d.totals ? d.totals.cancelledCount : undefined };
    };
    const voided = async id => (await h.get('/api/reports/tax?preset=today')).data.voided.some(v => v.id === id);
    const live = async (model, where) => prisma[model].count({ where: { tenantId: h.tenantId, deletedAt: null, ...where } });
    const cust = (await h.post('/api/pos/customers', { name: 'Dummy Customer', creditLimit: 0 })).data;

    await t.test('a cash bill: stock and cash come back, and it is on no list', async () => {
        const stock0 = await stockOf(), cash0 = await cashBalance();
        const s = (await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 3 }], payments: [{ method: 'CASH', amount: 150000 }] })).data;
        assert.equal(await stockOf(), stock0 - 3);
        assert.equal(await cashBalance(), cash0 + 150000);
        const open = (await h.get('/api/pos/sales/' + s.id)).data;
        assert.equal(open.canDelete, true, 'the owner sees Delete');
        assert.equal(open.deleteBlock, null);
        const r = await h.post(`/api/pos/sales/${s.id}/delete`, { reason: 'dummy bill' });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.equal(r.data.moneyBack, 150000);
        assert.equal(await stockOf(), stock0);
        assert.equal(await cashBalance(), cash0);
        assert.equal((await h.get('/api/pos/sales/' + s.id)).status, 404);
        assert.equal(await listed(s.id), false);
        assert.equal(await listed(s.id, '&status=CANCELLED'), false, 'not on the Cancelled list');
        const rep = await reportHas(s.id);
        assert.equal(rep.bill, false);
        assert.equal(rep.cancelled, false);
        assert.equal(await voided(s.id), false, 'not on Tax & Audit › Voided / Deleted Bills');
        const row = await prisma.sale.findUnique({ where: { id: s.id } });
        assert.equal(row.status, 'DELETED');
        assert.equal(row.cancelledAt, null);
        assert.ok(row.deletedAt);
        assert.equal(await live('saleItem', { saleId: s.id }), 0);
        assert.equal(await live('salePayment', { saleId: s.id }), 0);
        assert.equal(await live('stockMovement', { refId: s.id }), 0);
        const log = await prisma.auditLog.findFirst({ where: { tenantId: h.tenantId, action: 'sale.delete' }, orderBy: { createdAt: 'desc' } });
        assert.ok(log, 'the activity log keeps a line');
        assert.match(log.summary, new RegExp(`${s.number} deleted.*dummy bill`));
        // twice: it is gone
        assert.equal((await h.post(`/api/pos/sales/${s.id}/delete`, {})).status, 404);
    });

    await t.test('an udhaar bill with returns: the khata, stock and cash refund all go, and the returns too', async () => {
        const stock0 = await stockOf(), cash0 = await cashBalance();
        const s = (await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: cust.id, items: [{ productId: tea, qty: 4 }], payments: [{ method: 'CASH', amount: 100000 }] })).data;
        assert.equal(s.due, 100000, JSON.stringify(s));
        assert.equal(await khataOf(cust.id), 100000);
        const r1 = await h.post('/api/pos/returns', { saleId: s.id, items: [{ saleItemId: s.items[0].id, qty: 1 }], refundMethod: 'CREDIT' });
        assert.equal(r1.status, 200, JSON.stringify(r1.data));
        const r2 = await h.post('/api/pos/returns', { saleId: s.id, items: [{ saleItemId: s.items[0].id, qty: 1 }], refundMethod: 'CASH' });
        assert.equal(r2.status, 200, JSON.stringify(r2.data));
        assert.equal(await stockOf(), stock0 - 2);
        assert.equal(await khataOf(cust.id), 50000);
        assert.equal(await cashBalance(), cash0 + 100000 - 50000);
        // Cancel refuses a bill with a return; Delete takes it
        assert.equal((await h.post(`/api/pos/sales/${s.id}/cancel`, { reason: 'x' })).status, 400);
        const open = (await h.get('/api/pos/sales/' + s.id)).data;
        assert.equal(open.deleteBlock, null);
        assert.deepEqual(open.returns.map(r => r.number).sort(), [r1.data.number, r2.data.number].sort());
        const d = await h.post(`/api/pos/sales/${s.id}/delete`, {});
        assert.equal(d.status, 200, JSON.stringify(d.data));
        assert.deepEqual(d.data.returns.sort(), [r1.data.number, r2.data.number].sort());
        assert.equal(d.data.moneyBack, 50000, 'Rs 1000 taken at the counter, Rs 500 of it refunded in cash');
        assert.equal(await stockOf(), stock0);
        assert.equal(await khataOf(cust.id), 0);
        assert.equal(await cashBalance(), cash0);
        assert.equal(await live('saleReturn', { saleId: s.id }), 0);
        assert.equal(await live('saleReturnItem', { returnId: { in: [r1.data.id, r2.data.id] } }), 0);
        assert.equal(await live('ledgerEntry', { refId: { in: [s.id, r1.data.id, r2.data.id] } }), 0);
        assert.equal((await h.get('/api/pos/returns?limit=100')).data.some(r => r.saleId === s.id), false);
        assert.equal((await h.get('/api/reports/user-sales/ALL?preset=today')).data.refunds.some(r => r.saleNumber === s.number), false);
    });

    await t.test('a cancelled bill leaves the Cancelled list and report', async () => {
        const stock0 = await stockOf(), cash0 = await cashBalance();
        const s = (await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 50000 }] })).data;
        assert.equal((await h.post(`/api/pos/sales/${s.id}/cancel`, { reason: 'test' })).status, 200);
        assert.equal(await listed(s.id, '&status=CANCELLED'), true);
        assert.equal((await reportHas(s.id)).cancelled, true);
        assert.equal(await voided(s.id), true, 'a cancelled bill is a voided bill');
        const before = (await h.get('/api/reports/user-sales?preset=today')).data;
        const open = (await h.get('/api/pos/sales/' + s.id)).data;
        assert.equal(open.canDelete, true);
        assert.equal(open.deleteBlock, null);
        const d = await h.post(`/api/pos/sales/${s.id}/delete`, {});
        assert.equal(d.status, 200, JSON.stringify(d.data));
        assert.equal(d.data.moneyBack, 0, 'its money went back on Cancel');
        assert.equal(await listed(s.id, '&status=CANCELLED'), false);
        assert.equal((await reportHas(s.id)).cancelled, false);
        assert.equal(await voided(s.id), false, 'deleted: off the voided list too');
        const after = (await h.get('/api/reports/user-sales?preset=today')).data;
        const count = d => (d.users || d.rows || []).reduce((a, u) => a + (u.cancelledCount || 0), 0);
        assert.equal(count(after), count(before) - 1, 'the user-wise cancelled count drops');
        assert.equal(await stockOf(), stock0);
        assert.equal(await cashBalance(), cash0);
        assert.equal((await h.get('/api/pos/sales/' + s.id)).status, 404);
    });

    await t.test('only the owner: a manager with every permission and a cashier are refused', async () => {
        const manager = await h.user('MANAGER', Perms.ALL);
        const cashier = await h.user('CASHIER', ['sales.create']);
        const s = (await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 1 }], payments: [{ method: 'CASH', amount: 50000 }] }, cashier)).data;
        for (const tk of [manager, cashier]) {
            const r = await h.post(`/api/pos/sales/${s.id}/delete`, {}, tk);
            assert.equal(r.status, 403, JSON.stringify(r.data));
            assert.equal((await h.get('/api/pos/sales/' + s.id, tk)).data.canDelete, undefined);
        }
        assert.equal(await listed(s.id), true, 'still there');
        // another shop's owner cannot reach it
        const other = await setup({ name: 'Delete Bill Other Shop' });
        assert.equal((await other.post(`/api/pos/sales/${s.id}/delete`, {})).status, 404);
        assert.equal(await listed(s.id), true);
    });

    // last: a Day Close freezes every bill of the day for Cancel
    await t.test('a bill on a closed day: Cancel refuses, the owner can still delete it', async () => {
        const stock0 = await stockOf();
        const s = (await h.post('/api/pos/sales', { items: [{ productId: tea, qty: 2 }], payments: [{ method: 'CASH', amount: 100000 }] })).data;
        const pv = (await h.get('/api/day-close/preview')).data;
        assert.equal((await h.post('/api/day-close', { day: pv.day, counted: pv.expected })).status, 200);
        assert.match((await h.post(`/api/pos/sales/${s.id}/cancel`, { reason: 'x' })).data.error, /closed/);
        const open = (await h.get('/api/pos/sales/' + s.id)).data;
        assert.match(open.closedDay, /closed/, 'the dialog warns about the closed day');
        assert.equal(open.deleteBlock, null);
        assert.equal((await h.post(`/api/pos/sales/${s.id}/delete`, { reason: 'test day' })).status, 200);
        assert.equal(await stockOf(), stock0);
        assert.equal((await h.get('/api/day-close')).data.length, 1, 'the Day Close itself stays');
    });
});

// a live bill is deleted only where it was made (as edit / cancel); a PC's own bill on that PC, and the cloud learns of it
test('Delete bill: only where the bill was made, and the delete syncs', { timeout: 120000 }, async t => {
    const path = require('path'), fs = require('fs'), os = require('os');
    const { freePort, waitFor, startPC, pcCall } = require('./pc');
    const h = await setup({ name: 'Delete Bill PC Shop' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-delsale-'));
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
    await waitFor(async () => (await call('GET', '/api/pos/sales/' + web.id, null, tk)).status === 200, 30000);

    // the web bill: not on the PC
    const onPc = await call('POST', `/api/pos/sales/${web.id}/delete`, {}, tk);
    assert.equal(onPc.status, 409);
    assert.match(onPc.data.error, /web\)\. Delete it there/);
    assert.match((await call('GET', '/api/pos/sales/' + web.id, null, tk)).data.deleteBlock, /web/);

    // the PC's bill: not on the web while the PC is in use
    const pcSale = (await call('POST', '/api/pos/sales', { items: [{ productId: tea, qty: 5 }], payments: [{ method: 'CASH', amount: 250000 }] }, tk)).data;
    assert.ok(pcSale.id, JSON.stringify(pcSale));
    await waitFor(async () => !!(await prisma.sale.findUnique({ where: { id: pcSale.id } })), 30000);
    const onWeb = await h.post(`/api/pos/sales/${pcSale.id}/delete`, {});
    assert.equal(onWeb.status, 409);
    assert.match(onWeb.data.error, /Counter 1.*Delete it on that PC/);
    const cloudStock = async () => (await h.get('/api/inventory/products/' + tea)).data.stock;
    await waitFor(async () => (await cloudStock()) === 44, 30000);

    // the PC deletes its own bill: the cloud gets the deleted bill and its stock back
    const del = await call('POST', `/api/pos/sales/${pcSale.id}/delete`, { reason: 'dummy on PC' }, tk);
    assert.equal(del.status, 200, JSON.stringify(del.data) + pc.log());
    await waitFor(async () => (await prisma.sale.findUnique({ where: { id: pcSale.id } })).status === 'DELETED', 30000);
    await waitFor(async () => (await cloudStock()) === 49, 30000);
    assert.equal((await h.get('/api/pos/sales/' + pcSale.id)).status, 404);
    assert.equal((await h.get('/api/pos/sales?status=CANCELLED')).data.sales.length, 0);

    // a cancelled bill has nothing left to undo: it can be deleted anywhere (the web deletes the web bill cancelled… on the web)
    assert.equal((await h.post(`/api/pos/sales/${web.id}/cancel`, { reason: 'x' })).status, 200);
    await waitFor(async () => (await call('GET', '/api/pos/sales/' + web.id, null, tk)).data.status === 'CANCELLED', 30000);
    const cancelledOnPc = await call('POST', `/api/pos/sales/${web.id}/delete`, {}, tk);
    assert.equal(cancelledOnPc.status, 200, JSON.stringify(cancelledOnPc.data));
    await waitFor(async () => (await prisma.sale.findUnique({ where: { id: web.id } })).status === 'DELETED', 30000);
    assert.equal(await cloudStock(), 50);
});
