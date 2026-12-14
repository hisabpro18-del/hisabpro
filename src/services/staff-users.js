// Users of a shop: add one, change it (name, login email, role, permissions, on/off), reset its password. The same rules
// for the shop's own Administration → Users (the owner, or a user given "User management") and for the HisabPro
// administrator (Admin → Clients → Users):
//   • nobody changes their own role, permissions or on/off (a cashier can never widen their own access);
//   • the shop always keeps at least one active owner;
//   • a non-owner with User management cannot add, change or reset an owner, cannot make anyone an owner, can only
//     give permissions they have themselves, and can only touch (edit, switch off, reset the password, change the login)
//     users whose every permission they hold too — never a stronger manager, whose account they could otherwise take;
//   • a change of login, role, permissions or switching off signs the user out everywhere at once (tokenVersion).
// Users sync DOWN to the Windows PCs only, so they are changed on the web (the cloud server), never on a PC.
const bcrypt = require('bcryptjs');
const config = require('../config');
const { prisma } = require('../db');
const { HttpError, str, need, isEmail, oneOf, bool } = require('../lib/http');
const { forgetUser } = require('../auth');
const { audit } = require('../audit');
const limits = require('../limits');
const Perms = require('../../public/js/shared/permissions');

const view = u => ({
    id: u.id, email: u.email, name: u.name, role: u.role, roleLabel: u.role === 'OWNER' ? 'Admin' : Perms.ROLE_LABEL[u.role] || u.role,
    permissions: u.role === 'OWNER' ? Perms.ALL : Perms.parse(u.permissions), active: u.active,
    locked: !!(u.lockedUntil && u.lockedUntil > new Date()), mustChangePassword: u.mustChangePassword, totpOn: !!u.totpOn,
    photoUrl: u.photoUrl || '', lastLoginAt: u.lastLoginAt, createdAt: u.createdAt,
});

async function findUser(tenantId, uid) {
    const u = await prisma.user.findFirst({ where: { id: String(uid || ''), tenantId, deletedAt: null } });
    if (!u) throw new HttpError(404, 'User not found.');
    return u;
}
const otherActiveOwners = (tenantId, exceptId) => prisma.user.count({ where: { tenantId, role: 'OWNER', active: true, deletedAt: null, id: { not: exceptId } } });

const onPc = () => { if (config.isDesktop) throw new HttpError(400, 'Users are added and changed on the web (HisabPro online). This PC receives the changes with the next sync.'); };

// who is acting: the HisabPro administrator (anything) or a user of the shop (req.user)
const isSuper = actor => !!actor.superAdmin;
const actsAsOwner = actor => isSuper(actor) || actor.user.role === 'OWNER';

function mayTouch(actor, target) {
    if (isSuper(actor)) return;
    if (target.id === actor.user.id) throw new HttpError(400, 'You cannot change your own role, permissions or access. Ask another admin. Your name, photo and password are in My Profile.');
    if (actsAsOwner(actor)) return;
    if (target.role === 'OWNER') throw new HttpError(403, 'Only an owner (admin) can change an owner.');
    const mine = new Set(actor.user.permissions || []);
    const more = Perms.parse(target.permissions).filter(k => !mine.has(k));
    if (more.length) throw new HttpError(403, `Only the owner can change this user: they have permissions you do not (${more.map(labelOf).join(', ')}).`);
}
// the permissions a role gets: owners everything; others what was ticked (or the role's preset)
function permsFor(actor, role, wanted, before = []) {
    if (role === 'OWNER') {
        if (!actsAsOwner(actor)) throw new HttpError(403, 'Only an owner (admin) can make someone an owner.');
        return Perms.ALL;
    }
    const list = Array.isArray(wanted) ? Perms.clean(wanted) : Perms.PRESETS[role];
    if (!actsAsOwner(actor)) {
        const mine = new Set(actor.user.permissions || []);
        const added = list.filter(k => !before.includes(k) && !mine.has(k));
        if (added.length) throw new HttpError(403, `You can only give permissions you have yourself (not: ${added.map(labelOf).join(', ')}).`);
    }
    return list;
}
const labelOf = k => { for (const g of Perms.GROUPS) for (const [key, l] of g.keys) if (key === k) return `${g.label}: ${l}`; return k; };
const auditReq = actor => actor.req;

async function create(actor, tenant, b) {
    onPc();
    const email = str(b.email, 200).toLowerCase();
    if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email (it is the login).');
    const name = need(b.name, 'Full name', 100);
    const role = oneOf(b.role, Perms.ROLES, 'Role');
    const pw = require('../routes/auth').checkNewPassword(b.password, email);
    const permissions = permsFor(actor, role, b.permissions);
    if (await prisma.user.findUnique({ where: { email } })) throw new HttpError(400, 'That email is already registered.');
    await limits.assertRoom(tenant.id, 'users');
    const u = await prisma.user.create({ data: { tenantId: tenant.id, email, name, role, permissions: JSON.stringify(permissions), passwordHash: await bcrypt.hash(pw, 10), mustChangePassword: true } });
    await audit(auditReq(actor), { tenantId: tenant.id, action: 'user.create', summary: `User ${email} added${isSuper(actor) ? ` to "${tenant.name}"` : ''} as ${Perms.ROLE_LABEL[role]}`, details: { userId: u.id, role, permissions } });
    return view(u);
}

async function update(actor, tenant, uid, b) {
    onPc();
    const u = await findUser(tenant.id, uid);
    mayTouch(actor, u);
    const data = {};
    if (b.name !== undefined) data.name = need(b.name, 'Full name', 100);
    if (b.role !== undefined) data.role = oneOf(b.role, Perms.ROLES, 'Role');
    const role = data.role || u.role;
    if (data.role === 'OWNER' && u.role !== 'OWNER' && !actsAsOwner(actor)) throw new HttpError(403, 'Only an owner (admin) can make someone an owner.');
    if (b.permissions !== undefined || (data.role && data.role !== u.role)) data.permissions = JSON.stringify(permsFor(actor, role, b.permissions ?? Perms.PRESETS[role], Perms.parse(u.permissions)));
    if (b.active !== undefined) data.active = bool(b.active);
    if (b.email !== undefined && str(b.email, 200).toLowerCase() !== u.email) {
        const email = str(b.email, 200).toLowerCase();
        if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email.');
        if (await prisma.user.findUnique({ where: { email } })) throw new HttpError(400, 'That email is already registered.');
        data.email = email;
    }
    const losesOwner = u.role === 'OWNER' && u.active && ((data.role && data.role !== 'OWNER') || data.active === false);
    if (losesOwner && !(await otherActiveOwners(tenant.id, u.id))) throw new HttpError(400, 'Keep at least one active owner on the account.');
    if (data.active === true && !u.active) await limits.assertRoom(tenant.id, 'users');
    const permsBefore = Perms.parse(u.permissions);
    const permsChanged = data.permissions !== undefined && JSON.stringify(Perms.parse(data.permissions)) !== JSON.stringify(u.role === 'OWNER' ? Perms.ALL : permsBefore);
    if (data.email || data.active === false || (data.role && data.role !== u.role) || permsChanged) data.tokenVersion = { increment: 1 };
    const upd = await prisma.user.update({ where: { id: u.id }, data });
    forgetUser(u.id);
    const after = Perms.parse(upd.permissions);
    const added = after.filter(k => !permsBefore.includes(k)), removed = permsBefore.filter(k => !after.includes(k));
    const what = [data.name && data.name !== u.name && 'name', data.email && `login ${u.email} → ${data.email}`, data.role && data.role !== u.role && `role → ${Perms.ROLE_LABEL[data.role]}`,
        permsChanged && upd.role !== 'OWNER' && `permissions${added.length ? ` +${added.join(' +')}` : ''}${removed.length ? ` −${removed.join(' −')}` : ''}`,
        data.active === false && u.active && 'switched off (signed out)', data.active === true && !u.active && 'switched on'].filter(Boolean);
    if (what.length) await audit(auditReq(actor), { tenantId: tenant.id, action: 'user.update', summary: `User ${u.email}: ${what.join(', ')}`, details: { userId: u.id, added, removed } });
    return view(upd);
}

async function resetPassword(actor, tenant, uid, password) {
    onPc();
    const u = await findUser(tenant.id, uid);
    if (!isSuper(actor) && u.id === actor.user.id) throw new HttpError(400, 'Change your own password in My Profile.');
    mayTouch(actor, u);
    const pw = require('../routes/auth').checkNewPassword(password, u.email);
    // the way back for a lost phone too: a reset also turns two-step sign-in off (they can turn it on again)
    const upd = await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(pw, 10), mustChangePassword: true, tokenVersion: { increment: 1 }, failedLogins: 0, lockedUntil: null, totpOn: false, totpSecret: '' } });
    forgetUser(u.id);
    await audit(auditReq(actor), { tenantId: tenant.id, action: 'user.password_reset', summary: `Password reset for ${u.email} (must change at next sign-in; unlocked${u.totpOn ? '; two-step sign-in turned off' : ''})` });
    return view(upd);
}

// for the Users screen: may this actor change that user (the same rule as mayTouch, without throwing)
const mayTouchUser = (actor, target) => { try { mayTouch(actor, target); return true; } catch { return false; } };

module.exports = { view, findUser, create, update, resetPassword, labelOf, mayTouchUser };
