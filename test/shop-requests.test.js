// The shop's requests of 2026-11-27: per-line wholesale on the POS, Stock & Price Management (bulk prices and stock with
// history), Product Cost Price List data, payment receipts with the remaining balance, invoice search by mobile number,
// the dashboard's admin password, the shop's WhatsApp number and the bill's customer phone.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers');

test('shop requests: wholesale per line, stock & price, payments, search, dashboard unlock', async t => {
    const h = await setup();
    const units = (await h.get('/api/inventory/master/units')).data;
    const ctn = units.find(u => u.shortCode === 'Ctn'), pcs = units.find(u => u.shortCode === 'Pcs');
    const surf = (await h.post('/api/inventory/products', { name: 'Excel Surf 200g', retailPrice: 120000, wholesalePrice: 108000, cost: 100000, baseUnitId: ctn.id, altUnits: [{ unitId: pcs.id, factor: 36 }], openingStock: 10 })).data.id;
    const soap = (await h.post('/api/inventory/products', { name: 'Soap', retailPrice: 12000, wholesalePrice: 10000, cost: 8000, openingStock: 50 })).data.id;
    const salt = (await h.post('/api/inventory/products', { name: 'Salt', retailPrice: 5000, cost: 4000, openingStock: 20 })).data.id; // no wholesale price
    const customer = (await h.post('/api/parties', { type: 'CUSTOMER', name: 'Bilal Store', phone: '0300-7654321', address: 'High Street', city: 'Sahiwal' })).data;
    const vendor = (await h.post('/api/parties', { type: 'VENDOR', name: 'Lever Distributor', phone: '03011112222' })).data;

    await t.test('POS: each line has its own price — wholesale on one line, retail on another, in one bill', async () => {
        const r = await h.post('/api/pos/sales', { priceMode: 'RETAIL', items: [{ productId: soap, qty: 2, priceMode: 'WHOLESALE' }, { productId: soap, qty: 1 }, { productId: surf, unitId: pcs.id, qty: 36, priceMode: 'WHOLESALE' }, { productId: salt, qty: 1, priceMode: 'WHOLESALE' }], payments: [{ method: 'CASH', amount: 1000000 }] });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        const [w, rt, ctnLine, s] = r.data.items;
        assert.equal(w.price, 10000); // wholesale
        assert.equal(rt.price, 12000); // the bill's mode (retail)
        assert.equal(ctnLine.total, 108000); // 36 pieces at the wholesale carton price ÷ 36
        assert.equal(s.price, 5000); // no wholesale price saved: retail
        assert.equal(r.data.total, 20000 + 12000 + 108000 + 5000);
    });

    await t.test('POS: a bill in wholesale mode prices lines that say nothing at wholesale', async () => {
        const r = await h.post('/api/pos/sales', { priceMode: 'WHOLESALE', items: [{ productId: soap, qty: 1 }, { productId: soap, qty: 1, priceMode: 'RETAIL' }], payments: [{ method: 'CASH', amount: 22000 }] });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.deepEqual(r.data.items.map(i => i.price), [10000, 12000]);
    });

    await t.test('Stock & Price: list with stock, three prices and suppliers', async () => {
        const r = await h.get('/api/inventory/stock-price');
        assert.equal(r.status, 200, JSON.stringify(r.data));
        const p = r.data.products.find(x => x.id === salt);
        assert.equal(p.stock, 19);
        assert.equal(p.wholesalePrice, null);
        assert.equal(p.cost, 4000);
        assert.ok(r.data.vendors.some(v => v.id === vendor.id));
        assert.equal(r.data.canEdit, true);
    });

    await t.test('Stock & Price: bulk save changes only the fields sent and keeps a history', async () => {
        const r = await h.post('/api/inventory/stock-price/save', { reason: 'PURCHASE', note: 'rate list', changes: [
            { productId: soap, retailPrice: 13000, wholesalePrice: 11000 },
            { productId: salt, wholesalePrice: 4500, stock: { op: 'ADD', qty: 5 } },
            { productId: surf, cost: 102000, stock: { op: 'SET', qty: 12 } },
        ] });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.equal(r.data.updated, 3);
        const list = (await h.get('/api/inventory/stock-price')).data.products;
        const s = list.find(x => x.id === soap), sa = list.find(x => x.id === salt), su = list.find(x => x.id === surf);
        assert.deepEqual([s.retailPrice, s.wholesalePrice, s.cost], [13000, 11000, 8000]); // cost untouched
        assert.deepEqual([sa.wholesalePrice, sa.stock, sa.retailPrice], [4500, 24, 5000]);
        assert.deepEqual([su.cost, su.stock], [102000, 12]);
        // the POS sells at the new price at once
        const sale = await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 13000 }] });
        assert.equal(sale.data.items[0].price, 13000);
        const hist = (await h.get('/api/inventory/stock-price/history')).data;
        const stockRow = hist.find(x => x.productId === salt && x.field === 'STOCK');
        assert.deepEqual([stockRow.oldQty, stockRow.newQty, stockRow.reason, stockRow.note], [19, 24, 'PURCHASE', 'rate list']);
        const soapRetail = hist.find(x => x.productId === soap && x.field === 'RETAIL');
        assert.deepEqual([soapRetail.oldPrice, soapRetail.newPrice], [12000, 13000]);
        assert.equal(hist.filter(x => x.productId === soap && x.field === 'COST').length, 0);
        assert.ok(stockRow.userName);
        // only that product's rows
        const one = (await h.get('/api/inventory/stock-price/history?productId=' + surf)).data;
        assert.ok(one.length >= 2 && one.every(x => x.productId === surf));
    });

    await t.test('Stock & Price: wholesale can be removed; decrease below zero is allowed; nothing changed is not logged', async () => {
        const before = (await h.get('/api/inventory/stock-price/history')).data.length;
        const r = await h.post('/api/inventory/stock-price/save', { reason: 'DAMAGED', changes: [{ productId: salt, wholesalePrice: null, stock: { op: 'REMOVE', qty: 30 } }, { productId: soap, retailPrice: 13000 }] });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.equal(r.data.updated, 1);
        const sa = (await h.get('/api/inventory/stock-price')).data.products.find(x => x.id === salt);
        assert.deepEqual([sa.wholesalePrice, sa.stock], [null, -6]);
        assert.equal((await h.get('/api/inventory/stock-price/history')).data.length, before + 2);
    });

    await t.test('Stock & Price: bad input and permissions', async () => {
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [] })).status, 400);
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: soap, retailPrice: -5 }] })).status, 400);
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: soap, stock: { op: 'GROW', qty: 1 } }] })).status, 400);
        const svc = (await h.post('/api/inventory/products', { name: 'Delivery', type: 'SERVICE', retailPrice: 10000 })).data.id;
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: svc, stock: { op: 'ADD', qty: 1 } }] })).status, 400);
        const cashier = await h.user('CASHIER', ['sales.create']);
        assert.equal((await h.get('/api/inventory/stock-price', cashier)).status, 403); // cashiers never see cost prices
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: soap, retailPrice: 1 }] }, cashier)).status, 403);
        const viewer = await h.user('MANAGER', ['reports.view']);
        const v = await h.get('/api/inventory/stock-price', viewer);
        assert.equal(v.status, 200);
        assert.equal(v.data.canEdit, false);
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: soap, retailPrice: 1 }] }, viewer)).status, 403);
    });

    await t.test('Stock & Price: names and units typed in the table (Save All Changes)', async () => {
        const dzn = units.find(u => u.shortCode === 'Dzn');
        const p = (await h.post('/api/inventory/products', { name: 'Biscuit Pack', retailPrice: 60000, cost: 50000, baseUnitId: ctn.id, altUnits: [{ unitId: pcs.id, factor: 24, price: 3000 }, { unitId: dzn.id, factor: 2 }], openingStock: 5, sku: 'BIS-1', barcode: '8961000000011' })).data.id;
        const listed = (await h.get('/api/inventory/stock-price')).data;
        const row = listed.products.find(x => x.id === p);
        assert.equal(row.baseUnitId, ctn.id);
        assert.equal(row.altUnits.length, 2);
        assert.ok(listed.units.some(u => u.id === dzn.id && u.shortCode === 'Dzn'));
        // rename, and the first alternate unit from 24 Pcs to 12 Pcs (its own price kept; the Dozen row untouched)
        const r = await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, name: '  Biscuit Family Pack ', altUnits: [{ unitId: pcs.id, factor: 12, price: 3000 }, { unitId: dzn.id, factor: 2, price: null }] }] });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.equal(r.data.updated, 1);
        const after = (await h.get('/api/inventory/products/' + p)).data;
        assert.equal(after.name, 'Biscuit Family Pack');
        assert.deepEqual([after.sku, after.barcode, after.stock], ['BIS-1', '8961000000011', 5]); // codes and stock stay
        assert.deepEqual(after.altUnits.map(a => [a.unitId, a.factor, a.price]), [[pcs.id, 12, 3000], [dzn.id, 2, null]]);
        // the POS sells it under the new name, with the new conversion: 12 Pcs = 1 Ctn
        const sale = await h.post('/api/pos/sales', { items: [{ productId: p, unitId: pcs.id, qty: 12 }], payments: [{ method: 'CASH', amount: 36000 }] });
        assert.equal(sale.status, 200, JSON.stringify(sale.data));
        assert.equal(sale.data.items[0].name, 'Biscuit Family Pack');
        assert.equal((await h.get('/api/inventory/products/' + p)).data.stock, 4);
        // a new base unit: Dozen as the base and as an alternate at once is refused; base Pcs with no alternates is fine
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, baseUnitId: dzn.id }] })).status, 400);
        const b = await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, baseUnitId: pcs.id, altUnits: [] }] });
        assert.equal(b.status, 200, JSON.stringify(b.data));
        const now = (await h.get('/api/inventory/products/' + p)).data;
        assert.deepEqual([now.baseUnitId, now.altUnits.length], [pcs.id, 0]);
        // bad input: an empty name, a unit of no shop, a conversion of 0
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, name: '   ' }] })).status, 400);
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, baseUnitId: '00000000-0000-4000-8000-000000000000' }] })).status, 400);
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, altUnits: [{ unitId: dzn.id, factor: 0 }] }] })).status, 400);
        // the same name again changes nothing
        assert.equal((await h.post('/api/inventory/stock-price/save', { changes: [{ productId: p, name: 'Biscuit Family Pack' }] })).data.updated, 0);
    });

    await t.test('a product edited in its drawer and a stock adjustment are in the history too', async () => {
        const cur = (await h.get('/api/inventory/products/' + salt)).data;
        assert.equal((await h.put('/api/inventory/products/' + salt, { ...cur, retailPrice: 5500 })).status, 200);
        assert.equal((await h.post(`/api/inventory/products/${salt}/adjust`, { mode: 'SET', qty: 10, note: 'counted' })).status, 200);
        const hist = (await h.get('/api/inventory/stock-price/history?productId=' + salt)).data;
        assert.ok(hist.some(x => x.field === 'RETAIL' && x.oldPrice === 5000 && x.newPrice === 5500));
        assert.ok(hist.some(x => x.field === 'STOCK' && x.oldQty === -6 && x.newQty === 10 && x.note === 'counted'));
    });

    await t.test('supplier filter: the products bought from a vendor', async () => {
        const p = await h.post('/api/purchases', { vendorId: vendor.id, items: [{ productId: soap, qty: 10, cost: 8000 }], paid: 0 });
        assert.equal(p.status, 200, JSON.stringify(p.data));
        assert.deepEqual((await h.get('/api/inventory/stock-price/supplier/' + vendor.id)).data, [soap]);
    });

    await t.test('payments: the receipt gets the balance before and after (customer and vendor)', async () => {
        await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: customer.id, items: [{ productId: soap, qty: 10 }], payments: [] });
        const inn = await h.post('/api/finance/payments', { direction: 'IN', partyId: customer.id, amount: 50000, method: 'CASH' });
        assert.equal(inn.status, 200, JSON.stringify(inn.data));
        assert.deepEqual([inn.data.balanceBefore, inn.data.balance, inn.data.partyType, inn.data.partyPhone], [130000, 80000, 'CUSTOMER', '0300-7654321']);
        const out = await h.post('/api/finance/payments', { direction: 'OUT', partyId: vendor.id, amount: 30000, method: 'CASH' });
        assert.deepEqual([out.data.balanceBefore, out.data.balance], [80000, 50000]);
        const again = await h.get('/api/finance/payments/' + inn.data.id);
        assert.deepEqual([again.data.balanceBefore, again.data.balance, again.data.amount], [130000, 80000, 50000]);
        const other = await h.post('/api/finance/payments', { direction: 'IN', amount: 1000, method: 'CASH' });
        assert.equal(other.data.balance, null);
    });

    await t.test('sales search: by part of the customer mobile, with the phone in the list and on the bill', async () => {
        for (const q of ['7654321', '03007654321', '0300-765']) {
            const r = await h.get('/api/pos/sales?q=' + encodeURIComponent(q));
            assert.ok(r.data.sales.length >= 1 && r.data.sales.every(s => s.customerId === customer.id), q);
            assert.equal(r.data.sales[0].customerPhone, '0300-7654321');
        }
        const one = (await h.get('/api/pos/sales?q=Bilal')).data.sales[0];
        const full = await h.get('/api/pos/sales/' + one.id);
        assert.equal(full.data.customerPhone, '0300-7654321');
        assert.deepEqual([full.data.customerAddress, full.data.customerCity], ['High Street', 'Sahiwal']); // Bill to on the A4 Classic invoice
    });

    await t.test('review fixes: a resent batch is not applied twice; invoice numbers do not match phones; back-dated receipts agree', async () => {
        const batchId = require('crypto').randomUUID();
        const body = { batchId, reason: 'PURCHASE', changes: [{ productId: soap, stock: { op: 'ADD', qty: 5 } }] };
        const before = (await h.get('/api/inventory/stock-price')).data.products.find(x => x.id === soap).stock;
        assert.equal((await h.post('/api/inventory/stock-price/save', body)).data.updated, 1);
        assert.equal((await h.post('/api/inventory/stock-price/save', body)).data.updated, 0); // Apply pressed again
        assert.equal((await h.get('/api/inventory/stock-price')).data.products.find(x => x.id === soap).stock, before + 5);
        // "INV-0001" has digits but is not a phone number: only the invoice itself
        const other = (await h.post('/api/parties', { type: 'CUSTOMER', name: 'Zia', phone: '0333-4440001' })).data;
        await h.post('/api/pos/sales', { mode: 'CREDIT', customerId: other.id, items: [{ productId: soap, qty: 1 }], payments: [] });
        const byNumber = (await h.get('/api/pos/sales?q=INV-0001')).data.sales;
        assert.deepEqual(byNumber.map(x => x.number), ['INV-0001']);
        assert.ok((await h.get('/api/pos/sales?q=' + encodeURIComponent('+92 333 444'))).data.sales.every(x => x.customerId === other.id));
        assert.equal((await h.get('/api/pos/sales?q=920')).data.sales.length, 0);
        // a payment dated before a later sale: the receipt on save and the reprint show the same balances
        const back = await h.post('/api/finance/payments', { direction: 'IN', partyId: other.id, amount: 1000, method: 'CASH', date: new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10) });
        assert.equal(back.status, 200, JSON.stringify(back.data));
        const again = (await h.get('/api/finance/payments/' + back.data.id)).data;
        assert.deepEqual([back.data.balanceBefore, back.data.balance], [again.balanceBefore, again.balance]);
        assert.deepEqual([again.balanceBefore, again.balance], [0, -1000]);
    });

    await t.test('sales return: returns staff find any sale by name, mobile or invoice; thermal print settings', async () => {
        const returns = await h.user('MANAGER', ['sales.delete']);
        const byName = await h.get('/api/pos/sales?q=Bilal&limit=30', returns);
        assert.equal(byName.status, 200);
        assert.ok(byName.data.sales.length >= 1 && byName.data.sales.every(x => x.customerName === 'Bilal Store')); // the owner's sales too
        assert.ok((await h.get('/api/pos/sales?q=7654321', returns)).data.sales.length >= 1);
        const cashier = await h.user('CASHIER', ['sales.create']);
        assert.equal((await h.get('/api/pos/sales?q=Bilal', cashier)).data.sales.length, 0); // a cashier: own sales only
        const rc = (await h.get('/api/settings')).data.receipt;
        assert.deepEqual([rc.boldText, rc.textSize], [false, 12]); // thin text, product names bold
        const saved = (await h.put('/api/settings/receipt', { boldText: true, textSize: 14 })).data;
        assert.deepEqual([saved.boldText, saved.textSize], [true, 14]);
        assert.equal((await h.put('/api/settings/receipt', { textSize: 20 })).status, 400);
        assert.equal(rc.darkText, false); // "Thin but darker" print is chosen per shop
        assert.deepEqual(Object.values((({ boldText, darkText }) => ({ boldText, darkText }))((await h.put('/api/settings/receipt', { boldText: false, darkText: true })).data)), [false, true]);
        assert.equal(rc.logoSize, 'M');
        assert.equal((await h.put('/api/settings/receipt', { logoSize: 'L' })).data.logoSize, 'L');
        assert.equal((await h.put('/api/settings/receipt', { logoSize: 'XL' })).status, 400);
        assert.equal(rc.showShopName, true);
        assert.equal((await h.put('/api/settings/receipt', { showShopName: false })).data.showShopName, false);
        assert.equal(rc.itemLayout, 'CLASSIC'); // the approved look stays the default; Columns is chosen per shop
        assert.equal((await h.put('/api/settings/receipt', { itemLayout: 'columns' })).data.itemLayout, 'COLUMNS');
        assert.equal((await h.put('/api/settings/receipt', { itemLayout: 'WIDE' })).status, 400);
        assert.equal(rc.a4Layout, 'MODERN'); // A4 invoice layout: Modern stays the default
        assert.equal((await h.put('/api/settings/receipt', { a4Layout: 'classic' })).data.a4Layout, 'CLASSIC');
        assert.equal((await h.put('/api/settings/receipt', { a4Layout: 'FANCY' })).status, 400);
    });

    await t.test('dashboard Show Details: an owner password opens it; a wrong one is a 400 (not a sign-out)', async () => {
        const manager = await h.user('MANAGER', ['reports.view']);
        assert.equal((await h.post('/api/auth/unlock', { password: 'User@12345' }, manager)).status, 400); // the manager's own password is not the admin's
        assert.equal((await h.post('/api/auth/unlock', { password: 'Owner@12345' }, manager)).status, 200);
        assert.equal((await h.post('/api/auth/unlock', {})).status, 400);
        for (let i = 0; i < 5; i++) await h.post('/api/auth/unlock', { password: 'nope' }, manager);
        const locked = await h.post('/api/auth/unlock', { password: 'Owner@12345' }, manager);
        assert.equal(locked.status, 400);
        assert.match(locked.data.error || JSON.stringify(locked.data), /Too many/);
    });

    await t.test('settings: the shop WhatsApp number is saved and checked; receipt toggles exist', async () => {
        assert.equal((await h.put('/api/settings/company', { whatsapp: '0300-1234567' })).status, 200);
        assert.equal((await h.put('/api/settings/company', { whatsapp: '12' })).status, 400);
        assert.equal((await h.put('/api/settings/company', { whatsapp: '042-3576123' })).status, 400); // a landline has no WhatsApp
        assert.equal((await h.put('/api/settings/company', { whatsapp: '+971 50 123 4567' })).status, 200);
        assert.equal((await h.put('/api/settings/company', { whatsapp: '0300-1234567' })).status, 200);
        const s = (await h.get('/api/settings')).data;
        assert.equal(s.company.whatsapp, '0300-1234567');
        assert.equal(s.receipt.showBarcode, false);
        assert.equal(s.receipt.showWhatsappQr, true);
        assert.equal((await h.put('/api/settings/receipt', { showBarcode: true })).data.showBarcode, true);
        assert.match(s.messaging ? '' : (await h.get('/api/khata/messaging')).data.billEn, /\{items\}/);
    });
});
