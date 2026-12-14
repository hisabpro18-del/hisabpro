// The one check of a two-step code, for every door that asks for it (sign-in, setting up a PC, turning two-step off):
//   • a wrong code counts exactly like a wrong password (5 in a row → the user is locked for 15 minutes), so the 6 digits
//     cannot be guessed;
//   • a code works once: the 30-second step it belongs to is remembered per user, and an older or the same step is
//     refused. The step is kept in the server-only Secret table, so a restart does not open a replay window (the desktop
//     app has no Secret table and never asks for the code: an activated PC is a trusted device).
const { prisma } = require('../db');
const { HttpError } = require('../lib/http');
const { audit } = require('../audit');
const totp = require('../lib/totp');

const MAX_FAILS = 5, LOCK_MIN = 15;
const memory = new Map(); // where there is no Secret table
const keyOf = user => ({ id: `${user.tenantId || '_'}:totpStep:${user.id}`, tenantId: user.tenantId || '_', key: `totpStep:${user.id}` });

async function lastStep(user) {
    const k = keyOf(user);
    if (!prisma.secret) return memory.get(k.id) ?? -1;
    const row = await prisma.secret.findUnique({ where: { id: k.id } });
    return row ? Number(row.value) : -1;
}
async function saveStep(user, step) {
    const k = keyOf(user);
    if (!prisma.secret) { memory.set(k.id, step); return; }
    await prisma.secret.upsert({ where: { id: k.id }, create: { ...k, value: String(step) }, update: { value: String(step), updatedAt: new Date() } });
}

// throws (status 400 by default, 401 at sign-in / PC set-up) unless the code is right and new; `what` names the door
async function verify(user, code, req, { what = 'sign-in', status = 400 } = {}) {
    if (user.lockedUntil && user.lockedUntil > new Date()) throw new HttpError(status, `Too many wrong passwords or codes. Try again after ${Math.ceil((user.lockedUntil - Date.now()) / 60000)} minutes.`);
    if (!user.totpSecret) throw new HttpError(400, 'Two-step sign-in is not set up for this account.');
    const step = totp.check(user.totpSecret, code);
    if (step !== null && step > await lastStep(user)) {
        await saveStep(user, step);
        return step;
    }
    const fails = (user.failedLogins || 0) + 1;
    const locked = fails >= MAX_FAILS;
    await prisma.user.update({ where: { id: user.id }, data: { failedLogins: locked ? 0 : fails, lockedUntil: locked ? new Date(Date.now() + LOCK_MIN * 60000) : null } });
    user.failedLogins = locked ? 0 : fails; // the caller's copy, for a second check in the same request
    await audit({ ip: req && req.ip, user: { id: user.id, email: user.email, tenantId: user.tenantId } }, {
        action: 'auth.login_failed', tenantId: user.tenantId,
        summary: `${step === null ? 'Wrong' : 'Already used'} two-step code for ${user.email} (${what})${locked ? ` — locked for ${LOCK_MIN} minutes` : ''}`,
    });
    if (locked) throw new HttpError(status, `Too many wrong codes. Try again after ${LOCK_MIN} minutes.`);
    throw new HttpError(status, step === null ? 'Wrong code. Type the 6 digits your authenticator app shows now.' : 'That code was already used. Wait for the next one in your authenticator app.');
}

module.exports = { verify, lastStep, saveStep };
