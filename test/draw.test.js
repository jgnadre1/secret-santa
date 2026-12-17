'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, call, makeEvent, drawAll, assertValidDraw } = require('./helpers');

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

test('minimum of 3 participants is required before links can be generated', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea'], { generate: false });
  let g = await call(srv.url, 'POST', ev.adminApi + '/links/generate');
  assert.equal(g.status, 409);
  assert.equal(g.json.error, 'too_few');
  await call(srv.url, 'POST', ev.adminApi + '/participants', { name: 'Cy' });
  g = await call(srv.url, 'POST', ev.adminApi + '/links/generate');
  assert.equal(g.status, 200);
});

test('3 participants: always a valid derangement, any draw order (200 runs)', async () => {
  for (let i = 0; i < 200; i++) {
    const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
    const results = await drawAll(ev);
    assertValidDraw(assert, results, ['Ann', 'Bob', 'Cy']);
  }
});

test('"last person problem": sizes 3-7, random orders, nobody is ever stuck (300 runs)', async () => {
  const pool = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  for (let i = 0; i < 300; i++) {
    const n = 3 + (i % 5);
    const names = pool.slice(0, n);
    const ev = await makeEvent(srv, names);
    assertValidDraw(assert, await drawAll(ev), names);
  }
});

test('refreshing after the draw shows the same result; drawing twice never re-draws', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy', 'Di']);
  const people = await ev.people();
  const first = await ev.draw(people.Ann.token);
  assert.equal(first.status, 200);
  assert.equal(first.json.already, false);
  for (let i = 0; i < 5; i++) {
    const again = await ev.draw(people.Ann.token);
    assert.equal(again.json.result, first.json.result);
    assert.equal(again.json.already, true);
    const view = await ev.view(people.Ann.token);
    assert.equal(view.json.hasDrawn, true);
    assert.equal(view.json.result, first.json.result);
  }
  const s = await ev.state();
  assert.equal(s.progress.drawn, 1);
});

test('before drawing, the participant view has no result and the DB holds no assignments yet', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const people = await ev.people();
  const view = await ev.view(people.Bob.token);
  assert.equal(view.json.hasDrawn, false);
  assert.equal(view.json.result, null);
  const { rows } = await srv.db.query('SELECT COUNT(*)::int n FROM participants WHERE assigned_participant_id IS NOT NULL AND event_id = (SELECT event_id FROM participants WHERE token = $1)', [people.Bob.token]);
  assert.equal(rows[0].n, 0, 'assignment is only computed when the first draw starts');
});

test('organizer draws like any other participant and the admin page never reveals who drew whom', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy', 'Di']);
  const people = await ev.people();
  const mine = await ev.draw(people.Org.token);
  assert.equal(mine.status, 200);
  assert.notEqual(mine.json.result, 'Org');
  const other = await ev.draw(people.Bea.token);
  assert.equal(other.status, 200);

  const raw = (await call(srv.url, 'GET', ev.adminApi + '/')).text;
  assert.ok(!/assign/i.test(raw), 'no "assigned" fields in the admin payload');
  assert.ok(!/result/i.test(raw), 'no "result" fields in the admin payload');
  const state = JSON.parse(raw);
  assert.equal(state.progress.drawn, 2);
  assert.deepEqual(Object.keys(state.participants[0]).sort(), ['email', 'hasDrawn', 'id', 'isOrganizer', 'linkPath', 'name', 'phone']);
  // the admin API has no endpoint that could expose results
  for (const p of ['/results', '/assignments', '/draws']) {
    assert.equal((await call(srv.url, 'GET', ev.adminApi + p)).status, 404);
  }
});

test('participant sees only their own result: no other names or tokens in their payload', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy', 'Di']);
  const people = await ev.people();
  await ev.draw(people.Ann.token);
  const raw = (await ev.view(people.Ann.token)).text;
  const obj = JSON.parse(raw);
  assert.deepEqual(Object.keys(obj).sort(), ['event', 'giftBought', 'hasDrawn', 'name', 'result']);
  for (const other of ['Bob', 'Cy', 'Di']) {
    if (other !== obj.result) assert.ok(!raw.includes(other), `${other} must not appear`);
  }
  for (const t of Object.values(people)) if (t.token !== people.Ann.token) assert.ok(!raw.includes(t.token));
});

test('"mark gift as bought" only works after drawing', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  assert.equal((await call(srv.url, 'POST', `/api/p/${Ann.token}/bought`, { bought: true })).status, 409);
  await ev.draw(Ann.token);
  assert.equal((await call(srv.url, 'POST', `/api/p/${Ann.token}/bought`, { bought: true })).json.giftBought, true);
  assert.equal((await ev.view(Ann.token)).json.giftBought, true);
});

test('tokens: 20+ chars, URL-safe, unique, not sequential', async () => {
  const names = Array.from({ length: 40 }, (_, i) => 'P' + i);
  const ev = await makeEvent(srv, names);
  const tokens = Object.values(await ev.people()).map((p) => p.token);
  assert.equal(new Set(tokens).size, 40);
  for (const t of tokens) assert.match(t, /^[A-Za-z0-9_-]{32}$/);
  const adminToken = ev.adminApi.split('/').pop();
  assert.match(adminToken, /^[A-Za-z0-9_-]{32}$/);
});

test('invalid links: identical friendly answer whether the token is malformed or just unknown', async () => {
  const unknown = 'A'.repeat(32);
  const a = await call(srv.url, 'GET', `/api/p/${unknown}`);
  const b = await call(srv.url, 'GET', '/api/p/short');
  const c = await call(srv.url, 'POST', `/api/p/${unknown}/draw`);
  for (const r of [a, b, c]) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: 'invalid_link', message: 'This link is not valid.' });
  }
  assert.equal((await call(srv.url, 'GET', `/api/admin/${unknown}/`)).status, 404);
  // the HTML page is the same for any token (it renders the friendly error client-side)
  const p1 = await call(srv.url, 'GET', `/p/${unknown}`);
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  const p2 = await call(srv.url, 'GET', `/p/${Ann.token}`);
  assert.equal(p1.status, 200);
  assert.equal(p1.text, p2.text);
  // totally unknown URL -> friendly 404 page
  const nf = await call(srv.url, 'GET', '/nope/nothing');
  assert.equal(nf.status, 404);
  assert.match(nf.text, /doesn't lead anywhere/);
});

test('security headers: no Referer leakage, no indexing, no caching', async () => {
  const r = await call(srv.url, 'GET', '/');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
});

test('database enforces the rules too (defence in depth)', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const ids = Object.values(await ev.people()).map((p) => p.id);
  await assert.rejects(srv.db.query('UPDATE participants SET assigned_participant_id = id WHERE id = $1', [ids[0]]), /check constraint/);
  await srv.db.query('UPDATE participants SET assigned_participant_id = $1 WHERE id = $2', [ids[1], ids[0]]);
  await assert.rejects(srv.db.query('UPDATE participants SET assigned_participant_id = $1 WHERE id = $2', [ids[1], ids[2]]), /duplicate key|unique/i);
  await assert.rejects(srv.db.query("INSERT INTO participants (event_id, name, name_key) SELECT event_id, 'ANN', 'ann' FROM participants WHERE id = $1", [ids[0]]), /duplicate key|unique/i);
  await assert.rejects(srv.db.query('INSERT INTO exclusions (event_id, a_id, b_id) SELECT event_id, id, id FROM participants WHERE id = $1', [ids[0]]), /check constraint/);
});

test('health check answers 200 when the database is reachable', async () => {
  const r = await call(srv.url, 'GET', '/healthz');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
});

test('survives the database dropping its idle connections (Neon scale-to-zero)', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  // kill every other connection of this database, as a serverless Postgres does when it suspends
  await srv.db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await ev.view(Ann.token)).status, 200);
  assert.equal((await ev.draw(Ann.token)).status, 200);
  assert.equal((await call(srv.url, 'POST', ev.adminApi + '/participants', { name: 'Late' })).status, 409, 'locked after the first draw');
});
