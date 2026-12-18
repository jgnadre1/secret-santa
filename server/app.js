'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');

const { createDb, isConnError } = require('./db');
const { computeAssignment } = require('./assign');
const { parseCsv, validateRows, toCsv, TEMPLATE } = require('./csv');
const { hashSecret, verifySecret, sha256, getCookie } = require('./auth');
const {
  LIMITS, newToken, TOKEN_RE, cleanName, nameKey, cleanText, cleanSecret, HttpError,
} = require('./util');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_COOKIE = 'santa_admin';
const SESSION_DAYS = 7;

const MSG = {
  locked: 'The draw has started, so the participant list is locked.',
  duplicate: 'Another person already has this name. Add a distinguishing suffix, e.g. "Alex R.".',
  tooFew: 'At least 3 participants are needed to start.',
  impossible:
    'No valid draw is possible with these participants and exclusions (nobody can draw themselves or an excluded partner). Remove an exclusion or add participants.',
  notReady: 'The organizer is still setting things up. Please try again a bit later.',
  badCodeFormat: `Please choose a secret code of at least ${LIMITS.codeMin} characters.`,
  wrongCode: 'That code is not right.',
  codeLocked: `Too many wrong codes. Please try again in ${LIMITS.lockMinutes} minutes.`,
  badPasswordFormat: `The admin password needs at least ${LIMITS.passwordMin} characters.`,
  wrongPassword: 'That password is not right.',
  passwordLocked: `Too many wrong passwords. Please try again in ${LIMITS.lockMinutes} minutes.`,
};

// Pure check used for the admin dashboard, link generation and exclusions.
function feasibility(ids, pairs) {
  if (ids.length < 3) return { ok: false, code: 'too_few', message: MSG.tooFew };
  if (!computeAssignment(ids, pairs)) return { ok: false, code: 'impossible', message: MSG.impossible };
  return { ok: true };
}

function createApp(options = {}) {
  const db = options.db || createDb(options);
  const createCode = String(options.createCode ?? process.env.CREATE_CODE ?? '');
  const rl = {
    apiPerMinute: 600,
    drawPerMinute: 20,
    failuresPer10Min: 40,
    loginFailuresPer10Min: 30,
    createPerHour: 15,
    ...(options.rateLimits || {}),
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1)); // Render puts one proxy in front of the app
  app.locals.db = db;

  // Schema is created lazily and retried on failure, so the server can start (and Render can see the
  // open port) even while the Neon database is still waking up.
  let schemaReady = null;
  const ensureSchema = () => {
    if (!schemaReady) schemaReady = db.migrate().catch((e) => { schemaReady = null; throw e; });
    return schemaReady;
  };
  app.locals.ensureSchema = ensureSchema;

  // ---------- security headers (no inline scripts/styles anywhere) ----------
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'",
      'Referrer-Policy': 'no-referrer', // personal links must not leak through the Referer header
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'no-store',
    });
    next();
  });

  // Health check for Render: 200 only if the database answers.
  app.get('/healthz', async (req, res) => {
    try {
      await ensureSchema();
      await db.query('SELECT 1');
      res.json({ ok: true });
    } catch (e) {
      res.status(503).json({ ok: false });
    }
  });

  app.use(express.json({ limit: '3mb' }));

  // ---------- rate limiting (per IP) ----------
  const limiterBase = { standardHeaders: 'draft-7', legacyHeaders: false };
  const tooMany = { error: 'rate_limited', message: 'Too many attempts. Please wait a minute and try again.' };
  const apiLimiter = rateLimit({ ...limiterBase, windowMs: 60_000, limit: rl.apiPerMinute, message: tooMany });
  // Counts only "unknown link" (404) responses per IP, which throttles token guessing.
  const guessLimiter = rateLimit({
    ...limiterBase,
    windowMs: 10 * 60_000,
    limit: rl.failuresPer10Min,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode !== 404,
    message: tooMany,
  });
  // draw / unlock / set-code attempts (shared bucket)
  const drawLimiter = rateLimit({ ...limiterBase, windowMs: 60_000, limit: rl.drawPerMinute, message: tooMany });
  // admin login / password changes: counts only failures
  const loginLimiter = rateLimit({
    ...limiterBase,
    windowMs: 10 * 60_000,
    limit: rl.loginFailuresPer10Min,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => res.statusCode < 400,
    message: tooMany,
  });
  const createLimiter = rateLimit({ ...limiterBase, windowMs: 60 * 60_000, limit: rl.createPerHour, message: tooMany });
  app.use('/api', apiLimiter);
  app.use('/api', async (req, res, next) => { await ensureSchema(); next(); });

  // ---------- helpers ----------
  const notFound = () => new HttpError(404, 'invalid_link', 'This link is not valid.');
  const intParam = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : NaN);

  async function loadEvent(c, eventId) {
    const { rows } = await c.query('SELECT * FROM events WHERE id = $1', [eventId]);
    return rows[0];
  }
  const loadParticipants = async (c, eventId) => {
    const { rows } = await c.query('SELECT * FROM participants WHERE event_id = $1 ORDER BY id', [eventId]);
    return rows;
  };
  const loadPairs = async (c, eventId) => {
    const { rows } = await c.query('SELECT id, a_id, b_id FROM exclusions WHERE event_id = $1 ORDER BY id', [eventId]);
    return rows;
  };
  const sortPeople = (ps) =>
    ps.slice().sort((a, b) => Number(b.is_organizer) - Number(a.is_organizer) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id - b.id);

  async function adminState(eventId) {
    const [e, ps, pairs] = await Promise.all([loadEvent(db, eventId), loadParticipants(db, eventId), loadPairs(db, eventId)]);
    if (!e) throw notFound();
    // NOTE: assigned_participant_id and code hashes are deliberately never returned.
    return {
      event: { title: e.title, message: e.message || '', linksGenerated: e.links_generated, locked: e.assignment_done },
      participants: sortPeople(ps).map((p) => ({
        id: p.id, name: p.name,
        isOrganizer: p.is_organizer, hasDrawn: p.has_drawn,
        codeReset: p.has_drawn && !p.code_hash && p.code_was_reset,
        linkPath: p.token ? `/p/${p.token}` : null,
      })),
      exclusions: pairs.map((x) => ({ a: x.a_id, b: x.b_id, id: `${x.a_id}-${x.b_id}` })),
      progress: { drawn: ps.filter((p) => p.has_drawn).length, total: ps.length },
      readiness: e.assignment_done ? { ok: true } : feasibility(ps.map((p) => p.id), pairs.map((x) => [x.a_id, x.b_id])),
      limits: { maxParticipants: LIMITS.maxParticipants, maxCsvBytes: LIMITS.maxCsvBytes },
    };
  }

  const origin = (req) => {
    const fixed = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
    return fixed ? fixed.replace(/\/+$/, '') : `${req.protocol}://${req.get('host')}`;
  };

  // Validates and inserts one or many participants (one round trip for the insert).
  async function insertParticipants(c, ev, list) {
    const names = [], keys = [], tokens = [], flags = [];
    const seen = new Set();
    for (const item of list) {
      const clean = cleanName(item.name);
      if (!clean) throw new HttpError(400, 'empty_name', 'Please enter a name.');
      if ([...clean].length > LIMITS.nameMax) throw new HttpError(400, 'name_too_long', `Names are limited to ${LIMITS.nameMax} characters.`);
      const key = nameKey(clean);
      if (seen.has(key)) throw new HttpError(409, 'duplicate_name', MSG.duplicate);
      seen.add(key);
      names.push(clean); keys.push(key);
      tokens.push(ev.links_generated ? newToken() : null);
      flags.push(!!item.isOrganizer);
    }
    const dup = await c.query('SELECT 1 FROM participants WHERE event_id = $1 AND name_key = ANY($2::text[]) LIMIT 1', [ev.id, keys]);
    if (dup.rows.length) throw new HttpError(409, 'duplicate_name', MSG.duplicate);
    await c.query(
      `INSERT INTO participants (event_id, name, name_key, token, is_organizer)
       SELECT $1, n, k, t, o
         FROM unnest($2::text[], $3::text[], $4::text[], $5::boolean[]) AS v(n, k, t, o)`,
      [ev.id, names, keys, tokens, flags],
    );
  }

  // ---- admin sessions ----
  async function startSession(c, req, res, eventId, adminToken) {
    await c.query('DELETE FROM admin_sessions WHERE expires_at < now()');
    const token = newToken();
    await c.query(`INSERT INTO admin_sessions (token_hash, event_id, expires_at) VALUES ($1, $2, now() + ($3 || ' days')::interval)`,
      [sha256(token), eventId, String(SESSION_DAYS)]);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true, sameSite: 'strict', secure: !!req.secure,
      path: `/api/admin/${adminToken}`, maxAge: SESSION_DAYS * 24 * 3600 * 1000,
    });
  }

  // Records a failed attempt on a row (event or participant) and locks it after too many.
  // `prefix` is "admin" or "code". Called inside a transaction that holds the row lock.
  async function recordFail(c, table, id, prefix, currentFails) {
    const fails = currentFails + 1;
    const locking = fails >= LIMITS.maxFails;
    await c.query(
      `UPDATE ${table} SET ${prefix}_fails = $1, ${prefix}_locked_until = ${locking ? `now() + interval '${LIMITS.lockMinutes} minutes'` : `${prefix}_locked_until`} WHERE id = $2`,
      [locking ? 0 : fails, id]);
    return locking;
  }

  // ======================================================================
  // Public: config + create event
  // ======================================================================
  app.get('/api/config', (req, res) => {
    res.json({ requiresCode: !!createCode, limits: { maxParticipants: LIMITS.maxParticipants, maxCsvBytes: LIMITS.maxCsvBytes } });
  });

  app.post('/api/events', createLimiter, async (req, res) => {
    const b = req.body || {};
    if (createCode) {
      const a = Buffer.from(String(b.code ?? ''));
      const c = Buffer.from(createCode);
      if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
        throw new HttpError(403, 'bad_code', 'That site code is not correct.');
      }
    }
    const title = cleanText(b.title, LIMITS.titleMax);
    if (!title) throw new HttpError(400, 'title_required', 'Please give your event a title.');
    if (!cleanName(b.organizerName)) throw new HttpError(400, 'name_required', 'Please enter your own name – you take part in the draw too.');
    const password = cleanSecret(b.adminPassword, LIMITS.passwordMin, LIMITS.passwordMax);
    if (!password) throw new HttpError(400, 'bad_password', MSG.badPasswordFormat);
    const adminToken = newToken();
    const adminHash = await hashSecret(password);
    await db.tx(async (c) => {
      const { rows } = await c.query(
        'INSERT INTO events (title, message, admin_token, admin_hash) VALUES ($1,$2,$3,$4) RETURNING *',
        [title, cleanText(b.message, LIMITS.messageMax) || null, adminToken, adminHash],
      );
      await insertParticipants(c, rows[0], [{ name: b.organizerName, isOrganizer: true }]);
      await startSession(c, req, res, rows[0].id, adminToken); // the creator is signed in straight away
    });
    res.status(201).json({ adminPath: `/a/${adminToken}` });
  });

  // ======================================================================
  // Admin API (secret admin link + admin password). Never returns assignments.
  // ======================================================================
  const admin = express.Router({ mergeParams: true });
  app.use('/api/admin/:adminToken', guessLimiter, admin);

  admin.use(async (req, res, next) => {
    const t = req.params.adminToken;
    const ev = TOKEN_RE.test(t) ? (await db.query('SELECT id, admin_hash FROM events WHERE admin_token = $1', [t])).rows[0] : null;
    if (!ev) return next(notFound());
    req.eventId = ev.id;
    req.hasPassword = !!ev.admin_hash;
    next();
  });

  async function sessionHash(req) {
    const tok = getCookie(req, SESSION_COOKIE);
    if (!tok) return null;
    const h = sha256(tok);
    const ok = (await db.query('SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND event_id = $2 AND expires_at > now()', [h, req.eventId])).rows.length;
    return ok ? h : null;
  }

  // Tells the page which screen to show. Reveals nothing about the event.
  admin.get('/status', async (req, res) => {
    res.json({ passwordRequired: true, needsSetup: !req.hasPassword, authenticated: !!(await sessionHash(req)) });
  });

  admin.post('/login', loginLimiter, async (req, res) => {
    const password = String((req.body || {}).password ?? '').normalize('NFKC').trim().slice(0, 200);
    const out = await db.tx(async (c) => {
      const ev = (await c.query(
        `SELECT id, admin_hash, admin_fails, (admin_locked_until IS NOT NULL AND admin_locked_until > now()) AS locked
           FROM events WHERE id = $1 FOR UPDATE`, [req.eventId])).rows[0];
      if (!ev) return { error: 'gone' };
      if (!ev.admin_hash) return { error: 'needs_setup' };
      if (ev.locked) return { error: 'locked' };
      if (await verifySecret(password, ev.admin_hash)) {
        await c.query('UPDATE events SET admin_fails = 0, admin_locked_until = NULL WHERE id = $1', [ev.id]);
        await startSession(c, req, res, ev.id, req.params.adminToken);
        return { ok: true };
      }
      await recordFail(c, 'events', ev.id, 'admin', ev.admin_fails);
      return { error: 'wrong' };
    });
    if (out.error === 'gone') throw notFound();
    if (out.error === 'needs_setup') throw new HttpError(409, 'needs_setup', 'Please choose an admin password first.');
    if (out.error === 'locked') throw new HttpError(429, 'locked', MSG.passwordLocked);
    if (out.error === 'wrong') throw new HttpError(403, 'wrong_password', MSG.wrongPassword);
    res.json({ ok: true });
  });

  // Events created by the first version have no admin password: the first visitor with the admin link sets one.
  admin.post('/setup-password', loginLimiter, async (req, res) => {
    const password = cleanSecret((req.body || {}).password, LIMITS.passwordMin, LIMITS.passwordMax);
    if (!password) throw new HttpError(400, 'bad_password', MSG.badPasswordFormat);
    const hash = await hashSecret(password);
    const done = await db.tx(async (c) => {
      const ev = (await c.query('SELECT id, admin_hash FROM events WHERE id = $1 FOR UPDATE', [req.eventId])).rows[0];
      if (!ev) return 'gone';
      if (ev.admin_hash) return 'exists';
      await c.query('UPDATE events SET admin_hash = $1 WHERE id = $2', [hash, ev.id]);
      await startSession(c, req, res, ev.id, req.params.adminToken);
      return 'ok';
    });
    if (done === 'gone') throw notFound();
    if (done === 'exists') throw new HttpError(409, 'already_set', 'An admin password is already set. Please sign in.');
    res.json({ ok: true });
  });

  // Everything below needs a valid admin session.
  admin.use(async (req, res, next) => {
    const h = await sessionHash(req);
    if (!h) return next(new HttpError(401, 'auth_required', 'Please sign in with your admin password.'));
    req.sessionHash = h;
    next();
  });

  admin.post('/logout', async (req, res) => {
    await db.query('DELETE FROM admin_sessions WHERE token_hash = $1', [req.sessionHash]);
    res.clearCookie(SESSION_COOKIE, { path: `/api/admin/${req.params.adminToken}` });
    res.json({ ok: true });
  });

  admin.post('/password', loginLimiter, async (req, res) => {
    const b = req.body || {};
    const current = String(b.current ?? '').normalize('NFKC').trim().slice(0, 200);
    const next = cleanSecret(b.next, LIMITS.passwordMin, LIMITS.passwordMax);
    if (!next) throw new HttpError(400, 'bad_password', MSG.badPasswordFormat);
    const newHash = await hashSecret(next);
    const out = await db.tx(async (c) => {
      const ev = (await c.query(
        `SELECT id, admin_hash, admin_fails, (admin_locked_until IS NOT NULL AND admin_locked_until > now()) AS locked
           FROM events WHERE id = $1 FOR UPDATE`, [req.eventId])).rows[0];
      if (!ev) return 'gone';
      if (ev.locked) return 'locked';
      if (!(await verifySecret(current, ev.admin_hash))) {
        await recordFail(c, 'events', ev.id, 'admin', ev.admin_fails);
        return 'wrong';
      }
      await c.query('UPDATE events SET admin_hash = $1, admin_fails = 0, admin_locked_until = NULL WHERE id = $2', [newHash, ev.id]);
      await c.query('DELETE FROM admin_sessions WHERE event_id = $1 AND token_hash <> $2', [ev.id, req.sessionHash]); // sign out everywhere else
      return 'ok';
    });
    if (out === 'gone') throw notFound();
    if (out === 'locked') throw new HttpError(429, 'locked', MSG.passwordLocked);
    if (out === 'wrong') throw new HttpError(403, 'wrong_password', 'The current password is not right.');
    res.json({ ok: true });
  });

  // Runs fn in a transaction that first locks the event row (so every change to an event is serialised),
  // and refuses if the list is locked by the first draw.
  const mutate = (req, fn, { allowLocked = false } = {}) =>
    db.tx(async (c) => {
      const { rows } = await c.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [req.eventId]);
      const ev = rows[0];
      if (!ev) throw notFound();
      if (ev.assignment_done && !allowLocked) throw new HttpError(409, 'locked', MSG.locked);
      return fn(c, ev);
    });

  admin.get('/', async (req, res) => res.json(await adminState(req.eventId)));

  admin.patch('/event', async (req, res) => {
    const b = req.body || {};
    const title = cleanText(b.title, LIMITS.titleMax);
    if (!title) throw new HttpError(400, 'title_required', 'The title cannot be empty.');
    await mutate(req, (c) =>
      c.query('UPDATE events SET title=$1, message=$2 WHERE id=$3', [title, cleanText(b.message, LIMITS.messageMax) || null, req.eventId]),
    { allowLocked: true });
    res.json(await adminState(req.eventId));
  });

  admin.delete('/event', async (req, res) => {
    await mutate(req, (c) => c.query('DELETE FROM events WHERE id = $1', [req.eventId]), { allowLocked: true });
    res.clearCookie(SESSION_COOKIE, { path: `/api/admin/${req.params.adminToken}` });
    res.json({ deleted: true });
  });

  // ---- participants ----
  admin.post('/participants', async (req, res) => {
    const b = req.body || {};
    await mutate(req, async (c, ev) => {
      const n = (await c.query('SELECT COUNT(*)::int AS n FROM participants WHERE event_id = $1', [ev.id])).rows[0].n;
      if (n >= LIMITS.maxParticipants) throw new HttpError(409, 'limit', `The limit is ${LIMITS.maxParticipants} participants.`);
      await insertParticipants(c, ev, [b]);
    });
    res.status(201).json(await adminState(req.eventId));
  });

  admin.patch('/participants/:id', async (req, res) => {
    const b = req.body || {};
    const id = intParam(req.params.id);
    await mutate(req, async (c, ev) => {
      const p = (await c.query('SELECT id FROM participants WHERE id = $1 AND event_id = $2', [id, ev.id])).rows[0];
      if (!p) throw new HttpError(404, 'not_found', 'Participant not found.');
      const name = cleanName(b.name);
      if (!name) throw new HttpError(400, 'empty_name', 'Please enter a name.');
      if ([...name].length > LIMITS.nameMax) throw new HttpError(400, 'name_too_long', `Names are limited to ${LIMITS.nameMax} characters.`);
      const key = nameKey(name);
      const dup = await c.query('SELECT 1 FROM participants WHERE event_id = $1 AND name_key = $2 AND id <> $3', [ev.id, key, p.id]);
      if (dup.rows.length) throw new HttpError(409, 'duplicate_name', MSG.duplicate);
      await c.query('UPDATE participants SET name=$1, name_key=$2 WHERE id=$3', [name, key, p.id]);
    });
    res.json(await adminState(req.eventId));
  });

  admin.delete('/participants/:id', async (req, res) => {
    const id = intParam(req.params.id);
    await mutate(req, async (c, ev) => {
      const p = (await c.query('SELECT id, is_organizer FROM participants WHERE id = $1 AND event_id = $2', [id, ev.id])).rows[0];
      if (!p) throw new HttpError(404, 'not_found', 'Participant not found.');
      if (p.is_organizer) throw new HttpError(400, 'organizer', 'You cannot remove yourself – you are the organizer and a participant.');
      await c.query('DELETE FROM participants WHERE id = $1', [p.id]);
    });
    res.json(await adminState(req.eventId));
  });

  // ---- CSV import (preview -> fix -> confirm) ----
  const existingKeys = async (c, eventId) => {
    const { rows } = await c.query('SELECT name_key FROM participants WHERE event_id = $1', [eventId]);
    return new Set(rows.map((r) => r.name_key));
  };

  admin.post('/csv/preview', async (req, res) => {
    const { rows, hasHeader, delimiter } = parseCsv((req.body || {}).text);
    const keys = await existingKeys(db, req.eventId);
    res.json({ hasHeader, delimiter, rows: validateRows(rows, keys, keys.size) });
  });

  admin.post('/csv/validate', async (req, res) => {
    const keys = await existingKeys(db, req.eventId);
    res.json({ rows: validateRows((req.body || {}).rows, keys, keys.size) });
  });

  admin.post('/csv/import', async (req, res) => {
    const summary = await mutate(req, async (c, ev) => {
      const keys = await existingKeys(c, ev.id); // read under the event lock: the server never trusts the preview
      const checked = validateRows((req.body || {}).rows, keys, keys.size);
      const ok = checked.filter((r) => r.status === 'ok');
      if (ok.length) await insertParticipants(c, ev, ok);
      return { imported: ok.length, skipped: checked.length - ok.length };
    });
    res.json({ ...summary, state: await adminState(req.eventId) });
  });

  // ---- exclusions ----
  admin.post('/exclusions', async (req, res) => {
    const a = intParam((req.body || {}).a);
    const b = intParam((req.body || {}).b);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) throw new HttpError(400, 'bad_pair', 'Pick two different people.');
    await mutate(req, async (c, ev) => {
      const ps = await loadParticipants(c, ev.id);
      const ids = ps.map((p) => p.id);
      if (!ids.includes(a) || !ids.includes(b)) throw new HttpError(404, 'not_found', 'Participant not found.');
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const ins = await c.query(
        'INSERT INTO exclusions (event_id, a_id, b_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id', [ev.id, lo, hi]);
      if (!ins.rows.length) throw new HttpError(409, 'exists', 'This pair is already excluded.');
      const pairs = (await loadPairs(c, ev.id)).map((x) => [x.a_id, x.b_id]);
      const f = feasibility(ids, pairs);
      if (!f.ok && f.code === 'impossible') throw new HttpError(409, 'impossible', MSG.impossible); // rolls back
    });
    res.status(201).json(await adminState(req.eventId));
  });

  admin.delete('/exclusions/:id', async (req, res) => {
    const [a, b] = String(req.params.id).split('-').map(intParam);
    await mutate(req, (c, ev) => c.query('DELETE FROM exclusions WHERE event_id=$1 AND a_id=$2 AND b_id=$3', [ev.id, a, b]));
    res.json(await adminState(req.eventId));
  });

  // ---- links ----
  admin.post('/links/generate', async (req, res) => {
    await mutate(req, async (c, ev) => {
      const ps = await loadParticipants(c, ev.id);
      const pairs = (await loadPairs(c, ev.id)).map((x) => [x.a_id, x.b_id]);
      const f = feasibility(ps.map((p) => p.id), pairs);
      if (!f.ok) throw new HttpError(409, f.code, f.message);
      const missing = ps.filter((p) => !p.token).map((p) => p.id);
      if (missing.length) {
        await c.query(
          'UPDATE participants p SET token = v.t FROM unnest($1::int[], $2::text[]) AS v(id, t) WHERE p.id = v.id',
          [missing, missing.map(() => newToken())]);
      }
      await c.query('UPDATE events SET links_generated = true WHERE id = $1', [ev.id]);
    }, { allowLocked: true });
    res.json(await adminState(req.eventId));
  });

  // New token, old one stops working. Result AND secret code are untouched (use for a lost or leaked link).
  admin.post('/participants/:id/reset-link', async (req, res) => {
    const id = intParam(req.params.id);
    await mutate(req, async (c, ev) => {
      if (!ev.links_generated) throw new HttpError(409, 'no_links', 'Generate the links first.');
      const r = await c.query('UPDATE participants SET token = $1 WHERE id = $2 AND event_id = $3', [newToken(), id, ev.id]);
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'Participant not found.');
    }, { allowLocked: true });
    res.json(await adminState(req.eventId));
  });

  // For someone who forgot their secret code. The result is unchanged; whoever opens the link next chooses a new code.
  admin.post('/participants/:id/reset-code', async (req, res) => {
    const id = intParam(req.params.id);
    await mutate(req, async (c, ev) => {
      const p = (await c.query('SELECT id, has_drawn, code_hash FROM participants WHERE id = $1 AND event_id = $2', [id, ev.id])).rows[0];
      if (!p) throw new HttpError(404, 'not_found', 'Participant not found.');
      if (!p.has_drawn || !p.code_hash) throw new HttpError(409, 'nothing_to_reset', 'This person has no secret code to reset yet.');
      await c.query('UPDATE participants SET code_hash = NULL, code_fails = 0, code_locked_until = NULL, code_was_reset = true WHERE id = $1', [p.id]);
    }, { allowLocked: true });
    res.json(await adminState(req.eventId));
  });

  admin.get('/links.csv', async (req, res) => {
    const e = await loadEvent(db, req.eventId);
    if (!e || !e.links_generated) throw new HttpError(409, 'no_links', 'Generate the links first.');
    const base = origin(req);
    const ps = sortPeople(await loadParticipants(db, req.eventId));
    const rows = [['name', 'link'], ...ps.map((p) => [p.name, `${base}/p/${p.token}`])];
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="secret-santa-links.csv"' });
    res.send(toCsv(rows));
  });

  // ======================================================================
  // Participant API. The link alone never shows a result: it needs the participant's secret code.
  // ======================================================================
  const part = express.Router({ mergeParams: true });
  // The attempt limiter runs BEFORE the token lookup so a real and an unknown token are throttled identically.
  for (const action of ['draw', 'unlock', 'code']) app.post(`/api/p/:token/${action}`, drawLimiter);
  app.use('/api/p/:token', guessLimiter, part);

  part.use(async (req, res, next) => {
    const t = req.params.token;
    let row = null;
    if (TOKEN_RE.test(t)) {
      row = (await db.query(
        `SELECT p.name, p.has_drawn, (p.code_hash IS NOT NULL) AS has_code, e.title, e.message
           FROM participants p JOIN events e ON e.id = p.event_id
          WHERE p.token = $1`, [t])).rows[0];
    }
    if (!row) return next(notFound()); // same answer for "malformed" and "unknown"
    req.pRow = row;
    next();
  });

  // Never contains the result.
  part.get('/', (req, res) => {
    const r = req.pRow;
    res.json({ name: r.name, event: { title: r.title, message: r.message || '' }, hasDrawn: r.has_drawn, hasCode: r.has_code });
  });

  const PARTICIPANT_LOCK_SQL = `
    SELECT p.*, (p.code_locked_until IS NOT NULL AND p.code_locked_until > now()) AS locked
      FROM participants p WHERE p.token = $1 FOR UPDATE`;

  // Checks a code for a participant whose row is locked by this transaction; counts failures.
  async function checkCode(c, p, code) {
    if (p.locked) return { ok: false, locked: true };
    const attempt = String(code ?? '').normalize('NFKC').trim().slice(0, 200);
    if (attempt && (await verifySecret(attempt, p.code_hash))) {
      if (p.code_fails > 0 || p.code_locked_until) {
        await c.query('UPDATE participants SET code_fails = 0, code_locked_until = NULL WHERE id = $1', [p.id]);
      }
      return { ok: true };
    }
    const locking = await recordFail(c, 'participants', p.id, 'code', p.code_fails);
    return { ok: false, locked: locking };
  }
  const nameOf = async (c, id) => (await c.query('SELECT name FROM participants WHERE id = $1', [id])).rows[0].name;

  // Maps a result object (returned from a committed transaction) to the HTTP answer.
  function answer(out) {
    if (!out || out.error === 'notfound') throw notFound();
    if (out.error === 'wrong') throw new HttpError(403, 'wrong_code', MSG.wrongCode);
    if (out.error === 'locked') throw new HttpError(429, 'locked', MSG.codeLocked);
    if (out.error === 'bad_format') throw new HttpError(400, 'bad_code_format', MSG.badCodeFormat);
    if (out.error === 'not_drawn') throw new HttpError(409, 'not_drawn', 'Draw your name first.');
    if (out.error === 'code_required') throw new HttpError(409, 'code_required', 'Please choose a secret code first.');
    if (out.error === 'code_exists') throw new HttpError(409, 'code_exists', 'A secret code is already set.');
    return out;
  }

  // The draw. One transaction holding the event's row lock => atomic across any number of server instances.
  // The first draw also stores the participant's chosen secret code (hash only).
  async function drawFor(token, code) {
    const newCode = cleanSecret(code, LIMITS.codeMin, LIMITS.codeMax);
    const newHash = newCode ? await hashSecret(newCode) : null; // hashed before taking any lock
    return db.tx(async (c) => {
      const first = (await c.query('SELECT event_id FROM participants WHERE token = $1', [token])).rows[0];
      if (!first) return { error: 'notfound' };
      const ev = (await c.query('SELECT * FROM events WHERE id = $1 FOR UPDATE', [first.event_id])).rows[0];
      if (!ev) return { error: 'notfound' };
      // Re-read after taking the lock: another request may have drawn for this person while we waited.
      const p = (await c.query(PARTICIPANT_LOCK_SQL, [token])).rows[0];
      if (!p) return { error: 'notfound' };

      if (p.has_drawn) {
        if (!p.code_hash) { // code was reset (or never set): this request chooses the new code
          if (!newHash) return { error: 'bad_format' };
          await c.query('UPDATE participants SET code_hash = $1, code_fails = 0, code_locked_until = NULL, code_was_reset = false WHERE id = $2', [newHash, p.id]);
          return { result: await nameOf(c, p.assigned_participant_id), already: true };
        }
        const r = await checkCode(c, p, code); // repeated / double-clicked draw: same result, but needs the code
        if (!r.ok) return { error: r.locked ? 'locked' : 'wrong' };
        return { result: await nameOf(c, p.assigned_participant_id), already: true };
      }

      if (!newHash) return { error: 'bad_format' };
      if (!ev.assignment_done) {
        // First draw of the event: pre-compute a complete valid assignment (derangement + exclusions)
        // and lock the participant list. Nothing is revealed until each person clicks.
        const ids = (await loadParticipants(c, ev.id)).map((x) => x.id);
        const pairs = (await loadPairs(c, ev.id)).map((x) => [x.a_id, x.b_id]);
        const map = ids.length >= 3 ? computeAssignment(ids, pairs) : null;
        if (!map) throw new HttpError(409, 'not_ready', MSG.notReady);
        const givers = [...map.keys()];
        await c.query(
          'UPDATE participants p SET assigned_participant_id = v.r FROM unnest($1::int[], $2::int[]) AS v(g, r) WHERE p.id = v.g',
          [givers, givers.map((g) => map.get(g))]);
        await c.query('UPDATE events SET assignment_done = true WHERE id = $1', [ev.id]);
      }
      const fresh = (await c.query(
        `UPDATE participants SET has_drawn = true, drawn_at = now(), code_hash = $2, code_fails = 0, code_locked_until = NULL, code_was_reset = false
          WHERE id = $1 AND NOT has_drawn RETURNING assigned_participant_id AS a`, [p.id, newHash])).rows[0];
      if (!fresh || !fresh.a) throw new HttpError(500, 'server_error', 'Something went wrong.');
      return { result: await nameOf(c, fresh.a), already: false };
    });
  }

  part.post('/draw', async (req, res) => res.json(answer(await drawFor(req.params.token, (req.body || {}).code))));

  // Returning visit: the result is only returned for the correct secret code.
  part.post('/unlock', async (req, res) => {
    const code = (req.body || {}).code;
    const out = await db.tx(async (c) => {
      const p = (await c.query(PARTICIPANT_LOCK_SQL, [req.params.token])).rows[0];
      if (!p) return { error: 'notfound' };
      if (!p.has_drawn) return { error: 'not_drawn' };
      if (!p.code_hash) return { error: 'code_required' };
      const r = await checkCode(c, p, code);
      if (!r.ok) return { error: r.locked ? 'locked' : 'wrong' };
      return { result: await nameOf(c, p.assigned_participant_id) };
    });
    res.json(answer(out));
  });

  // After the organizer reset a forgotten code: choose a new one and see the (unchanged) result.
  part.post('/code', async (req, res) => {
    const newCode = cleanSecret((req.body || {}).code, LIMITS.codeMin, LIMITS.codeMax);
    const newHash = newCode ? await hashSecret(newCode) : null;
    const out = await db.tx(async (c) => {
      const p = (await c.query(PARTICIPANT_LOCK_SQL, [req.params.token])).rows[0];
      if (!p) return { error: 'notfound' };
      if (!p.has_drawn) return { error: 'not_drawn' };
      if (p.code_hash) return { error: 'code_exists' };
      if (!newHash) return { error: 'bad_format' };
      await c.query('UPDATE participants SET code_hash = $1, code_fails = 0, code_locked_until = NULL, code_was_reset = false WHERE id = $2', [newHash, p.id]);
      return { result: await nameOf(c, p.assigned_participant_id) };
    });
    res.json(answer(out));
  });

  // ======================================================================
  // Pages and static files
  // ======================================================================
  const page = (file) => (req, res) => res.sendFile(file, { root: PUBLIC_DIR });
  app.get('/', page('index.html'));
  app.get('/a/:token', page('admin.html')); // same HTML whether or not the token exists
  app.get('/p/:token', page('participant.html'));
  app.get('/template.csv', (req, res) => {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="participants-template.csv"' });
    res.send(TEMPLATE);
  });
  app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
  app.use(express.static(PUBLIC_DIR, { index: false, maxAge: 0 }));

  // ---------- errors ----------
  app.use('/api', (req, res, next) => next(new HttpError(404, 'not_found', 'Not found.')));
  app.use((req, res) => res.status(404).sendFile('404.html', { root: PUBLIC_DIR }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'file_too_large', message: 'That is too large.' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_request', message: 'Invalid request.' });
    if (err.code === '23505') return res.status(409).json({ error: 'duplicate_name', message: MSG.duplicate });
    if (isConnError(err) || err.code === '40P01' || err.code === '40001') {
      console.error('Database unavailable:', err.code || err.name);
      return res.status(503).json({ error: 'busy', message: 'The server is waking up or busy. Please try again in a few seconds.' });
    }
    // Log only the error, never the URL (it contains secret tokens), codes, passwords or results.
    console.error('Unhandled error:', err.code || err.name, err.message);
    res.status(500).json({ error: 'server_error', message: 'Something went wrong. Please try again.' });
  });

  return app;
}

module.exports = { createApp };
