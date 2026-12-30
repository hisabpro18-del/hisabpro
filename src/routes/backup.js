// Database Backups: storage health, a full JSON download of the client's business data, and a merge-only import
// (rows whose id is new are added with this client's tenantId; rows that already exist are skipped; nothing is overwritten).
// The format, the download builder and the import live in services/cloud-backup.js (shared with the cloud backups).
const express = require('express');
const { prisma, isDesktop } = require('../db');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const { BOTH, delegate } = require('../sync/registry');
const backups = require('../services/cloud-backup');

const router = express.Router();
router.use(authenticate);
const MANAGE = can('settings.manage');
// downloading all the shop's data is an export too: it also needs CSV / Excel / PDF export (data.export)
const EXPORT = can('data.export');

const QUOTA_BYTES = backups.QUOTA_BYTES;
// the import arrives as application/vnd.hisabpro.backup+json so the app-wide 3 MB JSON parser leaves it to this route
const BACKUP_TYPE = 'application/vnd.hisabpro.backup+json';
const bigJson = express.json({ limit: isDesktop ? '300mb' : '16mb', type: [BACKUP_TYPE, 'application/json'] });

const plain = v => (typeof v === 'bigint' ? Number(v) : v);

// ── storage health (approximate: rows × average row size, per table) ──
router.get('/storage', MANAGE, async (req, res) => {
    const t = req.user.tenantId;
    const tables = [];
    for (const model of [...BOTH, 'AuditLog']) {
        const d = prisma[delegate(model)];
        const rows = await d.count({ where: { tenantId: t } });
        let bytes = 0;
        if (rows) {
            const sample = await d.findMany({ where: { tenantId: t }, take: 25, orderBy: { createdAt: 'desc' } });
            const avg = sample.reduce((a, r) => a + JSON.stringify(r, (k, v) => plain(v)).length, 0) / sample.length;
            bytes = Math.round(rows * avg * 1.5); // + indexes and storage overhead
        }
        tables.push({ name: model, rows, bytes });
    }
    // the shop's cloud backup copies (server only) take room too: their real stored size
    if (!isDesktop) {
        const b = await prisma.backup.aggregate({ where: { tenantId: t }, _sum: { bytes: true }, _count: true });
        tables.push({ name: 'CloudBackup', rows: b._count || 0, bytes: Number(b._sum.bytes || 0) });
    }
    const used = tables.reduce((a, x) => a + x.bytes, 0);
    const usedPct = Math.min(100, Math.round((used / QUOTA_BYTES) * 1000) / 10);
    res.json({ tables: tables.sort((a, b) => b.bytes - a.bytes), rows: tables.reduce((a, x) => a + x.rows, 0), usedBytes: used, quotaBytes: QUOTA_BYTES, usedPct, freePct: Math.round((100 - usedPct) * 10) / 10, healthy: usedPct < 80 });
});

// ── download ──
router.get('/download', MANAGE, EXPORT, async (req, res) => {
    const t = req.user.tenantId;
    const exportedAt = new Date();
    const { json, rows } = await backups.backupJson(t, req.tenant ? req.tenant.name : '');
    const safe = String((req.tenant && req.tenant.name) || 'shop').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'shop';
    await audit(req, { action: 'backup.download', summary: `Backup downloaded (${rows} records)` });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="hisabpro-backup-${safe}-${exportedAt.toISOString().slice(0, 10)}.json"`);
    res.send(json);
});

// ── import (merge only) ──
router.post('/import', MANAGE, bigJson, async (req, res) => {
    const b = req.body;
    const r = await backups.mergeImport(req.user.tenantId, b);
    await audit(req, { action: 'backup.import', summary: `Backup imported from "${String((b.tenant && b.tenant.name) || 'unknown shop').slice(0, 80)}": ${r.totalAdded} records added, ${r.totalSkipped} already present (skipped)` });
    res.json(r);
});

module.exports = { router, mount: '/api/backup', BACKUP_TYPE };
