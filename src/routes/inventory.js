// Inventory: categories, brands, units, colours, sizes, flavours, products (variants, units, serials), stock adjustments,
// SKU / barcode edits and low-stock alerts (Stock & Price Management), the POS catalog.
const express = require('express');
const { prisma, withTx, ci } = require('../db');
const { HttpError, str, need, num, bool, oneOf, date } = require('../lib/http');
const { B, N, paisa } = require('../lib/money');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const stock = require('../services/stock');
const limits = require('../limits');
const Calc = require('../../public/js/shared/calc');
const Perms = require('../../public/js/shared/permissions');

const router = express.Router();
router.use(authenticate);

const VIEW = can('inventory.add', 'inventory.edit', 'sales.create', 'purchases.manage', 'reports.view');
const ADD = can('inventory.add');
const EDIT = can('inventory.edit');
// what goods cost (cost price, stock value, profit) is shown only to users with "View cost price & profit"
const seeCost = req => Perms.has(req.user, 'cost.view');
const noCost = v => { if (v) { delete v.cost; if (Array.isArray(v.variants)) v.variants.forEach(x => { if (x && typeof x === 'object') delete x.cost; }); } return v; };

// ── master data (category, brand, unit, color, size) ──
const MASTER = {
    categories: {
        model: 'category', label: 'Category', order: [{ sortOrder: 'asc' }, { name: 'asc' }],
        read: b => ({ name: need(b.name, 'Name', 80), parentId: str(b.parentId, 60) || null, description: str(b.description, 300), color: str(b.color, 20), imageUrl: (() => { const u = str(b.imageUrl, 1000); if (u && !/^https:\/\//i.test(u)) throw new HttpError(400, 'Image URL must start with https://'); return u; })(), sortOrder: Math.round(num(b.sortOrder, 'Sort order', { max: 100000 })), active: b.active === undefined ? true : bool(b.active) }),
        usedBy: (tenantId, id) => prisma.product.count({ where: { tenantId, categoryId: id, deletedAt: null } }),
    },
    brands: {
        model: 'brand', label: 'Brand', order: [{ name: 'asc' }],
        read: b => ({ name: need(b.name, 'Name', 80), description: str(b.description, 300), active: b.active === undefined ? true : bool(b.active) }),
        usedBy: (tenantId, id) => prisma.product.count({ where: { tenantId, brandId: id, deletedAt: null } }),
    },
    units: {
        model: 'unit', label: 'Unit', order: [{ name: 'asc' }],
        read: b => ({ name: need(b.name, 'Name', 40), shortCode: need(b.shortCode, 'Short code', 12), isBase: bool(b.isBase) }),
        usedBy: async (tenantId, id) => prisma.product.count({ where: { tenantId, deletedAt: null, OR: [{ baseUnitId: id }, { altUnits: { contains: id } }] } }),
    },
    colors: {
        model: 'color', label: 'Color', order: [{ name: 'asc' }],
        read: b => { const hex = str(b.hex, 9); if (hex && !/^#[0-9a-fA-F]{3,8}$/.test(hex)) throw new HttpError(400, 'Hex must look like #EF4444.'); return { name: need(b.name, 'Name', 40), hex: hex ? hex.toUpperCase() : '#000000' }; },
        usedBy: (tenantId, id) => prisma.product.count({ where: { tenantId, colorId: id, deletedAt: null } }),
    },
    sizes: {
        model: 'size', label: 'Size', order: [{ sortOrder: 'asc' }, { name: 'asc' }],
        read: b => ({ name: need(b.name, 'Name', 20), sortOrder: Math.round(num(b.sortOrder, 'Sort order', { max: 100000 })) }),
        usedBy: (tenantId, id) => prisma.product.count({ where: { tenantId, sizeId: id, deletedAt: null } }),
    },
    // flavours of variant products (ice cream, juice, chocolates, bakery): Chocolate, Vanilla, Mango, MIX FRUIT …
    flavors: {
        model: 'flavor', label: 'Flavour', order: [{ sortOrder: 'asc' }, { name: 'asc' }],
        read: b => ({ name: need(b.name, 'Name', 40), sortOrder: Math.round(num(b.sortOrder, 'Sort order', { max: 100000 })) }),
        usedBy: (tenantId, id) => prisma.product.count({ where: { tenantId, flavorId: id, deletedAt: null } }),
    },
};
const master = kind => { const m = MASTER[kind]; if (!m) throw new HttpError(404, 'Not found.'); return m; };

router.get('/master/:kind', VIEW, async (req, res) => {
    const m = master(req.params.kind);
    const rows = await prisma[m.model].findMany({ where: { tenantId: req.user.tenantId, deletedAt: null }, orderBy: m.order });
    if (req.params.kind === 'categories') {
        const counts = await prisma.product.groupBy({ by: ['categoryId'], where: { tenantId: req.user.tenantId, deletedAt: null, parentId: null }, _count: true });
        return res.json(rows.map(r => ({ ...r, products: (counts.find(c => c.categoryId === r.id) || {})._count || 0 })));
    }
    res.json(rows);
});
router.post('/master/:kind', ADD, async (req, res) => {
    const m = master(req.params.kind);
    const data = m.read(req.body || {});
    const dupe = await prisma[m.model].findFirst({ where: { tenantId: req.user.tenantId, deletedAt: null, name: ci(data.name) } });
    if (dupe && dupe.name.toLowerCase() === data.name.toLowerCase()) throw new HttpError(400, `${m.label} "${data.name}" already exists.`);
    const row = await prisma[m.model].create({ data: { ...data, tenantId: req.user.tenantId } });
    await audit(req, { action: `inventory.${m.model}_create`, summary: `${m.label} "${row.name}" added` });
    res.json(row);
});
// categories / brands from a spreadsheet (core/importer.js): names unique (case-insensitive) in the file and in HisabPro;
// a category's parent is found by name (in HisabPro or the same file) and made when missing; loops are never made.
router.post('/master/:kind/import', ADD, async (req, res) => {
    const kind = req.params.kind;
    if (!['categories', 'brands'].includes(kind)) throw new HttpError(404, 'Not found.');
    const m = master(kind);
    const t = req.user.tenantId;
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 3000) : [];
    if (!rows.length) throw new HttpError(400, 'The file has no rows.');
    const skipExisting = req.body.skipExisting === true;
    const all = await prisma[m.model].findMany({ where: { tenantId: t, deletedAt: null } });
    const existing = new Map(all.map(r => [r.name.toLowerCase(), r]));
    const problems = [], todo = [], seen = new Map();
    let skipped = 0;
    rows.forEach((r, i) => {
        const line = Number.isInteger(r.line) && r.line > 0 ? r.line : i + 1;
        const name = str(r.name, 80);
        if (!name) return problems.push(`Line ${line}: the name is empty.`);
        const k = name.toLowerCase();
        if (seen.has(k)) return problems.push(`Lines ${seen.get(k)} and ${line} have the same name "${name}".`);
        seen.set(k, line);
        if (existing.has(k)) { if (skipExisting) { skipped++; return; } return problems.push(`Line ${line}: ${m.label} "${name}" already exists.`); }
        const order = r.sortOrder === undefined || String(r.sortOrder).trim() === '' ? 0 : Number(r.sortOrder);
        if (!Number.isFinite(order)) problems.push(`Line ${line}: the sort order "${String(r.sortOrder).slice(0, 20)}" is not a number.`);
        todo.push({ line, name, parent: kind === 'categories' ? str(r.parent, 80) : '', description: str(r.description, 300), sortOrder: Number.isFinite(order) ? Math.max(0, Math.min(100000, Math.round(order))) : 0 });
    });
    if (problems.length) throw new HttpError(400, problems.slice(0, 15).join(' ') + (problems.length > 15 ? ` … and ${problems.length - 15} more.` : ''));
    if (!todo.length) return res.json({ imported: 0, skipped });
    const n = await withTx(t, async tx => {
        const idOf = new Map(all.map(r => [r.name.toLowerCase(), r.id]));
        const parentOf = new Map(all.map(r => [r.id, r.parentId || null]));
        const made = [];
        for (const r of todo) {
            const row = await tx[m.model].create({ data: kind === 'categories' ? { tenantId: t, name: r.name, description: r.description, sortOrder: r.sortOrder } : { tenantId: t, name: r.name, description: r.description } });
            idOf.set(r.name.toLowerCase(), row.id); parentOf.set(row.id, null); made.push([row, r]);
        }
        let extra = 0;
        if (kind === 'categories') for (const [row, r] of made) {
            if (!r.parent || r.parent.toLowerCase() === r.name.toLowerCase()) continue;
            let pid = idOf.get(r.parent.toLowerCase());
            if (!pid) { pid = (await tx.category.create({ data: { tenantId: t, name: r.parent } })).id; idOf.set(r.parent.toLowerCase(), pid); parentOf.set(pid, null); extra++; }
            // never a loop: the new parent must not be this category or one of its own sub-categories
            let up = pid, loop = false;
            for (let d = 0; up && d < 50; d++) { if (up === row.id) { loop = true; break; } up = parentOf.get(up); }
            if (loop) continue;
            await tx.category.update({ where: { id: row.id }, data: { parentId: pid } });
            parentOf.set(row.id, pid);
        }
        return made.length + extra;
    }, { timeout: 120000 });
    await audit(req, { action: `inventory.${m.model}_import`, summary: `${n} ${kind} imported from a file${skipped ? `, ${skipped} already in HisabPro skipped` : ''}` });
    res.json({ imported: n, skipped });
});

router.put('/master/:kind/:id', EDIT, async (req, res) => {
    const m = master(req.params.kind);
    const cur = await prisma[m.model].findFirst({ where: { id: req.params.id, tenantId: req.user.tenantId, deletedAt: null } });
    if (!cur) throw new HttpError(404, `${m.label} not found.`);
    const data = m.read({ ...cur, ...req.body });
    const dupe = await prisma[m.model].findFirst({ where: { tenantId: req.user.tenantId, deletedAt: null, name: ci(data.name), id: { not: cur.id } } });
    if (dupe && dupe.name.toLowerCase() === data.name.toLowerCase()) throw new HttpError(400, `${m.label} "${data.name}" already exists.`);
    if (data.parentId === cur.id) throw new HttpError(400, 'A category cannot be its own parent.');
    const row = await prisma[m.model].update({ where: { id: cur.id }, data });
    await audit(req, { action: `inventory.${m.model}_update`, summary: `${m.label} "${cur.name}" changed${cur.name !== row.name ? ` (now "${row.name}")` : ''}` });
    res.json(row);
});
router.delete('/master/:kind/:id', EDIT, async (req, res) => {
    const m = master(req.params.kind);
    const cur = await prisma[m.model].findFirst({ where: { id: req.params.id, tenantId: req.user.tenantId, deletedAt: null } });
    if (!cur) throw new HttpError(404, `${m.label} not found.`);
    const used = await m.usedBy(req.user.tenantId, cur.id);
    if (used) throw new HttpError(400, `${used} product(s) use this ${m.label.toLowerCase()}. Change them first.`);
    await prisma[m.model].update({ where: { id: cur.id }, data: { deletedAt: new Date() } });
    await audit(req, { action: `inventory.${m.model}_delete`, summary: `${m.label} "${cur.name}" deleted` });
    res.json({ ok: true });
});

// ── products ──
const TYPES = ['STANDARD', 'VARIANT', 'SERIAL', 'SERVICE'];
const parseUnits = s => { try { return JSON.parse(s || '[]'); } catch { return []; } };

function readAltUnits(list, baseUnitId) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const u of list.slice(0, 10)) {
        if (!u || !u.unitId) continue;
        if (u.unitId === baseUnitId) throw new HttpError(400, 'An alternate unit cannot be the base unit.');
        const factor = num(u.factor, 'Conversion', { min: 0.0001, max: 1e6, allowEmpty: false });
        out.push({ unitId: String(u.unitId), factor, price: u.price === '' || u.price === null || u.price === undefined || Number(u.price) === 0 ? null : paisa(u.price, 'Unit price') });
    }
    if (new Set(out.map(u => u.unitId)).size !== out.length) throw new HttpError(400, 'Each alternate unit can be listed once.');
    return out;
}

function readProduct(b) {
    const type = oneOf(b.type, TYPES, 'Product type', 'STANDARD');
    return {
        type,
        name: need(b.name, 'Name', 160),
        formula: str(b.formula, 160),
        sku: type === 'VARIANT' ? '' : str(b.sku, 60),
        barcode: type === 'VARIANT' ? '' : str(b.barcode, 60),
        categoryId: str(b.categoryId, 60) || null,
        brandId: str(b.brandId, 60) || null,
        imageUrl: (() => { const u = String(b.imageUrl || ''); if (u.length > 90000) throw new HttpError(400, 'The image is too large (keep it under about 60 KB).'); if (u && !/^(https:\/\/|data:image\/(png|jpe?g|webp);base64,)/i.test(u)) throw new HttpError(400, 'Image URL must start with https://'); return u; })(),
        active: b.active === undefined ? true : bool(b.active),
        retailPrice: B(paisa(b.retailPrice, 'Retail price')),
        wholesalePrice: b.wholesalePrice === '' || b.wholesalePrice === null || b.wholesalePrice === undefined || Number(b.wholesalePrice) === 0 ? null : B(paisa(b.wholesalePrice, 'Wholesale price')),
        cost: B(paisa(b.cost, 'Cost')),
        taxRate: num(b.taxRate, 'Tax %', { max: 100 }),
        baseUnitId: str(b.baseUnitId, 60) || null,
        ...readAlert(b, type),
        expiryDate: b.expiryDate ? date(b.expiryDate) : null,
        weighed: bool(b.weighed),
    };
}

// Low stock alert (manual, never an automatic quantity): stockAlert null = not set (no alert); stockAlertOn switches it
// off without losing the quantity. Older apps send reorderLevel (their "Low stock level"): it sets the alert the same way.
// Neither sent (an edit from a screen without the field) leaves the product's alert as it is. reorderLevel itself is
// still written (the alert in force, 0 = none) for PCs that have not updated yet.
function readAlert(b, type) {
    if (type === 'SERVICE') return { stockAlert: null, stockAlertOn: true, reorderLevel: 0 };
    const on = b.stockAlertOn === undefined ? undefined : bool(b.stockAlertOn);
    const raw = b.stockAlert !== undefined ? b.stockAlert : b.reorderLevel;
    if (raw === undefined) return on === undefined ? {} : { stockAlertOn: on };
    const q = raw === '' || raw === null ? null : num(raw, 'Low stock alert quantity', { max: 1e9 });
    const stockAlert = q === null || q <= 0 ? null : q;
    return { stockAlert, ...(on === undefined ? {} : { stockAlertOn: on }), reorderLevel: stockAlert !== null && on !== false ? stockAlert : 0 };
}

// codes must lead to one product (case ignored)
async function assertCodesFree(tenantId, sku, barcode, exceptIds = []) {
    for (const [field, val, label] of [['sku', sku, 'SKU'], ['barcode', barcode, 'Barcode']]) {
        if (!val) continue;
        const hit = await prisma.product.findFirst({ where: { tenantId, deletedAt: null, id: { notIn: exceptIds }, [field]: ci(val) } });
        if (hit && String(hit[field]).toLowerCase() === val.toLowerCase()) throw new HttpError(400, `${label} "${val}" is already used by "${hit.name}".`);
    }
}

async function namesMaps(tenantId) {
    const [cats, brands, units, colors, sizes, flavors] = await Promise.all([
        prisma.category.findMany({ where: { tenantId }, select: { id: true, name: true } }),
        prisma.brand.findMany({ where: { tenantId }, select: { id: true, name: true } }),
        prisma.unit.findMany({ where: { tenantId }, select: { id: true, name: true, shortCode: true } }),
        prisma.color.findMany({ where: { tenantId }, select: { id: true, name: true, hex: true } }),
        prisma.size.findMany({ where: { tenantId }, select: { id: true, name: true, sortOrder: true } }),
        prisma.flavor.findMany({ where: { tenantId }, select: { id: true, name: true, sortOrder: true } }),
    ]);
    const m = a => Object.fromEntries(a.map(x => [x.id, x]));
    return { cats: m(cats), brands: m(brands), units: m(units), colors: m(colors), sizes: m(sizes), flavors: m(flavors) };
}

function productView(p, maps, levels) {
    const alt = parseUnits(p.altUnits);
    return {
        id: p.id, type: p.type, name: p.name, formula: p.formula, sku: p.sku, barcode: p.barcode, categoryId: p.categoryId, brandId: p.brandId,
        category: p.categoryId && maps.cats[p.categoryId] ? maps.cats[p.categoryId].name : '', brand: p.brandId && maps.brands[p.brandId] ? maps.brands[p.brandId].name : '',
        parentId: p.parentId, colorId: p.colorId, sizeId: p.sizeId, variantLabel: p.variantLabel, imageUrl: p.imageUrl, active: p.active,
        retailPrice: N(p.retailPrice), wholesalePrice: p.wholesalePrice === null ? null : N(p.wholesalePrice), cost: N(p.cost), taxRate: p.taxRate,
        baseUnitId: p.baseUnitId, baseUnit: p.baseUnitId && maps.units[p.baseUnitId] ? maps.units[p.baseUnitId].shortCode : '',
        altUnits: alt.map(u => ({ ...u, name: maps.units[u.unitId] ? maps.units[u.unitId].shortCode : '?' })),
        reorderLevel: p.reorderLevel, stockAlert: p.stockAlert, stockAlertOn: p.stockAlertOn, flavorId: p.flavorId,
        flavor: p.flavorId && maps.flavors && maps.flavors[p.flavorId] ? maps.flavors[p.flavorId].name : '', expiryDate: p.expiryDate, weighed: p.weighed, stock: levels ? levels[p.id] || 0 : undefined, updatedAt: p.updatedAt,
    };
}

router.get('/products', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const q = str(req.query.q, 100);
    const where = { tenantId: t, deletedAt: null };
    if (req.query.parentsOnly !== '0') where.parentId = null; // the list shows a variant product once
    if (q) where.OR = [{ name: ci(q) }, { sku: ci(q) }, { barcode: ci(q) }, { formula: ci(q) }];
    if (req.query.categoryId) where.categoryId = String(req.query.categoryId);
    const list = await prisma.product.findMany({ where, orderBy: { name: 'asc' }, take: 5000 });
    const ids = list.map(p => p.id);
    // a variant parent shows the total stock of its children
    const children = await prisma.product.findMany({ where: { tenantId: t, deletedAt: null, parentId: { in: list.filter(p => p.type === 'VARIANT').map(p => p.id) } }, select: { id: true, parentId: true } });
    const levels = await stock.levels(t, [...ids, ...children.map(c => c.id)]);
    for (const c of children) levels[c.parentId] = Calc.q3((levels[c.parentId] || 0) + (levels[c.id] || 0));
    const maps = await namesMaps(t);
    const cost = seeCost(req);
    res.json(list.map(p => { const v = { ...productView(p, maps, levels), variants: children.filter(c => c.parentId === p.id).length }; if (!cost) delete v.cost; return v; }));
});

router.get('/products/:id', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const p = await prisma.product.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!p) throw new HttpError(404, 'Product not found.');
    const maps = await namesMaps(t);
    const variants = p.type === 'VARIANT' ? await prisma.product.findMany({ where: { tenantId: t, parentId: p.id, deletedAt: null }, orderBy: { name: 'asc' } }) : [];
    const levels = await stock.levels(t, [p.id, ...variants.map(v => v.id)]);
    const serials = p.type === 'SERIAL' ? await prisma.productSerial.findMany({ where: { tenantId: t, productId: p.id, deletedAt: null }, orderBy: { createdAt: 'asc' } }) : [];
    const out = { ...productView(p, maps, levels), variants: variants.map(v => productView(v, maps, levels)), serials: serials.map(s => ({ id: s.id, serial: s.serial, status: s.status })) };
    res.json(seeCost(req) ? out : noCost(out));
});

const serialLines = s => [...new Set(String(s || '').split(/[\n,]+/).map(x => x.trim()).filter(Boolean))].slice(0, 5000);

router.post('/products', ADD, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const data = readProduct(b);
    data.altUnits = JSON.stringify(readAltUnits(b.altUnits, data.baseUnitId));
    const opening = data.type === 'SERVICE' || data.type === 'VARIANT' ? 0 : num(b.openingStock, 'Opening stock', { max: 1e9 });
    const serials = data.type === 'SERIAL' ? serialLines(b.serials) : [];
    const variants = data.type === 'VARIANT' ? readVariants(b.variants, seeCost(req)) : [];
    if (data.type === 'VARIANT' && !variants.length) throw new HttpError(400, 'Pick at least one colour, size or flavour for a variant product.');
    assertDistinctVariants(variants);
    await assertCodesFree(t, data.sku, data.barcode);
    for (const v of variants) await assertCodesFree(t, v.sku, v.barcode);
    await limits.assertRoom(t, 'products', data.type === 'VARIANT' ? variants.length : 1);
    const maps = await namesMaps(t);
    const created = await withTx(t, async tx => {
        const p = await tx.product.create({ data: { ...data, tenantId: t } });
        if (opening) await stock.move(tx, { tenantId: t, productId: p.id, qty: opening, type: 'OPENING', unitCost: N(data.cost), refNo: 'Opening stock', userId: req.user.id });
        if (serials.length) {
            await tx.productSerial.createMany({ data: serials.map(s => ({ tenantId: t, productId: p.id, serial: s })) });
            if (!opening) await stock.move(tx, { tenantId: t, productId: p.id, qty: serials.length, type: 'OPENING', unitCost: N(data.cost), refNo: 'Opening serials', userId: req.user.id });
        }
        for (const v of variants) await createVariant(tx, t, p, data, v, maps, req.user.id);
        return p;
    });
    await audit(req, { action: 'inventory.product_create', summary: `Product "${created.name}" added (${data.type.toLowerCase()}${variants.length ? `, ${variants.length} variants` : ''}${opening ? `, opening stock ${opening}` : ''})` });
    res.json({ id: created.id });
});

// Variants: any mix of colour, size and flavour. Each variant is its own product row with its own SKU, barcode, cost,
// retail and wholesale price and stock: a price left empty takes the product's (new variant) or stays as it is (saved
// variant), so changing one variant never changes another. Cost only from users who may see costs.
function readVariants(list, withCost = true) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 300).map(v => ({
        id: v.id ? String(v.id) : null, colorId: str(v.colorId, 60) || null, sizeId: str(v.sizeId, 60) || null, flavorId: str(v.flavorId, 60) || null,
        sku: str(v.sku, 60), barcode: str(v.barcode, 60),
        retailPrice: v.retailPrice === undefined || v.retailPrice === '' || v.retailPrice === null ? null : paisa(v.retailPrice, 'Variant price'),
        wholesalePrice: v.wholesalePrice === undefined || v.wholesalePrice === '' || v.wholesalePrice === null || Number(v.wholesalePrice) === 0 ? null : paisa(v.wholesalePrice, 'Variant wholesale price'),
        cost: !withCost || v.cost === undefined || v.cost === '' || v.cost === null ? null : paisa(v.cost, 'Variant cost'),
        openingStock: num(v.openingStock, 'Variant opening stock', { max: 1e9 }), active: v.active === undefined ? true : bool(v.active),
    })).filter(v => v.colorId || v.sizeId || v.flavorId);
}
const comboKey = v => `${v.colorId || ''}|${v.sizeId || ''}|${v.flavorId || ''}`;
function assertDistinctVariants(variants) {
    const seen = new Set();
    for (const v of variants) { const k = comboKey(v); if (seen.has(k)) throw new HttpError(400, 'The same colour / size / flavour is listed twice.'); seen.add(k); }
    // two variants of the same product cannot share a SKU or barcode either
    for (const f of ['sku', 'barcode']) {
        const codes = variants.map(v => String(v[f] || '').toLowerCase()).filter(Boolean);
        const dup = codes.find((c, i) => codes.indexOf(c) !== i);
        if (dup) throw new HttpError(400, `${f === 'sku' ? 'SKU' : 'Barcode'} "${dup}" is given to two variants.`);
    }
}
const variantLabel = (v, maps) => [v.colorId && maps.colors[v.colorId] ? maps.colors[v.colorId].name : '', v.sizeId && maps.sizes[v.sizeId] ? maps.sizes[v.sizeId].name : '', v.flavorId && maps.flavors[v.flavorId] ? maps.flavors[v.flavorId].name : ''].filter(Boolean).join(' / ');

async function createVariant(tx, t, parent, data, v, maps, userId) {
    const label = variantLabel(v, maps);
    const child = await tx.product.create({ data: {
        tenantId: t, type: 'STANDARD', name: `${data.name} (${label})`, formula: data.formula, sku: v.sku, barcode: v.barcode, categoryId: data.categoryId, brandId: data.brandId,
        parentId: parent.id, colorId: v.colorId, sizeId: v.sizeId, flavorId: v.flavorId, variantLabel: label, imageUrl: data.imageUrl, active: v.active,
        retailPrice: v.retailPrice === null ? data.retailPrice : B(v.retailPrice), wholesalePrice: v.wholesalePrice === null ? data.wholesalePrice : B(v.wholesalePrice),
        cost: v.cost === null ? data.cost : B(v.cost), taxRate: data.taxRate, baseUnitId: data.baseUnitId, altUnits: data.altUnits, reorderLevel: data.reorderLevel, stockAlert: data.stockAlert, stockAlertOn: data.stockAlertOn, expiryDate: data.expiryDate, weighed: data.weighed,
    } });
    if (v.openingStock) await stock.move(tx, { tenantId: t, productId: child.id, qty: v.openingStock, type: 'OPENING', unitCost: N(child.cost), refNo: 'Opening stock', userId });
    return child;
}

router.put('/products/:id', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const cur = await prisma.product.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!cur) throw new HttpError(404, 'Product not found.');
    const b = req.body || {};
    const data = readProduct({ ...b, type: cur.parentId ? 'STANDARD' : (b.type || cur.type) });
    if (cur.type === 'VARIANT' && data.type !== 'VARIANT') throw new HttpError(400, 'A variant product cannot change type.');
    if (cur.type !== 'VARIANT' && data.type === 'VARIANT') throw new HttpError(400, 'Create a new product of type Variant instead.');
    data.altUnits = JSON.stringify(readAltUnits(b.altUnits, data.baseUnitId));
    if (!seeCost(req)) delete data.cost; // a user who cannot see costs keeps the product's cost as it is
    await assertCodesFree(t, data.sku, data.barcode, [cur.id]);
    const variants = cur.type === 'VARIANT' ? readVariants(b.variants, seeCost(req)) : [];
    assertDistinctVariants(variants);
    const existing = cur.type === 'VARIANT' ? await prisma.product.findMany({ where: { tenantId: t, parentId: cur.id, deletedAt: null } }) : [];
    for (const v of variants) await assertCodesFree(t, v.sku, v.barcode, [cur.id, ...existing.map(e => e.id)]);
    // a "new" row for a colour / size / flavour that already has a variant is that variant (a form opened twice)
    for (const v of variants) if (!v.id) { const e = existing.find(x => comboKey(x) === comboKey(v)); if (e) v.id = e.id; }
    const fresh = variants.filter(v => !v.id || !existing.some(e => e.id === v.id));
    if (fresh.length) await limits.assertRoom(t, 'products', fresh.length);
    const serials = cur.type === 'SERIAL' ? serialLines(b.serials) : [];
    const maps = await namesMaps(t);
    const alertChanged = data.stockAlert !== undefined && data.stockAlert !== cur.stockAlert;
    const onChanged = data.stockAlertOn !== undefined && data.stockAlertOn !== cur.stockAlertOn;
    await withTx(t, async tx => {
        await tx.product.update({ where: { id: cur.id }, data });
        await logRows(tx, priceLogs(cur, data, { tenantId: t, user: req.user, note: 'Product edited' }));
        if (cur.type === 'VARIANT') {
            for (const e of existing) {
                const v = variants.find(x => x.id === e.id);
                const shared = { name: `${data.name} (${e.variantLabel})`, formula: data.formula, categoryId: data.categoryId, brandId: data.brandId, taxRate: data.taxRate, baseUnitId: data.baseUnitId, altUnits: data.altUnits, expiryDate: data.expiryDate, weighed: data.weighed, imageUrl: e.imageUrl || data.imageUrl };
                // the product's low-stock alert reaches every variant only when it was changed on the product: an alert
                // set for one variant (Low Stock Alert screen) is not overwritten by saving the product
                if (alertChanged) Object.assign(shared, { stockAlert: data.stockAlert, reorderLevel: data.reorderLevel });
                if (onChanged) shared.stockAlertOn = data.stockAlertOn;
                if (v) Object.assign(shared, { sku: v.sku, barcode: v.barcode, active: v.active, ...(v.retailPrice !== null ? { retailPrice: B(v.retailPrice) } : {}), ...(v.wholesalePrice !== null ? { wholesalePrice: B(v.wholesalePrice) } : {}), ...(v.cost !== null ? { cost: B(v.cost) } : {}) });
                await tx.product.update({ where: { id: e.id }, data: shared });
            }
            for (const v of fresh) await createVariant(tx, t, cur, data, v, maps, req.user.id);
        }
        if (serials.length) {
            const have = new Set((await tx.productSerial.findMany({ where: { tenantId: t, productId: cur.id, deletedAt: null } })).map(s => s.serial.toLowerCase()));
            const add = serials.filter(s => !have.has(s.toLowerCase()));
            if (add.length) {
                await tx.productSerial.createMany({ data: add.map(s => ({ tenantId: t, productId: cur.id, serial: s })) });
                await stock.move(tx, { tenantId: t, productId: cur.id, qty: add.length, type: 'ADJUSTMENT', unitCost: N(data.cost), refNo: 'Serials added', note: `${add.length} serial(s) added`, userId: req.user.id });
            }
        }
    });
    const changes = ['name', 'sku', 'barcode', 'retailPrice', 'wholesalePrice', 'cost', 'taxRate', 'active'].filter(k => String(cur[k]) !== String(data[k]));
    await audit(req, { action: 'inventory.product_update', summary: `Product "${cur.name}" changed${changes.length ? ': ' + changes.join(', ') : ''}${fresh.length ? `; ${fresh.length} variant(s) added` : ''}` });
    res.json({ ok: true });
});

router.delete('/products/:id', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const cur = await prisma.product.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!cur) throw new HttpError(404, 'Product not found.');
    const now = new Date();
    await withTx(t, async tx => {
        await tx.product.update({ where: { id: cur.id }, data: { deletedAt: now } });
        if (cur.type === 'VARIANT') await tx.product.updateMany({ where: { tenantId: t, parentId: cur.id, deletedAt: null }, data: { deletedAt: now } });
    });
    await audit(req, { action: 'inventory.product_delete', summary: `Product "${cur.name}" deleted (its sales and stock history are kept)` });
    res.json({ ok: true });
});

// stock adjustment: by a difference (+/−) or to a counted quantity
router.post('/products/:id/adjust', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const p = await prisma.product.findFirst({ where: { id: req.params.id, tenantId: t, deletedAt: null } });
    if (!p) throw new HttpError(404, 'Product not found.');
    if (p.type === 'SERVICE' || p.type === 'VARIANT') throw new HttpError(400, p.type === 'SERVICE' ? 'A service has no stock.' : 'Adjust each variant separately.');
    const b = req.body || {};
    const mode = oneOf(b.mode, ['DIFF', 'SET'], 'Mode', 'DIFF');
    const note = need(b.note, 'Reason', 200);
    const result = await withTx(t, async tx => {
        const now = await stock.level(t, p.id, tx);
        const qty = mode === 'SET' ? Calc.q3(num(b.qty, 'Counted quantity', { min: -1e9, max: 1e9, allowEmpty: false }) - now) : num(b.qty, 'Quantity', { min: -1e9, max: 1e9, allowEmpty: false });
        if (!qty) throw new HttpError(400, 'Nothing to change: the quantity is the same.');
        await stock.move(tx, { tenantId: t, productId: p.id, qty, type: 'ADJUSTMENT', unitCost: N(p.cost), refNo: 'Adjustment', note, userId: req.user.id });
        await logRows(tx, [stockLog(p, now, Calc.q3(now + qty), { tenantId: t, user: req.user, reason: 'ADJUSTMENT', note })]);
        return { before: now, after: Calc.q3(now + qty), qty };
    });
    await audit(req, { action: 'inventory.stock_adjust', summary: `Stock of "${p.name}": ${result.before} → ${result.after} (${result.qty > 0 ? '+' : ''}${result.qty}); ${note}` });
    res.json(result);
});

router.get('/products/:id/movements', VIEW, async (req, res) => {
    const t = req.user.tenantId;
    const rows = await prisma.stockMovement.findMany({ where: { tenantId: t, productId: req.params.id, deletedAt: null }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 500 });
    const cost = seeCost(req);
    res.json(rows.map(r => ({ id: r.id, date: r.date, type: r.type, qty: r.qty, refNo: r.refNo, note: r.note, ...(cost ? { unitCost: N(r.unitCost) } : {}) })));
});

// CSV import: rows [{ name, sku, category, price (paisa), stock }]; categories are created by name when missing
// Products from a spreadsheet (CSV). The browser reads the file and matches its columns to these fields (any column order,
// common header names, or the plain Name, SKU, Category, Price, Stock order), and sends rows:
//   { line, name, sku, barcode, category, brand, unit, price, wholesale, cost (paisa), stock, expiry (YYYY-MM-DD) }
// skipExisting: rows whose SKU or barcode a product already has are left out (re-uploading a list adds only new ones).
router.post('/products/import', ADD, async (req, res) => {
    const t = req.user.tenantId;
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 5000) : [];
    if (!rows.length) throw new HttpError(400, 'The file has no rows.');
    const skipExisting = req.body.skipExisting === true;
    const problems = [];
    const blank = v => v === undefined || v === null || String(v).trim() === '';
    const amount = (v, label, line) => {
        if (blank(v)) return null;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1e13) { problems.push(`Line ${line}: the ${label} "${String(v).slice(0, 40)}" is not a number.`); return null; }
        return Calc.round(n);
    };
    const clean = rows.map((r, i) => {
        const line = Number.isInteger(r.line) && r.line > 0 ? r.line : i + 1;
        const name = str(r.name, 160);
        if (!name) problems.push(`Line ${line}: the name is empty.`);
        const qty = blank(r.stock) ? 0 : Number(r.stock);
        if (!Number.isFinite(qty) || qty < 0 || qty > 1e9) problems.push(`Line ${line}: the stock "${String(r.stock).slice(0, 40)}" is not a number.`);
        const expiry = str(r.expiry, 10);
        if (expiry && (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(expiry + 'T00:00:00Z')))) problems.push(`Line ${line}: the expiry date "${expiry}" is not a date.`);
        return {
            line, name, sku: str(r.sku, 60), barcode: str(r.barcode, 60), category: str(r.category, 80), brand: str(r.brand, 80), unit: str(r.unit, 20),
            price: amount(r.price, 'price', line) || 0, wholesale: amount(r.wholesale, 'wholesale price', line), cost: amount(r.cost, 'cost', line) || 0,
            stock: Number.isFinite(qty) && qty > 0 ? Calc.q3(qty) : 0, expiry: expiry || null,
        };
    });
    // codes: unique in the file, and not already used by another product (or skipped when asked)
    const existing = await prisma.product.findMany({ where: { tenantId: t, deletedAt: null }, select: { name: true, sku: true, barcode: true } });
    const used = { sku: new Map(), barcode: new Map() };
    for (const p of existing) for (const f of ['sku', 'barcode']) if (p[f]) used[f].set(p[f].toLowerCase(), p.name);
    const inFile = { sku: new Map(), barcode: new Map() };
    let skipped = 0;
    for (const r of clean) {
        const taken = ['sku', 'barcode'].map(f => r[f] && used[f].get(r[f].toLowerCase()) ? [f, used[f].get(r[f].toLowerCase())] : null).find(Boolean);
        if (taken) {
            if (skipExisting) { r.skip = true; skipped++; continue; }
            problems.push(`Line ${r.line}: ${taken[0] === 'sku' ? 'SKU' : 'Barcode'} "${r[taken[0]]}" is already used by "${taken[1]}".`);
        }
        for (const f of ['sku', 'barcode']) {
            if (!r[f]) continue;
            const k = r[f].toLowerCase();
            if (inFile[f].has(k)) problems.push(`Lines ${inFile[f].get(k)} and ${r.line} have the same ${f === 'sku' ? 'SKU' : 'barcode'} "${r[f]}".`);
            else inFile[f].set(k, r.line);
        }
    }
    if (problems.length) throw new HttpError(400, problems.slice(0, 15).join(' ') + (problems.length > 15 ? ` … and ${problems.length - 15} more.` : ''));
    const todo = clean.filter(r => !r.skip);
    if (!todo.length) return res.json({ imported: 0, skipped });
    await limits.assertRoom(t, 'products', todo.length);
    const n = await withTx(t, async tx => {
        const units = await tx.unit.findMany({ where: { tenantId: t, deletedAt: null } });
        const unitOf = new Map();
        for (const u of units) for (const k of [u.shortCode, u.name]) if (k) unitOf.set(k.toLowerCase(), u.id);
        const pcs = unitOf.get('pcs') || (units[0] && units[0].id) || null;
        const cats = new Map((await tx.category.findMany({ where: { tenantId: t, deletedAt: null } })).map(c => [c.name.toLowerCase(), c.id]));
        const brands = new Map((await tx.brand.findMany({ where: { tenantId: t, deletedAt: null } })).map(c => [c.name.toLowerCase(), c.id]));
        const idFor = async (map, model, name) => {
            if (!name) return null;
            const k = name.toLowerCase();
            if (!map.has(k)) map.set(k, (await tx[model].create({ data: { tenantId: t, name } })).id);
            return map.get(k);
        };
        for (const r of todo) {
            const p = await tx.product.create({ data: {
                tenantId: t, type: 'STANDARD', name: r.name, sku: r.sku, barcode: r.barcode,
                categoryId: await idFor(cats, 'category', r.category), brandId: await idFor(brands, 'brand', r.brand),
                retailPrice: B(r.price), wholesalePrice: r.wholesale ? B(r.wholesale) : null, cost: B(r.cost),
                baseUnitId: (r.unit && unitOf.get(r.unit.toLowerCase())) || pcs, expiryDate: r.expiry ? new Date(r.expiry + 'T00:00:00Z') : null,
            } });
            if (r.stock) await stock.move(tx, { tenantId: t, productId: p.id, qty: r.stock, type: 'OPENING', refNo: 'CSV import', userId: req.user.id });
        }
        return todo.length;
    }, { timeout: 180000 });
    await audit(req, { action: 'inventory.product_import', summary: `${n} product(s) imported from a file${skipped ? `, ${skipped} already in HisabPro skipped` : ''}` });
    res.json({ imported: n, skipped });
});

// ── Stock & Price Management and the Product Cost Price List ──
// One page to change the retail / wholesale / cost price and the stock of one product, of the ticked ones or of all of them,
// without opening products one by one. Every change is kept in StockPriceLog (before → after, who, why).
// who may open Stock & Price Management (cost prices in it only with cost.view; the Product Cost Price List needs cost.view)
const COSTS = can('inventory.add', 'inventory.edit', 'purchases.manage', 'reports.view');
const STOCK_REASONS = { OPENING: 'Opening stock', PURCHASE: 'Purchase stock', RETURN: 'Customer return', DAMAGED: 'Damaged stock', ADJUSTMENT: 'Manual adjustment' };
const PRICE_FIELDS = [['retailPrice', 'RETAIL'], ['wholesalePrice', 'WHOLESALE'], ['cost', 'COST']];
const by = user => ({ userId: user.id, userName: user.name || user.email || '' });
const big = v => (v === null || v === undefined ? null : B(N(v)));
// a history row for each price that changed between cur and next (product rows or plain objects, paisa or BigInt)
function priceLogs(cur, next, { tenantId, user, reason = 'PRICE', note = '', batchId = null, date = new Date() }) {
    const out = [];
    for (const [k, field] of PRICE_FIELDS) {
        if (next[k] === undefined) continue;
        const a = cur[k] === null || cur[k] === undefined ? null : N(cur[k]), b = next[k] === null ? null : N(next[k]);
        if (a === b) continue;
        out.push({ tenantId, productId: cur.id, productName: cur.name, field, oldPrice: big(a), newPrice: big(b), reason, note, batchId, date, ...by(user) });
    }
    return out;
}
const stockLog = (p, before, after, { tenantId, user, reason, note = '', batchId = null, date = new Date() }) => ({ tenantId, productId: p.id, productName: p.name, field: 'STOCK', oldQty: before, newQty: after, reason, note, batchId, date, ...by(user) });
const logRows = (tx, rows) => (rows.length ? tx.stockPriceLog.createMany({ data: rows }) : null);

router.get('/stock-price', COSTS, async (req, res) => {
    const t = req.user.tenantId;
    const cost = seeCost(req);
    const [list, maps, levels, counter, vendors] = await Promise.all([
        prisma.product.findMany({ where: { tenantId: t, deletedAt: null, type: { not: 'VARIANT' } }, orderBy: { name: 'asc' } }),
        namesMaps(t),
        stock.levels(t),
        stock.levelsAt(t, null), // the shop counter only: the rest is in godowns / addas (phone app)
        prisma.party.findMany({ where: { tenantId: t, type: 'VENDOR', deletedAt: null }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    ]);
    res.json({
        products: list.map(p => ({
            id: p.id, name: p.name, type: p.type, sku: p.sku, barcode: p.barcode, active: p.active, parentId: p.parentId, variantLabel: p.variantLabel,
            flavor: p.flavorId && maps.flavors[p.flavorId] ? maps.flavors[p.flavorId].name : '',
            // low-stock alert: the quantity the user set (null = not set) and whether it is on
            stockAlert: p.type === 'SERVICE' ? null : p.stockAlert, stockAlertOn: p.stockAlertOn !== false,
            categoryId: p.categoryId, category: p.categoryId && maps.cats[p.categoryId] ? maps.cats[p.categoryId].name : '',
            brandId: p.brandId, brand: p.brandId && maps.brands[p.brandId] ? maps.brands[p.brandId].name : '',
            baseUnit: p.baseUnitId && maps.units[p.baseUnitId] ? maps.units[p.baseUnitId].shortCode : '',
            baseUnitId: p.baseUnitId, altUnits: parseUnits(p.altUnits),
            stock: p.type === 'SERVICE' ? null : levels[p.id] || 0,
            elsewhere: p.type === 'SERVICE' ? 0 : Calc.q3((levels[p.id] || 0) - (counter[p.id] || 0)), // part of the stock kept in godowns / addas
            retailPrice: N(p.retailPrice), wholesalePrice: p.wholesalePrice === null ? null : N(p.wholesalePrice), ...(cost ? { cost: N(p.cost) } : {}), updatedAt: p.updatedAt,
        })),
        vendors,
        units: Object.values(maps.units).sort((a, b) => a.name.localeCompare(b.name)).map(u => ({ id: u.id, name: u.name, shortCode: u.shortCode })),
        canEdit: Perms.has(req.user, 'inventory.edit'),
        canSeeCost: cost,
    });
});

// the products bought from one supplier (the Supplier filter)
router.get('/stock-price/supplier/:id', COSTS, async (req, res) => {
    const t = req.user.tenantId;
    const purchases = await prisma.purchase.findMany({ where: { tenantId: t, vendorId: req.params.id, deletedAt: null }, select: { id: true } });
    const ids = purchases.map(p => p.id);
    const items = ids.length ? await prisma.purchaseItem.groupBy({ by: ['productId'], where: { tenantId: t, purchaseId: { in: ids }, deletedAt: null } }) : [];
    res.json(items.map(i => i.productId));
});

// save changes: [{ productId, retailPrice?, wholesalePrice?, cost? (paisa, wholesale null/0 = none), stock?: { op: ADD | REMOVE | SET, qty },
//   name?, baseUnitId? (null = none), altUnits? ([{ unitId, factor, price }] as on the product form: 1 base unit = factor alternate units) }]
// Only the fields sent are changed. Up to 500 products per call (the page sends bigger updates in parts). A new name shows at
// once in the POS, inventory and reports; bills already made keep the name they were printed with.
router.post('/stock-price/save', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const list = Array.isArray(b.changes) ? b.changes.filter(c => c && typeof c === 'object' && c.productId) : [];
    if (!list.length) throw new HttpError(400, 'Nothing to save.');
    if (list.length > 500) throw new HttpError(400, 'Save at most 500 products at a time.');
    const reason = oneOf(String(b.reason || 'ADJUSTMENT').toUpperCase(), Object.keys(STOCK_REASONS), 'Reason');
    const note = str(b.note, 200);
    const batchId = b.batchId && /^[0-9a-f-]{36}$/i.test(String(b.batchId)) ? String(b.batchId).toLowerCase() : require('crypto').randomUUID();
    if (!seeCost(req) && list.some(c => c.cost !== undefined)) throw new HttpError(403, 'Changing cost prices needs the "View cost price & profit" permission.');
    const changes = list.map((c, i) => {
        const o = { productId: String(c.productId) };
        if (c.retailPrice !== undefined) o.retailPrice = paisa(c.retailPrice, `Row ${i + 1} retail price`);
        if (c.wholesalePrice !== undefined) o.wholesalePrice = c.wholesalePrice === null || c.wholesalePrice === '' || Number(c.wholesalePrice) === 0 ? null : paisa(c.wholesalePrice, `Row ${i + 1} wholesale price`);
        if (c.cost !== undefined) o.cost = paisa(c.cost, `Row ${i + 1} cost price`);
        if (c.name !== undefined) o.name = need(c.name, `Row ${i + 1} name`, 160);
        if (c.baseUnitId !== undefined) o.baseUnitId = str(c.baseUnitId, 60) || null;
        if (c.altUnits !== undefined) o.altUnits = c.altUnits; // checked below, against the product's (new) base unit
        if (c.stock) {
            const op = oneOf(String(c.stock.op || '').toUpperCase(), ['ADD', 'REMOVE', 'SET'], `Row ${i + 1} stock change`);
            const qty = Calc.q3(num(c.stock.qty, `Row ${i + 1} stock quantity`, { min: 0, max: 1e9, allowEmpty: false }));
            o.stock = { op, qty };
        }
        return o;
    });
    const sums = { RETAIL: 0, WHOLESALE: 0, COST: 0, STOCK: 0 };
    const renamed = [];
    const result = await withTx(t, async tx => {
        renamed.length = 0; // (a retried transaction starts again)
        const products = await tx.product.findMany({ where: { tenantId: t, deletedAt: null, id: { in: [...new Set(changes.map(c => c.productId))] } } });
        // a resend of a batch (Apply pressed again after a later part failed) skips the products it already changed
        const done = new Set((await tx.stockPriceLog.findMany({ where: { tenantId: t, batchId, productId: { in: products.map(p => p.id) } }, select: { productId: true } })).map(r => r.productId));
        const byId = Object.fromEntries(products.map(p => [p.id, p]));
        // units sent must be this shop's
        const unitIds = new Set((await tx.unit.findMany({ where: { tenantId: t }, select: { id: true } })).map(u => u.id));
        const stockIds = changes.filter(c => c.stock).map(c => c.productId);
        const lv = stockIds.length ? await stock.levels(t, stockIds, tx) : {};
        const logs = [];
        const date = new Date();
        let updated = 0, unitsChanged = 0;
        for (const c of changes) {
            const p = byId[c.productId];
            if (!p) throw new HttpError(400, 'A product in the list no longer exists. Reload the page and try again.');
            if (p.type === 'VARIANT') throw new HttpError(400, `"${p.name}": change each colour / size separately.`);
            if (done.has(p.id)) continue;
            const data = {};
            for (const [k] of PRICE_FIELDS) if (c[k] !== undefined && (c[k] === null ? p[k] !== null : p[k] === null || N(p[k]) !== c[k])) data[k] = c[k] === null ? null : B(c[k]);
            const plog = priceLogs(p, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === null ? null : N(v)])), { tenantId: t, user: req.user, note, batchId, date });
            // name and units (the same rules as the product form: an alternate unit is never the base unit, each listed once)
            if (c.name !== undefined && c.name !== p.name) { data.name = c.name; renamed.push(`"${p.name}" → "${c.name}"`); }
            const base = c.baseUnitId !== undefined ? c.baseUnitId : p.baseUnitId;
            if (base && !unitIds.has(base)) throw new HttpError(400, `"${p.name}": that base unit no longer exists. Reload the page.`);
            if (c.baseUnitId !== undefined || c.altUnits !== undefined) {
                const alt = readAltUnits(c.altUnits !== undefined ? c.altUnits : parseUnits(p.altUnits), base);
                if (alt.some(u => !unitIds.has(u.unitId))) throw new HttpError(400, `"${p.name}": an alternate unit no longer exists. Reload the page.`);
                if (base !== p.baseUnitId) data.baseUnitId = base;
                if (JSON.stringify(alt) !== JSON.stringify(parseUnits(p.altUnits))) data.altUnits = JSON.stringify(alt);
                if (data.baseUnitId !== undefined || data.altUnits !== undefined) unitsChanged++;
            }
            if (Object.keys(data).length) { await tx.product.update({ where: { id: p.id }, data }); logs.push(...plog); for (const l of plog) sums[l.field]++; }
            let moved = false;
            if (c.stock) {
                if (p.type === 'SERVICE') throw new HttpError(400, `"${p.name}" is a service: it has no stock.`);
                if (p.type === 'SERIAL') throw new HttpError(400, `"${p.name}" is counted by serial / IMEI: add or remove its serials on the product.`);
                const now = lv[p.id] || 0;
                const delta = c.stock.op === 'ADD' ? c.stock.qty : c.stock.op === 'REMOVE' ? -c.stock.qty : Calc.q3(c.stock.qty - now);
                if (delta) {
                    const unitCost = data.cost !== undefined ? N(data.cost) : N(p.cost);
                    await stock.move(tx, { tenantId: t, productId: p.id, qty: delta, type: reason === 'OPENING' ? 'OPENING' : 'ADJUSTMENT', unitCost, refNo: 'Stock & Price', note: [STOCK_REASONS[reason], note].filter(Boolean).join(': '), date, userId: req.user.id });
                    lv[p.id] = Calc.q3(now + delta);
                    logs.push(stockLog(p, now, lv[p.id], { tenantId: t, user: req.user, reason, note, batchId, date }));
                    sums.STOCK++; moved = true;
                }
            }
            if (Object.keys(data).length || moved) updated++;
        }
        await logRows(tx, logs);
        return { updated, unitsChanged };
    }, { timeout: 120000 });
    if (result.updated) {
        const parts = [['RETAIL', 'retail price'], ['WHOLESALE', 'wholesale price'], ['COST', 'cost price'], ['STOCK', 'stock']].filter(([k]) => sums[k]).map(([k, l]) => `${l} ×${sums[k]}`);
        if (renamed.length) parts.push(`renamed ${renamed.length > 5 ? `×${renamed.length}` : renamed.join(', ')}`);
        if (result.unitsChanged) parts.push(`units ×${result.unitsChanged}`);
        await audit(req, { action: 'inventory.stock_price', summary: `Stock & Price Management: ${result.updated} product(s) changed (${parts.join(', ')})${sums.STOCK ? `; reason: ${STOCK_REASONS[reason].toLowerCase()}` : ''}${note ? ` — ${note}` : ''}` });
    }
    res.json({ updated: result.updated, batchId });
});

// ── Edit SKU / Barcode and Bulk SKU Edit (Stock & Price Management) ──
// changes: [{ productId, sku?, barcode? }] — only the codes change: never the stock, prices, cost or history. Every
// SKU and barcode must lead to one product (case ignored), inside the list and against every other product. Up to 1000
// products at a time. Each change is in the audit log with the old and the new code.
router.post('/stock-price/codes', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const list = Array.isArray(req.body?.changes) ? req.body.changes.filter(c => c && typeof c === 'object' && c.productId) : [];
    if (!list.length) throw new HttpError(400, 'Nothing to save.');
    if (list.length > 1000) throw new HttpError(400, 'Save at most 1000 products at a time.');
    const all = await prisma.product.findMany({ where: { tenantId: t, deletedAt: null }, select: { id: true, name: true, sku: true, barcode: true, type: true } });
    const byId = new Map(all.map(p => [p.id, p]));
    const next = new Map(all.map(p => [p.id, { sku: p.sku || '', barcode: p.barcode || '' }]));
    const changed = [];
    const seenIds = new Set();
    list.forEach((c, i) => {
        const id = String(c.productId);
        const p = byId.get(id);
        if (!p) throw new HttpError(400, 'A product in the list no longer exists. Reload the page and try again.');
        if (seenIds.has(id)) throw new HttpError(400, `"${p.name}" is in the list twice.`);
        seenIds.add(id);
        if (p.type === 'VARIANT') throw new HttpError(400, `"${p.name}": each colour / size / flavour has its own SKU; change those.`);
        const n = next.get(id);
        if (c.sku !== undefined) { const v = str(c.sku, 60); if (/[\r\n\t]/.test(String(c.sku))) throw new HttpError(400, `Row ${i + 1}: a SKU is one line.`); n.sku = v; }
        if (c.barcode !== undefined) { const v = str(c.barcode, 60); if (/\s/.test(v)) throw new HttpError(400, `"${p.name}": a barcode has no spaces.`); n.barcode = v; }
        if (n.sku !== (p.sku || '') || n.barcode !== (p.barcode || '')) changed.push(p);
    });
    if (!changed.length) return res.json({ updated: 0 });
    // every code once: SKUs among SKUs and barcodes among barcodes (case ignored), over all products after the change.
    // Only a clash with a product being changed counts (two old products that already share a code are left alone).
    const isChanged = new Set(changed.map(p => p.id));
    for (const [field, label] of [['sku', 'SKU'], ['barcode', 'Barcode']]) {
        const owners = new Map(); // code → products
        for (const p of all) {
            const v = next.get(p.id)[field].toLowerCase();
            if (v) owners.set(v, [...(owners.get(v) || []), p]);
        }
        for (const ps of owners.values()) {
            const mine = ps.find(p => isChanged.has(p.id) && next.get(p.id)[field] !== (p[field] || ''));
            if (ps.length > 1 && mine) {
                const theirs = ps.find(p => p !== mine);
                throw new HttpError(400, `${label} "${next.get(mine.id)[field]}" would be used by both "${mine.name}" and "${theirs.name}". Each ${label} must be different.`);
            }
        }
    }
    const rows = changed.map(p => ({ productId: p.id, name: p.name, oldSku: p.sku || '', newSku: next.get(p.id).sku, oldBarcode: p.barcode || '', newBarcode: next.get(p.id).barcode }));
    await withTx(t, async tx => {
        for (const r of rows) await tx.product.update({ where: { id: r.productId }, data: { sku: r.newSku, barcode: r.newBarcode } });
    }, { timeout: 120000 });
    // the audit log: one entry per 40 products, each with the old → new codes in its details
    const text = r => [r.oldSku !== r.newSku && `SKU "${r.oldSku || '—'}" → "${r.newSku || '—'}"`, r.oldBarcode !== r.newBarcode && `barcode "${r.oldBarcode || '—'}" → "${r.newBarcode || '—'}"`].filter(Boolean).join(', ');
    for (let i = 0; i < rows.length; i += 40) {
        const part = rows.slice(i, i + 40);
        await audit(req, {
            action: 'product.sku',
            summary: `Stock & Price Management: SKU / barcode changed for ${rows.length} product(s)${rows.length > 40 ? ` (part ${i / 40 + 1})` : ''}: ${part.slice(0, 5).map(r => `"${r.name}" ${text(r)}`).join('; ')}${part.length > 5 ? ` … and ${part.length - 5} more` : ''}`,
            details: { changes: part },
        });
    }
    res.json({ updated: rows.length });
});

// ── Low Stock Alert (Stock & Price Management): set, clear, switch on / off the alert of one or many products ──
// changes: [{ productId, stockAlert? (a quantity > 0, or null / '' = not set), stockAlertOn? }]. No automatic quantity:
// a product without one never shows as low. reorderLevel follows (the alert in force) for PCs that have not updated.
router.post('/stock-price/alerts', EDIT, async (req, res) => {
    const t = req.user.tenantId;
    const list = Array.isArray(req.body?.changes) ? req.body.changes.filter(c => c && typeof c === 'object' && c.productId) : [];
    if (!list.length) throw new HttpError(400, 'Nothing to save.');
    if (list.length > 2000) throw new HttpError(400, 'Save at most 2000 products at a time.');
    const ids = [...new Set(list.map(c => String(c.productId)))];
    const products = await prisma.product.findMany({ where: { tenantId: t, deletedAt: null, id: { in: ids } } });
    const byId = new Map(products.map(p => [p.id, p]));
    const todo = [];
    for (const [i, c] of list.entries()) {
        const p = byId.get(String(c.productId));
        if (!p) throw new HttpError(400, 'A product in the list no longer exists. Reload the page and try again.');
        if (p.type === 'SERVICE') throw new HttpError(400, `"${p.name}" is a service: it has no stock.`);
        const data = {};
        if (c.stockAlert !== undefined) {
            const q = c.stockAlert === null || c.stockAlert === '' ? null : num(c.stockAlert, `Row ${i + 1} alert quantity`, { max: 1e9, allowEmpty: false });
            data.stockAlert = q === null || q <= 0 ? null : Calc.q3(q);
        }
        if (c.stockAlertOn !== undefined) data.stockAlertOn = bool(c.stockAlertOn);
        const alert = data.stockAlert !== undefined ? data.stockAlert : p.stockAlert, on = data.stockAlertOn !== undefined ? data.stockAlertOn : p.stockAlertOn;
        if ((data.stockAlert === undefined || data.stockAlert === p.stockAlert) && (data.stockAlertOn === undefined || data.stockAlertOn === p.stockAlertOn)) continue;
        data.reorderLevel = alert !== null && alert > 0 && on !== false ? alert : 0;
        todo.push({ p, data });
    }
    if (todo.length) await withTx(t, async tx => { for (const x of todo) await tx.product.update({ where: { id: x.p.id }, data: x.data }); }, { timeout: 120000 });
    if (todo.length) {
        const say = x => { const d = x.data; return `"${x.p.name}" ${d.stockAlert !== undefined && d.stockAlert !== x.p.stockAlert ? `alert ${x.p.stockAlert ?? 'not set'} → ${d.stockAlert ?? 'not set'}` : ''}${d.stockAlertOn !== undefined && d.stockAlertOn !== x.p.stockAlertOn ? ` ${d.stockAlertOn ? 'switched on' : 'switched off'}` : ''}`.trim(); };
        await audit(req, { action: 'inventory.stock_alert', summary: `Low stock alert changed for ${todo.length} product(s): ${todo.slice(0, 5).map(say).join('; ')}${todo.length > 5 ? ` … and ${todo.length - 5} more` : ''}` });
    }
    res.json({ updated: todo.length });
});

// the history of price and stock changes (newest first)
router.get('/stock-price/history', COSTS, async (req, res) => {
    const t = req.user.tenantId;
    const where = { tenantId: t, deletedAt: null };
    if (req.query.productId) where.productId = String(req.query.productId);
    if (['RETAIL', 'WHOLESALE', 'COST', 'STOCK'].includes(req.query.field)) where.field = req.query.field;
    if (!seeCost(req)) where.field = where.field === 'COST' ? '-' : where.field ? where.field : { not: 'COST' };
    const q = str(req.query.q, 100);
    if (q) where.productName = ci(q);
    if (req.query.from || req.query.to) {
        const tz = (await require('../services/settings').get(t, 'localization')).timezone;
        const r = require('../lib/dates').range('custom', { from: req.query.from, to: req.query.to || req.query.from, tz });
        where.date = { gte: r.from, lt: r.to };
    }
    const rows = await prisma.stockPriceLog.findMany({ where, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: Math.min(Number(req.query.limit) || 1000, 3000) });
    res.json(rows.map(r => ({ id: r.id, date: r.date, productId: r.productId, productName: r.productName, field: r.field, oldPrice: r.oldPrice === null ? null : N(r.oldPrice), newPrice: r.newPrice === null ? null : N(r.newPrice), oldQty: r.oldQty, newQty: r.newQty, reason: r.reason, reasonLabel: r.reason === 'PRICE' ? 'Price change' : STOCK_REASONS[r.reason] || r.reason, note: r.note, userName: r.userName, batchId: r.batchId })));
});

// ── the POS catalog: everything sellable, with stock, prices, units and category names ──
router.get('/catalog', can('sales.create', 'purchases.manage', 'inventory.add', 'inventory.edit'), async (req, res) => {
    const t = req.user.tenantId;
    // all four reads at once: stock levels of every product of the client (the list picks the ones it shows)
    const [list, maps, levels, serialCounts] = await Promise.all([
        prisma.product.findMany({ where: { tenantId: t, deletedAt: null, active: true, type: { not: 'VARIANT' } }, orderBy: { name: 'asc' } }),
        namesMaps(t),
        stock.levels(t),
        prisma.productSerial.groupBy({ by: ['productId'], where: { tenantId: t, deletedAt: null, status: 'IN_STOCK' }, _count: true }),
    ]);
    // cashiers do not see what the shop paid for goods
    const cost = seeCost(req);
    res.json(list.map(p => { const v = { ...productView(p, maps, levels), serialsInStock: (serialCounts.find(s => s.productId === p.id) || {})._count || 0 }; if (!cost) delete v.cost; return v; }));
});

// serials in stock of a product (POS picks one)
router.get('/products/:id/serials', can('sales.create', 'inventory.edit', 'purchases.manage'), async (req, res) => {
    const rows = await prisma.productSerial.findMany({ where: { tenantId: req.user.tenantId, productId: req.params.id, deletedAt: null, status: req.query.all ? undefined : 'IN_STOCK' }, orderBy: { serial: 'asc' } });
    res.json(rows.map(s => ({ id: s.id, serial: s.serial, status: s.status })));
});

module.exports = { router, mount: '/api/inventory', namesMaps, productView, parseUnits };
