// Windows app: a copy of the shop's data as a file in a folder on this PC (Documents → HisabPro Backups). One is made by
// itself every month (the first time the app runs in that month), and any time with "Save backup now". The file is the
// same as Download Backup, so it can be imported on Database Backups. Old files are never deleted.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prisma } = require('../db');
const state = require('../sync/state');
const backups = require('./cloud-backup');

const NAME = /^hisabpro-backup-.*-(\d{4})-(\d{2})-(\d{2})\.json$/;
const folder = () => process.env.HP_BACKUP_DIR || path.join(os.homedir(), 'Documents', 'HisabPro Backups');
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }; // the PC's own date

// newest first: [{ name, bytes, at }]
function list() {
    let names;
    try { names = fs.readdirSync(folder()); } catch { return []; }
    return names.filter(n => NAME.test(n)).map(name => { const s = fs.statSync(path.join(folder(), name)); return { name, bytes: s.size, at: s.mtime }; }).sort((a, b) => b.at - a.at);
}

let running = null;
let lastError = '';
// one at a time; written under another name first, so a PC switched off half-way never leaves a broken backup file
function save() {
    if (!running) running = write().then(r => { lastError = ''; return r; }, e => { lastError = e.message; throw e; }).finally(() => { running = null; });
    return running;
}
async function write() {
    const device = state.get().device;
    const tenant = device && await prisma.tenant.findUnique({ where: { id: device.tenantId } });
    if (!tenant) throw new Error('This PC is not set up yet.');
    const slug = String(tenant.name || 'shop').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'shop';
    fs.mkdirSync(folder(), { recursive: true });
    const name = `hisabpro-backup-${slug}-${today()}.json`;
    const file = path.join(folder(), name), part = `${file}.part`;
    const out = await fs.promises.open(part, 'w');
    let r;
    try { r = await backups.writeBackup(tenant.id, tenant.name, s => out.write(s)); await out.sync(); }
    catch (e) { await out.close(); fs.rmSync(part, { force: true }); throw e; }
    await out.close();
    fs.renameSync(part, file);
    return { name, rows: r.rows, bytes: fs.statSync(file).size };
}

// this month's copy, when there is none yet (a failure is shown on Database Backups and tried again in an hour)
async function monthly() {
    if (!state.get().device) return null;
    const month = today().slice(0, 7);
    if (list().some(f => f.name.match(NAME).slice(1, 3).join('-') === month)) return null;
    return save();
}

function start({ firstMs = 2 * 60000, everyMs = 3600000 } = {}) {
    const run = () => monthly().catch(e => console.error('monthly backup failed:', e.message));
    setTimeout(run, firstMs).unref();
    setInterval(run, everyMs).unref();
}

const status = () => ({ folder: folder(), files: list().slice(0, 12), count: list().length, lastError });

module.exports = { save, monthly, start, status, folder };
