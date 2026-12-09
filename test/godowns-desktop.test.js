// Godown Management on the Windows app (MODE=desktop, SQLite): the godown report and the slip date filters work there
// too, and what the PC does arrives in the cloud with the same figures.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { setup } = require('./helpers');
const { freePort, waitFor, startPC, pcCall } = require('./pc');
const dates = require('../src/lib/dates');

test('desktop PC: godown report and slip filters on SQLite', { timeout: 120000 }, async t => {
    const h = await setup({ name: 'Desktop Godown Shop' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-pcg-'));
    const port = await freePort();
    const pc = startPC(port, path.join(dir, 'pc.db'), h.base);
    t.after(() => { try { pc.kill(); } catch { } });
    const call = (m, p, b, tk) => pcCall(port, m, p, b, tk);
    await waitFor(async () => (await call('GET', '/api/desktop/status').catch(() => null))?.data?.isDesktop);
    const act = await call('POST', '/api/desktop/activate', { serverUrl: h.base, email: h.email, password: 'Owner@12345', name: 'Counter' });
    assert.equal(act.status, 200, JSON.stringify(act.data) + pc.log());
    const tk = (await call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
    const ok = (r, label) => { assert.equal(r.status, 200, `${label}: ${r.status} ${JSON.stringify(r.data)}\n${pc.log().slice(-2000)}`); return r.data; };
    const today = dates.ymd(new Date(), 'Asia/Karachi');

    const units = ok(await call('GET', '/api/inventory/master/units', null, tk), 'units');
    const ctn = units.find(u => u.shortCode === 'Ctn'), pcs = units.find(u => u.shortCode === 'Pcs');
    const A = ok(await call('POST', '/api/stock/locations', { kind: 'GODOWN', name: 'PC Godown' }, tk), 'godown');
    const B = ok(await call('POST', '/api/stock/locations', { kind: 'GODOWN', name: 'PC Godown 2' }, tk), 'godown 2');
    const tea = ok(await call('POST', '/api/inventory/products', { name: 'Tea 1kg', baseUnitId: ctn.id, altUnits: [{ unitId: pcs.id, factor: 12 }], retailPrice: 150000, cost: 120000, openingStock: 5 }, tk), 'product').id;
    const q = ok(await call('POST', '/api/stock/quick-add', { locationId: A.id, product: { name: 'Ghee 2.5kg', baseUnitId: ctn.id }, qty: 10 }, tk), 'quick add');
    const ghee = q.product.id;
    ok(await call('POST', '/api/stock/slips', { kind: 'IN', locationId: A.id, items: [{ productId: tea, qty: 24, unitId: pcs.id }] }, tk), 'tea in'); // 2 Ctn
    ok(await call('POST', '/api/stock/slips', { kind: 'OUT', locationId: A.id, items: [{ productId: ghee, qty: 3 }], note: 'Quantity corrected (was 10 Ctn)' }, tk), 'correct');
    ok(await call('POST', '/api/stock/slips', { kind: 'TRANSFER', locationId: A.id, toLocationId: B.id, items: [{ productId: ghee, qty: 2 }] }, tk), 'move');

    const check = r => {
        const cell = (loc, pid) => { const x = r.rows.find(y => y.locationId === loc.id && y.productId === pid); return x && [x.opening, x.in, x.out, x.closing, x.current]; };
        assert.deepEqual(cell(A, ghee), [0, 10, 5, 5, 5]);
        assert.deepEqual(cell(A, tea), [0, 2, 0, 2, 2]);
        assert.deepEqual(cell(B, ghee), [0, 2, 0, 2, 2]);
        assert.deepEqual([r.totals.in, r.totals.out, r.totals.current, r.totals.products], [14, 5, 9, 2]); // the counter's 5 Tea are not in a godown
        assert.deepEqual(r.days.map(d => [d.day, d.in, d.out]), [[today, 14, 5]]);
    };

    await t.test('report on SQLite', async () => {
        const r = ok(await call('GET', `/api/stock/report?from=${today}&to=${today}`, null, tk), 'report');
        check(r);
        assert.equal(r.moves.length, 5);
        const one = ok(await call('GET', `/api/stock/report?preset=today&at=${B.id}`, null, tk), 'B');
        assert.deepEqual([one.totals.godowns, one.totals.current], [1, 2]);
        const before = ok(await call('GET', `/api/stock/report?from=${dates.addDays(today, -30)}&to=${dates.addDays(today, -1)}`, null, tk), 'before');
        assert.deepEqual([before.totals.in, before.totals.out, before.totals.closing, before.totals.current], [0, 0, 0, 9]);
    });

    await t.test('slip filters on SQLite', async () => {
        assert.equal(ok(await call('GET', `/api/stock/slips?places=GODOWN&from=${today}&to=${today}`, null, tk), 'today').length, 4);
        assert.equal(ok(await call('GET', `/api/stock/slips?places=GODOWN&to=${dates.addDays(today, -1)}`, null, tk), 'before').length, 0);
        assert.equal(ok(await call('GET', `/api/stock/slips?at=${B.id}&kind=TRANSFER&from=${today}`, null, tk), 'B').length, 1);
    });

    await t.test('the cloud shows the same report after sync', async () => {
        const r = await waitFor(async () => { const x = await h.get(`/api/stock/report?from=${today}&to=${today}`); return x.status === 200 && x.data.totals.current === 9 && x.data.moves.length === 5 ? x.data : null; }, 30000);
        check(r);
    });
});
