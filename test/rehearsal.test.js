// A real shop day on two Windows PCs (SQLite, child processes) and the cloud, then: do stock, khata, cash and the number
// of records agree everywhere, with no duplicate bills? PC1 (cashier) goes offline for part of the day.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const net = require('net');
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const { setup } = require('./helpers');
const { prisma } = require(ROOT + '/src/db');

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 60000, label = '') { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) throw new Error('timed out ' + label); await sleep(400); } }

function startPC(name, dir, port) {
    let log = '';
    const pc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT,
        env: { ...process.env, MODE: 'desktop', PORT: String(port), DATABASE_URL: `file:${path.join(dir, name + '.db')}?connection_limit=1`, JWT_SECRET: ('rehearsal-' + name + '-').padEnd(48, 'z'), HP_SYNC_INTERVAL_MS: '800' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    pc.stdout.on('data', d => { log += d; }); pc.stderr.on('data', d => { log += d; });
    pc.log = () => log;
    pc.db = path.join(dir, name + '.db');
    pc.port = port;
    pc.call = async (method, p, body, token) => {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined || body === null ? undefined : JSON.stringify(body) });
        const t = await r.text(); let data; try { data = t ? JSON.parse(t) : null; } catch { data = t; }
        return { status: r.status, data };
    };
    return pc;
}
// a switchable line between PC1 and the cloud: down = the internet is off
function startProxy(target, port) {
    const state = { down: false };
    const srv = http.createServer((req, res) => {
        if (state.down) { req.socket.destroy(); return; }
        const u = new URL(req.url, target);
        const p = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: { ...req.headers, host: u.host } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
        p.on('error', () => res.destroy());
        req.pipe(p);
    });
    srv.listen(port);
    return { state, close: () => srv.close() };
}
const sqlite = (db, sql) => execFileSync('sqlite3', [db, sql]).toString().trim();

test('a shop day on two PCs and the cloud: everything agrees, no duplicates', { timeout: 600000 }, async t => {
    const h = await setup({ name: 'Rehearsal Shop' });
    const tid = h.tenantId;
    const ok = (r, label) => { assert.ok(r.status === 200, `${label}: ${r.status} ${JSON.stringify(r.data).slice(0, 400)}`); return r.data; };

    // ── the shop, set up on the web ──
    ok(await h.put('/api/settings/pos', { roundTo: '10', discountLimit: 10 }), 'pos settings');
    const units = ok(await h.get('/api/inventory/master/units'), 'units');
    const ctn = units.find(u => u.shortCode === 'Ctn'), pcs = units.find(u => u.shortCode === 'Pcs');
    const soap = ok(await h.post('/api/inventory/products', { name: 'Soap', baseUnitId: pcs.id, retailPrice: 12250, wholesalePrice: 11000, cost: 9000, openingStock: 200, stockAlert: 20 }), 'soap').id;
    const tea = ok(await h.post('/api/inventory/products', { name: 'Tea 1kg', baseUnitId: ctn.id, retailPrice: 150000, wholesalePrice: 140000, cost: 120000, altUnits: [{ unitId: pcs.id, factor: 12, price: 13000 }], openingStock: 50 }), 'tea').id;
    const mango = ok(await h.post('/api/inventory/master/flavors', { name: 'Mango' }), 'mango');
    const apple = ok(await h.post('/api/inventory/master/flavors', { name: 'Apple' }), 'apple');
    const juiceId = ok(await h.post('/api/inventory/products', { name: 'Juice', type: 'VARIANT', retailPrice: 12000, cost: 8000, baseUnitId: pcs.id, variants: [
        { flavorId: mango.id, sku: 'JU-M', cost: 8000, retailPrice: 12000, wholesalePrice: 10000, openingStock: 100 },
        { flavorId: apple.id, sku: 'JU-A', cost: 9000, retailPrice: 14000, wholesalePrice: 11500, openingStock: 100 }] }), 'juice').id;
    const juice = ok(await h.get('/api/inventory/products/' + juiceId), 'juice get');
    const jm = juice.variants.find(v => v.variantLabel === 'Mango').id, ja = juice.variants.find(v => v.variantLabel === 'Apple').id;
    const bilal = ok(await h.post('/api/parties', { type: 'CUSTOMER', name: 'Bilal Store', phone: '03001112222' }), 'bilal');
    const kashif = ok(await h.post('/api/parties', { type: 'CUSTOMER', name: 'Kashif Wholesale', phone: '03003334444', group: 'WHOLESALE' }), 'kashif');
    const vendor = ok(await h.post('/api/parties', { type: 'VENDOR', name: 'Soap Distributor', phone: '03005556666' }), 'vendor');
    const cashierEmail = `cashier-${Date.now().toString(36)}@test.hisabpro`;
    ok(await h.post('/api/settings/users', { name: 'Day Cashier', email: cashierEmail, role: 'CASHIER', password: 'Temp@12345', permissions: ['sales.create'] }), 'cashier');
    const cTok = (await h.call('POST', '/api/auth/login', { email: cashierEmail, password: 'Temp@12345' })).data.token;
    ok(await h.post('/api/auth/password', { current: 'Temp@12345', password: 'Cash@12345x' }, cTok), 'cashier password');

    // ── two PCs: PC1 through a line that can go down, PC2 direct ──
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-rehearsal-'));
    const proxyPort = await freePort(), proxyPort2 = await freePort();
    const line = startProxy(h.base, proxyPort), line2 = startProxy(h.base, proxyPort2);
    const pc1 = startPC('pc1', dir, await freePort()), pc2 = startPC('pc2', dir, await freePort());
    t.after(() => { for (const p of [pc1, pc2]) try { p.kill(); } catch { } line.close(); line2.close(); });
    for (const pc of [pc1, pc2]) await waitFor(async () => (await pc.call('GET', '/api/desktop/status')).data?.isDesktop, 30000, 'pc up');
    ok(await pc1.call('POST', '/api/desktop/activate', { serverUrl: `http://127.0.0.1:${proxyPort}`, email: h.email, password: 'Owner@12345', name: 'Counter 1' }), 'activate pc1');
    ok(await pc2.call('POST', '/api/desktop/activate', { serverUrl: `http://127.0.0.1:${proxyPort2}`, email: h.email, password: 'Owner@12345', name: 'Counter 2' }), 'activate pc2');
    const login = async (pc, email, pw) => (await waitFor(async () => { const r = await pc.call('POST', '/api/auth/login', { email, password: pw }); return r.status === 200 && r.data.token; }, 30000, 'login ' + email));
    const cash1 = await login(pc1, cashierEmail, 'Cash@12345x'); // the cashier on PC1
    const own1 = await login(pc1, h.email, 'Owner@12345'); // the owner on PC1 (approvals, checks)
    const own2 = await login(pc2, h.email, 'Owner@12345');
    for (const [pc, tk] of [[pc1, own1], [pc2, own2]]) await waitFor(async () => (await pc.call('GET', '/api/inventory/products/' + jm, null, tk)).status === 200, 30000, 'products on pc');

    const sale = (pc, tk, body) => pc.call('POST', '/api/pos/sales', { clientId: crypto.randomUUID(), ...body }, tk);
    const approve = async (pc, body) => ok(await pc.call('POST', '/api/approvals', { password: 'Owner@12345', reason: 'rehearsal', ...body }, cash1), 'approval ' + body.action).approval;
    const S = {};

    await t.test('morning, everyone online', async () => {
        S.s1 = ok(await sale(pc1, cash1, { items: [{ productId: soap, qty: 3 }], payments: [{ method: 'CASH', amount: 36750 }] }), 's1');
        S.s2 = ok(await sale(pc1, cash1, { mode: 'CREDIT', customerId: bilal.id, items: [{ productId: tea, qty: 1 }, { productId: jm, qty: 2 }], payments: [{ method: 'CASH', amount: 100000 }] }), 's2');
        assert.equal(S.s2.total, 174000); assert.equal(S.s2.due, 74000);
        S.s3 = ok(await sale(pc1, cash1, { items: [{ productId: soap, qty: 1 }, { productId: tea, unitId: pcs.id, qty: 1 }], roundOff: true, payments: [{ method: 'CASH', amount: 25000 }] }), 's3');
        assert.deepEqual([S.s3.total, S.s3.roundOff], [25000, -250]);
        // the same cart charged twice at once (double click / retry): one bill
        const cid = crypto.randomUUID();
        const body = { clientId: cid, items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12250 }] };
        const [a, b] = await Promise.all([pc1.call('POST', '/api/pos/sales', body, cash1), pc1.call('POST', '/api/pos/sales', body, cash1)]);
        ok(a, 's4a'); ok(b, 's4b');
        assert.equal(a.data.id, b.data.id, 'one bill for one cart');
        S.s4 = a.data;
        // PC2, the owner: a purchase, khata money in, an expense, a wholesale udhaar sale
        ok(await pc2.call('POST', '/api/purchases', { vendorId: vendor.id, items: [{ productId: soap, qty: 50, cost: 9500 }], paid: 200000, paymentMethod: 'CASH' }, own2), 'purchase');
        await waitFor(async () => (await pc2.call('GET', '/api/khata/customers/' + bilal.id, null, own2)).data?.balance === 74000, 30000, 'bilal on pc2');
        ok(await pc2.call('POST', '/api/khata/receive', { partyId: bilal.id, amount: 50000 }, own2), 'receive');
        ok(await pc2.call('POST', '/api/finance/expenses', { amount: 30000, payee: 'Electricity' }, own2), 'expense');
        S.s5 = ok(await sale(pc2, own2, { mode: 'CREDIT', priceMode: 'WHOLESALE', customerId: kashif.id, items: [{ productId: jm, qty: 10 }], payments: [] }), 's5');
        assert.equal(S.s5.total, 100000);
    });

    await t.test('afternoon: PC1 offline, PC2 and the web carry on', async () => {
        await waitFor(async () => (await pc1.call('GET', '/api/desktop/status')).data?.pending === 0, 30000, 'pc1 synced before going offline');
        line.state.down = true;
        await sleep(2500);
        S.s6 = ok(await sale(pc1, cash1, { items: [{ productId: soap, qty: 5 }], payments: [{ method: 'CASH', amount: 61250 }] }), 's6');
        S.s7 = ok(await sale(pc1, cash1, { mode: 'CREDIT', customerId: bilal.id, items: [{ productId: ja, qty: 3 }], payments: [] }), 's7');
        // a 20% discount: over the 10% limit, the owner types the password at PC1 (offline)
        const s8body = { items: [{ productId: tea, qty: 1 }], discountType: 'PERCENT', discountValue: 20, payments: [{ method: 'CASH', amount: 120000 }] };
        assert.equal((await sale(pc1, cash1, s8body)).status, 403, 'over the limit needs the password');
        const dTicket = await approve(pc1, { action: 'DISCOUNT', pct: 20 });
        S.s8 = ok(await sale(pc1, cash1, { ...s8body, approval: dTicket }), 's8');
        assert.equal(S.s8.total, 120000);
        // the cashier edits their own morning bill (on the PC that made it), with the owner's password
        const eTicket = await approve(pc1, { action: 'SALE_EDIT', refId: S.s1.id, ref: S.s1.number });
        S.s1e = ok(await pc1.call('PUT', '/api/pos/sales/' + S.s1.id, { items: [{ productId: soap, qty: 2 }, { productId: jm, qty: 1 }], payments: [{ method: 'CASH', amount: 36500 }], reason: 'one soap swapped for juice', approval: eTicket }, cash1), 'edit s1');
        assert.equal(S.s1e.total, 36500); assert.equal(S.s1e.revision, 1);
        // and cancels the 5-soap bill
        const cTicket = await approve(pc1, { action: 'SALE_CANCEL', refId: S.s6.id, ref: S.s6.number });
        ok(await pc1.call('POST', '/api/pos/sales/' + S.s6.id + '/cancel', { reason: 'customer left', approval: cTicket }, cash1), 'cancel s6');
        // PC2 sells and takes a return meanwhile
        S.s9 = ok(await sale(pc2, own2, { items: [{ productId: soap, qty: 10 }], payments: [{ method: 'CASH', amount: 122500 }] }), 's9');
        const s5 = ok(await pc2.call('GET', '/api/pos/sales/' + S.s5.id, null, own2), 's5 get');
        ok(await pc2.call('POST', '/api/pos/returns', { saleId: S.s5.id, items: [{ saleItemId: s5.items[0].id, qty: 2 }], refundMethod: 'CREDIT' }, own2), 'return on s5');
        // the web may not touch a bill made on PC1
        const webEdit = await h.put('/api/pos/sales/' + S.s2.id, { mode: 'CREDIT', customerId: bilal.id, items: [{ productId: tea, qty: 1 }], payments: [], reason: 'x' });
        assert.equal(webEdit.status, 409, 'a PC bill is changed only on that PC');
    });

    await t.test('evening: PC1 back online, day close on both PCs', async () => {
        line.state.down = false;
        await waitFor(async () => { const s = (await pc1.call('GET', '/api/desktop/status')).data; return s && s.online && s.pending === 0; }, 60000, 'pc1 pushes its offline work');
        const today = (await pc2.call('GET', '/api/day-close/preview', null, own2)).data.day;
        const p1 = ok(await pc1.call('GET', '/api/day-close/preview', null, cash1), 'pc1 preview');
        ok(await pc1.call('POST', '/api/day-close', { day: p1.day, counted: p1.expected, note: 'cashier close' }, cash1), 'pc1 close');
        const p2 = ok(await pc2.call('GET', '/api/day-close/preview', null, own2), 'pc2 preview');
        ok(await pc2.call('POST', '/api/day-close', { day: today, counted: p2.expected, note: 'owner close' }, own2), 'pc2 close');
        // let both PCs push and pull everything
        for (let i = 0; i < 3; i++) {
            for (const pc of [pc1, pc2]) await waitFor(async () => { const s = (await pc.call('GET', '/api/desktop/status')).data; return s && s.online && s.pending === 0; }, 60000, 'quiet');
            await sleep(2500);
        }
    });

    async function agree(exp, owes, cashWant, billsStanding) {
        const where = [['cloud', (p, tk) => h.get(p, tk), h.token], ['pc1', (p, tk) => pc1.call('GET', p, null, tk), own1], ['pc2', (p, tk) => pc2.call('GET', p, null, tk), own2]];
        for (const [name, get, tk] of where) {
            for (const [id, want] of Object.entries(exp)) {
                const st = ok(await get('/api/inventory/products/' + id, tk), name + ' product').stock;
                assert.equal(Math.round(st * 1000) / 1000, want, `${name}: stock of ${id}`);
            }
            const kb = id => get('/api/khata/customers/' + id, tk).then(r => ok(r, name + ' khata').balance);
            assert.equal(await kb(bilal.id), owes.bilal, `${name}: Bilal's balance`);
            assert.equal(await kb(kashif.id), owes.kashif, `${name}: Kashif's balance`);
            const vendors = ok(await get('/api/parties?type=VENDOR', tk), name + ' vendors');
            const v = (vendors.parties || vendors.rows || vendors).find(x => x.id === vendor.id);
            assert.equal(v.balance, owes.vendor, `${name}: we owe the distributor`);
            const accts = ok(await get('/api/finance/accounts', tk), name + ' accounts');
            const cash = (Array.isArray(accts) ? accts : accts.accounts).filter(a => a.type === 'CASH').reduce((s, a) => s + a.balance, 0);
            assert.equal(cash, cashWant, `${name}: cash in hand`);
        }
        // the same rows everywhere (deleted rows included), and no duplicate bill numbers
        const TABLES = ['Sale', 'SaleItem', 'SalePayment', 'SaleRevision', 'SaleReturn', 'SaleReturnItem', 'StockMovement', 'LedgerEntry', 'AccountTxn', 'Purchase', 'PurchaseItem', 'Expense', 'DayClose', 'Party', 'Product', 'Flavor'];
        for (const tbl of TABLES) {
            const cloudAll = await prisma[tbl.charAt(0).toLowerCase() + tbl.slice(1)].count({ where: { tenantId: tid } });
            const cloudLive = await prisma[tbl.charAt(0).toLowerCase() + tbl.slice(1)].count({ where: { tenantId: tid, deletedAt: null } });
            for (const pc of [pc1, pc2]) {
                const all = Number(sqlite(pc.db, `select count(*) from "${tbl}" where tenantId='${tid}'`));
                const live = Number(sqlite(pc.db, `select count(*) from "${tbl}" where tenantId='${tid}' and deletedAt is null`));
                assert.deepEqual([all, live], [cloudAll, cloudLive], `${tbl}: ${path.basename(pc.db)} has ${all}/${live}, cloud ${cloudAll}/${cloudLive}`);
            }
        }
        const sales = await prisma.sale.findMany({ where: { tenantId: tid }, select: { number: true, total: true, deletedAt: true, status: true } });
        const numbers = sales.map(s => s.number);
        assert.equal(new Set(numbers).size, numbers.length, 'bill numbers are unique: ' + numbers.join(', '));
        assert.equal(sales.filter(s => !s.deletedAt).length, billsStanding, 'bills standing');
        assert.equal(sales.filter(s => s.status === 'CANCELLED').length, 1);
        // every standing bill: its lines add up to its total, and its stock movements to its quantities
        const live = await prisma.sale.findMany({ where: { tenantId: tid, deletedAt: null }, include: { items: { where: { deletedAt: null } }, payments: { where: { deletedAt: null } } } });
        for (const s of live) {
            assert.equal(s.items.reduce((a, i) => a + Number(i.total), 0), Number(s.total), `${s.number}: lines = total`);
            const mv = await prisma.stockMovement.findMany({ where: { tenantId: tid, refId: s.id, deletedAt: null } });
            const moved = Math.round(mv.reduce((a, m) => a + m.qty, 0) * 1000) / 1000;
            const sold = Math.round(s.items.reduce((a, i) => a + i.baseQty, 0) * 1000) / 1000;
            assert.equal(-moved, sold, `${s.number}: stock moved = sold`);
        }
        // the cancelled bill left no live stock, khata or cash behind
        for (const m of ['stockMovement', 'ledgerEntry', 'accountTxn']) assert.equal(await prisma[m].count({ where: { tenantId: tid, refId: S.s6.id, deletedAt: null } }), 0, `${m} of the cancelled bill`);
        // nothing went wrong on the PCs
        for (const pc of [pc1, pc2]) assert.doesNotMatch(pc.log(), /TypeError|ReferenceError|Unhandled|SQLITE_ERROR/, path.basename(pc.db) + ' log');
        const probs = [(await pc1.call('GET', '/api/desktop/status')).data.problems, (await pc2.call('GET', '/api/desktop/status')).data.problems];
        assert.deepEqual(probs, [0, 0], 'no sync problems');
    }
    const quiet = async () => {
        for (let i = 0; i < 3; i++) {
            for (const pc of [pc1, pc2]) await waitFor(async () => { const st = (await pc.call('GET', '/api/desktop/status')).data; return st && st.online && st.pending === 0; }, 60000, 'quiet');
            await sleep(2500);
        }
    };

    await t.test('day 1 agrees everywhere: stock, khata, cash, bills, row counts — no duplicates', async () => {
        await agree({
            [soap]: 200 - 2 - 1 - 1 - 10 + 50, // s1 edited to 2, s3, s4, s9, purchase (s6 cancelled)
            [tea]: Math.round((50 - 1 - 1 / 12 - 1) * 1000) / 1000, // s2, s3 one piece, s8
            [jm]: 100 - 2 - 10 + 2 - 1, // s2, s5, return, s1 edit
            [ja]: 100 - 3, // s7
        }, { bilal: 74000 - 50000 + 42000, kashif: 100000 - 20000, vendor: 50 * 9500 - 200000 },
        // money in the drawer: s1 (edited) 365, s2 1000, s3 250, s4 122.50, s8 1200, s9 1225, khata 500; out: purchase 2000, expense 300
        36500 + 100000 + 25000 + 12250 + 120000 + 122500 + 50000 - 200000 - 30000, 8);
    });

    await t.test('day 2: BOTH PCs offline at once, the web sells too, then everything agrees again', async () => {
        line.state.down = true; line2.state.down = true;
        await sleep(2500);
        ok(await sale(pc1, cash1, { items: [{ productId: soap, qty: 4 }], payments: [{ method: 'CASH', amount: 49000 }] }), 'd2 pc1 cash');
        ok(await sale(pc1, cash1, { mode: 'CREDIT', customerId: bilal.id, items: [{ productId: tea, unitId: pcs.id, qty: 1 }], payments: [] }), 'd2 pc1 udhaar');
        ok(await sale(pc2, own2, { items: [{ productId: soap, qty: 6 }], payments: [{ method: 'CASH', amount: 73500 }] }), 'd2 pc2 cash');
        ok(await pc2.call('POST', '/api/khata/receive', { partyId: bilal.id, amount: 20000 }, own2), 'd2 pc2 receive');
        ok(await pc2.call('POST', '/api/purchases', { vendorId: vendor.id, items: [{ productId: soap, qty: 20, cost: 9500 }], paid: 190000, paymentMethod: 'CASH' }, own2), 'd2 purchase');
        ok(await h.post('/api/pos/sales', { clientId: crypto.randomUUID(), items: [{ productId: ja, qty: 2 }], payments: [{ method: 'CASH', amount: 28000 }] }), 'd2 web sale');
        line.state.down = false; line2.state.down = false;
        await quiet();
        await agree({
            [soap]: 236 - 4 - 6 + 20,
            [tea]: 50 - 1 - 0.083 - 1 - 0.083, // a piece is stored as 0.083 carton (3 decimals), so two pieces are 0.166
            [jm]: 89,
            [ja]: 97 - 2,
        }, { bilal: 66000 + 13000 - 20000, kashif: 80000, vendor: 275000 },
        236250 + 49000 + 73500 + 20000 - 190000 + 28000, 12); // 8 from day 1 + 2 on PC1, 1 on PC2, 1 on the web
    });
});
