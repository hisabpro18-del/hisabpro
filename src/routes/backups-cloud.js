// Cloud backups of the shop (Database Backups → Cloud backup): status, the list of stored copies, Back up now, download
// a copy (the same backup file as Download Backup) and Restore (the merge-only import from a copy). Cloud only: a PC has
// no Backup table — its data reaches the cloud through sync and is backed up there.
const express = require('express');
const { prisma } = require('../db');
const { HttpError } = require('../lib/http');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const backups = require('../services/cloud-backup');

const router = express.Router();
router.use(authenticate);
const MANAGE = can('settings.manage');
// downloading all the shop's data is an export too: it also needs CSV / Excel / PDF export (data.export)
const EXPORT = can('data.export');
const COOLDOWN_MS = 60000; // Back up now: at most once a minute

const day = d => new Date(d).toISOString().slice(0, 10);
const shopSlug = req => String((req.tenant && req.tenant.name) || 'shop').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'shop';

// { auto, keepDays, count, running, lastOkAt, lastFailedAt, lastError, failing } (also read by the dashboard)
router.get('/status', MANAGE, async (req, res) => res.json(await backups.status(req.user.tenantId)));

router.get('/', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const [status, items] = await Promise.all([
        backups.status(t),
        prisma.backup.findMany({ where: { tenantId: t }, orderBy: { createdAt: 'desc' }, take: 60, select: backups.VIEW }),
    ]);
    res.json({ status, items: items.map(({ tenantId, sha256, ...x }) => x) });
});

router.post('/run', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    if (await prisma.backup.count({ where: { tenantId: t, status: 'RUNNING' } })) throw new HttpError(409, 'A backup is being made right now. Wait a moment.');
    const last = await prisma.backup.findFirst({ where: { tenantId: t, kind: 'MANUAL' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
    if (last && Date.now() - last.createdAt < COOLDOWN_MS) throw new HttpError(400, 'A backup was just made. Try again in a minute.');
    const r = await backups.run(t, { kind: 'MANUAL', userName: req.user.name || req.user.email, req });
    const { tenantId, sha256, ...row } = r;
    res.json(row);
});

// a stored copy, opened: the same file Download Backup gives (it can be imported on Database Backups)
router.get('/:id/download', MANAGE, EXPORT, async (req, res) => {
    const { row, json } = await backups.openCopy(req.user.tenantId, req.params.id);
    await audit(req, { action: 'backup.download', summary: `Cloud backup of ${day(row.createdAt)} downloaded (${row.rows} records)` });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="hisabpro-backup-${shopSlug(req)}-${day(row.createdAt)}.json"`);
    res.send(json);
});

// Restore = merge only: records missing from the shop (lost or removed for good) come back; records that are here are
// left exactly as they are (nothing is overwritten or deleted)
router.post('/:id/restore', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const { row, json } = await backups.openCopy(t, req.params.id);
    let b;
    try { b = JSON.parse(json); } catch { throw new HttpError(400, 'This backup copy is damaged.'); }
    if (!b.tenant || b.tenant.id !== t) throw new HttpError(400, 'This backup belongs to another shop.');
    const r = await backups.mergeImport(t, b);
    await audit(req, { action: 'backup.restore', summary: `Restored from the cloud backup of ${day(row.createdAt)}: ${r.totalAdded} records added back, ${r.totalSkipped} already present (left as they are)` });
    res.json({ ...r, backup: { id: row.id, createdAt: row.createdAt } });
});

module.exports = { router, mount: '/api/backups', cloudOnly: true };
