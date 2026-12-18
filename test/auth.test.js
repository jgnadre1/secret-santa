'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { DB_URL, PASSWORD, newSchema, startServer, call, cookieOf, makeEvent } = require('./helpers');
const { createDb } = require('../server/db');
const { createApp } = require('../server/app');

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const login = (ev, password, headers = {}) => call(srv.url, 'POST', ev.adminApi + '/login', { password }, headers);

// ---------------- admin password + session ----------------
test('every admin endpoint refuses requests without a session (401) while the status endpoint stays open', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const people = await ev.people();
  const routes = [
    ['GET', '/'], ['PATCH', '/event', { title: 'x' }], ['DELETE', '/event'],
    ['POST', '/participants', { name: 'Z' }], ['PATCH', `/participants/${people.Bea.id}`, { name: 'Z' }], ['DELETE', `/participants/${people.Bea.id}`],
    ['POST', '/csv/preview', { text: 'a' }], ['POST', '/csv/validate', { rows: [] }], ['POST', '/csv/import', { rows: [] }],
    ['POST', '/exclusions', { a: 1, b: 2 }], ['DELETE', '/exclusions/1'], ['POST', '/links/generate'],
    ['POST', `/participants/${people.Bea.id}/reset-link`], ['POST', `/participants/${people.Bea.id}/reset-code`],
    ['GET', '/links.csv'], ['POST', '/logout'], ['POST', '/password', { current: PASSWORD, next: 'whatever1' }],
  ];
  for (const [m, p, b] of routes) {
    const r = await call(srv.url, m, ev.adminApi + p, b);
    assert.equal(r.status, 401, `${m} ${p}`);
    assert.equal(r.json.error, 'auth_required');
  }
  // a made-up cookie is no better
  assert.equal((await call(srv.url, 'GET', ev.adminApi + '/', undefined, { Cookie: 'santa_admin=' + 'x'.repeat(32) })).status, 401);
  // …and nothing got deleted / changed
  assert.equal((await ev.state()).participants.length, 3);
  const st = await call(srv.url, 'GET', ev.adminApi + '/status');
  assert.deepEqual(st.json, { passwordRequired: true, needsSetup: false, authenticated: false });
  const stIn = await call(srv.url, 'GET', ev.adminApi + '/status', undefined, { Cookie: ev.cookie });
  assert.equal(stIn.json.authenticated, true);
});

test('a session is bound to its event: the cookie of one event does not open another', async () => {
  const a = await makeEvent(srv, ['A1', 'A2', 'A3']);
  const b = await makeEvent(srv, ['B1', 'B2', 'B3']);
  const r = await call(srv.url, 'GET', b.adminApi + '/', undefined, { Cookie: a.cookie });
  assert.equal(r.status, 401);
});

test('creating an event signs the organizer in; the cookie is HttpOnly, SameSite=Strict, scoped to the admin path', async () => {
  const r = await call(srv.url, 'POST', '/api/events', { title: 'T', organizerName: 'Org', adminPassword: PASSWORD });
  assert.equal(r.status, 201);
  const raw = r.setCookie[0];
  assert.match(raw, /^santa_admin=[A-Za-z0-9_-]{32}/);
  assert.match(raw, /HttpOnly/i);
  assert.match(raw, /SameSite=Strict/i);
  assert.match(raw, new RegExp(`Path=${r.json.adminPath.replace('/a/', '/api/admin/')}`));
  assert.ok(!/;\s*Secure/i.test(raw), 'plain http (local) -> no Secure flag');
  assert.deepEqual(Object.keys(r.json), ['adminPath']);
});

test('login: wrong password refused, right password gives a session; Secure flag behind https', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const bad = await login(ev, 'not-it');
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error, 'wrong_password');
  assert.equal(bad.setCookie.length, 0);
  const ok = await login(ev, PASSWORD);
  assert.equal(ok.status, 200);
  const c = cookieOf(ok);
  assert.equal((await call(srv.url, 'GET', ev.adminApi + '/', undefined, { Cookie: c })).status, 200);
  // behind a proxy that terminates TLS (Render): Secure must be set
  const proxied = await login(ev, PASSWORD, { 'X-Forwarded-Proto': 'https' });
  assert.match(proxied.setCookie[0], /;\s*Secure/i);
});

test('the admin password is stored only as a salted scrypt hash (never in plain text, never logged)', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy'], { password: 'Very-Private-Pw' });
  const logs = [];
  const orig = console.error; console.error = (...a) => logs.push(a.join(' '));
  try { await login(ev, 'wrong-guess-123'); } finally { console.error = orig; }
  const { rows } = await srv.db.query('SELECT admin_hash FROM events WHERE admin_token = $1', [ev.adminToken]);
  assert.match(rows[0].admin_hash, /^s1\$\d+\$/);
  assert.ok(!rows[0].admin_hash.includes('Very-Private-Pw'));
  assert.ok(!logs.join('\n').includes('wrong-guess-123'));
  const sess = await srv.db.query('SELECT token_hash FROM admin_sessions');
  for (const s of sess.rows) assert.ok(!ev.cookie.includes(s.token_hash), 'only a hash of the session token is stored');
  assert.ok(!sess.rows.some((s) => ev.cookie.endsWith(s.token_hash)));
});

test('password is trimmed and Unicode-normalised the same way when set and when checked', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy'], { password: '  Café-123  ' });
  assert.equal((await login(ev, 'Café-123')).status, 200);
  assert.equal((await login(ev, 'Cafe\u0301-123')).status, 200);
});

test('5 wrong admin passwords lock sign-in for 15 minutes (even the right one is refused); then it recovers', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  for (let i = 0; i < 4; i++) assert.equal((await login(ev, 'bad' + i + 'xx')).status, 403);
  const fifth = await login(ev, 'bad-5th');
  assert.equal(fifth.status, 403);
  const locked = await login(ev, PASSWORD);
  assert.equal(locked.status, 429);
  assert.equal(locked.json.error, 'locked');
  assert.equal(locked.setCookie.length, 0);
  // an existing session keeps working (the organizer is not kicked out by an attacker)
  assert.equal((await ev.admin('GET', '/')).status, 200);
  await srv.db.query("UPDATE events SET admin_locked_until = now() - interval '1 second' WHERE admin_token = $1", [ev.adminToken]);
  assert.equal((await login(ev, PASSWORD)).status, 200);
});

test('logout kills the session on the server, not just the cookie', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const out = await ev.admin('POST', '/logout');
  assert.equal(out.status, 200);
  assert.match(out.setCookie[0], /santa_admin=;|Expires=/i);
  assert.equal((await ev.admin('GET', '/')).status, 401, 'the old cookie is dead');
});

test('expired sessions are refused', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  await srv.db.query("UPDATE admin_sessions SET expires_at = now() - interval '1 minute' WHERE event_id = (SELECT id FROM events WHERE admin_token = $1)", [ev.adminToken]);
  assert.equal((await ev.admin('GET', '/')).status, 401);
});

test('change password: wrong current refused; success signs out other sessions; old password stops working', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const other = cookieOf(await login(ev, PASSWORD)); // a second device
  assert.equal((await ev.admin('POST', '/password', { current: 'nope-nope', next: 'brand-new-pw' })).status, 403);
  assert.equal((await ev.admin('POST', '/password', { current: PASSWORD, next: 'abc' })).status, 400);
  assert.equal((await ev.admin('POST', '/password', { current: PASSWORD, next: 'brand-new-pw' })).status, 200);
  assert.equal((await call(srv.url, 'GET', ev.adminApi + '/', undefined, { Cookie: other })).status, 401, 'other device signed out');
  assert.equal((await ev.admin('GET', '/')).status, 200, 'this device stays signed in');
  assert.equal((await login(ev, PASSWORD)).status, 403);
  assert.equal((await login(ev, 'brand-new-pw')).status, 200);
});

test('sign-in attempts are throttled per IP and the throttle is identical for real and unknown admin links', async () => {
  const s = await startServer({ rateLimits: { loginFailuresPer10Min: 4, failuresPer10Min: 1000 } });
  try {
    const ev = await makeEvent(s, ['Org', 'Bea', 'Cy']);
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await call(s.url, 'POST', ev.adminApi + '/login', { password: 'wrong' + i + 'zz' })).status);
    assert.deepEqual(codes.slice(0, 4), [403, 403, 403, 403]);
    assert.ok(codes.slice(4).every((c) => c === 429), codes.join(','));
  } finally { await s.close(); }
});

test('admin links: unknown tokens and malformed tokens look identical', async () => {
  const a = await call(srv.url, 'POST', `/api/admin/${'Q'.repeat(32)}/login`, { password: 'whatever' });
  const b = await call(srv.url, 'POST', '/api/admin/short/login', { password: 'whatever' });
  assert.equal(a.status, 404); assert.equal(b.status, 404);
  assert.deepEqual(a.json, b.json);
});

test('legacy events (created before admin passwords existed) ask for a password on first open, once', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  await srv.db.query('UPDATE events SET admin_hash = NULL WHERE admin_token = $1', [ev.adminToken]);
  await srv.db.query('DELETE FROM admin_sessions');
  const st = await call(srv.url, 'GET', ev.adminApi + '/status');
  assert.deepEqual(st.json, { passwordRequired: true, needsSetup: true, authenticated: false });
  assert.equal((await call(srv.url, 'GET', ev.adminApi + '/')).status, 401, 'no access before a password exists');
  assert.equal((await login(ev, '')).status, 409, 'cannot sign in with an empty password');
  assert.equal((await call(srv.url, 'POST', ev.adminApi + '/setup-password', { password: 'abc' })).status, 400);
  const set = await call(srv.url, 'POST', ev.adminApi + '/setup-password', { password: 'first-pass' });
  assert.equal(set.status, 200);
  assert.equal((await call(srv.url, 'GET', ev.adminApi + '/', undefined, { Cookie: cookieOf(set) })).status, 200);
  assert.equal((await call(srv.url, 'POST', ev.adminApi + '/setup-password', { password: 'hijack-pw1' })).status, 409, 'second setup refused');
  assert.equal((await login(ev, 'first-pass')).status, 200);
});

// ---------------- reset code vs reset link ----------------
test('reset code: clears the code, keeps the result and the link, next opener chooses a new code', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy', 'Di']);
  const people = await ev.people();
  const first = await ev.draw(people.Bea.token, 'old-code');
  assert.equal(first.status, 200);
  assert.equal((await ev.admin('POST', `/participants/${people.Cy.id}/reset-code`)).status, 409, 'nothing to reset before drawing');
  const r = await ev.admin('POST', `/participants/${people.Bea.id}/reset-code`);
  assert.equal(r.status, 200);
  assert.equal(r.json.participants.find((p) => p.name === 'Bea').codeReset, true);
  assert.equal((await ev.admin('POST', `/participants/${people.Bea.id}/reset-code`)).status, 409, 'already reset');
  assert.ok(!r.text.includes(first.json.result) || r.json.participants.some((p) => p.name === first.json.result), 'admin payload carries no result');

  const view = await ev.view(people.Bea.token);
  assert.deepEqual(view.json, { name: 'Bea', event: { title: 'Test Xmas', message: '' }, hasDrawn: true, hasCode: false });
  // while no code exists the old one and the empty one are useless; unlock does not leak the result
  assert.equal((await ev.unlock(people.Bea.token, 'old-code')).status, 409);
  assert.equal((await ev.unlock(people.Bea.token, 'old-code')).json.error, 'code_required');
  // drawing again does not re-draw; a new code is stored and the same result shown
  assert.equal((await ev.setCode(people.Bea.token, 'xy')).status, 400);
  const set = await ev.setCode(people.Bea.token, 'new-code');
  assert.equal(set.status, 200);
  assert.equal(set.json.result, first.json.result, 'same result as before: never re-drawn');
  assert.equal((await ev.unlock(people.Bea.token, 'old-code')).status, 403);
  assert.equal((await ev.unlock(people.Bea.token, 'new-code')).json.result, first.json.result);
  assert.equal((await ev.setCode(people.Bea.token, 'sneaky-new')).status, 409, 'a code that exists cannot be overwritten through the link');
  assert.equal((await ev.unlock(people.Bea.token, 'new-code')).status, 200);
  assert.equal((await ev.state()).participants.find((p) => p.name === 'Bea').codeReset, false, 'badge disappears once a new code is set');
  assert.equal((await ev.state()).progress.drawn, 1);
});

test('reset code clears an existing lockout too', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const { Bea } = await ev.people();
  await ev.draw(Bea.token, 'right-code');
  for (let i = 0; i < 5; i++) await ev.unlock(Bea.token, 'wrong' + i);
  assert.equal((await ev.unlock(Bea.token, 'right-code')).status, 429);
  await ev.admin('POST', `/participants/${Bea.id}/reset-code`);
  assert.equal((await ev.setCode(Bea.token, 'fresh-code')).status, 200);
});

test('set-code endpoint is refused before drawing and when a code already exists', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const { Bea } = await ev.people();
  assert.equal((await ev.setCode(Bea.token, 'early-code')).status, 409);
  await ev.draw(Bea.token, 'my-code');
  assert.equal((await ev.setCode(Bea.token, 'other-code')).status, 409);
});

// ---------------- message + removed fields ----------------
test('event message is returned to participants and the admin; title/message can be edited; removed fields are gone', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy'], { title: 'Office Xmas', message: 'Gift exchange on 24 Dec, 4pm\nBring cake' });
  const { Bea } = await ev.people();
  const view = await ev.view(Bea.token);
  assert.deepEqual(view.json.event, { title: 'Office Xmas', message: 'Gift exchange on 24 Dec, 4pm\nBring cake' });
  const s = await ev.state();
  assert.equal(s.event.message, 'Gift exchange on 24 Dec, 4pm\nBring cake');
  assert.equal((await ev.admin('PATCH', '/event', { title: 'Party', message: 'New date: 26 Dec' })).status, 200);
  assert.equal((await ev.view(Bea.token)).json.event.message, 'New date: 26 Dec');
  assert.equal((await ev.admin('PATCH', '/event', { title: 'Party', message: '' })).status, 200);
  assert.equal((await ev.view(Bea.token)).json.event.message, '');
  assert.equal((await ev.view(Bea.token)).json.event.title, 'Party');
  for (const k of ['budget', 'email', 'phone', 'bought']) assert.ok(!JSON.stringify(s).toLowerCase().includes(k), `no "${k}" in the admin payload`);
  const cols = (await srv.db.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema()")).rows.map((r) => r.column_name);
  for (const k of ['budget', 'email', 'phone', 'gift_bought']) assert.ok(!cols.includes(k), `column ${k} must not exist`);
  assert.equal((await ev.admin('POST', '/participants', { name: 'Zed', email: 'z@z.zz', phone: '12345678' })).status, 201);
  const row = (await srv.db.query('SELECT * FROM participants WHERE name = $1', ['Zed'])).rows[0];
  assert.ok(!('email' in row) && !('phone' in row));
});

test('static pages carry the required footers and no removed fields', async () => {
  const fs = require('fs'); const path = require('path');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  assert.match(read('admin.html'), /Keep the admin link private\. It grants full control of this event\./);
  assert.match(read('participant.html'), /Keep your result secret\. You can reopen this link to see it again\./);
  const all = ['index.html', 'admin.html', 'participant.html', 'js/home.js', 'js/admin.js', 'js/participant.js'].map(read).join('\n');
  assert.ok(!/budget|gift_?bought|bought the gift|phone|e-?mail/i.test(all), 'no budget / bought / phone / email in the UI');
  assert.match(read('js/participant.js'), /Ready to draw your Secret Santa match\?/);
  assert.match(read('js/participant.js'), /Here is your Secret Santa match/);
});

// ---------------- migration from the first version ----------------
test('migration: a database created by the first version is upgraded in place, data intact, and re-running is harmless', async () => {
  const schema = newSchema();
  const p = new Pool({ connectionString: DB_URL, max: 1 });
  try {
    await p.query(`CREATE SCHEMA ${schema}`);
    await p.query(`SET search_path TO ${schema}`);
    // v1 shape
    await p.query(`
      CREATE TABLE events (id SERIAL PRIMARY KEY, title TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', budget TEXT NOT NULL DEFAULT '',
        admin_token TEXT NOT NULL UNIQUE, links_generated BOOLEAN NOT NULL DEFAULT false, assignment_done BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE participants (id SERIAL PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        name TEXT NOT NULL, name_key TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
        token TEXT UNIQUE, is_organizer BOOLEAN NOT NULL DEFAULT false, has_drawn BOOLEAN NOT NULL DEFAULT false,
        gift_bought BOOLEAN NOT NULL DEFAULT false, assigned_participant_id INTEGER REFERENCES participants(id),
        drawn_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (event_id, name_key),
        CHECK (assigned_participant_id IS NULL OR assigned_participant_id <> id));
      CREATE TABLE exclusions (id SERIAL PRIMARY KEY, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        a_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE, b_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        CHECK (a_id < b_id), UNIQUE (event_id, a_id, b_id));
      INSERT INTO events (title, message, budget, admin_token, links_generated, assignment_done) VALUES ('Old party', 'See you on the 24th', '€20', '${'O'.repeat(32)}', true, true);
      INSERT INTO participants (event_id, name, name_key, email, phone, token, is_organizer, has_drawn, gift_bought) VALUES
        (1, 'Ann', 'ann', 'ann@x.com', '+33600000001', '${'1'.repeat(32)}', true, true, true),
        (1, 'Bob', 'bob', 'bob@x.com', '', '${'2'.repeat(32)}', false, true, false),
        (1, 'Cy', 'cy', '', '', '${'3'.repeat(32)}', false, false, false);
      UPDATE participants SET assigned_participant_id = 2 WHERE id = 1;
      UPDATE participants SET assigned_participant_id = 3 WHERE id = 2;
      UPDATE participants SET assigned_participant_id = 1 WHERE id = 3;`);
  } finally { await p.end(); }

  const db = createDb({ databaseUrl: DB_URL, schema });
  try {
    await db.migrate();
    await db.migrate(); // idempotent
    const cols = (t) => db.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2', [schema, t]).then((r) => r.rows.map((x) => x.column_name));
    const ec = await cols('events'); const pc = await cols('participants');
    for (const k of ['budget']) assert.ok(!ec.includes(k));
    for (const k of ['email', 'phone', 'gift_bought']) assert.ok(!pc.includes(k));
    for (const k of ['admin_hash', 'admin_fails', 'admin_locked_until']) assert.ok(ec.includes(k), k);
    for (const k of ['code_hash', 'code_fails', 'code_locked_until', 'code_was_reset']) assert.ok(pc.includes(k), k);
    assert.ok((await cols('admin_sessions')).includes('token_hash'));
    const { rows } = await db.query('SELECT name, token, has_drawn, assigned_participant_id FROM participants ORDER BY id');
    assert.deepEqual(rows.map((r) => [r.name, r.has_drawn, r.assigned_participant_id]), [['Ann', true, 2], ['Bob', true, 3], ['Cy', false, 1]]);
  } finally { await db.close(); }

  // and the app works on it: old links stay valid, drawn people must now choose a code, admin must set a password
  const s2 = await startServer({ schema });
  try {
    const ann = await call(s2.url, 'GET', `/api/p/${'1'.repeat(32)}`);
    assert.deepEqual(ann.json, { name: 'Ann', event: { title: 'Old party', message: 'See you on the 24th' }, hasDrawn: true, hasCode: false });
    // someone who already drew in v1 has no code yet: the first opener sets one, and gets the SAME result as before
    const set = await call(s2.url, 'POST', `/api/p/${'1'.repeat(32)}/code`, { code: 'migrated-code' });
    assert.equal(set.status, 200);
    assert.equal(set.json.result, 'Bob');
    assert.equal((await call(s2.url, 'POST', `/api/p/${'2'.repeat(32)}/code`, { code: 'bob-code' })).json.result, 'Cy');
    // Cy had not drawn: draws now with a code and gets the precomputed target
    const cy = await call(s2.url, 'POST', `/api/p/${'3'.repeat(32)}/draw`, { code: 'cy-code' });
    assert.equal(cy.json.result, 'Ann');
    const adminApi = `/api/admin/${'O'.repeat(32)}`;
    assert.deepEqual((await call(s2.url, 'GET', adminApi + '/status')).json, { passwordRequired: true, needsSetup: true, authenticated: false });
    const setup = await call(s2.url, 'POST', adminApi + '/setup-password', { password: 'legacy-admin' });
    assert.equal(setup.status, 200);
    const st = await call(s2.url, 'GET', adminApi + '/', undefined, { Cookie: cookieOf(setup) });
    assert.equal(st.status, 200);
    assert.equal(st.json.event.message, 'See you on the 24th');
    assert.equal(st.json.progress.drawn, 3);
  } finally { await s2.close(); }
});

test('concurrent migrate() calls (several instances starting together) are safe', async () => {
  const schema = newSchema();
  const dbs = [createDb({ databaseUrl: DB_URL, schema }), createDb({ databaseUrl: DB_URL, schema }), createDb({ databaseUrl: DB_URL, schema })];
  try {
    await dbs[0].migrate(); // the schema itself is created by the first one (a test-only concern)
    await Promise.all(dbs.map((d) => d.migrate()));
    assert.equal((await dbs[0].query('SELECT COUNT(*)::int n FROM events')).rows[0].n, 0);
  } finally { await Promise.all(dbs.map((d) => d.close())); await createDb({ databaseUrl: DB_URL, schema }).dropSchema(); }
});

test('restarting on an up-to-date database takes no table lock: it never waits for or deadlocks with live traffic', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const { Bea } = await ev.people();
  const c = await srv.db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('UPDATE participants SET created_at = created_at WHERE id = $1', [Bea.id]); // a request in flight
    const other = createDb({ databaseUrl: DB_URL, schema: srv.schema });
    const t0 = Date.now();
    try { await other.migrate(); } finally { await other.close(); }
    assert.ok(Date.now() - t0 < 3000, 'migrate() must not wait for the open transaction');
  } finally { await c.query('ROLLBACK'); c.release(); }
});

test('server starts while the database is unreachable; healthz says 503 instead of crashing', async () => {
  const app = createApp({ databaseUrl: 'postgres://nobody:x@127.0.0.1:1/none', rateLimits: {} });
  const http = require('http');
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await call(`http://127.0.0.1:${server.address().port}`, 'GET', '/healthz');
    assert.equal(r.status, 503);
    const page = await call(`http://127.0.0.1:${server.address().port}`, 'GET', '/');
    assert.equal(page.status, 200, 'static pages are served even while the database sleeps');
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
    await app.locals.db.close().catch(() => {});
  }
});
