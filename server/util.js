'use strict';
const crypto = require('crypto');

const LIMITS = {
  maxParticipants: 200,
  maxCsvBytes: 1024 * 1024, // 1 MB
  maxCsvRows: 2000,
  nameMax: 60,
  titleMax: 80,
  messageMax: 500,
  codeMin: 4, // participant secret code
  codeMax: 64,
  passwordMin: 6, // admin password
  passwordMax: 100,
  maxFails: 5, // wrong codes / passwords before a lock
  lockMinutes: 15,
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
// Secret codes / passwords: normalised and trimmed; returns null when the length is out of range.
function cleanSecret(value, min, max) {
  const v = String(value ?? '').normalize('NFKC').trim();
  const len = [...v].length;
  return len >= min && len <= max ? v : null;
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

module.exports = { LIMITS, newToken, TOKEN_RE, cleanName, nameKey, cleanText, cleanSecret, HttpError };
