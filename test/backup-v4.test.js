// Automatic cloud backup: encrypted copies in the Backup table, retention, failures, status, download / restore, and
// one shop never reaching another shop's copies.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const H = require('./helpers');
const { prisma } = require('../src/db');
const backups = require('../src/services/cloud-backup');

test('cloud backup: encrypted daily copies, retention, failures, download, restore', async t => {
    const h = await H.setup({ name: 'Cloud Backup Shop' });
    const other = await H.setup({ name: 'Other Backup Shop' });
    const T = h.tenantId;
    const p = (await h.post('/api/inventory/products', { name: 'Backup Biscuit', retailPrice: 5000, cost: 3000, openingStock: 12 })).data;
    assert.ok(p.id);
    const cust = (await h.post('/api/parties', { type: 'CUSTOMER', name: 'Backup Customer', phone: '0300-1112223' })).data;
    assert.ok(cust.id);
    backups._setSizeProbe(async () => 10 * 1024 * 1024); // a small database

    let first;
    await t.test('a run stores an encrypted, compressed copy that opens to the same data', async () => {
        first = await backups.run(T, { kind: 'AUTO' });
        assert.equal(first.status, 'OK');
        assert.ok(first.rows >= 3 && first.bytes > 0 && first.rawBytes > first.bytes, 'compressed');
        const row = await prisma.backup.findUnique({ where: { id: first.id } });
        assert.equal(Buffer.from(row.data).subarray(0, 4).toString(), 'HPB1');
        assert.ok(!Buffer.from(row.data).includes(Buffer.from('Backup Biscuit')), 'not readable without the key');
        const json = backups.open(row.data, T);
        assert.equal(crypto.createHash('sha256').update(json).digest('hex'), row.sha256);
        const b = JSON.parse(json);
        assert.equal(b.app, 'HisabPro'); assert.equal(b.kind, 'backup'); assert.equal(b.tenant.id, T);
        assert.ok(b.tables.Product.some(x => x.id === p.id && x.name === 'Backup Biscuit'));
        assert.ok(b.tables.Party.some(x => x.id === cust.id));
        assert.equal(b.counts.Product, b.tables.Product.length);
        assert.ok(b.users.every(u => !('passwordHash' in u)));
        // the same format as Download Backup (today's data)
        const now = await backups.backupJson(T, 'x');
        assert.deepEqual(Object.keys(JSON.parse(now.json).tables), Object.keys(b.tables));
        // bound to the shop: another shop's id cannot open it
        assert.throws(() => backups.open(row.data, other.tenantId), /does not belong/);
    });

    await t.test('status endpoint and list (owner only)', async () => {
        const s = (await h.get('/api/backups/status')).data;
        assert.equal(s.auto, true); assert.equal(s.keepDays, 7); assert.equal(s.count, 1);
        assert.ok(s.lastOkAt); assert.equal(s.lastError, ''); assert.equal(s.failing, false);
        const list = (await h.get('/api/backups')).data;
        assert.equal(list.items.length, 1);
        assert.ok(!('data' in list.items[0]) && !('sha256' in list.items[0]));
        const cashier = await h.user('CASHIER', ['sales.create']);
        assert.equal((await h.get('/api/backups/status', cashier)).status, 403);
        assert.equal((await h.post('/api/backups/run', {}, cashier)).status, 403);
    });

    await t.test('another shop cannot see, download or restore this shop\'s copies', async () => {
        assert.equal((await other.get(`/api/backups/${first.id}/download`)).status, 404);
        assert.equal((await other.post(`/api/backups/${first.id}/restore`)).status, 404);
        assert.equal((await other.get('/api/backups')).data.items.length, 0);
    });

    await t.test('download gives the backup file; restore brings back a lost record and changes nothing else', async () => {
        const d = await h.get(`/api/backups/${first.id}/download`);
        assert.equal(d.status, 200);
        assert.ok(d.data.tables.Product.some(x => x.id === p.id));
        // the product is lost (gone from the database, e.g. damaged data), and the customer is renamed afterwards
        await prisma.stockMovement.deleteMany({ where: { tenantId: T, productId: p.id } });
        await prisma.product.delete({ where: { id: p.id } });
        await prisma.party.update({ where: { id: cust.id }, data: { name: 'Renamed Later' } });
        const r = await h.post(`/api/backups/${first.id}/restore`);
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.ok(r.data.added.Product >= 1 && r.data.added.StockMovement >= 1);
        assert.equal((await prisma.product.findUnique({ where: { id: p.id } })).name, 'Backup Biscuit');
        assert.equal((await prisma.party.findUnique({ where: { id: cust.id } })).name, 'Renamed Later', 'never overwritten');
        const logs = await prisma.auditLog.findMany({ where: { tenantId: T, action: { in: ['backup.ok', 'backup.download', 'backup.restore'] } } });
        assert.deepEqual([...new Set(logs.map(l => l.action))].sort(), ['backup.download', 'backup.ok', 'backup.restore']);
    });

    await t.test('retention: the last keepDays daily copies and 3 manual ones are kept', async () => {
        assert.equal((await h.put('/api/settings/backup', { keepDays: 3 })).data.keepDays, 3);
        assert.equal((await h.put('/api/settings/backup', { keepDays: 5 })).status, 400);
        for (let i = 0; i < 4; i++) await backups.run(T, { kind: 'AUTO' });
        for (let i = 0; i < 4; i++) await backups.run(T, { kind: 'MANUAL', userName: 'Owner' });
        const rows = await prisma.backup.findMany({ where: { tenantId: T, status: 'OK' }, select: { kind: true } });
        assert.equal(rows.filter(r => r.kind === 'AUTO').length, 3);
        assert.equal(rows.filter(r => r.kind === 'MANUAL').length, 3);
        // all copies of a shop stay under the shop's cap (the oldest go first; the newest 2 always stay)
        const one = (await prisma.backup.findFirst({ where: { tenantId: T, status: 'OK' }, orderBy: { createdAt: 'desc' } })).bytes;
        backups._setShopCap(Math.floor(one * 3.5));
        await backups.run(T, { kind: 'AUTO' });
        assert.equal(await prisma.backup.count({ where: { tenantId: T, status: 'OK' } }), 3);
        backups._setShopCap(1);
        await backups.run(T, { kind: 'MANUAL' });
        assert.equal(await prisma.backup.count({ where: { tenantId: T, status: 'OK' } }), 2, 'the newest 2 always stay');
        backups._setShopCap(30 * 1024 * 1024);
        // Back up now from the page: once a minute
        const now1 = await h.post('/api/backups/run');
        assert.equal(now1.status, 400, 'a manual copy was just made');
    });

    await t.test('a full database: no new copy, the failure is recorded and shown', async () => {
        backups._setSizeProbe(async () => 450 * 1024 * 1024);
        const r = await backups.run(T, { kind: 'AUTO' });
        assert.equal(r.status, 'FAILED');
        assert.match(r.error, /90% full/);
        const row = await prisma.backup.findUnique({ where: { id: r.id } });
        assert.equal(row.data, null);
        const s = (await h.get('/api/backups/status')).data;
        assert.equal(s.failing, true); assert.match(s.lastError, /full/); assert.ok(s.lastFailedAt);
        assert.ok(await prisma.auditLog.findFirst({ where: { tenantId: T, action: 'backup.failed' } }));
        backups._setSizeProbe(async () => 10 * 1024 * 1024);
        const ok = await backups.run(T, { kind: 'AUTO' });
        assert.equal(ok.status, 'OK');
        assert.equal((await h.get('/api/backups/status')).data.failing, false, 'a good copy after the failure clears it');
    });

    await t.test('daily run: once a day from 02:00 shop time, skipped when switched off', async () => {
        await prisma.backup.deleteMany({ where: { tenantId: T } });
        const at = hhmm => new Date(`2031-03-10T${hhmm}:00+05:00`); // Asia/Karachi
        assert.equal(await backups.daily(at('01:30'), { only: [T] }), null, 'before 02:00');
        const r = await backups.daily(at('02:10'), { only: [T] });
        assert.deepEqual(r, [{ tenantId: T, status: 'OK' }]);
        await prisma.backup.updateMany({ where: { tenantId: T }, data: { createdAt: at('02:10') } }); // made "that day"
        assert.equal(await backups.daily(at('02:20'), { only: [T] }), null, 'already made today');
        assert.equal(await backups.daily(at('05:00'), { only: [T] }), null);
        assert.equal((await backups.daily(new Date(at('02:10').getTime() + 86400000), { only: [T] })).length, 1, 'next day');
        // a failed try is tried again after 30 minutes, at most 3 times a day
        await prisma.backup.deleteMany({ where: { tenantId: T } });
        backups._setSizeProbe(async () => 450 * 1024 * 1024);
        assert.equal((await backups.daily(at('03:00'), { only: [T] }))[0].status, 'FAILED');
        await prisma.backup.updateMany({ where: { tenantId: T }, data: { createdAt: at('03:00') } });
        assert.equal(await backups.daily(at('03:10'), { only: [T] }), null, 'waits 30 minutes');
        assert.equal((await backups.daily(at('03:40'), { only: [T] })).length, 1);
        backups._setSizeProbe(async () => 10 * 1024 * 1024);
        // switched off
        await prisma.backup.deleteMany({ where: { tenantId: T } });
        await h.put('/api/settings/backup', { auto: false });
        assert.equal(await backups.daily(at('04:00'), { only: [T] }), null);
        assert.equal((await h.get('/api/backups/status')).data.auto, false);
        // a run that died with the server is closed and tried again
        await h.put('/api/settings/backup', { auto: true });
        await prisma.backup.create({ data: { tenantId: T, kind: 'AUTO', status: 'RUNNING', createdAt: new Date(at('04:00').getTime() - 2 * 3600000) } });
        const again = await backups.daily(at('04:00'), { only: [T] });
        assert.equal(again.length, 1);
        assert.ok(await prisma.backup.findFirst({ where: { tenantId: T, status: 'FAILED', error: { startsWith: 'The backup was interrupted' } } }));
    });

    await t.test('storage page counts the cloud copies', async () => {
        const st = (await h.get('/api/backup/storage')).data;
        assert.ok(st.tables.some(x => x.name === 'CloudBackup' && x.rows >= 1 && x.bytes > 0));
    });
});
