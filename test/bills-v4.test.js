// Bills (public/js/core/print.js) without a browser: the receipt markup for Tax ID off, Round Off, a bill preview, an
// edited bill and a cancelled bill, on thermal and A4 (Modern and Classic); and the WhatsApp item text. The approved look
// of an ordinary bill must not change (Tax ID on, nothing rounded): checked against the fixed strings it prints.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', 'public', 'js');
function load() {
    const ctx = { console, Intl, Date, Math, Number, String, Array, Object, JSON, RegExp, Error, Promise, Set, Map };
    ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
    ctx.localStorage = { getItem: () => null, setItem() { }, removeItem() { } };
    ctx.navigator = { language: 'en-US', userAgent: 'node' };
    ctx.document = { createElement: () => ({ getContext: () => ({ measureText: s => ({ width: String(s).length * 7 }) }) }) };
    vm.createContext(ctx);
    for (const f of ['shared/calc.js', 'core/html.js', 'core/fmt.js', 'core/whatsapp.js', 'core/print.js']) {
        if (f === 'core/print.js') {
            ctx.HP.ui = { afterPrintRender: null, print() { } };
            ctx.HP.t = s => s; ctx.HP.icon = () => '';
            ctx.HP.session = { name: 'Owner', tenant: { name: 'Ali Traders' }, settings: {} };
        }
        vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
    }
    return ctx;
}
const ctx = load();
const HP = ctx.HP;
const setShop = (rc = {}) => {
    HP.session.settings = {
        company: { name: 'ALI TRADERS', address: 'OLD SABZ MANDI SWL', phone: '03150079700', taxId: '1234567-8', logo: '', whatsapp: '' },
        receipt: { paper: 'THERMAL', width: '80', itemLayout: 'CLASSIC', a4Layout: 'MODERN', showTaxId: true, showCustomer: true, showSavings: true, amountInWords: true, showBarcode: true, showQr: false, showWhatsappQr: false, ...rc },
        numbering: { footer: 'Thank you!', terms: '' },
    };
};
const sale = (extra = {}) => {
    const items = [{ name: 'ISLAM SOAP 8KG', qty: 3, unitName: '', price: 14000, mrp: 14000, total: 42000 }, { name: 'SUNLIGHT SURF', qty: 2, unitName: 'Pcs', price: 9999, mrp: 9999, total: 19998 }];
    const sub = 61998, ro = extra.roundOff || 0;
    return { id: 's1', number: 'INV-0042', date: '2026-12-14T10:00:00Z', items, subtotal: sub, discount: 0, tax: 0, roundOff: ro, total: sub + ro, paid: sub + ro, due: 0, change: 0, payments: [{ method: 'CASH', amount: sub + ro }], cashierName: 'Owner', customerName: 'Bilal Store', ...extra };
};
const text = h => String(h).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('an ordinary bill keeps its look: TAX INVOICE with the NTN, bill number, barcode', () => {
    setShop();
    const h = String(HP.receipt.receipt(sale()));
    assert.match(text(h), /NTN: 1234567-8 TAX INVOICE/);
    assert.match(h, /data-barcode="INV-0042"/);
    assert.doesNotMatch(text(h), /Round Off|BILL PREVIEW|CANCELLED|Revised/);
    for (const layout of ['MODERN', 'CLASSIC']) {
        setShop({ paper: 'A4', a4Layout: layout });
        const a = text(HP.receipt.receipt(sale()));
        assert.match(a, /NTN: 1234567-8/, layout);
        assert.doesNotMatch(a, /Round Off|Not saved|CANCELLED/, layout);
    }
});

test('Show Tax ID off: no NTN on any slip, and the thermal / Modern title says INVOICE', () => {
    for (const rc of [{}, { width: '58' }, { itemLayout: 'COLUMNS' }, { paper: 'A4' }, { paper: 'A4', a4Layout: 'CLASSIC' }]) {
        setShop({ ...rc, showTaxId: false });
        const t = text(HP.receipt.receipt(sale()));
        assert.doesNotMatch(t, /NTN|1234567-8|TAX INVOICE/, JSON.stringify(rc));
        assert.match(t, /INVOICE|Invoice/, JSON.stringify(rc));
    }
    // the stored number stays in the company settings
    assert.equal(HP.session.settings.company.taxId, '1234567-8');
});

test('Round Off prints just above the amount to pay, on every layout, and in the WhatsApp text', () => {
    for (const rc of [{}, { itemLayout: 'COLUMNS' }, { paper: 'A4' }, { paper: 'A4', a4Layout: 'CLASSIC' }]) {
        setShop(rc);
        const t = text(HP.receipt.receipt(sale({ roundOff: -98 })));
        assert.match(t, /Round Off -0\.98/, JSON.stringify(rc));
        assert.match(t, /619\.00/, JSON.stringify(rc));
    }
    setShop();
    const t = text(HP.receipt.receipt(sale({ roundOff: -98 })));
    assert.ok(t.indexOf('Round Off') < t.indexOf('Net Payable'));
    assert.match(HP.receipt.itemsText(sale({ roundOff: -98 }), 'en'), /Round Off: .*-Rs 0\.98/);
    assert.doesNotMatch(HP.receipt.itemsText(sale(), 'en'), /Round Off/);
});

test('a bill preview is marked, has no number, barcode or QR', () => {
    setShop({ showQr: true, showWhatsappQr: true });
    HP.session.settings.company.whatsapp = '0300-1234567';
    const h = String(HP.receipt.receipt(sale(), { draft: true }));
    assert.match(text(h), /BILL PREVIEW \(Not saved\)/);
    assert.match(text(h), /Bill No —/);
    assert.doesNotMatch(h, /data-barcode|data-qr|INV-0042/);
    for (const layout of ['MODERN', 'CLASSIC']) {
        setShop({ paper: 'A4', a4Layout: layout, showQr: true });
        const a = String(HP.receipt.receipt(sale(), { draft: true }));
        assert.match(text(a), /Not saved/, layout);
        assert.match(text(a), /Bill Preview|BILL PREVIEW/, layout);
        assert.doesNotMatch(a, /data-barcode|data-qr|INV-0042/, layout);
    }
});

test('an edited bill says Revised (edit N); a cancelled bill says CANCELLED with the reason', () => {
    for (const rc of [{}, { paper: 'A4' }, { paper: 'A4', a4Layout: 'CLASSIC' }]) {
        setShop(rc);
        assert.match(text(HP.receipt.receipt(sale({ revision: 2 }))), /Revised \(edit 2\)/, JSON.stringify(rc));
        const c = text(HP.receipt.receipt(sale({ status: 'CANCELLED', cancelledAt: '2026-12-14T11:00:00Z', cancelReason: 'Wrong items' })));
        assert.match(c, /CANCELLED/, JSON.stringify(rc));
        assert.match(c, /Wrong items/, JSON.stringify(rc));
    }
});

test('A4 Modern: the QR is the WhatsApp chat when the shop has a WhatsApp number, with a white border; the band prints', () => {
    setShop({ paper: 'STANDARD', width: 'A4', showQr: true, showWhatsappQr: true });
    HP.session.settings.company.whatsapp = '0315-7912962';
    let a4 = String(HP.receipt.receipt(sale(), { paper: 'A4' }));
    assert.match(a4, /class="receipt a4 modern/); // the print rules (band colours kept, codes at the foot) hang on "modern"
    assert.match(a4, /data-qr="https:\/\/wa\.me\/923157912962" data-qr-cell="4" data-qr-margin="4"/);
    assert.match(a4, /Scan to contact us on WhatsApp/);
    // no WhatsApp number: the Scan & Pay code as before, now with its quiet zone
    HP.session.settings.company.whatsapp = '';
    a4 = String(HP.receipt.receipt(sale(), { paper: 'A4' }));
    assert.doesNotMatch(a4, /wa\.me/);
    assert.match(a4, /data-qr="ALI TRADERS \| INV-0042[^"]*" data-qr-cell="3" data-qr-margin="4"/);
    // switched off in Receipt & POS: no WhatsApp code
    setShop({ paper: 'STANDARD', width: 'A4', showQr: false, showWhatsappQr: false });
    HP.session.settings.company.whatsapp = '0315-7912962';
    assert.doesNotMatch(String(HP.receipt.receipt(sale(), { paper: 'A4' })), /data-qr=/);
});

test('Print A5: the A4 layout on half an A4 sheet (pg-a5), whatever the shop paper; Print A4 stays A4', () => {
    for (const layout of ['MODERN', 'CLASSIC']) {
        setShop({ paper: 'THERMAL', a4Layout: layout });
        const a5 = String(HP.receipt.receipt(sale(), { paper: 'A5' }));
        assert.match(a5, /class="receipt a4 [a-z]+ pg-a5/, layout);
        setShop({ paper: 'STANDARD', width: 'A5', a4Layout: layout });
        assert.doesNotMatch(String(HP.receipt.receipt(sale(), { paper: 'A4' })), /pg-a5/, layout); // Print A4 from an A5 shop
        assert.match(String(HP.receipt.receipt(sale())), /pg-a5/, layout); // the shop's own A5 paper
    }
});

test('thermal font: clear by default, the old typewriter font only when chosen', () => {
    setShop();
    assert.doesNotMatch(String(HP.receipt.receipt(sale())), /typewriter/);
    setShop({ thermalFont: 'TYPEWRITER' });
    assert.match(String(HP.receipt.receipt(sale())), /class="receipt w80 typewriter"/);
});
