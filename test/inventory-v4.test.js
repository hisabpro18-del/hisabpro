// Requirements v4 (inventory): flavours in variants, separate prices per variant, the manual low-stock alert, SKU /
// barcode edits in Stock & Price Management, cost prices only with "View cost price & profit", godowns with
// "Godown management", and a PC re-pulling a table whose new column the cloud had already filled in.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { setup } = require('./helpers');
const { freePort, waitFor, startPC, pcCall } = require('./pc');
const { prisma } = require('../src/db');
const reports = require('../src/services/reports');

test('inventory v4: flavours, variant prices, low-stock alerts, SKU edits, permissions', async t => {
    const h = await setup({ name: 'Flavour Shop' });
    const ok = (r, label) => { assert.equal(r.status, 200, `${label}: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };

    let mango, apple, orange;
    await t.test('flavours: add, no duplicates, rename, cannot delete while used', async () => {
        mango = ok(await h.post('/api/inventory/master/flavors', { name: 'Mango' }), 'mango');
        apple = ok(await h.post('/api/inventory/master/flavors', { name: 'Apple', sortOrder: 2 }), 'apple');
        orange = ok(await h.post('/api/inventory/master/flavors', { name: 'Orange' }), 'orange');
        assert.equal((await h.post('/api/inventory/master/flavors', { name: 'mango' })).status, 400);
        const list = ok(await h.get('/api/inventory/master/flavors'), 'list');
        assert.deepEqual(list.map(f => f.name), ['Mango', 'Orange', 'Apple']); // sort order, then name
        const mix = ok(await h.post('/api/inventory/master/flavors', { name: 'Mix Frut' }), 'mix');
        assert.equal(ok(await h.put('/api/inventory/master/flavors/' + mix.id, { name: 'MIX FRUIT' }), 'rename').name, 'MIX FRUIT');
        ok(await h.del('/api/inventory/master/flavors/' + mix.id), 'delete unused');
    });

    let juice, kids;
    await t.test('a variant product by flavour: each flavour its own SKU, prices and stock; one change leaves the others', async () => {
        const id = ok(await h.post('/api/inventory/products', {
            name: 'Juice', type: 'VARIANT', retailPrice: 13000, cost: 8500,
            variants: [
                { flavorId: mango.id, sku: 'JU-M', cost: 8000, retailPrice: 12000, wholesalePrice: 10000, openingStock: 5 },
                { flavorId: apple.id, sku: 'JU-A', cost: 9000, retailPrice: 14000, wholesalePrice: 11500, openingStock: 3 },
                { flavorId: orange.id, sku: 'JU-O', cost: 8500, retailPrice: 13000, wholesalePrice: 11000 },
            ],
        }), 'juice').id;
        juice = ok(await h.get('/api/inventory/products/' + id), 'get');
        const v = name => juice.variants.find(x => x.variantLabel === name);
        assert.deepEqual(['Mango', 'Apple', 'Orange'].map(n => [v(n).name, v(n).flavorId, v(n).flavor]), [['Juice (Mango)', mango.id, 'Mango'], ['Juice (Apple)', apple.id, 'Apple'], ['Juice (Orange)', orange.id, 'Orange']]);
        assert.deepEqual([v('Mango').cost, v('Mango').retailPrice, v('Mango').wholesalePrice, v('Mango').stock], [8000, 12000, 10000, 5]);
        assert.deepEqual([v('Apple').cost, v('Apple').retailPrice, v('Apple').wholesalePrice, v('Apple').stock], [9000, 14000, 11500, 3]);
        // only Mango's retail price changes
        ok(await h.put('/api/inventory/products/' + id, { ...juice, variants: [{ id: v('Mango').id, flavorId: mango.id, sku: 'JU-M', retailPrice: 12500 }, { id: v('Apple').id, flavorId: apple.id, sku: 'JU-A' }, { id: v('Orange').id, flavorId: orange.id, sku: 'JU-O' }] }), 'edit mango');
        juice = ok(await h.get('/api/inventory/products/' + id), 'again');
        assert.deepEqual([v('Mango').retailPrice, v('Mango').cost, v('Apple').retailPrice, v('Apple').cost, v('Orange').retailPrice], [12500, 8000, 14000, 9000, 13000]);
        // the same flavour twice, or one SKU for two variants: refused
        assert.equal((await h.post('/api/inventory/products', { name: 'Shake', type: 'VARIANT', variants: [{ flavorId: mango.id }, { flavorId: mango.id }] })).status, 400);
        assert.equal((await h.post('/api/inventory/products', { name: 'Shake', type: 'VARIANT', variants: [{ flavorId: mango.id, sku: 'S1' }, { flavorId: apple.id, sku: 's1' }] })).status, 400);
        // colour × size × flavour all together
        const red = ok(await h.post('/api/inventory/master/colors', { name: 'Test Crimson' }), 'red'), big = ok(await h.post('/api/inventory/master/sizes', { name: 'Test XL' }), 'L');
        kids = ok(await h.get('/api/inventory/products/' + ok(await h.post('/api/inventory/products', { name: 'Kids Cup', type: 'VARIANT', retailPrice: 5000, variants: [{ colorId: red.id, sizeId: big.id, flavorId: mango.id }] }), 'cup').id), 'cup get');
        assert.equal(kids.variants[0].variantLabel, 'Test Crimson / Test XL / Mango');
        assert.equal(kids.variants[0].name, 'Kids Cup (Test Crimson / Test XL / Mango)');
        // the flavour is in use: it cannot be deleted
        assert.equal((await h.del('/api/inventory/master/flavors/' + mango.id)).status, 400);
        // the POS / purchase catalog sells each flavour as its own row; stock value uses each one's own cost
        const cat = ok(await h.get('/api/inventory/catalog'), 'catalog');
        assert.ok(cat.some(p => p.name === 'Juice (Mango)' && p.variantLabel === 'Mango' && p.flavor === 'Mango'));
        const val = await reports.stockValuation(h.tenantId);
        assert.equal(val.products.find(p => p.name === 'Juice (Mango)').value, 5 * 8000);
        assert.equal(val.products.find(p => p.name === 'Juice (Apple)').value, 3 * 9000);
    });

    await t.test('low-stock alert: no automatic quantity; set, out of stock, switched off, cleared', async () => {
        const mk = async (name, stock, extra = {}) => ok(await h.post('/api/inventory/products', { name, retailPrice: 1000, cost: 500, openingStock: stock, ...extra }), name).id;
        const kheer = await mk('Kheer', 25), firni = await mk('Firni Khas', 5), falooda = await mk('Falooda', 0), rasmalai = await mk('Ras Malai', 15);
        const old = await mk('Old App Item', 2, { reorderLevel: 5 }); // an older app's "Low stock level"
        const fresh = ok(await h.get('/api/inventory/products/' + kheer), 'kheer');
        assert.equal(fresh.stockAlert, null, 'a new product has no alert');
        assert.equal(ok(await h.get('/api/inventory/products/' + old), 'old').stockAlert, 5);
        let low = await reports.lowStock(h.tenantId);
        assert.deepEqual(low.map(x => x.name), ['Old App Item']);
        ok(await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: kheer, stockAlert: 10 }, { productId: firni, stockAlert: 10 }, { productId: falooda, stockAlert: 20 }] }), 'set');
        low = await reports.lowStock(h.tenantId);
        assert.deepEqual(low.map(x => [x.name, x.status]), [['Falooda', 'Out of stock'], ['Old App Item', 'Low stock'], ['Firni Khas', 'Low stock']]);
        // the Stock & Price data the Low Stock Alert screen reads
        const sp = ok(await h.get('/api/inventory/stock-price'), 'sp').products;
        const row = n => sp.find(p => p.name === n);
        assert.deepEqual([row('Kheer').stockAlert, row('Ras Malai').stockAlert, row('Falooda').stockAlertOn], [10, null, true]);
        // off keeps the quantity; cleared = not set
        ok(await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: falooda, stockAlertOn: false }, { productId: old, stockAlert: null }] }), 'off / clear');
        low = await reports.lowStock(h.tenantId);
        assert.deepEqual(low.map(x => x.name), ['Firni Khas']);
        const f2 = ok(await h.get('/api/inventory/products/' + falooda), 'falooda');
        assert.deepEqual([f2.stockAlert, f2.stockAlertOn, f2.reorderLevel], [20, false, 0]); // reorderLevel (older PCs) = the alert in force
        assert.equal(ok(await h.get('/api/inventory/products/' + firni), 'firni').reorderLevel, 10);
        // a sale lowers the stock: the same quantity now makes Kheer low (24 → … the alert is checked against the stock now)
        assert.equal((await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: kheer, stockAlert: 'x' }] })).status, 400);
        assert.equal((await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: rasmalai, stockAlert: 30 }] })).status, 200);
        assert.ok((await reports.lowStock(h.tenantId)).some(x => x.name === 'Ras Malai'));
        // editing the product without sending the alert leaves it as it is
        const r = ok(await h.get('/api/inventory/products/' + rasmalai), 'rm');
        delete r.stockAlert; delete r.stockAlertOn; delete r.reorderLevel;
        ok(await h.put('/api/inventory/products/' + rasmalai, { ...r, name: 'Ras Malai Special' }), 'rename');
        assert.equal(ok(await h.get('/api/inventory/products/' + rasmalai), 'rm2').stockAlert, 30);
        // a variant product's alert reaches its flavours when it is changed on the product, not otherwise
        ok(await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: juice.variants[0].id, stockAlert: 2 }] }), 'one flavour');
        const j = ok(await h.get('/api/inventory/products/' + juice.id), 'juice');
        ok(await h.put('/api/inventory/products/' + juice.id, { ...j, name: 'Juice' }), 'save juice unchanged');
        assert.equal(ok(await h.get('/api/inventory/products/' + juice.variants[0].id), 'v0').stockAlert, 2);
        ok(await h.put('/api/inventory/products/' + juice.id, { ...j, stockAlert: 4 }), 'juice alert 4');
        assert.deepEqual(ok(await h.get('/api/inventory/products/' + juice.id), 'j2').variants.map(v => v.stockAlert), [4, 4, 4]);
        // services have no stock, so no alert
        const svc = ok(await h.post('/api/inventory/products', { name: 'Delivery', type: 'SERVICE', retailPrice: 100 }), 'svc').id;
        assert.equal((await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: svc, stockAlert: 1 }] })).status, 400);
    });

    await t.test('Edit SKU / Barcode and Bulk SKU Edit: no duplicates, only codes change, every change in the audit log', async () => {
        const a = ok(await h.post('/api/inventory/products', { name: 'Biscuit A', sku: 'A1', barcode: '111', retailPrice: 3000, cost: 2000, openingStock: 7 }), 'a').id;
        const b = ok(await h.post('/api/inventory/products', { name: 'Biscuit B', sku: 'B1', retailPrice: 4000, cost: 2500, openingStock: 4 }), 'b').id;
        const codes = changes => h.post('/api/inventory/stock-price/codes', { changes });
        assert.equal((await codes([{ productId: a, sku: 'B1' }])).status, 400, 'another product has it');
        assert.equal((await codes([{ productId: a, sku: 'b1' }])).status, 400, 'case ignored');
        assert.equal((await codes([{ productId: a, sku: 'Z9' }, { productId: b, sku: 'z9' }])).status, 400, 'twice in the list');
        assert.equal((await codes([{ productId: a, barcode: '12 34' }])).status, 400, 'barcode without spaces');
        assert.equal((await codes([{ productId: b, barcode: '111' }])).status, 400, 'barcodes too');
        assert.equal((await codes([{ productId: juice.id, sku: 'X' }])).status, 400, 'a variant parent has no code of its own');
        // swapping two SKUs in one save is fine
        const r = ok(await codes([{ productId: a, sku: 'B1' }, { productId: b, sku: 'A1', barcode: '222' }]), 'swap');
        assert.equal(r.updated, 2);
        const pa = ok(await h.get('/api/inventory/products/' + a), 'a'), pb = ok(await h.get('/api/inventory/products/' + b), 'b');
        assert.deepEqual([pa.sku, pa.barcode, pa.stock, pa.cost, pa.retailPrice], ['B1', '111', 7, 2000, 3000]);
        assert.deepEqual([pb.sku, pb.barcode, pb.stock, pb.cost, pb.retailPrice], ['A1', '222', 4, 2500, 4000]);
        assert.equal(ok(await codes([{ productId: a, sku: 'B1' }]), 'same').updated, 0, 'nothing changed');
        const log = await prisma.auditLog.findFirst({ where: { tenantId: h.tenantId, action: 'product.sku' }, orderBy: { createdAt: 'desc' } });
        const d = JSON.parse(log.details);
        assert.deepEqual(d.changes.map(c => [c.name, c.oldSku, c.newSku, c.oldBarcode, c.newBarcode]), [['Biscuit A', 'A1', 'B1', '111', '111'], ['Biscuit B', 'B1', 'A1', '', '222']]);
        // only owners and users with "Stock edit & adjustment"
        const cashier = await h.user('CASHIER', ['sales.create']);
        assert.equal((await h.post('/api/inventory/stock-price/codes', { changes: [{ productId: a, sku: 'C1' }] }, cashier)).status, 403);
        assert.equal((await h.post('/api/inventory/stock-price/alerts', { changes: [{ productId: a, stockAlert: 1 }] }, cashier)).status, 403);
        const editor = await h.user('MANAGER', ['inventory.edit']);
        assert.equal(ok(await h.post('/api/inventory/stock-price/codes', { changes: [{ productId: a, sku: 'C1' }] }, editor), 'editor').updated, 1);
    });

    await t.test('cost prices only with "View cost price & profit"', async () => {
        const editor = await h.user('MANAGER', ['inventory.edit', 'inventory.add']);
        const p = ok(await h.post('/api/inventory/products', { name: 'Secret Cost', retailPrice: 5000, cost: 3100, openingStock: 2 }), 'p').id;
        const seen = ok(await h.get('/api/inventory/products/' + p, editor), 'get');
        assert.equal(seen.cost, undefined);
        assert.ok(ok(await h.get('/api/inventory/products', editor), 'list').every(x => x.cost === undefined));
        assert.ok(ok(await h.get('/api/inventory/catalog', editor), 'catalog').every(x => x.cost === undefined));
        assert.ok(ok(await h.get(`/api/inventory/products/${p}/movements`, editor), 'moves').every(x => x.unitCost === undefined));
        const sp = ok(await h.get('/api/inventory/stock-price', editor), 'sp');
        assert.equal(sp.canSeeCost, false);
        assert.ok(sp.products.every(x => x.cost === undefined));
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, cost: 1 }] }, editor)).status, 403);
        assert.ok(ok(await h.get('/api/inventory/stock-price/history', editor), 'hist').every(x => x.field !== 'COST'));
        // an edit by this user keeps the cost (the form has no cost box for them)
        ok(await h.put('/api/inventory/products/' + p, { ...seen, cost: 1, name: 'Secret Cost 2' }, editor), 'edit');
        assert.equal(ok(await h.get('/api/inventory/products/' + p), 'owner sees').cost, 3100);
        const viewer = await h.user('MANAGER', ['inventory.edit', 'cost.view']);
        assert.equal(ok(await h.get('/api/inventory/products/' + p, viewer), 'viewer').cost, 3100);
        assert.equal(ok(await h.get('/api/inventory/stock-price', viewer), 'sp2').canSeeCost, true);
    });

    await t.test('godowns need "Godown management"', async () => {
        const stockOnly = await h.user('MANAGER', ['inventory.edit', 'inventory.add', 'reports.view']);
        assert.equal((await h.get('/api/stock/locations', stockOnly)).status, 403);
        assert.equal((await h.post('/api/stock/locations', { kind: 'GODOWN', name: 'G1' }, stockOnly)).status, 403);
        const keeper = await h.user('MANAGER', ['godowns.manage']);
        const g = ok(await h.post('/api/stock/locations', { kind: 'GODOWN', name: 'Main Godown' }, keeper), 'godown');
        const at = ok(await h.get('/api/stock/at?at=ALL', keeper), 'at');
        assert.ok(at.products.every(x => x.cost === undefined), 'no cost without cost.view');
        assert.ok(at.products.find(x => x.name === 'Firni Khas').reorderLevel === 10, 'the alert in force');
        // a godown keeper adds stock of a product, but makes a new product only with "Add products"
        assert.equal((await h.post('/api/stock/quick-add', { locationId: g.id, product: { name: 'Brand New Thing' }, qty: 3 }, keeper)).status, 403);
        ok(await h.post('/api/stock/quick-add', { locationId: g.id, productId: at.products.find(x => x.name === 'Firni Khas').id, qty: 3 }, keeper), 'existing');
    });
});

// A PC on the old app (before this update): it dropped the cloud's values of columns it did not know (a product's alert)
// and skipped the rows of tables it did not know (flavours) while its cursor moved on. After the update it fetches both
// again — page by page, going on from the page that failed, without holding up the normal pull — and while it does, a
// product it sends up does not carry the still-empty new columns, so the cloud keeps its alert.
const http = require('http');
const { spawn } = require('child_process');
function startPCWith(port, dbFile, cloudBase, env) {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, MODE: 'desktop', PORT: String(port), DATABASE_URL: `file:${dbFile}?connection_limit=1`, JWT_SECRET: 'desktop-test-secret-'.padEnd(48, 'x'), HP_SERVER_URL: cloudBase, HP_SYNC_INTERVAL_MS: '500', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    child.log = () => out;
    return child;
}
// a proxy between the PC and the cloud: logs the sync calls and fails one chosen request once
function proxy(target) {
    const log = [];
    let failOnce = null;
    const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', async () => {
            const u = new URL(req.url, 'http://x');
            const entry = { path: u.pathname, tbl: u.searchParams.get('tbl'), after: u.searchParams.get('after') };
            log.push(entry);
            if (failOnce && failOnce(entry)) { failOnce = null; entry.failed = true; res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"proxy says no"}'); return; }
            try {
                const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'content-length', 'connection'].includes(k)));
                const r = await fetch(target + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined });
                const body = Buffer.from(await r.arrayBuffer());
                res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json' });
                res.end(body);
            } catch (e) { res.writeHead(502); res.end(JSON.stringify({ error: e.message })); }
        });
    });
    return { srv, log, failNext: fn => { failOnce = fn; } };
}

test('desktop PC after the update: new tables and new columns fetched again, resumable, the cloud keeps its values', { timeout: 200000 }, async t => {
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch { t.skip('node:sqlite is not available'); return; }
    const h = await setup({ name: 'Repull Shop' });
    // more than one page of products (a page is 100)
    const imp = await h.post('/api/inventory/products/import', { rows: Array.from({ length: 130 }, (_, i) => ({ line: i + 1, name: `Bulk Item ${String(i).padStart(3, '0')}`, price: 1000 })) });
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    const kulfi = (await h.post('/api/inventory/products', { name: 'Kulfi', retailPrice: 5000, openingStock: 3, stockAlert: 7 })).data.id;
    const kheer = (await h.post('/api/inventory/products', { name: 'Kheer', retailPrice: 4000, stockAlert: 9, stockAlertOn: false })).data.id; // not touched on the PC
    const mango = (await h.post('/api/inventory/master/flavors', { name: 'Mango' })).data.id;
    const px = proxy(h.base);
    await new Promise(r => px.srv.listen(0, r));
    const via = `http://127.0.0.1:${px.srv.address().port}`;
    t.after(() => px.srv.close());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-repull-'));
    const db = path.join(dir, 'pc.db');
    const port = await freePort();
    let pc = startPCWith(port, db, via, {});
    t.after(() => { try { pc.kill(); } catch { } });
    const call = (m, p, b, tk) => pcCall(port, m, p, b, tk);
    await waitFor(async () => (await call('GET', '/api/desktop/status').catch(() => null))?.data?.isDesktop);
    const act = await call('POST', '/api/desktop/activate', { serverUrl: via, email: h.email, password: 'Owner@12345', name: 'Counter' });
    assert.equal(act.status, 200, JSON.stringify(act.data) + pc.log());
    let tk = (await call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
    await waitFor(async () => (await call('GET', '/api/inventory/products/' + kulfi, null, tk)).data?.stockAlert === 7, 30000);
    await waitFor(async () => ((await call('GET', '/api/inventory/master/flavors', null, tk)).data || []).some(f => f.id === mango), 30000);

    // the "old app": stop; the alert column and the flavours table were never there (their values lost); a local edit
    // of Kulfi (newer than the cloud's) is waiting in the outbox
    pc.kill();
    await waitFor(async () => !(await call('GET', '/api/desktop/status').catch(() => null)), 10000).catch(() => {});
    await new Promise(r => setTimeout(r, 500));
    const s = new DatabaseSync(db);
    s.exec('ALTER TABLE "Product" DROP COLUMN "stockAlert"');
    s.exec('DROP TABLE "Flavor"');
    s.exec(`UPDATE "_device" SET "v" = 'old' WHERE "k" = 'schemaVersion'`);
    s.prepare(`UPDATE "Product" SET "name" = 'Kulfi PC', "updatedAt" = ? WHERE "id" = ?`).run(Date.now() + 5000, kulfi);
    s.prepare(`INSERT INTO "_outbox" ("tbl", "rowId") VALUES ('Product', ?)`).run(kulfi);
    s.close();

    // the "update": one page per round, and the second products page fails once
    px.log.length = 0;
    px.failNext(e => e.path === '/api/sync/snapshot' && e.tbl === 'Product' && !!e.after);
    pc = startPCWith(port, db, via, { HP_REPULL_PAGES: '1' });
    await waitFor(async () => (await call('GET', '/api/desktop/status').catch(() => null))?.data?.isDesktop);
    tk = (await call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
    const readKV = k => { const s2 = new DatabaseSync(db, { readOnly: true }); try { const r = s2.prepare('SELECT "v" FROM "_device" WHERE "k" = ?').get(k); return r ? r.v : null; } finally { s2.close(); } };
    await waitFor(async () => readKV('repull') === '{}', 60000).catch(() => { throw new Error('the fetch after the update did not finish\n' + JSON.stringify(px.log.filter(e => e.path !== '/api/sync/pull')) + '\n' + pc.log().slice(-3000)); });

    await t.test('the local edit went up without the empty alert: the cloud keeps 7', async () => {
        const c = (await h.get('/api/inventory/products/' + kulfi)).data;
        assert.deepEqual([c.name, c.stockAlert], ['Kulfi PC', 7]);
    });
    await t.test('the PC has the alert again, and the flavours made before the update', async () => {
        const p = (await call('GET', '/api/inventory/products/' + kulfi, null, tk)).data;
        assert.deepEqual([p.name, p.stockAlert], ['Kulfi PC', 7]);
        assert.ok(((await call('GET', '/api/inventory/master/flavors', null, tk)).data || []).some(f => f.id === mango && f.name === 'Mango'));
        const k = (await call('GET', '/api/inventory/products/' + kheer, null, tk)).data;
        assert.deepEqual([k.stockAlert, k.stockAlertOn], [9, false]); // only the fill brings these (the cursor is past Kheer)
        assert.equal((await call('GET', '/api/inventory/products', null, tk)).data.length, 132);
    });
    await t.test('the failed page was fetched again (not the table from the start) and the normal pull went on meanwhile', async () => {
        const snaps = px.log.filter(e => e.path === '/api/sync/snapshot' && e.tbl === 'Product');
        const failed = snaps.findIndex(e => e.failed);
        assert.ok(failed > 0, JSON.stringify(snaps));
        assert.deepEqual(snaps.map(e => e.after === '' ? 'first' : e.after === snaps[failed].after ? 'second' : 'other'), ['first', 'second', 'second']);
        const at = px.log.indexOf(snaps[failed]), retry = px.log.indexOf(snaps[failed + 1]);
        assert.ok(px.log.slice(at + 1, retry).some(e => e.path === '/api/sync/pull'), 'a normal pull between the failed page and its retry');
        assert.ok(px.log.some(e => e.path === '/api/sync/snapshot' && e.tbl === 'Flavor'), 'the new table was fetched');
    });
});
