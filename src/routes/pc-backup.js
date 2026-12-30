// Windows app only: the backup files kept in a folder on this PC (services/pc-backup.js).
const express = require('express');
const { authenticate, can } = require('../auth');
const { audit } = require('../audit');
const pcBackup = require('../services/pc-backup');

const router = express.Router();
router.use(authenticate);
const MANAGE = can('settings.manage');

router.get('/', MANAGE, (req, res) => res.json(pcBackup.status()));
// a copy of all the shop's data is an export too: it also needs CSV / Excel / PDF export (data.export)
router.post('/', MANAGE, can('data.export'), async (req, res) => {
    const r = await pcBackup.save();
    await audit(req, { action: 'backup.download', summary: `Backup saved on this PC (${r.rows} records)` });
    res.json(r);
});

module.exports = { router, mount: '/api/pc-backup', desktopOnly: true };
