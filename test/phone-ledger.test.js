// The phone app spec of 2026-11-30 (Ali Karyana): vendor and customer forms with an opening advance, the unified vendor
// screen (bill with bill no / pay-by date, return / credit, refund, cheque), editing entries and payments, photos,
// godowns and transport addas with stock slips, quick product add, and the new reports.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { setup } = require('./helpers');

// a tiny real PNG, as the phone sends it (data: URL)
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('phone app: vendors, customers, entries, photos, godowns, addas, reports', async t => {
    const h = await setup();
    const ok = (r, label) => { assert.equal(r.status, 200, `${label}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };

    await t.test('opening balance either way: owed or advance', async () => {
        const v = ok(await h.post('/api/parties', { type: 'VENDOR', name: 'National Foods', contactPerson: 'Asif', phone: '0300-1112223', city: 'Lahore', address: 'Shah Alam Market', openingBalance: -50000 }), 'vendor');
        assert.equal(v.balance, -50000); // advance with the vendor
        const p = ok(await h.get('/api/parties/' + v.id), 'vendor get');
        assert.deepEqual([p.openingBalance, p.city, p.contactPerson], [-50000, 'Lahore', 'Asif']);
        const c = ok(await h.post('/api/parties', { type: 'CUSTOMER', name: 'Bilal', phone: '0301-2223334', city: 'Sahiwal', openingBalance: -20000 }), 'customer');
        assert.equal(c.balance, -20000); // the customer has an advance
        ok(await h.put('/api/parties/' + c.id, { openingBalance: 30000 }), 'opening changed');
        assert.equal(ok(await h.get('/api/parties/' + c.id), 'c').balance, 30000);
    });

    const vendor = ok(await h.post('/api/parties', { type: 'VENDOR', name: 'ABC Traders', phone: '0300-9998887' }), 'v2');
    const customer = ok(await h.post('/api/parties', { type: 'CUSTOMER', name: 'Shop B', phone: '0333-1234567' }), 'c2');
    let bill;

    await t.test('vendor bill: bill no, pay-by date, slip balances; edit keeps the number; return / credit lowers it', async () => {
        const today = new Date().toISOString().slice(0, 10);
        bill = ok(await h.post('/api/khata/entries', { kind: 'BILL', partyId: vendor.id, amount: 1000000, docNo: 'INV-778', dueDate: today, note: 'flour' }), 'bill');
        assert.deepEqual([bill.balanceBefore, bill.balance, bill.docNo], [0, 1000000, 'INV-778']);
        const dues = ok(await h.get('/api/khata/dues?view=pending&partyId=' + vendor.id), 'dues').rows;
        assert.equal(dues.length, 1);
        const edited = ok(await h.put('/api/khata/entries/' + bill.id, { amount: 1200000, docNo: 'INV-778', dueDate: today }), 'edit');
        assert.equal(edited.number, bill.number); // the same bill number
        assert.deepEqual([edited.balanceBefore, edited.balance], [0, 1200000]);
        const dues2 = ok(await h.get('/api/khata/dues?view=pending&partyId=' + vendor.id), 'dues2').rows;
        assert.deepEqual(dues2.map(d => d.amount), [1200000]); // the old pay-by date went with the old entry
        bill = edited;
        const cr = ok(await h.post('/api/khata/entries', { kind: 'CREDIT', partyId: vendor.id, amount: 200000, note: '2 bags returned' }), 'credit');
        assert.deepEqual([cr.balanceBefore, cr.balance], [1200000, 1000000]);
        assert.equal((await h.post('/api/khata/entries', { kind: 'CREDIT', partyId: vendor.id, amount: 1, dueDate: today })).status, 400);
        const led = ok(await h.get(`/api/parties/${vendor.id}/ledger`), 'ledger');
        assert.equal(led.entries.find(e => e.type === 'BILL').docNo, 'INV-778');
    });

    let pay;
    await t.test('payments: cheque, refund from the vendor, cash given to a customer, edit keeps the number', async () => {
        pay = ok(await h.post('/api/finance/payments', { direction: 'OUT', partyId: vendor.id, amount: 400000, method: 'CHEQUE', reference: 'Chq 004521 · 30-11' }), 'cheque');
        assert.deepEqual([pay.method, pay.balanceBefore, pay.balance], ['CHEQUE', 1000000, 600000]);
        const refund = ok(await h.post('/api/finance/payments', { direction: 'IN', partyId: vendor.id, amount: 50000, method: 'CASH' }), 'refund');
        assert.equal(refund.balance, 650000); // money back from the vendor: the shop owes them that much more
        const given = ok(await h.post('/api/finance/payments', { direction: 'OUT', partyId: customer.id, amount: 30000, method: 'CASH' }), 'cash to customer');
        assert.deepEqual([given.balanceBefore, given.balance], [0, 30000]);
        const edited = ok(await h.put('/api/finance/payments/' + pay.id, { amount: 500000 }), 'edit payment');
        assert.equal(edited.number, pay.number);
        // the balance right after this payment (the refund came later): 1,000,000 − 500,000
        assert.deepEqual([edited.amount, edited.method, edited.balance], [500000, 'CHEQUE', 500000]);
        assert.equal(ok(await h.get('/api/parties/' + vendor.id), 'v').balance, 550000); // today's balance
        const list = ok(await h.get('/api/finance/payments'), 'list');
        assert.equal(list.filter(x => x.number === pay.number).length, 1);
        pay = edited;
        const rec = ok(await h.post('/api/khata/receive', { partyId: customer.id, amount: 10000, method: 'CHEQUE' }), 'receive cheque');
        assert.deepEqual([rec.method, rec.balanceBefore, rec.balance], ['CHEQUE', 30000, 20000]);
    });

    await t.test('udhaar: will-pay-by date makes a promise; edit and delete an entry', async () => {
        const later = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
        const u = ok(await h.post('/api/khata/entries', { kind: 'UDHAAR', partyId: customer.id, amount: 70000, dueDate: later, note: 'sugar' }), 'udhaar');
        assert.deepEqual([u.balanceBefore, u.balance], [20000, 90000]);
        const promises = ok(await h.get('/api/khata/promises?view=upcoming'), 'promises').rows;
        assert.ok(promises.some(p => p.partyId === customer.id && p.promisedDate === later));
        const e = ok(await h.put('/api/khata/entries/' + u.id, { amount: 80000, dueDate: later }), 'edit udhaar');
        assert.equal(e.balance, 100000);
        ok(await h.del('/api/khata/entries/' + e.id), 'delete');
        assert.equal(ok(await h.get('/api/parties/' + customer.id), 'c').balance, 20000);
    });

    await t.test('photos: attach to a bill and a payment, list, read, limits, statement markers', async () => {
        const a = ok(await h.post('/api/attachments', { kind: 'BILL', refType: 'LEDGER', refId: bill.id, dataUrl: PNG }), 'photo');
        ok(await h.post('/api/attachments', { kind: 'SLIP', refType: 'PAYMENT', refId: pay.id, dataUrl: PNG }), 'slip photo');
        assert.equal((await h.post('/api/attachments', { kind: 'BILL', refType: 'LEDGER', refId: crypto.randomUUID(), dataUrl: PNG })).status, 400);
        assert.equal((await h.post('/api/attachments', { kind: 'BILL', refType: 'LEDGER', refId: bill.id, dataUrl: 'data:text/plain;base64,aGVsbG8=' })).status, 400);
        const big = 'data:image/jpeg;base64,' + Buffer.alloc(300 * 1024, 1).toString('base64');
        assert.equal((await h.post('/api/attachments', { kind: 'BILL', refType: 'LEDGER', refId: bill.id, dataUrl: big })).status, 400);
        const one = ok(await h.get('/api/attachments/' + a.id), 'read');
        assert.equal(one.dataUrl, PNG);
        assert.equal(ok(await h.get('/api/attachments?refIds=' + bill.id), 'list').length, 1);
        const led = ok(await h.get(`/api/parties/${vendor.id}/ledger`), 'ledger');
        assert.equal(led.entries.find(e => e.type === 'BILL').photos.length, 1);
        const p = led.entries.find(e => e.type === 'PAYMENT_OUT');
        assert.deepEqual([p.method, p.reference, p.photos.length], ['CHEQUE', 'Chq 004521 · 30-11', 1]);
        // editing the bill moves its photo to the corrected entry
        const e = ok(await h.put('/api/khata/entries/' + bill.id, { amount: 1200000, date: new Date().toISOString().slice(0, 10) }), 'edit again');
        assert.equal(ok(await h.get('/api/attachments?refIds=' + e.id), 'moved').length, 1);
        // edited on the same day: the bill keeps its place (before the payment), so the running balances stay right
        const order = ok(await h.get(`/api/parties/${vendor.id}/ledger`), 'order').entries.map(x => x.type);
        assert.ok(order.indexOf('BILL') < order.indexOf('PAYMENT_OUT'), order.join(','));
        const p2 = ok(await h.put('/api/finance/payments/' + pay.id, { amount: 500000, date: new Date().toISOString().slice(0, 10) }), 'payment same day');
        const order2 = ok(await h.get(`/api/parties/${vendor.id}/ledger`), 'order2').entries.map(x => x.refNo);
        assert.ok(order2.indexOf('VCR-0001') < order2.indexOf(p2.number) && order2.indexOf(p2.number) < order2.indexOf('REC-0001'), order2.join(',')); // still between the return and the later refund
        pay = p2;
        const usage = ok(await h.get('/api/attachments/usage'), 'usage');
        assert.ok(usage.usedBytes > 0 && usage.quotaBytes >= 25 * 1024 * 1024);
        const other = await setup();
        assert.equal((await other.get('/api/attachments/' + a.id)).status, 404); // never across shops
    });

    let godown, adda, rice;
    await t.test('godowns and addas: quick add, stock in / out / move, never below zero unless forced', async () => {
        godown = ok(await h.post('/api/stock/locations', { kind: 'GODOWN', name: 'City Road Godown', address: 'City Road', city: 'Sahiwal', contact: 'Rafiq 0300-5556667' }), 'godown');
        adda = ok(await h.post('/api/stock/locations', { kind: 'ADDA', name: 'Niazi Express Adda', city: 'Lahore', phone: '042-1234567' }), 'adda');
        assert.equal((await h.post('/api/stock/locations', { kind: 'GODOWN', name: 'city road godown' })).status, 400);
        const units = ok(await h.get('/api/inventory/master/units'), 'units');
        const ctn = units.find(u => u.shortCode === 'Ctn');
        const q = ok(await h.post('/api/stock/quick-add', { locationId: godown.id, product: { name: 'Rice 5kg', baseUnitId: ctn.id, cost: 150000, retailPrice: 170000 }, qty: 20 }), 'quick add');
        assert.equal(q.created, true);
        rice = q.product.id;
        const again = ok(await h.post('/api/stock/quick-add', { locationId: godown.id, product: { name: 'rice 5KG' }, qty: 5 }), 'quick add same name');
        assert.deepEqual([again.created, again.product.id, again.slip.items[0].left], [false, rice, 25]);
        // goods arriving at the transport adda (bilty), then picked up into the godown
        const inAdda = ok(await h.post('/api/stock/slips', { kind: 'IN', locationId: adda.id, sender: 'Karachi · Lever', biltyNo: 'B-991', items: [{ productId: rice, qty: 10 }] }), 'adda in');
        assert.equal(inAdda.biltyNo, 'B-991');
        const move = ok(await h.post('/api/stock/slips', { kind: 'TRANSFER', locationId: adda.id, toLocationId: godown.id, items: [{ productId: rice, qty: 8 }], note: 'loader Ahmad' }), 'adda → godown');
        assert.equal(move.items[0].left, 2); // left at the adda
        const short = await h.post('/api/stock/slips', { kind: 'OUT', locationId: godown.id, destination: 'Shop B', items: [{ productId: rice, qty: 100 }] });
        assert.equal(short.status, 400);
        assert.equal(short.data.code, 'SHORT');
        const out = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: godown.id, destination: 'Shop B', items: [{ productId: rice, qty: 3 }] }), 'out');
        assert.equal(out.items[0].left, 30);
        const toShop = ok(await h.post('/api/stock/slips', { kind: 'TRANSFER', locationId: godown.id, toLocationId: 'SHOP', items: [{ productId: rice, qty: 10 }] }), 'to shop');
        assert.equal(toShop.items[0].left, 20);
        // the shop's total = counter + godown + adda: 25 + 10 in − 3 out (moves change nothing)
        assert.equal(ok(await h.get('/api/inventory/products/' + rice), 'product').stock, 32);
        const all = ok(await h.get('/api/stock/at?at=ALL'), 'all').products.find(p => p.id === rice);
        assert.deepEqual(all.byPlace, { [godown.id]: 20, [adda.id]: 2, '': 10 });
        assert.equal(ok(await h.get('/api/stock/at?at=' + godown.id), 'at godown').products.find(p => p.id === rice).stock, 20);
        const slips = ok(await h.get('/api/stock/slips?at=' + adda.id), 'slips');
        assert.deepEqual(slips.map(s => s.kind).sort(), ['IN', 'TRANSFER']);
        assert.equal((await h.del('/api/stock/locations/' + godown.id)).status, 400); // stock still there
        // the same slip sent twice is one slip
        const id = crypto.randomUUID();
        ok(await h.post('/api/stock/slips', { clientId: id, kind: 'IN', locationId: godown.id, items: [{ productId: rice, qty: 1 }] }), 'once');
        assert.equal(ok(await h.post('/api/stock/slips', { clientId: id, kind: 'IN', locationId: godown.id, items: [{ productId: rice, qty: 1 }] }), 'twice').duplicate, true);
        assert.equal(ok(await h.get('/api/inventory/products/' + rice), 'product').stock, 33);
        const forced = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: adda.id, force: true, items: [{ productId: rice, qty: 5 }] }), 'forced');
        assert.equal(forced.items[0].left, -3);
        // a slip made by mistake is deleted: its stock moves are undone
        ok(await h.del('/api/stock/slips/' + forced.id), 'delete slip');
        assert.equal(ok(await h.get('/api/stock/at?at=' + adda.id), 'adda after').products.find(p => p.id === rice).stock, 2);
        assert.equal((await h.get('/api/stock/slips/' + forced.id)).status, 404);
        ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: adda.id, force: true, items: [{ productId: rice, qty: 5 }] }), 'out again');
    });

    await t.test('reports: all customers / vendors, payments cash vs online, godown stock', async () => {
        const c = ok(await h.get('/api/reports/parties?type=CUSTOMER&preset=month'), 'customers');
        const sb = c.rows.find(r => r.id === customer.id);
        assert.deepEqual([sb.out, sb.in, sb.balance], [30000, 10000, 20000]);
        assert.ok(c.totals.advance >= 0 && c.totals.receivable >= 20000);
        const v = ok(await h.get('/api/reports/parties?type=VENDOR&preset=month'), 'vendors');
        const abc = v.rows.find(r => r.id === vendor.id);
        assert.equal(abc.balance, 1200000 - 200000 - 500000 + 50000);
        const p = ok(await h.get('/api/reports/payments?preset=month'), 'payments');
        assert.deepEqual([p.totals.cashIn, p.totals.onlineIn, p.totals.cashOut, p.totals.onlineOut], [50000, 10000, 30000, 500000]);
        assert.ok(p.rows.find(r => r.number === pay.number).photos.length === 1);
        assert.ok(ok(await h.get('/api/reports/payments?preset=month&mode=ONLINE&direction=OUT'), 'online out').rows.every(r => r.mode === 'ONLINE' && r.direction === 'OUT'));
        const s = ok(await h.get('/api/reports/location-stock?preset=month&at=' + godown.id), 'stock');
        const row = s.rows.find(r => r.productId === rice);
        assert.deepEqual([row.in, row.out, row.current, row.place], [34, 13, 21, 'City Road Godown']);
    });
    await t.test('review fixes: photos freed, edits keep dues right, atomic quick add, safe slips', async () => {
        const v = ok(await h.post('/api/parties', { type: 'VENDOR', name: 'Dues Check Co' }), 'vendor');
        const day = new Date().toISOString().slice(0, 10);
        // an old payment, then a bill with a pay-by date; editing the old payment must not pay the new date
        const p1 = ok(await h.post('/api/finance/payments', { direction: 'OUT', partyId: v.id, amount: 10000, method: 'CASH' }), 'payment first');
        await new Promise(r => setTimeout(r, 30));
        ok(await h.post('/api/khata/entries', { kind: 'BILL', partyId: v.id, amount: 20000, dueDate: day }), 'bill with due');
        ok(await h.put('/api/finance/payments/' + p1.id, { note: 'note changed' }), 'edit old payment');
        const dues = ok(await h.get('/api/khata/dues?view=pending&partyId=' + v.id), 'dues').rows;
        assert.equal(dues.length, 1, 'the pay-by date stays open');
        // a bill whose pay-by date is already paid: editing it cancels that old date
        const b2 = ok(await h.post('/api/khata/entries', { kind: 'BILL', partyId: v.id, amount: 5000, dueDate: day }), 'bill 2');
        ok(await h.post('/api/finance/payments', { direction: 'OUT', partyId: v.id, amount: 25000, method: 'CASH' }), 'pay all');
        assert.equal(ok(await h.get('/api/khata/dues?view=pending&partyId=' + v.id), 'none').rows.length, 0);
        ok(await h.put('/api/khata/entries/' + b2.id, { amount: 5000, note: 'edited', date: day }), 'edit paid bill');
        const paid = ok(await h.get('/api/khata/dues?view=all&partyId=' + v.id), 'all dues').rows;
        assert.ok(!paid.some(d => d.refId === b2.id && d.status === 'PAID'), 'the old paid date went with the old entry');
        // photos: 4 of each kind; a removed photo frees its space
        const e = ok(await h.post('/api/khata/entries', { kind: 'BILL', partyId: v.id, amount: 100 }), 'bill 3');
        for (let i = 0; i < 4; i++) ok(await h.post('/api/attachments', { kind: 'BILL', refType: 'LEDGER', refId: e.id, dataUrl: PNG }), 'bill photo ' + i);
        assert.equal((await h.post('/api/attachments', { kind: 'BILL', refType: 'LEDGER', refId: e.id, dataUrl: PNG })).status, 400);
        const slipPhoto = ok(await h.post('/api/attachments', { kind: 'SLIP', refType: 'LEDGER', refId: e.id, dataUrl: PNG }), 'a slip as well');
        const before = ok(await h.get('/api/attachments/usage'), 'usage').usedBytes;
        ok(await h.del('/api/attachments/' + slipPhoto.id), 'remove photo');
        assert.ok(ok(await h.get('/api/attachments/usage'), 'usage after').usedBytes < before);
        const { prisma } = require('../src/db');
        assert.equal(await prisma.attachment.count({ where: { id: slipPhoto.id } }), 0, 'the bytes are gone');
        ok(await h.del('/api/khata/entries/' + e.id), 'delete entry');
        assert.equal(await prisma.attachment.count({ where: { refId: e.id } }), 0, 'its photos go with it');
        // quick add that fails leaves no half-made product
        const bad = await h.post('/api/stock/quick-add', { locationId: godown.id, product: { name: 'Never Made 1kg' }, qty: 5e9 });
        assert.equal(bad.status, 400);
        assert.equal(await prisma.product.count({ where: { tenantId: h.tenantId, name: 'Never Made 1kg' } }), 0);
        // the same slip sent twice at the same moment: one slip, no error; an odd clientId is ignored
        const cid = crypto.randomUUID();
        const [a1, a2] = await Promise.all([1, 2].map(() => h.post('/api/stock/slips', { clientId: cid, kind: 'IN', locationId: godown.id, items: [{ productId: rice, qty: 1 }] })));
        assert.deepEqual([a1.status, a2.status], [200, 200]);
        assert.equal(await prisma.stockSlip.count({ where: { id: cid } }), 1);
        assert.equal((await h.post('/api/stock/slips', { clientId: [cid], kind: 'IN', locationId: godown.id, items: [{ productId: rice, qty: 1 }] })).status, 200);
        // deleting a stock-in whose goods already moved on asks first (SHORT), then goes with force
        const sin = ok(await h.post('/api/stock/slips', { kind: 'IN', locationId: adda.id, items: [{ productId: rice, qty: 50 }] }), 'in 50');
        const there = ok(await h.get('/api/stock/at?at=' + adda.id), 'at adda').products.find(p => p.id === rice).stock;
        ok(await h.post('/api/stock/slips', { kind: 'TRANSFER', locationId: adda.id, toLocationId: godown.id, items: [{ productId: rice, qty: there }] }), 'moved on');
        const del = await h.del('/api/stock/slips/' + sin.id);
        assert.equal(del.status, 400); assert.equal(del.data.code, 'SHORT');
        ok(await h.del('/api/stock/slips/' + sin.id + '?force=1'), 'forced delete');
        // a payment whose bank account was deleted since can still be edited
        const acc = ok(await h.post('/api/finance/accounts', { name: 'Old HBL', type: 'BANK' }), 'account');
        const p2 = ok(await h.post('/api/finance/payments', { direction: 'OUT', partyId: v.id, amount: 1000, method: 'BANK', accountId: acc.id }), 'bank payment');
        ok(await h.post('/api/finance/payments', { direction: 'IN', amount: 1000, method: 'BANK', accountId: acc.id }), 'empty the account');
        ok(await h.del('/api/finance/accounts/' + acc.id), 'delete account');
        ok(await h.put('/api/finance/payments/' + p2.id, { amount: 1500 }), 'edit after the account went');
    });
});
