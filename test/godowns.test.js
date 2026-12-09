// Godown Management (full app): the godown report (/api/stock/report) — opening, in, out, closing and current per godown
// and product, in the shop's days — the date / godown filters on /api/stock/slips, and the slips the godown screen makes
// for a quantity correction, a stock out and a removal.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');
const { prisma } = require('../src/db');
const dates = require('../src/lib/dates');

const TZ = 'Asia/Karachi'; // the default shop time zone
// an instant at hh:mm on a shop day
const at = (day, hh, mm = 0) => new Date(dates.startOf(day, TZ).getTime() + (hh * 60 + mm) * 60000);

test('godown management: report numbers, slip filters, quantity edit, stock out', async t => {
    const h = await setup();
    const ok = (r, label) => { assert.equal(r.status, 200, `${label}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
    // a slip made on an earlier day (the API always dates a slip now): its stock movements move with it
    const backdate = async (slip, when) => {
        await prisma.stockSlip.update({ where: { id: slip.id }, data: { date: when } });
        await prisma.stockMovement.updateMany({ where: { tenantId: h.tenantId, refId: slip.id }, data: { date: when } });
    };
    const today = dates.ymd(new Date(), TZ);
    const d1 = dates.addDays(today, -10), d2 = dates.addDays(today, -5), d3 = dates.addDays(today, -2);

    const units = ok(await h.get('/api/inventory/master/units'), 'units');
    const ctn = units.find(u => u.shortCode === 'Ctn'), pcs = units.find(u => u.shortCode === 'Pcs');
    const A = ok(await h.post('/api/stock/locations', { kind: 'GODOWN', name: 'Main Godown', city: 'Sahiwal' }), 'godown A');
    const B = ok(await h.post('/api/stock/locations', { kind: 'GODOWN', name: 'Second Godown' }), 'godown B');
    const adda = ok(await h.post('/api/stock/locations', { kind: 'ADDA', name: 'Daewoo Adda' }), 'adda');

    // Rice (Ctn) comes into A on d1; Sugar (Ctn, 1 Ctn = 10 Pcs; 7 at the shop counter) is made on the products screen
    const q1 = ok(await h.post('/api/stock/quick-add', { locationId: A.id, product: { name: 'Rice 5kg', baseUnitId: ctn.id }, qty: 20, note: 'first lot' }), 'quick add');
    const rice = q1.product.id;
    await backdate(q1.slip, at(d1, 12));
    const sugar = ok(await h.post('/api/inventory/products', { name: 'Sugar Bag', baseUnitId: ctn.id, altUnits: [{ unitId: pcs.id, factor: 10 }], retailPrice: 100000, cost: 90000, openingStock: 7 }), 'sugar').id;
    // d2 noon: 50 Pcs of Sugar into A (= 5 Ctn); d2 23:30 (shop time — 18:30 UTC): 8 Rice into B
    const s2 = ok(await h.post('/api/stock/slips', { kind: 'IN', locationId: A.id, items: [{ productId: sugar, qty: 50, unitId: pcs.id }] }), 's2');
    assert.deepEqual([s2.items[0].qty, s2.items[0].unitName, s2.items[0].baseQty], [50, 'Pcs', 5]);
    await backdate(s2, at(d2, 12));
    const s3 = ok(await h.post('/api/stock/slips', { kind: 'IN', locationId: B.id, items: [{ productId: rice, qty: 8 }] }), 's3');
    await backdate(s3, at(d2, 23, 30));
    // d3 00:30 (shop time — still the day before in UTC): 4 Rice out of A
    const s4 = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: A.id, destination: 'Shop B', items: [{ productId: rice, qty: 4 }], note: 'Damaged' }), 's4');
    await backdate(s4, at(d3, 0, 30));
    // today: 2 Sugar moved A → B, and goods at the adda (not a godown: never in the godown report)
    const s5 = ok(await h.post('/api/stock/slips', { kind: 'TRANSFER', locationId: A.id, toLocationId: B.id, items: [{ productId: sugar, qty: 2 }] }), 's5');
    const s6 = ok(await h.post('/api/stock/slips', { kind: 'IN', locationId: adda.id, items: [{ productId: rice, qty: 100 }] }), 's6');

    let fix;
    await t.test('edit quantity: the difference is an OUT (or IN) slip noting the old quantity', async () => {
        // Rice in A is 16; it is really 13 — what the godown screen sends
        const here = ok(await h.get('/api/stock/at?at=' + A.id), 'at A').products.find(p => p.id === rice);
        assert.equal(here.stock, 16);
        fix = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: A.id, items: [{ productId: rice, qty: 3, unitId: ctn.id }], note: 'Quantity corrected (was 16 Ctn)' }), 'correct down');
        assert.deepEqual([fix.kind, fix.number.slice(0, 4), fix.note, fix.items[0].left], ['OUT', 'SOT-', 'Quantity corrected (was 16 Ctn)', 13]);
        assert.equal(ok(await h.get('/api/stock/at?at=' + A.id), 'at A').products.find(p => p.id === rice).stock, 13);
        // the slip reads back with its number, godown, product, quantity, unit and remarks (reprint)
        const back = ok(await h.get('/api/stock/slips/' + fix.id), 'reprint');
        assert.deepEqual([back.number, back.location.name, back.items[0].name, back.items[0].qty, back.items[0].unitName, back.note], [fix.number, 'Main Godown', 'Rice 5kg', 3, 'Ctn', 'Quantity corrected (was 16 Ctn)']);
    });

    await t.test('report: opening, in, out, closing, current per godown × product in the shop\'s days', async () => {
        const r = ok(await h.get(`/api/stock/report?from=${d2}&to=${d3}`), 'report');
        assert.deepEqual([r.range.fromDay, r.range.toDay, r.at], [d2, d3, 'ALL']);
        assert.deepEqual(r.locations.map(l => l.name), ['Main Godown', 'Second Godown']); // godowns only, no adda
        const row = (loc, pid) => { const x = r.rows.find(y => y.locationId === loc.id && y.productId === pid); return x && [x.opening, x.in, x.out, x.closing, x.current]; };
        assert.deepEqual(row(A, rice), [20, 0, 4, 16, 13]);
        assert.deepEqual(row(B, rice), [0, 8, 0, 8, 8]); // 23:30 on d2 is d2 in the shop
        assert.deepEqual(row(A, sugar), [0, 5, 0, 5, 3]); // 50 Pcs = 5 Ctn
        assert.deepEqual(row(B, sugar), [0, 0, 0, 0, 2]); // moved in today, after the range
        assert.equal(r.rows.length, 4);
        assert.equal(r.rows.find(x => x.productId === rice).unit, 'Ctn');
        assert.deepEqual(r.totals, { godowns: 2, products: 2, quantity: 26, opening: 20, in: 13, out: 4, closing: 29, current: 26, byUnit: [{ unit: 'Ctn', qty: 26 }] });
        const gA = r.godowns.find(g => g.locationId === A.id), gB = r.godowns.find(g => g.locationId === B.id);
        assert.deepEqual([gA.products, gA.quantity, gB.products, gB.quantity], [2, 16, 2, 10]);
        const pRice = r.products.find(p => p.productId === rice);
        assert.deepEqual(pRice.byPlace, { [A.id]: 13, [B.id]: 8 });
        assert.equal(pRice.current, 21); // the adda's 100 and the counter are not godown stock
        // day by day: d2 in 13 (5 + 8), d3 out 4
        assert.deepEqual(r.days.map(d => [d.day, d.in, d.out, d.net, d.moves]), [[d2, 13, 0, 13, 2], [d3, 0, 4, -4, 1]]);
        assert.deepEqual(r.daily.map(x => [x.day, x.place, x.name, x.in, x.out]), [[d2, 'Main Godown', 'Sugar Bag', 5, 0], [d2, 'Second Godown', 'Rice 5kg', 8, 0], [d3, 'Main Godown', 'Rice 5kg', 0, 4]]);
        // the stock in / out lists: each movement with its slip
        assert.deepEqual(r.moves.map(m => [m.day, m.kind, m.qty, m.number]), [[d2, 'IN', 5, s2.number], [d2, 'IN', 8, s3.number], [d3, 'OUT', -4, s4.number]]);
        const out = r.moves.find(m => m.kind === 'OUT');
        assert.equal(out.slipId, s4.id);
        assert.match(out.note, /Damaged/);
        assert.equal(r.more, false);
    });

    await t.test('report: one godown, a whole period with transfers, bad input', async () => {
        const b = ok(await h.get(`/api/stock/report?from=${d2}&to=${d3}&at=${B.id}`), 'B only');
        assert.deepEqual(b.rows.map(x => x.locationId), [B.id, B.id]);
        assert.deepEqual([b.totals.in, b.totals.out, b.totals.current, b.totals.godowns], [8, 0, 10, 1]);
        const all = ok(await h.get(`/api/stock/report?from=${d1}&to=${today}`), 'all period');
        // in: 20 + 5 + 8 + 2 moved in; out: 4 + 2 moved out + 3 corrected; nothing before d1
        assert.deepEqual([all.totals.opening, all.totals.in, all.totals.out, all.totals.closing, all.totals.current], [0, 35, 9, 26, 26]);
        assert.deepEqual(all.moves.filter(m => m.kind.startsWith('TRANSFER')).map(m => [m.kind, m.place, m.qty]).sort(), [['TRANSFER_IN', 'Second Godown', 2], ['TRANSFER_OUT', 'Main Godown', -2]]);
        const now = ok(await h.get('/api/stock/report?preset=today'), 'today');
        assert.equal(now.range.fromDay, today);
        assert.equal(now.totals.current, 26);
        assert.equal((await h.get('/api/stock/report?at=' + adda.id)).status, 400); // an adda is not a godown
        assert.equal((await h.get('/api/stock/report?from=2026-02-30&to=2026-03-01')).status, 400);
        const cashier = await h.user('CASHIER');
        assert.equal((await h.get('/api/stock/report', cashier)).status, 403);
    });

    await t.test('slips: from / to in the shop\'s days, godowns only, type and godown filters', async () => {
        const nums = list => list.map(s => s.number).sort();
        const sorted = (...s) => s.map(x => x.number).sort();
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?places=GODOWN&from=${d2}&to=${d2}`), 'd2')), sorted(s2, s3));
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?places=GODOWN&from=${d3}&to=${d3}`), 'd3')), sorted(s4));
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?places=GODOWN&from=${d2}`), 'from d2')), sorted(s2, s3, s4, s5, fix));
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?places=GODOWN&to=${d1}`), 'to d1')), sorted(q1.slip));
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?places=GODOWN&kind=OUT&from=${d1}&to=${today}`), 'out')), sorted(s4, fix));
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?at=${A.id}&from=${d1}&to=${d1}`), 'A d1')), sorted(q1.slip));
        assert.deepEqual(nums(ok(await h.get(`/api/stock/slips?at=${B.id}&from=${today}&to=${today}`), 'B today')), sorted(s5));
        // without the new filters: as before (the phone lists every place)
        assert.ok(nums(ok(await h.get('/api/stock/slips'), 'all')).includes(s6.number));
        assert.ok(!nums(ok(await h.get('/api/stock/slips?places=GODOWN'), 'godowns')).includes(s6.number));
        assert.equal((await h.get('/api/stock/slips?from=yesterday')).status, 400);
    });

    await t.test('stock out (with remarks, short → forced), correction up, removal, units in the totals', async () => {
        const out = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: B.id, destination: 'Lahore branch', items: [{ productId: rice, qty: 3 }], note: 'Sent to Lahore branch' }), 'out');
        assert.deepEqual([out.kind, out.location.name, out.items[0].left, out.note], ['OUT', 'Second Godown', 5, 'Sent to Lahore branch']);
        const short = await h.post('/api/stock/slips', { kind: 'OUT', locationId: B.id, items: [{ productId: rice, qty: 9 }], note: 'Order 77' });
        assert.deepEqual([short.status, short.data.code], [400, 'SHORT']);
        const forced = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: B.id, items: [{ productId: rice, qty: 9 }], note: 'Order 77', force: true }), 'forced');
        assert.equal(forced.items[0].left, -4);
        // correcting −4 up to 0 is an IN slip
        const up = ok(await h.post('/api/stock/slips', { kind: 'IN', locationId: B.id, items: [{ productId: rice, qty: 4 }], note: 'Quantity corrected (was -4 Ctn)' }), 'up');
        assert.deepEqual([up.kind, up.items[0].left], ['IN', 0]);
        // remove Rice from A: all 13 out; A then holds only Sugar
        const rm = ok(await h.post('/api/stock/slips', { kind: 'OUT', locationId: A.id, items: [{ productId: rice, qty: 13 }], note: 'Removed from godown' }), 'remove');
        assert.equal(rm.items[0].left, 0);
        const oil = ok(await h.post('/api/stock/quick-add', { locationId: B.id, product: { name: 'Cooking Oil 1L', baseUnitId: pcs.id }, qty: 24 }), 'oil');
        assert.equal(oil.created, true);
        const r = ok(await h.get('/api/stock/report?preset=today'), 'after');
        const gA = r.godowns.find(g => g.locationId === A.id), gB = r.godowns.find(g => g.locationId === B.id);
        assert.deepEqual([gA.products, gA.quantity, gB.products, gB.quantity], [1, 3, 2, 26]); // A: Sugar 3 · B: Sugar 2 + Oil 24
        assert.deepEqual(r.totals.byUnit, [{ unit: 'Ctn', qty: 5 }, { unit: 'Pcs', qty: 24 }]);
        assert.deepEqual([r.totals.products, r.totals.quantity], [2, 29]);
        // a godown with stock cannot be deleted; the message says why
        const del = await h.del('/api/stock/locations/' + A.id);
        assert.equal(del.status, 400);
        assert.match(del.data.error, /still has stock of 1 product/);
    });
});
