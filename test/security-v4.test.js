// Requirements v4 — strict access for cashiers, the owner's user & permission panel, the approvals log, My Profile
// (password, login email, photo, signing out other devices) and two-step sign-in (TOTP).
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');
const totp = require('../src/lib/totp');

const PHOTO = 'data:image/jpeg;base64,' + Buffer.from('a tiny picture').toString('base64');

test('security: a cashier gets sale and billing only; khata, vendors, finance, users and settings are closed', async () => {
    const h = await setup({ name: 'Strict Shop' });
    const cust = (await h.post('/api/parties', { type: 'CUSTOMER', name: 'Udhaar Wala', openingBalance: 500000 })).data;
    const vend = (await h.post('/api/parties', { type: 'VENDOR', name: 'Supplier Co', openingBalance: 300000 })).data;
    const cashier = await h.user('CASHIER', ['sales.create']);
    // the udhaar ledger and balances
    for (const p of ['/api/khata/summary', `/api/khata/customers/${cust.id}`, '/api/khata/promises', '/api/khata/messages', '/api/khata/dues']) assert.equal((await h.get(p, cashier)).status, 403, p);
    assert.equal((await h.post('/api/khata/receive', { partyId: cust.id, amount: 100 }, cashier)).status, 403);
    assert.equal((await h.post('/api/khata/entries', { kind: 'UDHAAR', partyId: cust.id, amount: 100 }, cashier)).status, 403);
    assert.equal((await h.get(`/api/parties/${cust.id}/ledger`, cashier)).status, 403);
    // the POS customer search shows no balance
    const found = (await h.get('/api/parties?type=CUSTOMER&q=udhaar', cashier)).data;
    assert.equal(found.length, 1);
    assert.equal(found[0].balance, null);
    assert.equal((await h.get('/api/parties/' + cust.id, cashier)).data.balance, null);
    // bill sharing on WhatsApp still works (templates and the message log, no gateway settings)
    const m = await h.get('/api/khata/messaging', cashier);
    assert.equal(m.status, 200);
    assert.ok(m.data.billUr && !('urlTemplate' in m.data));
    assert.equal((await h.post('/api/khata/messages/log', { kind: 'RECEIPT', to: '03001234567', body: 'bill' }, cashier)).status, 200);
    // vendors, finance, users, settings, backups
    assert.equal((await h.get('/api/parties?type=VENDOR', cashier)).status, 403);
    assert.equal((await h.get('/api/parties/' + vend.id, cashier)).status, 403);
    assert.equal((await h.get('/api/finance/payments', cashier)).status, 403);
    assert.equal((await h.get('/api/settings/users', cashier)).status, 403);
    assert.equal((await h.get('/api/settings/users/approvals', cashier)).status, 403);
    assert.equal((await h.put('/api/settings/receipt', { showLogo: false }, cashier)).status, 403);
    assert.equal((await h.get('/api/backup/download', cashier)).status, 403);
    // the cash / bank accounts the POS picks from come without their balances
    const acc = await h.get('/api/finance/accounts', cashier);
    assert.equal(acc.status, 200);
    assert.ok(acc.data.length && acc.data.every(a => !('balance' in a)));
    assert.ok((await h.get('/api/finance/accounts')).data.every(a => 'balance' in a));
    // a cashier closes only the cash drawer
    const bank = (await h.post('/api/finance/accounts', { name: 'Meezan', type: 'BANK' })).data;
    const pv = await h.get('/api/day-close/preview?accountId=' + bank.id, cashier);
    assert.equal(pv.status, 200);
    assert.notEqual(pv.data.accountId, bank.id);
    // vendor details are their own permission; khata.view opens the ledger
    const buyer = await h.user('MANAGER', ['purchases.manage', 'vendors.manage']);
    assert.equal((await h.get('/api/parties?type=VENDOR', buyer)).status, 200);
    assert.equal((await h.get('/api/khata/dues', buyer)).status, 200);
    assert.equal((await h.get('/api/parties?type=CUSTOMER', buyer)).status, 403);
    const khata = await h.user('CASHIER', ['sales.create', 'khata.view']);
    assert.equal((await h.get('/api/khata/summary', khata)).status, 200);
    assert.equal((await h.get('/api/parties?type=CUSTOMER&q=udhaar', khata)).data[0].balance, 500000);
    // customers without the khata: names and limits yes, balances no
    const clerk = await h.user('MANAGER', ['parties.manage']);
    const list = (await h.get('/api/parties?type=CUSTOMER', clerk)).data;
    assert.equal(list[0].balance, null);
    assert.equal((await h.get('/api/parties/stats?type=CUSTOMER', clerk)).data.receivables, null);
    assert.equal((await h.get(`/api/parties/${cust.id}/ledger`, clerk)).status, 403);
    assert.equal((await h.post('/api/khata/entries', { kind: 'UDHAAR', partyId: cust.id, amount: 100 }, clerk)).status, 403);
    const imp = await h.post('/api/parties/import?type=CUSTOMER', { rows: [{ name: 'Old One', balance: 5000 }] }, clerk);
    assert.equal(imp.status, 403, 'old balances are the udhaar ledger');
});

test('security: the owner manages users and permissions — limits, no self-change, an owner always kept, instant revoke', async () => {
    const h = await setup({ name: 'Users Shop', plan: 'starter' }); // starter: 3 users
    const d0 = (await h.get('/api/settings/users')).data;
    assert.equal(d0.users.length, 1);
    assert.ok(d0.users[0].self && d0.isOwner);
    assert.deepEqual(d0.limit, { used: 1, limit: 3 });
    const me = d0.users[0];
    // add a cashier: the preset is new sale only
    const add = await h.post('/api/settings/users', { name: 'Ali Cashier', email: 'ali-' + Date.now() + '@test.hisabpro', password: 'Temp@12345', role: 'CASHIER' });
    assert.equal(add.status, 200, JSON.stringify(add.data));
    assert.deepEqual(add.data.permissions, ['sales.create']);
    assert.equal(add.data.mustChangePassword, true);
    const cashierLogin = await h.call('POST', '/api/auth/login', { email: add.data.email, password: 'Temp@12345' });
    const cashier = cashierLogin.data.token;
    assert.equal((await h.get('/api/auth/me', cashier)).status, 200);
    // tick more for them, module by module
    const upd = await h.patch('/api/settings/users/' + add.data.id, { permissions: ['sales.create', 'khata.view', 'data.export'] });
    assert.equal(upd.status, 200);
    assert.deepEqual(upd.data.permissions, ['sales.create', 'khata.view', 'data.export']);
    assert.equal((await h.get('/api/auth/me', cashier)).status, 401, 'a permission change signs them out (fresh access at once)');
    // a manager with User management: not owners, only what they have
    const mgr = await h.post('/api/settings/users', { name: 'Mgr', email: 'mgr-' + Date.now() + '@test.hisabpro', password: 'Temp@12345', role: 'MANAGER', permissions: ['users.manage', 'sales.create', 'sales.view'] });
    assert.equal(mgr.status, 200, JSON.stringify(mgr.data));
    const mgrTok = (await h.call('POST', '/api/auth/login', { email: mgr.data.email, password: 'Temp@12345' })).data.token;
    assert.equal((await h.patch('/api/settings/users/' + me.id, { name: 'X' }, mgrTok)).status, 403, 'a manager cannot change an owner');
    // the cashier now holds keys the manager lacks (khata, export): only the owner may change them
    assert.equal((await h.patch('/api/settings/users/' + add.data.id, { permissions: ['sales.create', 'sales.view'] }, mgrTok)).status, 403);
    assert.equal((await h.patch('/api/settings/users/' + add.data.id, { permissions: ['sales.create'] })).status, 200);
    assert.equal((await h.patch('/api/settings/users/' + add.data.id, { permissions: ['sales.create', 'sales.view'] }, mgrTok)).status, 200);
    const give = await h.patch('/api/settings/users/' + add.data.id, { permissions: ['sales.create', 'cost.view'] }, mgrTok);
    assert.equal(give.status, 403, 'cannot give a key they do not have');
    assert.equal((await h.patch('/api/settings/users/' + add.data.id, { role: 'OWNER' }, mgrTok)).status, 403);
    assert.equal((await h.patch('/api/settings/users/' + mgr.data.id, { permissions: Perms().ALL }, mgrTok)).status, 400, 'nobody changes their own permissions');
    // the plan limit (3 active users)
    const fourth = await h.post('/api/settings/users', { name: 'Four', email: 'four-' + Date.now() + '@test.hisabpro', password: 'Temp@12345', role: 'CASHIER' });
    assert.equal(fourth.status, 403);
    // self-change and the last owner
    assert.equal((await h.patch('/api/settings/users/' + me.id, { active: false })).status, 400);
    assert.equal((await h.patch('/api/settings/users/' + me.id, { role: 'MANAGER' })).status, 400);
    // switching off revokes at once
    const tok2 = (await h.call('POST', '/api/auth/login', { email: add.data.email, password: 'Temp@12345' })).data.token;
    assert.equal((await h.get('/api/auth/me', tok2)).status, 200);
    assert.equal((await h.patch('/api/settings/users/' + add.data.id, { active: false })).status, 200);
    assert.equal((await h.get('/api/auth/me', tok2)).status, 401);
    assert.equal((await h.call('POST', '/api/auth/login', { email: add.data.email, password: 'Temp@12345' })).status, 401);
    // reset password: unlocked, must change at next sign-in
    assert.equal((await h.patch('/api/settings/users/' + add.data.id, { active: true })).status, 200);
    const rs = await h.post(`/api/settings/users/${add.data.id}/reset-password`, { password: 'Fresh@12345' });
    assert.equal(rs.status, 200);
    assert.equal((await h.call('POST', '/api/auth/login', { email: add.data.email, password: 'Fresh@12345' })).status, 200);
    assert.equal((await h.post(`/api/settings/users/${me.id}/reset-password`, { password: 'Fresh@12345' })).status, 400, 'own password: My Profile');
});

test('security: the approvals log lists every admin-password approval with who, when and why', async () => {
    const h = await setup({ name: 'Approvals Shop' });
    const cashier = await h.user('CASHIER', ['sales.create']);
    assert.equal((await h.post('/api/approvals', { action: 'SALE_CANCEL', password: 'nope', reason: 'x', refId: 'abc', ref: 'INV-9' }, cashier)).status, 400);
    const ok = await h.post('/api/approvals', { action: 'SALE_CANCEL', password: 'Owner@12345', reason: 'customer returned the goods', refId: 'abc', ref: 'INV-9' }, cashier);
    assert.equal(ok.status, 200);
    const log = (await h.get('/api/settings/users/approvals')).data;
    assert.deepEqual(log.counts, { granted: 1, failed: 1 });
    const g = log.rows.find(r => r.granted);
    assert.equal(g.action, 'SALE_CANCEL');
    assert.equal(g.ref, 'INV-9');
    assert.equal(g.approvedBy, 'Test Owner');
    assert.equal(g.reason, 'customer returned the goods');
    assert.equal(g.requestedBy, 'CASHIER');
    assert.equal((await h.get('/api/settings/users/approvals?status=failed')).data.rows.length, 1);
    assert.equal((await h.get('/api/settings/users/approvals?kind=DISCOUNT')).data.rows.length, 0);
});

test('security: My Profile — name, photo, password, login email, history, sign out other devices', async () => {
    const h = await setup({ name: 'Profile Shop' });
    const p0 = (await h.get('/api/auth/profile')).data;
    assert.equal(p0.email, h.email);
    assert.equal(p0.canChangeEmail, true);
    assert.ok(p0.history.some(x => x.action === 'auth.login'));
    assert.equal((await h.patch('/api/auth/profile', { name: 'Waqas Owner', photoUrl: PHOTO })).status, 200);
    const me = (await h.get('/api/auth/me')).data;
    assert.equal(me.name, 'Waqas Owner');
    assert.equal(me.photoUrl, PHOTO);
    assert.equal((await h.patch('/api/auth/profile', { photoUrl: 'javascript:alert(1)' })).status, 400);
    // a second session, then "sign out from all other devices": this one gets a fresh token, the other ends
    const other = (await h.call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' })).data.token;
    const lo = await h.post('/api/auth/logout-others');
    assert.equal(lo.status, 200);
    assert.equal((await h.get('/api/auth/me', other)).status, 401);
    assert.equal((await h.get('/api/auth/me', h.token)).status, 401);
    let tok = lo.data.token;
    assert.equal((await h.get('/api/auth/me', tok)).status, 200);
    // password: the current one is needed; other users' passwords stay as they were
    const cashierEmail = 'pc-' + Date.now() + '@test.hisabpro';
    await h.post('/api/settings/users', { name: 'C', email: cashierEmail, password: 'Temp@12345', role: 'CASHIER' }, tok);
    assert.equal((await h.post('/api/auth/password', { current: 'wrong', password: 'NewOwner@123' }, tok)).status, 400);
    const pw = await h.post('/api/auth/password', { current: 'Owner@12345', password: 'NewOwner@123' }, tok);
    assert.equal(pw.status, 200);
    tok = pw.data.token;
    assert.equal((await h.call('POST', '/api/auth/login', { email: cashierEmail, password: 'Temp@12345' })).status, 200);
    // login email (needs the password)
    const newEmail = 'renamed-' + Date.now() + '@test.hisabpro';
    assert.equal((await h.post('/api/auth/email', { email: newEmail, password: 'Owner@12345' }, tok)).status, 400);
    const em = await h.post('/api/auth/email', { email: newEmail, password: 'NewOwner@123' }, tok);
    assert.equal(em.status, 200);
    assert.equal((await h.call('POST', '/api/auth/login', { email: newEmail, password: 'NewOwner@123' })).status, 200);
    // a cashier cannot change their own login email
    const cTok = (await h.call('POST', '/api/auth/login', { email: cashierEmail, password: 'Temp@12345' })).data.token;
    assert.equal((await h.post('/api/auth/email', { email: 'x' + newEmail, password: 'Temp@12345' }, cTok)).status, 403);
    assert.equal((await h.get('/api/auth/profile', cTok)).data.canChangeEmail, false);
});

test('security: two-step sign-in — set up, enable, sign in with a code; tickets are never sessions; off needs password + code', async () => {
    const h = await setup({ name: 'TOTP Shop' });
    const { prisma } = require('../src/db');
    const s = (await h.post('/api/auth/2fa/setup')).data;
    assert.match(s.secret, /^[A-Z2-7]{32}$/);
    assert.ok(s.uri.startsWith('otpauth://totp/HisabPro:'));
    const now = totp.stepOf();
    assert.equal((await h.post('/api/auth/2fa/enable', { code: '000000' === totp.codeAt(s.secret, now) ? '111111' : '000000' })).status, 400);
    const en = await h.post('/api/auth/2fa/enable', { code: totp.codeAt(s.secret, now) });
    assert.equal(en.status, 200);
    assert.equal((await h.get('/api/auth/me')).status, 401, 'sessions made without the code end');
    const tok = en.data.token;
    const me = (await h.get('/api/auth/me', tok)).data;
    assert.equal(me.totpOn, true);
    // sign in: password → ticket → code
    const l1 = await h.call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' });
    assert.equal(l1.status, 200);
    assert.equal(l1.data.needCode, true);
    assert.ok(!l1.data.token);
    // point 1: the ticket is not a session, anywhere
    for (const p of ['/api/auth/me', '/api/settings/users', '/api/auth/profile']) assert.equal((await h.get(p, l1.data.ticket)).status, 401, p);
    assert.equal((await h.post('/api/auth/2fa/disable', { password: 'Owner@12345' }, l1.data.ticket)).status, 401);
    // nor is an admin-approval ticket
    const cashier = await h.user('CASHIER', ['sales.create']);
    const appr = (await h.post('/api/approvals', { action: 'SALE_CANCEL', password: 'Owner@12345', reason: 'test', refId: 'some-bill' }, cashier)).data.approval;
    assert.ok(appr);
    assert.equal((await h.get('/api/auth/me', appr)).status, 401);
    // wrong / forged
    assert.equal((await h.call('POST', '/api/auth/login/code', { ticket: l1.data.ticket, code: '12345' })).status, 400);
    assert.equal((await h.call('POST', '/api/auth/login/code', { ticket: 'forged', code: '123456' })).status, 401);
    // the step used to enable cannot be used again; the next one works once
    assert.equal((await h.call('POST', '/api/auth/login/code', { ticket: l1.data.ticket, code: totp.codeAt(s.secret, now) })).status, 400, 'already used');
    const next = totp.codeAt(s.secret, now + 1);
    const l2 = await h.call('POST', '/api/auth/login/code', { ticket: l1.data.ticket, code: next });
    assert.equal(l2.status, 200, JSON.stringify(l2.data));
    assert.ok(l2.data.token);
    assert.equal((await h.call('POST', '/api/auth/login/code', { ticket: l1.data.ticket, code: next })).status, 400, 'the same code cannot be used twice');
    // turning it off: the password alone is not enough; then password + a fresh code, and every other session ends
    assert.equal((await h.post('/api/auth/2fa/disable', { password: 'Owner@12345' }, l2.data.token)).status, 400);
    assert.equal((await h.post('/api/auth/2fa/disable', { password: 'wrong', code: next }, l2.data.token)).status, 400);
    await prisma.user.update({ where: { id: me.id }, data: { failedLogins: 0, lockedUntil: null } }); // the wrong tries above
    await prisma.secret.deleteMany({ where: { key: 'totpStep:' + me.id } }); // pretend 30 seconds passed (a fresh step)
    const off = await h.post('/api/auth/2fa/disable', { password: 'Owner@12345', code: next }, l2.data.token);
    assert.equal(off.status, 200, JSON.stringify(off.data));
    assert.equal((await h.get('/api/auth/me', l2.data.token)).status, 401, 'other sessions end');
    assert.equal((await h.get('/api/auth/me', off.data.token)).status, 200);
    const l3 = await h.call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' });
    assert.ok(l3.data.token && !l3.data.needCode);
});

test('security: wrong two-step codes lock the account (5 → 15 minutes), also at PC set-up; a code works once; PCs never get the secret', async () => {
    const h = await setup({ name: 'PC 2FA Shop' });
    const { prisma } = require('../src/db');
    const s = (await h.post('/api/auth/2fa/setup')).data;
    const now = totp.stepOf();
    const tok = (await h.post('/api/auth/2fa/enable', { code: totp.codeAt(s.secret, now) })).data.token;
    const me = (await h.get('/api/auth/me', tok)).data;
    const activate = (code, name = 'Counter') => h.call('POST', '/api/device/activate', { email: h.email, password: 'Owner@12345', code, name });
    assert.equal((await activate('')).status, 401, 'the code is needed');
    // a right, fresh code sets up the PC; the same code again is refused
    const good = totp.codeAt(s.secret, now + 1);
    const ok = await activate(good);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal((await activate(good, 'Counter 2')).status, 401, 'a used code cannot set up a second PC');
    // the PC receives users without the two-step secret (password hash kept for signing in offline)
    const snap = await (await fetch(h.base + '/api/sync/snapshot?tbl=User', { headers: { 'x-device-token': ok.data.deviceToken } })).json();
    const row = snap.rows.find(r => r.id === me.id);
    assert.equal(row.totpSecret, '');
    assert.equal(row.totpOn, true);
    assert.ok(row.passwordHash);
    await h.patch('/api/auth/profile', { name: 'Owner Renamed' }, tok); // a change the PC pulls
    const pull = await (await fetch(h.base + '/api/sync/pull?cursor=0', { headers: { 'x-device-token': ok.data.deviceToken } })).json();
    const pulled = (pull.rows || []).filter(r => r.tbl === 'User').map(r => r.row);
    assert.ok(pulled.length && pulled.every(r => r.totpSecret === ''));
    // brute force: wrong codes count like wrong passwords
    const goodNow = new Set([-1, 0, 1, 2].map(d => totp.codeAt(s.secret, totp.stepOf() + d)));
    const wrong = [];
    for (let i = 0; wrong.length < 5; i++) { const c = String(100000 + i); if (!goodNow.has(c)) wrong.push(c); }
    for (const c of wrong) assert.equal((await activate(c)).status, 401);
    const u = await prisma.user.findUnique({ where: { id: me.id } });
    assert.ok(u.lockedUntil && u.lockedUntil > new Date(), 'locked after 5 wrong codes');
    await prisma.secret.deleteMany({ where: { key: 'totpStep:' + me.id } });
    assert.equal((await activate(totp.codeAt(s.secret, totp.stepOf()))).status, 401, 'even a right code waits out the lock');
    const l = await h.call('POST', '/api/auth/login', { email: h.email, password: 'Owner@12345' });
    assert.equal(l.status, 401, 'signing in waits too');
});

test('security: a manager with User management cannot take over a stronger user', async () => {
    const h = await setup({ name: 'Takeover Shop' });
    const mk = p => `${p}-${Math.random().toString(36).slice(2, 8)}@test.hisabpro`;
    const victim = (await h.post('/api/settings/users', { name: 'Victim', email: mk('victim'), role: 'MANAGER', password: 'Victim@12345', permissions: ['cost.view', 'khata.view', 'settings.manage', 'reports.view', 'users.manage'] })).data;
    const weak = (await h.post('/api/settings/users', { name: 'Weak', email: mk('weak'), role: 'CASHIER', password: 'Weak@12345', permissions: ['sales.create'] })).data;
    const att = (await h.post('/api/settings/users', { name: 'Att', email: mk('att'), role: 'MANAGER', password: 'Attack@12345', permissions: ['users.manage', 'sales.create'] })).data;
    const at = (await h.call('POST', '/api/auth/login', { email: att.email, password: 'Attack@12345' })).data.token;
    assert.equal((await h.post(`/api/settings/users/${victim.id}/reset-password`, { password: 'Pwned@12345' }, at)).status, 403);
    assert.equal((await h.call('POST', '/api/auth/login', { email: victim.email, password: 'Pwned@12345' })).status, 401);
    assert.equal((await h.patch(`/api/settings/users/${victim.id}`, { email: mk('mine') }, at)).status, 403);
    assert.equal((await h.patch(`/api/settings/users/${victim.id}`, { active: false }, at)).status, 403);
    assert.equal((await h.patch(`/api/settings/users/${victim.id}`, { permissions: ['sales.create'] }, at)).status, 403);
    // a user within their own keys: allowed
    assert.equal((await h.post(`/api/settings/users/${weak.id}/reset-password`, { password: 'Fresh@12345' }, at)).status, 200);
    assert.equal((await h.patch(`/api/settings/users/${weak.id}`, { name: 'Weak Two' }, at)).status, 200);
    const list = (await h.get('/api/settings/users', at)).data.users;
    assert.equal(list.find(u => u.id === victim.id).canTouch, false);
    assert.equal(list.find(u => u.id === weak.id).canTouch, true);
    // the owner can, and a reset turns two-step sign-in off (the way back for a lost phone)
    assert.equal((await h.post(`/api/settings/users/${victim.id}/reset-password`, { password: 'Owner2@12345' })).status, 200);
});

test('security: finance, purchase and day-close data follow the permissions', async () => {
    const h = await setup({ name: 'Gaps Shop' });
    const soap = (await h.post('/api/inventory/products', { name: 'Soap', retailPrice: 12000, cost: 8000, openingStock: 50 })).data.id;
    await h.post('/api/parties', { type: 'CUSTOMER', name: 'Udhaar Wala', openingBalance: 500000 });
    await h.post('/api/parties', { type: 'VENDOR', name: 'Supplier Co', openingBalance: 300000, bankDetails: 'IBAN PK00 1234' });
    // finance without the khata / vendor keys sees neither party list with balances
    const fin = await h.user('MANAGER', ['finance.manage']);
    assert.deepEqual((await h.get('/api/finance/parties?type=CUSTOMER', fin)).data, []);
    assert.deepEqual((await h.get('/api/finance/parties?type=VENDOR', fin)).data, []);
    const fin2 = await h.user('MANAGER', ['finance.manage', 'khata.view', 'vendors.manage']);
    assert.equal((await h.get('/api/finance/parties?type=CUSTOMER', fin2)).data[0].balance, 500000);
    assert.equal((await h.get('/api/finance/parties?type=VENDOR', fin2)).data[0].balance, 300000);
    // a purchase clerk picks vendors by name; balance and bank details need "Vendor details"
    const buyer = await h.user('MANAGER', ['purchases.manage']);
    const v = (await h.get('/api/purchases/vendors', buyer)).data[0];
    assert.equal(v.name, 'Supplier Co');
    assert.ok(!('balance' in v) && !('bankDetails' in v));
    const buyer2 = await h.user('MANAGER', ['purchases.manage', 'vendors.manage']);
    assert.equal((await h.get('/api/purchases/vendors', buyer2)).data[0].bankDetails, 'IBAN PK00 1234');
    // day close: a cashier sees their own counter only
    assert.equal((await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 3 }], payments: [{ method: 'CASH', amount: 36000 }] })).status, 200);
    const cashier = await h.user('CASHIER', ['sales.create']);
    assert.equal((await h.post('/api/pos/sales', { items: [{ productId: soap, qty: 1 }], payments: [{ method: 'CASH', amount: 12000 }] }, cashier)).status, 200);
    const mine = (await h.get('/api/day-close/preview', cashier)).data;
    assert.equal(mine.scope, 'OWN');
    assert.equal(mine.opening, 0);
    assert.equal(mine.sales.count, 1);
    assert.equal(mine.sales.total, 12000);
    assert.equal(mine.expected, 12000);
    const shop = (await h.get('/api/day-close/preview')).data;
    assert.equal(shop.sales.count, 2);
    assert.equal((await h.post('/api/day-close', { day: mine.day, counted: 12000 }, cashier)).data.difference, 0);
    assert.equal((await h.get('/api/day-close', cashier)).data.length, 1);
});

function Perms() { return require('../public/js/shared/permissions'); }
