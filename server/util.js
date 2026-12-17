'use strict';
const crypto = require('crypto');

const LIMITS = {
  maxParticipants: 200,
  maxCsvBytes: 1024 * 1024, // 1 MB
  maxCsvRows: 2000,
  nameMax: 60,
  titleMax: 80,
  budgetMax: 40,
  messageMax: 500,
  emailMax: 120,
  phoneMax: 30,
};

// 24 random bytes -> 32 URL-safe characters (192 bits). Never sequential, never guessable.
function newToken() {
  return crypto.randomBytes(24).toString('base64url');
}
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

// Names: NFC-normalise (so "é" typed two ways is the same), drop control / zero-width junk
// (but keep the zero-width joiner, which emoji sequences need), collapse whitespace, trim.
function cleanName(s) {
  return String(s ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u200b\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
// Uniqueness key: case-insensitive, trimmed, normalised.
function nameKey(name) {
  return cleanName(name).toLowerCase();
}

function cleanText(s, max) {
  return String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}
function cleanEmail(s) {
  const v = cleanText(s, LIMITS.emailMax);
  if (!v) return { value: '', invalid: false };
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? { value: v, invalid: false } : { value: '', invalid: true };
}
function cleanPhone(s) {
  const v = cleanText(s, LIMITS.phoneMax);
  if (!v) return { value: '', invalid: false };
  return /^[+()\d][\d\s().\-]{4,}$/.test(v) ? { value: v, invalid: false } : { value: '', invalid: true };
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

module.exports = { LIMITS, newToken, TOKEN_RE, cleanName, nameKey, cleanText, cleanEmail, cleanPhone, HttpError };
