'use strict';
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

// Secrets (participant codes, admin passwords) are only ever stored as salted scrypt hashes.
// The cost is stored inside the hash, so it can be changed later without breaking old hashes.
// (Tests set SCRYPT_COST to a small value to run fast.)
const cost = () => Number(process.env.SCRYPT_COST || 16384);
const opts = (N) => ({ N, r: 8, p: 1, maxmem: 128 * N * 8 * 4 });

async function hashSecret(secret) {
  const N = cost();
  const salt = crypto.randomBytes(16);
  const key = await scrypt(secret, salt, 32, opts(N));
  return ['s1', N, salt.toString('base64url'), key.toString('base64url')].join('$');
}

async function verifySecret(secret, stored) {
  if (typeof secret !== 'string' || typeof stored !== 'string') return false;
  const [version, n, salt, key] = stored.split('$');
  if (version !== 's1' || !n || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64url');
  const actual = await scrypt(secret, Buffer.from(salt, 'base64url'), expected.length, opts(Number(n)));
  return crypto.timingSafeEqual(actual, expected);
}

// Session tokens are random; only their SHA-256 is stored.
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return null; }
    }
  }
  return null;
}

module.exports = { hashSecret, verifySecret, sha256, getCookie };
