// Backups of one client's business data, in one format for all three uses:
//   - Database Backups → Download Backup (a JSON file the shop keeps) and Import Backup (merge only)
//   - the automatic cloud backup: every day the server makes the same JSON, compresses it (Brotli), encrypts it with
//     AES-256-GCM and keeps the last copies in the Backup table (server only; a PC never has it)
//   - Restore from a cloud backup = the same merge-only import, read from a stored copy instead of an uploaded file
// The free database plan is 500 MB, so a copy is compressed (a shop with 5,000 bills: 24 MB of JSON → 1.9 MB stored),
// only the last few are kept (and at most SHOP_CAP of copies per shop), and no copy is made while the database is above
// 80 % full.
const crypto = require('crypto');
const zlib = require('zlib');
const { prisma, Prisma, isDesktop } = require('../db');
const { HttpError } = require('../lib/http');
const { BOTH, delegate } = require('../sync/registry');
const { audit } = require('../audit');
const limits = require('../limits');
const settings = require('./settings');
const dates = require('../lib/dates');
const config = require('../config');
const pkg = require('../../package.json');

const APP = 'HisabPro';
const FORMAT = 1;
const QUOTA_BYTES = 500 * 1024 * 1024;
const GUARD_PCT = 80; // no new cloud copy above this much of the database plan
const PAGE = 2000; // rows read at a time
const MANUAL_KEEP = 3; // "Back up now" copies kept, next to the daily ones
const FAILED_KEEP = 10; // failed attempts kept (they hold no data)
let SHOP_CAP = 30 * 1024 * 1024; // all of one shop's copies together; the oldest go first (the newest 2 always stay)
const KEEP_MIN = 2;
// Brotli quality 6 with a 16 MB window: half the size of gzip for the same time (JSON full of repeated ids and names)
const BROTLI = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6, [zlib.constants.BROTLI_PARAM_LGWIN]: 24 } };
const WINDOW_FROM = 2; // daily copies from 02:00 shop time (the quietest hours) …
const PER_TICK = 3; // … a few shops per scheduler tick, so a busy hour never waits on backups
const STALE_MIN = 60; // a run still "RUNNING" after this long died with the server
const RETRY_MIN = 30; // a failed daily copy is tried again after this long (3 tries a day)

const plain = v => (typeof v === 'bigint' ? Number(v) : v);
const chunks = (list, n = 500) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };
const tick = () => new Promise(r => setImmediate(r)); // let waiting requests run between pages

// ── the backup JSON, written piece by piece ──
// write(text) is called with consecutive parts of one JSON document; rows are read PAGE at a time (never the whole
// table in memory). Same shape as before: { app, kind, format, version, exportedAt, tenant, users, tables, counts }.
async function writeBackup(tenantId, tenantName, write) {
    const exportedAt = new Date();
    const counts = {};
    await write(`{"app":${JSON.stringify(APP)},"kind":"backup","format":${FORMAT},"version":${JSON.stringify(pkg.version)},"exportedAt":${JSON.stringify(exportedAt)},"tenant":${JSON.stringify({ id: tenantId, name: tenantName || '' })}`);
    // for reference only (users are managed by HisabPro and are never imported); no password hashes, ever
    const users = await prisma.user.findMany({ where: { tenantId, deletedAt: null }, select: { name: true, email: true, role: true, active: true, createdAt: true } });
    await write(`,"users":${JSON.stringify(users)},"tables":{`);
    let firstTable = true;
    for (const model of BOTH) {
        const d = prisma[delegate(model)];
        await write(`${firstTable ? '' : ','}${JSON.stringify(model)}:[`);
        firstTable = false;
        let n = 0, cursor = null;
        for (;;) {
            const rows = await d.findMany({ where: { tenantId }, orderBy: { id: 'asc' }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
            if (!rows.length) break;
            await write(rows.map(r => (n++ ? ',' : '') + JSON.stringify(r, (k, v) => plain(v))).join(''));
            cursor = rows[rows.length - 1].id;
            if (rows.length < PAGE) break;
            await tick();
        }
        await write(']');
        counts[model] = n;
    }
    await write(`},"counts":${JSON.stringify(counts)}}`);
    return { counts, rows: Object.values(counts).reduce((a, b) => a + b, 0), exportedAt };
}

// the whole JSON as one string (Download Backup of today's data)
async function backupJson(tenantId, tenantName) {
    const parts = [];
    const r = await writeBackup(tenantId, tenantName, s => { parts.push(s); });
    return { ...r, json: parts.join('') };
}

// ── encryption: AES-256-GCM, the shop's id as additional data (a copy only opens for the shop it was made for) ──
// Key: HP_BACKUP_KEY when set (any long secret), else derived from JWT_SECRET. Stored blob:
//   "HPB1" | key fingerprint (4 bytes) | iv (12) | tag (16) | ciphertext (Brotli of the JSON)
const MAGIC = Buffer.from('HPB1');
function backupKey() {
    if (process.env.HP_BACKUP_KEY) return crypto.createHash('sha256').update(String(process.env.HP_BACKUP_KEY)).digest();
    if (!config.JWT_SECRET) throw new Error('No backup key: set HP_BACKUP_KEY (or JWT_SECRET).');
    return Buffer.from(crypto.hkdfSync('sha256', config.JWT_SECRET, 'hisabpro-cloud-backup', 'aes-256-gcm v1', 32));
}
const fingerprint = key => crypto.createHash('sha256').update(key).digest().subarray(0, 4);

function seal(packed, tenantId) {
    const key = backupKey(), iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(String(tenantId)));
    const body = Buffer.concat([c.update(packed), c.final()]);
    return Buffer.concat([MAGIC, fingerprint(key), iv, c.getAuthTag(), body]);
}
function open(blob, tenantId) {
    const b = Buffer.from(blob);
    if (b.length < 36 || !b.subarray(0, 4).equals(MAGIC)) throw new HttpError(400, 'This backup copy is damaged.');
    const key = backupKey();
    if (!b.subarray(4, 8).equals(fingerprint(key))) throw new HttpError(400, 'This backup copy was made with a different backup key, so it cannot be opened on this server.');
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(8, 20));
    d.setAAD(Buffer.from(String(tenantId)));
    d.setAuthTag(b.subarray(20, 36));
    let packed;
    try { packed = Buffer.concat([d.update(b.subarray(36)), d.final()]); } catch { throw new HttpError(400, 'This backup copy does not belong to this shop, or it is damaged.'); }
    return zlib.brotliDecompressSync(packed).toString('utf8');
}

// ── database size (the whole database counts against the plan, not only this shop) ──
let sizeProbe = async () => {
    if (isDesktop) return 0;
    const [r] = await prisma.$queryRawUnsafe('SELECT pg_database_size(current_database())::bigint AS bytes');
    return Number(r.bytes);
};
const _setSizeProbe = fn => { sizeProbe = fn; }; // tests
const _setShopCap = n => { SHOP_CAP = n; }; // tests

// ── one cloud backup of one shop ──
// kind AUTO (the daily one) or MANUAL (Back up now). Always leaves a row: OK with the encrypted copy, or FAILED with
// the reason, and an audit entry. Returns the row (without its data).
const VIEW = { id: true, tenantId: true, kind: true, status: true, rows: true, rawBytes: true, bytes: true, sha256: true, error: true, userName: true, createdAt: true, updatedAt: true };
async function run(tenantId, { kind = 'AUTO', userName = '', req = null } = {}) {
    if (isDesktop) throw new HttpError(400, 'Cloud backups are made on HisabPro online.');
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, name: true } });
    if (!tenant) throw new HttpError(404, 'Shop not found.');
    const row = await prisma.backup.create({ data: { tenantId, kind, status: 'RUNNING', userName }, select: VIEW });
    const who = req ? req : { ip: '', user: null };
    try {
        const used = await sizeProbe();
        if (used > QUOTA_BYTES * GUARD_PCT / 100) {
            throw Object.assign(new Error(`Database storage is ${Math.round(used / QUOTA_BYTES * 100)}% full (above ${GUARD_PCT}%), so no new cloud copy was made. Older copies are kept. Free up space or move to a bigger plan.`), { guard: true });
        }
        const pack = zlib.createBrotliCompress(BROTLI);
        const out = [];
        pack.on('data', c => out.push(c));
        const ended = new Promise((resolve, reject) => { pack.on('end', resolve); pack.on('error', reject); });
        const hash = crypto.createHash('sha256');
        let rawBytes = 0;
        const r = await writeBackup(tenantId, tenant.name, s => {
            const buf = Buffer.from(s, 'utf8');
            rawBytes += buf.length; hash.update(buf);
            if (!pack.write(buf)) return new Promise(res => pack.once('drain', res));
        });
        pack.end();
        await ended;
        const data = seal(Buffer.concat(out), tenantId);
        const done = await prisma.backup.update({ where: { id: row.id }, data: { status: 'OK', rows: r.rows, rawBytes, bytes: data.length, sha256: hash.digest('hex'), data }, select: VIEW });
        await trim(tenantId);
        await audit(who, { action: 'backup.ok', tenantId, summary: `Cloud backup ${kind === 'AUTO' ? '(daily)' : '(Back up now)'}: ${r.rows.toLocaleString('en-US')} records, ${kb(data.length)} stored` });
        return done;
    } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 500);
        const failed = await prisma.backup.update({ where: { id: row.id }, data: { status: 'FAILED', error: msg, data: null }, select: VIEW });
        await trim(tenantId);
        await audit(who, { action: 'backup.failed', tenantId, summary: `Cloud backup ${kind === 'AUTO' ? '(daily)' : '(Back up now)'} failed: ${msg}` });
        return failed;
    }
}
const kb = b => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

// keep the last keepDays daily copies, MANUAL_KEEP manual ones and FAILED_KEEP failed attempts; delete the rest
// (deleted for real: the space is what matters, and the table never syncs)
async function trim(tenantId) {
    const { keepDays } = await settings.get(tenantId, 'backup');
    const keep = { AUTO: Number(keepDays) || 7, MANUAL: MANUAL_KEEP };
    for (const kind of ['AUTO', 'MANUAL']) {
        const old = await prisma.backup.findMany({ where: { tenantId, kind, status: 'OK' }, orderBy: { createdAt: 'desc' }, skip: keep[kind], select: { id: true } });
        if (old.length) await prisma.backup.deleteMany({ where: { id: { in: old.map(x => x.id) } } });
    }
    const failed = await prisma.backup.findMany({ where: { tenantId, status: 'FAILED' }, orderBy: { createdAt: 'desc' }, skip: FAILED_KEEP, select: { id: true } });
    if (failed.length) await prisma.backup.deleteMany({ where: { id: { in: failed.map(x => x.id) } } });
    // all copies of the shop together stay under SHOP_CAP: the oldest go first, the newest KEEP_MIN always stay
    const kept = await prisma.backup.findMany({ where: { tenantId, status: 'OK' }, orderBy: { createdAt: 'desc' }, select: { id: true, bytes: true } });
    let total = 0;
    const over = kept.filter((x, i) => (total += x.bytes) > SHOP_CAP && i >= KEEP_MIN).map(x => x.id);
    if (over.length) await prisma.backup.deleteMany({ where: { id: { in: over } } });
}

// ── the daily run (scheduler, every few minutes): each shop with automatic backup on gets one copy per day, made at
// the first tick after 02:00 shop time (if the server was asleep then, the first tick after it wakes). A few shops per
// tick, one at a time. Two server instances: the RUNNING row of today is the claim.
async function daily(now = new Date(), { only } = {}) {
    if (isDesktop) return null;
    // a run that died with the server is closed first, so the next tick tries again
    await prisma.backup.updateMany({ where: { status: 'RUNNING', createdAt: { lt: new Date(now.getTime() - STALE_MIN * 60000) } }, data: { status: 'FAILED', error: 'The backup was interrupted (the server restarted). It runs again.' } });
    const tenants = await prisma.tenant.findMany({ where: { active: true, deletedAt: null, ...(only ? { id: { in: only } } : {}) }, select: { id: true }, orderBy: { createdAt: 'asc' } });
    const done = [];
    for (const t of tenants) {
        if (done.length >= PER_TICK) break;
        const b = await settings.get(t.id, 'backup');
        if (b.auto === false) continue;
        const tz = (await settings.get(t.id, 'localization')).timezone || 'Asia/Karachi';
        const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now));
        if (hour < WINDOW_FROM) continue;
        const day = dates.range('custom', { from: dates.ymd(now, tz), to: dates.ymd(now, tz), tz });
        const today = { tenantId: t.id, kind: 'AUTO', createdAt: { gte: day.from, lt: day.to } };
        // today's copy already made (or being made): nothing to do
        if (await prisma.backup.count({ where: { ...today, status: { in: ['OK', 'RUNNING'] } } })) continue;
        // a failed try is tried again half an hour later, at most 3 times a day (a full database stays full all day)
        const fails = await prisma.backup.findMany({ where: { ...today, status: 'FAILED' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
        if (fails.length >= 3 || (fails[0] && now - fails[0].createdAt < RETRY_MIN * 60000)) continue;
        const r = await run(t.id, { kind: 'AUTO' });
        done.push({ tenantId: t.id, status: r.status });
        await tick();
    }
    return done.length ? done : null;
}

// ── status for the Backups page and the dashboard ──
async function status(tenantId) {
    const b = await settings.get(tenantId, 'backup');
    const [ok, failed, count, running] = await Promise.all([
        prisma.backup.findFirst({ where: { tenantId, status: 'OK' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
        prisma.backup.findFirst({ where: { tenantId, status: 'FAILED' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, error: true } }),
        prisma.backup.count({ where: { tenantId, status: 'OK' } }),
        prisma.backup.count({ where: { tenantId, status: 'RUNNING' } }),
    ]);
    // the last attempt failed (no good copy since)
    const failing = !!(failed && (!ok || failed.createdAt > ok.createdAt));
    return {
        auto: b.auto !== false, keepDays: Number(b.keepDays) || 7, count, running: running > 0,
        lastOkAt: ok ? ok.createdAt : null, lastFailedAt: failed ? failed.createdAt : null,
        lastError: failing ? failed.error : '', failing,
    };
}

// ── merge-only import (Import Backup and Restore): rows whose id is new are added with this client's tenantId; rows
// that already exist are skipped; nothing is overwritten or deleted ──
// scalar fields of each synced model, with what an imported value must be
const FIELDS = Object.fromEntries(Prisma.dmmf.datamodel.models.filter(m => BOTH.includes(m.name)).map(m => [m.name, m.fields.filter(f => f.kind === 'scalar')]));
// rows read through a relation without a tenantId filter (sale.items, sale.payments, return.items …): { SaleItem: [{ fk: 'saleId', model: 'Sale' }] }
// An imported child must hang under a parent of THIS client, or it would show up inside another client's document.
const PARENTS = Object.fromEntries(Prisma.dmmf.datamodel.models.filter(m => BOTH.includes(m.name))
    .map(m => [m.name, m.fields.filter(f => f.kind === 'object' && f.relationFromFields && f.relationFromFields.length).map(f => ({ fk: f.relationFromFields[0], model: f.type }))])
    .filter(([, list]) => list.length));
const INT_MAX = 2147483647, BIGINT_MAX = 9223372036854775807n;

// one value from the file → what the database column takes (throws a plain message when it cannot be read)
function readValue(f, v, where) {
    const bad = () => { throw new HttpError(400, `The backup file is damaged: ${where}, field "${f.name}" cannot be read.`); };
    if (v === null) { if (f.isRequired) bad(); return null; }
    switch (f.type) {
        case 'String': if (typeof v === 'object') bad(); return String(v);
        case 'Int': { const n = Number(v); if (typeof v === 'object' || !Number.isFinite(n) || Math.abs(n) > INT_MAX) bad(); return Math.trunc(n); }
        case 'Float': { const n = Number(v); if (typeof v === 'object' || !Number.isFinite(n)) bad(); return n; }
        case 'Boolean': if (typeof v === 'boolean') return v; if (v === 'true' || v === 1) return true; if (v === 'false' || v === 0) return false; return bad();
        case 'DateTime': { if (typeof v !== 'string') bad(); const d = new Date(v); if (isNaN(d)) bad(); return d; }
        case 'BigInt': {
            let x;
            if (typeof v === 'string' && /^-?\d{1,20}$/.test(v)) x = BigInt(v);
            else { const n = Number(v); if (typeof v === 'object' || !Number.isFinite(n)) bad(); x = BigInt(Math.round(n)); }
            if (x > BIGINT_MAX || x < -BIGINT_MAX) bad();
            return x;
        }
        default: return v;
    }
}

async function mergeImport(t, b) {
    if (!b || typeof b !== 'object' || Array.isArray(b) || b.app !== APP || b.kind !== 'backup') throw new HttpError(400, 'This file is not a HisabPro backup.');
    if (Number(b.format) > FORMAT) throw new HttpError(400, 'This backup was made by a newer HisabPro. Update the app first.');
    if (!b.tables || typeof b.tables !== 'object' || Array.isArray(b.tables)) throw new HttpError(400, 'The backup file is damaged: it has no tables.');

    // read and check every row before anything is written
    const plan = [];
    for (const model of BOTH) {
        const rows = b.tables[model];
        if (rows === undefined) continue;
        if (!Array.isArray(rows)) throw new HttpError(400, `The backup file is damaged: "${model}" is not a list.`);
        const data = rows.map((row, i) => {
            const where = `${model} row ${i + 1}`;
            if (!row || typeof row !== 'object' || Array.isArray(row)) throw new HttpError(400, `The backup file is damaged: ${where} is not a record.`);
            const o = {};
            for (const f of FIELDS[model]) {
                if (f.name === 'tenantId') { o.tenantId = t; continue; }
                const v = row[f.name];
                if (v === undefined) { if (f.isRequired && !f.hasDefaultValue && !f.isUpdatedAt) throw new HttpError(400, `The backup file is damaged: ${where} has no "${f.name}".`); continue; }
                const val = readValue(f, v, where);
                if (val === null && f.hasDefaultValue && f.isRequired) continue;
                o[f.name] = val;
            }
            if (model === 'Setting') o.id = `${t}:${o.key}`; // one settings row per client and key
            if (typeof o.id !== 'string' || !o.id || o.id.length > 120) throw new HttpError(400, `The backup file is damaged: ${where} has no id.`);
            return o;
        });
        const seen = new Set();
        plan.push({ model, data: data.filter(o => !seen.has(o.id) && seen.add(o.id)), dupes: data.length - seen.size });
    }

    // which ids already exist (in any client: an id is never reused)
    for (const p of plan) {
        const have = new Set();
        for (const part of chunks(p.data.map(o => o.id))) {
            for (const r of await prisma[delegate(p.model)].findMany({ where: { id: { in: part } }, select: { id: true } })) have.add(r.id);
        }
        p.fresh = p.data.filter(o => !have.has(o.id));
        p.skipped = p.data.length - p.fresh.length + p.dupes;
    }
    // a child row is added only under a parent that is new in this file or already belongs to this client (parents come first in BOTH)
    for (const p of plan) {
        for (const rel of PARENTS[p.model] || []) {
            const incoming = new Set((plan.find(x => x.model === rel.model) || { fresh: [] }).fresh.map(o => o.id));
            const ask = [...new Set(p.fresh.map(o => o[rel.fk]).filter(id => typeof id === 'string' && !incoming.has(id)))];
            const mine = new Set();
            for (const part of chunks(ask)) {
                for (const r of await prisma[delegate(rel.model)].findMany({ where: { id: { in: part }, tenantId: t }, select: { id: true } })) mine.add(r.id);
            }
            const keep = p.fresh.filter(o => incoming.has(o[rel.fk]) || mine.has(o[rel.fk]));
            p.skipped += p.fresh.length - keep.length;
            p.fresh = keep;
        }
    }
    const newProducts = (plan.find(p => p.model === 'Product') || { fresh: [] }).fresh.filter(o => o.type !== 'VARIANT' && !o.deletedAt).length;
    if (newProducts) await limits.assertRoom(t, 'products', newProducts);

    const added = {}, skipped = {};
    for (const p of plan) {
        for (const part of chunks(p.fresh)) await prisma[delegate(p.model)].createMany({ data: part });
        added[p.model] = p.fresh.length;
        skipped[p.model] = p.skipped;
    }
    settings.forget(t); // restored settings are read again
    const totalAdded = Object.values(added).reduce((a, n) => a + n, 0), totalSkipped = Object.values(skipped).reduce((a, n) => a + n, 0);
    return { added, skipped, totalAdded, totalSkipped, source: { name: (b.tenant && b.tenant.name) || '', exportedAt: b.exportedAt || null } };
}

// a stored copy of THIS shop, opened (the JSON text) — never another shop's: the row is looked up by shop, and the
// encryption is bound to the shop's id as well
async function openCopy(tenantId, id) {
    const row = await prisma.backup.findFirst({ where: { id: String(id || ''), tenantId } });
    if (!row) throw new HttpError(404, 'Backup not found.');
    if (row.status !== 'OK' || !row.data) throw new HttpError(400, 'This backup did not finish, so it has no data.');
    const json = open(row.data, tenantId);
    if (row.sha256 && crypto.createHash('sha256').update(json, 'utf8').digest('hex') !== row.sha256) throw new HttpError(400, 'This backup copy is damaged (its check does not match).');
    return { row, json };
}

module.exports = {
    APP, FORMAT, QUOTA_BYTES, GUARD_PCT, writeBackup, backupJson, mergeImport, run, trim, daily, status, openCopy, seal, open, VIEW,
    _setSizeProbe, _setShopCap,
};
