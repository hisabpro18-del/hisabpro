// Photos attached on the phone app: a bill image, a bank slip / transfer screenshot, a bilty photo. The phone shrinks
// each picture to a small JPEG first (about 60–120 KB); the server keeps it as bytes (never synced to the shop PCs)
// and limits every shop to a total (ATTACHMENT_QUOTA_MB, 25 MB by default) so the database plan is not filled up.
const express = require('express');
const { prisma, withTx } = require('../db');
const { HttpError, oneOf, str } = require('../lib/http');
const { authenticate, can } = require('../auth');

const router = express.Router();
router.use(authenticate);

const USE = can('parties.manage', 'finance.manage', 'inventory.add', 'inventory.edit');
const MAX_BYTES = 250 * 1024; // one photo, after the phone has shrunk it
const PER_REF = 4; // photos of one kind on one entry / payment / slip (e.g. 4 bank slips and 4 bill images)
const quota = () => Math.max(1, Number(process.env.ATTACHMENT_QUOTA_MB) || 25) * 1024 * 1024;
const KINDS = ['BILL', 'SLIP', 'BILTY'];
const REFS = { LEDGER: 'ledgerEntry', PAYMENT: 'payment', STOCK_SLIP: 'stockSlip' };

async function used(tenantId) {
    const r = await prisma.attachment.aggregate({ where: { tenantId, deletedAt: null }, _sum: { bytes: true } });
    return r._sum.bytes || 0;
}

// what the shop has used of its photo space
router.get('/usage', USE, async (req, res) => {
    const u = await used(req.user.tenantId);
    res.json({ usedBytes: u, quotaBytes: quota(), usedPct: Math.round(u / quota() * 1000) / 10 });
});

// the photos of some entries / payments / slips (no picture data): ?refIds=a,b,c
router.get('/', USE, async (req, res) => {
    const ids = String(req.query.refIds || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 2000);
    if (!ids.length) return res.json([]);
    const rows = await prisma.attachment.findMany({ where: { tenantId: req.user.tenantId, deletedAt: null, refId: { in: ids } }, select: { id: true, refId: true, refType: true, kind: true, bytes: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
    res.json(rows);
});

// one photo, as a data: URL the page can show
router.get('/:id', USE, async (req, res) => {
    const a = await prisma.attachment.findFirst({ where: { id: req.params.id, tenantId: req.user.tenantId, deletedAt: null } });
    if (!a) throw new HttpError(404, 'Photo not found.');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.json({ id: a.id, refId: a.refId, refType: a.refType, kind: a.kind, mime: a.mime, bytes: a.bytes, createdAt: a.createdAt, dataUrl: `data:${a.mime};base64,${Buffer.from(a.data).toString('base64')}` });
});

// add a photo: { kind, refType, refId, dataUrl } — the entry / payment / slip must be this shop's
router.post('/', USE, async (req, res) => {
    const t = req.user.tenantId;
    const b = req.body || {};
    const kind = oneOf(String(b.kind || '').toUpperCase(), KINDS, 'Photo type');
    const refType = oneOf(String(b.refType || '').toUpperCase(), Object.keys(REFS), 'Attached to');
    const refId = str(b.refId, 60);
    if (!refId) throw new HttpError(400, 'Save the entry first, then add the photo.');
    const owner = await prisma[REFS[refType]].findFirst({ where: { id: refId, tenantId: t, deletedAt: null }, select: { id: true } });
    if (!owner) throw new HttpError(400, 'That entry was not found.');
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(b.dataUrl || ''));
    if (!m) throw new HttpError(400, 'The photo must be a JPG, PNG or WebP picture.');
    const data = Buffer.from(m[2], 'base64');
    if (!data.length) throw new HttpError(400, 'The photo is empty.');
    if (data.length > MAX_BYTES) throw new HttpError(400, 'The photo is too large. Take it again (the app makes it smaller by itself).');
    // counted and saved under the shop's lock: two photos sent at once cannot both slip past a limit
    const a = await withTx(t, async tx => {
        const onRef = await tx.attachment.count({ where: { tenantId: t, refId, kind, deletedAt: null } });
        if (onRef >= PER_REF) throw new HttpError(400, `At most ${PER_REF} photos of one kind on one entry.`);
        const u = (await tx.attachment.aggregate({ where: { tenantId: t, deletedAt: null }, _sum: { bytes: true } }))._sum.bytes || 0;
        if (u + data.length > quota()) throw new HttpError(400, `The shop's photo space (${Math.round(quota() / 1048576)} MB) is full. Remove old photos, or ask HisabPro for more space.`);
        return tx.attachment.create({ data: { tenantId: t, kind, refType, refId, mime: m[1], data, bytes: data.length, userId: req.user.id } });
    });
    res.json({ id: a.id, refId, refType, kind, bytes: a.bytes, createdAt: a.createdAt });
});

router.delete('/:id', USE, async (req, res) => {
    const a = await prisma.attachment.findFirst({ where: { id: req.params.id, tenantId: req.user.tenantId, deletedAt: null }, select: { id: true } });
    if (!a) throw new HttpError(404, 'Photo not found.');
    // removed for good (photos are not synced): the space is free again at once
    await prisma.attachment.delete({ where: { id: a.id } });
    res.json({ ok: true });
});

// cloud only: the shop PCs have no photo table (photos are taken on the phone, which talks to the cloud)
module.exports = { router, mount: '/api/attachments', cloudOnly: true };
