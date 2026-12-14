// Admin password approvals. A user without the permission for a sensitive action (edit or cancel a bill, a discount
// above the shop's limit, a return / refund) can still do it once, when one of the shop's owners (the admin) types
// their password at the same counter. The approval is a short signed ticket for that one action — for that one bill, or
// for a discount up to the percent the admin saw — checked again by the route that does the work, used up only when that
// work is saved, and written to the audit log: who asked, who approved, when, and why. Works on a Windows PC offline
// too (the shop's users, with their password hashes, sync to every PC).
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const { prisma } = require('../db');
const { HttpError, str, oneOf, num } = require('../lib/http');
const { authenticate, requireTenant } = require('../auth');
const { audit } = require('../audit');
const Perms = require('../../public/js/shared/permissions');

const router = express.Router();
router.use(authenticate, requireTenant);

// action → [label, the permission that makes the approval unnecessary, a reason is required, bound to one bill]
const ACTIONS = {
    SALE_EDIT: ['Edit a bill', 'sales.edit', true, true],
    SALE_CANCEL: ['Cancel a bill', 'sales.cancel', true, true],
    DISCOUNT: ['Discount above the limit', null, false, false],
    REFUND: ['Return / refund', 'sales.delete', true, true],
};
const TTL = '10m';
// wrong admin passwords: 5 per user and 10 per shop in 15 minutes (many cashier accounts cannot add up more guesses)
const USER_FAILS = 5, SHOP_FAILS = 10, LOCK_MIN = 15;
const fails = new Map(); // `u:<userId>` / `t:<tenantId>` → { n, until }
const used = new Map(); // ticket id → expiry: a ticket works once
const pending = new Set(); // ticket ids in a request that has not finished yet

const secret = () => config.JWT_SECRET;
const nameOf = u => u.name || u.email;
const blockedFor = key => { const f = fails.get(key); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0; };
function countFail(key, max) {
    const now = Date.now();
    const f = fails.get(key);
    const live = f && f.since > now - LOCK_MIN * 60000 ? f : { n: 0, since: now, until: 0 };
    live.n++;
    if (live.n >= max) { live.until = now + LOCK_MIN * 60000; live.n = 0; live.since = now; }
    fails.set(key, live);
    if (fails.size > 10000) fails.clear();
    return live.until > now;
}

// POST /api/approvals { action, password, reason, refId?, ref?, pct? (DISCOUNT: the bill's discount %), amount? }
//   → { approval, approvedBy }
router.post('/', async (req, res) => {
    const b = req.body || {};
    const action = oneOf(b.action, Object.keys(ACTIONS), 'Action');
    const [label, , needReason, perBill] = ACTIONS[action];
    const password = String(b.password || '');
    const reason = str(b.reason, 300);
    const refId = str(b.refId, 60) || null, ref = str(b.ref, 60);
    if (!password) throw new HttpError(400, 'Enter the admin password.');
    if (needReason && !reason) throw new HttpError(400, 'Write the reason.');
    if (perBill && !refId) throw new HttpError(400, 'Choose the bill first.');
    // a discount approval is for the percent the admin was shown, not any discount
    const pct = action === 'DISCOUNT' ? num(b.pct, 'Discount %', { min: 0, max: 100, allowEmpty: false }) : null;
    const amount = action === 'DISCOUNT' && b.amount !== undefined ? Math.round(Number(b.amount) || 0) : null;
    const userKey = `u:${req.user.id}`, shopKey = `t:${req.user.tenantId}`;
    const wait = Math.max(blockedFor(userKey), blockedFor(shopKey));
    if (wait) throw new HttpError(400, `Too many wrong passwords. Try again after ${wait} minutes.`);
    const owners = await prisma.user.findMany({ where: { tenantId: req.user.tenantId, role: 'OWNER', active: true, deletedAt: null } });
    // the HisabPro administrator working in a client's workspace uses their own password
    if (req.user.impersonatedBy) owners.push(await prisma.user.findUnique({ where: { id: req.user.impersonatedBy } }));
    const who = nameOf(req.user);
    const what = `${label}${ref ? ` ${ref}` : ''}${pct !== null ? ` (${pct}%${amount ? `, Rs ${(amount / 100).toFixed(2)}` : ''})` : ''}`;
    for (const u of owners.filter(Boolean)) {
        if (!(await bcrypt.compare(password, u.passwordHash))) continue;
        fails.delete(userKey);
        const jti = crypto.randomUUID();
        const approval = jwt.sign({ k: 'approval', jti, a: action, r: refId, d: pct, u: req.user.id, t: req.user.tenantId, by: u.id, byName: nameOf(u), why: reason }, secret(), { expiresIn: TTL });
        await audit(req, {
            action: 'approval.granted',
            summary: `${what}: approved by ${nameOf(u)} for ${who}${reason ? ` — ${reason}` : ''}`,
            details: { action, refId, ref, pct, amount, requestedBy: who, requestedById: req.user.id, approvedBy: nameOf(u), approvedById: u.id, reason },
        });
        return res.json({ approval, approvedBy: nameOf(u) });
    }
    const lockedUser = countFail(userKey, USER_FAILS);
    const lockedShop = countFail(shopKey, SHOP_FAILS);
    await audit(req, { action: 'approval.failed', summary: `Wrong admin password for "${what}" (${who})${lockedUser || lockedShop ? ` — blocked for ${LOCK_MIN} minutes` : ''}`, details: { action, refId, ref, pct, requestedBy: who } });
    throw new HttpError(400, 'Wrong admin password.');
});

// The route doing the work: may this user do `action` (on bill refId; for DISCOUNT up to `pct` percent)? Their own
// permission, or an approval ticket sent as body.approval (one ticket or a list) or the X-Approval header, for exactly
// this action, user and bill. Returns { approvedBy, approvedById, reason, consume, release }: call consume() once the
// work is saved (the ticket is then used up) and release() in a finally (a failed request leaves the ticket usable).
// Throws 403 { needApproval: action } when there is no usable ticket.
function approve(req, action, refId = null, { permitted, pct } = {}) {
    const meta = ACTIONS[action];
    const perm = meta && meta[1];
    const allowed = permitted !== undefined ? permitted : (perm ? Perms.has(req.user, perm) : req.user.role === 'OWNER');
    const none = () => {};
    if (allowed) return { approvedBy: '', approvedById: null, reason: '', consume: none, release: none };
    const deny = () => { throw new HttpError(403, 'This needs the admin password.', { needApproval: action }); };
    const raw = (req.body && req.body.approval) || req.headers['x-approval'];
    const tickets = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).slice(0, 5).map(String);
    const now = Date.now();
    for (const [k, exp] of used) if (exp < now) used.delete(k);
    for (const ticket of tickets) {
        let p;
        try { p = jwt.verify(ticket, secret()); } catch { continue; }
        if (p.k !== 'approval' || p.a !== action || p.u !== req.user.id || p.t !== req.user.tenantId) continue;
        // a bill's approval is for that bill only (and such an action always names its bill)
        if (meta[3] && (!refId || p.r !== refId)) continue;
        // a discount approval covers a discount up to the percent the admin approved
        if (action === 'DISCOUNT' && (typeof p.d !== 'number' || (Number(pct) || 0) > p.d + 0.01)) continue;
        if (used.has(p.jti) || pending.has(p.jti)) continue;
        pending.add(p.jti);
        let done = false;
        return {
            approvedBy: p.byName, approvedById: p.by, reason: p.why || '',
            consume() { if (done) return; done = true; pending.delete(p.jti); used.set(p.jti, p.exp * 1000); },
            release() { if (done) return; done = true; pending.delete(p.jti); },
        };
    }
    return deny();
}

module.exports = { router, mount: '/api/approvals', approve, ACTIONS };
