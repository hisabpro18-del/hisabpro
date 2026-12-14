// Two-step sign-in codes (TOTP, RFC 6238): the 6-digit code an authenticator app (Google Authenticator, Microsoft
// Authenticator, Authy …) shows every 30 seconds. SHA-1, 6 digits, 30 s, as every app expects; a code from the step
// before or after is accepted too (a phone clock a little off). No package needed: HMAC from node's crypto.
const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30, DIGITS = 6;

function base32Encode(buf) {
    let bits = 0, value = 0, out = '';
    for (const b of buf) {
        value = (value << 8) | b; bits += 8;
        while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
    return out;
}
function base32Decode(s) {
    const clean = String(s || '').toUpperCase().replace(/[\s=-]/g, '');
    let bits = 0, value = 0;
    const out = [];
    for (const ch of clean) {
        const i = ALPHABET.indexOf(ch);
        if (i < 0) throw new Error('Not a base32 secret.');
        value = (value << 5) | i; bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(out);
}

// a new secret: 20 random bytes (160 bits, the size RFC 4226 recommends) → 32 base32 letters
const newSecret = () => base32Encode(crypto.randomBytes(20));

// the code for one 30-second step (RFC 4226 HOTP with the step number as the counter)
function codeAt(secret, step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
    const o = h[h.length - 1] & 15;
    const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}
const stepOf = (ms = Date.now()) => Math.floor(ms / 1000 / STEP);

// the step the code belongs to (now, one before or one after), or null when it is wrong. The caller remembers the step
// so the same code cannot be used twice.
function check(secret, code, { now = Date.now(), window = 1 } = {}) {
    const c = String(code || '').replace(/\s/g, '');
    if (!secret || !/^\d{6}$/.test(c)) return null;
    const s = stepOf(now);
    for (let d = -window; d <= window; d++) {
        const want = codeAt(secret, s + d);
        if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c))) return s + d;
    }
    return null;
}

// what the authenticator app scans (as a QR code) or what is typed into it
const otpauthUri = (secret, account, issuer = 'HisabPro') =>
    `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;

module.exports = { newSecret, codeAt, stepOf, check, otpauthUri, base32Encode, base32Decode };
