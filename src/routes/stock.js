// Godowns and transport stations (addas) — the phone app's stock places — and their stock slips.
// Their stock is part of the shop's total stock (Σ StockMovement): a slip moves goods in (STOCK_IN: the shop's stock
// grows), out of the business (STOCK_OUT: it shrinks) or between places (TRANSFER: two movements, no change in total).
// The shop counter is the place without a location (null); POS sales and purchases stay there.
const express = require('express');
const { prisma, withTx, ci } = require('../db');
const { HttpError, str, need, num, oneOf, bool } = require('../lib/http');
const { B, N, paisa } = require('../lib/money');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const stock = require('../services/stock');
const numbering = require('../services/numbering');
const limits = require('../limits');
const Calc = require('../../public/js/shared/calc');
const dates = require('../lib/dates');
const settings = require('../services/settings');
const reports = require('../services/reports');
const { namesMaps, parseUnits } = require('./inventory');

const router = express.Router();
router.use(authenticate);

// Godown Management is its own permission (godowns.manage): off for cashiers and other users until the admin ticks it
const VIEW = can('godowns.manage');
const EDIT = can('godowns.manage');
const Perms = require('../../public/js/shared/permissions');
const KINDS = ['GODOWN', 'ADDA'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOP = 'SHOP'; // the shop counter, as sent by the app (stored as no location)
// the app's own id for a slip (a resend returns the first one); anything else is ignored
const clientIdOf = b => (typeof b.clientId === 'string' && UUID.test(b.clientId) ? b.clientId.toLowerCase() : null);

const locView = l => ({ id: l.id, kind: l.kind, name: l.name, address: l.address, city: l.city, contact: l.contact, phone: l.phone, notes: l.notes, active: l.active, createdAt: l.createdAt });
async function findLocation(t, id, db = prisma) {
    if (!id || id === SHOP) return null;
    const l = await db.location.findFirst({ where: { id: String(id), tenantId: t, deletedAt: null } });
    if (!l) throw new HttpError(400, 'That godown / adda was not found.');
    return l;
}
const placeName = l => (l ? l.name : 'Shop counter');

// ── godowns / addas ──
router.get('/locations', VIEW, async (req, res) => {
    const where = { tenantId: req.user.tenantId, deletedAt: null };
    if (KINDS.includes(req.query.kind)) where.kind = req.query.kind;
    const rows = await prisma.location.findMany({ where, orderBy: [{ kind: 'asc' }, { name: 'asc' }] });
    res.json(rows.map(locView));
});
function readLocation(b, kind) {
    return {
        name: need(b.name, kind === 'ADDA' ? 'Adda / transport name' : 'Godown name', 120),
        address: str(b.address, 300), city: str(b.city, 80), contact: str(b.contact, 120), phone: str(b.phone, 40), notes: str(b.notes, 500),
        active: b.active === undefined ? true : bool(b.active),
    };
}
async function assertLocationNameFree(t, kind, name, exceptId) {
    const hits = await prisma.location.findMany({ where: { tenantId: t, kind, deletedAt: null, name: ci(name), ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { name: true } });
    if (hits.some(h => h.name.trim().toLowerCase() === name.trim().toLowerCase())) throw new HttpError(400, `${kind === 'ADDA' ? 'An adda' : 'A godown'} named "${name}" already exists.`);
}
router.post('/locations', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const kind = oneOf(String(b.kind || 'GODOWN').toUpperCase(), KINDS, 'Type');
    const data = readLocation(b, kind);
    await assertLocationNameFree(t, kind, data.name);
    const l = await prisma.location.create({ data: { ...data, tenantId: t, kind } });
    await audit(req, { action: 'stock.location_create', summary: `${kind === 'ADDA' ? 'Transport adda' : 'Godown'} "${l.name}" added` });
    res.json(locView(l));
});
router.put('/locations/:id', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const cur = await findLocation(t, req.params.id);
    if (!cur) throw new HttpError(404, 'Not found.');
    const data = readLocation({ ...locView(cur), ...(req.body || {}) }, cur.kind);
    await assertLocationNameFree(t, cur.kind, data.name, cur.id);
    const l = await prisma.location.update({ where: { id: cur.id }, data });
    await audit(req, { action: 'stock.location_update', summary: `${cur.kind === 'ADDA' ? 'Transport adda' : 'Godown'} "${cur.name}" changed` });
    res.json(locView(l));
});
// remove an empty godown / adda (stock still there must be moved out first, or the shop's total would hide it)
router.delete('/locations/:id', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const cur = await findLocation(t, req.params.id);
    if (!cur) throw new HttpError(404, 'Not found.');
    await withTx(t, async tx => {
        const left = Object.values(await stock.levelsAt(t, cur.id, null, tx)).filter(q => Math.abs(q) > 1e-9).length;
        if (left) throw new HttpError(400, `"${cur.name}" still has stock of ${left} product(s). Move it out first.`);
        await tx.location.update({ where: { id: cur.id }, data: { deletedAt: new Date() } });
    });
    await audit(req, { action: 'stock.location_delete', summary: `${cur.kind === 'ADDA' ? 'Transport adda' : 'Godown'} "${cur.name}" removed` });
    res.json({ ok: true });
});

// ── stock at a place: ?at=<locationId> | SHOP | ALL ──
// every stocked product (no services, no variant parents) with its stock there and its total; ALL: stock by place
router.get('/at', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const at = String(req.query.at || 'ALL');
    const [products, maps, places, locs] = await Promise.all([
        prisma.product.findMany({ where: { tenantId: t, deletedAt: null, type: { notIn: ['SERVICE', 'VARIANT'] } }, orderBy: { name: 'asc' } }),
        namesMaps(t),
        stock.byLocation(t),
        prisma.location.findMany({ where: { tenantId: t, deletedAt: null }, orderBy: { name: 'asc' } }),
    ]);
    const loc = at === 'ALL' || at === SHOP ? null : locs.find(l => l.id === at);
    if (at !== 'ALL' && at !== SHOP && !loc) throw new HttpError(400, 'That godown / adda was not found.');
    const key = at === SHOP ? '' : at;
    const cost = Perms.has(req.user, 'cost.view');
    res.json({
        at, location: loc ? locView(loc) : null,
        products: products.map(p => {
            const by = places[p.id] || {};
            const total = Calc.q3(Object.values(by).reduce((a, q) => a + q, 0));
            return {
                id: p.id, name: p.name, sku: p.sku, barcode: p.barcode, active: p.active, ...(cost ? { cost: N(p.cost) } : {}), retailPrice: N(p.retailPrice),
                // the low-stock alert in force (0 = none: not set or switched off; no automatic quantity)
                reorderLevel: reports.alertLevel(p), stockAlert: p.stockAlert, stockAlertOn: p.stockAlertOn !== false,
                category: p.categoryId && maps.cats[p.categoryId] ? maps.cats[p.categoryId].name : '',
                baseUnitId: p.baseUnitId, baseUnit: p.baseUnitId && maps.units[p.baseUnitId] ? maps.units[p.baseUnitId].shortCode : '',
                altUnits: parseUnits(p.altUnits).map(u => ({ ...u, name: maps.units[u.unitId] ? maps.units[u.unitId].shortCode : '?' })),
                serial: p.type === 'SERIAL',
                stock: at === 'ALL' ? total : Calc.q3(by[key] || 0), total, byPlace: at === 'ALL' ? by : undefined,
            };
        }),
    });
});

// ── stock slips ──
// one line: product, quantity in the unit chosen (CTN / PCS / KG …) → base quantity
function lineOf(p, it, i, maps) {
    const qty = Calc.q3(num(it.qty, `Line ${i + 1} quantity`, { min: 0.001, max: 1e9, allowEmpty: false }));
    let factor = 1, unitId = p.baseUnitId || null;
    if (it.unitId && it.unitId !== p.baseUnitId) {
        const u = parseUnits(p.altUnits).find(x => x.unitId === it.unitId);
        if (!u) throw new HttpError(400, `Line ${i + 1}: that unit is not set up for "${p.name}".`);
        factor = Number(u.factor) || 1; unitId = u.unitId;
    }
    const unitName = unitId && maps.units[unitId] ? maps.units[unitId].shortCode : '';
    return { p, qty, unitId, unitName, baseQty: Calc.q3(qty / factor) };
}
const TYPES = { IN: 'STOCK_IN', OUT: 'STOCK_OUT', TRANSFER: 'TRANSFER' };
const NUMBERS = { IN: ['stockIn', 'SIN-'], OUT: ['stockOut', 'SOT-'], TRANSFER: ['stockMove', 'STR-'] };

// write a slip and its movements in a transaction. items: [{ productId, qty, unitId }]. maps (unit names) are read
// before the transaction: on a PC (SQLite, one connection) a read outside tx inside it would wait for itself
async function writeSlip(tx, t, user, b, maps) {
    const id = clientIdOf(b);
    if (id) { const prev = await tx.stockSlip.findFirst({ where: { id, tenantId: t } }); if (prev) return { duplicate: prev }; } // sent twice at once
    const kind = oneOf(String(b.kind || '').toUpperCase(), Object.keys(TYPES), 'Slip type');
    const from = await findLocation(t, b.locationId, tx);
    const to = kind === 'TRANSFER' ? await findLocation(t, b.toLocationId, tx) : null;
    if (kind === 'TRANSFER' && (from ? from.id : null) === (to ? to.id : null)) throw new HttpError(400, 'Choose a different place to move the goods to.');
    const items = Array.isArray(b.items) ? b.items.filter(x => x && typeof x === 'object').slice(0, 300) : [];
    if (!items.length) throw new HttpError(400, 'Add at least one product.');
    const products = await tx.product.findMany({ where: { tenantId: t, deletedAt: null, id: { in: [...new Set(items.map(x => String(x.productId)))] } } });
    const byId = Object.fromEntries(products.map(p => [p.id, p]));
    const lines = items.map((it, i) => {
        const p = byId[it.productId];
        if (!p) throw new HttpError(400, `Line ${i + 1}: that product no longer exists.`);
        if (p.type === 'SERVICE' || p.type === 'VARIANT') throw new HttpError(400, `"${p.name}" has no stock of its own.`);
        if (p.type === 'SERIAL') throw new HttpError(400, `"${p.name}" is counted by serial / IMEI: move it on the shop computer.`);
        return lineOf(p, it, i, maps);
    });
    // goods leaving a place: never below zero there unless the user said "out anyway" (force)
    const before = await stock.levelsAt(t, from ? from.id : null, lines.map(l => l.p.id), tx);
    if (kind !== 'IN') {
        const need = {};
        for (const l of lines) need[l.p.id] = Calc.q3((need[l.p.id] || 0) + l.baseQty);
        const short = lines.filter((l, i) => lines.findIndex(x => x.p.id === l.p.id) === i && (before[l.p.id] || 0) < need[l.p.id] - 1e-9);
        if (short.length && !bool(b.force)) throw new HttpError(400, `Not enough stock at ${placeName(from)}: ${short.map(l => `${l.p.name} (${Calc.q3(before[l.p.id] || 0)} ${maps.units[l.p.baseUnitId] ? maps.units[l.p.baseUnitId].shortCode : ''} there)`).join(', ')}.`, { code: 'SHORT' });
    }
    const [key, prefix] = NUMBERS[kind];
    const number = await numbering.number(tx, t, key, prefix);
    const date = new Date();
    const slip = await tx.stockSlip.create({ data: {
        ...(id ? { id } : {}), tenantId: t, number, kind, locationId: from ? from.id : null, toLocationId: to ? to.id : null,
        destination: str(b.destination, 160), sender: str(b.sender, 160), biltyNo: str(b.biltyNo, 60), note: str(b.note, 300), date, userId: user.id, userName: user.name || user.email || '',
    } });
    const note = [kind === 'TRANSFER' ? `${placeName(from)} → ${placeName(to)}` : '', slip.destination, slip.sender, slip.biltyNo ? `Bilty ${slip.biltyNo}` : '', slip.note].filter(Boolean).join(' · ');
    for (const l of lines) {
        const common = { tenantId: t, productId: l.p.id, unitCost: N(l.p.cost), refId: slip.id, refNo: number, note, date, userId: user.id };
        if (kind === 'IN') await stock.move(tx, { ...common, qty: l.baseQty, type: TYPES.IN, locationId: from ? from.id : null });
        else if (kind === 'OUT') await stock.move(tx, { ...common, qty: -l.baseQty, type: TYPES.OUT, locationId: from ? from.id : null });
        else {
            await stock.move(tx, { ...common, qty: -l.baseQty, type: TYPES.TRANSFER, locationId: from ? from.id : null });
            await stock.move(tx, { ...common, qty: l.baseQty, type: TYPES.TRANSFER, locationId: to ? to.id : null });
        }
    }
    const after = await stock.levelsAt(t, from ? from.id : null, lines.map(l => l.p.id), tx);
    return { slip, from, to, lines, after, maps };
}
const slipView = (s, locs, lines) => ({
    id: s.id, number: s.number, kind: s.kind, date: s.date, destination: s.destination, sender: s.sender, biltyNo: s.biltyNo, note: s.note, userName: s.userName,
    locationId: s.locationId, location: s.locationId && locs[s.locationId] ? locView(locs[s.locationId]) : null,
    toLocationId: s.toLocationId, toLocation: s.toLocationId && locs[s.toLocationId] ? locView(locs[s.toLocationId]) : null,
    items: lines,
});

router.post('/slips', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    // the same slip sent twice (double tap, lost answer) gives back the first one
    const cid = clientIdOf(b);
    if (cid) {
        const prev = await prisma.stockSlip.findFirst({ where: { id: cid, tenantId: t } });
        if (prev) return res.json({ ...(await slipsWithLines(t, [prev]))[0], duplicate: true });
    }
    const maps = await namesMaps(t);
    const r = await withTx(t, tx => writeSlip(tx, t, req.user, b, maps), { timeout: 60000 });
    if (r.duplicate) return res.json({ ...(await slipsWithLines(t, [r.duplicate]))[0], duplicate: true });
    const locs = Object.fromEntries([r.from, r.to].filter(Boolean).map(l => [l.id, l]));
    const lines = r.lines.map(l => ({ productId: l.p.id, name: l.p.name, qty: l.qty, unitName: l.unitName, baseQty: l.baseQty, baseUnit: r.maps.units[l.p.baseUnitId] ? r.maps.units[l.p.baseUnitId].shortCode : '', left: r.after[l.p.id] || 0 }));
    await audit(req, { action: 'stock.slip', summary: `Stock ${r.slip.kind === 'IN' ? 'in' : r.slip.kind === 'OUT' ? 'out' : 'moved'} ${r.slip.number} at ${placeName(r.from)}${r.slip.kind === 'TRANSFER' ? ` → ${placeName(r.to)}` : ''}: ${lines.length} product(s)` });
    res.json(slipView(r.slip, locs, lines));
});

// slips with their lines (from the movements), newest first
async function slipsWithLines(t, slips) {
    if (!slips.length) return [];
    const ids = slips.map(s => s.id);
    const [moves, locRows, maps] = await Promise.all([
        prisma.stockMovement.findMany({ where: { tenantId: t, refId: { in: ids }, deletedAt: null, type: { in: Object.values(TYPES) } }, orderBy: { createdAt: 'asc' } }),
        prisma.location.findMany({ where: { tenantId: t } }),
        namesMaps(t),
    ]);
    const products = Object.fromEntries((await prisma.product.findMany({ where: { tenantId: t, id: { in: [...new Set(moves.map(m => m.productId))] } }, select: { id: true, name: true, baseUnitId: true } })).map(p => [p.id, p]));
    const locs = Object.fromEntries(locRows.map(l => [l.id, l]));
    return slips.map(s => {
        // a transfer writes two movements per line: its lines are the ones leaving the source
        const mine = moves.filter(m => m.refId === s.id && (s.kind !== 'TRANSFER' || m.qty < 0));
        const lines = mine.map(m => { const p = products[m.productId] || {}; return { productId: m.productId, name: p.name || '', qty: Math.abs(m.qty), unitName: p.baseUnitId && maps.units[p.baseUnitId] ? maps.units[p.baseUnitId].shortCode : '', baseQty: Math.abs(m.qty) }; });
        return slipView(s, locs, lines);
    });
}
// from / to: 'YYYY-MM-DD' days of the shop (its time zone), both included; either may be left out
async function daysWhere(t, q) {
    const from = q.from ? String(q.from) : '', to = q.to ? String(q.to) : '';
    if (!from && !to) return null;
    for (const d of [from, to]) if (d && !dates.isDay(d)) throw new HttpError(400, 'Invalid date.');
    const tz = (await settings.get(t, 'localization')).timezone || 'Asia/Karachi';
    return { ...(from ? { gte: dates.startOf(from, tz) } : {}), ...(to ? { lt: dates.startOf(dates.addDays(to, 1), tz) } : {}) };
}
// ?at=<locationId>|SHOP · places=GODOWN|ADDA (slips of any place of that kind) · kind=IN|OUT|TRANSFER · from / to · limit
router.get('/slips', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const where = { tenantId: t, deletedAt: null };
    const at = String(req.query.at || '');
    if (at === SHOP) where.OR = [{ locationId: null }, { toLocationId: null, kind: 'TRANSFER' }];
    else if (at) where.OR = [{ locationId: at }, { toLocationId: at }];
    else if (KINDS.includes(req.query.places)) {
        const ids = (await prisma.location.findMany({ where: { tenantId: t, kind: req.query.places, deletedAt: null }, select: { id: true } })).map(l => l.id);
        where.OR = [{ locationId: { in: ids } }, { toLocationId: { in: ids } }];
    }
    if (['IN', 'OUT', 'TRANSFER'].includes(req.query.kind)) where.kind = req.query.kind;
    const days = await daysWhere(t, req.query);
    if (days) where.date = days;
    const slips = await prisma.stockSlip.findMany({ where, orderBy: { date: 'desc' }, take: Math.min(Number(req.query.limit) || 100, 500) });
    res.json(await slipsWithLines(t, slips));
});

// ── godown reports: ?from&to (or preset) · at=<godownId>|ALL ──
// For each godown × product, in base units: opening (before from), in / out within the range, closing (end of to) and
// current (now). Also: product-wise totals, godown totals, the movements within the range (Stock In / Stock Out lists)
// and each day's in / out. Stock in a godown is Σ its movements, as everywhere else; addas are not godowns.
const REPORT_MOVES = 5000;
router.get('/report', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const r = await reports.rangeFor(t, req.query);
    const at = String(req.query.at || 'ALL');
    const locs = await prisma.location.findMany({ where: { tenantId: t, kind: 'GODOWN', deletedAt: null }, orderBy: { name: 'asc' } });
    if (at !== 'ALL' && !locs.some(l => l.id === at)) throw new HttpError(400, 'That godown was not found.');
    const places = at === 'ALL' ? locs : locs.filter(l => l.id === at);
    const where = { tenantId: t, deletedAt: null, locationId: { in: places.map(l => l.id) } };
    const within = { gte: r.from, lt: r.to };
    const sum = w => prisma.stockMovement.groupBy({ by: ['productId', 'locationId'], where: { ...where, ...w }, _sum: { qty: true } });
    const [before, inn, out, closing, now, moves, products, maps] = await Promise.all([
        sum({ date: { lt: r.from } }), sum({ date: within, qty: { gt: 0 } }), sum({ date: within, qty: { lt: 0 } }), sum({ date: { lt: r.to } }), sum({}),
        prisma.stockMovement.findMany({ where: { ...where, date: within }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], take: 50000,
            select: { id: true, date: true, productId: true, locationId: true, qty: true, type: true, refId: true, refNo: true, note: true } }),
        prisma.product.findMany({ where: { tenantId: t, deletedAt: null, type: { notIn: ['SERVICE', 'VARIANT'] } }, select: { id: true, name: true, sku: true, baseUnitId: true } }),
        namesMaps(t),
    ]);
    const prod = Object.fromEntries(products.map(p => [p.id, p]));
    const unitOf = p => (p.baseUnitId && maps.units[p.baseUnitId] ? maps.units[p.baseUnitId].shortCode : '');
    const locName = Object.fromEntries(places.map(l => [l.id, l.name]));
    const q3 = Calc.q3;
    // godown × product
    const cells = new Map();
    const add = (list, field, sign = 1) => {
        for (const x of list) {
            if (!prod[x.productId]) continue;
            const k = `${x.locationId}|${x.productId}`;
            const c = cells.get(k) || { locationId: x.locationId, productId: x.productId, opening: 0, in: 0, out: 0, closing: 0, current: 0 };
            c[field] = q3(c[field] + sign * (x._sum.qty || 0));
            cells.set(k, c);
        }
    };
    add(before, 'opening'); add(inn, 'in'); add(out, 'out', -1); add(closing, 'closing'); add(now, 'current');
    const FIELDS = ['opening', 'in', 'out', 'closing', 'current'];
    const rows = [...cells.values()].filter(c => FIELDS.some(f => c[f])).map(c => {
        const p = prod[c.productId];
        return { locationId: c.locationId, place: locName[c.locationId] || '', productId: c.productId, name: p.name, sku: p.sku || '', unit: unitOf(p), ...Object.fromEntries(FIELDS.map(f => [f, c[f]])) };
    }).sort((a, b) => a.place.localeCompare(b.place) || a.name.localeCompare(b.name));
    // by unit: quantities of different units (CTN, KG …) are never added into one number without saying so
    const byUnit = list => {
        const m = {};
        for (const x of list) if (x.current) m[x.unit] = q3((m[x.unit] || 0) + x.current);
        return Object.entries(m).map(([unit, qty]) => ({ unit, qty })).sort((a, b) => a.unit.localeCompare(b.unit));
    };
    const totalsOf = list => ({ ...Object.fromEntries(FIELDS.map(f => [f, q3(list.reduce((a, x) => a + x[f], 0))])), byUnit: byUnit(list) });
    const godowns = places.map(l => {
        const mine = rows.filter(x => x.locationId === l.id);
        const T = totalsOf(mine);
        return { locationId: l.id, name: l.name, city: l.city, active: l.active, products: mine.filter(x => x.current).length, quantity: T.current, ...T };
    });
    const byProduct = new Map();
    for (const x of rows) {
        const p = byProduct.get(x.productId) || { productId: x.productId, name: x.name, sku: x.sku, unit: x.unit, byPlace: {}, opening: 0, in: 0, out: 0, closing: 0, current: 0 };
        p.byPlace[x.locationId] = x.current;
        for (const f of FIELDS) p[f] = q3(p[f] + x[f]);
        byProduct.set(x.productId, p);
    }
    const productRows = [...byProduct.values()].sort((a, b) => a.name.localeCompare(b.name));
    // movements within the range, and each day's in / out
    const KIND = { STOCK_IN: 'IN', STOCK_OUT: 'OUT' };
    const list = moves.filter(m => prod[m.productId]).map(m => {
        const p = prod[m.productId];
        const slip = Object.values(TYPES).includes(m.type);
        return {
            id: m.id, date: m.date, day: dates.ymd(m.date, r.tz), slipId: slip ? m.refId : null, number: m.refNo || '',
            kind: KIND[m.type] || (m.type === 'TRANSFER' ? (m.qty > 0 ? 'TRANSFER_IN' : 'TRANSFER_OUT') : m.type),
            locationId: m.locationId, place: locName[m.locationId] || '', productId: m.productId, name: p.name, unit: unitOf(p), qty: q3(m.qty), note: m.note || '',
        };
    });
    const dayMap = new Map(), dailyMap = new Map();
    for (const m of list) {
        const d = dayMap.get(m.day) || { day: m.day, in: 0, out: 0, moves: 0 };
        const k = `${m.day}|${m.locationId}|${m.productId}`;
        const x = dailyMap.get(k) || { day: m.day, locationId: m.locationId, place: m.place, productId: m.productId, name: m.name, unit: m.unit, in: 0, out: 0 };
        if (m.qty > 0) { d.in = q3(d.in + m.qty); x.in = q3(x.in + m.qty); } else { d.out = q3(d.out - m.qty); x.out = q3(x.out - m.qty); }
        d.moves++;
        dayMap.set(m.day, d); dailyMap.set(k, x);
    }
    const days = [...dayMap.values()].map(d => ({ ...d, net: q3(d.in - d.out) }));
    const daily = [...dailyMap.values()].sort((a, b) => a.day.localeCompare(b.day) || a.place.localeCompare(b.place) || a.name.localeCompare(b.name));
    const T = totalsOf(rows);
    res.json({
        range: { preset: r.preset, fromDay: r.fromDay, toDay: r.toDay, days: r.days.length }, tz: r.tz, at,
        locations: places.map(l => ({ id: l.id, name: l.name, city: l.city, active: l.active })),
        rows, products: productRows, godowns, days, daily,
        moves: list.slice(-REPORT_MOVES), more: list.length > REPORT_MOVES,
        totals: { godowns: places.length, products: productRows.filter(p => p.current).length, quantity: T.current, ...T },
    });
});
// delete a stock slip made by mistake: the slip and its stock movements are marked deleted together, so the stock at
// every place goes back to what it was before it (corrections are new slips; nothing is edited in place)
router.delete('/slips/:id', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const s = await prisma.stockSlip.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!s) throw new HttpError(404, 'Slip not found.');
    const now = new Date();
    const force = bool((req.body || {}).force) || req.query.force === '1';
    await withTx(t, async tx => {
        const moves = await tx.stockMovement.findMany({ where: { tenantId: t, refId: s.id, deletedAt: null, type: { in: Object.values(TYPES) } } });
        await tx.stockSlip.update({ where: { id: s.id }, data: { deletedAt: now } });
        await tx.stockMovement.updateMany({ where: { tenantId: t, refId: s.id, deletedAt: null, type: { in: Object.values(TYPES) } }, data: { deletedAt: now } });
        // the places that lose stock by the undo (goods that came in there) must not go below zero unless asked
        const gained = moves.filter(m => m.qty > 0);
        if (gained.length && !force) {
            const short = [];
            for (const loc of new Set(gained.map(m => m.locationId || null))) {
                const lv = await stock.levelsAt(t, loc, gained.filter(m => (m.locationId || null) === loc).map(m => m.productId), tx);
                for (const m of gained.filter(x => (x.locationId || null) === loc)) if ((lv[m.productId] || 0) < -1e-9) short.push(m.productId);
            }
            if (short.length) {
                const names = (await tx.product.findMany({ where: { id: { in: short } }, select: { name: true } })).map(p => p.name);
                throw new HttpError(400, `Deleting ${s.number} would leave ${names.join(', ')} below zero (it was already moved on or sold).`, { code: 'SHORT' });
            }
        }
        if (tx.attachment) await tx.attachment.deleteMany({ where: { tenantId: t, refId: s.id } });
    });
    await audit(req, { action: 'stock.slip_delete', summary: `Stock slip ${s.number} deleted (its stock moves undone)` });
    res.json({ ok: true });
});

router.get('/slips/:id', VIEW, async (req, res) => {
    const s = await prisma.stockSlip.findFirst({ where: { id: req.params.id, tenantId: req.user.tenantId, deletedAt: null } });
    if (!s) throw new HttpError(404, 'Slip not found.');
    res.json((await slipsWithLines(req.user.tenantId, [s]))[0]);
});

// ── quick add (phone home screen): a product — new or existing — and its stock into a godown in one step ──
// { locationId, productId? , product: { name, baseUnitId, sku, barcode, cost, retailPrice }, qty, unitId, note }
router.post('/quick-add', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    // sent twice (double tap, lost answer): the first one stands
    const cid = clientIdOf(b);
    const again = async prev => { const v = (await slipsWithLines(t, [prev]))[0]; return res.json({ created: false, duplicate: true, product: { id: v.items[0] && v.items[0].productId, name: v.items[0] && v.items[0].name }, slip: v }); };
    if (cid) { const prev = await prisma.stockSlip.findFirst({ where: { id: cid, tenantId: t } }); if (prev) return again(prev); }
    const loc = await findLocation(t, b.locationId);
    let product = b.productId ? await prisma.product.findFirst({ where: { id: String(b.productId), tenantId: t, deletedAt: null } }) : null;
    if (b.productId && !product) throw new HttpError(400, 'That product no longer exists.');
    let created = false, newProduct = null;
    if (!product) {
        const pb = b.product || {};
        const name = need(pb.name, 'Product name', 160);
        // the same name (case ignored) is the same product: its stock is added to, no second product is made
        const same = (await prisma.product.findMany({ where: { tenantId: t, deletedAt: null, name: ci(name), type: { notIn: ['VARIANT', 'SERVICE'] } } })).find(p => p.name.trim().toLowerCase() === name.trim().toLowerCase());
        if (same) product = same;
        else {
            if (!Perms.has(req.user, 'inventory.add')) throw new HttpError(403, 'Adding a new product needs the "Add products" permission. Pick a product from the list.');
            const sku = str(pb.sku, 60), barcode = str(pb.barcode, 60);
            for (const [field, val, label] of [['sku', sku, 'SKU'], ['barcode', barcode, 'Barcode']]) {
                if (!val) continue;
                const hit = await prisma.product.findFirst({ where: { tenantId: t, deletedAt: null, [field]: ci(val) } });
                if (hit && String(hit[field]).toLowerCase() === val.toLowerCase()) throw new HttpError(400, `${label} "${val}" is already used by "${hit.name}".`);
            }
            let baseUnitId = str(pb.baseUnitId, 60) || null;
            if (baseUnitId && !(await prisma.unit.findFirst({ where: { id: baseUnitId, tenantId: t } }))) throw new HttpError(400, 'That unit was not found.');
            await limits.assertRoom(t, 'products', 1);
            newProduct = { tenantId: t, name, sku, barcode, baseUnitId, cost: B(paisa(pb.cost, 'Purchase rate')), retailPrice: B(paisa(pb.retailPrice, 'Sale price')) };
        }
    }
    const maps = await namesMaps(t);
    const r = await withTx(t, async tx => {
        // a new product and its first stock are saved together: an error leaves neither behind
        if (newProduct) { product = await tx.product.create({ data: newProduct }); created = true; }
        return writeSlip(tx, t, req.user, { kind: 'IN', locationId: loc ? loc.id : null, items: [{ productId: product.id, qty: b.qty, unitId: b.unitId || null }], note: str(b.note, 300), sender: str(b.sender, 160), biltyNo: str(b.biltyNo, 60), clientId: cid }, maps);
    });
    if (r.duplicate) return again(r.duplicate);
    await audit(req, { action: 'stock.quick_add', summary: `${created ? 'New product' : 'Stock of'} "${product.name}": +${r.lines[0].qty} ${r.lines[0].unitName} at ${placeName(loc)} (${r.slip.number})` });
    res.json({ created, product: { id: product.id, name: product.name }, slip: slipView(r.slip, loc ? { [loc.id]: loc } : {}, r.lines.map(l => ({ productId: l.p.id, name: l.p.name, qty: l.qty, unitName: l.unitName, baseQty: l.baseQty, left: r.after[l.p.id] || 0 }))) });
});

module.exports = { router, mount: '/api/stock' };
