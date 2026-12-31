// Client settings: one row per key, id = `${tenantId}:${key}`, value = JSON merged over these defaults.
const { prisma } = require('../db');

const DEFAULTS = {
    company: { name: '', phone: '', email: '', taxId: '', address: '', logo: '', whatsapp: '' },
    receipt: {
        paper: 'THERMAL', width: '80', template: 'STANDARD', brandColor: '#4f46e5', font: 'Inter',
        showLogo: true, showTaxId: true, showCustomer: true, showMrp: true, showSavings: true, amountInWords: true,
        showTerms: true, showQr: false, showPrevBalance: false, showBank: false, showCashier: true, showSignature: false,
        qrType: 'STANDARD', autoPrint: false, copies: 1, bankDetails: '',
        // thermal receipt: the invoice-number barcode at the end (off: shops asked for it to go), and a QR code that opens
        // the shop's WhatsApp chat (printed only once Company Profile → WhatsApp number is filled in)
        showBarcode: false, showWhatsappQr: true,
        // thermal print text: thin, with the product names bold (boldText: every line bold instead) and its size in px.
        // (New names: 1.0.6 saved thermalBold / thermalSize as all-bold 13 px, which shops did not want.)
        boldText: false, textSize: 12,
        // thin text printed a little darker (each letter outlined by a hair; product names and other bold lines left as they
        // are), for printers whose thin letters come out faint or broken (shop's ask, 2026-12-09)
        darkText: false,
        thermalFont: 'CLEAR', // thermal slips: CLEAR (Tahoma) | TYPEWRITER (the old fixed-width font)
        showShopName: true, // off when the logo already shows the name (only hidden while a logo is printed)
        logoSize: 'M', // logo on thermal receipts: S | M | L
        // thermal bill items: CLASSIC = name on its own line, "qty | rate  amount" under it; COLUMNS = Item | Qty | Rate | Amount
        // in one row, the whole name on one line (smaller letters when long), the shop name close under the logo
        itemLayout: 'CLASSIC',
        // A4 bills (A4 paper, or Print A4 from a thermal shop): MODERN = brand colour band; CLASSIC = black and white like a
        // distributor's bill (CTN | Pcs, discount per line, totals and the amount in words at the foot of the page)
        a4Layout: 'MODERN',
    },
    numbering: {
        invoicePrefix: 'INV-', purchasePrefix: 'PUR-',
        footer: 'Thank you for your business!',
        terms: 'Goods once sold are not returnable without receipt.',
    },
    localization: { currencySymbol: 'Rs', currencyCode: 'PKR', language: 'en', timezone: 'Asia/Karachi', expiryReminderDays: 30, fiscalStartMonth: 7 },
    // discountLimit: the most bill discount (percent of the bill) a user may give without the admin's password (0 = no
    // limit; owners never asked). roundTo: Round off in the POS rounds the bill down to a multiple of this many rupees
    // (0 = no Round off button). showProfitOnDashboard: Profit / Gross Profit cards on the dashboard (the reports keep them).
    pos: { allowNegativeStock: true, defaultMode: 'VISUAL', wholesaleMode: false, discountLimit: 0, roundTo: 0, showProfitOnDashboard: true },
    // automatic cloud backup of the shop's data (server): every day, the last keepDays copies kept
    backup: { auto: true, keepDays: 7 },
    financialSetup: { done: false, openingCapital: 0, openingCash: 0 },
    // khata reminders: WhatsApp (one click, free) and SMS (automatic, through the shop's SMS gateway; the API key is a Secret)
    messaging: {
        language: 'ur', smsEnabled: false, provider: 'LOG', httpMethod: 'GET', urlTemplate: '', bodyTemplate: '', successText: '', senderId: '',
        autoPromise: true, daysBefore: 0, sendHour: 10, autoThanks: false, autoCreditSms: false,
        // every Urdu line starts with an Urdu word or an emoji: WhatsApp sets a line's direction from its first letter
        promiseUr: 'محترم {name} 🌹\n\n{shop} کی طرف سے یاد دہانی: آپ نے {when} {amount} کی ادائیگی کا وعدہ کیا تھا۔ 🔔\n\n💰 آپ کا موجودہ بقایا: {balance}\n\nبراہ کرم اپنی سہولت کے مطابق ادائیگی فرما دیں۔\n\n📞 رابطہ: {phone}\n\nشکریہ! 🙏\n{shop}',
        promiseEn: 'Dear {name},\n\nA reminder from {shop}: you promised to pay {amount} {whenEn}.\n\nYour current balance: {balance}\n\nPlease make the payment at your convenience.\nContact: {phone}\n\nThank you!\n{shop}',
        balanceUr: 'محترم {name} 🌹\n\n{shop} کے کھاتے میں آپ کا بقایا {balance} ہے۔\n\nبراہ کرم جلد از جلد ادائیگی فرما دیں۔ 🙏\n\n📞 رابطہ: {phone}\n{shop}',
        balanceEn: 'Dear {name},\n\nYour balance in the {shop} khata is {balance}.\n\nPlease clear it at your earliest convenience.\nContact: {phone}\n{shop}',
        thanksUr: 'محترم {name} 🌹\n\n{shop} میں آپ کی {amount} کی ادائیگی وصول ہو گئی۔ ✅\n\n💰 باقی بقایا: {balance}\n\nشکریہ! 🙏\n{shop}',
        thanksEn: 'Dear {name},\n\nWe have received your payment of {amount} at {shop}. Thank you!\n\nRemaining balance: {balance}\n{shop}',
        billUr: 'محترم {name} 🌹\n\n{shop} سے آپ کا بل {number}\n🧾 کل رقم: {total}\n✅ ادا شدہ: {paid}\n📌 بقایا: {due}\n\n{items}\n\n💰 کل کھاتہ: {balance}\n\nشکریہ! 🙏',
        billEn: 'Dear {name},\n\nYour bill {number} from {shop}\nTotal: {total}\nPaid: {paid}\nDue: {due}\n\n{items}\n\nKhata balance: {balance}\n\nThank you!',
    },
};
const KEYS = Object.keys(DEFAULTS);

const parse = s => { try { return JSON.parse(s) || {}; } catch { return {}; } };

// A client's settings rows are read once and remembered for TTL: nearly every request needs one setting (time zone,
// currency) and each read is a trip to the database. Saving here, rows synced from a PC and a restore forget them at
// once (forget); inside a transaction (db given) the rows are always read fresh.
const TTL = 30000;
const memo = new Map(); // tenantId → { at, promise of rows }
function rowsOf(tenantId, db) {
    if (db !== prisma) return db.setting.findMany({ where: { tenantId, deletedAt: null } });
    const hit = memo.get(tenantId);
    if (hit && Date.now() - hit.at < TTL) return hit.promise;
    const promise = prisma.setting.findMany({ where: { tenantId, deletedAt: null } });
    promise.catch(() => memo.delete(tenantId));
    if (memo.size > 2000) memo.clear();
    memo.set(tenantId, { at: Date.now(), promise });
    return promise;
}
const forget = tenantId => (tenantId ? memo.delete(tenantId) : memo.clear());

async function get(tenantId, key, db = prisma) {
    // only this client's own, live row (the same rule as getAll)
    const row = (await rowsOf(tenantId, db)).find(r => r.id === `${tenantId}:${key}`);
    return { ...DEFAULTS[key], ...(row ? parse(row.value) : {}) };
}
async function getAll(tenantId, db = prisma) {
    const rows = await rowsOf(tenantId, db);
    const out = {};
    for (const k of KEYS) out[k] = { ...DEFAULTS[k], ...parse((rows.find(r => r.key === k) || {}).value) };
    return out;
}
// only the fields the defaults know are kept, with the default's type
async function put(tenantId, key, patch, db = prisma) {
    const cur = await get(tenantId, key, db);
    const next = { ...cur };
    for (const [k, dv] of Object.entries(DEFAULTS[key])) {
        if (patch[k] === undefined) continue;
        if (typeof dv === 'boolean') next[k] = patch[k] === true || patch[k] === 'true';
        else if (typeof dv === 'number') next[k] = Number(patch[k]) || 0;
        else next[k] = String(patch[k] ?? '').slice(0, k === 'logo' ? 700000 : 2000);
    }
    const id = `${tenantId}:${key}`;
    await db.setting.upsert({ where: { id }, create: { id, tenantId, key, value: JSON.stringify(next) }, update: { tenantId, key, value: JSON.stringify(next), deletedAt: null } });
    forget(tenantId);
    return next;
}

module.exports = { DEFAULTS, KEYS, get, getAll, put, forget };
