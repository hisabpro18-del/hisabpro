// Sign in (with the two-step code when it is on), who am I, My Profile (name, photo, login email, password, sign-in
// history, devices, sign out elsewhere, two-step sign-in), sign out.
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const totp = require('../lib/totp');
const twoStep = require('../services/two-step');
const config = require('../config');
const { prisma } = require('../db');
const { HttpError, str } = require('../lib/http');
const { signToken, authenticate, forgetUser } = require('../auth');
const { audit } = require('../audit');
const settings = require('../services/settings');
const Perms = require('../../public/js/shared/permissions');
const Access = require('../../public/js/shared/access');

const MAX_FAILS = 5, LOCK_MIN = 15;
const DUMMY_HASH = bcrypt.hashSync('not-a-password', 10); // an unknown email takes as long as a wrong password
const router = express.Router();

function checkNewPassword(pw, email) {
    const s = String(pw || '');
    if (s.length < 8) throw new HttpError(400, 'The password must be at least 8 characters.');
    if (s.length > 200) throw new HttpError(400, 'The password is too long.');
    if (email && s.toLowerCase() === String(email).toLowerCase()) throw new HttpError(400, 'The password cannot be the email.');
    return s;
}

// What the browser needs to know about the signed-in user
async function me(req) {
    const u = req.user;
    const out = {
        id: u.id, email: u.email, name: u.name, role: u.role, roleLabel: Perms.ROLE_LABEL[u.role] || u.role,
        permissions: u.permissions || [], tenantId: u.tenantId, impersonatedBy: u.impersonatedBy || null,
        mustChangePassword: !!u.mustChangePassword, mode: config.MODE, photoUrl: u.photoUrl || '', totpOn: !!u.totpOn,
    };
    if (u.tenantId) {
        const all = await settings.getAll(u.tenantId);
        out.tenant = { id: req.tenant.id, name: all.company.name || req.tenant.name, plan: req.tenant.plan, access: Access.access(req.tenant), readOnly: !!req.readOnly };
        out.settings = { company: all.company, receipt: all.receipt, numbering: all.numbering, localization: all.localization, pos: all.pos };
    }
    return out;
}

// The password check of every sign-in (web, desktop PC and PC activation): an unknown email takes as long as a wrong
// password, and 5 wrong passwords lock the user for 15 minutes. Throws 401; returns when the password is right.
async function checkPassword(user, password, req, email) {
    const fail = msg => { throw new HttpError(401, msg || 'Wrong email or password.'); };
    if (!user || user.deletedAt) { await bcrypt.compare(password, DUMMY_HASH); fail(); }
    if (user.lockedUntil && user.lockedUntil > new Date()) fail(`Too many wrong passwords. Try again after ${Math.ceil((user.lockedUntil - Date.now()) / 60000)} minutes.`);
    if (await bcrypt.compare(password, user.passwordHash)) return;
    const fails = user.failedLogins + 1;
    await prisma.user.update({ where: { id: user.id }, data: { failedLogins: fails >= MAX_FAILS ? 0 : fails, lockedUntil: fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MIN * 60000) : null } });
    await audit({ ip: req.ip, user: { id: user.id, email: user.email, tenantId: user.tenantId } }, { action: 'auth.login_failed', summary: `Wrong password for ${email}${fails >= MAX_FAILS ? ` — locked for ${LOCK_MIN} minutes` : ''}`, tenantId: user.tenantId });
    fail();
}

router.post('/login', async (req, res) => {
    const email = str(req.body?.email, 200).toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) throw new HttpError(400, 'Enter your email and password.');
    const user = await prisma.user.findUnique({ where: { email } });
    const fail = msg => { throw new HttpError(401, msg || 'Wrong email or password.'); };
    if (user && !user.deletedAt && config.isDesktop && user.role === 'SUPER_ADMIN') fail('The administrator signs in on the web.');
    await checkPassword(user, password, req, email);
    if (!user.active) fail('This user has been switched off. Contact your shop owner or HisabPro.');
    if (user.tenantId) {
        const tenant = await prisma.tenant.findUnique({ where: { id: user.tenantId } });
        const m = Access.mode(tenant);
        if (m.mode === 'BLOCKED') fail(m.message);
    }
    // two-step sign-in: the password was right; now the 6-digit code from the authenticator app (a second call)
    if (user.totpOn && user.totpSecret) return res.json({ needCode: true, ticket: jwt.sign({ k: '2fa', id: user.id, tv: user.tokenVersion || 0 }, ticketSecret(), { expiresIn: '5m', audience: TICKET_AUD }) });
    res.json({ token: await signedIn(user, req) });
});

// the password (and code) were right: record the sign-in with the browser / app it came from
async function signedIn(user, req, how = '') {
    const upd = await prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
    await audit({ ip: req.ip, user: { id: user.id, email: user.email, tenantId: user.tenantId } }, {
        action: 'auth.login', summary: `Signed in${config.isDesktop ? ' on a desktop PC' : ''}${how}`, tenantId: user.tenantId,
        details: { ua: str(req.headers['user-agent'], 300), pc: !!config.isDesktop, twoStep: !!how },
    });
    return signToken(upd);
}

// The ticket between the password and the code is signed with its own key and audience: it can never pass as a session
// (authenticate() also refuses any token that is not a session).
const TICKET_AUD = 'hisabpro-2fa';
const ticketSecret = () => crypto.createHmac('sha256', String(config.JWT_SECRET)).update('hisabpro two-step ticket').digest('hex');

// second step: { ticket, code }. Wrong codes count with wrong passwords (5 → locked for 15 minutes); a code works once
// (services/two-step.js).
router.post('/login/code', async (req, res) => {
    let p;
    try { p = jwt.verify(String(req.body?.ticket || ''), ticketSecret(), { audience: TICKET_AUD }); } catch { throw new HttpError(401, 'The sign-in took too long. Enter your email and password again.'); }
    if (p.k !== '2fa') throw new HttpError(401, 'Enter your email and password again.');
    const user = await prisma.user.findUnique({ where: { id: p.id } });
    if (!user || user.deletedAt || !user.active || (user.tokenVersion || 0) !== p.tv) throw new HttpError(401, 'Enter your email and password again.');
    if (user.lockedUntil && user.lockedUntil > new Date()) throw new HttpError(401, `Too many wrong codes. Try again after ${Math.ceil((user.lockedUntil - Date.now()) / 60000)} minutes.`);
    if (user.tenantId) {
        const m = Access.mode(await prisma.tenant.findUnique({ where: { id: user.tenantId } }));
        if (m.mode === 'BLOCKED') throw new HttpError(401, m.message);
    }
    if (!user.totpOn || !user.totpSecret) return res.json({ token: await signedIn(user, req) });
    await twoStep.verify(user, req.body?.code, req, { what: 'sign-in' });
    res.json({ token: await signedIn(user, req, ' (two-step code)') });
});

router.get('/me', authenticate, async (req, res) => res.json(await me(req)));

router.post('/password', authenticate, async (req, res) => {
    if (config.isDesktop) throw new HttpError(400, 'Change your password on the web (HisabPro online); this PC receives it with the next sync.');
    if (req.user.impersonatedBy) throw new HttpError(400, 'Not available in a client workspace.');
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!(await bcrypt.compare(String(req.body?.current || ''), user.passwordHash))) throw new HttpError(400, 'The current password is wrong.');
    const pw = checkNewPassword(req.body?.password, user.email);
    if (await bcrypt.compare(pw, user.passwordHash)) throw new HttpError(400, 'Choose a password different from the current one.');
    const upd = await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash(pw, 10), mustChangePassword: false, tokenVersion: { increment: 1 } } });
    forgetUser(user.id);
    await audit(req, { action: 'auth.password_change', summary: 'Changed own password (signed out everywhere else)' });
    res.json({ token: signToken(upd) });
});

// Dashboard → Show details: the password of one of the shop's owners (the admin), so a cashier or manager at the same
// computer cannot see the figures. 5 wrong tries wait 15 minutes. Wrong is a 400: a 401 would sign the user out.
const unlockFails = new Map(); // userId → { n, until }
router.post('/unlock', authenticate, async (req, res) => {
    const password = String(req.body?.password || '');
    if (!password) throw new HttpError(400, 'Enter the admin password.');
    const key = req.user.id;
    const f = unlockFails.get(key) || { n: 0, until: 0 };
    if (f.until > Date.now()) throw new HttpError(400, `Too many wrong passwords. Try again after ${Math.ceil((f.until - Date.now()) / 60000)} minutes.`);
    const owners = req.user.tenantId ? await prisma.user.findMany({ where: { tenantId: req.user.tenantId, role: 'OWNER', active: true, deletedAt: null } }) : [];
    // the HisabPro administrator working in a client's workspace uses their own password
    if (req.user.impersonatedBy) owners.push(await prisma.user.findUnique({ where: { id: req.user.impersonatedBy } }));
    for (const u of owners.filter(Boolean)) {
        if (await bcrypt.compare(password, u.passwordHash)) {
            unlockFails.delete(key);
            await audit(req, { action: 'auth.dashboard_unlock', summary: 'Dashboard details shown with the admin password' });
            return res.json({ ok: true });
        }
    }
    const n = f.n + 1;
    unlockFails.set(key, n >= MAX_FAILS ? { n: 0, until: Date.now() + LOCK_MIN * 60000 } : { n, until: 0 });
    if (unlockFails.size > 5000) unlockFails.clear();
    await audit(req, { action: 'auth.dashboard_unlock_failed', summary: `Wrong admin password on the dashboard${n >= MAX_FAILS ? ` — blocked for ${LOCK_MIN} minutes` : ''}` });
    throw new HttpError(400, 'Wrong admin password.');
});

// ── My Profile ──
// Users sync DOWN to the Windows PCs only, so a profile change is made on the web (the PC receives it with the next sync)
const webOnly = req => {
    if (config.isDesktop) throw new HttpError(400, 'Change this on the web (HisabPro online); this PC receives it with the next sync.');
    if (req.user.impersonatedBy) throw new HttpError(400, 'Not available in a client workspace.');
};
const PHOTO_MAX = 60 * 1024; // the browser shrinks the picture to about 160 px first (a few KB)
function readPhoto(v) {
    const s = String(v ?? '');
    if (!s) return '';
    if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new HttpError(400, 'The photo must be a PNG, JPG or WebP picture.');
    if (Math.floor(s.slice(s.indexOf(',') + 1).length * 3 / 4) > PHOTO_MAX) throw new HttpError(400, 'The photo is too large. Choose a smaller picture.');
    return s;
}
// a short name for a browser / app from its user agent ("Chrome on Windows", "HisabPro app on Android")
function deviceName(ua) {
    const s = String(ua || '');
    if (!s) return '';
    const os = /Android/i.test(s) ? 'Android' : /iPhone|iPad/i.test(s) ? 'iPhone / iPad' : /Windows/i.test(s) ? 'Windows' : /Mac OS X|Macintosh/i.test(s) ? 'Mac' : /Linux/i.test(s) ? 'Linux' : '';
    const app = /Electron|HisabPro/i.test(s) ? 'HisabPro desktop app' : /; wv\)/i.test(s) ? 'HisabPro phone app' : /Edg\//i.test(s) ? 'Edge' : /OPR\//i.test(s) ? 'Opera' : /Chrome\//i.test(s) ? 'Chrome' : /Firefox\//i.test(s) ? 'Firefox' : /Safari\//i.test(s) ? 'Safari' : 'Browser';
    return os ? `${app} on ${os}` : app;
}

router.get('/profile', authenticate, async (req, res) => {
    if (req.user.impersonatedBy) throw new HttpError(400, 'Not available in a client workspace.');
    const u = await prisma.user.findUnique({ where: { id: req.user.id } });
    const logs = await prisma.auditLog.findMany({
        where: { userId: u.id, action: { in: ['auth.login', 'auth.login_failed', 'auth.password_change', 'auth.logout_others', 'auth.2fa_on', 'auth.2fa_off', 'auth.email_change'] } },
        orderBy: { createdAt: 'desc' }, take: 30,
    });
    const history = logs.map(a => {
        let d = {};
        try { d = JSON.parse(a.details || '{}') || {}; } catch { d = {}; }
        return { at: a.createdAt, action: a.action, summary: a.summary, ip: a.ip, device: d.pc || a.deviceId ? 'HisabPro desktop app (shop PC)' : deviceName(d.ua), ok: a.action !== 'auth.login_failed' };
    });
    // the shop's Windows PCs (cloud only: a PC does not keep this list) — for those who look after the shop
    let pcs = [];
    if (!config.isDesktop && u.tenantId && (u.role === 'OWNER' || Perms.has(req.user, 'users.manage') || Perms.has(req.user, 'settings.manage')) && prisma.device) {
        pcs = (await prisma.device.findMany({ where: { tenantId: u.tenantId, revokedAt: null }, orderBy: { lastSeenAt: 'desc' } }))
            .map(d => ({ name: d.name, code: d.code, lastSeenAt: d.lastSeenAt, appVersion: d.appVersion, activatedBy: d.activatedBy }));
    }
    res.json({
        id: u.id, name: u.name, email: u.email, role: u.role, roleLabel: u.role === 'OWNER' ? 'Owner (admin)' : Perms.ROLE_LABEL[u.role] || u.role,
        photoUrl: u.photoUrl || '', lastLoginAt: u.lastLoginAt, createdAt: u.createdAt, totpOn: !!u.totpOn,
        canChangeEmail: u.role === 'OWNER' || Perms.has(req.user, 'users.manage'), onPc: !!config.isDesktop,
        history, pcs, thisDevice: config.isDesktop ? 'HisabPro desktop app (shop PC)' : deviceName(req.headers['user-agent']),
    });
});

router.patch('/profile', authenticate, async (req, res) => {
    webOnly(req);
    const b = req.body || {}, data = {};
    if (b.name !== undefined) data.name = str(b.name, 100);
    if (b.name !== undefined && !data.name) throw new HttpError(400, 'Enter your name.');
    if (b.photoUrl !== undefined) data.photoUrl = readPhoto(b.photoUrl);
    if (!Object.keys(data).length) throw new HttpError(400, 'Nothing to save.');
    const upd = await prisma.user.update({ where: { id: req.user.id }, data });
    forgetUser(req.user.id);
    await audit(req, { action: 'auth.profile', summary: `Own profile changed (${Object.keys(data).map(k => (k === 'photoUrl' ? (data.photoUrl ? 'photo' : 'photo removed') : k)).join(', ')})` });
    res.json({ name: upd.name, photoUrl: upd.photoUrl });
});

// the login (username) email: the owner, or someone with User management, with their current password
router.post('/email', authenticate, async (req, res) => {
    webOnly(req);
    if (!(req.user.role === 'OWNER' || Perms.has(req.user, 'users.manage'))) throw new HttpError(403, 'Ask the shop owner (admin) to change your login email.');
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!(await bcrypt.compare(String(req.body?.password || ''), user.passwordHash))) throw new HttpError(400, 'The current password is wrong.');
    const email = str(req.body?.email, 200).toLowerCase();
    if (!require('../lib/http').isEmail(email)) throw new HttpError(400, 'Enter a valid email address.');
    if (email === user.email) throw new HttpError(400, 'That is already your login email.');
    if (await prisma.user.findUnique({ where: { email } })) throw new HttpError(400, 'That email is already registered.');
    const upd = await prisma.user.update({ where: { id: user.id }, data: { email, tokenVersion: { increment: 1 } } });
    forgetUser(user.id);
    await audit(req, { action: 'auth.email_change', summary: `Login email changed ${user.email} → ${email} (signed out everywhere else)` });
    res.json({ email, token: signToken(upd) });
});

// sign out every other browser, phone and PC session of this user; this one gets a fresh token
router.post('/logout-others', authenticate, async (req, res) => {
    webOnly(req);
    const upd = await prisma.user.update({ where: { id: req.user.id }, data: { tokenVersion: { increment: 1 } } });
    forgetUser(req.user.id);
    await audit(req, { action: 'auth.logout_others', summary: 'Signed out from all other devices' });
    res.json({ token: signToken(upd) });
});

// two-step sign-in: setup (a new secret, not on yet) → enable with a correct code → disable with the password
router.post('/2fa/setup', authenticate, async (req, res) => {
    webOnly(req);
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (user.totpOn) throw new HttpError(400, 'Two-step sign-in is already on. Turn it off first to set up a new phone.');
    const secret = totp.newSecret();
    await prisma.user.update({ where: { id: user.id }, data: { totpSecret: secret } });
    forgetUser(user.id);
    res.json({ secret, uri: totp.otpauthUri(secret, user.email) });
});
router.post('/2fa/enable', authenticate, async (req, res) => {
    webOnly(req);
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (user.totpOn) throw new HttpError(400, 'Two-step sign-in is already on.');
    if (!user.totpSecret) throw new HttpError(400, 'Start the setup first.');
    await twoStep.verify(user, req.body?.code, req, { what: 'turning two-step on' });
    // other sessions signed in without the code end now
    const upd = await prisma.user.update({ where: { id: user.id }, data: { totpOn: true, tokenVersion: { increment: 1 } } });
    forgetUser(user.id);
    await audit(req, { action: 'auth.2fa_on', summary: 'Two-step sign-in turned on (authenticator app)' });
    res.json({ totpOn: true, token: signToken(upd) });
});
// turning it off needs the password AND a current code (a lost phone: the shop owner — or HisabPro for an owner — resets
// the password, which also turns two-step off). Every other session ends.
router.post('/2fa/disable', authenticate, async (req, res) => {
    webOnly(req);
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user.totpOn) throw new HttpError(400, 'Two-step sign-in is already off.');
    if (!(await bcrypt.compare(String(req.body?.password || ''), user.passwordHash))) throw new HttpError(400, 'The current password is wrong.');
    await twoStep.verify(user, req.body?.code, req, { what: 'turning two-step off' });
    const upd = await prisma.user.update({ where: { id: user.id }, data: { totpOn: false, totpSecret: '', tokenVersion: { increment: 1 } } });
    forgetUser(user.id);
    await audit(req, { action: 'auth.2fa_off', summary: 'Two-step sign-in turned off (signed out everywhere else)' });
    res.json({ totpOn: false, token: signToken(upd) });
});

router.post('/logout', authenticate, async (req, res) => {
    await audit(req, { action: 'auth.logout', summary: 'Signed out' });
    res.json({ ok: true });
});

module.exports = { router, mount: '/api/auth', checkNewPassword, checkPassword, me };
